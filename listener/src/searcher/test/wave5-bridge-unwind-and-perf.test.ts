import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  decodeMdbxDirtyEdgeReqBin,
  decodeMdbxR2ReqBin,
  decodeMdbxR3aReqBin,
  encodeMdbxDirtyEdgeReqBin,
  encodeMdbxDirtyEdgeRespBin,
  encodeMdbxR2RespBin,
  encodeMdbxR3aRespBin,
  MDBX_REQ_FLAG_SKIP_WITNESS,
  type MdbxWireDirtyEdgeReq,
} from "../simulator/hot-wire-codec.js";
import {
  isLoopbackRpcUrl,
  isMdbxHistoricalUnwindEnabled,
  parsePrestateBlockDiffToUnwindPayload,
  RustRevmStateBridge,
  type MdbxBlockPrestateUnwindPayload,
  type MdbxPrestateTxTraceEntry,
  type NativeMdbxRevmEngine,
  type NativeMdbxRevmEngineCtor,
} from "../simulator/rust-revm-state-bridge.js";

const OWNER = "0x1010101010101010101010101010101010101010";
const EXECUTOR = "0x2020202020202020202020202020202020202020";
const POOL = "0x7777777777777777777777777777777777777777";
const FEE_RECIPIENT = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";

function hashOf(byteHex: string): string {
  return `0x${byteHex.repeat(32)}`;
}

function slotHex(n: bigint): string {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

const SAMPLE_ENV = {
  number: 26_692_101,
  timestamp: 1_798_000_012,
  gasLimit: 60_000_000,
  baseFeePerGas: 1_000_000_000,
  feeRecipient: FEE_RECIPIENT,
  excessBlobGas: 0,
};

// ---------------------------------------------------------------------------
// 1. MVW1 MSG 11 MDBX_REQ_FLAG_SKIP_WITNESS Tests
// ---------------------------------------------------------------------------

test("MDBX_REQ_FLAG_SKIP_WITNESS encode/decode round-trip, legacy byte parity, and reserved bit guard", () => {
  assert.equal(MDBX_REQ_FLAG_SKIP_WITNESS, 1 << 4);
  assert.equal(MDBX_REQ_FLAG_SKIP_WITNESS, 16);

  const baseReq: MdbxWireDirtyEdgeReq = {
    chainId: 1,
    parentHash: hashOf("aa"),
    targetEnv: SAMPLE_ENV,
    requiredCodeBundleIds: ["b_owner"],
    sharedStateOverrides: [{ address: OWNER, balance: "0xde0b6b3a7640000" }],
    defaultRecorderCodeBundleId: "b_rec",
    harnessAddresses: [OWNER, EXECUTOR],
    edges: [
      {
        id: "e-0",
        from: OWNER,
        to: POOL,
        data: "0xdeadbeef",
        gasLimit: 500_000,
      },
    ],
    maxThreads: 6,
    deadlineMsFromNow: 2_500,
  };

  // Omitted and false MUST produce byte-for-byte identical legacy wire bytes
  const bufOmitted = encodeMdbxDirtyEdgeReqBin(baseReq);
  const bufFalse = encodeMdbxDirtyEdgeReqBin({ ...baseReq, skipWitness: false });
  assert.deepEqual(bufFalse, bufOmitted, "skipWitness: false must be byte-identical to omitted");
  assert.equal(bufOmitted[7]! & MDBX_REQ_FLAG_SKIP_WITNESS, 0);
  const decOmitted = decodeMdbxDirtyEdgeReqBin(bufOmitted);
  assert.equal(decOmitted.skipWitness, undefined);

  // skipWitness: true sets bit 4 (0x10) with ZERO extra payload bytes
  const bufTrue = encodeMdbxDirtyEdgeReqBin({ ...baseReq, skipWitness: true });
  assert.equal(bufTrue.length, bufOmitted.length, "skipWitness flag must add zero wire bytes");
  assert.equal(bufTrue[7], (bufOmitted[7]! | MDBX_REQ_FLAG_SKIP_WITNESS) & 0xff);
  assert.deepEqual(bufTrue.subarray(8), bufOmitted.subarray(8), "body bytes must be identical");
  const decTrue = decodeMdbxDirtyEdgeReqBin(bufTrue);
  assert.equal(decTrue.skipWitness, true);
  assert.deepEqual(decTrue.harnessAddresses, [OWNER, EXECUTOR]);
  assert.equal(decTrue.defaultRecorderCodeBundleId, "b_rec");

  // All valid MSG 11 header bits (0, 1, 2, 4 => 0x17) round-trip cleanly
  const bufAllFlags = encodeMdbxDirtyEdgeReqBin({
    ...baseReq,
    targetEnv: { ...SAMPLE_ENV, blobBaseFee: "0x3b9aca00" },
    skipWitness: true,
  });
  assert.equal(bufAllFlags[7], 0x17);
  const decAllFlags = decodeMdbxDirtyEdgeReqBin(bufAllFlags);
  assert.equal(decAllFlags.skipWitness, true);
  assert.equal(decAllFlags.targetEnv.blobBaseFee, "0x3b9aca00");

  // Reserved bits (bit 3 = 0x08, bit 5 = 0x20) MUST still be rejected
  const badBit3 = Buffer.from(bufTrue);
  badBit3[7] = badBit3[7]! | 0x08;
  assert.throws(() => decodeMdbxDirtyEdgeReqBin(badBit3), /invalid mdbx_dirty_edge_req_flags/);
  const badBit5 = Buffer.from(bufTrue);
  badBit5[7] = badBit5[7]! | 0x20;
  assert.throws(() => decodeMdbxDirtyEdgeReqBin(badBit5), /invalid mdbx_dirty_edge_req_flags/);
});

test("RustRevmStateBridge.tryPriceDirtyEdgesParallel forwards skipWitness on both binary and JSON paths", async () => {
  const prevBinEnv = process.env.SEARCHER_MDBX_BIN_WIRE;
  let lastBinReq: MdbxWireDirtyEdgeReq | undefined;
  let lastJsonReq: Record<string, unknown> | undefined;

  class SkipWitnessSpyEngine implements NativeMdbxRevmEngine {
    tipStatus(): string {
      return JSON.stringify({ hasMdbx: false });
    }
    checkBlockHash(): number | null {
      return null;
    }
    verifyTip(): string {
      return JSON.stringify({ ok: true });
    }
    registerCodeBundle(): boolean {
      return true;
    }
    setBlockHead(): boolean {
      return true;
    }
    applyVerifiedTipDelta(): string {
      return JSON.stringify({ ok: true });
    }
    seedBlockState(): boolean {
      return true;
    }
    readMdbxAccountRaw(): string {
      return JSON.stringify({ exists: false });
    }
    readMdbxStorageRaw(): string {
      return slotHex(0n);
    }
    readMdbxBytecodeRaw(): string | null {
      return null;
    }
    simulateVictimR1(): string {
      return JSON.stringify({ ok: false });
    }
    async simulateVictimR1Async(): Promise<string> {
      return this.simulateVictimR1();
    }
    executeR2Probes(): string {
      return JSON.stringify({ ok: true, outcomes: [], l2MdbxReads: 0, execMs: 0.1 });
    }
    async executeR2ProbesAsync(): Promise<string> {
      return this.executeR2Probes();
    }
    priceDirtyEdgesParallel(payloadJson: string): string {
      const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
      lastJsonReq = parsed;
      const edges = (parsed.edges as Array<{ id: string }>) ?? [];
      return JSON.stringify({
        ok: true,
        threadsUsed: 4,
        results: edges.map((e) => ({
          id: e.id,
          ok: true,
          status: "0x1",
          gasUsed: "0x5208",
          returnData: "0x01",
          ...(parsed.skipWitness === true ? { unwitnessedAccountRead: true } : {}),
        })),
        l2MdbxReads: 1,
        execMs: 0.2,
      });
    }
    async priceDirtyEdgesParallelAsync(payloadJson: string): Promise<string> {
      return this.priceDirtyEdgesParallel(payloadJson);
    }
    priceDirtyEdgesParallelBin(payload: Buffer): Buffer {
      const req = decodeMdbxDirtyEdgeReqBin(payload);
      lastBinReq = req;
      return encodeMdbxDirtyEdgeRespBin({
        ok: true,
        missingCodeBundleIds: [],
        threadsUsed: 4,
        results: req.edges.map((e) => ({
          id: e.id ?? "",
          ok: true,
          status: "0x1",
          gasUsed: "0x5208",
          returnData: "0x01",
          ...(req.skipWitness === true ? { unwitnessedAccountRead: true } : {}),
        })),
        l2MdbxReads: 1,
        execMs: 0.2,
      });
    }
    async priceDirtyEdgesParallelBinAsync(payload: Buffer): Promise<Buffer> {
      return this.priceDirtyEdgesParallelBin(payload);
    }
    stressReadRandomMdbx(): string {
      return "{}";
    }
    stats(): string {
      return "{}";
    }
  }

  try {
    // Binary path
    delete process.env.SEARCHER_MDBX_BIN_WIRE;
    const bridge = new RustRevmStateBridge({
      mdbxPath: null,
      engineCtor: SkipWitnessSpyEngine as unknown as NativeMdbxRevmEngineCtor,
    });
    const binTrue = await bridge.tryPriceDirtyEdgesParallel({
      parentHash: hashOf("bb"),
      targetEnv: SAMPLE_ENV,
      edges: [{ id: "e1", from: OWNER, to: POOL, data: "0x01" }],
      skipWitness: true,
    });
    assert.equal(binTrue.kind, "executed");
    assert.equal(lastBinReq?.skipWitness, true);
    assert.equal(binTrue.results[0]!.unwitnessedAccountRead, true);

    const binFalse = await bridge.tryPriceDirtyEdgesParallel({
      parentHash: hashOf("bb"),
      targetEnv: SAMPLE_ENV,
      edges: [{ id: "e2", from: OWNER, to: POOL, data: "0x02" }],
      skipWitness: false,
    });
    assert.equal(binFalse.kind, "executed");
    assert.equal(lastBinReq?.skipWitness, undefined);

    // JSON fallback path
    process.env.SEARCHER_MDBX_BIN_WIRE = "0";
    const jsonTrue = await bridge.tryPriceDirtyEdgesParallel({
      parentHash: hashOf("bb"),
      targetEnv: SAMPLE_ENV,
      edges: [{ id: "j1", from: OWNER, to: POOL, data: "0x01" }],
      skipWitness: true,
    });
    assert.equal(jsonTrue.kind, "executed");
    assert.equal(lastJsonReq?.skipWitness, true);

    const jsonOmitted = await bridge.tryPriceDirtyEdgesParallel({
      parentHash: hashOf("bb"),
      targetEnv: SAMPLE_ENV,
      edges: [{ id: "j2", from: OWNER, to: POOL, data: "0x02" }],
    });
    assert.equal(jsonOmitted.kind, "executed");
    assert.equal(lastJsonReq?.skipWitness, undefined);
  } finally {
    if (prevBinEnv === undefined) delete process.env.SEARCHER_MDBX_BIN_WIRE;
    else process.env.SEARCHER_MDBX_BIN_WIRE = prevBinEnv;
  }
});

// ---------------------------------------------------------------------------
// 2. parsePrestateBlockDiffToUnwindPayload First-Touch Semantics Tests
// ---------------------------------------------------------------------------

test("parsePrestateBlockDiffToUnwindPayload enforces multi-tx first-touch, created accounts, zero slots, and code omission", () => {
  const contractAddr = "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa";
  const createdAddr = "0xBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBb";
  const eoaZeroNonce = "0xCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCc";
  const eoaDelegated = "0xDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDd";
  const eoaCleared = "0xEeEeEeEeEeEeEeEeEeEeEeEeEeEeEeEeEeEeEeEe";
  const destroyedAddr = "0xFfFfFfFfFfFfFfFfFfFfFfFfFfFfFfFfFfFfFfFf";
  const partialTouchAddr = "0x1234567890123456789012345678901234567890";

  const s0 = slotHex(0n);
  const s1 = slotHex(1n);
  const s2 = slotHex(2n);
  const sUpper = `0x${"AB".repeat(32)}`;

  const traces: MdbxPrestateTxTraceEntry[] = [
    // tx 0: Reth-shaped `{ txHash, result: { pre, post } }`
    {
      txHash: hashOf("11"),
      result: {
        pre: {
          // Existing contract: balance + storage change, code UNCHANGED (Reth includes code in pre, omits in post)
          [contractAddr]: {
            balance: "0x100",
            nonce: 5,
            code: "0x6080604052",
            storage: {
              [s0]: "0x1111", // modified 0x1111 -> 0x2222
              [s2]: "0x9999", // zeroed in tx0 (present in pre, omitted in post!)
            },
          },
          // EOA whose nonce was 0 (Reth omits nonce in pre when 0) and sends its first tx
          [eoaZeroNonce]: {
            balance: "0x500",
          },
          // Existing EOA gaining EIP-7702 delegation in tx0 (no pre.code, post.code present)
          [eoaDelegated]: {
            balance: "0x300",
            nonce: 10,
          },
          // Existing EOA clearing EIP-7702 delegation to 0x
          [eoaCleared]: {
            balance: "0x400",
            nonce: 7,
            code: "0xef0100111111111111111111111111111111111111",
          },
          // Existing contract destroyed in tx0 (absent from post)
          [destroyedAddr]: {
            balance: "0x50",
            nonce: 1,
            code: "0x6000ff",
            storage: { [s0]: "0x77" },
          },
          // Partial touch: tx0 only modifies storage, leaves balance/nonce untouched
          [partialTouchAddr]: {
            storage: { [s0]: "0x10" },
          },
        },
        post: {
          [contractAddr.toLowerCase()]: {
            balance: "0x200",
            storage: {
              [s0]: "0x2222",
              [s1]: "0xaaaa", // newly written slot (absent in pre -> pre-value was "0x0"!)
              [sUpper]: "0xbbbb", // uppercase slot key written from 0
            },
          },
          // Brand-new contract created in tx0 (present ONLY in post!)
          [createdAddr]: {
            balance: "0x10",
            nonce: 1,
            code: "0x6001600055",
            storage: {
              [s0]: "0x01",
            },
          },
          [eoaZeroNonce]: {
            balance: "0x450",
            nonce: 1,
          },
          [eoaDelegated]: {
            balance: "0x290",
            nonce: 11,
            code: "0xef0100222222222222222222222222222222222222",
          },
          [eoaCleared]: {
            balance: "0x390",
            nonce: 8,
            code: "0x",
          },
          [partialTouchAddr]: {
            storage: { [s0]: "0x20" },
          },
        },
      },
    },
    // tx 1: Reth-shaped `{ txHash, result: { pre, post } }` — overwrites earlier accounts/slots; first-touch MUST win!
    {
      txHash: hashOf("22"),
      result: {
        pre: {
          [contractAddr.toLowerCase()]: {
            balance: "0x200",
            nonce: 5,
            code: "0x6080604052",
            storage: {
              [s0]: "0x2222", // MUST NOT overwrite tx0's "0x1111"
              [s1]: "0xaaaa", // MUST NOT overwrite tx0's "0x0"
              [s2]: "0x0000", // MUST NOT overwrite tx0's "0x9999"
            },
          },
          // Newly created account touched again in tx1 — MUST stay deleted: true!
          [createdAddr.toLowerCase()]: {
            balance: "0x10",
            nonce: 1,
            code: "0x6001600055",
            storage: { [s0]: "0x01" },
          },
          // EOA delegated in tx0 gets re-delegated in tx1 — MUST keep pre-block code: "0x"!
          [eoaDelegated.toLowerCase()]: {
            balance: "0x290",
            nonce: 11,
            code: "0xef0100222222222222222222222222222222222222",
          },
          // Partial touch now modifies balance & nonce — earliest pre-values MUST be filled!
          [partialTouchAddr]: {
            balance: "0x777",
            nonce: "0x9",
            code: "0x6000",
          },
        },
        post: {
          [contractAddr.toLowerCase()]: {
            balance: "0x300",
            code: "0x6080604052", // identical code in pre & post -> still unchanged -> omit code!
            storage: {
              [s0]: "0x3333",
              [s1]: "0xcccc",
              [s2]: "0xdddd",
            },
          },
          [createdAddr.toLowerCase()]: {
            balance: "0x20",
            storage: { [s0]: "0x02" },
          },
          [eoaDelegated.toLowerCase()]: {
            balance: "0x280",
            nonce: 12,
            code: "0xef0100333333333333333333333333333333333333",
          },
          [partialTouchAddr]: {
            balance: "0x888",
            nonce: 10,
          },
        },
      },
    },
  ];

  const payload = parsePrestateBlockDiffToUnwindPayload(
    26_692_100,
    hashOf("AB"),
    hashOf("CD"),
    traces,
    [hashOf("11"), hashOf("22")],
  );
  assert.notEqual(payload, null);
  assert.equal(payload!.blockNumber, 26_692_100);
  assert.equal(payload!.blockHash, hashOf("ab"));
  assert.equal(payload!.parentHash, hashOf("cd"));

  const accByAddr = new Map(payload!.preAccounts.map((a) => [a.address, a]));
  const slotByKey = new Map(payload!.preStorages.map((s) => [`${s.address}:${s.slot}`, s.value]));

  // Contract: first-touch balance/nonce, unchanged code omitted cleanly (code: undefined)
  const contractPatch = accByAddr.get(contractAddr.toLowerCase());
  assert.deepEqual(contractPatch, {
    address: contractAddr.toLowerCase(),
    deleted: false,
    balance: "0x100",
    nonce: 5,
  });
  assert.equal("code" in contractPatch!, false, "unchanged contract code must be omitted");

  // Created account stays deleted: true across multi-tx edits
  assert.deepEqual(accByAddr.get(createdAddr.toLowerCase()), {
    address: createdAddr.toLowerCase(),
    deleted: true,
  });

  // Zero-nonce EOA records nonce: 0 when omitted in pre and set in post
  assert.deepEqual(accByAddr.get(eoaZeroNonce.toLowerCase()), {
    address: eoaZeroNonce.toLowerCase(),
    deleted: false,
    balance: "0x500",
    nonce: 0,
  });

  // Existing EOA gaining EIP-7702 code records code: "0x" (and tx1 cannot overwrite it)
  assert.deepEqual(accByAddr.get(eoaDelegated.toLowerCase()), {
    address: eoaDelegated.toLowerCase(),
    deleted: false,
    balance: "0x300",
    nonce: 10,
    code: "0x",
  });

  // Existing EOA clearing EIP-7702 code retains pre.code
  assert.deepEqual(accByAddr.get(eoaCleared.toLowerCase()), {
    address: eoaCleared.toLowerCase(),
    deleted: false,
    balance: "0x400",
    nonce: 7,
    code: "0xef0100111111111111111111111111111111111111",
  });

  // Destroyed contract retains balance, nonce, and code
  assert.deepEqual(accByAddr.get(destroyedAddr.toLowerCase()), {
    address: destroyedAddr.toLowerCase(),
    deleted: false,
    balance: "0x50",
    nonce: 1,
    code: "0x6000ff",
  });

  // Partial touch fills missing earliest balance & hex nonce from tx1 while keeping code omitted
  assert.deepEqual(accByAddr.get(partialTouchAddr.toLowerCase()), {
    address: partialTouchAddr.toLowerCase(),
    deleted: false,
    balance: "0x777",
    nonce: 9,
  });

  // Storage first-touch assertions
  assert.equal(slotByKey.get(`${contractAddr.toLowerCase()}:${s0}`), "0x1111");
  assert.equal(slotByKey.get(`${contractAddr.toLowerCase()}:${s1}`), "0x0");
  assert.equal(slotByKey.get(`${contractAddr.toLowerCase()}:${s2}`), "0x9999");
  assert.equal(slotByKey.get(`${contractAddr.toLowerCase()}:${sUpper.toLowerCase()}`), "0x0");
  assert.equal(slotByKey.get(`${createdAddr.toLowerCase()}:${s0}`), "0x0");
  assert.equal(slotByKey.get(`${destroyedAddr.toLowerCase()}:${s0}`), "0x77");
  assert.equal(slotByKey.get(`${partialTouchAddr.toLowerCase()}:${s0}`), "0x10");
});

// ---------------------------------------------------------------------------
// 3. Automatic Loopback Prestate Unwind & Fail-Closed Guards
// ---------------------------------------------------------------------------

interface MockChainBlock {
  readonly number: number;
  readonly hash: string;
  readonly parentHash: string;
  readonly transactions?: readonly string[] | null;
  readonly traces: readonly unknown[];
}

async function startMockLoopbackRpc(
  blocksByNumber: Map<number, MockChainBlock>,
  options: { readonly traceDelayMs?: number; readonly redirectTo?: string } = {},
): Promise<{
  readonly url: string;
  readonly counts: { readonly byNumber: Map<number, number>; readonly byHash: Map<string, number> };
  close(): Promise<void>;
}> {
  const byNumber = new Map<number, number>();
  const byHash = new Map<string, number>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        if (options.redirectTo) {
          res.writeHead(302, { location: options.redirectTo });
          res.end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id: number;
          method: string;
          params: unknown[];
        };
        const respond = (payload: Record<string, unknown>) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...payload }));
        };
        if (body.method === "eth_getBlockByNumber") {
          const num = Number(body.params[0]);
          byNumber.set(num, (byNumber.get(num) ?? 0) + 1);
          const blk = blocksByNumber.get(num);
          if (!blk) {
            respond({ result: null });
            return;
          }
          const defaultTxHashes = blk.traces.map((t, idx) => {
            const txHash =
              t && typeof t === "object" && "txHash" in t && typeof (t as { txHash?: unknown }).txHash === "string"
                ? (t as { txHash: string }).txHash
                : hashOf(((idx + 1) & 0xff).toString(16).padStart(2, "0"));
            return txHash;
          });
          respond({
            result: {
              number: `0x${blk.number.toString(16)}`,
              hash: blk.hash,
              parentHash: blk.parentHash,
              ...(blk.transactions === null
                ? {}
                : { transactions: blk.transactions ?? defaultTxHashes }),
              withdrawals: [],
            },
          });
          return;
        }
        if (body.method === "debug_traceBlockByHash") {
          const bHash = String(body.params[0]).toLowerCase();
          byHash.set(bHash, (byHash.get(bHash) ?? 0) + 1);
          if (options.traceDelayMs) {
            await new Promise((r) => setTimeout(r, options.traceDelayMs));
          }
          const blk = Array.from(blocksByNumber.values()).find(
            (b) => b.hash.toLowerCase() === bHash,
          );
          if (!blk) {
            respond({ error: { code: -32000, message: "block not found" } });
            return;
          }
          respond({ result: blk.traces });
          return;
        }
        respond({ error: { code: -32601, message: `unexpected method ${body.method}` } });
      })();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    counts: { byNumber, byHash },
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function createUnwindMockEngineCtor(config: {
  persistedBlock: number;
  tipBlockHash: string | null;
  stateMaskingActive?: boolean;
  supportPushUnwind?: boolean;
  forceAlwaysStale?: boolean;
}): {
  readonly ctor: NativeMdbxRevmEngineCtor;
  readonly pushedPayloads: MdbxBlockPrestateUnwindPayload[];
  readonly calls: { de: number; r2: number; r3a: number };
  readonly receivedDeadlines: {
    readonly de: Array<number | undefined>;
    readonly r2: Array<number | undefined>;
    readonly r3a: Array<number | undefined>;
  };
  setTip(persistedBlock: number, tipBlockHash: string | null): void;
} {
  let persistedBlock = config.persistedBlock;
  let tipBlockHash = config.tipBlockHash;
  const pushedByHash = new Map<string, MdbxBlockPrestateUnwindPayload>();
  const pushedPayloads: MdbxBlockPrestateUnwindPayload[] = [];
  const calls = { de: 0, r2: 0, r3a: 0 };
  const receivedDeadlines = {
    de: [] as Array<number | undefined>,
    r2: [] as Array<number | undefined>,
    r3a: [] as Array<number | undefined>,
  };

  const canResolveParent = (parentHash: string): boolean => {
    if (config.forceAlwaysStale) return false;
    const target = parentHash.toLowerCase();
    if (tipBlockHash && target === tipBlockHash.toLowerCase()) return true;
    // Walk pushed unwind chain backward from tipBlockHash -> target
    let cur = tipBlockHash?.toLowerCase() ?? "";
    let steps = 0;
    while (cur && steps < 64) {
      const entry = pushedByHash.get(cur);
      if (!entry) return false;
      if (entry.parentHash.toLowerCase() === target) return true;
      cur = entry.parentHash.toLowerCase();
      steps++;
    }
    return false;
  };

  class UnwindMockEngine implements NativeMdbxRevmEngine {
    tipStatus(): string {
      return JSON.stringify({
        hasMdbx: true,
        layout: "v2-hashed",
        persistedBlock,
        stateMaskingActive: config.stateMaskingActive === true,
        tipBlockHash,
      });
    }
    checkBlockHash(): number | null {
      return null;
    }
    verifyTip(parentHashHex: string): string {
      return JSON.stringify({
        ok: canResolveParent(parentHashHex),
        staleTip: !canResolveParent(parentHashHex),
      });
    }
    registerCodeBundle(): boolean {
      return true;
    }
    setBlockHead(): boolean {
      return true;
    }
    applyVerifiedTipDelta(): string {
      return JSON.stringify({ ok: true });
    }
    seedBlockState(): boolean {
      return true;
    }
    readMdbxAccountRaw(): string {
      return JSON.stringify({ exists: false });
    }
    readMdbxStorageRaw(): string {
      return slotHex(0n);
    }
    readMdbxBytecodeRaw(): string | null {
      return null;
    }
    simulateVictimR1(): string {
      return JSON.stringify({ ok: false, fallbackReason: "unused" });
    }
    async simulateVictimR1Async(): Promise<string> {
      return this.simulateVictimR1();
    }
    executeR2Probes(): string {
      return JSON.stringify({ ok: false, fallbackReason: "unused" });
    }
    async executeR2ProbesAsync(): Promise<string> {
      return this.executeR2Probes();
    }
    executeR2ProbesBin(payload: Buffer): Buffer {
      calls.r2++;
      const req = decodeMdbxR2ReqBin(payload);
      receivedDeadlines.r2.push(req.deadlineMsFromNow);
      if (!canResolveParent(req.parentHash)) {
        return encodeMdbxR2RespBin({
          ok: false,
          staleTip: true,
          fallbackReason: `stale_tip:parent=${req.parentHash}`,
          missingCodeBundleIds: [],
          outcomes: [],
          l2MdbxReads: 0,
          execMs: 0.1,
        });
      }
      return encodeMdbxR2RespBin({
        ok: true,
        missingCodeBundleIds: [],
        outcomes: req.envelopes.map((e) => ({
          id: e.id ?? "",
          ok: true,
          calls: [{ status: "0x1", gasUsed: "0x5208", returnData: "0x01" }],
        })),
        l2MdbxReads: 2,
        execMs: 0.3,
      });
    }
    async executeR2ProbesBinAsync(payload: Buffer): Promise<Buffer> {
      return this.executeR2ProbesBin(payload);
    }
    executeR3aSizingBin(payload: Buffer): Buffer {
      calls.r3a++;
      const req = decodeMdbxR3aReqBin(payload);
      receivedDeadlines.r3a.push(req.deadlineMsFromNow);
      if (!canResolveParent(req.parentHash)) {
        return encodeMdbxR3aRespBin({
          ok: false,
          staleTip: true,
          fallbackReason: `stale_tip:parent=${req.parentHash}`,
          missingCodeBundleIds: [],
          cycles: [],
          l2MdbxReads: 0,
          execMs: 0.1,
        });
      }
      return encodeMdbxR3aRespBin({
        ok: true,
        missingCodeBundleIds: [],
        cycles: req.cycles.map((c) => ({
          id: c.id ?? "",
          ok: true,
          trials: [
            {
              amountHex: "0x10",
              ok: true,
              status: "0x1",
              gasUsed: "0x5208",
              preBalance: "0x0",
              postBalance: "0x10",
              grossProfit: "0x10",
              returnData: "0x01",
            },
          ],
        })),
        l2MdbxReads: 2,
        execMs: 0.3,
      });
    }
    async executeR3aSizingBinAsync(payload: Buffer): Promise<Buffer> {
      return this.executeR3aSizingBin(payload);
    }
    priceDirtyEdgesParallel(): string {
      return JSON.stringify({ ok: false, fallbackReason: "unused" });
    }
    async priceDirtyEdgesParallelAsync(): Promise<string> {
      return this.priceDirtyEdgesParallel();
    }
    priceDirtyEdgesParallelBin(payload: Buffer): Buffer {
      calls.de++;
      const req = decodeMdbxDirtyEdgeReqBin(payload);
      receivedDeadlines.de.push(req.deadlineMsFromNow);
      if (!canResolveParent(req.parentHash)) {
        return encodeMdbxDirtyEdgeRespBin({
          ok: false,
          staleTip: true,
          fallbackReason: `stale_tip:parent=${req.parentHash}`,
          missingCodeBundleIds: [],
          threadsUsed: 0,
          results: [],
          l2MdbxReads: 0,
          execMs: 0.1,
        });
      }
      return encodeMdbxDirtyEdgeRespBin({
        ok: true,
        missingCodeBundleIds: [],
        threadsUsed: 4,
        results: req.edges.map((e) => ({
          id: e.id ?? "",
          ok: true,
          status: "0x1",
          gasUsed: "0x5208",
          returnData: "0x01",
        })),
        l2MdbxReads: 2,
        execMs: 0.4,
      });
    }
    async priceDirtyEdgesParallelBinAsync(payload: Buffer): Promise<Buffer> {
      return this.priceDirtyEdgesParallelBin(payload);
    }
    stressReadRandomMdbx(): string {
      return "{}";
    }
    stats(): string {
      return "{}";
    }
  }

  if (config.supportPushUnwind !== false) {
    (UnwindMockEngine.prototype as NativeMdbxRevmEngine).pushBlockPrestateUnwind = function (
      payloadJson: string,
    ): boolean {
      const payload = JSON.parse(payloadJson) as MdbxBlockPrestateUnwindPayload;
      pushedByHash.set(payload.blockHash.toLowerCase(), payload);
      pushedPayloads.push(payload);
      return true;
    };
  }

  return {
    ctor: UnwindMockEngine as unknown as NativeMdbxRevmEngineCtor,
    pushedPayloads,
    calls,
    receivedDeadlines,
    setTip(nextBlock: number, nextHash: string | null) {
      persistedBlock = nextBlock;
      tipBlockHash = nextHash;
    },
  };
}

test("isLoopbackRpcUrl and isMdbxHistoricalUnwindEnabled gate strictly on loopback HTTP(S) and env flag", () => {
  assert.equal(isLoopbackRpcUrl("http://127.0.0.1:8545"), true);
  assert.equal(isLoopbackRpcUrl("https://127.0.0.1:8545"), true);
  assert.equal(isLoopbackRpcUrl("http://localhost:8545"), true);
  assert.equal(isLoopbackRpcUrl("http://[::1]:8545"), true);
  assert.equal(isLoopbackRpcUrl("http://0.0.0.0:8545"), false, "0.0.0.0 must be rejected (P1-06)");
  assert.equal(isLoopbackRpcUrl("http://foo.localhost:8545"), false, "*.localhost must be rejected (P1-06)");
  assert.equal(isLoopbackRpcUrl("http://127.0.0.2:8545"), false);
  assert.equal(isLoopbackRpcUrl("https://eth-mainnet.g.alchemy.com/v2/secret"), false);
  assert.equal(isLoopbackRpcUrl("http://10.0.0.5:8545"), false);
  assert.equal(isLoopbackRpcUrl("ws://127.0.0.1:8546"), false);
  assert.equal(isLoopbackRpcUrl("not-a-url"), false);

  assert.equal(isMdbxHistoricalUnwindEnabled({}), true);
  assert.equal(isMdbxHistoricalUnwindEnabled({ SEARCHER_MDBX_HISTORICAL_UNWIND: "1" }), true);
  assert.equal(isMdbxHistoricalUnwindEnabled({ SEARCHER_MDBX_HISTORICAL_UNWIND: "0" }), false);
  assert.equal(isMdbxHistoricalUnwindEnabled({ SEARCHER_MDBX_HISTORICAL_UNWIND: "false" }), false);
});

test("RustRevmStateBridge auto-unwinds staleTip across concurrent callers with ONE RPC fetch per block, incremental advance, and R2/R3a hooks", async () => {
  const h100 = hashOf("10");
  const h101 = hashOf("11");
  const h102 = hashOf("12");
  const h103 = hashOf("13");
  const h104 = hashOf("14");

  const blocks = new Map<number, MockChainBlock>([
    [
      101,
      {
        number: 101,
        hash: h101,
        parentHash: h100,
        traces: [
          {
            txHash: hashOf("a1"),
            result: {
              pre: { [POOL]: { balance: "0x10", storage: { [slotHex(0n)]: "0x1" } } },
              post: { [POOL]: { balance: "0x10", storage: { [slotHex(0n)]: "0x2" } } },
            },
          },
        ],
      },
    ],
    [
      102,
      {
        number: 102,
        hash: h102,
        parentHash: h101,
        traces: [
          {
            txHash: hashOf("a2"),
            result: {
              pre: { [POOL]: { balance: "0x10", storage: { [slotHex(0n)]: "0x2" } } },
              post: { [POOL]: { balance: "0x10", storage: { [slotHex(0n)]: "0x3" } } },
            },
          },
        ],
      },
    ],
    [
      103,
      {
        number: 103,
        hash: h103,
        parentHash: h102,
        traces: [
          {
            txHash: hashOf("a3"),
            result: {
              pre: { [POOL]: { balance: "0x10", storage: { [slotHex(0n)]: "0x3" } } },
              post: { [POOL]: { balance: "0x10", storage: { [slotHex(0n)]: "0x4" } } },
            },
          },
        ],
      },
    ],
    [
      104,
      {
        number: 104,
        hash: h104,
        parentHash: h103,
        traces: [
          {
            txHash: hashOf("a4"),
            result: {
              pre: { [POOL]: { balance: "0x10", storage: { [slotHex(0n)]: "0x4" } } },
              post: { [POOL]: { balance: "0x10", storage: { [slotHex(0n)]: "0x5" } } },
            },
          },
        ],
      },
    ],
  ]);

  const rpc = await startMockLoopbackRpc(blocks, { traceDelayMs: 15 });
  try {
    const mock = createUnwindMockEngineCtor({
      persistedBlock: 103,
      tipBlockHash: h103,
    });
    const bridge = new RustRevmStateBridge({
      mdbxPath: null,
      rpcUrl: rpc.url,
      historicalUnwindEnabled: true,
      engineCtor: mock.ctor,
    });

    // Fire 12 concurrent DirtyEdge calls anchored at block 100 while MDBX is at 103!
    const concurrentResults = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        bridge.tryPriceDirtyEdgesParallel({
          parentNumber: 100,
          parentHash: h100,
          targetEnv: SAMPLE_ENV,
          edges: [{ id: `edge-${idx}`, from: OWNER, to: POOL, data: "0x01" }],
          skipWitness: true,
        }),
      ),
    );
    for (const r of concurrentResults) {
      assert.equal(r.kind, "executed");
    }

    // Deduplication invariant: ONLY ONE header + trace fetch per block (101, 102, 103)!
    assert.equal(rpc.counts.byNumber.get(101), 1);
    assert.equal(rpc.counts.byNumber.get(102), 1);
    assert.equal(rpc.counts.byNumber.get(103), 1);
    assert.equal(rpc.counts.byHash.get(h101), 1);
    assert.equal(rpc.counts.byHash.get(h102), 1);
    assert.equal(rpc.counts.byHash.get(h103), 1);
    assert.equal(mock.pushedPayloads.length, 3);

    const m1 = bridge.stats();
    assert.equal(m1.historicalUnwindBlocksPushed, 3);
    assert.equal(m1.historicalUnwindRetryHits, 12);
    assert.equal(m1.blockPricingHits, 12);
    assert.equal(m1.blockPricingFallbacks, 0);

    // Tip advances 103 -> 104: R2 call anchored at 100 fetches ONLY block 104 (0 re-fetches of 101..103!)
    mock.setTip(104, h104);
    const r2Res = await bridge.tryExecuteR2Envelopes({
      parentNumber: 100,
      parentHash: h100,
      targetEnv: SAMPLE_ENV,
      envelopes: [{ id: "r2-0", calls: [{ from: OWNER, to: POOL, data: "0x01" }] }],
    });
    assert.equal(r2Res.kind, "executed");
    assert.equal(rpc.counts.byNumber.get(104), 1);
    assert.equal(rpc.counts.byHash.get(h104), 1);
    assert.equal(rpc.counts.byNumber.get(103), 1, "already-pushed block 103 must NOT be re-fetched");
    assert.equal(rpc.counts.byHash.get(h103), 1);
    assert.equal(bridge.getMetrics().historicalUnwindBlocksPushed, 4);
    assert.equal(bridge.getMetrics().historicalUnwindRetryHits, 13);

    // R3a call anchored at 100 hits immediately (already unwound), and if tip advances again would auto-unwind
    const r3aRes = await bridge.tryExecuteR3aBatch({
      parentNumber: 100,
      parentHash: h100,
      targetEnv: SAMPLE_ENV,
      cycles: [{ id: "c0", profitToken: POOL, executor: EXECUTOR, owner: OWNER, calls: [] }],
    });
    assert.equal(r3aRes.kind, "executed");
  } finally {
    await rpc.close();
  }
});

test("RustRevmStateBridge auto-unwind retries R3a once on staleTip and never infinite-loops when retry still reports staleTip", async () => {
  const h100 = hashOf("20");
  const h101 = hashOf("21");
  const blocks = new Map<number, MockChainBlock>([
    [101, { number: 101, hash: h101, parentHash: h100, traces: [] }],
  ]);
  const rpc = await startMockLoopbackRpc(blocks);
  try {
    // 1. R3a succeeds on single unwind retry
    const okMock = createUnwindMockEngineCtor({ persistedBlock: 101, tipBlockHash: h101 });
    const okBridge = new RustRevmStateBridge({
      mdbxPath: null,
      rpcUrl: rpc.url,
      historicalUnwindEnabled: true,
      engineCtor: okMock.ctor,
    });
    const r3a = await okBridge.tryExecuteR3aBatch({
      parentNumber: 100,
      parentHash: h100,
      targetEnv: SAMPLE_ENV,
      cycles: [{ id: "c1", profitToken: POOL, executor: EXECUTOR, owner: OWNER, calls: [] }],
    });
    assert.equal(r3a.kind, "executed");
    assert.equal(okMock.calls.r3a, 2, "must attempt once + retry once after unwind");
    assert.equal(okBridge.stats().historicalUnwindRetryHits, 1);

    // 2. If retry STILL returns staleTip, MUST stop after exactly 1 retry (2 total engine calls)
    const stuckMock = createUnwindMockEngineCtor({
      persistedBlock: 101,
      tipBlockHash: h101,
      forceAlwaysStale: true,
    });
    const stuckBridge = new RustRevmStateBridge({
      mdbxPath: null,
      rpcUrl: rpc.url,
      historicalUnwindEnabled: true,
      engineCtor: stuckMock.ctor,
    });
    const fb = await stuckBridge.tryPriceDirtyEdgesParallel({
      parentNumber: 100,
      parentHash: h100,
      targetEnv: SAMPLE_ENV,
      edges: [{ id: "e-stuck", from: OWNER, to: POOL, data: "0x01" }],
    });
    assert.equal(fb.kind, "fallback");
    assert.equal(fb.staleTip, true);
    assert.equal(stuckMock.calls.de, 2, "must retry EXACTLY ONCE and never loop");
    assert.equal(stuckBridge.stats().blockPricingFallbacks, 1);
    assert.equal(stuckBridge.stats().historicalUnwindRetryHits, 0);
  } finally {
    await rpc.close();
  }
});

test("RustRevmStateBridge fails closed on remote RPC URL, env opt-out, depth > maxDepth, broken hash linkage, and unsupported engine", async () => {
  const h100 = hashOf("30");
  const h101 = hashOf("31");
  const h102 = hashOf("32");
  const hReorged = hashOf("99");

  // Chain with BROKEN linkage: block 102 says parentHash=h101, but block 101 says parentHash=hReorged (!== h100)
  const brokenBlocks = new Map<number, MockChainBlock>([
    [101, { number: 101, hash: h101, parentHash: hReorged, traces: [] }],
    [102, { number: 102, hash: h102, parentHash: h101, traces: [] }],
  ]);
  const rpc = await startMockLoopbackRpc(brokenBlocks);
  try {
    // A. Remote (non-loopback) RPC URL -> MUST fail closed with ZERO calls
    const remoteMock = createUnwindMockEngineCtor({ persistedBlock: 102, tipBlockHash: h102 });
    const remoteBridge = new RustRevmStateBridge({
      mdbxPath: null,
      rpcUrl: "https://eth-mainnet.g.alchemy.com/v2/never-call-remote",
      historicalUnwindEnabled: true,
      engineCtor: remoteMock.ctor,
    });
    assert.equal(await remoteBridge.ensureHistoricalUnwindForParent(100, h100), false);
    const remoteDe = await remoteBridge.tryPriceDirtyEdgesParallel({
      parentNumber: 100,
      parentHash: h100,
      targetEnv: SAMPLE_ENV,
      edges: [{ id: "e-rem", from: OWNER, to: POOL, data: "0x01" }],
    });
    assert.equal(remoteDe.kind, "fallback");
    assert.equal(remoteMock.calls.de, 1, "remote RPC must not trigger unwind or retry");

    // B. Broken hash linkage -> fails closed, pushes ZERO unwinds, runs ZERO debug_traceBlockByHash!
    const brokenMock = createUnwindMockEngineCtor({ persistedBlock: 102, tipBlockHash: h102 });
    const brokenBridge = new RustRevmStateBridge({
      mdbxPath: null,
      rpcUrl: rpc.url,
      historicalUnwindEnabled: true,
      engineCtor: brokenMock.ctor,
    });
    assert.equal(await brokenBridge.ensureHistoricalUnwindForParent(100, h100), false);
    assert.equal(brokenMock.pushedPayloads.length, 0, "broken linkage must never push unwind blocks");
    assert.equal(rpc.counts.byHash.size, 0, "broken header chain must abort before tracing");

    // C. Depth > maxDepth -> fails closed with ZERO new RPC calls
    const beforeNumCount = rpc.counts.byNumber.size;
    assert.equal(await brokenBridge.ensureHistoricalUnwindForParent(100, h100, 1), false);
    assert.equal(await brokenBridge.ensureHistoricalUnwindForParent(102, h102, 32), false);
    assert.equal(rpc.counts.byNumber.size, beforeNumCount);

    // D. Engine lacking pushBlockPrestateUnwind -> fails closed cleanly
    const noPushMock = createUnwindMockEngineCtor({
      persistedBlock: 102,
      tipBlockHash: h102,
      supportPushUnwind: false,
    });
    const noPushBridge = new RustRevmStateBridge({
      mdbxPath: null,
      rpcUrl: rpc.url,
      historicalUnwindEnabled: true,
      engineCtor: noPushMock.ctor,
    });
    assert.equal(await noPushBridge.ensureHistoricalUnwindForParent(100, h100), false);

    // E. stateMaskingActive === true -> fails closed cleanly
    const maskedMock = createUnwindMockEngineCtor({
      persistedBlock: 102,
      tipBlockHash: h102,
      stateMaskingActive: true,
    });
    const maskedBridge = new RustRevmStateBridge({
      mdbxPath: null,
      rpcUrl: rpc.url,
      historicalUnwindEnabled: true,
      engineCtor: maskedMock.ctor,
    });
    assert.equal(await maskedBridge.ensureHistoricalUnwindForParent(100, h100), false);

    // F. SEARCHER_MDBX_HISTORICAL_UNWIND=0 disables auto-unwind even on loopback
    const prevFlag = process.env.SEARCHER_MDBX_HISTORICAL_UNWIND;
    process.env.SEARCHER_MDBX_HISTORICAL_UNWIND = "0";
    try {
      const optOutBridge = new RustRevmStateBridge({
        mdbxPath: null,
        rpcUrl: rpc.url,
        engineCtor: brokenMock.ctor,
      });
      assert.equal(await optOutBridge.ensureHistoricalUnwindForParent(100, h100), false);
    } finally {
      if (prevFlag === undefined) delete process.env.SEARCHER_MDBX_HISTORICAL_UNWIND;
      else process.env.SEARCHER_MDBX_HISTORICAL_UNWIND = prevFlag;
    }
  } finally {
    await rpc.close();
  }
});

// ---------------------------------------------------------------------------
// 4. Post-Astra P0-02, P0-04, P1-06 Regression Tests
// ---------------------------------------------------------------------------

test("P0-02: retry receives strictly reduced remaining deadlineMsFromNow and expired/aborted callers exit shared unwind without canceling valid peers", async () => {
  const h100 = hashOf("40");
  const h101 = hashOf("41");
  const blocks = new Map<number, MockChainBlock>([
    [
      101,
      {
        number: 101,
        hash: h101,
        parentHash: h100,
        transactions: [hashOf("f1")],
        traces: [
          {
            txHash: hashOf("f1"),
            result: {
              pre: { [POOL]: { balance: "0x10", storage: { [slotHex(0n)]: "0x1" } } },
              post: { [POOL]: { balance: "0x10", storage: { [slotHex(0n)]: "0x2" } } },
            },
          },
        ],
      },
    ],
  ]);

  const rpc = await startMockLoopbackRpc(blocks, { traceDelayMs: 120 });
  try {
    // Part A: Pre-aborted signal and expired deadline skip native dispatch & unwind completely
    const preMock = createUnwindMockEngineCtor({ persistedBlock: 101, tipBlockHash: h101 });
    const preBridge = new RustRevmStateBridge({
      mdbxPath: null,
      rpcUrl: rpc.url,
      historicalUnwindEnabled: true,
      engineCtor: preMock.ctor,
    });
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();

    const abortedDe = await preBridge.tryPriceDirtyEdgesParallel({
      parentNumber: 100,
      parentHash: h100,
      targetEnv: SAMPLE_ENV,
      edges: [{ id: "e-aborted", from: OWNER, to: POOL, data: "0x01" }],
      deadlineMsFromNow: 500,
      signal: abortedCtrl.signal,
    });
    assert.equal(abortedDe.kind, "fallback");
    assert.equal(abortedDe.reason, "aborted");

    const expiredR2 = await preBridge.tryExecuteR2Envelopes({
      parentNumber: 100,
      parentHash: h100,
      targetEnv: SAMPLE_ENV,
      envelopes: [{ id: "r2-exp", calls: [{ from: OWNER, to: POOL, data: "0x01" }] }],
      deadlineMsFromNow: 0,
    });
    assert.equal(expiredR2.kind, "fallback");
    assert.equal(expiredR2.reason, "deadline-expired");

    const abortedR3a = await preBridge.tryExecuteR3aBatch({
      parentNumber: 100,
      parentHash: h100,
      targetEnv: SAMPLE_ENV,
      cycles: [{ id: "c-aborted", profitToken: POOL, executor: EXECUTOR, owner: OWNER, calls: [] }],
      deadlineMsFromNow: 500,
      signal: abortedCtrl.signal,
    });
    assert.equal(abortedR3a.kind, "fallback");
    assert.equal(abortedR3a.reason, "aborted");
    assert.equal(preMock.calls.de + preMock.calls.r2 + preMock.calls.r3a, 0);
    assert.equal(rpc.counts.byNumber.size + rpc.counts.byHash.size, 0);

    // Part B: Shared unwind wait isolation + strictly reduced retry deadline across concurrent callers
    const mock = createUnwindMockEngineCtor({ persistedBlock: 101, tipBlockHash: h101 });
    const bridge = new RustRevmStateBridge({
      mdbxPath: null,
      rpcUrl: rpc.url,
      historicalUnwindEnabled: true,
      engineCtor: mock.ctor,
    });

    const caller2Ctrl = new AbortController();
    const abortTimer = setTimeout(() => caller2Ctrl.abort(), 35);
    abortTimer.unref?.();

    const t0 = Date.now();
    let caller1ElapsedMs = 0;
    let caller2ElapsedMs = 0;

    const pCaller1Expired = bridge
      .tryExecuteR3aBatch({
        parentNumber: 100,
        parentHash: h100,
        targetEnv: SAMPLE_ENV,
        cycles: [{ id: "c-exp", profitToken: POOL, executor: EXECUTOR, owner: OWNER, calls: [] }],
        deadlineMsFromNow: 30,
      })
      .then((res) => {
        caller1ElapsedMs = Date.now() - t0;
        return res;
      });

    const pCaller2Aborted = bridge
      .tryExecuteR2Envelopes({
        parentNumber: 100,
        parentHash: h100,
        targetEnv: SAMPLE_ENV,
        envelopes: [{ id: "r2-ab", calls: [{ from: OWNER, to: POOL, data: "0x01" }] }],
        deadlineMsFromNow: 2_000,
        signal: caller2Ctrl.signal,
      })
      .then((res) => {
        caller2ElapsedMs = Date.now() - t0;
        return res;
      });

    const pCaller3Valid = bridge.tryPriceDirtyEdgesParallel({
      parentNumber: 100,
      parentHash: h100,
      targetEnv: SAMPLE_ENV,
      edges: [{ id: "e-valid", from: OWNER, to: POOL, data: "0x01" }],
      deadlineMsFromNow: 2_000,
    });

    const [res1, res2, res3] = await Promise.all([
      pCaller1Expired,
      pCaller2Aborted,
      pCaller3Valid,
    ]);
    clearTimeout(abortTimer);

    // Caller 1 (even though it initiated the shared unwind!) exits immediately on deadline expiry
    assert.equal(res1.kind, "fallback");
    assert.equal(res1.reason, "deadline-expired");
    assert.ok(caller1ElapsedMs < 100, `expired caller should exit before 120ms trace, took ${caller1ElapsedMs}ms`);
    assert.equal(mock.calls.r3a, 1, "expired caller must NOT dispatch a late retry");

    // Caller 2 exits immediately on AbortSignal without dispatching a late retry
    assert.equal(res2.kind, "fallback");
    assert.equal(res2.reason, "aborted");
    assert.ok(caller2ElapsedMs < 100, `aborted caller should exit before 120ms trace, took ${caller2ElapsedMs}ms`);
    assert.equal(mock.calls.r2, 1, "aborted caller must NOT dispatch a late retry");

    // Caller 3 succeeds on the SAME shared unwind (1 trace RPC total) with strictly reduced retry budget!
    assert.equal(res3.kind, "executed");
    assert.equal(rpc.counts.byNumber.get(101), 1, "shared unwind must NOT be restarted");
    assert.equal(rpc.counts.byHash.get(h101), 1, "shared unwind must NOT be canceled or duplicated");
    assert.equal(mock.calls.de, 2, "valid peer attempts once + retries once");
    assert.equal(mock.receivedDeadlines.de.length, 2);
    const firstBudget = mock.receivedDeadlines.de[0]!;
    const retryBudget = mock.receivedDeadlines.de[1]!;
    assert.ok(
      retryBudget < firstBudget && retryBudget <= firstBudget - 80,
      `retry deadline (${retryBudget}ms) must be strictly reduced from initial (${firstBudget}ms) after ~120ms unwind`,
    );
  } finally {
    await rpc.close();
  }
});

test("P0-04: parsePrestateBlockDiffToUnwindPayload and ensureHistoricalUnwindForParent fail closed on incomplete/corrupt traces without caching or pushing", async () => {
  const h100 = hashOf("50");
  const h101 = hashOf("51");
  const tx1 = hashOf("c1");
  const tx2 = hashOf("c2");
  const validTrace: MdbxPrestateTxTraceEntry = {
    txHash: tx1,
    result: {
      pre: { [POOL]: { balance: "0x10", storage: { [slotHex(0n)]: "0x1" } } },
      post: { [POOL]: { balance: "0x10", storage: { [slotHex(0n)]: "0x2" } } },
    },
  };

  // Direct parser fail-closed unit checks
  assert.equal(
    parsePrestateBlockDiffToUnwindPayload(101, h101, h100, [null as unknown as MdbxPrestateTxTraceEntry]),
    null,
    "null trace entry must return null",
  );
  assert.equal(
    parsePrestateBlockDiffToUnwindPayload(101, h101, h100, [
      { txHash: tx1, error: "execution reverted", result: { pre: {}, post: {} } },
    ]),
    null,
    "tx-level error must return null",
  );
  assert.equal(
    parsePrestateBlockDiffToUnwindPayload(101, h101, h100, [{ txHash: tx1, result: null }]),
    null,
    "null result must return null",
  );
  assert.equal(
    parsePrestateBlockDiffToUnwindPayload(101, h101, h100, [
      { pre: { [POOL]: { balance: "0x1" } }, post: { [POOL]: { balance: "0x2" } } } as unknown as MdbxPrestateTxTraceEntry,
    ]),
    null,
    "missing result envelope must return null",
  );
  assert.equal(
    parsePrestateBlockDiffToUnwindPayload(101, h101, h100, [{ txHash: tx1, result: {} }]),
    null,
    "empty result without pre/post must return null",
  );
  assert.equal(
    parsePrestateBlockDiffToUnwindPayload(101, h101, h100, [validTrace], [tx1, tx2]),
    null,
    "trace count != expectedTxHashes.length must return null",
  );
  assert.equal(
    parsePrestateBlockDiffToUnwindPayload(101, h101, h100, [validTrace], [tx2]),
    null,
    "txHash mismatch against expectedTxHashes[i] must return null",
  );

  // Malformed pre/post account/storage fields must NEVER be silently skipped
  const malformedTraces: Array<{ readonly label: string; readonly trace: unknown }> = [
    { label: "bad address", trace: { txHash: tx1, result: { pre: { "0x1234": { balance: "0x1" } }, post: {} } } },
    { label: "non-object account", trace: { txHash: tx1, result: { pre: { [POOL]: "corrupt" }, post: {} } } },
    { label: "bad balance", trace: { txHash: tx1, result: { pre: { [POOL]: { balance: "not-hex" } }, post: {} } } },
    { label: "empty balance 0x", trace: { txHash: tx1, result: { pre: { [POOL]: { balance: "0x" } }, post: {} } } },
    { label: "negative nonce", trace: { txHash: tx1, result: { pre: { [POOL]: { nonce: -1 } }, post: {} } } },
    { label: "non-numeric nonce", trace: { txHash: tx1, result: { pre: { [POOL]: { nonce: "NaN" } }, post: {} } } },
    { label: "odd-length code", trace: { txHash: tx1, result: { pre: { [POOL]: { code: "0x123" } }, post: {} } } },
    { label: "bad storage slot", trace: { txHash: tx1, result: { pre: { [POOL]: { storage: { "bad-slot": "0x1" } } }, post: {} } } },
    { label: "bad storage value", trace: { txHash: tx1, result: { pre: { [POOL]: { storage: { [slotHex(0n)]: 42 } } }, post: {} } } },
    { label: "bad post entry", trace: { txHash: tx1, result: { pre: {}, post: { [POOL]: { balance: "0xzzzz" } } } } },
  ];
  for (const tc of malformedTraces) {
    assert.equal(
      parsePrestateBlockDiffToUnwindPayload(
        101,
        h101,
        h100,
        [tc.trace as MdbxPrestateTxTraceEntry],
        [tx1],
      ),
      null,
      `malformed trace (${tc.label}) must return null`,
    );
  }

  // End-to-end ensureHistoricalUnwindForParent fail-closed checks: never pushes or caches bad blocks
  const badBlockCases: Array<{ readonly label: string; readonly block: MockChainBlock }> = [
    {
      label: "trace count != block.transactions.length",
      block: { number: 101, hash: h101, parentHash: h100, transactions: [tx1, tx2], traces: [validTrace] },
    },
    {
      label: "tx-level error in trace",
      block: {
        number: 101,
        hash: h101,
        parentHash: h100,
        transactions: [tx1],
        traces: [{ txHash: tx1, error: "vm execution failed", result: { pre: {}, post: {} } }],
      },
    },
    {
      label: "missing result object in trace",
      block: {
        number: 101,
        hash: h101,
        parentHash: h100,
        transactions: [tx1],
        traces: [{ txHash: tx1 }],
      },
    },
    {
      label: "txHash mismatch vs block.transactions",
      block: {
        number: 101,
        hash: h101,
        parentHash: h100,
        transactions: [tx2],
        traces: [validTrace],
      },
    },
    {
      label: "malformed pre field in trace",
      block: {
        number: 101,
        hash: h101,
        parentHash: h100,
        transactions: [tx1],
        traces: [{ txHash: tx1, result: { pre: { [POOL]: { balance: "bad" } }, post: {} } }],
      },
    },
    {
      label: "missing transactions array on block header",
      block: {
        number: 101,
        hash: h101,
        parentHash: h100,
        transactions: null,
        traces: [],
      },
    },
  ];

  for (const tc of badBlockCases) {
    const blocks = new Map<number, MockChainBlock>([[101, tc.block]]);
    const rpc = await startMockLoopbackRpc(blocks);
    try {
      const mock = createUnwindMockEngineCtor({ persistedBlock: 101, tipBlockHash: h101 });
      const bridge = new RustRevmStateBridge({
        mdbxPath: null,
        rpcUrl: rpc.url,
        historicalUnwindEnabled: true,
        engineCtor: mock.ctor,
      });
      const ok1 = await bridge.ensureHistoricalUnwindForParent(100, h100);
      assert.equal(ok1, false, `${tc.label}: ensureHistoricalUnwindForParent must fail closed`);
      assert.equal(mock.pushedPayloads.length, 0, `${tc.label}: must NOT push unwind payload`);
      assert.equal(bridge.stats().historicalUnwindBlocksPushed, 0);

      // Verify block hash was NOT cached in pushedUnwindBlocks (a second call still rejects!)
      const ok2 = await bridge.ensureHistoricalUnwindForParent(100, h100);
      assert.equal(ok2, false, `${tc.label}: bad block must NOT be cached in pushedUnwindBlocks`);
      assert.equal(mock.pushedPayloads.length, 0);
    } finally {
      await rpc.close();
    }
  }
});

test("P1-06: callLoopbackJsonRpc passes redirect='error' and fails closed on HTTP 302 redirect", async () => {
  const h100 = hashOf("60");
  const h101 = hashOf("61");
  const redirectRpc = await startMockLoopbackRpc(new Map(), {
    redirectTo: "https://eth-mainnet.g.alchemy.com/v2/redirected",
  });
  const capturedRedirects: Array<RequestRedirect | undefined> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    capturedRedirects.push(init?.redirect);
    return origFetch(input, init);
  }) as typeof fetch;

  try {
    const mock = createUnwindMockEngineCtor({ persistedBlock: 101, tipBlockHash: h101 });
    const bridge = new RustRevmStateBridge({
      mdbxPath: null,
      rpcUrl: redirectRpc.url,
      historicalUnwindEnabled: true,
      engineCtor: mock.ctor,
    });
    const ok = await bridge.ensureHistoricalUnwindForParent(100, h100);
    assert.equal(ok, false, "HTTP 302 redirect must fail closed");
    assert.equal(mock.pushedPayloads.length, 0);
    assert.ok(capturedRedirects.length >= 1, "expected fetch to be invoked");
    for (const r of capturedRedirects) {
      assert.equal(r, "error", "every loopback JSON-RPC fetch must set redirect: 'error'");
    }
  } finally {
    globalThis.fetch = origFetch;
    await redirectRpc.close();
  }
});
