import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ethers } from "ethers";
import {
  diffAlchemyRpcMeter,
  formatCumulativeAlchemyRpcMeter,
  isLoopbackRpcEndpoint,
  recordAlchemyJsonRpcPayload,
  recordAlchemyWsEvent,
  resetAlchemyRpcMeterForTest,
  snapshotAlchemyRpcMeter,
} from "../../shared/state/alchemy-rpc-meter.js";
import {
  BLOCKSCAN_MULTICALL3,
  blockScanMulticallIface,
} from "../blockscan-multicall.js";
import {
  OnTouchMulticallFundingCache,
  type SeedVerifiedEthCallTarget,
} from "../on-touch-funding-cache.js";
import {
  readBlockTouchedStateKeys,
  readDirectStateAssetHolderActivity,
} from "../blockscan-touched-state.js";
import { normalizeSelectorNativeFundingDefinition } from "../venues/selector-native-funding-definition.js";

const erc20Iface = new ethers.Interface([
  "function balanceOf(address owner) view returns (uint256)",
]);
const vaultIface = new ethers.Interface([
  "function getProtocolFeesCollector() view returns (address)",
]);
const collectorIface = new ethers.Interface([
  "function getFlashLoanFeePercentage() view returns (uint256)",
]);

function makeHash(tag: number): string {
  return `0x${tag.toString(16).padStart(64, "0")}`;
}

function makeAddress(tag: number): string {
  return `0x${tag.toString(16).padStart(40, "0")}`;
}

test("alchemy-rpc-meter counts single/batch JSON-RPC methods, WebSocket pushes, loopback skipping, and diff conservation", () => {
  resetAlchemyRpcMeterForTest();
  const prevLoopbackEnv = process.env.SEARCHER_ALCHEMY_METER_LOOPBACK;
  try {
    delete process.env.SEARCHER_ALCHEMY_METER_LOOPBACK;
    const remote = "https://eth-mainnet.example.invalid/v2/key";
    const localHttp = "http://127.0.0.1:8545";
    const localWs = "ws://localhost:8546";

    assert.equal(isLoopbackRpcEndpoint(localHttp), true);
    assert.equal(isLoopbackRpcEndpoint(localWs), true);
    assert.equal(isLoopbackRpcEndpoint(remote), false);

    // Loopback endpoints must be ignored when SEARCHER_ALCHEMY_METER_LOOPBACK !== "1".
    recordAlchemyJsonRpcPayload({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [] }, localHttp);
    recordAlchemyWsEvent("eth_subscribe", localWs);
    recordAlchemyWsEvent("newHeads_push", localWs);
    const afterLoopback = snapshotAlchemyRpcMeter();
    assert.equal(afterLoopback.httpRequests, 0);
    assert.equal(afterLoopback.cu, 0);

    // Interval 1: WebSocket subscribe + push + single calls + batch payload
    const s0 = snapshotAlchemyRpcMeter();
    recordAlchemyWsEvent("eth_subscribe", "wss://eth-mainnet.example.invalid/v2/key");
    recordAlchemyWsEvent("newHeads_push", "wss://eth-mainnet.example.invalid/v2/key");
    recordAlchemyJsonRpcPayload({ jsonrpc: "2.0", id: 1, method: "eth_getLogs", params: [] }, remote);
    recordAlchemyJsonRpcPayload(
      [
        { jsonrpc: "2.0", id: 2, method: "eth_call", params: [] },
        { jsonrpc: "2.0", id: 3, method: "eth_chainId", params: [] },
        { jsonrpc: "2.0", id: 4, method: "eth_simulateV1", params: [] },
      ],
      remote,
    );
    const s1 = snapshotAlchemyRpcMeter();
    const d01 = diffAlchemyRpcMeter(s0, s1);
    assert.equal(d01.http_requests, 2);
    assert.equal(d01.rpc_items, 4);
    assert.equal(d01.ws_requests, 1);
    assert.equal(d01.ws_push_events, 1);
    // 10 (subscribe) + 60 (getLogs) + 26 (call) + 0 (chainId) + 40 (sim) = 136
    assert.equal(d01.cu, 136);
    assert.deepEqual(d01.by_method, {
      eth_subscribe: { calls: 1, cu: 10 },
      eth_getLogs: { calls: 1, cu: 60 },
      eth_call: { calls: 1, cu: 26 },
      eth_chainId: { calls: 1, cu: 0 },
      eth_simulateV1: { calls: 1, cu: 40 },
    });

    // Interval 2 with loopback override enabled
    process.env.SEARCHER_ALCHEMY_METER_LOOPBACK = "1";
    recordAlchemyJsonRpcPayload({ jsonrpc: "2.0", id: 5, method: "eth_blockNumber", params: [] }, localHttp);
    const s2 = snapshotAlchemyRpcMeter();
    const d12 = diffAlchemyRpcMeter(s1, s2);
    const d02 = diffAlchemyRpcMeter(s0, s2);
    assert.equal(d12.cu, 10);
    assert.deepEqual(d12.by_method, { eth_blockNumber: { calls: 1, cu: 10 } });
    // Strict conservation across windows
    assert.equal(d01.cu + d12.cu, d02.cu);
    assert.equal(d01.http_requests + d12.http_requests, d02.http_requests);
    assert.equal(formatCumulativeAlchemyRpcMeter(s2).cu, 146);
  } finally {
    if (prevLoopbackEnv === undefined) delete process.env.SEARCHER_ALCHEMY_METER_LOOPBACK;
    else process.env.SEARCHER_ALCHEMY_METER_LOOPBACK = prevLoopbackEnv;
    resetAlchemyRpcMeterForTest();
  }
});

test("OnTouchMulticallFundingCache coalesces cold start, zeroes clean blocks even when Balancer Vault swaps, refreshes dirty tokens, drops carry on reorg, and falls back per failed subcall", async () => {
  const tokenA = makeAddress(0xa1);
  const tokenB = makeAddress(0xa2);
  const tokenC = makeAddress(0xa3);
  const tokenD = makeAddress(0xa4);
  const tokenE = makeAddress(0xa5);
  const allTokens = [tokenA, tokenB, tokenC, tokenD, tokenE];

  const vault = makeAddress(0xba12);
  const collector = makeAddress(0xce88);
  const unrelatedPool = makeAddress(0x9999);
  const holder = vault;

  const balances = new Map<string, bigint>([
    [tokenA, 1_000n],
    [tokenB, 2_000n],
    [tokenC, 3_000n],
    [tokenD, 4_000n],
    [tokenE, 5_000n],
  ]);
  let feePct = 500_000_000_000_000n;
  const failingSubcalls = new Set<string>();
  const revertingDirectCalls = new Set<string>();

  const seeded = new Map<string, Map<string, string>>();
  const seedTarget: SeedVerifiedEthCallTarget = {
    seedVerifiedEthCalls(sourceBlockHash, entries) {
      const hash = sourceBlockHash.toLowerCase();
      let map = seeded.get(hash);
      if (!map) {
        map = new Map();
        seeded.set(hash, map);
      }
      for (const e of entries) {
        map.set(`${e.to.toLowerCase()}:${e.data.toLowerCase()}`, e.returnData);
      }
    },
  };

  interface RecordedRpc {
    readonly to: string;
    readonly subcalls: readonly { readonly target: string; readonly callData: string }[];
  }
  const rpcCalls: RecordedRpc[] = [];
  const rootOwner = { label: "producer-root" };

  const encodeSingleResponse = (to: string, data: string): string => {
    const lcTo = to.toLowerCase();
    const lcData = data.toLowerCase();
    if (revertingDirectCalls.has(`${lcTo}:${lcData}`)) {
      throw Object.assign(new Error("execution reverted"), { code: 3, data: "0xdeadbeef" });
    }
    if (allTokens.includes(lcTo)) {
      return ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [balances.get(lcTo)!]);
    }
    if (lcTo === vault && lcData === vaultIface.encodeFunctionData("getProtocolFeesCollector").toLowerCase()) {
      return vaultIface.encodeFunctionResult("getProtocolFeesCollector", [collector]);
    }
    if (lcTo === collector && lcData === collectorIface.encodeFunctionData("getFlashLoanFeePercentage").toLowerCase()) {
      return collectorIface.encodeFunctionResult("getFlashLoanFeePercentage", [feePct]);
    }
    throw new Error(`unexpected direct read target=${lcTo} data=${lcData}`);
  };

  const underlying = {
    quoteBackendOwner: () => rootOwner,
    async call(req: { to: string; data: string }): Promise<string> {
      const to = req.to.toLowerCase();
      if (to === BLOCKSCAN_MULTICALL3.toLowerCase()) {
        const [calls] = blockScanMulticallIface.decodeFunctionData("aggregate3", req.data) as unknown as [
          readonly { readonly target: string; readonly allowFailure: boolean; readonly callData: string }[],
        ];
        rpcCalls.push({
          to,
          subcalls: calls.map((c) => ({ target: c.target.toLowerCase(), callData: c.callData.toLowerCase() })),
        });
        const results = calls.map((c) => {
          const target = c.target.toLowerCase();
          const callData = c.callData.toLowerCase();
          if (failingSubcalls.has(`${target}:${callData}`)) {
            return { success: false, returnData: "0x" };
          }
          return { success: true, returnData: encodeSingleResponse(target, callData) };
        });
        return blockScanMulticallIface.encodeFunctionResult("aggregate3", [results]);
      }
      rpcCalls.push({ to, subcalls: [] });
      return encodeSingleResponse(to, req.data);
    },
  };

  const runFundingRound = async (
    backend: ReturnType<OnTouchMulticallFundingCache["createBlockBackend"]>,
  ): Promise<Map<string, bigint>> => {
    const collectorCallData = vaultIface.encodeFunctionData("getProtocolFeesCollector");
    const balPromises = allTokens.map((t) =>
      backend
        .call({ to: t, data: erc20Iface.encodeFunctionData("balanceOf", [holder]) })
        .then((hex) => [t, ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], hex)[0] as bigint] as const),
    );
    const collectorPromise = backend.call({ to: vault, data: collectorCallData }).then(async (hex) => {
      const [colAddr] = vaultIface.decodeFunctionResult("getProtocolFeesCollector", hex);
      const feeHex = await backend.call({
        to: colAddr as string,
        data: collectorIface.encodeFunctionData("getFlashLoanFeePercentage"),
      });
      const [pct] = collectorIface.decodeFunctionResult("getFlashLoanFeePercentage", feeHex);
      return pct as bigint;
    });
    const [balPairs, readFeePct] = await Promise.all([Promise.all(balPromises), collectorPromise]);
    const out = new Map<string, bigint>(balPairs);
    out.set("feePct", readFeePct);
    return out;
  };

  const cache = new OnTouchMulticallFundingCache(true);

  // 1. Block 100 (cold start): 6 Round-1 calls in 1 aggregate3 + 1 Round-2 call in 1 aggregate3
  const hash100 = makeHash(100);
  const b100 = cache.createBlockBackend({
    source: { number: 100, hash: hash100, generation: 1 },
    canonicalActivity: {
      source: { number: 100, hash: hash100, generation: 1 },
      parentHash: makeHash(99),
      touchedStateKeys: new Set(allTokens),
      complete: true,
    },
    underlying,
    seedTarget,
  });
  assert.equal(b100.quoteBackendOwner(), underlying);
  const res100 = await runFundingRound(b100);
  assert.equal(b100.commitIfComplete(), true);
  assert.equal(res100.get(tokenA), 1_000n);
  assert.equal(res100.get("feePct"), feePct);
  assert.equal(rpcCalls.length, 2);
  assert.equal(rpcCalls[0]!.subcalls.length, 6);
  assert.equal(rpcCalls[1]!.subcalls.length, 1);
  assert.equal(b100.stats().dirtyReads, 7);
  assert.equal(b100.stats().carriedHits, 0);
  assert.equal(seeded.get(hash100)?.size, 7);

  // 2. Block 101 (clean funding tokens, even though Balancer Vault emitted unrelated Swap logs!): 0 RPCs!
  rpcCalls.length = 0;
  const hash101 = makeHash(101);
  const b101 = cache.createBlockBackend({
    source: { number: 101, hash: hash101, generation: 2 },
    canonicalActivity: {
      source: { number: 101, hash: hash101, generation: 2 },
      parentHash: hash100,
      touchedStateKeys: new Set([vault, unrelatedPool]),
      complete: true,
    },
    underlying,
    seedTarget,
  });
  const res101 = await runFundingRound(b101);
  assert.equal(b101.commitIfComplete(), true);
  assert.equal(rpcCalls.length, 0, "clean block must emit 0 RPC calls even when Balancer Vault swapped");
  assert.equal(b101.stats().carriedHits, 7);
  assert.equal(b101.stats().dirtyReads, 0);
  assert.equal(res101.get(tokenE), 5_000n);
  assert.equal(seeded.get(hash101)?.size, 7);

  // 3. Block 102 (partial touch: tokenA and tokenB touched): 1 aggregate3 with 2 dirty + 2 piggybacked
  rpcCalls.length = 0;
  balances.set(tokenA, 11_000n);
  balances.set(tokenB, 22_000n);
  const hash102 = makeHash(102);
  const b102 = cache.createBlockBackend({
    source: { number: 102, hash: hash102, generation: 3 },
    canonicalActivity: {
      source: { number: 102, hash: hash102, generation: 3 },
      parentHash: hash101,
      touchedStateKeys: new Set([vault, tokenA, tokenB]),
      complete: true,
    },
    underlying,
    seedTarget,
  });
  const res102 = await runFundingRound(b102);
  assert.equal(b102.commitIfComplete(), true);
  assert.equal(res102.get(tokenA), 11_000n);
  assert.equal(res102.get(tokenB), 22_000n);
  assert.equal(res102.get(tokenC), 3_000n);
  assert.equal(rpcCalls.length, 1, "partial block emits 1 Multicall3.aggregate3 RPC");
  assert.equal(rpcCalls[0]!.subcalls.length, 4);
  assert.equal(b102.stats().carriedHits, 5);
  assert.equal(b102.stats().dirtyReads, 2);
  assert.equal(b102.stats().piggybackedReads, 2);

  // 4. Block 103 (reorg / parentHash mismatch): carryAllowed must be false and all entries refresh
  rpcCalls.length = 0;
  balances.set(tokenD, 44_000n);
  const hash103 = makeHash(103);
  const b103 = cache.createBlockBackend({
    source: { number: 103, hash: hash103, generation: 4 },
    canonicalActivity: {
      source: { number: 103, hash: hash103, generation: 4 },
      parentHash: makeHash(999), // mismatches hash102!
      touchedStateKeys: new Set(),
      complete: true,
    },
    underlying,
    seedTarget,
  });
  const res103 = await runFundingRound(b103);
  assert.equal(b103.commitIfComplete(), true);
  assert.equal(b103.stats().carryAllowed, false);
  assert.equal(b103.stats().carriedHits, 0);
  assert.equal(res103.get(tokenD), 44_000n);
  assert.equal(rpcCalls.length, 2);

  // 5. Block 104 (Multicall subcall failure fallback): 1 failed subcall falls back individually while sibling succeeds
  rpcCalls.length = 0;
  const balACallData = erc20Iface.encodeFunctionData("balanceOf", [holder]).toLowerCase();
  failingSubcalls.add(`${tokenA}:${balACallData}`);
  balances.set(tokenA, 111_000n);
  balances.set(tokenC, 33_000n);
  const hash104 = makeHash(104);
  const b104 = cache.createBlockBackend({
    source: { number: 104, hash: hash104, generation: 5 },
    canonicalActivity: {
      source: { number: 104, hash: hash104, generation: 5 },
      parentHash: hash103,
      touchedStateKeys: new Set([tokenA, tokenC]),
      complete: true,
    },
    underlying,
    seedTarget,
  });
  const res104 = await runFundingRound(b104);
  assert.equal(b104.commitIfComplete(), true);
  assert.equal(res104.get(tokenA), 111_000n);
  assert.equal(res104.get(tokenC), 33_000n);
  assert.equal(b104.stats().fallbackCalls, 1);
  assert.equal(rpcCalls.length, 2); // 1 aggregate3 + 1 fallback call for tokenA
  assert.equal(rpcCalls[1]!.to, tokenA);

  // 6. Block 105..107: deterministic revert on tokenB caches on-touch (0 RPCs on clean Block 106, refreshes when touched on Block 107)
  failingSubcalls.delete(`${tokenA}:${balACallData}`);
  const balBCallData = erc20Iface.encodeFunctionData("balanceOf", [holder]).toLowerCase();
  failingSubcalls.add(`${tokenB}:${balBCallData}`);
  revertingDirectCalls.add(`${tokenB}:${balBCallData}`);

  const readTokenBError = async (
    backend: ReturnType<OnTouchMulticallFundingCache["createBlockBackend"]>,
  ): Promise<{ ok: true; value: bigint } | { ok: false; code: unknown; data: unknown }> => {
    const settled = await Promise.allSettled([
      backend.call({ to: tokenB, data: balBCallData }),
      ...allTokens
        .filter((t) => t !== tokenB)
        .map((t) => backend.call({ to: t, data: balBCallData })),
    ]);
    const bResult = settled[0]!;
    for (const sibling of settled.slice(1)) {
      assert.equal(sibling.status, "fulfilled");
    }
    if (bResult.status === "fulfilled") {
      return {
        ok: true,
        value: ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], bResult.value)[0] as bigint,
      };
    }
    const err = bResult.reason as { code?: unknown; data?: unknown };
    return { ok: false, code: err.code, data: err.data };
  };

  // Block 105: tokenB touched -> aggregate3 subcall fails -> fallback confirms code=3 revert -> cached
  rpcCalls.length = 0;
  const hash105 = makeHash(105);
  const b105 = cache.createBlockBackend({
    source: { number: 105, hash: hash105, generation: 6 },
    canonicalActivity: {
      source: { number: 105, hash: hash105, generation: 6 },
      parentHash: hash104,
      touchedStateKeys: new Set([tokenB]),
      complete: true,
    },
    underlying,
    seedTarget,
  });
  const res105 = await readTokenBError(b105);
  assert.equal(b105.commitIfComplete(), true);
  assert.deepEqual(res105, { ok: false, code: "CALL_EXCEPTION", data: "0xdeadbeef" });
  assert.equal(b105.stats().fallbackCalls, 1);
  assert.equal(b105.stats().cachedEntries, 7);
  assert.equal(rpcCalls.length, 2);

  // Block 106: tokenB untouched -> carries cached deterministic revert with 0 RPC calls!
  rpcCalls.length = 0;
  const hash106 = makeHash(106);
  const b106 = cache.createBlockBackend({
    source: { number: 106, hash: hash106, generation: 7 },
    canonicalActivity: {
      source: { number: 106, hash: hash106, generation: 7 },
      parentHash: hash105,
      touchedStateKeys: new Set([vault]),
      complete: true,
    },
    underlying,
    seedTarget,
  });
  const res106 = await readTokenBError(b106);
  assert.equal(b106.commitIfComplete(), true);
  assert.deepEqual(res106, { ok: false, code: "CALL_EXCEPTION", data: "0xdeadbeef" });
  assert.equal(rpcCalls.length, 0, "untouched deterministic revert must issue 0 RPC calls");
  assert.equal(b106.stats().fallbackCalls, 0);
  assert.equal(b106.stats().carriedHits, 5);

  // Block 107: tokenB recovers and is touched -> invalidates revert entry and caches live balance
  rpcCalls.length = 0;
  failingSubcalls.delete(`${tokenB}:${balBCallData}`);
  revertingDirectCalls.delete(`${tokenB}:${balBCallData}`);
  balances.set(tokenB, 77_000n);
  const hash107 = makeHash(107);
  const b107 = cache.createBlockBackend({
    source: { number: 107, hash: hash107, generation: 8 },
    canonicalActivity: {
      source: { number: 107, hash: hash107, generation: 8 },
      parentHash: hash106,
      touchedStateKeys: new Set([tokenB]),
      complete: true,
    },
    underlying,
    seedTarget,
  });
  const res107 = await readTokenBError(b107);
  assert.equal(b107.commitIfComplete(), true);
  assert.deepEqual(res107, { ok: true, value: 77_000n });
  assert.equal(b107.stats().fallbackCalls, 0);
  assert.equal(rpcCalls.length, 1);
});

test("0x5c38449e and 0xe0232b42 normalize with funding.directState pool-touch declarations", () => {
  for (const selector of ["5c38449e", "e0232b42"]) {
    const raw = JSON.parse(
      readFileSync(
        new URL(`../venues/selector-native/selector-${selector}-family/selector-${selector}.json`, import.meta.url),
        "utf8",
      ),
    );
    const normalized = normalizeSelectorNativeFundingDefinition(raw);
    assert.deepEqual(normalized.funding.directState, {
      pool: "$provider",
      assets: ["$tokenIn"],
      watch: "pool-touch",
      on: ["call-target", "log-emitter", "asset-transfer-endpoint"],
      unclassifiedWatch: "each-block",
    });
    assert.throws(
      () => normalizeSelectorNativeFundingDefinition({
        ...raw,
        funding: {
          ...raw.funding,
          directState: { ...raw.funding.directState, watch: "each-block" },
        },
      }),
      /invalid funding directState/,
    );
  }
});

test("directState holder-scoped funding cache skips unrelated DEX transfers, invalidates touched (asset, holder), and fail-closes on unclassified logs", async () => {
  const usdc = makeAddress(0xa0b8);
  const weth = makeAddress(0xc02a);
  const balancerVault = makeAddress(0xba12);
  const morphoBlue = makeAddress(0xbbbb);
  const alice = makeAddress(0x1111);
  const uniPool = makeAddress(0x2222);
  const poolManager = makeAddress(0x0004);
  const transferTopic = ethers.id("Transfer(address,address,uint256)").toLowerCase();
  const customRebaseTopic = ethers.id("TokenRebased(uint256,uint256)").toLowerCase();
  const topicAddr = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;
  const oneWord = ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [500n]);

  const logsByBlockHash = new Map<string, readonly {
    address: string;
    topics: string[];
    data: string;
    blockHash: string;
  }[]>();
  const mockProvider = {
    async getLogs(filter: { blockHash: string }) {
      return logsByBlockHash.get(filter.blockHash.toLowerCase()) ?? [];
    },
    async send() {
      throw new Error("logs mode must not invoke trace RPC");
    },
  };

  const balUsdcBalancer = erc20Iface.encodeFunctionData("balanceOf", [balancerVault]).toLowerCase();
  const balUsdcMorpho = erc20Iface.encodeFunctionData("balanceOf", [morphoBlue]).toLowerCase();
  const balWethBalancer = erc20Iface.encodeFunctionData("balanceOf", [balancerVault]).toLowerCase();

  const liveBalances = new Map<string, bigint>([
    [`${usdc}:${balancerVault}`, 1_000n],
    [`${usdc}:${morphoBlue}`, 2_000n],
    [`${weth}:${balancerVault}`, 3_000n],
  ]);
  const rpcCalls: string[] = [];
  const underlying = {
    quoteBackendOwner: () => ({ id: "owner" }),
    async call(req: { to: string; data: string }): Promise<string> {
      const to = req.to.toLowerCase();
      rpcCalls.push(to);
      if (to === BLOCKSCAN_MULTICALL3.toLowerCase()) {
        const [calls] = blockScanMulticallIface.decodeFunctionData("aggregate3", req.data) as unknown as [
          readonly { target: string; allowFailure: boolean; callData: string }[],
        ];
        const results = calls.map((c) => {
          const asset = c.target.toLowerCase();
          const [holder] = erc20Iface.decodeFunctionData("balanceOf", c.callData);
          const bal = liveBalances.get(`${asset}:${String(holder).toLowerCase()}`) ?? 0n;
          return {
            success: true,
            returnData: ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [bal]),
          };
        });
        return blockScanMulticallIface.encodeFunctionResult("aggregate3", [results]);
      }
      throw new Error(`unexpected direct RPC ${to}`);
    },
  };

  const cache = new OnTouchMulticallFundingCache({
    enabled: true,
    directStateHolders: new Set([balancerVault, morphoBlue]),
  });

  const decodeU256 = (hex: string): bigint =>
    ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], hex)[0] as bigint;
  const readAll = async (backend: ReturnType<OnTouchMulticallFundingCache["createBlockBackend"]>) => {
    const [b1, b2, b3] = await Promise.all([
      backend.call({ to: usdc, data: balUsdcBalancer }),
      backend.call({ to: usdc, data: balUsdcMorpho }),
      backend.call({ to: weth, data: balWethBalancer }),
    ]);
    return {
      usdcBalancer: decodeU256(b1),
      usdcMorpho: decodeU256(b2),
      wethBalancer: decodeU256(b3),
    };
  };

  // Block 200: cold fill (3 entries cached)
  const h200 = makeHash(200);
  logsByBlockHash.set(h200, []);
  const touched200 = await readBlockTouchedStateKeys(
    mockProvider,
    200,
    poolManager,
    { hash: h200, parentHash: makeHash(199), transactionHashes: [] },
    undefined,
    undefined,
    { mode: "logs" },
  );
  const b200 = cache.createBlockBackend({
    source: { number: 200, hash: h200, generation: 1 },
    canonicalActivity: {
      source: { number: 200, hash: h200, generation: 1 },
      parentHash: makeHash(199),
      touchedStateKeys: touched200,
      complete: true,
    },
    underlying,
  });
  assert.deepEqual(await readAll(b200), {
    usdcBalancer: 1_000n,
    usdcMorpho: 2_000n,
    wethBalancer: 3_000n,
  });
  assert.equal(b200.commitIfComplete(), true);
  assert.equal(rpcCalls.length, 1);

  // Block 201: USDC Transfer(alice -> uniPool) on unrelated DEX -> 0 Multicall3 calls!
  rpcCalls.length = 0;
  const h201 = makeHash(201);
  logsByBlockHash.set(h201, [{
    address: usdc,
    topics: [transferTopic, topicAddr(alice), topicAddr(uniPool)],
    data: oneWord,
    blockHash: h201,
  }]);
  const touched201 = await readBlockTouchedStateKeys(
    mockProvider,
    201,
    poolManager,
    { hash: h201, parentHash: h200, transactionHashes: [] },
    undefined,
    undefined,
    { mode: "logs" },
  );
  assert.equal(touched201.has(usdc), true);
  const scope201 = readDirectStateAssetHolderActivity(touched201);
  assert(scope201);
  assert.equal(scope201.isAssetHolderDirty(usdc, balancerVault), false);
  const b201 = cache.createBlockBackend({
    source: { number: 201, hash: h201, generation: 2 },
    canonicalActivity: {
      source: { number: 201, hash: h201, generation: 2 },
      parentHash: h200,
      touchedStateKeys: touched201,
      complete: true,
    },
    underlying,
  });
  assert.deepEqual(await readAll(b201), {
    usdcBalancer: 1_000n,
    usdcMorpho: 2_000n,
    wethBalancer: 3_000n,
  });
  assert.equal(b201.commitIfComplete(), true);
  assert.equal(rpcCalls.length, 0, "unrelated DEX USDC transfer must emit 0 funding RPCs");
  assert.equal(b201.stats().carriedHits, 3);
  assert.equal(b201.stats().dirtyReads, 0);
  assert.equal(b201.stats().multicallRequests, 0);

  // Block 202: USDC Transfer(alice -> balancerVault) -> ONLY (usdc, balancerVault) refreshes!
  rpcCalls.length = 0;
  liveBalances.set(`${usdc}:${balancerVault}`, 1_500n);
  const h202 = makeHash(202);
  logsByBlockHash.set(h202, [{
    address: usdc,
    topics: [transferTopic, topicAddr(alice), topicAddr(balancerVault)],
    data: oneWord,
    blockHash: h202,
  }]);
  const touched202 = await readBlockTouchedStateKeys(
    mockProvider,
    202,
    poolManager,
    { hash: h202, parentHash: h201, transactionHashes: [] },
    undefined,
    undefined,
    { mode: "logs" },
  );
  const b202 = cache.createBlockBackend({
    source: { number: 202, hash: h202, generation: 3 },
    canonicalActivity: {
      source: { number: 202, hash: h202, generation: 3 },
      parentHash: h201,
      touchedStateKeys: touched202,
      complete: true,
    },
    underlying,
  });
  assert.deepEqual(await readAll(b202), {
    usdcBalancer: 1_500n,
    usdcMorpho: 2_000n,
    wethBalancer: 3_000n,
  });
  assert.equal(b202.commitIfComplete(), true);
  assert.equal(b202.stats().carriedHits, 2);
  assert.equal(b202.stats().dirtyReads, 1);
  assert.equal(b202.stats().multicallRequests, 1);

  // Block 203: USDC emits unclassified log (unclassifiedWatch=each-block) -> BOTH USDC entries refresh, WETH stays carried
  rpcCalls.length = 0;
  liveBalances.set(`${usdc}:${balancerVault}`, 1_600n);
  liveBalances.set(`${usdc}:${morphoBlue}`, 2_600n);
  const h203 = makeHash(203);
  logsByBlockHash.set(h203, [{
    address: usdc,
    topics: [customRebaseTopic],
    data: oneWord,
    blockHash: h203,
  }]);
  const touched203 = await readBlockTouchedStateKeys(
    mockProvider,
    203,
    poolManager,
    { hash: h203, parentHash: h202, transactionHashes: [] },
    undefined,
    undefined,
    { mode: "logs" },
  );
  const b203 = cache.createBlockBackend({
    source: { number: 203, hash: h203, generation: 4 },
    canonicalActivity: {
      source: { number: 203, hash: h203, generation: 4 },
      parentHash: h202,
      touchedStateKeys: touched203,
      complete: true,
    },
    underlying,
  });
  assert.deepEqual(await readAll(b203), {
    usdcBalancer: 1_600n,
    usdcMorpho: 2_600n,
    wethBalancer: 3_000n,
  });
  assert.equal(b203.commitIfComplete(), true);
  assert.equal(b203.stats().carriedHits, 1);
  assert.equal(b203.stats().dirtyReads, 2);
  assert.equal(b203.stats().multicallRequests, 1);
});

test("OnTouchMulticallFundingCache advances with pricing-only publications over the same activity proof", async () => {
  const tokens = [makeAddress(0xb1), makeAddress(0xb2), makeAddress(0xb3)];
  const holder = makeAddress(0xba12);
  const reads: string[] = [];
  const underlying = {
    quoteBackendOwner: () => ({ label: "root" }),
    async call(req: { to: string; data: string }): Promise<string> {
      assert.equal(req.to.toLowerCase(), BLOCKSCAN_MULTICALL3.toLowerCase());
      const [calls] = blockScanMulticallIface.decodeFunctionData("aggregate3", req.data) as unknown as [
        readonly { readonly target: string; readonly callData: string }[],
      ];
      for (const c of calls) reads.push(c.target.toLowerCase());
      return blockScanMulticallIface.encodeFunctionResult("aggregate3", [calls.map(() => ({
        success: true, returnData: ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [7n]),
      }))]);
    },
  };
  const src = (n: number) => ({ number: n, hash: makeHash(n), generation: 1 });
  const readAll = (b: ReturnType<OnTouchMulticallFundingCache["createBlockBackend"]>) => Promise.all(tokens.map((t) =>
    b.call({ to: t, data: erc20Iface.encodeFunctionData("balanceOf", [holder]) })));

  const cache = new OnTouchMulticallFundingCache(true);
  const b100 = cache.createBlockBackend({
    source: src(100),
    canonicalActivity: { source: src(100), parentHash: makeHash(99), touchedStateKeys: new Set(tokens), complete: true },
    underlying,
  });
  await readAll(b100);
  assert.equal(b100.commitIfComplete(), true);
  assert.equal(reads.length, 3);

  // Price-only catch-up 100 -> 102 touched tokens[0]: Funding follows pricing to 102.
  assert.equal(cache.advanceWithActivity(src(102), {
    source: src(102), parentHash: makeHash(101), previousSource: { number: 100, hash: makeHash(100) },
    touchedStateKeys: new Set([tokens[0]!]), complete: true,
  }), true);
  // An older source never moves the view backwards.
  assert.equal(cache.advanceWithActivity(src(101), {
    source: src(101), parentHash: makeHash(100), touchedStateKeys: new Set(), complete: true,
  }), false);

  // Next block 103 chains from pricing basis 102: only the token dirtied in 101..102 is re-read.
  reads.length = 0;
  const b103 = cache.createBlockBackend({
    source: src(103),
    canonicalActivity: { source: src(103), parentHash: makeHash(102), previousSource: { number: 102, hash: makeHash(102) },
      touchedStateKeys: new Set(), complete: true },
    underlying,
  });
  await readAll(b103);
  assert.equal(b103.stats().carryAllowed, true);
  assert.equal(b103.stats().carriedHits, 2);
  assert.deepEqual(reads, [tokens[0]!.toLowerCase()]);
  assert.equal(b103.commitIfComplete(), true);

  // A reorg proof cannot chain: the stale view is retired instead of carried.
  assert.equal(cache.advanceWithActivity(src(104), {
    source: src(104), parentHash: makeHash(103), touchedStateKeys: new Set(), complete: true,
    reorg: {} as never,
  }), false);
  const b105 = cache.createBlockBackend({
    source: src(105),
    canonicalActivity: { source: src(105), parentHash: makeHash(104), touchedStateKeys: new Set(), complete: true },
    underlying,
  });
  assert.equal(b105.stats().carryAllowed, false);
});
