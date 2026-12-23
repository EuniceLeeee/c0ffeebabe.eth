import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";
import {
  BlockScanActivityPrefetch,
} from "../blockscan-activity-prefetch.js";
import {
  BlockScanHeaderUnavailableError,
  parseBlockScanObservedHeader,
} from "../blockscan-observed-header.js";
import {
  isVerifiedReorgActivity,
  revalidateReorgActivityTarget,
} from "../blockscan-reorg-activity.js";
import {
  BlockScanRuntimeLoop,
  type BlockScanRuntimeLoopDependencies,
} from "../blockscan-runtime-loop.js";
import { StateCallAbortedError } from "../../shared/state/state-backend.js";
import { createVerifiedGraphView } from "../venues/blockscan-state-capability.js";
import {
  BlockActivityRangeInvalidatedError,
  readBlockTouchedStateKeys,
  sqlPoolPriceActivityScope,
  type BlockTouchedLog,
  type BlockTouchedProvider,
  type BlockTouchedStateKeyResolver,
} from "../blockscan-touched-state.js";
import {
  VERIFIED_OBSERVED_HEADERS_MAX_ENTRIES,
  createLiveReorgActivityReader,
  createVerifiedObservedHeaderCache,
  prewarmRestoredContinuationAnchorActivity,
  type CachedBlockScanObservedHeader,
} from "../runtime/live-blockscan-runtime.js";

const hash = (n: number): string => `0x${n.toString(16).padStart(64, "0")}`;
const addr = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;
const POOL_MANAGER = addr(0x900);
const LOG_TOPIC = hash(0xabcd);

interface RawBlockSpec {
  readonly number: number;
  readonly blockHash: string;
  readonly parentHash: string;
  readonly txHashes: readonly string[];
  readonly txTargets?: readonly (string | null)[];
  readonly miner?: string;
}

function makeWireBlock(spec: RawBlockSpec): Record<string, unknown> {
  const transactions = spec.txHashes.map((txHash, i) => ({
    blockHash: spec.blockHash,
    blockNumber: ethers.toQuantity(spec.number),
    hash: txHash,
    type: "0x2",
    transactionIndex: ethers.toQuantity(i),
    chainId: "0x1",
    from: addr(0x7000 + i),
    to: spec.txTargets?.[i] ?? addr(0x8000 + i),
    nonce: "0x1",
    gas: "0x5208",
    gasPrice: "0x1",
    maxFeePerGas: "0x2",
    maxPriorityFeePerGas: "0x1",
    value: "0x0",
    input: "0x12345678",
    accessList: [],
    v: "0x0",
    r: "0x1",
    s: "0x2",
  }));
  return {
    number: ethers.toQuantity(spec.number),
    hash: spec.blockHash,
    parentHash: spec.parentHash,
    timestamp: ethers.toQuantity(1_770_000_000 + spec.number * 12),
    miner: spec.miner ?? addr(0x5000 + (spec.number % 256)),
    transactions,
    withdrawals: [],
    withdrawalsRoot: hash(0x1001),
    parentBeaconBlockRoot: hash(0x1002),
    requestsHash: hash(0x1003),
    blobGasUsed: "0x0",
    excessBlobGas: "0x0",
    difficulty: "0x0",
    nonce: "0x0000000000000000",
    uncles: [],
    sha3Uncles: "0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347",
    logsBloom: `0x${"00".repeat(256)}`,
    extraData: "0x",
    mixHash: hash(0x1004),
    stateRoot: hash(0x1005),
    transactionsRoot: hash(0x1006),
    receiptsRoot: hash(0x1007),
    gasUsed: "0x1000",
    gasLimit: "0x1c9c380",
    baseFeePerGas: "0x3b9aca00",
  };
}

function makeLog(blockHash: string, emitter: string, txHash: string): BlockTouchedLog {
  return {
    address: emitter,
    topics: [LOG_TOPIC],
    data: "0x",
    transactionHash: txHash,
    blockHash,
    removed: false,
  };
}

function makeResolver(opts?: {
  readonly callTargetToKey?: ReadonlyMap<string, string>;
}): BlockTouchedStateKeyResolver {
  const fn: BlockTouchedStateKeyResolver = Object.assign(
    (
      observation: Parameters<BlockTouchedStateKeyResolver>[0],
      _block: { readonly number: number; readonly hash: string },
      _countHit?: Parameters<BlockTouchedStateKeyResolver>[2],
      physicalHit?: Parameters<BlockTouchedStateKeyResolver>[3],
    ): readonly string[] => {
      if (observation.kind === "log") {
        const key = `pool:${observation.address.toLowerCase()}`;
        physicalHit?.([key], [key]);
        return [key];
      }
      if (observation.kind === "call") {
        const mapped = opts?.callTargetToKey?.get(observation.target.toLowerCase());
        if (mapped) {
          physicalHit?.([mapped], [mapped]);
          return [mapped];
        }
      }
      return [];
    },
    {
      supportsSqlPoolPriceScope: () => true,
      passiveStateKeys: () => [],
    },
  );
  return fn;
}

function requireStartupCoverage<T extends { readonly passiveTouchedAddresses?: readonly string[] }>(
  header: T,
): T {
  if (header.passiveTouchedAddresses === undefined) {
    throw new Error("startup catchup lacks complete consensus activity coverage");
  }
  return header;
}

interface PrunedRethFixture {
  readonly headerCache: ReturnType<typeof createVerifiedObservedHeaderCache>;
  readonly activityProvider: BlockScanActivityPrefetch;
  readonly prunedHashes: Set<string>;
  readonly canonicalByNum: Map<number, Record<string, unknown>>;
  readonly rawByHash: Map<string, Record<string, unknown>>;
  readonly logsByHash: Map<string, readonly BlockTouchedLog[]>;
  readonly headerByHashRpcCalls: string[];
  readonly headerByNumberRpcCalls: number[];
  readonly logRpcCalls: string[];
  readonly resolver: BlockTouchedStateKeyResolver;
  readonly observeCanonical: (n: number) => CachedBlockScanObservedHeader;
  readonly processNormalBlock: (
    header: CachedBlockScanObservedHeader,
    previousSource?: { readonly number: number; readonly hash: string },
  ) => Promise<ReadonlySet<string>>;
  readonly readReorgActivity: ReturnType<typeof createLiveReorgActivityReader>;
  readonly cleanup: () => Promise<void>;
}

function createPrunedRethFixture(opts?: {
  readonly callTargetToKey?: ReadonlyMap<string, string>;
  readonly headerCacheMaxEntries?: number;
}): PrunedRethFixture {
  const controller = new AbortController();
  const headerCache = createVerifiedObservedHeaderCache(
    opts?.headerCacheMaxEntries ?? VERIFIED_OBSERVED_HEADERS_MAX_ENTRIES,
  );
  const prunedHashes = new Set<string>();
  const canonicalByNum = new Map<number, Record<string, unknown>>();
  const rawByHash = new Map<string, Record<string, unknown>>();
  const logsByHash = new Map<string, readonly BlockTouchedLog[]>();
  const headerByHashRpcCalls: string[] = [];
  const headerByNumberRpcCalls: number[] = [];
  const logRpcCalls: string[] = [];
  const resolver = makeResolver({ callTargetToKey: opts?.callTargetToKey });

  const rawProvider: BlockTouchedProvider = {
    async getLogs(filter) {
      assert.ok("blockHash" in filter, "expected blockHash log filter");
      const h = filter.blockHash.toLowerCase();
      logRpcCalls.push(h);
      if (prunedHashes.has(h)) {
        throw new Error(`unknown block ${h}`);
      }
      const logs = logsByHash.get(h);
      if (!logs) {
        throw new Error(`unknown block ${h}`);
      }
      return logs;
    },
    async send(method, _params) {
      throw new Error(`unexpected RPC send in logs mode: ${method}`);
    },
  };
  const activityProvider = new BlockScanActivityPrefetch(
    rawProvider,
    controller.signal,
    "logs",
  );

  const observeCanonical = (n: number): CachedBlockScanObservedHeader => {
    headerByNumberRpcCalls.push(n);
    const raw = canonicalByNum.get(n);
    if (!raw) throw new BlockScanHeaderUnavailableError("missing source header");
    const parsed = parseBlockScanObservedHeader(raw, n, 1n);
    return headerCache.remember(parsed);
  };

  const processNormalBlock = async (
    header: CachedBlockScanObservedHeader,
    previousSource?: { readonly number: number; readonly hash: string },
  ): Promise<ReadonlySet<string>> =>
    activityProvider.withBlockActivity(
      header.hash,
      () =>
        readBlockTouchedStateKeys(
          activityProvider,
          header.number,
          POOL_MANAGER,
          {
            hash: header.hash,
            parentHash: header.parentHash,
            transactionHashes: header.transactionHashes,
            passiveTouchedAddresses: header.passiveTouchedAddresses,
            ...(header.topLevelCallTargets !== undefined
              ? { topLevelCallTargets: header.topLevelCallTargets }
              : {}),
          },
          previousSource === undefined
            ? undefined
            : {
                previousSource,
                readHeader: async (n) => observeCanonical(n),
              },
          resolver,
          { mode: "logs" },
        ),
    );

  const readReorgActivity = createLiveReorgActivityReader({
    headerCache,
    readCanonicalHeader: async (n) => requireStartupCoverage(observeCanonical(n)),
    fetchHeaderByHash: async (blockHash) => {
      const h = blockHash.toLowerCase();
      headerByHashRpcCalls.push(h);
      if (prunedHashes.has(h)) {
        throw new BlockScanHeaderUnavailableError("missing source header");
      }
      const raw = rawByHash.get(h);
      if (!raw) {
        throw new BlockScanHeaderUnavailableError("missing source header");
      }
      const num = Number(BigInt(String(raw.number)));
      return parseBlockScanObservedHeader(raw, num, 1n);
    },
    requireCoverage: requireStartupCoverage,
    activityProvider,
    poolManager: POOL_MANAGER,
    resolver,
    readOptions: { mode: "logs" },
  });

  return {
    headerCache,
    activityProvider,
    prunedHashes,
    canonicalByNum,
    rawByHash,
    logsByHash,
    headerByHashRpcCalls,
    headerByNumberRpcCalls,
    logRpcCalls,
    resolver,
    observeCanonical,
    processNormalBlock,
    readReorgActivity,
    cleanup: async () => {
      controller.abort();
      await activityProvider.closeAndDrain();
    },
  };
}

test("Frankfurt 1-block Reth --minimal pruned-orphan reorg recovers in 1 pass with 0 orphan RPCs", async () => {
  const orphanFeeder = addr(0xfee1);
  const orphanPool = addr(0xa001);
  const canonicalNPool = addr(0xb001);
  const targetPool = addr(0xc001);
  const f = createPrunedRethFixture({
    callTargetToKey: new Map([[orphanFeeder, "oracle:orphan-feeder"]]),
  });

  try {
    const N = 26_691_732;
    const ancestorHash = hash(0x7e0001);
    const orphanHash = hash(0x7e125e15);
    const canonicalNHash = hash(0x25098e23);
    const targetHash = hash(0x25098e24);

    const ancestorRaw = makeWireBlock({
      number: N - 1,
      blockHash: ancestorHash,
      parentHash: hash(0x7e0000),
      txHashes: [hash(0x101)],
    });
    const orphanRaw = makeWireBlock({
      number: N,
      blockHash: orphanHash,
      parentHash: ancestorHash,
      txHashes: [hash(0x102), hash(0x103)],
      txTargets: [orphanPool, orphanFeeder],
    });
    const canonicalNRaw = makeWireBlock({
      number: N,
      blockHash: canonicalNHash,
      parentHash: ancestorHash,
      txHashes: [hash(0x202)],
      txTargets: [canonicalNPool],
    });
    const targetRaw = makeWireBlock({
      number: N + 1,
      blockHash: targetHash,
      parentHash: canonicalNHash,
      txHashes: [hash(0x203)],
      txTargets: [targetPool],
    });

    f.canonicalByNum.set(N - 1, ancestorRaw);
    f.canonicalByNum.set(N, orphanRaw);
    f.rawByHash.set(ancestorHash, ancestorRaw);
    f.rawByHash.set(orphanHash, orphanRaw);
    f.logsByHash.set(ancestorHash, []);
    f.logsByHash.set(orphanHash, [makeLog(orphanHash, orphanPool, hash(0x102))]);

    // Step 1: Normal runtime observes N-1 and N (orphan), reads touched keys for N.
    const hAncestor = f.observeCanonical(N - 1);
    const hOrphan = f.observeCanonical(N);
    const orphanTouched = await f.processNormalBlock(hOrphan, {
      number: hAncestor.number,
      hash: hAncestor.hash,
    });
    assert.ok(orphanTouched.has(`pool:${orphanPool}`));
    assert.ok(
      orphanTouched.has("oracle:orphan-feeder"),
      "0-log topLevelCallTargets must be preserved through rememberObservedHeader",
    );

    // Step 2: Reorg occurs at N; Reth --minimal immediately prunes orphanHash!
    f.prunedHashes.add(orphanHash);
    f.canonicalByNum.set(N, canonicalNRaw);
    f.canonicalByNum.set(N + 1, targetRaw);
    f.rawByHash.set(canonicalNHash, canonicalNRaw);
    f.rawByHash.set(targetHash, targetRaw);
    f.logsByHash.set(canonicalNHash, [makeLog(canonicalNHash, canonicalNPool, hash(0x202))]);
    f.logsByHash.set(targetHash, [makeLog(targetHash, targetPool, hash(0x203))]);

    // Reset RPC counters after pruning so we strictly measure post-reorg RPCs.
    f.headerByHashRpcCalls.length = 0;
    f.logRpcCalls.length = 0;

    // Step 3: Ordinary forward activity read fails and invalidates canonical range memo.
    const hTarget = f.observeCanonical(N + 1);
    await assert.rejects(
      f.processNormalBlock(hTarget, { number: N, hash: orphanHash }),
      BlockActivityRangeInvalidatedError,
    );

    // Step 4: Reorg recovery runs readReorgActivity -> must succeed in 1 pass with 0 orphan RPCs.
    const proof = await f.readReorgActivity(N + 1, hTarget, {
      previousSource: { number: N, hash: orphanHash },
      deadlineAtMs: Date.now() + 10_000,
    });

    assert.equal(isVerifiedReorgActivity(proof), true);
    assert.equal(proof.commonAncestor.number, N - 1);
    assert.equal(proof.commonAncestor.hash, ancestorHash);
    assert.equal(proof.oldDepth, 1);
    assert.deepEqual(
      proof.oldBranch.map((b) => b.hash),
      [orphanHash],
    );
    assert.deepEqual(
      proof.newBranch.map((b) => b.hash),
      [canonicalNHash, targetHash],
    );

    // Exact two-branch union contains BOTH old orphan touches AND canonical N + N+1 touches.
    assert.ok(proof.touchedStateKeys.has(`pool:${orphanPool}`));
    assert.ok(proof.touchedStateKeys.has("oracle:orphan-feeder"));
    assert.ok(proof.touchedStateKeys.has(`pool:${canonicalNPool}`));
    assert.ok(proof.touchedStateKeys.has(`pool:${targetPool}`));

    // Strictly ZERO RPCs for the pruned orphan hash (neither eth_getBlockByHash nor eth_getLogs).
    assert.equal(
      f.headerByHashRpcCalls.filter((h) => h === orphanHash).length,
      0,
      "must make 0 eth_getBlockByHash RPCs for cached pruned orphan",
    );
    assert.equal(
      f.logRpcCalls.filter((h) => h === orphanHash).length,
      0,
      "must make 0 eth_getLogs RPCs for cached pruned orphan",
    );
    // Canonical branch blocks were read normally.
    assert.deepEqual(f.logRpcCalls, [canonicalNHash, targetHash]);

    // Incremental SQL pool-price span attestation remains intact across cached orphan walk.
    const scope = sqlPoolPriceActivityScope(
      proof.touchedStateKeys,
      f.resolver,
      { number: N, hash: orphanHash },
      { number: N + 1, hash: targetHash },
    );
    assert.ok(scope, "expected incremental SQL pool-price span to remain verified");
    assert.equal(scope.touchedPoolKey(`pool:${orphanPool}`), true);
    assert.equal(scope.touchedPoolKey("oracle:orphan-feeder"), true);
    assert.equal(scope.touchedPoolKey(`pool:${canonicalNPool}`), true);
    assert.equal(scope.touchedPoolKey(`pool:${targetPool}`), true);

    await revalidateReorgActivityTarget(proof);
  } finally {
    await f.cleanup();
  }
});

test("2-block Reth --minimal pruned-orphan reorg recovers with 0 RPCs for both pruned orphans", async () => {
  const orphanAPool = addr(0xa101);
  const orphanBPool = addr(0xa102);
  const canonAPool = addr(0xb101);
  const canonBPool = addr(0xb102);
  const targetPool = addr(0xc101);
  const f = createPrunedRethFixture();

  try {
    const base = 26_692_000;
    const hBase = hash(0x9000);
    const hOrphanA = hash(0x9101);
    const hOrphanB = hash(0x9102);
    const hCanonA = hash(0x9201);
    const hCanonB = hash(0x9202);
    const hTarget = hash(0x9203);

    const rawBase = makeWireBlock({
      number: base,
      blockHash: hBase,
      parentHash: hash(0x8999),
      txHashes: [hash(0x300)],
    });
    const rawOrphanA = makeWireBlock({
      number: base + 1,
      blockHash: hOrphanA,
      parentHash: hBase,
      txHashes: [hash(0x301)],
    });
    const rawOrphanB = makeWireBlock({
      number: base + 2,
      blockHash: hOrphanB,
      parentHash: hOrphanA,
      txHashes: [hash(0x302)],
    });
    const rawCanonA = makeWireBlock({
      number: base + 1,
      blockHash: hCanonA,
      parentHash: hBase,
      txHashes: [hash(0x401)],
    });
    const rawCanonB = makeWireBlock({
      number: base + 2,
      blockHash: hCanonB,
      parentHash: hCanonA,
      txHashes: [hash(0x402)],
    });
    const rawTarget = makeWireBlock({
      number: base + 3,
      blockHash: hTarget,
      parentHash: hCanonB,
      txHashes: [hash(0x403)],
    });

    f.canonicalByNum.set(base, rawBase);
    f.canonicalByNum.set(base + 1, rawOrphanA);
    f.canonicalByNum.set(base + 2, rawOrphanB);
    f.rawByHash.set(hBase, rawBase);
    f.rawByHash.set(hOrphanA, rawOrphanA);
    f.rawByHash.set(hOrphanB, rawOrphanB);
    f.logsByHash.set(hOrphanA, [makeLog(hOrphanA, orphanAPool, hash(0x301))]);
    f.logsByHash.set(hOrphanB, [makeLog(hOrphanB, orphanBPool, hash(0x302))]);

    const obsBase = f.observeCanonical(base);
    const obsOrphanA = f.observeCanonical(base + 1);
    await f.processNormalBlock(obsOrphanA, { number: obsBase.number, hash: obsBase.hash });
    const obsOrphanB = f.observeCanonical(base + 2);
    await f.processNormalBlock(obsOrphanB, { number: obsOrphanA.number, hash: obsOrphanA.hash });

    // Both orphanA and orphanB are orphaned and immediately pruned on Reth --minimal!
    f.prunedHashes.add(hOrphanA);
    f.prunedHashes.add(hOrphanB);
    f.canonicalByNum.set(base + 1, rawCanonA);
    f.canonicalByNum.set(base + 2, rawCanonB);
    f.canonicalByNum.set(base + 3, rawTarget);
    f.rawByHash.set(hCanonA, rawCanonA);
    f.rawByHash.set(hCanonB, rawCanonB);
    f.rawByHash.set(hTarget, rawTarget);
    f.logsByHash.set(hCanonA, [makeLog(hCanonA, canonAPool, hash(0x401))]);
    f.logsByHash.set(hCanonB, [makeLog(hCanonB, canonBPool, hash(0x402))]);
    f.logsByHash.set(hTarget, [makeLog(hTarget, targetPool, hash(0x403))]);

    f.headerByHashRpcCalls.length = 0;
    f.logRpcCalls.length = 0;

    const obsTarget = f.observeCanonical(base + 3);
    const proof = await f.readReorgActivity(base + 3, obsTarget, {
      previousSource: { number: base + 2, hash: hOrphanB },
      deadlineAtMs: Date.now() + 10_000,
    });

    assert.equal(proof.commonAncestor.number, base);
    assert.equal(proof.commonAncestor.hash, hBase);
    assert.equal(proof.oldDepth, 2);
    assert.deepEqual(
      proof.oldBranch.map((b) => b.hash),
      [hOrphanB, hOrphanA],
    );
    assert.deepEqual(
      proof.newBranch.map((b) => b.hash),
      [hCanonA, hCanonB, hTarget],
    );
    for (const pool of [orphanAPool, orphanBPool, canonAPool, canonBPool, targetPool]) {
      assert.ok(proof.touchedStateKeys.has(`pool:${pool}`), `missing touched key for ${pool}`);
    }
    assert.deepEqual(
      f.headerByHashRpcCalls,
      [],
      "all old-branch + ancestor headers were cached; 0 eth_getBlockByHash RPCs",
    );
    assert.deepEqual(
      f.logRpcCalls,
      [hCanonA, hCanonB, hTarget],
      "0 eth_getLogs RPCs for both pruned orphans",
    );
    const scope = sqlPoolPriceActivityScope(
      proof.touchedStateKeys,
      f.resolver,
      { number: base + 2, hash: hOrphanB },
      { number: base + 3, hash: hTarget },
    );
    assert.ok(scope);
  } finally {
    await f.cleanup();
  }
});

test("verifiedObservedHeaders retains 64 entries with LRU recency refresh on cache hits", () => {
  assert.equal(VERIFIED_OBSERVED_HEADERS_MAX_ENTRIES, 64);
  const cache = createVerifiedObservedHeaderCache();
  for (let i = 1; i <= 64; i++) {
    const parsed = parseBlockScanObservedHeader(
      makeWireBlock({
        number: 1000 + i,
        blockHash: hash(1000 + i),
        parentHash: hash(999 + i),
        txHashes: [hash(50_000 + i)],
      }),
      1000 + i,
      1n,
    );
    cache.remember(parsed);
  }
  assert.equal(cache.size(), 64);
  // Entry #1 would have been evicted under the old 16-entry cap, and survives under 64.
  const first = cache.get(hash(1001).toUpperCase());
  assert.ok(first, "case-insensitive get must find entry #1");
  assert.equal(first.number, 1001);

  // Inserting entry #65 evicts #2 (LRU), while #1 survives because get() refreshed its recency.
  cache.remember(
    parseBlockScanObservedHeader(
      makeWireBlock({
        number: 1065,
        blockHash: hash(1065),
        parentHash: hash(1064),
        txHashes: [hash(50_065)],
      }),
      1065,
      1n,
    ),
  );
  assert.equal(cache.size(), 64);
  assert.ok(cache.peek(hash(1001)), "entry #1 refreshed by get() must survive eviction");
  assert.equal(cache.peek(hash(1002)), undefined, "least-recently-used entry #2 must be evicted");
  assert.ok(cache.peek(hash(1065)));
});

test("genuinely unknown/uncached pruned orphan still fails closed with missing source header", async () => {
  const f = createPrunedRethFixture();
  try {
    const N = 26_691_732;
    const unknownOrphanHash = hash(0xdeadbeef);
    const canonicalNHash = hash(0x25098e23);
    const targetHash = hash(0x25098e24);

    const canonicalNRaw = makeWireBlock({
      number: N,
      blockHash: canonicalNHash,
      parentHash: hash(0x7e0001),
      txHashes: [hash(0x202)],
    });
    const targetRaw = makeWireBlock({
      number: N + 1,
      blockHash: targetHash,
      parentHash: canonicalNHash,
      txHashes: [hash(0x203)],
    });
    f.canonicalByNum.set(N, canonicalNRaw);
    f.canonicalByNum.set(N + 1, targetRaw);
    f.prunedHashes.add(unknownOrphanHash);

    const hTarget = f.observeCanonical(N + 1);
    await assert.rejects(
      f.readReorgActivity(N + 1, hTarget, {
        previousSource: { number: N, hash: unknownOrphanHash },
        deadlineAtMs: Date.now() + 10_000,
      }),
      /missing source header/,
    );
    assert.deepEqual(
      f.headerByHashRpcCalls,
      [unknownOrphanHash],
      "cache miss must fall back to eth_getBlockByHash RPC",
    );
    assert.deepEqual(
      f.logRpcCalls,
      [],
      "failed orphan header lookup must fail closed without fabricating or reading touches",
    );
  } finally {
    await f.cleanup();
  }
});

test("cached orphan header with missing retained touched keys fails closed when pruned Reth rejects logs", async () => {
  const f = createPrunedRethFixture();
  try {
    const N = 26_691_732;
    const ancestorHash = hash(0x7e0001);
    const orphanHash = hash(0x7e125e15);
    const canonicalNHash = hash(0x25098e23);
    const targetHash = hash(0x25098e24);

    const ancestorRaw = makeWireBlock({
      number: N - 1,
      blockHash: ancestorHash,
      parentHash: hash(0x7e0000),
      txHashes: [hash(0x101)],
    });
    const orphanRaw = makeWireBlock({
      number: N,
      blockHash: orphanHash,
      parentHash: ancestorHash,
      txHashes: [hash(0x102)],
    });
    const canonicalNRaw = makeWireBlock({
      number: N,
      blockHash: canonicalNHash,
      parentHash: ancestorHash,
      txHashes: [hash(0x202)],
    });
    const targetRaw = makeWireBlock({
      number: N + 1,
      blockHash: targetHash,
      parentHash: canonicalNHash,
      txHashes: [hash(0x203)],
    });

    f.canonicalByNum.set(N - 1, ancestorRaw);
    f.canonicalByNum.set(N, orphanRaw);
    // Observe headers ONLY — deliberately never run processNormalBlock for orphanHash!
    f.observeCanonical(N - 1);
    f.observeCanonical(N);

    f.prunedHashes.add(orphanHash);
    f.canonicalByNum.set(N, canonicalNRaw);
    f.canonicalByNum.set(N + 1, targetRaw);
    f.logsByHash.set(canonicalNHash, []);
    f.logsByHash.set(targetHash, []);

    const hTarget = f.observeCanonical(N + 1);
    await assert.rejects(
      f.readReorgActivity(N + 1, hTarget, {
        previousSource: { number: N, hash: orphanHash },
        deadlineAtMs: Date.now() + 10_000,
      }),
      /unknown block/,
    );
  } finally {
    await f.cleanup();
  }
});

test("post-restart continuation anchor prewarm survives immediate anchor reorg on pruned Reth --minimal", async () => {
  const anchorPool = addr(0xa501);
  const canonBPool = addr(0xb501);
  const targetPool = addr(0xc501);
  const f = createPrunedRethFixture();

  try {
    const B = 26_691_800;
    const prevHash = hash(0x5500);
    const anchorHash = hash(0x5501);
    const canonBHash = hash(0x5601);
    const targetHash = hash(0x5602);

    const prevRaw = makeWireBlock({
      number: B - 1,
      blockHash: prevHash,
      parentHash: hash(0x54ff),
      txHashes: [hash(0x600)],
    });
    const anchorRaw = makeWireBlock({
      number: B,
      blockHash: anchorHash,
      parentHash: prevHash,
      txHashes: [hash(0x601)],
    });
    const canonBRaw = makeWireBlock({
      number: B,
      blockHash: canonBHash,
      parentHash: prevHash,
      txHashes: [hash(0x701)],
    });
    const targetRaw = makeWireBlock({
      number: B + 1,
      blockHash: targetHash,
      parentHash: canonBHash,
      txHashes: [hash(0x702)],
    });

    // Startup: anchor B is still canonical; validateLiveContinuationAnchors observes B,
    // then prewarmRestoredContinuationAnchorActivity caches B's touched keys.
    f.canonicalByNum.set(B - 1, prevRaw);
    f.canonicalByNum.set(B, anchorRaw);
    f.rawByHash.set(prevHash, prevRaw);
    f.rawByHash.set(anchorHash, anchorRaw);
    f.logsByHash.set(anchorHash, [makeLog(anchorHash, anchorPool, hash(0x601))]);

    f.observeCanonical(B); // Note: B-1 was NOT observed on startup!
    const prewarmed = await prewarmRestoredContinuationAnchorActivity({
      headerCache: f.headerCache,
      sourceBlockHash: anchorHash,
      activityProvider: f.activityProvider,
      poolManager: POOL_MANAGER,
      resolver: f.resolver,
      mode: "logs",
    });
    assert.equal(prewarmed, true);

    // Immediately after startup, B reorgs to canonB and Reth prunes anchorHash!
    f.prunedHashes.add(anchorHash);
    f.canonicalByNum.set(B, canonBRaw);
    f.canonicalByNum.set(B + 1, targetRaw);
    f.rawByHash.set(canonBHash, canonBRaw);
    f.rawByHash.set(targetHash, targetRaw);
    f.logsByHash.set(canonBHash, [makeLog(canonBHash, canonBPool, hash(0x701))]);
    f.logsByHash.set(targetHash, [makeLog(targetHash, targetPool, hash(0x702))]);

    f.headerByHashRpcCalls.length = 0;
    f.logRpcCalls.length = 0;

    const hTarget = f.observeCanonical(B + 1);
    const proof = await f.readReorgActivity(B + 1, hTarget, {
      previousSource: { number: B, hash: anchorHash },
      deadlineAtMs: Date.now() + 10_000,
    });

    assert.equal(proof.commonAncestor.number, B - 1);
    assert.equal(proof.commonAncestor.hash, prevHash);
    assert.equal(proof.oldDepth, 1);
    assert.ok(proof.touchedStateKeys.has(`pool:${anchorPool}`));
    assert.ok(proof.touchedStateKeys.has(`pool:${canonBPool}`));
    assert.ok(proof.touchedStateKeys.has(`pool:${targetPool}`));
    // B-1 was fetched once from canonical Reth by hash (not pruned); 0 RPCs for pruned anchorHash!
    assert.deepEqual(f.headerByHashRpcCalls, [prevHash]);
    assert.deepEqual(f.logRpcCalls, [canonBHash, targetHash]);
  } finally {
    await f.cleanup();
  }
});

test("BlockScanRuntimeLoop end-to-end recovers from Frankfurt 1-block pruned-orphan reorg without deadlock", async () => {
  const orphanPool = addr(0xa901);
  const canonicalNPool = addr(0xb901);
  const targetPool = addr(0xc901);
  const f = createPrunedRethFixture();

  const N = 26_691_732;
  const ancestorHash = hash(0x7e0001);
  const orphanHash = hash(0x7e125e15);
  const canonicalNHash = hash(0x25098e23);
  const targetHash = hash(0x25098e24);

  const ancestorRaw = makeWireBlock({
    number: N - 1,
    blockHash: ancestorHash,
    parentHash: hash(0x7e0000),
    txHashes: [hash(0x801)],
  });
  const orphanRaw = makeWireBlock({
    number: N,
    blockHash: orphanHash,
    parentHash: ancestorHash,
    txHashes: [hash(0x802)],
  });
  const canonicalNRaw = makeWireBlock({
    number: N,
    blockHash: canonicalNHash,
    parentHash: ancestorHash,
    txHashes: [hash(0x902)],
  });
  const targetRaw = makeWireBlock({
    number: N + 1,
    blockHash: targetHash,
    parentHash: canonicalNHash,
    txHashes: [hash(0x903)],
  });

  f.canonicalByNum.set(N - 1, ancestorRaw);
  f.canonicalByNum.set(N, orphanRaw);
  f.rawByHash.set(ancestorHash, ancestorRaw);
  f.rawByHash.set(orphanHash, orphanRaw);
  f.logsByHash.set(ancestorHash, []);
  f.logsByHash.set(orphanHash, [makeLog(orphanHash, orphanPool, hash(0x802))]);

  // Pre-seed ancestor N-1 and orphan N as previously observed & processed.
  const obsAncestor = f.observeCanonical(N - 1);
  const obsOrphan = f.observeCanonical(N);
  await f.processNormalBlock(obsOrphan, { number: obsAncestor.number, hash: obsAncestor.hash });

  let latest: any = {
    sourceBlock: N,
    sourceBlockHash: orphanHash,
    generation: 1,
    effectiveMids: { complete: true },
  };
  let retiredCount = 0;
  let capturedReorgTouched: ReadonlySet<string> | undefined;

  const coordinator: any = {
    latestPricingSnapshot: () => latest,
    retirePricingForReorg: () => {
      retiredCount++;
    },
    prepare: async () => {
      throw new Error("unexpected full prepare during reorg detection/recovery");
    },
    prepareCoarsePricing: async (input: any) => {
      capturedReorgTouched = input.canonicalActivity.touchedStateKeys;
      latest = {
        sourceBlock: input.graph.sourceBlock,
        sourceBlockHash: input.graph.sourceBlockHash,
        generation: input.graph.generation,
        effectiveMids: { complete: true },
      };
      return { status: "complete", snapshot: latest };
    },
  };

  const runtimeAbort = new AbortController();
  const worker: any = {
    state: { provider: {}, async forkAt() {}, stop() {}, async stopAndWait() {} },
    solver: {},
    simulator: {},
  };
  const deps: BlockScanRuntimeLoopDependencies = {
    enabled: true,
    blockScanConfig: {
      maxHops: 3,
      minSpreadBps: 20,
      maxCandidates: 5,
      budgetMs: 350,
      pricedTokens: new Map(),
    },
    executionWorkers: [worker],
    finalSimulationWorkers: [worker],
    rpcUrl: "http://127.0.0.1:1",
    strictSession: async () => ({ edges: [] }) as any,
    sourceSimulationFactory: () => ({
      transport: { async simulate() { return { data: "0x" }; } } as any,
      async closeAndDrain() {},
    }),
    runtimeAbort,
    sharedPlanner: { setFlashLiquidity() {} } as any,
    backrunStatePublisher: { publish() {} },
    frozenTopology: {
      topologyKey: "reorg-fixture",
      observeHeader: async (n) => f.observeCanonical(n),
    },
    blind: {
      enabled: false,
      activeSource: () => null,
      preparedBase: () => null,
      preparedArtifacts: () => null,
      dynamicResetNonce: () => null,
    },
    startupWarmEnabled: false,
    startupWarmBudgetMs: 60_000,
    passBudgetMs: 10_000,
    largeGraphPassBudgetMs: 10_000,
    largeGraphEdgeThreshold: 1000,
    refineCandidates: 5,
    solveReserveMs: 20,
    solverGridHalfWidth: 1,
    solverGssMaxTries: 1,
    solverQuoteConcurrency: 1,
    exactConcurrency: 1,
    exactProbeTimeoutMs: 100,
    executorAddress: addr(0xaa),
    readBlockSwapTouched: (n, header, range) =>
      f.processNormalBlock(
        header as CachedBlockScanObservedHeader,
        range?.previousSource,
      ),
    readReorgActivity: f.readReorgActivity,
    blockScanGraph: () => [],
    blockScanPlanner: () => ({ setFlashLiquidity() {} }) as any,
    currentRuntimeCoordinator: () => coordinator,
    flashTokens: () => [],
    buildGraphView: (viewInput) =>
      createVerifiedGraphView({
        ...viewInput,
        completenessWatermark: viewInput.sourceBlock,
        familyIdForEdge: () => "fixture" as any,
        perSourceCoverage: [],
      }),
    readBlockHash: async (_provider, n) => f.observeCanonical(n).hash,
    formatRouteKey: () => "fixture",
    formatRing: () => "fixture",
    submitAtomic: async () => {
      throw new Error("unexpected submission during reorg recovery");
    },
    currentHeadEvidenceFamilyForEdge: () => null,
    currentHeadEvidenceScopeKeyForEdge: () => null,
    currentHeadEvidenceScopeKeys: () => [],
    isCurrentHeadEvidenceFamily: () => false,
    isShuttingDown: () => false,
  };

  const loop = new BlockScanRuntimeLoop(deps);
  try {
    // Reorg at N: Reth --minimal prunes orphanHash; canonical N + N+1 arrive.
    f.prunedHashes.add(orphanHash);
    f.canonicalByNum.set(N, canonicalNRaw);
    f.canonicalByNum.set(N + 1, targetRaw);
    f.rawByHash.set(canonicalNHash, canonicalNRaw);
    f.rawByHash.set(targetHash, targetRaw);
    f.logsByHash.set(canonicalNHash, [makeLog(canonicalNHash, canonicalNPool, hash(0x902))]);
    f.logsByHash.set(targetHash, [makeLog(targetHash, targetPool, hash(0x903))]);
    f.headerByHashRpcCalls.length = 0;
    f.logRpcCalls.length = 0;

    // Step 1: Normal runHead(N+1) detects reorg and arms reorgRecoveryPending.
    await loop.runHead(N + 1, {
      sourceHeadSeenAtMs: Date.now(),
      sourceHeadSeenAtMonotonicMs: performance.now(),
    });
    assert.equal(retiredCount, 1);
    assert.equal((loop as any).reorgRecoveryPending, true);
    assert.equal((loop as any).reorgCatchupPending, true);

    // Step 2: runScheduledHead(N+1) runs reorg recovery using cached orphan header & touches!
    await (loop as any).runScheduledHead(N + 1, {
      sourceHeadSeenAtMs: Date.now(),
      sourceHeadSeenAtMonotonicMs: performance.now(),
    });
    assert.equal((loop as any).reorgRecoveryPending, false, "reorg recovery must clear immediately");
    assert.equal((loop as any).reorgCatchupPending, false, "reorg catchup must clear at head N+1");
    assert.equal(latest.sourceBlock, N + 1);
    assert.equal(latest.sourceBlockHash, targetHash);
    assert.ok(capturedReorgTouched?.has(`pool:${orphanPool}`));
    assert.ok(capturedReorgTouched?.has(`pool:${canonicalNPool}`));
    assert.ok(capturedReorgTouched?.has(`pool:${targetPool}`));
    assert.equal(
      f.headerByHashRpcCalls.filter((h) => h === orphanHash).length,
      0,
      "0 eth_getBlockByHash RPCs for pruned orphan",
    );
    assert.equal(
      f.logRpcCalls.filter((h) => h === orphanHash).length,
      0,
      "0 eth_getLogs RPCs for pruned orphan",
    );
  } finally {
    await loop.shutdown();
    await f.cleanup();
  }
});

test("cached orphan header lacking passiveTouchedAddresses consensus coverage fails closed with 0 RPCs", async () => {
  const f = createPrunedRethFixture();
  try {
    const N = 26_691_900;
    const orphanHash = hash(0x7e9999);
    const canonicalNHash = hash(0x259999);
    const targetHash = hash(0x25999a);

    // Manually cache an orphan header that lacks passiveTouchedAddresses (incomplete consensus coverage).
    f.headerCache.remember({
      number: N,
      hash: orphanHash,
      parentHash: hash(0x7e9998),
      timestamp: 1_770_000_000,
      baseFeePerGas: 1n,
      gasUsed: 0n,
      gasLimit: 30_000_000n,
      transactionHashes: [],
    });

    const canonicalNRaw = makeWireBlock({
      number: N,
      blockHash: canonicalNHash,
      parentHash: hash(0x7e9998),
      txHashes: [hash(0xa01)],
    });
    const targetRaw = makeWireBlock({
      number: N + 1,
      blockHash: targetHash,
      parentHash: canonicalNHash,
      txHashes: [hash(0xa02)],
    });
    f.canonicalByNum.set(N, canonicalNRaw);
    f.canonicalByNum.set(N + 1, targetRaw);
    const hTarget = f.observeCanonical(N + 1);

    await assert.rejects(
      f.readReorgActivity(N + 1, hTarget, {
        previousSource: { number: N, hash: orphanHash },
        deadlineAtMs: Date.now() + 10_000,
      }),
      /complete consensus activity coverage/,
    );
    assert.deepEqual(f.headerByHashRpcCalls, []);
    assert.deepEqual(f.logRpcCalls, []);
  } finally {
    await f.cleanup();
  }
});

test("BlockScanRuntimeLoop end-to-end fails closed when genuinely unknown orphan is missing on Reth", async () => {
  const f = createPrunedRethFixture();
  const N = 26_691_732;
  const unknownOrphanHash = hash(0xdeadbeef);
  const canonicalNHash = hash(0x25098e23);
  const targetHash = hash(0x25098e24);

  const canonicalNRaw = makeWireBlock({
    number: N,
    blockHash: canonicalNHash,
    parentHash: hash(0x7e0001),
    txHashes: [hash(0x902)],
  });
  const targetRaw = makeWireBlock({
    number: N + 1,
    blockHash: targetHash,
    parentHash: canonicalNHash,
    txHashes: [hash(0x903)],
  });
  f.prunedHashes.add(unknownOrphanHash);
  f.canonicalByNum.set(N, canonicalNRaw);
  f.canonicalByNum.set(N + 1, targetRaw);

  const latest = {
    sourceBlock: N,
    sourceBlockHash: unknownOrphanHash,
    generation: 1,
    effectiveMids: { complete: true },
  };
  let coarseCalled = 0;
  const coordinator: any = {
    latestPricingSnapshot: () => latest,
    retirePricingForReorg: () => {},
    prepare: async () => {
      throw new Error("must not start execution");
    },
    prepareCoarsePricing: async () => {
      coarseCalled++;
      throw new Error("must not publish pricing without valid orphan proof");
    },
  };
  const worker: any = {
    state: { provider: {}, async forkAt() {}, stop() {}, async stopAndWait() {} },
    solver: {},
    simulator: {},
  };
  const loop = new BlockScanRuntimeLoop({
    enabled: true,
    blockScanConfig: {
      maxHops: 3,
      minSpreadBps: 20,
      maxCandidates: 5,
      budgetMs: 350,
      pricedTokens: new Map(),
    },
    executionWorkers: [worker],
    finalSimulationWorkers: [worker],
    rpcUrl: "http://127.0.0.1:1",
    strictSession: async () => ({ edges: [] }) as any,
    sourceSimulationFactory: () => ({
      transport: { async simulate() { return { data: "0x" }; } } as any,
      async closeAndDrain() {},
    }),
    runtimeAbort: new AbortController(),
    sharedPlanner: { setFlashLiquidity() {} } as any,
    backrunStatePublisher: { publish() {} },
    frozenTopology: {
      topologyKey: "reorg-fixture",
      observeHeader: async (n) => f.observeCanonical(n),
    },
    blind: {
      enabled: false,
      activeSource: () => null,
      preparedBase: () => null,
      preparedArtifacts: () => null,
      dynamicResetNonce: () => null,
    },
    startupWarmEnabled: false,
    startupWarmBudgetMs: 60_000,
    passBudgetMs: 10_000,
    largeGraphPassBudgetMs: 10_000,
    largeGraphEdgeThreshold: 1000,
    refineCandidates: 5,
    solveReserveMs: 20,
    solverGridHalfWidth: 1,
    solverGssMaxTries: 1,
    solverQuoteConcurrency: 1,
    exactConcurrency: 1,
    exactProbeTimeoutMs: 100,
    executorAddress: addr(0xaa),
    readBlockSwapTouched: (n, header, range) =>
      f.processNormalBlock(header as CachedBlockScanObservedHeader, range?.previousSource),
    readReorgActivity: f.readReorgActivity,
    blockScanGraph: () => [],
    blockScanPlanner: () => ({ setFlashLiquidity() {} }) as any,
    currentRuntimeCoordinator: () => coordinator,
    flashTokens: () => [],
    buildGraphView: (viewInput) =>
      createVerifiedGraphView({
        ...viewInput,
        completenessWatermark: viewInput.sourceBlock,
        familyIdForEdge: () => "fixture" as any,
        perSourceCoverage: [],
      }),
    readBlockHash: async (_provider, n) => f.observeCanonical(n).hash,
    formatRouteKey: () => "fixture",
    formatRing: () => "fixture",
    submitAtomic: async () => {
      throw new Error("must not submit");
    },
    currentHeadEvidenceFamilyForEdge: () => null,
    currentHeadEvidenceScopeKeyForEdge: () => null,
    currentHeadEvidenceScopeKeys: () => [],
    isCurrentHeadEvidenceFamily: () => false,
    isShuttingDown: () => false,
  });
  (loop as any).reorgRecoveryPending = true;
  (loop as any).reorgCatchupPending = true;
  try {
    await (loop as any).runScheduledHead(N + 1, {
      sourceHeadSeenAtMs: Date.now(),
      sourceHeadSeenAtMonotonicMs: performance.now(),
    });
    assert.strictEqual(coordinator.latestPricingSnapshot(), latest);
    assert.equal(coarseCalled, 0);
    assert.equal((loop as any).startupWarmPending, false);
    assert.equal((loop as any).reorgRecoveryPending, true);
    assert.equal((loop as any).reorgCatchupPending, true);
    assert.deepEqual(f.headerByHashRpcCalls, [unknownOrphanHash]);
  } finally {
    await loop.shutdown();
    await f.cleanup();
  }
});

test("prewarmRestoredContinuationAnchorActivity aborts hung getLogs at deadlineAtMs and signal without stalling or unhandled rejections", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const headerCache = createVerifiedObservedHeaderCache();
    const anchorHash = hash(0x7771);
    const parsed = parseBlockScanObservedHeader(
      makeWireBlock({
        number: 26_691_850,
        blockHash: anchorHash,
        parentHash: hash(0x7770),
        txHashes: [hash(0x8881)],
      }),
      26_691_850,
      1n,
    );
    headerCache.remember(parsed);

    // Case 1: Hung getLogs interrupted by deadlineAtMs, then late-rejecting RPC causes no unhandledRejection.
    let rejectHungDeadline!: (err: Error) => void;
    let deadlineCalls = 0;
    const hungDeadlineProvider: BlockTouchedProvider = {
      getLogs() {
        deadlineCalls++;
        return new Promise<readonly BlockTouchedLog[]>((_resolve, reject) => {
          rejectHungDeadline = reject;
        });
      },
      async send() {
        throw new Error("unexpected send");
      },
    };
    const startedAtMs = Date.now();
    await assert.rejects(
      prewarmRestoredContinuationAnchorActivity({
        headerCache,
        sourceBlockHash: anchorHash,
        activityProvider: hungDeadlineProvider,
        poolManager: POOL_MANAGER,
        resolver: makeResolver(),
        mode: "logs",
        deadlineAtMs: startedAtMs + 40,
      }),
      (err: unknown) => err instanceof StateCallAbortedError && err.kind === "deadline",
    );
    assert.equal(deadlineCalls, 1);
    assert.ok(Date.now() - startedAtMs < 1_000, "hung prewarm must not stall past deadline");

    // Late rejection from orphaned getLogs must be safely swallowed.
    rejectHungDeadline(new Error("late hung RPC socket reset"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);

    // Case 2: Hung getLogs interrupted by AbortSignal, then late-rejecting RPC causes no unhandledRejection.
    let rejectHungAbort!: (err: Error) => void;
    const abortController = new AbortController();
    const hungAbortProvider: BlockTouchedProvider = {
      getLogs() {
        return new Promise<readonly BlockTouchedLog[]>((_resolve, reject) => {
          rejectHungAbort = reject;
        });
      },
      async send() {
        throw new Error("unexpected send");
      },
    };
    const abortReason = new Error("runtime shutting down");
    const prewarmPromise = prewarmRestoredContinuationAnchorActivity({
      headerCache,
      sourceBlockHash: anchorHash,
      activityProvider: hungAbortProvider,
      poolManager: POOL_MANAGER,
      resolver: makeResolver(),
      mode: "logs",
      signal: abortController.signal,
      deadlineAtMs: Date.now() + 10_000,
    });
    setTimeout(() => abortController.abort(abortReason), 20);
    await assert.rejects(prewarmPromise, (err: unknown) => err === abortReason);
    rejectHungAbort(new Error("late hung RPC failure after abort"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
