import "../../shared/adapters/index.js";
import "../../adapters/index.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ethers } from "ethers";
import {
  BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX,
  BOTVM_V3_FAST_OPCODES_MAGIC_HEX,
  buildFastWethSweepCalldata,
  buildNativeCoinbaseSweepCalldata,
} from "../../shared/coinbase-bribe.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildExecuteCalldata,
  loadBotVmRuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import { parseOfaCliArgs } from "../ofa-backrun-cli.js";
import { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import {
  MIN_PHYSICAL_ARB_GAS_FLOOR,
  runFinalSimWithLowering,
} from "../simulator/final-sim-lowering.js";
import {
  assertMevBlockerEndpointAllowed,
  MevBlockerWsCollector,
} from "../ofa/collectors/mev-blocker-ws.js";
import {
  MevBlockerExecutor,
  type MevBlockerBundleTransport,
} from "../ofa/executors/mev-blocker-executor.js";
import { catchUpShadowGraphByLogs } from "../ofa/live-block-catchup.js";
import {
  buildPriceDeltaMessage,
  OfaPriceFeedIpcClient,
  OfaPriceFeedIpcServer,
} from "../ofa/price-feed-ipc.js";
import {
  NON_PRICE_IMPACT_TRIGGER_POOLS,
  ShadowPriceGraph,
  type ShadowGraphInitEdge,
} from "../ofa/shadow-price-graph.js";
import {
  scrubOfaSecrets,
  type OfaBlockHeader,
  type OfaPendingTxEvent,
} from "../ofa/types.js";
import {
  buildVictimSimCall,
  OFA_COINBASE_SENTINEL,
  VictimOverlayEvaluator,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type OfaRouteCompiler,
  type OfaRpcTransport,
} from "../ofa/victim-overlay-evaluator.js";
import {
  buildStartupBatchItem,
  type CompiledStartupBatchItem,
} from "../simulator/startup-prefix-batch-probe.js";
import { compileStartupPrefix } from "../simulator/startup-prefix-program.js";
import type { PoolLogScopes } from "../pool-leg-refresh.js";

const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const ZERO = "0x0000000000000000000000000000000000000000";
const UNIV4_PM = "0x000000000004444c5dc75cb358380d2e3de08a90";
const POOL_A = "0x1111111111111111111111111111111111111111";
const POOL_B = "0x2222222222222222222222222222222222222222";
const VAULT_2E1A = "0x0000000000a39bb272e79075ade125fd351887ac";
const ORACLE_FEED = "0x3333333333333333333333333333333333333333";
const TECTONIC_POOL = "0x4444444444444444444444444444444444444444";
const OWNER = "0x5555555555555555555555555555555555555555";
const EXECUTOR = "0x6666666666666666666666666666666666666666";
const VICTIM_FROM = "0x7777777777777777777777777777777777777777";
const ROUTER_TO = "0x8888888888888888888888888888888888888888";
const V4_SWAP_TOPIC = "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f";
const V4_POOL_ID_1 = "0x" + "11".repeat(32);
const V4_POOL_ID_2 = "0x" + "22".repeat(32);

const SAMPLE_HEAD: OfaBlockHeader = {
  number: 26_591_000,
  hash: "0x" + "ab".repeat(32),
  parentHash: "0x" + "aa".repeat(32),
  timestamp: 1_765_000_000,
  baseFeePerGas: 100_000_000n, // 0.1 Gwei
  gasLimit: 30_000_000n,
  gasUsed: 15_000_000n,
};

function makeBaseGraphItems(): ShadowGraphInitEdge[] {
  // Base equilibrium: 1 WETH = 3000 USDC across POOL_A and POOL_B (zero arb before victim).
  return [
    {
      edge: {
        edgeId: "poolA:weth->usdc",
        selector: "0x128acb08",
        poolAddress: POOL_A,
        poolId: null,
        poolNamespace: null,
        instanceKey: POOL_A,
        tokenIn: WETH,
        tokenOut: USDC,
        leavesStandingPosition: false,
      },
      quote: { amountIn: 10n ** 18n, amountOut: 3_000_000_000n },
    },
    {
      edge: {
        edgeId: "poolA:usdc->weth",
        selector: "0x128acb08",
        poolAddress: POOL_A,
        poolId: null,
        poolNamespace: null,
        instanceKey: POOL_A,
        tokenIn: USDC,
        tokenOut: WETH,
        leavesStandingPosition: false,
      },
      quote: { amountIn: 3_000_000_000n, amountOut: 999_000_000_000_000_000n },
    },
    {
      edge: {
        edgeId: "poolB:weth->usdc",
        selector: "0x128acb08",
        poolAddress: POOL_B,
        poolId: null,
        poolNamespace: null,
        instanceKey: POOL_B,
        tokenIn: WETH,
        tokenOut: USDC,
        leavesStandingPosition: false,
      },
      quote: { amountIn: 10n ** 18n, amountOut: 2_999_000_000n },
    },
    {
      edge: {
        edgeId: "poolB:usdc->weth",
        selector: "0x128acb08",
        poolAddress: POOL_B,
        poolId: null,
        poolNamespace: null,
        instanceKey: POOL_B,
        tokenIn: USDC,
        tokenOut: WETH,
        leavesStandingPosition: false,
      },
      quote: { amountIn: 3_000_000_000n, amountOut: 999_500_000_000_000_000n },
    },
    // Canonical WETH9 withdraw edge (must stay in graph, NEVER trigger standalone!)
    {
      edge: {
        edgeId: "weth9:withdraw",
        selector: "0x2e1a7d4d",
        poolAddress: WETH,
        poolId: null,
        poolNamespace: null,
        instanceKey: WETH,
        tokenIn: WETH,
        tokenOut: ZERO,
        leavesStandingPosition: false,
      },
      quote: { amountIn: 10n ** 18n, amountOut: 10n ** 18n },
    },
    // Non-WETH vault under SAME selector 0x2e1a7d4d (MUST NOT be filtered!)
    {
      edge: {
        edgeId: "vault2e1a:withdraw",
        selector: "0x2e1a7d4d",
        poolAddress: VAULT_2E1A,
        poolId: null,
        poolNamespace: null,
        instanceKey: VAULT_2E1A,
        tokenIn: DAI,
        tokenOut: WETH,
        leavesStandingPosition: false,
      },
      quote: { amountIn: 3_000n * 10n ** 18n, amountOut: 10n ** 18n },
    },
    // Two distinct UniV4 pools sharing singleton PoolManager address
    {
      edge: {
        edgeId: "v4:pool1:weth->usdc",
        selector: "0xf3cd914c",
        poolAddress: UNIV4_PM,
        poolId: V4_POOL_ID_1,
        poolNamespace: "uniswap-v4",
        instanceKey: `${UNIV4_PM}:${V4_POOL_ID_1}`,
        tokenIn: WETH,
        tokenOut: USDC,
        leavesStandingPosition: false,
      },
      quote: { amountIn: 10n ** 18n, amountOut: 2_998_000_000n },
    },
    {
      edge: {
        edgeId: "v4:pool2:weth->usdc",
        selector: "0xf3cd914c",
        poolAddress: UNIV4_PM,
        poolId: V4_POOL_ID_2,
        poolNamespace: "uniswap-v4",
        instanceKey: `${UNIV4_PM}:${V4_POOL_ID_2}`,
        tokenIn: WETH,
        tokenOut: USDC,
        leavesStandingPosition: false,
      },
      quote: { amountIn: 10n ** 18n, amountOut: 2_997_000_000n },
    },
    // Oracle-dependent Tectonic vault edge
    {
      edge: {
        edgeId: "tectonic:weth->usdc",
        selector: "0x2d59d767",
        poolAddress: TECTONIC_POOL,
        poolId: null,
        poolNamespace: null,
        instanceKey: TECTONIC_POOL,
        tokenIn: WETH,
        tokenOut: USDC,
        leavesStandingPosition: false,
      },
      quote: { amountIn: 10n ** 18n, amountOut: 2_995_000_000n },
    },
  ];
}

function makeUniV4TestScope(): PoolLogScopes {
  return (log) => {
    if (log.address.toLowerCase() !== UNIV4_PM) return null;
    if (log.topics[0]?.toLowerCase() !== V4_SWAP_TOPIC) return [];
    const id = log.topics[1]?.toLowerCase();
    return id && /^0x[0-9a-f]{64}$/.test(id) ? [id] : null;
  };
}

function packU256(n: bigint): string {
  return n.toString(16).padStart(64, "0");
}

function encodeMockStartupBatchOk(amountIn: bigint, amountOut: bigint): string {
  // BatchProbe format: [processed:32] [rsize:32] [magic:32][ok=1:32][gasUsed:32][receiptCount=2:32]
  //   receipt0: [hop=1 (fundingContext for 1-leg)][amount][amount][amount]
  //   receipt1: [hop=0][amountIn][amountOut][amountIn]
  const magic = 0xba7c0001n;
  const r0 = packU256(1n) + packU256(amountIn) + packU256(amountIn) + packU256(amountIn);
  const r1 = packU256(0n) + packU256(amountIn) + packU256(amountOut) + packU256(amountIn);
  const itemBody = packU256(magic) + packU256(1n) + packU256(150_000n) + packU256(2n) + r0 + r1;
  const rsize = BigInt(itemBody.length / 2);
  return "0x" + packU256(1n) + packU256(rsize) + itemBody;
}

function encodeMockSolverBatchResults(
  items: readonly { ok: boolean; gasUsed: bigint; preBal: bigint; postBal: bigint }[],
): string {
  // SolverBatchProbe format: [processed:32] then per item:
  //   [rsize:32] [magic:32][ok:32][gasUsed:32][preBal:32][postBal:32][retLen=0:32]
  const magic = 0xba7c1001n;
  let body = packU256(BigInt(items.length));
  for (const it of items) {
    const item =
      packU256(magic) +
      packU256(it.ok ? 1n : 0n) +
      packU256(it.gasUsed) +
      packU256(it.preBal) +
      packU256(it.postBal) +
      packU256(0n);
    body += packU256(BigInt(item.length / 2)) + item;
  }
  return "0x" + body;
}

test("MEV Blocker physical endpoint allowlist blocks third-party builders and plaintext URLs", () => {
  assert.doesNotThrow(() => assertMevBlockerEndpointAllowed("wss://searchers.mevblocker.io"));
  assert.doesNotThrow(() => assertMevBlockerEndpointAllowed("https://rpc.mevblocker.io"));

  for (const bad of [
    "https://rpc.titanbuilder.xyz",
    "https://rpc.beaverbuild.org",
    "https://relay.flashbots.net",
    "wss://evil.searchers.mevblocker.io.attacker.com",
    "http://searchers.mevblocker.io",
    "ws://searchers.mevblocker.io",
  ]) {
    assert.throws(() => assertMevBlockerEndpointAllowed(bad), /MEV Blocker isolation violation/);
  }
});

test("scrubOfaSecrets redacts API key, private key, and RPC URL in all formats", () => {
  const key = "0x15b1561ebfe073d5bb8ea5cc6c8b1b8a";
  const priv = "0x" + "de".repeat(32);
  const rpc = "https://eth-mainnet.g.alchemy.com/v2/SUPER_SECRET_TOKEN";
  const raw = `connect ${rpc} key=${key} bare=${key.slice(2).toUpperCase()} pk=${priv}`;
  const scrubbed = scrubOfaSecrets(raw, { apiKey: key, privateKey: priv, rpcUrl: rpc });
  assert(!scrubbed.includes(key));
  assert(!scrubbed.includes(key.slice(2)));
  assert(!scrubbed.includes(key.slice(2).toUpperCase()));
  assert(!scrubbed.includes(priv));
  assert(!scrubbed.includes("SUPER_SECRET_TOKEN"));
});

test("ShadowPriceGraph excludes canonical WETH9 standalone trigger without filtering non-WETH 0x2e1a7d4d vaults, isolates UniV4 pools, and wires oracle touches", () => {
  assert(NON_PRICE_IMPACT_TRIGGER_POOLS.has(WETH));
  const graph = new ShadowPriceGraph({
    items: makeBaseGraphItems(),
    logScopes: makeUniV4TestScope(),
    oracleTouchToEdges: new Map([[ORACLE_FEED, new Set(["tectonic:weth->usdc"])]]),
    hopTokensPerStep: 4,
  });

  // 1. WETH9-only log -> skipped as non-price-impact, zero triggered pools!
  const wethOnly = graph.matchVictimLogs([
    { address: WETH, topics: ["0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65"], data: "0x" },
  ]);
  assert.deepEqual(wethOnly.triggeredEdgeIds, []);
  assert.deepEqual(wethOnly.skippedNonImpactPools, [WETH]);

  // 2. Non-WETH vault under SAME selector 0x2e1a7d4d -> STILL triggered!
  const vaultHit = graph.matchVictimLogs([
    { address: VAULT_2E1A, topics: ["0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65"], data: "0x" },
  ]);
  assert.deepEqual(vaultHit.triggeredEdgeIds, ["vault2e1a:withdraw"]);

  // 3. UniV4 singleton PoolManager log -> hits ONLY V4_POOL_ID_1, NOT V4_POOL_ID_2, zero fallback!
  const v4Hit = graph.matchVictimLogs([
    { address: UNIV4_PM, topics: [V4_SWAP_TOPIC, V4_POOL_ID_1], data: "0x" },
  ]);
  assert.equal(v4Hit.hadFallbackManagers, false);
  assert.deepEqual(v4Hit.triggeredEdgeIds, ["v4:pool1:weth->usdc"]);

  // 4. Chainlink/oracle contract log -> triggers dependent Tectonic edge!
  const oracleHit = graph.matchVictimLogs([
    { address: ORACLE_FEED, topics: ["0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f"], data: "0x" },
  ]);
  assert.deepEqual(oracleHit.oracleTriggeredEdgeIds, ["tectonic:weth->usdc"]);
  assert.deepEqual(oracleHit.triggeredEdgeIds, ["tectonic:weth->usdc"]);
});

test("ShadowPriceGraph lock-free Rust overlay discovers post-victim bidirectional cycles and leaves base graph 100% untouched", () => {
  const graph = new ShadowPriceGraph({
    items: makeBaseGraphItems(),
    hopTokensPerStep: 4,
  });

  // Base equilibrium: overlaying exact same price yields 0 profitable cycles.
  const before = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "poolA:weth->usdc", amountIn: 10n ** 18n, amountOut: 3_000_000_000n }],
    { fundingTokens: [WETH], maxHops: 4, minSpreadBps: 5 },
  );
  assert.equal(before.candidates.length, 0);

  // Victim dumps USDC into POOL_A -> POOL_A now gives 3,150 USDC per 1 WETH (+5% arb against POOL_B usdc->weth!).
  const afterBuyImpact = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "poolA:weth->usdc", amountIn: 10n ** 18n, amountOut: 3_150_000_000n }],
    { fundingTokens: [WETH], maxHops: 4, minSpreadBps: 5 },
  );
  assert(afterBuyImpact.candidates.length >= 1, "must find WETH->USDC(poolA)->WETH(poolB) cycle");
  assert.deepEqual(afterBuyImpact.candidates[0]!.edgeIds, ["poolA:weth->usdc", "poolB:usdc->weth"]);
  assert(afterBuyImpact.candidates[0]!.spreadBps > 450);

  // Reverse direction (sell-side local signal): victim dumps WETH into POOL_A -> POOL_A usdc->weth gives 1.05 WETH per 3000 USDC!
  const afterSellImpact = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "poolA:usdc->weth", amountIn: 3_000_000_000n, amountOut: 1_050_000_000_000_000_000n }],
    { fundingTokens: [WETH], maxHops: 4, minSpreadBps: 5 },
  );
  assert(afterSellImpact.candidates.length >= 1, "must find WETH->USDC(poolB)->WETH(poolA) cycle");
  assert.deepEqual(afterSellImpact.candidates[0]!.edgeIds, ["poolB:weth->usdc", "poolA:usdc->weth"]);

  // Confirm ZERO base graph pollution after both overlays!
  const verifyClean = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "poolA:weth->usdc", amountIn: 10n ** 18n, amountOut: 3_000_000_000n }],
    { fundingTokens: [WETH], maxHops: 4, minSpreadBps: 5 },
  );
  assert.equal(verifyClean.candidates.length, 0);
});

test("Unix Domain Socket IPC streams BlockScan price deltas into ShadowPriceGraph cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ofa-ipc-test-"));
  const sockPath = join(dir, "price.sock");
  const server = new OfaPriceFeedIpcServer(sockPath);
  const graph = new ShadowPriceGraph({ items: makeBaseGraphItems(), hopTokensPerStep: 4 });

  try {
    await server.start();
    const received: number[] = [];
    const connected = new Promise<void>((resolve) => {
      const client = new OfaPriceFeedIpcClient({
        socketPath: sockPath,
        onStatus(s) {
          if (s === "connected") resolve();
        },
        onMessage(msg) {
          if (msg.kind === "price_delta") {
            const r = graph.applyBlockPriceDelta(msg);
            received.push(r.applied);
          }
        },
      });
      client.start();
      // Store cleanup on server test scope
      (server as unknown as { _testClient: OfaPriceFeedIpcClient })._testClient = client;
    });
    await connected;

    const prevQuoted = new Map<string, { amountIn: bigint; amountOut: bigint }>([
      ["poolB:usdc->weth", { amountIn: 3_000_000_000n, amountOut: 999_500_000_000_000_000n }],
    ]);
    const currentRows = new Map([
      [
        "poolB:usdc->weth",
        { status: "quoted", amountIn: 3_000_000_000n, amountOut: 1_010_000_000_000_000_000n },
      ],
    ]);
    const delta = buildPriceDeltaMessage({
      sourceBlock: 26_591_001,
      sourceBlockHash: "0x" + "cd".repeat(32),
      generation: 1,
      prevQuoted,
      currentRows,
    });
    assert(delta !== null);
    assert.equal(server.broadcast(delta), 1);

    // Wait briefly for Unix socket delivery
    const start = Date.now();
    while (received.length === 0 && Date.now() - start < 2000) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(received, [1]);
    assert.equal(graph.currentSourceBlock, 26_591_001);
    assert.equal(graph.getQuote("poolB:usdc->weth")?.amountOut, 1_010_000_000_000_000_000n);
  } finally {
    const client = (server as unknown as { _testClient?: OfaPriceFeedIpcClient })._testClient;
    await client?.stop();
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildVictimSimCall preserves EIP-7702 authorizationList and accessList verbatim", () => {
  const tx: OfaPendingTxEvent = {
    source: "mev-blocker",
    receivedAtMs: Date.now(),
    hash: "0x" + "12".repeat(32),
    from: VICTIM_FROM,
    to: ROUTER_TO,
    data: "0x3593564c0000",
    value: "0x0",
    gas: "0x100000",
    nonce: "0x5",
    type: "0x4",
    accessList: [{ address: POOL_A, storageKeys: ["0x" + "00".repeat(32)] }],
    authorizationList: [
      {
        chainId: "0x1",
        address: "0x0000000000000000000000000000000000000001",
        nonce: "0x0",
        yParity: "0x0",
        r: "0x1",
        s: "0x2",
      },
    ],
  };
  const call = buildVictimSimCall(tx);
  assert.equal(call.type, "0x4");
  assert.deepEqual(call.authorizationList, tx.authorizationList);
  assert.deepEqual(call.accessList, tx.accessList);
});

test("VictimOverlayEvaluator enforces nonce 3-state guard, same-block revert cache, and full Round1->Round2->Overlay->Round3a->Round3b->Wave1+Wave2 flow", async () => {
  const graph = new ShadowPriceGraph({ items: makeBaseGraphItems(), hopTokensPerStep: 4 });
  const collector = new MevBlockerWsCollector({
    apiKey: "0x" + "99".repeat(16),
    wsUrl: "wss://searchers.mevblocker.io",
  });

  // 1. Test stale nonce (< onChainNonce) -> already_mined_or_replaced
  let rpcCalls = 0;
  const staleRpc: OfaRpcTransport = {
    async postSingle() {
      rpcCalls++;
      throw new Error("unexpected");
    },
    async postBatch(reqs) {
      rpcCalls++;
      return reqs.map((r) =>
        r.method === "eth_getTransactionCount"
          ? { id: r.id, result: "0xa" }
          : { id: r.id, result: [{ calls: [{ status: "0x1", logs: [{ address: POOL_A, topics: [], data: "0x" }] }] }] },
      );
    },
  };
  const evalStale = new VictimOverlayEvaluator({ rpc: staleRpc, graph, collector });
  const baseVictim: OfaPendingTxEvent = {
    source: "mev-blocker",
    receivedAtMs: Date.now(),
    hash: "0x" + "21".repeat(32),
    from: VICTIM_FROM,
    to: ROUTER_TO,
    data: "0x3593564c11223344",
    value: "0x0",
    gas: "0x100000",
    nonce: "0x9", // < onChainNonce 0xa!
    maxFeePerGas: "0x3b9aca00",
  };
  const staleReport = await evalStale.evaluate({ tx: baseVictim, head: SAMPLE_HEAD });
  assert.equal(staleReport.outcome, "already_mined_or_replaced");
  assert.equal(rpcCalls, 1);

  // 2. Test maxFeePerGas < nextBaseFee -> 0 RPC calls!
  const lowFeeReport = await evalStale.evaluate({
    tx: { ...baseVictim, hash: "0x" + "22".repeat(32), maxFeePerGas: "0x1" },
    head: SAMPLE_HEAD,
  });
  assert.equal(lowFeeReport.outcome, "max_fee_below_next_base_fee");
  assert.equal(rpcCalls, 1);

  // 3. Test same-block revert negative cache -> 2nd identical revert uses 0 RPC!
  let revertBatchCalls = 0;
  const revertRpc: OfaRpcTransport = {
    async postSingle() {
      throw new Error("unexpected");
    },
    async postBatch(reqs) {
      revertBatchCalls++;
      return reqs.map((r) =>
        r.method === "eth_getTransactionCount"
          ? { id: r.id, result: "0xa" }
          : { id: r.id, result: [{ calls: [{ status: "0x0", logs: [] }] }] },
      );
    },
  };
  const evalRevert = new VictimOverlayEvaluator({ rpc: revertRpc, graph, collector });
  const revTx1: OfaPendingTxEvent = {
    ...baseVictim,
    hash: "0x" + "31".repeat(32),
    nonce: "0xa",
    data: "0x651afe83deadbeef",
  };
  const r1 = await evalRevert.evaluate({ tx: revTx1, head: SAMPLE_HEAD });
  assert.equal(r1.outcome, "victim_reverted");
  assert.equal(revertBatchCalls, 1);
  const r2 = await evalRevert.evaluate({
    tx: { ...revTx1, hash: "0x" + "32".repeat(32) },
    head: SAMPLE_HEAD,
  });
  assert.equal(r2.outcome, "known_block_revert_cached");
  assert.equal(revertBatchCalls, 1);

  // 4. Test nonce === onChainNonce + 1 without pending prior tx -> queued_nonce_deferred
  const queuedReport = await evalRevert.evaluate({
    tx: { ...baseVictim, hash: "0x" + "33".repeat(32), nonce: "0xb", data: "0x3593564c9999" },
    head: SAMPLE_HEAD,
  });
  assert.equal(queuedReport.outcome, "queued_nonce_deferred");

  // 5. Full end-to-end Round 1 -> Round 2 -> Rust Overlay -> Round 3a -> Round 3b (0x10) -> Wave 1 & Wave 2!
  const fakeScript = new Uint8Array([0x01, 0x00]); // minimal valid BotVM script bytes
  const fakeExecCalldata = buildExecuteCalldata(fakeScript);
  const dummyRuntimeCode = "0x6000" + BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX;
  const compiledProbe = compileStartupPrefix(
    {
      amount: 10n ** 18n,
      legs: [{ tokenIn: WETH, tokenOut: USDC, program: "0x0100" }],
    },
    EXECUTOR,
  );
  const startupItem = buildStartupBatchItem(compiledProbe, false)!;
  assert(startupItem !== null);

  const mockCompiler: OfaRouteCompiler = {
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    executorRuntimeCode: dummyRuntimeCode,
    preferRawEntry: true,
    compileQuoteProbeItem(edgeId): CompiledStartupBatchItem | null {
      return edgeId === "poolA:weth->usdc" ? startupItem : null;
    },
    compileCycleExecution({ edgeIds, amountInWeth }) {
      assert.deepEqual(edgeIds, ["poolA:weth->usdc", "poolB:usdc->weth"]);
      assert(amountInWeth > 0n);
      return { executeCalldataHex: fakeExecCalldata, profitToken: ADDR.WETH };
    },
  };

  let singleStep = 0;
  const preOwnerBal = 10_000n * 10n ** 18n;
  const preCoinbaseBal = 0n;
  const fullRpc: OfaRpcTransport = {
    async postBatch(reqs: readonly JsonRpcRequest[]): Promise<readonly JsonRpcResponse[]> {
      return reqs.map((r) => {
        if (r.method === "eth_getTransactionCount") return { id: r.id, result: "0xa" };
        // Round 1 victim sim hits POOL_A
        return {
          id: r.id,
          result: [{ calls: [{ status: "0x1", logs: [{ address: POOL_A, topics: [], data: "0x" }] }] }],
        };
      });
    },
    async postSingle(req: JsonRpcRequest): Promise<JsonRpcResponse> {
      singleStep++;
      const blockState = (req.params[0] as { blockStateCalls: Array<{ blockOverrides: { feeRecipient?: string }; calls: Array<{ data?: string }> }> }).blockStateCalls[0]!;
      if (singleStep === 1) {
        // Round 2: StartupPrefixBatchProbe -> POOL_A WETH->USDC now outputs 3150 USDC!
        return {
          id: req.id,
          result: [
            {
              calls: [
                { status: "0x1" },
                { status: "0x1", returnData: encodeMockStartupBatchOk(10n ** 18n, 3_150_000_000n) },
              ],
            },
          ],
        };
      }
      if (singleStep === 2) {
        // Round 3a (Wave 1 coarse grid: 4 amounts -> 3rd amount 1.0 WETH yields 0.04 WETH gross!)
        return {
          id: req.id,
          result: [
            {
              calls: [
                { status: "0x1" },
                {
                  status: "0x1",
                  returnData: encodeMockSolverBatchResults([
                    { ok: true, gasUsed: 220_000n, preBal: 0n, postBal: 2_000_000_000_000_000n },
                    { ok: true, gasUsed: 220_000n, preBal: 0n, postBal: 12_000_000_000_000_000n },
                    { ok: true, gasUsed: 220_000n, preBal: 0n, postBal: 40_000_000_000_000_000n },
                    { ok: true, gasUsed: 220_000n, preBal: 0n, postBal: 18_000_000_000_000_000n },
                  ]),
                },
              ],
            },
          ],
        };
      }
      if (singleStep === 3 || singleStep === 5) {
        // Round 3b final verification (Wave 1 or Wave 2): assert non-zero coinbase sentinel!
        assert.equal(blockState.blockOverrides.feeRecipient?.toLowerCase(), OFA_COINBASE_SENTINEL);
        const gross = singleStep === 3 ? 40_000_000_000_000_000n : 48_000_000_000_000_000n;
        const gasUsed = 240_000n;
        const baseFee = SAMPLE_HEAD.baseFeePerGas; // gasUsed == gasLimit/2 -> nextBaseFee == baseFee
        const estGasUnits = 220_000n + 18_000n + 21_000n;
        const estBaseCost = estGasUnits * baseFee;
        const bidWei = ((gross - estBaseCost) * 9200n) / 10_000n;
        const expectedSweep = buildNativeCoinbaseSweepCalldata({
          executeCalldataHex: fakeExecCalldata,
          grossProfitWeth: gross,
          bribeWei: bidWei,
          useRawEntry: true,
        });
        // Verify botCall used exact 0x10 native sweep calldata!
        assert.equal(blockState.calls[2]!.data, expectedSweep.calldataHex);
        const postOwnerBal = preOwnerBal + (gross - bidWei) - gasUsed * baseFee;
        const postCoinbaseBal = preCoinbaseBal + bidWei;
        return {
          id: req.id,
          result: [
            {
              calls: [
                { status: "0x1" },
                { status: "0x1", returnData: "0x" + packU256(preOwnerBal) + packU256(preCoinbaseBal) },
                { status: "0x1", gasUsed: "0x" + gasUsed.toString(16), returnData: "0x" },
                { status: "0x1", returnData: "0x" + packU256(postOwnerBal) + packU256(postCoinbaseBal) },
              ],
            },
          ],
        };
      }
      if (singleStep === 4) {
        // Wave 2 selectParallelSectionProbes 4-point refine grid -> improves gross to 0.048 WETH!
        return {
          id: req.id,
          result: [
            {
              calls: [
                { status: "0x1" },
                {
                  status: "0x1",
                  returnData: encodeMockSolverBatchResults([
                    { ok: true, gasUsed: 220_000n, preBal: 0n, postBal: 35_000_000_000_000_000n },
                    { ok: true, gasUsed: 220_000n, preBal: 0n, postBal: 48_000_000_000_000_000n },
                    { ok: true, gasUsed: 220_000n, preBal: 0n, postBal: 30_000_000_000_000_000n },
                    { ok: true, gasUsed: 220_000n, preBal: 0n, postBal: 28_000_000_000_000_000n },
                  ]),
                },
              ],
            },
          ],
        };
      }
      throw new Error(`unexpected postSingle step ${singleStep}`);
    },
  };

  const shadowDir = mkdtempSync(join(tmpdir(), "ofa-shadow-test-"));
  const shadowLogPath = join(shadowDir, "ofa-opportunities.jsonl");
  const mockTransport: MevBlockerBundleTransport = {
    endpointUrl: "wss://searchers.mevblocker.io",
    async sendBundleOverWs() {
      throw new Error("dry-run must never call sendBundleOverWs");
    },
    async cancelBundleOverWs() {
      return true;
    },
  };
  const executor = new MevBlockerExecutor({
    transport: mockTransport,
    dryRun: true,
    shadowLogPath,
    minNetProfitWei: 100_000_000_000_000n,
  });

  const emittedWaves: number[] = [];
  const evaluator = new VictimOverlayEvaluator({
    rpc: fullRpc,
    graph,
    collector,
    routeCompiler: mockCompiler,
    coarseGridWeth: [
      50_000_000_000_000_000n,
      250_000_000_000_000_000n,
      1_000_000_000_000_000n,
      4_000_000_000_000_000n,
    ],
    bribeBps: 9200,
    minNetProfitWei: 100_000_000_000_000n,
    onWaveReady: async (w) => {
      emittedWaves.push(w.wave);
      const res = await executor.submitEvaluatedWave(w);
      assert.equal(res.accepted, true);
      assert.equal(res.mode, "dry-run");
    },
  });

  try {
    const report = await evaluator.evaluate({
      tx: { ...baseVictim, hash: "0x" + "44".repeat(32), nonce: "0xa", data: "0x3593564cabcdef" },
      head: SAMPLE_HEAD,
    });
    assert.equal(report.outcome, "profitable_opportunity");
    assert.deepEqual(emittedWaves, [1, 2]);
    assert.equal(report.winningWave?.wave, 2);
    assert.equal(report.winningWave?.expectedGrossProfitWeth, 48_000_000_000_000_000n);
    assert.equal(executor.dryRunLoggedCount, 2);
    const lines = readFileSync(shadowLogPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    const w1 = JSON.parse(lines[0]!) as { wave: number; replacementUuid: string };
    const w2 = JSON.parse(lines[1]!) as { wave: number; replacementUuid: string };
    assert.equal(w1.wave, 1);
    assert.equal(w2.wave, 2);
    assert.equal(w1.replacementUuid, w2.replacementUuid);
  } finally {
    rmSync(shadowDir, { recursive: true, force: true });
  }
});

test("MevBlockerExecutor enforces live safety gates, EV floor, replacementUuid upgrade, and cancelExpiredBundles", async () => {
  const sent: Array<{ txs: readonly string[]; blockNumber: number; replacementUuid?: string }> = [];
  const cancelled: string[] = [];
  const transport: MevBlockerBundleTransport = {
    endpointUrl: "wss://searchers.mevblocker.io",
    async sendBundleOverWs(p) {
      sent.push(p);
      return "0x" + "ef".repeat(32);
    },
    async cancelBundleOverWs(uuid) {
      cancelled.push(uuid);
      return true;
    },
  };

  // Refuses live mode without explicit allowLiveSubmission=true
  assert.throws(
    () => new MevBlockerExecutor({ transport, dryRun: false }),
    /allowLiveSubmission=true/,
  );

  // Refuses third-party builder endpoint even in dry-run
  assert.throws(
    () =>
      new MevBlockerExecutor({
        transport: { ...transport, endpointUrl: "https://rpc.titanbuilder.xyz" },
        dryRun: true,
      }),
    /MEV Blocker isolation violation/,
  );

  const testWallet = ethers.Wallet.createRandom();
  const liveExec = new MevBlockerExecutor({
    transport,
    dryRun: false,
    allowLiveSubmission: true,
    signerPrivateKey: testWallet.privateKey,
    executorAddress: EXECUTOR,
    minNetProfitWei: 1_000_000_000_000_000n, // 0.001 ETH
  });

  const victimHash = "0x" + "55".repeat(32);
  const rawTx = "0x02f8700101843b9aca00843b9aca008252089411111111111111111111111111111111111111118080c080a0" + "11".repeat(32) + "a0" + "22".repeat(32);

  // Rejects netProfit below minNetProfitWei
  const lowNet = await liveExec.submitBackrun({
    victimTxHash: victimHash,
    signedBackrunRawTx: rawTx,
    targetBlock: 26_591_001,
    replacementUuid: `${victimHash}:26591001`,
    expectedGrossProfitWeth: 5_000_000_000_000_000n,
    expectedBaseGasCostWei: 100_000_000_000_000n,
    coinbaseBidWei: 4_500_000_000_000_000n,
    expectedNetProfitWei: 400_000_000_000_000n, // < 0.001 ETH
    gasUsed: 250_000n,
    edgeIds: ["poolA:weth->usdc", "poolB:usdc->weth"],
    amountInWeth: 10n ** 18n,
    wave: 1,
    evalMs: 85,
  });
  assert.equal(lowNet.accepted, false);
  assert.equal(lowNet.rejectedReason, "net_profit_below_min_threshold");
  assert.equal(sent.length, 0);

  // Accepts Wave 1 profitable bid
  const ok1 = await liveExec.submitBackrun({
    victimTxHash: victimHash,
    signedBackrunRawTx: rawTx,
    targetBlock: 26_591_001,
    replacementUuid: `${victimHash}:26591001`,
    expectedGrossProfitWeth: 20_000_000_000_000_000n,
    expectedBaseGasCostWei: 100_000_000_000_000n,
    coinbaseBidWei: 17_000_000_000_000_000n,
    expectedNetProfitWei: 2_900_000_000_000_000n,
    gasUsed: 250_000n,
    edgeIds: ["poolA:weth->usdc", "poolB:usdc->weth"],
    amountInWeth: 10n ** 18n,
    wave: 1,
    evalMs: 88,
  });
  assert.equal(ok1.accepted, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.blockNumber, 26_591_001);
  assert.equal(sent[0]!.txs[0], victimHash);

  // Rejects non-improving Wave 2 replacement bid
  const nonImproving = await liveExec.submitBackrun({
    victimTxHash: victimHash,
    signedBackrunRawTx: rawTx,
    targetBlock: 26_591_001,
    replacementUuid: `${victimHash}:26591001`,
    expectedGrossProfitWeth: 20_000_000_000_000_000n,
    expectedBaseGasCostWei: 100_000_000_000_000n,
    coinbaseBidWei: 17_000_000_000_000_000n, // equal, not higher!
    expectedNetProfitWei: 2_900_000_000_000_000n,
    gasUsed: 250_000n,
    edgeIds: ["poolA:weth->usdc", "poolB:usdc->weth"],
    amountInWeth: 10n ** 18n,
    wave: 2,
    evalMs: 110,
  });
  assert.equal(nonImproving.accepted, false);
  assert.equal(nonImproving.rejectedReason, "non_improving_replacement_bid");

  // Cancels expired bundle when head advances to 26_591_001
  const cancelledCount = await liveExec.cancelExpiredBundles(26_591_001);
  assert.equal(cancelledCount, 1);
  assert.deepEqual(cancelled, [`${victimHash}:26591001`]);
});

function makeEdge(input: {
  edgeId: string;
  poolAddress: string;
  poolId?: string | null;
  tokenIn: string;
  tokenOut: string;
  selector?: string;
}): ShadowGraphInitEdge["edge"] {
  const poolId = input.poolId ?? null;
  return {
    edgeId: input.edgeId,
    selector: input.selector ?? "0x128acb08",
    poolAddress: input.poolAddress,
    poolId,
    poolNamespace: null,
    instanceKey: poolId ? `${input.poolAddress.toLowerCase()}:${poolId.toLowerCase()}` : input.poolAddress.toLowerCase(),
    tokenIn: input.tokenIn,
    tokenOut: input.tokenOut,
    leavesStandingPosition: false,
  };
}

test("Multi-asset non-WETH flashloan cycle (USDC->USDT->USDC) executes end-to-end with gas-priority-fee bidding", async () => {
  const POOL_WETH_USDC = "0x9111111111111111111111111111111111111111";
  const POOL_STABLE_A = "0x9222222222222222222222222222222222222222";
  const POOL_STABLE_B = "0x9333333333333333333333333333333333333333";
  const USDT = ADDR.USDT.toLowerCase();

  // Graph has WETH<->USDC reference mark (1 WETH = 3000 USDC) + a pure stablecoin cycle USDC<->USDT (NO WETH in cycle!)
  const items: ShadowGraphInitEdge[] = [
    {
      edge: makeEdge({ edgeId: "ref:weth->usdc", poolAddress: POOL_WETH_USDC, tokenIn: WETH, tokenOut: USDC }),
      quote: { amountIn: 10n ** 18n, amountOut: 3_000_000_000n },
    },
    {
      edge: makeEdge({ edgeId: "ref:usdc->weth", poolAddress: POOL_WETH_USDC, tokenIn: USDC, tokenOut: WETH }),
      quote: { amountIn: 3_000_000_000n, amountOut: 10n ** 18n },
    },
    {
      edge: makeEdge({ edgeId: "stableA:usdc->usdt", poolAddress: POOL_STABLE_A, tokenIn: USDC, tokenOut: USDT }),
      quote: { amountIn: 3_000_000_000n, amountOut: 2_997_000_000n },
    },
    {
      edge: makeEdge({ edgeId: "stableB:usdt->usdc", poolAddress: POOL_STABLE_B, tokenIn: USDT, tokenOut: USDC }),
      quote: { amountIn: 3_000_000_000n, amountOut: 2_997_000_000n },
    },
  ];
  const graph = new ShadowPriceGraph({ items, sourceBlock: 26_591_000 });
  graph.setDefaultFundingTokens([WETH, USDC]);

  // Verify valuation conversion round-trip: 1 WETH <-> 3000 USDC
  assert.equal(graph.wethToTokenAmount(USDC, 10n ** 18n), 3_000_000_000n);
  assert.equal(graph.valueTokenInWeth(USDC, 3_000_000_000n), 10n ** 18n);

  const fakeScript = new Uint8Array([0x01, 0x00]);
  const fakeExecCalldata = buildExecuteCalldata(fakeScript);
  const compiledProbe = compileStartupPrefix(
    { amount: 10n ** 18n, legs: [{ tokenIn: WETH, tokenOut: USDC, program: "0x0100" }] },
    EXECUTOR,
  );
  const startupItem = buildStartupBatchItem(compiledProbe, false)!;

  const multiAssetCompiler: OfaRouteCompiler = {
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    supportedFundingTokens: [WETH, USDC],
    compileQuoteProbeItem(edgeId) {
      return edgeId === "stableA:usdc->usdt" ? startupItem : null;
    },
    resolveCycleFlashRotation(edgeIds) {
      return { rotatedEdgeIds: edgeIds, flashToken: USDC };
    },
    compileCycleExecution({ edgeIds, amountIn }) {
      assert.deepEqual(edgeIds, ["stableA:usdc->usdt", "stableB:usdt->usdc"]);
      assert(amountIn && amountIn > 0n);
      return { executeCalldataHex: fakeExecCalldata, profitToken: USDC, rotatedEdgeIds: edgeIds };
    },
  };

  let step = 0;
  const baseFee = SAMPLE_HEAD.baseFeePerGas;
  const preOwnerBal = 10_000n * 10n ** 18n;
  const mockRpc: OfaRpcTransport = {
    async postBatch(reqs) {
      return reqs.map((r) =>
        r.method === "eth_getTransactionCount"
          ? { id: r.id, result: "0x1" }
          : { id: r.id, result: [{ calls: [{ status: "0x1", logs: [{ address: POOL_STABLE_A, topics: [], data: "0x" }] }] }] },
      );
    },
    async postSingle(req) {
      step++;
      if (step === 1) {
        // Round 2: POOL_STABLE_A USDC->USDT now outputs +5% (1.05 USDT per 1 USDC)!
        return {
          id: req.id,
          result: [{ calls: [{ status: "0x1" }, { status: "0x1", returnData: encodeMockStartupBatchOk(10n ** 18n, 1_050_000_000_000_000_000n) }] }],
        };
      }
      if (step === 2) {
        // Round 3a: yields 150 USDC gross profit (= 0.05 WETH!) on 3rd grid amount
        return {
          id: req.id,
          result: [
            {
              calls: [
                { status: "0x1" },
                {
                  status: "0x1",
                  returnData: encodeMockSolverBatchResults([
                    { ok: true, gasUsed: 200_000n, preBal: 0n, postBal: 15_000_000n },
                    { ok: true, gasUsed: 200_000n, preBal: 0n, postBal: 60_000_000n },
                    { ok: true, gasUsed: 200_000n, preBal: 0n, postBal: 150_000_000n },
                    { ok: true, gasUsed: 200_000n, preBal: 0n, postBal: 90_000_000n },
                  ]),
                },
              ],
            },
          ],
        };
      }
      // Round 3b: non-WETH gas-priority-fee verification (5 calls after victim: preObs, preTok, botCall, postObs, postTok)
      const blockState = (req.params[0] as { blockStateCalls: Array<{ calls: Array<{ maxPriorityFeePerGas?: string }> }> }).blockStateCalls[0]!;
      const botCall = blockState.calls[3]!;
      assert(botCall.maxPriorityFeePerGas && BigInt(botCall.maxPriorityFeePerGas) > 0n);
      const priorityFee = BigInt(botCall.maxPriorityFeePerGas);
      const actualGas = 210_000n;
      const coinbaseDelta = actualGas * priorityFee;
      const postOwner = preOwnerBal - actualGas * (baseFee + priorityFee);
      const encPair = (a: bigint, b: bigint) =>
        "0x" + a.toString(16).padStart(64, "0") + b.toString(16).padStart(64, "0");
      return {
        id: req.id,
        result: [
          {
            calls: [
              { status: "0x1" },
              { status: "0x1", returnData: encPair(preOwnerBal, 0n) },
              { status: "0x1", returnData: "0x" + "0".repeat(64) },
              { status: "0x1", gasUsed: "0x" + actualGas.toString(16) },
              { status: "0x1", returnData: encPair(postOwner, coinbaseDelta) },
              { status: "0x1", returnData: "0x" + (150_000_000n).toString(16).padStart(64, "0") },
            ],
          },
        ],
      };
    },
  };

  const waves: Array<{ profitToken?: string; bribeMode?: string; maxPriorityFeePerGas?: bigint; net: bigint }> = [];
  const evaluator = new VictimOverlayEvaluator({
    rpc: mockRpc,
    graph,
    routeCompiler: multiAssetCompiler,
    coarseGridWeth: [
      50_000_000_000_000_000n,
      250_000_000_000_000_000n,
      1_000_000_000_000_000n,
      4_000_000_000_000_000n,
    ],
    bribeBps: 9000,
    minNetProfitWei: 1_000_000_000_000_000n,
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 10n ** 18n,
    onWaveReady(w) {
      waves.push({
        profitToken: w.profitToken,
        bribeMode: w.bribeMode,
        maxPriorityFeePerGas: w.maxPriorityFeePerGas,
        net: w.expectedNetProfitWei,
      });
    },
  });

  const rep = await evaluator.evaluate({
    tx: {
      source: "mev-blocker",
      receivedAtMs: Date.now(),
      hash: "0x" + "77".repeat(32),
      from: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      to: POOL_STABLE_A,
      data: "0x3593564c0000",
      value: "0x0",
      gas: "0x50000",
      nonce: "0x1",
      maxFeePerGas: "0x77359400",
    },
    head: SAMPLE_HEAD,
  });

  assert.equal(rep.outcome, "profitable_opportunity", rep.errorMessage);
  assert.equal(waves.length, 1);
  assert.equal(waves[0]!.profitToken?.toLowerCase(), USDC);
  assert.equal(waves[0]!.bribeMode, "gas-priority-fee");
  assert((waves[0]!.maxPriorityFeePerGas ?? 0n) > 0n);
  assert(waves[0]!.net >= 1_000_000_000_000_000n);
});

test("catchUpShadowGraphByLogs halves eth_getLogs ranges on provider error and updates ShadowPriceGraph quotes", async () => {
  const items: ShadowGraphInitEdge[] = [
    {
      edge: makeEdge({ edgeId: "poolA:weth->usdc", poolAddress: POOL_A, tokenIn: WETH, tokenOut: USDC }),
      quote: { amountIn: 10n ** 18n, amountOut: 3_000_000_000n },
    },
  ];
  const graph = new ShadowPriceGraph({ items, sourceBlock: 100, sourceBlockHash: "0x" + "11".repeat(32) });
  const compiledProbe = compileStartupPrefix(
    { amount: 10n ** 18n, legs: [{ tokenIn: WETH, tokenOut: USDC, program: "0x0100" }] },
    EXECUTOR,
  );
  const startupItem = buildStartupBatchItem(compiledProbe, false)!;
  const compiler: OfaRouteCompiler = {
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    compileQuoteProbeItem: (eid) => (eid === "poolA:weth->usdc" ? startupItem : null),
    compileCycleExecution: () => null,
  };

  let logCalls = 0;
  const rpc: OfaRpcTransport = {
    async postBatch() {
      return [];
    },
    async postSingle(req) {
      if (req.method === "eth_getLogs") {
        logCalls++;
        const p = req.params[0] as { fromBlock: string; toBlock: string };
        const from = Number(BigInt(p.fromBlock));
        const to = Number(BigInt(p.toBlock));
        if (to - from >= 2) {
          return { id: req.id, error: { code: -32005, message: "query returned more than 10000 results" } };
        }
        return { id: req.id, result: [{ address: POOL_A, topics: [], data: "0x" }] };
      }
      return {
        id: req.id,
        result: [{ calls: [{ status: "0x1", returnData: encodeMockStartupBatchOk(10n ** 18n, 3_200_000_000n) }] }],
      };
    },
  };

  const res = await catchUpShadowGraphByLogs({
    rpc,
    graph,
    compiler,
    fromBlock: 100,
    toBlock: 104,
    toBlockHash: "0x" + "22".repeat(32),
  });
  assert(logCalls >= 3, "expected adaptive halving on eth_getLogs error");
  assert.equal(res.blocksScanned, 4);
  assert.equal(res.appliedQuotes, 1);
  assert.equal(graph.currentSourceBlock, 104);
  assert.equal(graph.getQuote("poolA:weth->usdc")?.amountOut, 3_200_000_000n);
});

test("v3.1 Gate 2-1: Multi-candidate Top-4 selection evaluates deeper Cycle #2 instead of breaking at shallow Cycle #1, chunking >4 items safely", async () => {
  const POOL_SHALLOW_CLOSE = "0x8111111111111111111111111111111111111111";
  const POOL_DEEP_CLOSE = "0x8222222222222222222222222222222222222222";
  // Cycle #1 uses POOL_SHALLOW_CLOSE (marginally higher small-quote rate 1.002 vs 1.001 -> ranked #1 by Rust!),
  // while Cycle #2 uses POOL_DEEP_CLOSE (ranked #2 by Rust, but actually profitable at size!).
  const items: ShadowGraphInitEdge[] = [
    {
      edge: makeEdge({ edgeId: "victim:weth->usdc", poolAddress: POOL_A, tokenIn: WETH, tokenOut: USDC }),
      quote: { amountIn: 10n ** 18n, amountOut: 3_000_000_000n },
    },
    {
      edge: makeEdge({ edgeId: "shallow:usdc->weth", poolAddress: POOL_SHALLOW_CLOSE, tokenIn: USDC, tokenOut: WETH }),
      quote: { amountIn: 3_000_000_000n, amountOut: 1_002_000_000_000_000_000n },
    },
    {
      edge: makeEdge({ edgeId: "deep:usdc->weth", poolAddress: POOL_DEEP_CLOSE, tokenIn: USDC, tokenOut: WETH }),
      quote: { amountIn: 3_000_000_000n, amountOut: 1_001_000_000_000_000_000n },
    },
  ];
  const graph = new ShadowPriceGraph({ items, sourceBlock: 26_591_000, sourceBlockHash: SAMPLE_HEAD.hash });
  const compiledProbe = compileStartupPrefix(
    { amount: 10n ** 18n, legs: [{ tokenIn: WETH, tokenOut: USDC, program: "0x0100" }] },
    EXECUTOR,
  );
  const startupItem = buildStartupBatchItem(compiledProbe, false)!;
  const shallowExec = buildExecuteCalldata(new Uint8Array([0x01, 0x11]));
  const deepExec = buildExecuteCalldata(new Uint8Array([0x01, 0x22]));
  const v3DummyCode = "0x6000" + BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX + BOTVM_V3_FAST_OPCODES_MAGIC_HEX;

  const compiledCycles = new Set<string>();
  const compiler: OfaRouteCompiler = {
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    executorRuntimeCode: v3DummyCode,
    preferRawEntry: true,
    compileQuoteProbeItem: (eid) => (eid === "victim:weth->usdc" ? startupItem : null),
    compileCycleExecution({ edgeIds }) {
      const key = edgeIds.join("->");
      compiledCycles.add(key);
      const isDeep = edgeIds.includes("deep:usdc->weth");
      return {
        executeCalldataHex: isDeep ? deepExec : shallowExec,
        profitToken: ADDR.WETH,
        rotatedEdgeIds: edgeIds,
      };
    },
  };

  let solverBatchCalls = 0;
  const rpc: OfaRpcTransport = {
    async postBatch(reqs) {
      return reqs.map((r) =>
        r.method === "eth_getTransactionCount"
          ? { id: r.id, result: "0x1" }
          : { id: r.id, result: [{ calls: [{ status: "0x1", logs: [{ address: POOL_A, topics: [], data: "0x" }] }] }] },
      );
    },
    async postSingle(req) {
      const bState = (req.params[0] as { blockStateCalls: Array<{ blockOverrides: { feeRecipient?: string }; calls: Array<{ data?: string }> }> }).blockStateCalls[0]!;
      const lastCallData = bState.calls[bState.calls.length - 1]?.data ?? "";
      // Round 2 StartupPrefixBatchProbe (2 calls: victim + batch)
      if (bState.calls.length === 2 && !bState.blockOverrides.feeRecipient) {
        return {
          id: req.id,
          result: [{ calls: [{ status: "0x1" }, { status: "0x1", returnData: encodeMockStartupBatchOk(10n ** 18n, 3_300_000_000n) }] }],
        };
      }
      // Round 3a SolverBatchProbe (2 calls: victim + solverBatch, feeRecipient = OFA_COINBASE_SENTINEL)
      if (bState.calls.length === 2 && bState.blockOverrides.feeRecipient) {
        solverBatchCalls++;
        // Verify chunking: 2 cycles * 6 grid points = 12 trials -> 3 calls of <=4 items each!
        const isDeepChunk = lastCallData.toLowerCase().includes(deepExec.slice(2).toLowerCase());
        const isShallowOnlyChunk = !isDeepChunk;
        return {
          id: req.id,
          result: [
            {
              calls: [
                { status: "0x1" },
                {
                  status: "0x1",
                  returnData: encodeMockSolverBatchResults(
                    isShallowOnlyChunk
                      ? [
                          { ok: false, gasUsed: 120_000n, preBal: 0n, postBal: 0n },
                          { ok: false, gasUsed: 120_000n, preBal: 0n, postBal: 0n },
                          { ok: false, gasUsed: 120_000n, preBal: 0n, postBal: 0n },
                          { ok: false, gasUsed: 120_000n, preBal: 0n, postBal: 0n },
                        ]
                      : [
                          { ok: false, gasUsed: 120_000n, preBal: 500n, postBal: 500n },
                          { ok: false, gasUsed: 120_000n, preBal: 500n, postBal: 500n },
                          { ok: true, gasUsed: 180_000n, preBal: 500n, postBal: 500n + 60_000_000_000_000_000n },
                          { ok: true, gasUsed: 180_000n, preBal: 500n, postBal: 500n + 25_000_000_000_000_000n },
                        ],
                  ),
                },
              ],
            },
          ],
        };
      }
      // Round 3b Final verification: verify BotVM v3 0x12 fast sweep with preWethBalance = 500n!
      const gross = 60_000_000_000_000_000n;
      const gasUsed = 195_000n;
      const baseFee = SAMPLE_HEAD.baseFeePerGas;
      const estBaseCost = (180_000n + 15_000n + 21_000n) * baseFee;
      const bidWei = ((gross - estBaseCost) * 9500n) / 10_000n;
      const expected0x12 = buildFastWethSweepCalldata({
        executeCalldataHex: deepExec,
        preWethBalance: 500n,
        grossProfitWeth: gross,
        bribeWei: bidWei,
        useRawEntry: true,
      });
      assert.equal(bState.calls[2]!.data, expected0x12.calldataHex, "must wrap deep cycle with 0x12 fast sweep");
      const preOwner = 10_000n * 10n ** 18n;
      const pack = (x: bigint) => x.toString(16).padStart(64, "0");
      return {
        id: req.id,
        result: [
          {
            calls: [
              { status: "0x1" },
              { status: "0x1", returnData: "0x" + pack(preOwner) + pack(0n) },
              { status: "0x1", gasUsed: "0x" + gasUsed.toString(16), returnData: "0x" },
              { status: "0x1", returnData: "0x" + pack(preOwner + (gross - bidWei) - gasUsed * baseFee) + pack(bidWei) },
            ],
          },
        ],
      };
    },
  };

  const evaluator = new VictimOverlayEvaluator({
    rpc,
    graph,
    routeCompiler: compiler,
    enableWave2Refine: false,
  });
  const rep = await evaluator.evaluate({
    tx: {
      source: "mev-blocker",
      receivedAtMs: Date.now(),
      hash: "0x" + "81".repeat(32),
      from: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      to: POOL_A,
      data: "0x3593564c0001",
      value: "0x0",
      gas: "0x60000",
      nonce: "0x1",
      maxFeePerGas: "0x77359400",
    },
    head: SAMPLE_HEAD,
  });

  assert.equal(rep.outcome, "profitable_opportunity", rep.errorMessage);
  assert.equal(compiledCycles.size, 2, "both Cycle #1 and Cycle #2 must be compiled without early break;");
  assert.equal(rep.diagnostics?.cyclesTested, 2);
  assert.equal(solverBatchCalls, 3, "12 trials must chunk into 3 calls of <=4 items without truncation");
  assert.ok(rep.winningWave?.edgeIds.includes("deep:usdc->weth"), "must win on deeper Cycle #2");
  assert.equal(rep.winningWave?.sweepMode, "v3-fast-0x12");
});

test("v3.1 Gate 2-2 & 2-3: EthSimulateV1Simulator prefixCalls cross-victim isolation, PREFIX_CALL_REVERTED guard, and BotVM v3 Lowering Rescue", async () => {
  const { createServer } = await import("node:http");
  const runtimeImg = loadBotVmRuntimeCode(OWNER);
  const BALANCE_TAG = ethers.keccak256(ethers.toUtf8Bytes("mev.static-balance-observer.result.v3"));
  const obsReturn = (bal: bigint) => BALANCE_TAG + bal.toString(16).padStart(64, "0");

  const seenSimulateCalls: Array<{ callsLen: number; firstFrom: string; botDataLen: number }> = [];
  let revertPrefixMode = false;

  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params: unknown[] };
      if (body.method === "eth_call") {
        // Allowance read -> return MaxUint256 (warm!)
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x" + "f".repeat(64) }));
        return;
      }
      const bsc = (body.params[0] as { blockStateCalls: Array<{ calls: Array<{ from: string; to: string; data: string }> }> }).blockStateCalls[0]!;
      const calls = bsc.calls;
      seenSimulateCalls.push({
        callsLen: calls.length,
        firstFrom: calls[0]!.from.toLowerCase(),
        botDataLen: calls[2]?.data.length ?? 0,
      });

      // Single-plan overlay schemaVersion 9/10 has 4 calls: [prefixVictim, preObs, botCall, postObs]
      if (calls.length === 4) {
        if (revertPrefixMode) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: [
                {
                  number: "0x" + (SAMPLE_HEAD.number + 1).toString(16),
                  timestamp: "0x" + (SAMPLE_HEAD.timestamp + 12).toString(16),
                  gasLimit: "0x" + SAMPLE_HEAD.gasLimit.toString(16),
                  baseFeePerGas: "0x" + SAMPLE_HEAD.baseFeePerGas.toString(16),
                  parentHash: SAMPLE_HEAD.hash,
                  calls: [
                    { status: "0x0", gasUsed: "0x6000", returnData: "0x", error: { code: 3, message: "execution reverted" } },
                    { status: "0x1", gasUsed: "0x7000", returnData: obsReturn(100n) },
                    { status: "0x1", gasUsed: "0x20000", returnData: "0x" },
                    { status: "0x1", gasUsed: "0x7000", returnData: obsReturn(999_999_999_999_999_999n) },
                  ],
                },
              ],
            }),
          );
          return;
        }
        const botData = calls[2]!.data;
        // Lowered direct script uses executeRaw() (0x061cf194, ~215 bytes -> 135k gas); unlowered 0x0c flow uses execute() (0x09c5eabe, ~617 bytes -> 255k gas)!
        const isLowered = botData.toLowerCase().startsWith("0x061cf194") || botData.length < 800;
        const botGas = isLowered ? 135_000n : 255_000n;
        const preWeth = 2_000_000_000_000_000_000n;
        const grossProfit = 120_000_000_000_000n; // 0.00012 ETH at 0.1 gwei baseFee: unlowered net=0.000093 ETH (<0.0001 floor), lowered net=0.000105 ETH (>0.0001 floor)!
        const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
        const padAddr = (a: string) => "0x" + a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
        const padU256 = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");
        const poolAddr = "0x3333333333333333333333333333333333333333";
        const logs = [
          // Leg 1: executor sends 1 WETH to pool, receives 3000 USDC
          { address: ADDR.WETH, topics: [transferTopic, padAddr(EXECUTOR), padAddr(poolAddr)], data: padU256(10n ** 18n) },
          { address: ADDR.USDC, topics: [transferTopic, padAddr(poolAddr), padAddr(EXECUTOR)], data: padU256(3_000_000_000n) },
          // Leg 2: executor sends 3000 USDC to pool2, receives 1.00033 WETH
          { address: ADDR.USDC, topics: [transferTopic, padAddr(EXECUTOR), padAddr(POOL_B)], data: padU256(3_000_000_000n) },
          { address: ADDR.WETH, topics: [transferTopic, padAddr(POOL_B), padAddr(EXECUTOR)], data: padU256(10n ** 18n + grossProfit) },
        ];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: [
              {
                number: "0x" + (SAMPLE_HEAD.number + 1).toString(16),
                timestamp: "0x" + (SAMPLE_HEAD.timestamp + 12).toString(16),
                gasLimit: "0x" + SAMPLE_HEAD.gasLimit.toString(16),
                baseFeePerGas: "0x" + SAMPLE_HEAD.baseFeePerGas.toString(16),
                parentHash: SAMPLE_HEAD.hash,
                calls: [
                  { status: "0x1", gasUsed: "0x9000", returnData: "0x" },
                  { status: "0x1", gasUsed: "0x8000", returnData: obsReturn(preWeth) },
                  { status: "0x1", gasUsed: "0x" + botGas.toString(16), returnData: "0x", logs },
                  { status: "0x1", gasUsed: "0x8000", returnData: obsReturn(preWeth + grossProfit) },
                ],
              },
            ],
          }),
        );
        return;
      }

      // Coalesced batch call: [prefixVictim, batchCall1, ...]
      const batchCallsCount = calls.length - 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: [
            {
              number: "0x" + (SAMPLE_HEAD.number + 1).toString(16),
              timestamp: "0x" + (SAMPLE_HEAD.timestamp + 12).toString(16),
              gasLimit: "0x" + SAMPLE_HEAD.gasLimit.toString(16),
              baseFeePerGas: "0x" + SAMPLE_HEAD.baseFeePerGas.toString(16),
              parentHash: SAMPLE_HEAD.hash,
              calls: [
                { status: "0x1", gasUsed: "0x9000", returnData: "0x" },
                ...Array.from({ length: batchCallsCount }, () => ({
                  status: "0x1",
                  gasUsed: "0x40000",
                  returnData: encodeMockSolverBatchResults([
                    { ok: true, gasUsed: 255_000n, preBal: 2_000_000_000_000_000_000n, postBal: 2_000_330_000_000_000_000n },
                    { ok: true, gasUsed: 255_000n, preBal: 2_000_000_000_000_000_000n, postBal: 2_000_330_000_000_000_000n },
                  ]),
                })),
              ],
            },
          ],
        }),
      );
    });
  });

  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const sim = new EthSimulateV1Simulator(
    `http://127.0.0.1:${port}`,
    EXECUTOR,
    OWNER,
    runtimeImg,
    true,
    undefined,
    { solverBatchProbe: true, staticLowering: true },
  );

  try {
    const source = { number: SAMPLE_HEAD.number, hash: SAMPLE_HEAD.hash, generation: SAMPLE_HEAD.number };
    const header = { ...SAMPLE_HEAD, transactionHashes: [] };
    // Build a real 2-leg runtime-amount-flow plan (allowance + patched router call) that lowers via Tier-1 symbolic lowering!
    const { concatBytes, uint24ToBytes, uint256ToBytes } = await import("../../encoder.js");
    const abi = ethers.AbiCoder.defaultAbiCoder();
    const pool1 = "0x3333333333333333333333333333333333333333";
    const templateBytes = ethers.getBytes("0x38ed1739" + abi.encode(["uint256", "address"], [0n, EXECUTOR]).slice(2));
    const prog1 = ethers.hexlify(
      concatBytes(
        Uint8Array.of(1),
        Uint8Array.of(4),
        ethers.getBytes(ADDR.WETH),
        ethers.getBytes(pool1),
        Uint8Array.of(0),
        uint256ToBytes(ethers.MaxUint256),
        Uint8Array.of(1),
        ethers.getBytes(pool1),
        Uint8Array.of(0, 255, 0, 0, 0, 0, 0, 0, 1),
        uint24ToBytes(4),
        Uint8Array.of(0),
        uint24ToBytes(templateBytes.length),
        templateBytes,
      ),
    );
    const prog2 = ethers.hexlify(
      concatBytes(
        Uint8Array.of(1),
        Uint8Array.of(4),
        ethers.getBytes(ADDR.USDC),
        ethers.getBytes(POOL_B),
        Uint8Array.of(0),
        uint256ToBytes(ethers.MaxUint256),
        Uint8Array.of(1),
        ethers.getBytes(POOL_B),
        Uint8Array.of(0, 255, 0, 0, 0, 0, 0, 0, 1),
        uint24ToBytes(4),
        Uint8Array.of(0),
        uint24ToBytes(templateBytes.length),
        templateBytes,
      ),
    );
    const flowPlan = {
      root: {
        adapterId: "runtime-amount-flow",
        target: EXECUTOR,
        tokenIn: ADDR.WETH,
        tokenOut: ADDR.WETH,
        amount: 10n ** 18n,
        params: {
          legs: JSON.stringify([
            { tokenIn: ADDR.WETH, tokenOut: ADDR.USDC, program: prog1 },
            { tokenIn: ADDR.USDC, tokenOut: ADDR.WETH, program: prog2 },
          ]),
          quoteToleranceRawUnits: 0n,
          minimumReturn: 10n ** 18n + 1n,
        },
        children: [],
      },
      netProfit: 0n,
      profitToken: ADDR.WETH,
      flashAmount: 10n ** 18n,
      templateName: "test-runtime-flow",
    };

    const victimA = [{ from: "0x100000000000000000000000000000000000000a", to: POOL_A, data: "0x1234" }];
    const victimB = [{ from: "0x100000000000000000000000000000000000000b", to: POOL_A, data: "0x5678" }];

    // 1. Cross-victim batch isolation: concurrent calls for victimA and victimB must NOT coalesce together!
    const [resA1, resA2, resB1, resB2] = await Promise.all([
      sim.simulate(flowPlan, { source, header, captureAmountEvidence: true, prefixCalls: victimA, signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 }),
      sim.simulate(flowPlan, { source, header, captureAmountEvidence: true, prefixCalls: victimA, signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 }),
      sim.simulate(flowPlan, { source, header, captureAmountEvidence: true, prefixCalls: victimB, signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 }),
      sim.simulate(flowPlan, { source, header, captureAmountEvidence: true, prefixCalls: victimB, signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 }),
    ]);
    assert.equal(resA1.success, true);
    assert.equal(resA2.success, true);
    assert.equal(resB1.success, true);
    assert.equal(resB2.success, true);
    const batchSenders = seenSimulateCalls.map((c) => c.firstFrom);
    assert.ok(batchSenders.includes(victimA[0]!.from));
    assert.ok(batchSenders.includes(victimB[0]!.from));

    // 2. Prefix-call revert check: reverted prefix call MUST fail closed as PREFIX_CALL_REVERTED!
    revertPrefixMode = true;
    const revRes = await sim.simulate(flowPlan, {
      source,
      header,
      captureAmountEvidence: false,
      prefixCalls: victimA,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
    });
    assert.equal(revRes.success, false);
    assert.equal(revRes.failure?.code, "PREFIX_CALL_REVERTED");
    revertPrefixMode = false;

    // 3. BotVM v3 Static Lowering + Lowering Rescue: 255k gas -> 135k gas saves 120k gas while preserving victimA prefixCalls!
    const unlowered = await sim.simulate(flowPlan, {
      source,
      header,
      captureAmountEvidence: false,
      prefixCalls: victimA,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
    });
    assert.equal(unlowered.success, true);
    assert.equal(unlowered.gasUsed, 255_000n);
    assert.equal(unlowered.preProfitTokenBalance, 2_000_000_000_000_000_000n);

    const lowered = await sim.tryLowerProfitablePlan(flowPlan, unlowered, {
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
    });
    assert.notEqual(lowered, unlowered, "must lower runtime-amount-flow into direct BotVM v3 script");
    assert.equal(lowered.gasUsed, 135_000n);
    assert.equal(lowered.preProfitTokenBalance, 2_000_000_000_000_000_000n);
    // Unlowered net after 270k * 1 gwei = 0.00006 ETH (< 0.0001 ETH floor); lowered net after 150k * 1 gwei = 0.00018 ETH (>= 0.0001 ETH floor)!
    assert.ok(unlowered.grossProfit - (unlowered.gasUsed + 15_000n) * SAMPLE_HEAD.baseFeePerGas < 100_000_000_000_000n);
    assert.ok(lowered.grossProfit - (lowered.gasUsed + 15_000n) * SAMPLE_HEAD.baseFeePerGas > 100_000_000_000_000n);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("v3.1 Gate 2-4: Small wallet (0.001572 ETH) signs non-WETH wave safely via computeSubmissionFees and fails closed on reserve breach", async () => {
  const sent: Array<{ txs: readonly string[]; blockNumber: number }> = [];
  const transport: MevBlockerBundleTransport = {
    endpointUrl: "wss://searchers.mevblocker.io",
    async sendBundleOverWs(p) {
      sent.push(p);
      return "0x" + "ab".repeat(32);
    },
    async cancelBundleOverWs() {
      return true;
    },
  };
  const wallet = ethers.Wallet.createRandom();
  let currentWalletBalance = 1_572_000_000_000_000n; // Exact production small wallet: 0.001572 ETH!

  const exec = new MevBlockerExecutor({
    transport,
    dryRun: false,
    allowLiveSubmission: true,
    signerPrivateKey: wallet.privateKey,
    executorAddress: EXECUTOR,
    minNetProfitWei: 100_000_000_000_000n,
    getOwnerNonce: async () => 7,
    getOwnerBalanceWei: async () => currentWalletBalance,
  });

  const grossWeth = 20_000_000_000_000_000n; // 0.02 ETH equivalent in USDC
  const gasUsed = 160_000n;
  const baseFee = 1_000_000_000n; // 1 gwei
  const baseCost = gasUsed * baseFee; // 0.00016 ETH
  const desiredBid = 18_000_000_000_000_000n; // 0.018 ETH desired bid -> wallet cap will clamp safely to <= 0.001072 ETH!

  const res = await exec.submitEvaluatedWave({
    wave: 1,
    victimTxHash: "0x" + "91".repeat(32),
    targetBlock: 26_592_000,
    replacementUuid: "small-wallet-uuid-1",
    edgeIds: ["stableA:usdc->usdt", "stableB:usdt->usdc"],
    amountInWeth: 10n ** 18n,
    profitToken: USDC,
    expectedGrossProfitRaw: 60_000_000n,
    bribeMode: "gas-priority-fee",
    executeCalldataHex: buildExecuteCalldata(new Uint8Array([0x01, 0x00])),
    sweepCalldataHex: buildExecuteCalldata(new Uint8Array([0x01, 0x00])),
    expectedGrossProfitWeth: grossWeth,
    expectedBaseGasCostWei: baseCost,
    coinbaseBidWei: desiredBid,
    expectedNetProfitWei: grossWeth - baseCost - desiredBid,
    gasUsed,
    nextBaseFeePerGas: baseFee,
    evalMs: 42,
  });

  assert.equal(res.accepted, true, `must succeed without insufficient-funds mismatch: ${res.rejectedReason}`);
  assert.equal(sent.length, 1);
  const parsedTx = ethers.Transaction.from(sent[0]!.txs[1]!);
  const worstCost = parsedTx.gasLimit * (parsedTx.maxFeePerGas ?? 0n);
  // 0.001572 ETH - 0.0005 ETH reserve = 0.001072 ETH max worst-case gas spend!
  assert.ok(worstCost <= currentWalletBalance - 500_000_000_000_000n, `worstCost ${worstCost} must respect 0.0005 ETH reserve`);

  // Now simulate baseFee spike to 10 gwei where gasLimit * baseFee + 0.0005 ETH > 0.001572 ETH -> clean fail-closed!
  const spikeBaseFee = 10_000_000_000n;
  const spikeBaseCost = gasUsed * spikeBaseFee;
  const spikeRes = await exec.submitEvaluatedWave({
    wave: 1,
    victimTxHash: "0x" + "92".repeat(32),
    targetBlock: 26_592_001,
    replacementUuid: "small-wallet-uuid-2",
    edgeIds: ["stableA:usdc->usdt", "stableB:usdt->usdc"],
    amountInWeth: 10n ** 18n,
    profitToken: USDC,
    expectedGrossProfitRaw: 60_000_000n,
    bribeMode: "gas-priority-fee",
    executeCalldataHex: buildExecuteCalldata(new Uint8Array([0x01, 0x00])),
    sweepCalldataHex: buildExecuteCalldata(new Uint8Array([0x01, 0x00])),
    expectedGrossProfitWeth: grossWeth,
    expectedBaseGasCostWei: spikeBaseCost,
    coinbaseBidWei: 10_000_000_000_000_000n,
    expectedNetProfitWei: grossWeth - spikeBaseCost - 10_000_000_000_000_000n,
    gasUsed,
    nextBaseFeePerGas: spikeBaseFee,
    evalMs: 42,
  });
  assert.equal(spikeRes.accepted, false);
  assert.equal(spikeRes.rejectedReason, "wallet_gas_reserve_insufficient");
});

test("v3.1 Gate 2-5, 2-6 & 2-7: Reorg orphan-union recovery, oracle extra-touch trigger, and --replay-tx CLI mode", async () => {
  const POOL_ORPHAN = "0x7111111111111111111111111111111111111111";
  const POOL_NEW_BRANCH = "0x7222222222222222222222222222222222222222";
  const ORACLE_FEED = "0x7333333333333333333333333333333333333333";
  const POOL_VAULT = "0x7444444444444444444444444444444444444444";

  const hash100 = "0x" + "a0".repeat(32);
  const hash101Orphan = "0x" + "a1".repeat(32);
  const hash101Canon = "0x" + "b1".repeat(32);

  const items: ShadowGraphInitEdge[] = [
    {
      edge: makeEdge({ edgeId: "orphan:weth->usdc", poolAddress: POOL_ORPHAN, tokenIn: WETH, tokenOut: USDC }),
      quote: { amountIn: 10n ** 18n, amountOut: 3_000_000_000n },
    },
    {
      edge: makeEdge({ edgeId: "newbranch:weth->usdc", poolAddress: POOL_NEW_BRANCH, tokenIn: WETH, tokenOut: USDC }),
      quote: { amountIn: 10n ** 18n, amountOut: 3_000_000_000n },
    },
    {
      edge: makeEdge({ edgeId: "vault:weth->usdc", poolAddress: POOL_VAULT, tokenIn: WETH, tokenOut: USDC, selector: "0x2d59d767" }),
      quote: { amountIn: 10n ** 18n, amountOut: 3_000_000_000n },
    },
  ];
  const graph = new ShadowPriceGraph({ items, sourceBlock: 100, sourceBlockHash: hash100 });

  // Gate 2-6: Register verified oracle touch binding and confirm both victim-sim and block-advance trigger vault edge!
  const addedTouches = graph.registerExtraPoolTouches(
    new Map([["vault:weth->usdc", [{ poolAddress: ORACLE_FEED, poolId: null }]]]),
  );
  assert.equal(addedTouches, 1);
  const oracleImpactVictim = graph.classifyTouchedEdgesFromLogs([{ address: ORACLE_FEED, topics: [], data: "0x" }], "victim-sim");
  const oracleImpactBlock = graph.classifyTouchedEdgesFromLogs([{ address: ORACLE_FEED, topics: [], data: "0x" }], "block-advance");
  assert.deepEqual(oracleImpactVictim.oracleTriggeredEdgeIds, ["vault:weth->usdc"]);
  assert.deepEqual(oracleImpactBlock.triggeredEdgeIds, ["vault:weth->usdc"]);

  // Apply orphan block 101A that modified `orphan:weth->usdc` to an outlier price 9999 USDC
  graph.applyBlockPriceDelta(
    {
      kind: "price_delta",
      sourceBlock: 101,
      sourceBlockHash: hash101Orphan,
      generation: 101,
      timestampMs: Date.now(),
      entries: [{ edgeId: "orphan:weth->usdc", amountIn: (10n ** 18n).toString(), amountOut: "9999000000", status: "quoted" }],
    },
    { parentHash: hash100, dirtyEdgeIds: ["orphan:weth->usdc"] },
  );
  assert.equal(graph.getQuote("orphan:weth->usdc")?.amountOut, 9_999_000_000n);

  // Now canonical chain reorgs 101A -> 101B where ONLY `POOL_NEW_BRANCH` has logs (NO logs for POOL_ORPHAN!).
  const probedEdgeIds: string[] = [];
  const makeProbeFor = (tag: number) => {
    const comp = compileStartupPrefix(
      { amount: BigInt(tag) + 10n ** 18n, legs: [{ tokenIn: WETH, tokenOut: USDC, program: "0x0100" }] },
      EXECUTOR,
    );
    return buildStartupBatchItem(comp, false)!;
  };
  const probeOrphan = makeProbeFor(1);
  const probeNew = makeProbeFor(2);
  const compiler: OfaRouteCompiler = {
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    compileQuoteProbeItem(eid) {
      probedEdgeIds.push(eid);
      return eid === "orphan:weth->usdc" ? probeOrphan : eid === "newbranch:weth->usdc" ? probeNew : null;
    },
    compileCycleExecution: () => null,
  };

  const reorgRpc: OfaRpcTransport = {
    async postBatch() {
      return [];
    },
    async postSingle(req) {
      if (req.method === "eth_getBlockByNumber") {
        const blkHex = String(req.params[0]);
        if (blkHex === "0x64") return { id: req.id, result: { hash: hash100, parentHash: "0x" + "99".repeat(32) } };
        if (blkHex === "0x65") return { id: req.id, result: { hash: hash101Canon, parentHash: hash100 } };
      }
      if (req.method === "eth_getLogs") {
        // Canonical block 101B ONLY touched POOL_NEW_BRANCH!
        return { id: req.id, result: [{ address: POOL_NEW_BRANCH, topics: [], data: "0x" }] };
      }
      // StartupPrefixBatchProbe returns clean canonical quote 3010 USDC for BOTH re-probed edges (ordered matching probedEdgeIds)!
      const magic = 0xba7c0001n;
      const buildItem = (seedAmt: bigint) => {
        const r0 = packU256(1n) + packU256(seedAmt) + packU256(seedAmt) + packU256(seedAmt);
        const r1 = packU256(0n) + packU256(seedAmt) + packU256(3_010_000_000n) + packU256(seedAmt);
        const body = packU256(magic) + packU256(1n) + packU256(150_000n) + packU256(2n) + r0 + r1;
        return packU256(BigInt(body.length / 2)) + body;
      };
      const itemsHex = probedEdgeIds
        .slice(-2)
        .map((eid) => buildItem(eid === "orphan:weth->usdc" ? 1n + 10n ** 18n : 2n + 10n ** 18n))
        .join("");
      return {
        id: req.id,
        result: [{ calls: [{ status: "0x1", returnData: "0x" + packU256(2n) + itemsHex }] }],
      };
    },
  };

  const catchupRes = await catchUpShadowGraphByLogs({
    rpc: reorgRpc,
    graph,
    compiler,
    fromBlock: 101,
    fromBlockHash: hash101Orphan,
    toBlock: 101,
    toBlockHash: hash101Canon,
    toParentHash: hash100,
  });

  assert.equal(catchupRes.reorgDetected, true, "must detect same-height 101A -> 101B reorg");
  assert.equal(catchupRes.orphanedEdgesRecovered, 1, "must recover orphaned pool dirty edge");
  assert.ok(probedEdgeIds.includes("orphan:weth->usdc"), "orphan pool MUST be re-probed via union recovery");
  assert.ok(probedEdgeIds.includes("newbranch:weth->usdc"), "new-branch pool MUST be probed");
  assert.equal(graph.getQuote("orphan:weth->usdc")?.amountOut, 3_010_000_000n, "orphan dirty price 9999 must be healed to canonical 3010");
  assert.equal(graph.currentSourceBlockHash, hash101Canon);

  // Gate 2-7: --replay-tx CLI arg parsing requires NO MEV_BLOCKER_KEY and forces dryRun=true / allowLiveSubmission=false
  const replayCfg = parseOfaCliArgs(
    ["--rpc-url", "http://127.0.0.1:8545", "--replay-tx", "0x" + "cc".repeat(32), "--live"],
    { OFA_ALLOW_LIVE_SUBMISSION: "1", SEARCHER_DRY_RUN: "0" },
  );
  assert.equal(replayCfg.replayTxHash, "0x" + "cc".repeat(32));
  assert.equal(replayCfg.dryRun, true, "--replay-tx must always force dryRun=true");
  assert.equal(replayCfg.allowLiveSubmission, false, "--replay-tx must never allow live broadcast");
  assert.equal(replayCfg.ipcSocketPath, undefined, "standalone CLI must leave ipcSocketPath disabled by default");
  assert.equal(replayCfg.maxCatchupBlocks, 15_600, "default maxCatchupBlocks must align with 15,600 launch window");
  assert.equal(replayCfg.targetBlockSpan, 2, "default targetBlockSpan must cover targetBlock and targetBlock + 1");
});

test("shared runFinalSimWithLowering: single-lowered vs async Wave 1 + zero-guesswork real-gas rescue", async () => {
  const dummyPlan = {} as Parameters<typeof runFinalSimWithLowering>[0]["plan"];
  const unloweredBase = {
    success: true,
    grossProfit: 500_000_000_000_000n, // 0.0005 ETH
    netProfit: 500_000_000_000_000n,
    gasUsed: 950_000n, // unlowered 4-hop = 0.00095 ETH gas @ 1 gwei -> deeply negative before lowering!
    calldata: "0x1234",
    reverted: false,
  } as Parameters<typeof runFinalSimWithLowering>[0]["unloweredSim"];

  const loweredSim = {
    ...unloweredBase,
    gasUsed: 350_000n, // real measured lowered gas = 0.00035 ETH @ 1 gwei -> +0.00015 ETH profit!
    calldata: "0x5678",
  };

  // 1. BlockScan `single-lowered` mode: unconditionally lowers positive-gross sim
  let singleLowerCalls = 0;
  const singleRes = await runFinalSimWithLowering({
    mode: "single-lowered",
    plan: dummyPlan,
    unloweredSim: unloweredBase,
    lowerProfitableSimulation: async () => {
      singleLowerCalls++;
      return loweredSim;
    },
    signal: new AbortController().signal,
    loweringDeadlineAtMs: Date.now() + 1000,
  });
  assert.equal(singleLowerCalls, 1);
  assert.equal(singleRes.lowered, true);
  assert.equal(singleRes.finalSim.gasUsed, 350_000n);

  // 2. OFA `early-wave1-plus-lowered`: Wave 1 NOT yet +EV (unlowered deficit 450k gas >> old 85k slack),
  //    yet lowering STILL runs with ZERO rescueSlack guesswork and rescues via actual 350k gas!
  let rescueLowerCalls = 0;
  const rescueRes = await runFinalSimWithLowering<{ wave: 1 }>({
    mode: "early-wave1-plus-lowered",
    plan: dummyPlan,
    unloweredSim: unloweredBase,
    grossProfitWeth: 500_000_000_000_000n,
    nextBaseFee: 1_000_000_000n,
    lowerProfitableSimulation: async () => {
      rescueLowerCalls++;
      return loweredSim;
    },
    signal: new AbortController().signal,
    loweringDeadlineAtMs: Date.now() + 1000,
    buildEarlyWave: () => null, // unlowered fails EV
  });
  assert.equal(rescueLowerCalls, 1, "must unconditionally measure real lowered gas without rescueSlack guesswork");
  assert.equal(rescueRes.lowered, true);
  assert.equal(rescueRes.earlyWave, undefined);
  assert.equal(rescueRes.finalSim.gasUsed, 350_000n);

  // 3. OFA `early-wave1-plus-lowered`: Wave 1 IS +EV and slow WS ACK takes 220 ms ->
  //    lowering MUST start immediately in parallel (< 30 ms), NOT blocked by Wave 1 ACK!
  const tStart = performance.now();
  let loweringStartedAtMs = -1;
  let wave1FinishedAtMs = -1;
  const asyncRes = await runFinalSimWithLowering<{ wave: 1; bid: bigint }>({
    mode: "early-wave1-plus-lowered",
    plan: dummyPlan,
    unloweredSim: { ...unloweredBase, grossProfit: 2_000_000_000_000_000n, netProfit: 2_000_000_000_000_000n },
    grossProfitWeth: 2_000_000_000_000_000n,
    nextBaseFee: 1_000_000_000n,
    lowerProfitableSimulation: async () => {
      loweringStartedAtMs = performance.now() - tStart;
      await new Promise((r) => setTimeout(r, 15));
      return loweredSim;
    },
    signal: new AbortController().signal,
    loweringDeadlineAtMs: Date.now() + 1000,
    buildEarlyWave: () => ({ wave: 1, bid: 900_000_000_000_000n }),
    dispatchEarlyWaveAsync: async () => {
      await new Promise((r) => setTimeout(r, 220));
      wave1FinishedAtMs = performance.now() - tStart;
    },
  });
  const loweringDoneAtMs = performance.now() - tStart;
  assert.ok(asyncRes.earlyWave, "Wave 1 must be built");
  assert.equal(asyncRes.lowered, true);
  assert.ok(
    loweringStartedAtMs >= 0 && loweringStartedAtMs < 60,
    `lowering must start immediately without awaiting Wave 1 WS ACK (startedAt=${loweringStartedAtMs.toFixed(1)}ms)`,
  );
  assert.ok(
    loweringDoneAtMs < 150,
    `lowering must finish before 220ms Wave 1 ACK completes (doneAt=${loweringDoneAtMs.toFixed(1)}ms)`,
  );
  await asyncRes.earlyWaveDispatchPromise;
  assert.ok(wave1FinishedAtMs >= 180, "Wave 1 async dispatch completes cleanly in background");

  // 4. Physical 60k-gas floor dust skip: sub-intrinsic gross profit skips RPC lowering
  let dustLowerCalls = 0;
  const dustRes = await runFinalSimWithLowering({
    mode: "early-wave1-plus-lowered",
    plan: dummyPlan,
    unloweredSim: {
      ...unloweredBase,
      grossProfit: (MIN_PHYSICAL_ARB_GAS_FLOOR - 1n) * 1_000_000_000n,
      netProfit: (MIN_PHYSICAL_ARB_GAS_FLOOR - 1n) * 1_000_000_000n,
    },
    grossProfitWeth: (MIN_PHYSICAL_ARB_GAS_FLOOR - 1n) * 1_000_000_000n,
    nextBaseFee: 1_000_000_000n,
    lowerProfitableSimulation: async () => {
      dustLowerCalls++;
      return loweredSim;
    },
    signal: new AbortController().signal,
    loweringDeadlineAtMs: Date.now() + 1000,
    buildEarlyWave: () => null,
  });
  assert.equal(dustLowerCalls, 0, "sub-60k-gas physical dust must skip lowering RPC");
  assert.equal(dustRes.lowered, false);
});

test("MevBlockerExecutor targetBlockSpan=2 submits targetBlock & targetBlock+1 in parallel with same nonce and +12.5% baseFee headroom", async () => {
  const wallet = new ethers.Wallet("0x" + "77".repeat(32));
  const sent: Array<{ txs: readonly string[]; blockNumber: number; replacementUuid?: string }> = [];
  const transport: MevBlockerBundleTransport = {
    endpointUrl: "wss://searchers.mevblocker.io",
    async sendBundleOverWs(params) {
      sent.push({ txs: params.txs, blockNumber: params.blockNumber, replacementUuid: params.replacementUuid });
      return `0x${params.blockNumber.toString(16).padStart(64, "0")}`;
    },
    async cancelBundleOverWs() {
      return true;
    },
  };

  let nonceReads = 0;
  const exec = new MevBlockerExecutor({
    transport,
    dryRun: false,
    allowLiveSubmission: true,
    targetBlockSpan: 2,
    signerPrivateKey: wallet.privateKey,
    executorAddress: EXECUTOR,
    minNetProfitWei: 1_000_000_000_000n,
    getOwnerNonce: async () => {
      nonceReads++;
      return 218;
    },
    getOwnerBalanceWei: async () => 50_000_000_000_000_000n, // 0.05 ETH
  });

  const baseFee0 = 1_000_000_000n; // 1 gwei -> +12.5% ceil = 1.125 gwei
  const gasUsed = 300_000n;
  const baseCost0 = gasUsed * baseFee0; // 0.0003 ETH
  const gross = 1_000_000_000_000_000n; // 0.001 ETH
  const bid0 = ((gross - baseCost0) * 9500n) / 10_000n;
  const net0 = gross - baseCost0 - bid0;
  const victimHash = "0x" + "ab".repeat(32);

  const res = await exec.submitEvaluatedWave({
    wave: 1,
    victimTxHash: victimHash,
    targetBlock: 26_597_000,
    replacementUuid: `${victimHash}:26597000`,
    edgeIds: ["e1", "e2"],
    amountInWeth: 10n ** 18n,
    profitToken: WETH,
    expectedGrossProfitRaw: gross,
    bribeMode: "coinbase-transfer",
    maxPriorityFeePerGas: 0n,
    fastV3SweepSupported: true,
    preWethBalance: 1n,
    executeCalldataHex: buildExecuteCalldata(new Uint8Array([0x00])),
    sweepCalldataHex: buildExecuteCalldata(new Uint8Array([0x00])),
    expectedGrossProfitWeth: gross,
    expectedBaseGasCostWei: baseCost0,
    coinbaseBidWei: bid0,
    expectedNetProfitWei: net0,
    gasUsed,
    nextBaseFeePerGas: baseFee0,
    evalMs: 40,
  });

  assert.equal(res.accepted, true);
  assert.equal(nonceReads, 1, "both blocks must share a single nonce read");
  assert.equal(sent.length, 2, "must submit for both targetBlock and targetBlock + 1");
  const blocks = sent.map((s) => s.blockNumber).sort((a, b) => a - b);
  assert.deepEqual(blocks, [26_597_000, 26_597_001]);

  const tx0 = ethers.Transaction.from(sent.find((s) => s.blockNumber === 26_597_000)!.txs[1]!);
  const tx1 = ethers.Transaction.from(sent.find((s) => s.blockNumber === 26_597_001)!.txs[1]!);
  assert.equal(tx0.nonce, 218);
  assert.equal(tx1.nonce, 218, "targetBlock and targetBlock+1 MUST share identical nonce to prevent double execution");
  assert.equal(tx0.maxFeePerGas, 1_000_000_000n);
  assert.equal(tx1.maxFeePerGas, 1_125_000_000n, "targetBlock+1 must price in worst-case EIP-1559 +12.5% baseFee");
});

test("catchUpShadowGraphByLogs: perBlockRefreshEdgeIds forced refresh, drained quote eviction, and atomic price checkpoint round-trip", async () => {
  const POOL_TIMED = "0x3333333333333333333333333333333333333331";
  const POOL_DRAINED = "0x3333333333333333333333333333333333333332";
  const hash200 = "0x" + "20".repeat(32);
  const hash201 = "0x" + "21".repeat(32);

  const items: ShadowGraphInitEdge[] = [
    {
      edge: makeEdge({ edgeId: "timed:weth->usdc", poolAddress: POOL_TIMED, tokenIn: WETH, tokenOut: USDC }),
      quote: { amountIn: 10n ** 18n, amountOut: 3_000_000_000n },
    },
    {
      edge: makeEdge({ edgeId: "drained:weth->usdc", poolAddress: POOL_DRAINED, tokenIn: WETH, tokenOut: USDC }),
      quote: { amountIn: 10n ** 18n, amountOut: 3_000_000_000n },
    },
  ];
  const graph = new ShadowPriceGraph({
    items,
    perBlockRefreshEdgeIds: ["timed:weth->usdc"],
    sourceBlock: 200,
    sourceBlockHash: hash200,
  });

  const makeProbe = (tag: number) =>
    buildStartupBatchItem(
      compileStartupPrefix(
        { amount: BigInt(tag) + 10n ** 18n, legs: [{ tokenIn: WETH, tokenOut: USDC, program: "0x0100" }] },
        EXECUTOR,
      ),
      false,
    )!;
  const pTimed = makeProbe(1);
  const pDrained = makeProbe(2);
  const probed: string[] = [];
  const compiler: OfaRouteCompiler = {
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    compileQuoteProbeItem(eid) {
      probed.push(eid);
      return eid === "timed:weth->usdc" ? pTimed : eid === "drained:weth->usdc" ? pDrained : null;
    },
    compileCycleExecution: () => null,
  };

  const rpc: OfaRpcTransport = {
    async postBatch() {
      return [];
    },
    async postSingle(req) {
      if (req.method === "eth_getLogs") {
        // Note: NO logs emitted for POOL_TIMED! Only POOL_DRAINED emitted a log!
        return { id: req.id, result: [{ address: POOL_DRAINED, topics: [], data: "0x" }] };
      }
      const magic = 0xba7c0001n;
      const itemsHex = probed
        .map((eid) => {
          if (eid === "timed:weth->usdc") {
            const seed = 1n + 10n ** 18n;
            const r0 = packU256(1n) + packU256(seed) + packU256(seed) + packU256(seed);
            const r1 = packU256(0n) + packU256(seed) + packU256(3_050_000_000n) + packU256(seed);
            const body = packU256(magic) + packU256(1n) + packU256(120_000n) + packU256(2n) + r0 + r1;
            return packU256(BigInt(body.length / 2)) + body;
          }
          // POOL_DRAINED reverts (`ok = 0`)!
          const body = packU256(magic) + packU256(0n) + packU256(80_000n) + packU256(0n);
          return packU256(BigInt(body.length / 2)) + body;
        })
        .join("");
      return {
        id: req.id,
        result: [{ calls: [{ status: "0x1", returnData: "0x" + packU256(BigInt(probed.length)) + itemsHex }] }],
      };
    },
  };

  const res = await catchUpShadowGraphByLogs({
    rpc,
    graph,
    compiler,
    fromBlock: 200,
    fromBlockHash: hash200,
    toBlock: 201,
    toBlockHash: hash201,
    toParentHash: hash200,
  });

  assert.equal(res.perBlockRefreshed, 1, "perBlockRefreshEdgeIds must be merged even with 0 logs for that pool");
  assert.equal(res.appliedQuotes, 1);
  assert.equal(res.removedQuotes, 1, "reverted/drained pool must explicitly evict its stale quote");
  assert.equal(graph.getQuote("timed:weth->usdc")?.amountOut, 3_050_000_000n);
  assert.equal(graph.getQuote("drained:weth->usdc"), undefined, "stale quote of drained pool must be removed");

  // Atomic gzipped cross-live checkpoint round-trip
  const dir = mkdtempSync(join(tmpdir(), "ofa-ckpt-"));
  try {
    const ckptPath = join(dir, "ofa-price-checkpoint.json.gz");
    const saved = graph.savePriceCheckpoint({
      filePath: ckptPath,
      acceptanceAnchorBlock: 190,
      sqlInputSha256: "abc123",
    });
    assert.equal(saved.savedQuotes, 1);
    assert.equal(saved.sourceBlock, 201);
    const loaded = ShadowPriceGraph.readPriceCheckpoint(ckptPath);
    assert.ok(loaded);
    assert.equal(loaded.sourceBlock, 201);
    assert.equal(loaded.sourceBlockHash, hash201);
    assert.equal(loaded.sqlInputSha256, "abc123");
    assert.deepEqual(loaded.quotes, [["timed:weth->usdc", (1n + 10n ** 18n).toString(), "3050000000"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ShadowPriceGraph classifyTouchedEdgesFromLogs: ERC-20 Transfer endpoint parity, ERC-721 exclusion, and unquoted pool wake-up", () => {
  const POOL_DONATED = "0x4444444444444444444444444444444444444441";
  const POOL_EMPTY = "0x4444444444444444444444444444444444444442";
  const SINGLETON_V4 = "0x000000000004444c5dc75cb358380d2e3de08a90";
  const DONOR = "0x9999999999999999999999999999999999999991";
  const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const padAddr = (a: string) => `0x${"0".repeat(24)}${a.slice(2).toLowerCase()}`;

  const graph = new ShadowPriceGraph({
    items: [
      {
        edge: makeEdge({ edgeId: "donated:weth->usdc", poolAddress: POOL_DONATED, tokenIn: WETH, tokenOut: USDC }),
        quote: { amountIn: 10n ** 18n, amountOut: 3_000_000_000n },
      },
      {
        edge: makeEdge({ edgeId: "empty:weth->usdc", poolAddress: POOL_EMPTY, tokenIn: WETH, tokenOut: USDC }),
        // Unquoted at anchor!
      },
      {
        edge: makeEdge({
          edgeId: "v4:weth->usdc",
          poolAddress: SINGLETON_V4,
          poolId: "0x" + "11".repeat(32),
          tokenIn: WETH,
          tokenOut: USDC,
        }),
        quote: { amountIn: 10n ** 18n, amountOut: 3_000_000_000n },
      },
    ],
  });

  // 1. Direct ERC-20 Transfer into POOL_DONATED (0 logs from pool itself) triggers via shared observePoolLegRefresh
  const dataU256 = "0x" + "0".repeat(63) + "1";
  const erc20Log = { address: USDC, topics: [TRANSFER_TOPIC, padAddr(DONOR), padAddr(POOL_DONATED)], data: dataU256 };
  assert.deepEqual(graph.classifyTouchedEdgesFromLogs([erc20Log], "block-advance").directPhysicalEdgeIds, [
    "donated:weth->usdc",
  ]);
  assert.deepEqual(graph.classifyTouchedEdgesFromLogs([erc20Log], "victim-sim").directPhysicalEdgeIds, [
    "donated:weth->usdc",
  ]);

  // 2. ERC-721 4-topic Transfer must NOT trigger
  const erc721Log = {
    address: USDC,
    topics: [TRANSFER_TOPIC, padAddr(DONOR), padAddr(POOL_DONATED), "0x" + "01".repeat(32)],
    data: "0x",
  };
  assert.deepEqual(graph.classifyTouchedEdgesFromLogs([erc721Log], "block-advance").triggeredEdgeIds, []);

  // 3. ERC-20 Transfer into UniV4 singleton must NOT fan out across all V4 pools
  const v4TransferLog = { address: USDC, topics: [TRANSFER_TOPIC, padAddr(DONOR), padAddr(SINGLETON_V4)], data: dataU256 };
  assert.deepEqual(graph.classifyTouchedEdgesFromLogs([v4TransferLog], "block-advance").triggeredEdgeIds, []);

  // 4. Unquoted POOL_EMPTY receiving Transfer wakes up in `block-advance`, but stays skipped in `victim-sim`
  const emptyLog = { address: USDC, topics: [TRANSFER_TOPIC, padAddr(DONOR), padAddr(POOL_EMPTY)], data: dataU256 };
  assert.deepEqual(graph.classifyTouchedEdgesFromLogs([emptyLog], "block-advance").directPhysicalEdgeIds, [
    "empty:weth->usdc",
  ]);
  assert.deepEqual(graph.classifyTouchedEdgesFromLogs([emptyLog], "victim-sim").triggeredEdgeIds, []);
});
