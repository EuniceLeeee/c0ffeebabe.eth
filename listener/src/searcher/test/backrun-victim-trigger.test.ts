import "../../shared/adapters/index.js";
import "../../adapters/index.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { ethers, FunctionFragment, Interface } from "ethers";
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
  loadBotVmV3RuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import {
  MIN_PHYSICAL_ARB_GAS_FLOOR,
  runFinalSimWithLowering,
} from "../simulator/final-sim-lowering.js";
import {
  assertMevBlockerEndpointAllowed,
  MevBlockerWsCollector,
} from "../orderflow/mev-blocker-source.js";
import {
  buildPublicMempoolTouchAddressSet,
  IndirectCallerTracker,
  isAlchemyWsEndpoint,
  normalizePublicPendingTx,
  PublicMempoolAdmissionFilter,
  PublicMempoolWsCollector,
  serializeBackrunTxToRawHex,
} from "../orderflow/public-mempool-source.js";
import {
  MevBlockerExecutor,
  type MevBlockerBundleTransport,
} from "../execution/mev-blocker-channel.js";
import {
  assertBuilderBundleRevertSafe,
  BuilderBundleExecutor,
  buildSafeBuilderBundlePayload,
  encodeBuilderWireReplacementUuid,
  resolveConfiguredBuilderEndpoints,
} from "../execution/builder-bundle-channel.js";
import {
  parseBackrunTriggerConfig,
  parsePublicMempoolTriggerEnv,
  routeBackrunWaveBySource,
} from "../runtime/public-mempool-backrun-trigger.js";
import { createExecutionCore } from "../execution/execution-core.js";
import { createPinnedOwnerStateReader } from "../runtime/backrun-victim-runtime.js";
import { parseShadowSubmissionGroups } from "../competitor-triage.js";
import { buildSqlPoolLegResolver } from "../sql-pool-leg-resolver.js";
import { ClaimRegistry } from "../claim/claim-registry.js";
import { claimInstanceKey } from "../sql-claim-tables.js";
import { PRODUCTION_STRICT_FAMILY_DECLARATIONS } from "../strict-production-family-declarations.js";
import { BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import {
  scrubBackrunSecrets,
  toHexQuantity,
  type BackrunBlockHeader,
  type BackrunPendingTxEvent,
} from "../backrun/types.js";
import {
  buildVictimSimCall,
  BACKRUN_COINBASE_SENTINEL,
  VictimOverlayEvaluator,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type BackrunRouteCompiler,
  type BackrunRpcTransport,
  type VictimOverlayEvaluatorOptions,
} from "../backrun/victim-evaluator.js";
import { classifyVictimLogs, type ObservedLogLike, type VictimLogImpact } from "../backrun/victim-touch.js";
import {
  bindVerifiedSqlNativePoolRestore,
  buildEffectiveMids,
  countEffectiveUsableQuotes,
  effectiveSearchPriceIds,
  effectiveSearchPriceMembershipChanges,
  effectiveEnumerationMids,
  exportEffectiveMidReplayState,
  restoreEffectiveMidReplayState,
  type EffectiveMidRow,
} from "../blockscan-effective-mid.js";
import {
  createBlockScanHistoricalScreen,
  searchPriceChangesSince,
  detectProductionBlockScanOpportunities,
} from "../detector/blockscan-scanner-production.js";
import type { AdapterRuntimeSnapshot } from "../adapter-runtime-coordinator.js";
import { createVerifiedGraphView, exactSetHash } from "../venues/blockscan-state-capability.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import {
  createBlockScanStartupExecutionPreflight,
  type StartupQuoteLegSession,
} from "../blockscan-startup-execution-preflight.js";
import {
  brandCompiledExecutionLeg,
  brandExecutionLegSession,
} from "../execution/execution-leg-policy.js";
import type { StartupNodeInvocation, StartupNodeSimulation } from "../blockscan-startup-node-simulation.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import {
  observedBlockTxTargets,
  parseBlockScanObservedHeader,
} from "../blockscan-observed-header.js";
import {
  readBlockTouchedStateKeys,
  type BlockTouchedProvider,
  type BlockTouchedStateKeyResolver,
} from "../blockscan-touched-state.js";
import { writeTouchBindingsTableAtomic } from "../parquet-edge-touch-bindings.js";
import type { PoolLogScopes } from "../pool-leg-refresh.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { importReadyPackageToIsolatedDir } from "../runtime/sql-ready-builder.js";
import { buildStartupBatchItem, type CompiledStartupBatchItem } from "../simulator/startup-prefix-batch-probe.js";
import { compileStartupPrefix } from "../simulator/startup-prefix-program.js";
import { sqlSelectorModules } from "../sql-edge-live-producer.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import { isEnabledSqlExecutionLeg } from "../sql-execution-selectors.js";
import { sealSqlLiveInput } from "../sql-live-input-cli.js";
import { resolveVerifiedTouchBindingsFromEnvOrReceipt } from "../sql-live-intake.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";
import { createBackrunVictimRuntime, loadHistoricalVictim } from "../runtime/backrun-victim-runtime.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import { selectorAssetOfferKey } from "../venues/selector-execution-keys.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import { selectorFundingInstanceKey } from "../venues/selector-native-funding-definition.js";
import { BackrunRouteCompilerImpl } from "../backrun/backrun-route-compiler.js";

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

const SAMPLE_HEAD: BackrunBlockHeader = {
  number: 26_591_000,
  hash: "0x" + "ab".repeat(32),
  parentHash: "0x" + "aa".repeat(32),
  timestamp: 1_765_000_000,
  baseFeePerGas: 100_000_000n, // 0.1 Gwei
  gasLimit: 30_000_000n,
  gasUsed: 15_000_000n,
};

interface GraphItem {
  readonly edge: {
    readonly edgeId: string;
    readonly selector?: string;
    readonly poolAddress: string;
    readonly poolId?: string | null;
    readonly poolNamespace?: string | null;
    readonly instanceKey: string;
    readonly tokenIn: string;
    readonly tokenOut: string;
    readonly leavesStandingPosition: boolean;
    readonly slotKind?: "swap" | "lend" | "protocol";
    readonly protocolAction?: "redeem" | "convert" | "withdraw";
    readonly stateResourceKey?: string;
    readonly resources?: readonly string[];
  };
  readonly quote?: { readonly amountIn: bigint; readonly amountOut: bigint };
}
type ShadowGraphInitEdge = GraphItem;

const MISSING_CREDIT_MARKER = "/nonexistent/backrun-test/.credit-live";

function testTokenEdge(item: GraphItem): TokenEdge {
  const slotKind = item.edge.slotKind ?? "swap";
  const protocolAction = item.edge.protocolAction ?? (slotKind === "protocol" ? "redeem" : undefined);
  return {
    adapterId: `test:${item.edge.selector ?? "swap"}`,
    target: item.edge.poolAddress,
    instanceKey: item.edge.instanceKey,
    tokenIn: item.edge.tokenIn,
    tokenOut: item.edge.tokenOut,
    canonicalEdgeId: item.edge.edgeId,
    slotKind,
    ...(protocolAction ? { protocolAction } : {}),
    ...(item.edge.stateResourceKey ? { stateResourceKey: item.edge.stateResourceKey } : {}),
    ...(item.edge.resources ? { stateResourceKeys: item.edge.resources } : {}),
    ...deriveEdgeTaxonomy(slotKind, protocolAction),
  } as unknown as TokenEdge;
}

/** A complete BlockScan pricing publication over the given edges (test fixture). */
function testPublication(items: readonly GraphItem[], source?: { number?: number; hash?: string }): BlockScanStateSnapshot {
  const edges = Object.freeze(items.map(testTokenEdge));
  const src = { number: source?.number ?? SAMPLE_HEAD.number, hash: source?.hash ?? SAMPLE_HEAD.hash, generation: 1 };
  const rows = new Map<string, EffectiveMidRow>();
  items.forEach((item, i) => {
    if (!item.quote) return;
    const edge = edges[i]!;
    rows.set(item.edge.edgeId, {
      edgeId: item.edge.edgeId,
      status: "quoted",
      effectiveMid: Number(item.quote.amountOut) / Number(item.quote.amountIn),
      amountIn: item.quote.amountIn,
      amountOut: item.quote.amountOut,
      instanceKey: (edge as { instanceKey?: string }).instanceKey ?? edge.target.toLowerCase(),
      tokenIn: edge.tokenIn,
      tokenOut: edge.tokenOut,
    } as EffectiveMidRow);
  });
  return {
    graph: { edges },
    sourceBlock: src.number,
    sourceBlockHash: src.hash,
    generation: src.generation,
    effectiveMids: { source: src, reference: "default", referenceWethInput: 1n, complete: true, wallMs: 0, rows },
  } as unknown as BlockScanStateSnapshot;
}

function overlayGraph(items: readonly GraphItem[], opts: { sourceBlock?: number; sourceBlockHash?: string; hopTokensPerStep?: number } = {}): BackrunOverlayGraph {
  const graph = new BackrunOverlayGraph({ hopTokensPerStep: opts.hopTokensPerStep ?? 0 });
  graph.applyPricing(testPublication(items, { number: opts.sourceBlock, hash: opts.sourceBlockHash }));
  return graph;
}

/** Test resolver: a log touches every routable edge whose pool emitted it. */
function addressClassifier(graph: BackrunOverlayGraph): (logs: readonly ObservedLogLike[]) => VictimLogImpact {
  return (logs) => {
    const ids: string[] = [];
    for (const log of logs) {
      for (const [id, te] of graph.tokenEdgeIndex()) {
        if (te.target.toLowerCase() === log.address.toLowerCase() && graph.getQuote(id) && !ids.includes(id)) ids.push(id);
      }
    }
    return { triggeredEdgeIds: ids, directPhysicalEdgeIds: ids, dependencyEdgeIds: [] };
  };
}

function newEvaluator(
  o: Omit<VictimOverlayEvaluatorOptions, "classifyVictimLogs" | "standingMarkerPath" | "getOwnerAvailableEthWei"> &
    Partial<Pick<VictimOverlayEvaluatorOptions, "classifyVictimLogs" | "standingMarkerPath" | "getOwnerAvailableEthWei">>,
): VictimOverlayEvaluator {
  return new VictimOverlayEvaluator({
    getOwnerAvailableEthWei: () => 100n * 10n ** 18n,
    classifyVictimLogs: addressClassifier(o.graph),
    standingMarkerPath: MISSING_CREDIT_MARKER,
    ...o,
  });
}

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

test("scrubBackrunSecrets redacts API key, private key, and RPC URL in all formats", () => {
  const key = "0x15b1561ebfe073d5bb8ea5cc6c8b1b8a";
  const priv = "0x" + "de".repeat(32);
  const rpc = "https://eth-mainnet.g.alchemy.com/v2/SUPER_SECRET_TOKEN";
  const raw = `connect ${rpc} key=${key} bare=${key.slice(2).toUpperCase()} pk=${priv}`;
  const scrubbed = scrubBackrunSecrets(raw, { apiKey: key, privateKey: priv, rpcUrl: rpc });
  assert(!scrubbed.includes(key));
  assert(!scrubbed.includes(key.slice(2)));
  assert(!scrubbed.includes(key.slice(2).toUpperCase()));
  assert(!scrubbed.includes(priv));
  assert(!scrubbed.includes("SUPER_SECRET_TOKEN"));
});

test("ShadowPriceGraph lock-free Rust overlay discovers post-victim bidirectional cycles and leaves base graph 100% untouched", () => {
  const graph = overlayGraph(makeBaseGraphItems());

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

test("buildVictimSimCall preserves EIP-7702 authorizationList and accessList verbatim", () => {
  const tx: BackrunPendingTxEvent = {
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

async function runMockFullFlow(
  graph: BackrunOverlayGraph,
  collector: MevBlockerWsCollector,
  baseVictim: BackrunPendingTxEvent,
  standingMarkerPath?: string,
) {
  const submittedEdgeIds: string[][] = [];
  // Full end-to-end Round 1 -> Round 2 -> Rust Overlay -> Round 3a -> Round 3b (0x10) -> Wave 1 & Wave 2!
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

  const mockCompiler: BackrunRouteCompiler = {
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
  const fullRpc: BackrunRpcTransport = {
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
        assert.equal(blockState.blockOverrides.feeRecipient?.toLowerCase(), BACKRUN_COINBASE_SENTINEL);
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
  const evaluator = newEvaluator({
    rpc: fullRpc,
    graph,
    collector,
    ...(standingMarkerPath ? { standingMarkerPath } : {}),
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
      submittedEdgeIds.push([...w.edgeIds]);
    },
  });

  try {
    const report = await evaluator.evaluate({
      tx: { ...baseVictim, hash: "0x" + "44".repeat(32), nonce: "0xa", data: "0x3593564cabcdef" },
      head: SAMPLE_HEAD,
    });
    return { report, emittedWaves, submittedEdgeIds, shadowLogPath, executor };
  } finally {
    rmSync(shadowDir, { recursive: true, force: true });
  }
}

test("VictimOverlayEvaluator enforces nonce 3-state guard, same-block revert cache, and full Round1->Round2->Overlay->Round3a->Round3b->Wave1+Wave2 flow", async () => {
  const graph = overlayGraph(makeBaseGraphItems());
  const collector = new MevBlockerWsCollector({
    apiKey: "0x" + "99".repeat(16),
    wsUrl: "wss://searchers.mevblocker.io",
  });

  // 1. Test stale nonce (< onChainNonce) -> already_mined_or_replaced
  let rpcCalls = 0;
  const staleRpc: BackrunRpcTransport = {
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
  const evalStale = newEvaluator({ rpc: staleRpc, graph, collector });
  const baseVictim: BackrunPendingTxEvent = {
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
  const revertRpc: BackrunRpcTransport = {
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
  const evalRevert = newEvaluator({ rpc: revertRpc, graph, collector });
  const revTx1: BackrunPendingTxEvent = {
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

  const mockCompiler: BackrunRouteCompiler = {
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
  const fullRpc: BackrunRpcTransport = {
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
        assert.equal(blockState.blockOverrides.feeRecipient?.toLowerCase(), BACKRUN_COINBASE_SENTINEL);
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
  const evaluator = newEvaluator({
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
  const liveShadowDir = mkdtempSync(join(tmpdir(), "live-shadow-fields-"));
  const liveShadowPath = join(liveShadowDir, "backrun-shadow.jsonl");
  const liveExec = new MevBlockerExecutor({
    transport,
    dryRun: false,
    allowLiveSubmission: true,
    signerPrivateKey: testWallet.privateKey,
    executorAddress: EXECUTOR,
    shadowLogPath: liveShadowPath,
    minNetProfitWei: 1_000_000_000_000_000n, // 0.001 ETH
  });

  try {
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

    // Accepts Wave 1 profitable bid and writes complete shadow fields (matching dry-run)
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

    const shadowRows = readFileSync(liveShadowPath, "utf8").trim().split("\n");
    assert.equal(shadowRows.length, 1);
    const liveRow = JSON.parse(shadowRows[0]!) as Record<string, unknown>;
    assert.equal(liveRow.mode, "live");
    assert.equal(liveRow.amountInWeth, (10n ** 18n).toString());
    assert.equal(liveRow.baseGasCostWei, "100000000000000");
    assert.equal(liveRow.hops, 2);
    assert.deepEqual(liveRow.edgeIds, ["poolA:weth->usdc", "poolB:usdc->weth"]);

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
  } finally {
    rmSync(liveShadowDir, { recursive: true, force: true });
  }
});

function makeEdge(input: {
  edgeId: string;
  poolAddress: string;
  poolId?: string | null;
  tokenIn: string;
  tokenOut: string;
  selector?: string;
}): GraphItem["edge"] {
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
  const graph = overlayGraph(items);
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

  const multiAssetCompiler: BackrunRouteCompiler = {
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
  const mockRpc: BackrunRpcTransport = {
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
  const evaluator = newEvaluator({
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
  const graph = overlayGraph(items);
  const compiledProbe = compileStartupPrefix(
    { amount: 10n ** 18n, legs: [{ tokenIn: WETH, tokenOut: USDC, program: "0x0100" }] },
    EXECUTOR,
  );
  const startupItem = buildStartupBatchItem(compiledProbe, false)!;
  const shallowExec = buildExecuteCalldata(new Uint8Array([0x01, 0x11]));
  const deepExec = buildExecuteCalldata(new Uint8Array([0x01, 0x22]));
  const v3DummyCode = "0x6000" + BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX + BOTVM_V3_FAST_OPCODES_MAGIC_HEX;

  const compiledCycles = new Set<string>();
  const compiler: BackrunRouteCompiler = {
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
  const rpc: BackrunRpcTransport = {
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
      // Round 3a SolverBatchProbe (2 calls: victim + solverBatch, feeRecipient = BACKRUN_COINBASE_SENTINEL)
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
      const bidWei = ((gross - estBaseCost) * 9900n) / 10_000n;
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

  const evaluator = newEvaluator({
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
    loadBotVmV3RuntimeCode(OWNER),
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

    // The unmodified shared simulator must see the victim and its own calls
    // unchanged after the transport has verified the mined revert.
    const { startHistoricalVictimRpc } = await import("../backrun/historical-victim-rpc.js");
    const tx = { ...victimA[0]!, source: "historical-replay" as const, hash: ethers.id("mined"),
      receivedAtMs: 1, value: "0x0", gas: "0x6000", nonce: "0x1" };
    let sawFinal = false;
    const replay = await startHistoricalVictimRpc({
      async postBatch() { throw Error("unexpected batch"); },
      async postSingle(req) {
        const block = (req.params[0] as any).blockStateCalls[0];
        assert.equal(block.calls.length, 5);
        assert.equal(block.calls[0].data, "0x9876");
        assert.equal(block.calls[1].from, tx.from);
        assert.equal(block.blockOverrides.prevRandao, header.hash);
        assert.equal(block.blockOverrides.feeRecipient, POOL_A);
        sawFinal = true;
        return { jsonrpc: "2.0", id: req.id, result: [{
          ...block.blockOverrides, timestamp: block.blockOverrides.time, parentHash: source.hash,
          calls: [
            { status: "0x0", gasUsed: "0x6000", returnData: "0x" },
            { status: "0x1", gasUsed: "0x6000", returnData: "0x" },
            { status: "0x1", gasUsed: "0x7000", returnData: obsReturn(100n) },
            { status: "0x1", gasUsed: "0x20000", returnData: "0x" },
            { status: "0x1", gasUsed: "0x7000", returnData: obsReturn(100000000000000n) },
          ],
        }] };
      },
    }, {
      tx, minedBlock: source.number + 1, txIndex: 1, parentHead: SAMPLE_HEAD, prefixComplete: true,
      skippedRevertedPrefixTxs: 0, truncatedPrefixTxs: 0,
      blockPrefixTxs: [{ ...tx, nonce: "0x0", hash: ethers.id("prior"), data: "0x9876", receiptStatus: "0x0", transactionIndex: 0 }],
      targetBlockOverrides: { timestamp: header.timestamp + 12, gasLimit: header.gasLimit, prevRandao: header.hash,
        feeRecipient: POOL_A, baseFeePerGas: header.baseFeePerGas },
    }, false);
    try {
      const historical = new EthSimulateV1Simulator(replay.simulatorUrl, EXECUTOR, OWNER, runtimeImg, true);
      const verified = await historical.simulate(flowPlan, {
        source, header, prefixCalls: victimA, signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000,
      });
      assert.equal(sawFinal, true);
      assert.equal(replay.failure(), null);
      assert.equal(verified.success, true);
    } finally { replay.close(); }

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


// ---------------------------------------------------------------------------
// Unified backrun (victim trigger on the BlockScan runtime)
// ---------------------------------------------------------------------------

const TB = "0x00000000000000000000000000000000000000b1";
const TC = "0x00000000000000000000000000000000000000c1";
const TD = "0x00000000000000000000000000000000000000d1";
const E18 = 10n ** 18n;
const bpsRate = (bps: number) => (E18 * BigInt(10_000 + bps)) / 10_000n;
function caseItem(edgeId: string, pool: string, tokenIn: string, tokenOut: string, bps: number,
  extra: Partial<GraphItem["edge"]> = {}): GraphItem {
  return {
    edge: { edgeId, poolAddress: pool, instanceKey: pool, tokenIn, tokenOut, leavesStandingPosition: false, ...extra },
    quote: { amountIn: E18, amountOut: bpsRate(bps) },
  };
}
const PV = "0x1000000000000000000000000000000000000001";
const P1 = "0x1000000000000000000000000000000000000002";
const P2 = "0x1000000000000000000000000000000000000003";
const P3 = "0x1000000000000000000000000000000000000004";
const PR = "0x1000000000000000000000000000000000000005";
/** 4-hop W->B->C->D->W at -15 bps; the existing spread sits on C->D (+40 bps), away from the victim pool. */
function caseCItems(refWethToC = -60): GraphItem[] {
  return [
    caseItem("V:W>B", PV, WETH, TB, -45),
    caseItem("V:B>W", PV, TB, WETH, -60),
    caseItem("P1:B>C", P1, TB, TC, -5),
    caseItem("P1:C>B", P1, TC, TB, -35),
    caseItem("P2:C>D", P2, TC, TD, 40),
    caseItem("P2:D>C", P2, TD, TC, -80),
    caseItem("P3:D>W", P3, TD, WETH, -5),
    caseItem("P3:W>D", P3, WETH, TD, -60),
    caseItem("R:W>C", PR, WETH, TC, refWethToC),
    caseItem("R:C>W", PR, TC, WETH, -60),
  ];
}

test("classifyVictimLogs uses the shared BlockScan resolver: physical hits first, dependencies second, non-routable dropped", () => {
  const calls: Array<{ address: string; block: { number: number; hash: string } }> = [];
  const resolver = Object.assign(
    ((observation: { address?: string; target?: string }, block: { number: number; hash: string }, _count?: unknown,
      physical?: (ids: readonly string[]) => void) => {
      const address = (observation.address ?? observation.target)!;
      calls.push({ address, block });
      if (address === POOL_A) {
        physical?.(["poolA:weth->usdc", "poolA:unquoted"]);
        return ["poolA:weth->usdc", "poolA:unquoted", "tectonic:weth->usdc"];
      }
      if (address === ORACLE_FEED) return ["tectonic:weth->usdc"];
      return [];
    }) as never,
    {},
  );
  const routable = new Set(["poolA:weth->usdc", "tectonic:weth->usdc"]);
  const impact = classifyVictimLogs({
    resolver,
    source: { number: 7, hash: "0x" + "AB".repeat(32) },
    logs: [
      { address: POOL_A.toUpperCase().replace("0X", "0x"), topics: ["0x01"], data: "0x" },
      { address: ORACLE_FEED, topics: [], data: "0x" },
      { address: "not-an-address" },
    ],
    isRoutable: (id) => routable.has(id),
  });
  assert.deepEqual(impact.directPhysicalEdgeIds, ["poolA:weth->usdc"]);
  assert.deepEqual(impact.dependencyEdgeIds, ["tectonic:weth->usdc"]);
  assert.deepEqual(impact.triggeredEdgeIds, ["poolA:weth->usdc", "tectonic:weth->usdc"]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.address, POOL_A);
  assert.equal(calls[0]!.block.hash, "0x" + "ab".repeat(32));
});

test("BackrunOverlayGraph follows BlockScan pricing publications: initial, unchanged, delta and removed rows", () => {
  const graph = new BackrunOverlayGraph();
  const items = makeBaseGraphItems();
  const first = testPublication(items);
  assert.equal(graph.applyPricing(first).mode, "initial");
  assert.equal(graph.quotedEdgeCount, items.length);
  assert.equal(graph.applyPricing(first).mode, "unchanged");
  // A different edge array (topology publication) rebuilds the session.
  assert.equal(graph.applyPricing(testPublication(items)).mode, "rebuild");

  // Same frozen edge array is required for delta mode; rebuild otherwise.
  const pub = testPublication(items);
  const graph2 = new BackrunOverlayGraph();
  graph2.applyPricing(pub);
  const rows = new Map((pub.effectiveMids!.rows as Map<string, EffectiveMidRow>));
  const moved = rows.get("poolB:usdc->weth")!;
  rows.set("poolB:usdc->weth", { ...moved, amountOut: 1_060_000_000_000_000_000n, effectiveMid: 1.06e18 / 3e9 });
  rows.delete("tectonic:weth->usdc");
  const next = { ...pub, effectiveMids: { ...pub.effectiveMids!, rows } } as BlockScanStateSnapshot;
  const delta = graph2.applyPricing(next);
  assert.equal(delta.mode, "delta");
  assert.equal(delta.applied, 1);
  assert.equal(delta.removed, 1);
  assert.equal(graph2.getQuote("tectonic:weth->usdc"), undefined);
  assert.equal(graph2.getQuote("poolB:usdc->weth")?.amountOut, 1_060_000_000_000_000_000n);

  // The Rust session sees the new base price: poolA (3000) -> poolB (now 1.06 WETH) closes.
  const found = graph2.enumerateWithPostVictimOverlay(
    [{ edgeId: "poolA:weth->usdc", amountIn: E18, amountOut: 3_000_000_000n }],
    { fundingTokens: [WETH], minSpreadBps: 5 },
  );
  assert(found.candidates.some((c) => c.edgeIds.join(",") === "poolA:weth->usdc,poolB:usdc->weth"));
});

test("Endpoint seeds find a 4-hop cycle whose spread sits away from the victim edge (victim edge itself still negative)", () => {
  const graph = overlayGraph(caseCItems());
  const victim = [{ edgeId: "V:W>B", amountIn: E18, amountOut: bpsRate(-10) }];
  const withoutEndpoints = graph.enumerateWithPostVictimOverlay(victim, {
    fundingTokens: [WETH], endpointSignalsPerToken: 0, minSpreadBps: 1,
  });
  assert.equal(withoutEndpoints.candidates.length, 0, "victim-local pairs alone cannot see this cycle");
  const withEndpoints = graph.enumerateWithPostVictimOverlay(victim, { fundingTokens: [WETH], minSpreadBps: 1 });
  assert(withEndpoints.endpointSignalPairs > 0);
  assert.equal(withEndpoints.candidates[0]?.edgeIds.join(","), "V:W>B,P1:B>C,P2:C>D,P3:D>W");
  assert(withEndpoints.candidates[0]!.spreadBps > 15 && withEndpoints.candidates[0]!.spreadBps < 25);
  // Base graph untouched: without the victim impact the same cycle is not profitable.
  const base = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "V:W>B", amountIn: E18, amountOut: bpsRate(-45) }],
    { fundingTokens: [WETH], minSpreadBps: 1 },
  );
  assert.equal(base.candidates.length, 0);
});

test("Endpoint seeds are cached per pricing generation: prewarm fills hubs, a delta that opens a new spread is seen", async () => {
  // Generation 1: P2 C>D is unquoted, so no endpoint seed can close the 4-hop cycle.
  const items = caseCItems();
  const pub = testPublication(items);
  const gen1Rows = new Map(pub.effectiveMids!.rows as Map<string, EffectiveMidRow>);
  gen1Rows.delete("P2:C>D");
  const gen1 = { ...pub, effectiveMids: { ...pub.effectiveMids!, rows: gen1Rows } } as BlockScanStateSnapshot;
  const graph = new BackrunOverlayGraph();
  graph.applyPricing(gen1);
  assert((await graph.prewarmEndpointSignals(4)) > 0);
  const victim = [{ edgeId: "V:W>B", amountIn: E18, amountOut: bpsRate(-10) }];
  const cycle = "V:W>B,P1:B>C,P2:C>D,P3:D>W";
  const before = graph.enumerateWithPostVictimOverlay(victim, { fundingTokens: [WETH], minSpreadBps: 1 });
  assert(!before.candidates.some((c) => c.edgeIds.join(",") === cycle));

  // Generation 2: P2 C>D is quoted at +40 bps. A cache kept from generation 1 would miss the new seed.
  const next = pub;
  assert.equal(graph.applyPricing(next).mode, "delta");
  const after = graph.enumerateWithPostVictimOverlay(victim, { fundingTokens: [WETH], minSpreadBps: 1 });
  assert.equal(after.candidates[0]?.edgeIds.join(","), cycle, "stale cached endpoint seeds were reused");
  // Same seeds and cycles as a graph that never saw generation 1.
  const fresh = new BackrunOverlayGraph();
  fresh.applyPricing(next);
  const ref = fresh.enumerateWithPostVictimOverlay(victim, { fundingTokens: [WETH], minSpreadBps: 1 });
  const shape = (r: typeof after) => JSON.stringify({
    signalPairs: r.signalPairs, endpoint: r.endpointSignalPairs,
    cycles: r.candidates.map((c) => `${c.edgeIds.join(",")}@${c.spreadBps.toFixed(6)}`),
  });
  assert.equal(shape(after), shape(ref));
  // The uncached scan (non-default funding set) also sees it.
  const uncached = graph.enumerateWithPostVictimOverlay(victim, { fundingTokens: [WETH, TB], minSpreadBps: 1 });
  assert(uncached.candidates.some((c) => c.edgeIds.join(",") === cycle));
  assert(after.seedMs >= 0 && after.rustMs >= 0);
});

test("Cycles that do not traverse a victim-updated edge are pruned natively in Rust before top-N admission", () => {
  // R:W>C at -10 bps creates a standalone W->C->D->W (+25 bps) BlockScan cycle.
  const graph = overlayGraph(caseCItems(-10));
  const victim = [{ edgeId: "V:W>B", amountIn: E18, amountOut: bpsRate(-10) }];
  const r = graph.enumerateWithPostVictimOverlay(victim, { fundingTokens: [WETH], minSpreadBps: 1 });
  assert.equal(r.rejectedWithoutOverlayEdge, 0, "Rust native requireOverlayEdge must filter before JS callback");
  for (const c of r.candidates) assert(c.edgeIds.includes("V:W>B"), `standalone cycle leaked: ${c.edgeIds.join(",")}`);
  const unfiltered = graph.enumerateWithPostVictimOverlay(victim, {
    fundingTokens: [WETH], minSpreadBps: 1, requireOverlayEdge: false,
  });
  assert(unfiltered.candidates.some((c) => !c.edgeIds.includes("V:W>B")));

  // >32 high-spread non-overlay cycles must NEVER evict a lower-spread victim cycle when maxCandidates is small.
  const addrN = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
  const items: GraphItem[] = [
    caseItem("V:W>B", PV, WETH, TB, -50),
    caseItem("V_close:B>W", P1, TB, WETH, -20),
  ];
  for (let i = 0; i < 40; i++) {
    const tok = addrN(0x9000 + i);
    const buyPool = addrN(0xa000 + i);
    const sellPool = addrN(0xb000 + i);
    items.push(caseItem(`NB_${i}:W>T`, buyPool, WETH, tok, 0));
    items.push(caseItem(`NS_${i}:T>W`, sellPool, tok, WETH, 500 + i));
  }
  const bigGraph = overlayGraph(items);
  const victimImpact = [{ edgeId: "V:W>B", amountIn: E18, amountOut: bpsRate(40) }]; // +20 bps net with V_close

  const withoutNativeFilter = bigGraph.enumerateWithPostVictimOverlay(victimImpact, {
    fundingTokens: [WETH],
    maxHops: 4,
    minSpreadBps: 1,
    maxCandidates: 4,
    endpointSignalsPerToken: 50,
    requireOverlayEdge: false,
  });
  assert.equal(withoutNativeFilter.candidates.length, 4);
  assert(
    withoutNativeFilter.candidates.every((c) => !c.edgeIds.includes("V:W>B")),
    "unfiltered mode fills cap with high-spread non-overlay cycles",
  );

  const withNativeFilter = bigGraph.enumerateWithPostVictimOverlay(victimImpact, {
    fundingTokens: [WETH],
    maxHops: 4,
    minSpreadBps: 1,
    maxCandidates: 4,
    endpointSignalsPerToken: 50,
    requireOverlayEdge: true,
  });
  assert.equal(withNativeFilter.rejectedWithoutOverlayEdge, 0);
  assert(
    withNativeFilter.candidates.some((c) => c.edgeIds.join(",") === "V:W>B,V_close:B>W"),
    "lower-spread overlay cycle must not be evicted by high-spread non-overlay cycles",
  );
});

test("Legs sharing an explicit state resource cannot close one cycle (composite pool self-collision)", () => {
  const items = (shared: boolean): GraphItem[] => [
    caseItem("meta:W>B", PV, WETH, TB, -5, { resources: shared ? ["res:meta", "res:base"] : ["res:meta"] }),
    caseItem("base:B>W", P1, TB, WETH, -5, { resources: ["res:base"] }),
    caseItem("ref:W>B", P2, WETH, TB, -60),
    caseItem("ref:B>W", P2, TB, WETH, -60),
  ];
  const victim = [{ edgeId: "meta:W>B", amountIn: E18, amountOut: bpsRate(80) }];
  const distinct = overlayGraph(items(false)).enumerateWithPostVictimOverlay(victim, { fundingTokens: [WETH] });
  assert(distinct.candidates.some((c) => c.edgeIds.join(",") === "meta:W>B,base:B>W"));
  const shared = overlayGraph(items(true)).enumerateWithPostVictimOverlay(victim, { fundingTokens: [WETH] });
  assert(!shared.candidates.some((c) => c.edgeIds.includes("meta:W>B") && c.edgeIds.includes("base:B>W")));
});

test("Credit (lend) legs are routable in the overlay like BlockScan; admission is left to StandingGuard", () => {
  const items: GraphItem[] = [
    caseItem("credit:B>W", PV, TB, WETH, -5, { slotKind: "lend", leavesStandingPosition: true }),
    caseItem("dex:W>B", P1, WETH, TB, -60),
    caseItem("dex:B>W", P1, TB, WETH, -70),
  ];
  const graph = overlayGraph(items);
  assert.equal(graph.getEdge("credit:B>W")?.conversion, true);
  assert.equal(graph.getEdge("credit:B>W")?.leavesStandingPosition, true);
  // Victim dumps B into the DEX pool: buying B there and collateralizing it on credit closes.
  const r = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "dex:W>B", amountIn: E18, amountOut: bpsRate(50) }],
    { fundingTokens: [WETH], minSpreadBps: 1 },
  );
  assert(r.candidates.some((c) => c.edgeIds.join(",") === "dex:W>B,credit:B>W"));
});

test("historical victim retains reverted predecessors, creations and mined header through shared simulations", async () => {
  const victimHash = "0x" + "aa".repeat(32);
  const okHash = "0x" + "01".repeat(32);
  const revertedHash = "0x" + "02".repeat(32);
  const blockHash = "0x" + "12".repeat(32);
  let omitReceipt = false;
  const txFields = (hash: string, idx: number) => ({
    hash, blockHash, from: VICTIM_FROM, to: idx === 0 ? null : ROUTER_TO, input: "0x1234", value: "0x0", gas: "0x5208", nonce: `0x${idx}`,
    maxFeePerGas: "0x3b9aca00", maxPriorityFeePerGas: "0x0", type: "0x2", blockNumber: "0x64", transactionIndex: `0x${idx}`,
  });
  const header = { number: "0x63", hash: "0x" + "63".repeat(32), parentHash: "0x" + "62".repeat(32), timestamp: "0x10",
    baseFeePerGas: "0x5f5e100", gasLimit: "0x1c9c380", gasUsed: "0xe4e1c0" };
  const rpc: BackrunRpcTransport = {
    async postSingle(req) {
      if (req.method === "eth_getTransactionByHash") return { id: req.id, result: txFields(victimHash, 2) };
      if (req.method === "eth_getBlockByNumber") return { id: req.id, result: header };
      throw new Error(`unexpected ${req.method}`);
    },
    async postBatch(reqs) {
      return reqs.map((r) => r.method === "eth_getBlockByNumber"
        ? { id: r.id, result: { ...header, number: "0x64", hash: "0x" + "12".repeat(32), parentHash: header.hash,
          timestamp: "0x28", miner: POOL_A, mixHash: "0x" + "ff".repeat(32),
          transactions: [txFields(okHash, 0), txFields(revertedHash, 1), txFields(victimHash, 2)] } }
        : { id: r.id, result: [
          { transactionHash: okHash, status: "0x1", blockHash, transactionIndex: "0x0" },
          ...omitReceipt ? [] : [{ transactionHash: revertedHash, status: "0x0", blockHash, transactionIndex: "0x1" }],
          { transactionHash: victimHash, status: "0x1", blockHash, transactionIndex: "0x2" },
        ] });
    },
  };
  const victim = await loadHistoricalVictim(rpc, victimHash);
  assert.equal(victim.minedBlock, 100);
  assert.equal(victim.txIndex, 2);
  assert.equal(victim.parentHead.number, 99);
  assert.deepEqual(victim.blockPrefixTxs.map(t => [t.hash, t.transactionIndex, t.nonce, t.receiptStatus]), [
    [okHash, 0, "0x0", "0x1"], [revertedHash, 1, "0x1", "0x0"],
  ]);
  assert.equal(victim.skippedRevertedPrefixTxs, 0);
  assert.equal(victim.prefixComplete, true);
  assert.equal((await loadHistoricalVictim(rpc, victimHash, { maxBlockPrefixTxs: 1 })).prefixComplete, false);
  omitReceipt = true;
  assert.equal((await loadHistoricalVictim(rpc, victimHash)).prefixComplete, false);
  const { startHistoricalVictimRpc } = await import("../backrun/historical-victim-rpc.js");
  const { checkHistoricalPrefix } = await import("../backrun/victim-evaluator.js");
  assert.equal(checkHistoricalPrefix([], [{ ...victim.blockPrefixTxs[0]!, receiptStatus: null }]), "prefix_incomplete");
  let wire: any;
  let statuses = ["0x1", "0x0", "0x1", "0x1"];
  const replay = await startHistoricalVictimRpc({
    ...rpc,
    async postSingle(req) {
      wire = (req.params[0] as any).blockStateCalls[0];
      return { jsonrpc: "2.0", id: req.id, result: [{ calls: statuses.map(status => ({ status })) }] };
    },
  }, victim, false);
  try {
    const send = () => fetch(replay.simulatorUrl, { method: "POST", body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "eth_simulateV1",
      params: [{ blockStateCalls: [{
        blockOverrides: { number: "0x64", time: "0x28", baseFeePerGas: header.baseFeePerGas, gasLimit: header.gasLimit },
        calls: [{ from: victim.tx.from, to: victim.tx.to, data: victim.tx.data }, { from: OWNER }],
      }] }, { blockHash: header.hash, requireCanonical: true }],
    }) });
    for (let round = 2; round <= 3; round++) {
      const res = await send();
      assert.equal(res.status, 200);
      assert.equal((await res.json() as any).result[0].calls.length, 2);
      assert.equal(wire.calls.length, 4);
      assert.equal("to" in wire.calls[0], false);
      assert.equal(wire.blockOverrides.prevRandao, victim.targetBlockOverrides.prevRandao);
      assert.equal(wire.blockOverrides.feeRecipient, POOL_A.toLowerCase());
    }
    statuses = ["0x1", "0x1", "0x1", "0x1"];
    assert.equal((await send()).status, 502);
    assert.equal(replay.failure(), "prefix_diverged");
  } finally { replay.close(); }
  assert.equal(victim.tx.source, "historical-replay");
});

test("StandingGuard gates credit backruns at the submit gate: evaluated and reported, emitted only with the credit-live marker", async () => {
  const creditItems = makeBaseGraphItems().map((item) =>
    item.edge.edgeId === "poolB:usdc->weth"
      ? { ...item, edge: { ...item.edge, slotKind: "lend" as const, leavesStandingPosition: true } }
      : item);
  const collector = new MevBlockerWsCollector({ apiKey: "0x" + "99".repeat(16), wsUrl: "wss://searchers.mevblocker.io" });
  const victim: BackrunPendingTxEvent = {
    source: "mev-blocker", receivedAtMs: Date.now(), hash: "0x" + "21".repeat(32), from: VICTIM_FROM, to: ROUTER_TO,
    data: "0x3593564c11223344", value: "0x0", gas: "0x100000", nonce: "0xa", maxFeePerGas: "0x3b9aca00",
  };
  const blocked = await runMockFullFlow(overlayGraph(creditItems), collector, victim);
  assert.equal(blocked.report.outcome, "standing_position_unauthorized");
  assert.deepEqual(blocked.submittedEdgeIds, []);
  assert(blocked.report.winningWave && blocked.report.winningWave.expectedGrossProfitWeth > 0n);

  const markerDir = mkdtempSync(join(tmpdir(), "backrun-credit-marker-"));
  try {
    const marker = join(markerDir, ".credit-live");
    writeFileSync(marker, "authorized-for-test\n");
    const allowed = await runMockFullFlow(overlayGraph(creditItems), collector, victim, marker);
    assert.equal(allowed.report.outcome, "profitable_opportunity");
    assert(allowed.submittedEdgeIds.length >= 1);
    assert(allowed.submittedEdgeIds.every((ids) => ids.includes("poolB:usdc->weth")));
  } finally {
    rmSync(markerDir, { recursive: true, force: true });
  }
});

test("Route compiler reads the runtime's Funding tokens live (authority refresh after construction reaches enumeration)", () => {
  let funding: string[] = [WETH];
  const compiler = new BackrunRouteCompilerImpl({
    graph: new BackrunOverlayGraph(),
    getFundingSession: () => undefined,
    getLegSession: () => undefined,
    tokenEdgeById: new Map(),
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    get supportedFundingTokens() {
      return funding;
    },
  });
  assert.deepEqual([...compiler.supportedFundingTokens], [WETH]);
  funding = [WETH, USDC, DAI];
  assert.deepEqual([...compiler.supportedFundingTokens], [WETH, USDC, DAI]);
});

test("Native Rust extra_resources prunes 2-hop and 3-hop composite pool collisions before JS callback on initial build and delta updates", () => {
  const items = (withSharedResources: boolean): GraphItem[] => [
    caseItem("meta:W>B", PV, WETH, TB, -5, {
      resources: withSharedResources ? ["res:meta", "res:base"] : ["res:meta"],
    }),
    caseItem("base:B>W", P1, TB, WETH, -5, {
      resources: withSharedResources ? ["res:base"] : ["res:p1"],
    }),
    caseItem("hop:B>C", P2, TB, TC, 0, { resources: ["res:hop"] }),
    caseItem("base2:C>W", P3, TC, WETH, 0, {
      resources: withSharedResources ? ["res:base"] : ["res:p3"],
    }),
    caseItem("clean:B>W", PR, TB, WETH, -10, { resources: ["res:clean"] }),
  ];
  const victim = [{ edgeId: "meta:W>B", amountIn: E18, amountOut: bpsRate(120) }];

  // Control: without shared resources, both 2-hop and 3-hop cycles are discovered.
  const control = overlayGraph(items(false)).enumerateWithPostVictimOverlay(victim, {
    fundingTokens: [WETH],
    maxHops: 4,
    minSpreadBps: 1,
  });
  assert(control.candidates.some((c) => c.edgeIds.join(",") === "meta:W>B,base:B>W"));
  assert(control.candidates.some((c) => c.edgeIds.join(",") === "meta:W>B,hop:B>C,base2:C>W"));

  const pub = testPublication(items(true));
  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  assert.equal(graph.applyPricing(pub).mode, "initial");

  const first = graph.enumerateWithPostVictimOverlay(victim, {
    fundingTokens: [WETH],
    maxHops: 4,
    minSpreadBps: 1,
  });
  assert.equal(
    first.rejectedResourceCollisions,
    0,
    "Rust native DFS must prune extra_resources collisions without leaking to JS callback",
  );
  assert(
    !first.candidates.some((c) => c.edgeIds.join(",") === "meta:W>B,base:B>W"),
    "2-hop colliding cycle must be pruned inside Rust",
  );
  assert(
    !first.candidates.some((c) => c.edgeIds.join(",") === "meta:W>B,hop:B>C,base2:C>W"),
    "3-hop colliding cycle must be pruned inside Rust",
  );
  assert(
    first.candidates.some((c) => c.edgeIds.join(",") === "meta:W>B,clean:B>W"),
    "non-colliding cycle must still be emitted",
  );

  // Delta update preserving frozen pub.graph.edges array must keep extra_resources intact.
  const nextRows = new Map(pub.effectiveMids!.rows as Map<string, EffectiveMidRow>);
  const metaRow = nextRows.get("meta:W>B")!;
  nextRows.set("meta:W>B", {
    ...metaRow,
    amountOut: bpsRate(-4),
    effectiveMid: Number(bpsRate(-4)) / Number(E18),
  });
  const base2Row = nextRows.get("base2:C>W")!;
  nextRows.set("base2:C>W", {
    ...base2Row,
    amountOut: bpsRate(5),
    effectiveMid: Number(bpsRate(5)) / Number(E18),
  });
  const nextSource = {
    ...pub.effectiveMids!.source,
    number: pub.sourceBlock + 1,
    generation: pub.generation + 1,
  };
  const deltaSnap = {
    ...pub,
    sourceBlock: nextSource.number,
    generation: nextSource.generation,
    effectiveMids: { ...pub.effectiveMids!, source: nextSource, rows: nextRows },
  } as unknown as BlockScanStateSnapshot;
  assert.equal(graph.applyPricing(deltaSnap).mode, "delta");

  const afterDelta = graph.enumerateWithPostVictimOverlay(victim, {
    fundingTokens: [WETH],
    maxHops: 4,
    minSpreadBps: 1,
  });
  assert.equal(afterDelta.rejectedResourceCollisions, 0);
  assert(!afterDelta.candidates.some((c) => c.edgeIds.includes("base:B>W")));
  assert(!afterDelta.candidates.some((c) => c.edgeIds.includes("base2:C>W")));
  assert(afterDelta.candidates.some((c) => c.edgeIds.join(",") === "meta:W>B,clean:B>W"));
});

test("BackrunOverlayGraph.applyPricing immediately hydrates same-block restoredPoolOrigins on continuation restore", async () => {
  const mkEdge = (id: string, tokenIn: string, tokenOut: string, target: string): TokenEdge =>
    Object.freeze({
      canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
      instanceKey: target,
      tokenIn,
      tokenOut,
      target,
      adapterId: "fixture",
      slotKind: "swap",
      edgeKind: "swap",
      leavesStandingPosition: false,
      executionVerification: "startup-simulation",
    });
  const edges = Object.freeze([
    mkEdge("fund-A", WETH, USDC, POOL_A),
    mkEdge("fund-B", WETH, DAI, POOL_B),
    mkEdge("market", USDC, DAI, P1),
  ]);
  const ids = (e: TokenEdge) => String(e.canonicalEdgeId);
  const sim = Object.assign(
    async (q: StartupNodeInvocation) => {
      let amt = q.amount;
      const receipts = [{ hop: -1, amountIn: amt, amountSpent: amt, amountOut: amt }];
      q.legs.forEach((_leg, i) => {
        const nextAmt = amt * 2n;
        receipts.push({ hop: i, amountIn: amt, amountSpent: amt, amountOut: nextAmt });
        amt = nextAmt;
      });
      return {
        kind: "success" as const,
        receipts,
        returnData: "0x",
        gasUsed: 1n,
        targetBlock: q.source.number + 1,
        scriptHash: `0x${"4".repeat(64)}`,
        inputFundingMode: "native-prefix" as const,
        simulationMs: 1,
        nodeQueueMs: 0,
      };
    },
    { stats: () => ({ requests: 0, retries: 0, simulations: 0, headers: 1, maxCuIn1000Ms: 1 }) },
  ) as StartupNodeSimulation;
  const pre = createBlockScanStartupExecutionPreflight({
    executor: EXECUTOR,
    transactionOrigin: OWNER,
    simRejects: new BlockScanSimRejectCache(),
    concurrency: 1,
    simulateStandalone: sim,
  });
  const sessionFor = () =>
    ({
      executionVariantIds: (e: TokenEdge) => ["v" + ids(e)],
      confirmExecutionVariant() {},
      buildRuntimeAmountLeg: ({ edge: e }: { edge: TokenEdge }) => ({
        program: e === edges[0] ? "0x01" : e === edges[1] ? "0x02" : "0x03",
      }),
    }) as unknown as StrictProductionRuntimeSession;
  const planOwner = {};
  const buildSnap = (n: number, prev: Awaited<ReturnType<typeof buildEffectiveMids>> | undefined, choose?: string[], disabled: string[] = []) => {
    const hash = `0x${n.toString(16).padStart(64, "0")}`;
    return buildEffectiveMids({
      pricing: {
        sourceBlock: n,
        sourceBlockHash: hash,
        generation: n - 99,
        graph: { edges },
        mids: new Map(),
        coverage: { resolvedEdgeKeys: [] },
        pricingStateKeyByEdgeKey: new Map(edges.map((e) => [ids(e), ids(e)])),
      },
      previous: prev,
      touchedStateKeys: prev ? new Set(choose ?? []) : undefined,
      ...(choose ? { poolPriceRefreshPlan: {
        planOwner,
        candidateRefreshEdgeIds: () => new Set(choose),
        shouldRefresh: (e) => choose.includes(ids(e)),
      } } : {}),
      weth: WETH,
      fixedWethInput: 100n,
      maxInputPathHops: 4,
      gasCostWei: null,
      enumerationSpreadBps: 0,
      concurrency: 1,
      control: {},
      disabledEdgeIds: new Set(disabled),
      quote: async (q) => {
        const r = await pre.quoteEffective({ ...q, edges, prepareQuote: async () => {}, sessionFor });
        assert(r);
        return r;
      },
    });
  };

  const b100 = await buildSnap(100, undefined);
  const b101 = await buildSnap(101, b100, []);
  const b102 = await buildSnap(102, b101, ["market"]);
  assert.equal(b102.rows.get("fund-A")!.status, "missing-valuation");
  assert.equal(b102.rows.get("fund-B")!.status, "missing-valuation");
  assert.equal(b102.rows.get("market")!.status, "quoted");

  // Same numerical amounts cross the current / ranking-only boundary in both directions.
  const live = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const publish = (snapshot: typeof b100) => ({
    graph: { edges }, sourceBlock: snapshot.source.number, sourceBlockHash: snapshot.source.hash,
    generation: snapshot.source.generation, effectiveMids: snapshot,
  } as unknown as BlockScanStateSnapshot);
  live.applyPricing(publish(b100));
  live.applyPricing(publish(b101));
  assert.equal(live.quotedEdgeCount, 3);
  assert.equal(live.historicalEdgeCount, 3);
  assert.equal(live.getQuote("market")?.historical, true);
  assert.equal(live.getQuote("market")?.variantId, undefined);
  assert.deepEqual(effectiveSearchPriceIds(b100, edges), effectiveSearchPriceIds(b101, edges));
  assert.equal(searchPriceChangesSince(publish(b102), b100), undefined, "missed parent must use full screen");
  const update = searchPriceChangesSince(publish(b102), b101);
  assert(update, "consecutive producer snapshots should use the sparse screen");
  assert.deepEqual([...update.mids.keys()], ["market"]);
  assert.deepEqual(effectiveSearchPriceMembershipChanges(b102, b101, edges), { added: [], removed: [] });
  live.applyPricing(publish(b102));
  assert.equal(live.getQuote("market")?.historical, undefined);
  assert.equal(live.getQuote("market")?.variantId, "vmarket");
  assert.equal(live.historicalEdgeCount, 2);
  const b103 = await buildSnap(103, b102, [], ["fund-B"]);
  assert.deepEqual(effectiveSearchPriceMembershipChanges(b103, b102, edges), { added: [], removed: ["fund-B"] });
  assert.deepEqual(effectiveSearchPriceIds(b103, edges), new Set(["market", "fund-A"]));
  live.applyPricing(publish(b103));
  assert.equal(live.getQuote("fund-B"), undefined);
  assert.equal(live.historicalEdgeCount, 2);
  assert.equal(live.quotedEdgeCount, 2);
  assert.throws(() => live.applyPricing({ ...publish(b103), sourceBlock: 104 }), /mismatched source/);
  assert.equal(live.currentSourceBlock, 103);
  const b104 = await buildSnap(104, b103, ["market"]);
  assert.throws(() => live.applyPricing({ ...publish(b104), generation: 42 }), /mismatched source/);
  assert.equal(live.currentSourceBlock, 103);
  live.applyPricing(publish(b104));
  assert.equal(live.getQuote("market")?.variantId, "vmarket");

  const exported = structuredClone(exportEffectiveMidReplayState(b102)!);
  assert.equal(exported.poolOrigins?.length, 2);
  const disk = structuredClone(b102);
  restoreEffectiveMidReplayState(disk, exported, edges, WETH);
  const owns = (e: TokenEdge, v: string) => v === "v" + ids(e);
  assert.equal(bindVerifiedSqlNativePoolRestore(disk, edges, disk.source, owns), 3);
  assert.equal(countEffectiveUsableQuotes(disk, edges), 3);

  const overlay = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  overlay.applyPricing({
    graph: { edges },
    sourceBlock: disk.source.number,
    sourceBlockHash: disk.source.hash,
    generation: disk.source.generation,
    effectiveMids: disk,
  } as unknown as BlockScanStateSnapshot);

  assert.equal(overlay.quotedEdgeCount, 3, "same-block restore must hydrate all restoredPoolOrigins");
  assert.equal(overlay.getQuote("fund-A")?.historical, true);
  assert.equal(overlay.getQuote("fund-B")?.historical, true);
  assert.equal(overlay.getQuote("market")?.historical, undefined);
});

test("createBlockScanHistoricalScreen and detectProductionBlockScanOpportunities share restoredPoolOrigins with BackrunOverlayGraph at restore snapshots", async () => {
  const mkEdge = (id: string, tokenIn: string, tokenOut: string, target: string): TokenEdge =>
    Object.freeze({
      canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
      instanceKey: target,
      tokenIn,
      tokenOut,
      target,
      adapterId: "fixture",
      slotKind: "swap",
      edgeKind: "swap",
      leavesStandingPosition: false,
      executionVerification: "startup-simulation",
    });
  const rawEdges = Object.freeze([
    mkEdge("fund-A", WETH, USDC, POOL_A),
    mkEdge("fund-B", WETH, DAI, POOL_B),
    mkEdge("market", USDC, DAI, P1),
    mkEdge("close", DAI, WETH, P2),
  ]);
  const verifiedGraph = createVerifiedGraphView({
    id: "restore-parity-graph",
    edges: rawEdges,
    sourceBlock: 102,
    sourceBlockHash: `0x${(102).toString(16).padStart(64, "0")}`,
    generation: 3,
    completenessWatermark: 102,
    perSourceCoverage: [{
      familyId: "fixture",
      sourceId: "fixture",
      sourceFingerprint: "fixture-v1",
      completeThroughBlock: 102,
      completeThroughHash: `0x${(102).toString(16).padStart(64, "0")}`,
    }],
  });
  const edges = verifiedGraph.edges;
  const graphEdges = edges;
  const ids = (e: TokenEdge) => String(e.canonicalEdgeId);
  const sim = Object.assign(
    async (q: StartupNodeInvocation) => {
      let amt = q.amount;
      const receipts = [{ hop: -1, amountIn: amt, amountSpent: amt, amountOut: amt }];
      q.legs.forEach((_leg, i) => {
        const nextAmt = amt * 2n;
        receipts.push({ hop: i, amountIn: amt, amountSpent: amt, amountOut: nextAmt });
        amt = nextAmt;
      });
      return {
        kind: "success" as const,
        receipts,
        returnData: "0x",
        gasUsed: 1n,
        targetBlock: q.source.number + 1,
        scriptHash: `0x${"4".repeat(64)}`,
        inputFundingMode: "native-prefix" as const,
        simulationMs: 1,
        nodeQueueMs: 0,
      };
    },
    { stats: () => ({ requests: 0, retries: 0, simulations: 0, headers: 1, maxCuIn1000Ms: 1 }) },
  ) as StartupNodeSimulation;
  const pre = createBlockScanStartupExecutionPreflight({
    executor: EXECUTOR,
    transactionOrigin: OWNER,
    simRejects: new BlockScanSimRejectCache(),
    concurrency: 1,
    simulateStandalone: sim,
  });
  const sessionFor = () =>
    ({
      executionVariantIds: (e: TokenEdge) => ["v" + ids(e)],
      confirmExecutionVariant() {},
      buildRuntimeAmountLeg: ({ edge: e }: { edge: TokenEdge }) => ({
        program: "0x0" + (edges.indexOf(e) + 1),
      }),
    }) as unknown as StrictProductionRuntimeSession;
  const buildSnap = (n: number, prev: Awaited<ReturnType<typeof buildEffectiveMids>> | undefined, choose?: string[]) => {
    const hash = `0x${n.toString(16).padStart(64, "0")}`;
    return buildEffectiveMids({
      pricing: {
        sourceBlock: n,
        sourceBlockHash: hash,
        generation: n - 99,
        graph: { edges },
        mids: new Map(),
        coverage: { resolvedEdgeKeys: [] },
        pricingStateKeyByEdgeKey: new Map(edges.map((e) => [ids(e), ids(e)])),
      },
      previous: prev,
      touchedStateKeys: prev ? new Set(choose ?? []) : undefined,
      ...(choose ? { poolPriceRefreshPlan: { shouldRefresh: (e) => choose.includes(ids(e)) } } : {}),
      weth: WETH,
      fixedWethInput: 100n,
      maxInputPathHops: 4,
      gasCostWei: null,
      enumerationSpreadBps: 0,
      concurrency: 1,
      control: {},
      disabledEdgeIds: new Set(),
      quote: async (q) => {
        const r = await pre.quoteEffective({ ...q, edges, prepareQuote: async () => {}, sessionFor });
        assert(r);
        return r;
      },
    });
  };

  const b100 = await buildSnap(100, undefined);
  const b101 = await buildSnap(101, b100, []);
  const b102 = await buildSnap(102, b101, ["market"]);
  const exported = structuredClone(exportEffectiveMidReplayState(b102)!);
  const disk = structuredClone(b102);
  restoreEffectiveMidReplayState(disk, exported, graphEdges, WETH);
  const owns = (e: TokenEdge, v: string) => v === "v" + ids(e);
  assert.equal(bindVerifiedSqlNativePoolRestore(disk, graphEdges, disk.source, owns), 4);
  const pricingSnap = {
    generation: disk.source.generation,
    sourceBlock: disk.source.number,
    sourceBlockHash: disk.source.hash,
    graph: verifiedGraph,
    mids: new Map(),
    effectiveMids: disk,
    rawMidSource: disk.source,
    coverageByReadKey: new Map(),
    coverageByEdgeKey: new Map(
      graphEdges.map((e) => [
        ids(e),
        { status: "rejected" as const, reason: "missing-valuation" },
      ]),
    ),
    freshnessByReadKey: new Map(),
    stateByStateKey: new Map(),
    resolvedFamilyIds: ["fixture"],
    incompleteFamilyIds: [],
    coverage: {
      expectedStateKeys: [],
      resolvedStateKeys: [],
      unresolvedStateKeys: [],
      expectedReadKeys: [],
      resolvedReadKeys: [],
      unresolvedReadKeys: [],
      expectedEdgeKeys: graphEdges.map(ids),
      resolvedEdgeKeys: [],
      unresolvedEdgeKeys: [],
      unavailableEdgeKeys: graphEdges.map(ids),
      expectedStateKeyHash: exactSetHash([]),
      resolvedStateKeyHash: exactSetHash([]),
      unresolvedStateKeyHash: exactSetHash([]),
      expectedReadKeyHash: exactSetHash([]),
      resolvedReadKeyHash: exactSetHash([]),
      unresolvedReadKeyHash: exactSetHash([]),
      expectedEdgeKeyHash: exactSetHash(graphEdges.map(ids)),
      resolvedEdgeKeyHash: exactSetHash([]),
      unresolvedEdgeKeyHash: exactSetHash([]),
      unavailableEdgeKeyHash: exactSetHash(graphEdges.map(ids)),
    },
    laneTelemetry: [],
  } as unknown as BlockScanStateSnapshot;

  // 1. Backrun overlay consumes only the shared screen and sees all 4 restored edges.
  const overlay = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  overlay.applyPricing(pricingSnap);
  const overlayQuotes = new Map<string, readonly [bigint, bigint]>();
  for (const e of graphEdges) {
    const q = overlay.getQuote(ids(e));
    if (q) overlayQuotes.set(ids(e), [q.amountIn, q.amountOut]);
  }
  assert.equal(overlayQuotes.size, 4);

  // 2. Shared screen builder directly produces the exact same 4 quotes.
  const current = effectiveEnumerationMids(pricingSnap);
  assert.deepEqual([...current.keys()], []);
  const sharedScreen = createBlockScanHistoricalScreen(disk, graphEdges, current);
  assert(sharedScreen, "createBlockScanHistoricalScreen must hydrate restored origins");
  const screenQuotes = new Map<string, readonly [bigint, bigint]>();
  for (const [id, q] of sharedScreen.mids) screenQuotes.set(id, [q.quoteAmountIn, q.quoteAmountOut]);
  assert.deepEqual(screenQuotes, overlayQuotes);

  // 3. BlockScan production scanner (detectProductionBlockScanOpportunities) sees the exact same quote set and closes fund-A -> market -> close!
  const emptyHash = exactSetHash([]);
  const runtime: AdapterRuntimeSnapshot = {
    completeness: "complete",
    generation: disk.source.generation,
    sourceBlock: disk.source.number,
    sourceBlockHash: disk.source.hash,
    graph: verifiedGraph,
    pricing: pricingSnap,
    funding: {
      generation: disk.source.generation,
      sourceBlock: disk.source.number,
      sourceBlockHash: disk.source.hash,
      coverage: {
        expectedKeys: [],
        resolvedKeys: [],
        unresolvedKeys: [],
        expectedHash: emptyHash,
        resolvedHash: emptyHash,
        unresolvedHash: emptyHash,
      },
      coverageByFundingId: new Map(),
      freshnessByFundingId: new Map(),
      sources: new Map(),
      borrowable: () => 0n,
      source: () => null,
    },
  };
  const cfg = {
    maxHops: 4,
    minSpreadBps: 10,
    maxCandidates: 20,
    budgetMs: 5_000,
    pricedTokens: new Map([[WETH, { maxBorrow: 10_000n * E18 }]]),
  };
  const blockScanResult = detectProductionBlockScanOpportunities({
    runtime,
    swapTouched: null,
    cfg,
    allowHistoricalRankingHints: true,
  });
  assert.deepEqual(
    new Set(blockScanResult.historicalRankingEdgeIds),
    new Set(graphEdges.map(ids)),
    "BlockScan production scanner must retain all restoredPoolOrigins as historical hints at the restore block",
  );
  assert.equal(blockScanResult.enumeration.quotedDirections, overlay.quotedEdgeCount);
  assert.equal(blockScanResult.selection.notIncludedEdgeIds?.length ?? 0, 0);
  const expectedCycleIds = [ids(graphEdges[0]!), ids(graphEdges[2]!), ids(graphEdges[3]!)].join(",");
  assert(
    blockScanResult.opportunities.some(
      (opp) => opp.seedEdges.map(ids).join(",") === expectedCycleIds,
    ),
    "BlockScan must find the cycle spanning restoredPoolOrigins + current quote at restore block",
  );
});

test("BackrunRouteCompilerImpl injects live creditRuntimeRate and bypasses legCache for credit legs", () => {
  const items: GraphItem[] = [
    {
      edge: {
        edgeId: "dex:weth->usdc",
        selector: "0x128acb08",
        poolAddress: POOL_A,
        instanceKey: POOL_A,
        tokenIn: WETH,
        tokenOut: USDC,
        leavesStandingPosition: false,
      },
      quote: { amountIn: E18, amountOut: 3_000_000_000n },
    },
    {
      edge: {
        edgeId: "credit:usdc->weth",
        selector: "0x032d2276",
        poolAddress: TECTONIC_POOL,
        instanceKey: TECTONIC_POOL,
        tokenIn: USDC,
        tokenOut: WETH,
        slotKind: "lend",
        leavesStandingPosition: true,
      },
      quote: { amountIn: 3_000_000_000n, amountOut: 1_010_000_000_000_000_000n },
    },
  ];
  const graph = overlayGraph(items);
  const buildCalls: Array<{
    edgeId: string;
    creditRuntimeRate?: { amountIn: bigint; amountOut: bigint };
  }> = [];
  const legSession = brandExecutionLegSession({
    source: { number: SAMPLE_HEAD.number, hash: SAMPLE_HEAD.hash, generation: SAMPLE_HEAD.number },
    executor: EXECUTOR,
    executionVariantIds: () => [],
    confirmExecutionVariant() {},
    compileExecutionLeg(req) {
      const edgeId = String(req.edge.canonicalEdgeId);
      // A rate-dependent leg declines the initial self-contained compilation attempt.
      if (edgeId === "credit:usdc->weth" && !req.creditRuntimeRate) return null;
      buildCalls.push({ edgeId, creditRuntimeRate: req.creditRuntimeRate });
      if (edgeId === "credit:usdc->weth") {
        assert(req.creditRuntimeRate, "credit leg must receive creditRuntimeRate");
        return brandCompiledExecutionLeg({
          tokenIn: req.edge.tokenIn,
          tokenOut: req.edge.tokenOut,
          program: "0x01" + req.creditRuntimeRate.amountOut.toString(16).padStart(16, "0"),
        });
      }
      return brandCompiledExecutionLeg({
        tokenIn: req.edge.tokenIn,
        tokenOut: req.edge.tokenOut,
        program: "0x0102",
      });
    },
  });

  const fundingSession = {
    fundingLiquidityView: () => ({
      borrowable: (tok: string) => (tok.toLowerCase() === WETH ? 100n * E18 : 0n),
      source: () => null,
    }),
    fundingChoices: (asset: string) =>
      asset.toLowerCase() === WETH ? [{ actionAdapterId: "mock-flash", fundingId: "mock-flash-1" }] : [],
    buildFundingRoot: (req: { children: readonly any[] }) => req.children[0],
  } as unknown as StrictProductionRuntimeSession;

  const compiler = new BackrunRouteCompilerImpl({
    graph,
    getFundingSession: () => fundingSession,
    getLegSession: () => legSession,
    tokenEdgeById: new Map(graph.tokenEdgeIndex()),
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    supportedFundingTokens: [WETH],
  });

  // 1. Without quoteOverrides -> credit leg receives base graph quote, dex leg receives undefined.
  const first = compiler.compileCycleExecution({
    edgeIds: ["dex:weth->usdc", "credit:usdc->weth"],
    amountInWeth: E18,
    sourceBlock: SAMPLE_HEAD.number,
    sourceBlockHash: SAMPLE_HEAD.hash,
  });
  assert(first, "initial compileCycleExecution must succeed");
  assert.equal(first.leavesStandingPosition, true);
  assert.equal(buildCalls.filter((c) => c.edgeId === "dex:weth->usdc").length, 1);
  assert.equal(buildCalls.filter((c) => c.edgeId === "credit:usdc->weth").length, 1);
  assert.deepEqual(buildCalls.at(-1)?.creditRuntimeRate, {
    amountIn: 3_000_000_000n,
    amountOut: 1_010_000_000_000_000_000n,
  });

  // 2. With quoteOverrides (WITHOUT clearCaches): dex stays cached (1 build), credit rebuilds with new rate!
  const overrideOut = 1_080_000_000_000_000_000n;
  const second = compiler.compileCycleExecution({
    edgeIds: ["dex:weth->usdc", "credit:usdc->weth"],
    amountInWeth: E18,
    sourceBlock: SAMPLE_HEAD.number,
    sourceBlockHash: SAMPLE_HEAD.hash,
    quoteOverrides: new Map([["credit:usdc->weth", { amountIn: 3_000_000_000n, amountOut: overrideOut }]]),
  });
  assert(second, "override compileCycleExecution must succeed");
  assert.equal(buildCalls.filter((c) => c.edgeId === "dex:weth->usdc").length, 1, "swap leg uses legCache");
  assert.equal(buildCalls.filter((c) => c.edgeId === "credit:usdc->weth").length, 2, "credit leg skips legCache");
  assert.deepEqual(buildCalls.at(-1)?.creditRuntimeRate, {
    amountIn: 3_000_000_000n,
    amountOut: overrideOut,
  });
  assert.notEqual(second.executeCalldataHex, first.executeCalldataHex);
  const parsedLegs = JSON.parse(String(second.plan.root.params.legs)) as Array<{ program: string }>;
  assert.equal(parsedLegs[1]!.program, "0x01" + overrideOut.toString(16).padStart(16, "0"));

  // 3. Omitting quoteOverrides again immediately falls back to base rate rather than caching override!
  const third = compiler.compileCycleExecution({
    edgeIds: ["dex:weth->usdc", "credit:usdc->weth"],
    amountInWeth: E18,
    sourceBlock: SAMPLE_HEAD.number,
    sourceBlockHash: SAMPLE_HEAD.hash,
  });
  assert(third);
  assert.equal(buildCalls.filter((c) => c.edgeId === "credit:usdc->weth").length, 3);
  assert.equal(third.executeCalldataHex, first.executeCalldataHex);
});

test("classifyVictimLogs filters canonical WETH9 1:1 edges and unscoped fallbackLegIds while preserving real vaults and directLegIds", () => {
  const resolver = Object.assign(
    ((observation: { address?: string }, _block: { number: number; hash: string }, countHit?: (hit: any) => void,
      physical?: (ids: readonly string[]) => void) => {
      const address = (observation.address ?? "").toLowerCase();
      if (address === WETH) {
        physical?.(["weth9:withdraw"]);
        return ["weth9:withdraw"];
      }
      if (address === VAULT_2E1A) {
        physical?.(["vault2e1a:withdraw"]);
        return ["vault2e1a:withdraw"];
      }
      if (address === UNIV4_PM) {
        countHit?.({
          kind: "pool",
          poolAddress: UNIV4_PM,
          poolId: V4_POOL_ID_1,
          directLegIds: ["v4:pool1:weth->usdc"],
          fallbackLegIds: ["v4:pool1:weth->usdc", "v4:pool2:weth->usdc"],
        });
        physical?.(["v4:pool1:weth->usdc", "v4:pool2:weth->usdc"]);
        return ["v4:pool1:weth->usdc", "v4:pool2:weth->usdc", "dep:hook-edge"];
      }
      return [];
    }) as unknown as BlockTouchedStateKeyResolver,
    {},
  );

  const wethOnly = classifyVictimLogs({
    resolver,
    source: { number: SAMPLE_HEAD.number, hash: SAMPLE_HEAD.hash },
    logs: [{ address: WETH, topics: ["0x7fcf532c"], data: "0x" }],
    isRoutable: () => true,
    isNonPriceImpactEdge: (id) => id === "weth9:withdraw",
  });
  assert.deepEqual(wethOnly.triggeredEdgeIds, []);

  const mixed = classifyVictimLogs({
    resolver,
    source: { number: SAMPLE_HEAD.number, hash: SAMPLE_HEAD.hash },
    logs: [
      { address: WETH, topics: ["0x7fcf532c"], data: "0x" },
      { address: VAULT_2E1A, topics: ["0x7fcf532c"], data: "0x" },
      { address: UNIV4_PM, topics: [V4_SWAP_TOPIC, V4_POOL_ID_1], data: "0x" },
    ],
    isRoutable: () => true,
    isNonPriceImpactEdge: (id) => id === "weth9:withdraw",
  });
  assert.deepEqual(mixed.directPhysicalEdgeIds, ["vault2e1a:withdraw", "v4:pool1:weth->usdc"]);
  assert.deepEqual(mixed.dependencyEdgeIds, ["dep:hook-edge"]);
  assert.deepEqual(mixed.triggeredEdgeIds, ["vault2e1a:withdraw", "v4:pool1:weth->usdc", "dep:hook-edge"]);
});

test("MevBlockerExecutor enforces BoundedLiveSession permit window and fails closed on revocation or balance breach", async () => {
  const prevPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevId = process.env.SEARCHER_LIVE_SESSION_ID;
  const permitDir = mkdtempSync(join(process.cwd(), ".backrun-permit-test."));
  const permitPath = join(permitDir, "permit.json");
  const wallet = new ethers.Wallet("0x" + "11".repeat(32));
  const sent: Array<{ blockNumber: number; txs: readonly string[] }> = [];
  let walletBalWei = 100_000_000_000_000_000n; // 0.1 ETH

  const writePermit = (overrides: Record<string, unknown> = {}) => {
    const now = Date.now();
    const doc = {
      schemaVersion: 1,
      runId: "test-backrun-permit-1",
      mode: "backrun",
      profitMode: "positive-ev",
      wallet: wallet.address,
      executor: EXECUTOR,
      chainId: 1,
      status: "active",
      firstTargetBlock: 100,
      lastTargetBlock: 105,
      maxBlocks: 6,
      startedAtMs: now - 1_000,
      deadlineAtMs: now + 60_000,
      validUntilMs: now + 20_000,
      baselineBalanceWei: "100000000000000000",
      minimumBalanceWei: "80000000000000000",
      maxWalletWei: "200000000000000000",
      ...overrides,
    };
    writeFileSync(permitPath, JSON.stringify(doc), { mode: 0o600 });
    chmodSync(permitPath, 0o600);
  };

  try {
    chmodSync(permitDir, 0o700);
    writePermit();
    process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
    process.env.SEARCHER_LIVE_SESSION_ID = "test-backrun-permit-1";

    const transport: MevBlockerBundleTransport = {
      endpointUrl: "wss://searchers.mevblocker.io",
      async sendBundleOverWs(params) {
        sent.push({ blockNumber: params.blockNumber, txs: params.txs });
        return `0x${params.blockNumber.toString(16).padStart(64, "0")}`;
      },
      async cancelBundleOverWs() {
        return true;
      },
    };
    const exec = new MevBlockerExecutor({
      transport,
      dryRun: false,
      allowLiveSubmission: true,
      targetBlockSpan: 2,
      signerPrivateKey: wallet.privateKey,
      executorAddress: EXECUTOR,
      minNetProfitWei: 1_000_000_000_000n,
      getOwnerNonce: async () => 7,
      getOwnerBalanceWei: async () => walletBalWei,
    });

    const mkWave = (targetBlock: number, hashSuffix: string) => {
      const baseFee = 1_000_000_000n;
      const gasUsed = 300_000n;
      const baseCost = gasUsed * baseFee;
      const gross = 1_000_000_000_000_000n;
      const bid = ((gross - baseCost) * 9500n) / 10_000n;
      const victimTxHash = "0x" + hashSuffix.repeat(32);
      return {
        wave: 1 as const,
        victimTxHash,
        targetBlock,
        replacementUuid: `${victimTxHash}:${targetBlock}`,
        edgeIds: ["e1", "e2"],
        amountInWeth: E18,
        profitToken: WETH,
        expectedGrossProfitRaw: gross,
        bribeMode: "coinbase-transfer" as const,
        maxPriorityFeePerGas: 0n,
        fastV3SweepSupported: true,
        preWethBalance: 1n,
        executeCalldataHex: buildExecuteCalldata(new Uint8Array([0x00])),
        sweepCalldataHex: buildExecuteCalldata(new Uint8Array([0x00])),
        expectedGrossProfitWeth: gross,
        expectedBaseGasCostWei: baseCost,
        coinbaseBidWei: bid,
        expectedNetProfitWei: gross - baseCost - bid,
        gasUsed,
        nextBaseFeePerGas: baseFee,
        evalMs: 12,
      };
    };

    // Sub-case A: targetBlock=104 < lastTargetBlock=105 dispatches both 104 and 105 with nonce 7.
    const resA = await exec.submitEvaluatedWave(mkWave(104, "a1"));
    assert.equal(resA.accepted, true);
    assert.deepEqual(sent.map((s) => s.blockNumber).sort((a, b) => a - b), [104, 105]);
    assert.equal(ethers.Transaction.from(sent[0]!.txs[1]!).nonce, 7);
    assert.equal(ethers.Transaction.from(sent[1]!.txs[1]!).nonce, 7);

    // Sub-case B: targetBlock=105 === lastTargetBlock=105 accepts primary 105 and skips 106 gracefully.
    sent.length = 0;
    const rejBefore = exec.rejectedCount;
    const resB = await exec.submitEvaluatedWave(mkWave(105, "b2"));
    assert.equal(resB.accepted, true);
    assert.equal(resB.targetBlock, 105);
    assert.deepEqual(sent.map((s) => s.blockNumber), [105]);
    assert.equal(exec.rejectedCount, rejBefore + 1);

    // Sub-case C1: inactive permit fails closed with 0 bundles sent.
    sent.length = 0;
    writePermit({ status: "pending" });
    await assert.rejects(() => exec.submitEvaluatedWave(mkWave(104, "c3")), /bounded-live:inactive/);
    assert.equal(sent.length, 0);

    // Sub-case C2: expired heartbeat fails closed with 0 bundles sent.
    writePermit({ validUntilMs: Date.now() - 1 });
    await assert.rejects(() => exec.submitEvaluatedWave(mkWave(104, "c4")), /bounded-live:expired/);
    assert.equal(sent.length, 0);

    // Sub-case C3: balance below minimumBalanceWei fails closed inside buildSignedBackrunTx with 0 bundles sent.
    writePermit();
    walletBalWei = 79_000_000_000_000_000n;
    await assert.rejects(() => exec.submitEvaluatedWave(mkWave(104, "c5")), /bounded-live:balance-limit/);
    assert.equal(sent.length, 0);

    // Sub-case D: executor-layer StandingGuard rejects unauthorized standing edge BEFORE reading nonce or signing.
    walletBalWei = 100_000_000_000_000_000n;
    let guardedNonceReads = 0;
    const guardedExec = new MevBlockerExecutor({
      transport,
      dryRun: false,
      allowLiveSubmission: true,
      signerPrivateKey: wallet.privateKey,
      executorAddress: EXECUTOR,
      creditLiveMarkerPath: MISSING_CREDIT_MARKER,
      resolveEdgeForStandingGuard: (id) =>
        id === "credit-edge"
          ? { leavesStandingPosition: true, slotKind: "lend" }
          : { leavesStandingPosition: false, slotKind: "swap" },
      getOwnerNonce: async () => {
        guardedNonceReads++;
        return 7;
      },
      getOwnerBalanceWei: async () => walletBalWei,
    });
    const blockedStanding = await guardedExec.submitEvaluatedWave({
      ...mkWave(104, "d6"),
      edgeIds: ["e1", "credit-edge"],
    });
    assert.equal(blockedStanding.accepted, false);
    assert.equal(blockedStanding.rejectedReason, "standing_position_unauthorized");
    assert.equal(guardedNonceReads, 0, "StandingGuard must reject before nonce fetch or signing");
    assert.equal(sent.length, 0);
  } finally {
    if (prevPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = prevPath;
    if (prevId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = prevId;
    rmSync(permitDir, { recursive: true, force: true });
  }
});

test("importReadyPackageToIsolatedDir auto-copies ../touch-bindings/edge-touch-bindings.ndjson.gz (0444); enforce mode requires env/receipt SHA while non-enforce loads sibling", async () => {
  const root = mkdtempSync(join(tmpdir(), "touch-bindings-iso-"));
  const shaHex = (buf: Buffer | string) => createHash("sha256").update(buf).digest("hex");
  const m = sqlSelectorModules.get("0x128acb08")!;
  assert(isEnabledSqlExecutionLeg(m));

  try {
    const tablesDir = join(root, "tables");
    const edgesDir = join(tablesDir, "edges");
    const touchBindingsDir = join(tablesDir, "touch-bindings");
    const isolatedReadyRoot = join(root, "run", "ready");
    mkdirSync(edgesDir, { recursive: true });
    mkdirSync(touchBindingsDir, { recursive: true });
    mkdirSync(isolatedReadyRoot, { recursive: true });

    const coords = ["1", "0x128acb08", POOL_A, null, null, WETH, null, USDC, null];
    const edgeKey = "candidate-edge:v1:" + shaHex(JSON.stringify(coords));
    const sqlEdge: SqlPriceEdge = {
      candidateInstanceKey: edgeKey,
      chainId: 1,
      selector: "0x128acb08",
      poolAddress: POOL_A,
      poolId: null,
      poolNamespace: null,
      tokenIn: WETH,
      tokenOut: USDC,
      tokenInId: null,
      tokenOutId: null,
      executionParamEvidence: {
        consensus: "uniform",
        definitionSha256: shaHex(JSON.stringify(m.definition)),
        txHash: "0x" + "12".repeat(32),
        callPath: "",
        innerSwapPath: null,
        recipes: compileSqlExecutionParamPlan(m.definition).recipes.map(({ index, requirements }) => ({
          index,
          missing: [],
          observed: requirements.flatMap((r) =>
            r.sources.some((s) => s.kind === "direction-asset")
              ? [{ key: r.key, kind: "direction-asset" as const, value: r.key === "descriptor.token0" ? USDC : WETH }]
              : [],
          ),
        })),
      },
    };
    const gzBytes = gzipSync(Buffer.from(JSON.stringify(sqlEdge) + "\n", "utf8"));
    const edgeSha256 = shaHex(gzBytes);
    writeFileSync(join(edgesDir, "candidate-instances.ndjson.gz"), gzBytes);

    const cutoffHash = "0x" + "ab".repeat(32);
    const manifestPath = join(edgesDir, "fixed-edge-manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        format: "ready-fixed-edges/v1",
        edgeSha256,
        cutoffHash,
        fromBlock: 100,
        toBlock: 105,
        rows: 1,
        edgeFile: "candidate-instances.ndjson.gz",
      }),
    );

    const sig = "function flashLoan(address,uint256,bytes)";
    const abi = new Interface([sig]);
    const sel = FunctionFragment.from(sig).selector;
    const providerAddr = "0x8888888888888888888888888888888888888888";
    const fundingPath = join(edgesDir, "funding.json");
    writeFileSync(
      fundingPath,
      JSON.stringify({
        format: "sql-live-funding/v1",
        chainId: 1,
        window: { fromBlock: 100, toBlock: 105, headHash: cutoffHash },
        sourceCoverage: {
          firstBlock: "100",
          lastBlock: "105",
          head: cutoffHash,
          transactions: "1",
          distinctTx: "1",
          activeHashes: "6",
          missingTraces: "0",
        },
        rows: [
          {
            offerKey: selectorAssetOfferKey(
              selectorFundingInstanceKey({
                chainId: 1,
                provider: providerAddr,
                asset: WETH,
                selector: sel,
                signature: sig,
              }),
              { address: WETH },
            ),
            provider: providerAddr,
            selector: sel,
            asset: WETH,
            input: abi.encodeFunctionData(sel, [WETH, 1, "0x"]),
            callback: FunctionFragment.from("function onMorphoFlashLoan(uint256,bytes)").selector,
            block_number: 105,
            block_hash: cutoffHash,
            tx_hash: "0x" + "bc".repeat(32),
            transaction_index: 0,
            trace_address: "",
            callback_path: "0",
            observations: 1,
          },
        ],
        failures: [],
      }),
    );
    await sealSqlLiveInput({
      manifest: manifestPath,
      funding: fundingPath,
      out: join(edgesDir, "sql-live-input.json"),
    });

    const writtenBindings = writeTouchBindingsTableAtomic({
      filePath: join(touchBindingsDir, "edge-touch-bindings.ndjson.gz"),
      sourceEdgesSha256: edgeSha256,
      fromBlock: 100,
      toBlock: 105,
      edges: [sqlEdge],
      touchesByEdgeKey: new Map([
        [
          edgeKey,
          [
            {
              poolAddress: POOL_B,
              poolId: null,
              activity: { on: ["call-target", "log-emitter"], assets: [] },
            },
          ],
        ],
      ]),
      resourceKeysByEdgeKey: new Map([[edgeKey, ["res:external:pool-b"]]]),
    });

    await assert.rejects(
      importReadyPackageToIsolatedDir({
        sourceReadyDir: edgesDir,
        targetReadyRoot: isolatedReadyRoot,
        subDirName: "bad-sha",
        touchBindingsSha256: "0".repeat(64),
      }),
      /SHA-256 mismatch/,
    );

    const imported = await importReadyPackageToIsolatedDir({
      sourceReadyDir: edgesDir,
      targetReadyRoot: isolatedReadyRoot,
      subDirName: "package",
    });
    const copiedPath = join(imported.readyDir, "edge-touch-bindings.ndjson.gz");
    assert.equal(statSync(copiedPath).mode & 0o777, 0o444);

    // Enforce mode with only a sibling file present (no env SHA, no receipt) MUST fail closed.
    assert.throws(
      () =>
        resolveVerifiedTouchBindingsFromEnvOrReceipt({
          env: { SEARCHER_READY_ROOT: isolatedReadyRoot },
          sqlInputPath: imported.inputPath,
          enforceTouchBindings: true,
          enforceSourceEdgesSha256: edgeSha256,
        }),
      /live \/ enforce mode requires verified SEARCHER_TOUCH_BINDINGS_PATH and SEARCHER_TOUCH_BINDINGS_SHA256/,
    );

    // Enforce mode with path-only env (no SHA) MUST also fail closed rather than self-certifying.
    assert.throws(
      () =>
        resolveVerifiedTouchBindingsFromEnvOrReceipt({
          env: { SEARCHER_READY_ROOT: isolatedReadyRoot, SEARCHER_TOUCH_BINDINGS_PATH: copiedPath },
          sqlInputPath: imported.inputPath,
          enforceTouchBindings: true,
          enforceSourceEdgesSha256: edgeSha256,
        }),
      /live \/ enforce mode requires verified SEARCHER_TOUCH_BINDINGS_PATH and SEARCHER_TOUCH_BINDINGS_SHA256/,
    );

    // Enforce mode with receipt lacking touchBindings MUST fail closed even when sibling file exists.
    const emptyReceiptPath = join(root, "receipt-no-bindings.json");
    writeFileSync(emptyReceiptPath, JSON.stringify({ schemaVersion: 1 }));
    assert.throws(
      () =>
        resolveVerifiedTouchBindingsFromEnvOrReceipt({
          env: { SEARCHER_READY_ROOT: isolatedReadyRoot },
          receiptPath: emptyReceiptPath,
          sqlInputPath: imported.inputPath,
          enforceTouchBindings: true,
          enforceSourceEdgesSha256: edgeSha256,
        }),
      /live \/ enforce mode requires verified SEARCHER_TOUCH_BINDINGS_PATH and SEARCHER_TOUCH_BINDINGS_SHA256/,
    );

    // Non-enforce (dry-run/replay) auto-discovers the sibling file inside SEARCHER_READY_ROOT.
    const loadedDryRun = resolveVerifiedTouchBindingsFromEnvOrReceipt({
      env: { SEARCHER_READY_ROOT: isolatedReadyRoot },
      sqlInputPath: imported.inputPath,
      enforceTouchBindings: false,
      enforceSourceEdgesSha256: edgeSha256,
    });
    assert(loadedDryRun, "non-enforce mode must load copied edge-touch-bindings.ndjson.gz inside SEARCHER_READY_ROOT");
    assert.equal(loadedDryRun.header.boundEdgeCount, 1);
    assert.equal(loadedDryRun.sqlExtraPoolTouches.get(edgeKey)?.[0]?.poolAddress, POOL_B);
    assert.deepEqual(loadedDryRun.sqlExtraResourceKeys.get(edgeKey), ["res:external:pool-b"]);

    // Enforce mode with receipt-pinned SHA succeeds.
    const pinnedReceiptPath = join(root, "receipt-with-bindings.json");
    writeFileSync(
      pinnedReceiptPath,
      JSON.stringify({
        schemaVersion: 1,
        touchBindings: {
          path: "tables/touch-bindings/edge-touch-bindings.ndjson.gz",
          sha256: writtenBindings.sha256,
        },
      }),
    );
    const loadedFromReceipt = resolveVerifiedTouchBindingsFromEnvOrReceipt({
      env: {},
      receiptPath: pinnedReceiptPath,
      sqlInputPath: imported.inputPath,
      enforceTouchBindings: true,
      enforceSourceEdgesSha256: edgeSha256,
    });
    assert(loadedFromReceipt, "enforce mode must load when receipt provides path and sha256");
    assert.equal(loadedFromReceipt.sha256, writtenBindings.sha256);

    // Enforce mode with env-pinned SHA succeeds.
    const loadedFromEnv = resolveVerifiedTouchBindingsFromEnvOrReceipt({
      env: {
        SEARCHER_TOUCH_BINDINGS_PATH: copiedPath,
        SEARCHER_TOUCH_BINDINGS_SHA256: writtenBindings.sha256,
      },
      sqlInputPath: imported.inputPath,
      enforceTouchBindings: true,
      enforceSourceEdgesSha256: edgeSha256,
    });
    assert(loadedFromEnv, "enforce mode must load when env provides path and sha256");
    assert.equal(loadedFromEnv.sha256, writtenBindings.sha256);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createBackrunVictimRuntime applies pricing synchronously via headerFor/publication with zero extra RTT, and applies pricing even if fallback header read fails + recovers head on retry", async () => {
  const hash100 = "0x" + "10".repeat(32);
  const hash101 = "0x" + "11".repeat(32);
  const hash102 = "0x" + "12".repeat(32);
  const parent100 = "0x" + "09".repeat(32);

  let headerAttempts = 0;
  let block100ShouldFailFirst = true;
  let block102AlwaysFail = false;

  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params: unknown[] };
      res.setHeader("content-type", "application/json");
      if (parsed.method === "eth_getBlockByHash") {
        headerAttempts++;
        const reqHash = String(parsed.params[0] ?? "").toLowerCase();
        if (reqHash === hash100 && block100ShouldFailFirst) {
          block100ShouldFailFirst = false;
          res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error: { code: -32000, message: "header not found" } }));
          return;
        }
        if (reqHash === hash102 && block102AlwaysFail) {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error: { code: -32000, message: "header unavailable" } }));
          return;
        }
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: {
              number: reqHash === hash100 ? "0x64" : "0x66",
              hash: reqHash,
              parentHash: parent100,
              timestamp: "0x67000000",
              baseFeePerGas: "0xbebc200", // 200_000_000n
              gasLimit: "0x1c9c380",
              gasUsed: "0xe4e1c0",
            },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: "0x" }));
    });
  });
  await new Promise<void>((resolveListen) => srv.listen(0, "127.0.0.1", resolveListen));
  srv.unref();
  const { port } = srv.address() as { port: number };
  const rpcUrl = `http://127.0.0.1:${port}`;

  let backrunRuntime: Awaited<ReturnType<typeof createBackrunVictimRuntime>> | undefined;
  try {
    const items = makeBaseGraphItems().slice(0, 2);
    const snap100 = testPublication(items, { number: 100, hash: hash100 });
    const snap101 = testPublication(items, { number: 101, hash: hash101 });
    const snap102 = testPublication(items, { number: 102, hash: hash102 });

    const headerMap = new Map<string, BlockScanObservedHeader>();
    const listeners = new Set<(s: BlockScanStateSnapshot, h?: BlockScanObservedHeader) => void>();
    const logs: string[] = [];
    const scheduler = new RethTransportScheduler({ capacity: 4, producerReserved: 1 });
    const mockRuntime = {
      sqlProducer: { trials: { ids: new Set<string>() }, flashTokens: [] as string[] },
      rethTransportScheduler: scheduler,
      enumerationMaxHops: 4,
      executionCore: createExecutionCore({
        dryRun: true, env: {}, rpcUrl, executor: EXECUTOR, owner: OWNER,
        executorCode: "0x", override: loadBotVmRuntimeCode(OWNER),
      }),
      latestPricingSnapshot: () => snap100,
      onPricingPublished: (fn: (s: BlockScanStateSnapshot, h?: BlockScanObservedHeader) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      headerFor: (h: string) => headerMap.get(h.toLowerCase()),
      strictRuntimeRoot: () => ({ resolveBlockTouchedStateKeys: () => [] }),
      openExecutionLegSession: () => ({
        source: { number: 100, hash: "0x" + "11".repeat(32), generation: 1 },
        executor: EXECUTOR,
        prepareEdges: async () => {},
        isPrepared: () => false,
        preparedCount: () => 0,
        preparedEdgeIds: () => [],
        sessionFor: () => undefined,
        close: async () => {},
      }),
      strictSessionFor: async () => ({
        fundingChoices: () => [],
        fundingLiquidityView: () => ({ borrowable: () => 0n, source: () => null }),
      }),
    } as unknown as Parameters<typeof createBackrunVictimRuntime>[0]["runtime"];
    const mockProvider = { getCode: async () => "0x" } as unknown as ethers.JsonRpcProvider;

    backrunRuntime = await createBackrunVictimRuntime({
      runtime: mockRuntime,
      provider: mockProvider,
      rpcUrl,
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      dryRun: true,
      log: (line) => logs.push(line),
    });

    // 1. Block 100 had no inline header and attempt #1 fails: pricing MUST already be applied,
    //    and head becomes consistent with block 100 after the single retry succeeds.
    assert.equal(backrunRuntime.graph.currentSourceBlock, 100, "pricing must apply immediately without waiting on header RPC");
    assert.equal(backrunRuntime.graph.quotedEdgeCount, 2);
    const readyHead = await backrunRuntime.ready();
    await backrunRuntime.settled();
    assert.equal(headerAttempts, 2, "fallback header read retries once on failure");
    assert.equal(readyHead.number, 100);
    assert.equal(readyHead.hash, hash100);
    assert.equal(readyHead.baseFeePerGas, 200_000_000n);
    assert.equal(backrunRuntime.currentHead()?.number, 100);

    // 2. Block 101 carries header via headerFor/publication: ZERO extra header RPC RTT and atomic update!
    const obs101: BlockScanObservedHeader = {
      number: 101,
      hash: hash101,
      parentHash: hash100,
      timestamp: 0x6700000c,
      baseFeePerGas: 300_000_000n,
      gasLimit: 30_000_000n,
      gasUsed: 15_000_000n,
      transactionHashes: [],
    };
    headerMap.set(hash101, obs101);
    for (const fn of listeners) fn(snap101, obs101);
    assert.equal(backrunRuntime.graph.currentSourceBlock, 101);
    assert.equal(backrunRuntime.currentHead()?.number, 101);
    assert.equal(backrunRuntime.currentHead()?.hash, hash101);
    assert.equal(backrunRuntime.currentHead()?.baseFeePerGas, 300_000_000n);
    assert.equal(headerAttempts, 2, "inline/cached header must perform zero extra RPCs");

    // 3. Block 102 has no inline header and BOTH initial read and retry fail:
    //    pricing MUST STILL be applied (never dropped!), head stays cleared until resolved.
    block102AlwaysFail = true;
    for (const fn of listeners) fn(snap102);
    assert.equal(backrunRuntime.graph.currentSourceBlock, 102, "pricing must still apply even when header reads fail");
    assert.equal(backrunRuntime.graph.quotedEdgeCount, 2);
    await backrunRuntime.settled();
    assert.equal(headerAttempts, 4, "must attempt once + one retry (2 calls)");
    assert.equal(backrunRuntime.currentHead(), undefined);
    assert(logs.some((l) => l.includes("header read failed after retry block=102")));
  } finally {
    await backrunRuntime?.shutdown();
    srv.closeAllConnections?.();
    await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
  }
});

function startMockWsServer(onFrame: (sendJson: (payload: unknown) => void, msg: Record<string, unknown>) => void) {
  const sockets = new Set<Duplex>();
  const server = createHttpServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  const encodeTextFrame = (text: string): Buffer => {
    const body = Buffer.from(text, "utf8");
    if (body.length < 126) {
      return Buffer.concat([Buffer.from([0x81, body.length]), body]);
    }
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81;
    hdr[1] = 126;
    hdr.writeUInt16BE(body.length, 2);
    return Buffer.concat([hdr, body]);
  };

  let activeSendJson: ((payload: unknown) => void) | undefined;
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    sockets.add(socket);
    const sendJson = (payload: unknown) => {
      if (!socket.destroyed) socket.write(encodeTextFrame(JSON.stringify(payload)));
    };
    activeSendJson = sendJson;
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f;
        const masked = (buf[1]! & 0x80) !== 0;
        let len = buf[1]! & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const need = off + (masked ? 4 : 0) + len;
        if (buf.length < need) return;
        const mask = masked ? buf.subarray(off, off + 4) : null;
        const dataStart = off + (masked ? 4 : 0);
        const payload = Buffer.from(buf.subarray(dataStart, dataStart + len));
        buf = buf.subarray(need);
        if (mask) {
          for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
        }
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x1) {
          const parsed = JSON.parse(payload.toString("utf8"));
          if (Array.isArray(parsed)) {
            onFrame(sendJson, { batch: parsed } as unknown as Record<string, unknown>);
          } else if (parsed && typeof parsed === "object") {
            onFrame(sendJson, parsed as Record<string, unknown>);
          }
        }
      }
    });
    socket.on("close", () => sockets.delete(socket));
  });

  return {
    async listen(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      assert(addr && typeof addr === "object");
      return `ws://127.0.0.1:${addr.port}`;
    },
    pushJson(payload: unknown): void {
      activeSendJson?.(payload);
    },
    async close(): Promise<void> {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("PublicMempool source normalizes and round-trips real signed Type 0/1/2/4 txs to exact same hash and raw bytes", async () => {
  const wallet = new ethers.Wallet("0x" + "2a".repeat(32));
  const delegateAddr = "0x9999999999999999999999999999999999999999";

  const rawType0Legacy = await wallet.signTransaction({
    type: 0,
    to: POOL_A,
    value: 1_000n,
    gasLimit: 65_000n,
    gasPrice: 2_000_000_000n,
    nonce: 0,
    data: "0x12345678",
  });
  const rawType0Eip155 = await wallet.signTransaction({
    type: 0,
    chainId: 1,
    to: POOL_A,
    value: 2_000n,
    gasLimit: 75_000n,
    gasPrice: 2_500_000_000n,
    nonce: 1,
    data: "0xabcdef01",
  });
  const rawType1 = await wallet.signTransaction({
    type: 1,
    chainId: 1,
    to: POOL_A,
    value: 0n,
    gasLimit: 90_000n,
    gasPrice: 3_000_000_000n,
    nonce: 2,
    data: "0x3593564c",
    accessList: [{ address: POOL_B, storageKeys: ["0x" + "00".repeat(31) + "05"] }],
  });
  const rawType2 = await wallet.signTransaction({
    type: 2,
    chainId: 1,
    to: POOL_A,
    value: 5_000n,
    gasLimit: 120_000n,
    maxFeePerGas: 4_000_000_000n,
    maxPriorityFeePerGas: 250_000_000n,
    nonce: 3,
    data: "0x3593564c11223344",
    accessList: [{ address: USDC, storageKeys: ["0x" + "00".repeat(31) + "01"] }],
  });
  const auth = await wallet.authorize({ address: delegateAddr, nonce: 0, chainId: 1 });
  const rawType4 = await wallet.signTransaction({
    type: 4,
    chainId: 1,
    to: wallet.address,
    value: 0n,
    gasLimit: 150_000n,
    maxFeePerGas: 5_000_000_000n,
    maxPriorityFeePerGas: 300_000_000n,
    nonce: 4,
    data: "0x3593564cdeadbeef",
    authorizationList: [auth],
  });

  const stripLeadingZeros = (hex: string) => {
    const clean = hex.replace(/^0x/i, "").replace(/^0+/, "");
    return clean.length === 0 ? "0x0" : `0x${clean}`;
  };

  for (const [label, signedRaw] of [
    ["type0-legacy", rawType0Legacy],
    ["type0-eip155", rawType0Eip155],
    ["type1-accesslist", rawType1],
    ["type2-eip1559", rawType2],
    ["type4-eip7702", rawType4],
  ] as const) {
    const parsed = ethers.Transaction.from(signedRaw);
    assert(parsed.hash && parsed.signature);
    const vHex =
      parsed.type === 0
        ? toHexQuantity(parsed.chainId ? Number(parsed.chainId) * 2 + 35 + parsed.signature.yParity : parsed.signature.v)
        : toHexQuantity(parsed.signature.yParity);
    const rpcWire: Record<string, unknown> = {
      hash: parsed.hash,
      from: wallet.address,
      to: parsed.to,
      input: parsed.data,
      value: toHexQuantity(parsed.value),
      gas: toHexQuantity(parsed.gasLimit),
      nonce: toHexQuantity(parsed.nonce),
      type: toHexQuantity(parsed.type ?? 0),
      ...(parsed.chainId ? { chainId: toHexQuantity(parsed.chainId) } : {}),
      ...(parsed.gasPrice != null ? { gasPrice: toHexQuantity(parsed.gasPrice) } : {}),
      ...(parsed.maxFeePerGas != null ? { maxFeePerGas: toHexQuantity(parsed.maxFeePerGas) } : {}),
      ...(parsed.maxPriorityFeePerGas != null
        ? { maxPriorityFeePerGas: toHexQuantity(parsed.maxPriorityFeePerGas) }
        : {}),
      ...(parsed.accessList?.length ? { accessList: parsed.accessList } : {}),
      ...(parsed.authorizationList?.length
        ? {
            authorizationList: parsed.authorizationList.map((a) => ({
              chainId: toHexQuantity(a.chainId),
              address: a.address,
              nonce: toHexQuantity(a.nonce),
              yParity: toHexQuantity(a.signature.yParity),
              r: stripLeadingZeros(a.signature.r),
              s: stripLeadingZeros(a.signature.s),
            })),
          }
        : {}),
      r: stripLeadingZeros(parsed.signature.r),
      s: stripLeadingZeros(parsed.signature.s),
      ...(parsed.type === 0 ? { v: vHex } : { yParity: toHexQuantity(parsed.signature.yParity), v: vHex }),
    };

    const normalized = normalizePublicPendingTx(rpcWire);
    assert(normalized, `${label}: normalizePublicPendingTx returned null`);
    assert.equal(normalized.source, "public-mempool");
    const reserialized = serializeBackrunTxToRawHex(normalized);
    assert.equal(reserialized, signedRaw.toLowerCase(), `${label}: raw bytes must round-trip identically`);
    assert.equal(ethers.keccak256(reserialized!).toLowerCase(), parsed.hash.toLowerCase(), `${label}: hash mismatch`);
  }
});

test("PublicMempoolAdmissionFilter admits/drops purely from shared touch/claim/intake/router data and tracks counters", async () => {
  const m = sqlSelectorModules.get("0x128acb08")!;
  assert(isEnabledSqlExecutionLeg(m));
  const poolDirect = "0x1111111111111111111111111111111111111111";
  const poolExtraTouch = "0x2222222222222222222222222222222222222222";
  const claimPair = "0x3333333333333333333333333333333333333333";
  const claimDep = "0x4444444444444444444444444444444444444444";
  const forceRouter = "0x5555555555555555555555555555555555555555";
  const unknownTarget = "0x9999999999999999999999999999999999999999";

  const sqlEdges: SqlPriceEdge[] = [
    {
      candidateInstanceKey: "edge:v3:1",
      chainId: 1,
      selector: "0x128acb08",
      poolAddress: poolDirect,
      poolId: null,
      poolNamespace: null,
      tokenIn: WETH,
      tokenOut: USDC,
      tokenInId: null,
      tokenOutId: null,
    },
    {
      candidateInstanceKey: "edge:v2:claim",
      chainId: 1,
      selector: "0x022c0d9f",
      poolAddress: claimPair,
      poolId: null,
      poolNamespace: null,
      tokenIn: WETH,
      tokenOut: DAI,
      tokenInId: null,
      tokenOutId: null,
    },
  ];

  const touchBindings = {
    quarantinedEdgeKeys: new Set<string>(),
    sqlExtraPoolTouches: new Map([
      ["edge:v3:1", [{ poolAddress: poolExtraTouch, poolId: null, activity: { on: ["call-target", "log-emitter"] as const, assets: [] } }]],
      [
        "edge:v2:claim",
        [
          { poolAddress: DAI, activity: { on: ["call-target", "log-emitter"] as const, assets: [] } },
          { poolAddress: claimDep, activity: { on: ["call-target", "log-emitter"] as const, assets: [] } },
        ],
      ],
    ]),
  } as any;

  const resolver = buildSqlPoolLegResolver({ edges: sqlEdges, touchBindings });
  const claimKey = claimInstanceKey({
    chainId: 1,
    selector: "0xbc25cf77",
    target: claimPair,
    poolNamespace: null,
    poolId: null,
    tokenOut: DAI,
  });
  const claimRegistry = await ClaimRegistry.build({
    claimInstances: [
      {
        claimInstanceKey: claimKey,
        familyId: "selector-native-0xbc25cf77",
        chainId: 1,
        selector: "0xbc25cf77",
        target: claimPair,
        poolNamespace: null,
        poolId: null,
        tokenOut: DAI,
        observations: 1,
        witnesses: [],
      },
    ],
    claimBindings: {
      [claimKey]: {
        claimInstanceKey: claimKey,
        selector: "0xbc25cf77",
        target: claimPair,
        tokenOut: DAI,
        programKey: "parameters:" + "a".repeat(64),
        programId: "v2-skim",
        programHash: "b".repeat(64),
        sideKey: "token0",
        otherTokens: [WETH],
        metadata: { reserveIndex: 0, programId: "v2-skim" },
        actionGroupKey: `v2-skim:${claimPair}`,
        anchorBlockHash: `0x${"1".repeat(64)}`,
      },
    },
    claimTouchBindings: new Map([
      [
        claimKey,
        {
          claimInstanceKey: claimKey,
          selector: "0xbc25cf77",
          target: claimPair,
          tokenOut: DAI,
          actionGroupKey: `v2-skim:${claimPair}`,
          touches: [{ poolAddress: claimDep, activity: { on: ["call-target", "log-emitter"] as const, assets: [] } }],
          resourceKeys: [`v2-skim:${claimPair}`, claimPair, claimDep],
          quarantined: false,
        },
      ],
    ]),
  });
  const filter = new PublicMempoolAdmissionFilter({
    poolLegResolver: resolver,
    claimRegistry,
    forceIncludeRouters: [forceRouter],
  });

  const canonicalIntake = PRODUCTION_STRICT_FAMILY_DECLARATIONS.canonicalIntakeTargets[0]!.toLowerCase();
  assert(filter.evaluate({ to: poolDirect }).admitted, "admits direct pool");
  assert(filter.evaluate({ to: poolExtraTouch }).admitted, "admits extra touch dep");
  assert(filter.evaluate({ to: claimPair }).admitted, "admits claim pair");
  assert(filter.evaluate({ to: claimDep }).admitted, "admits claim external dep");
  assert(filter.evaluate({ to: canonicalIntake }).admitted, "admits canonicalIntakeTarget");
  assert(filter.evaluate({ to: forceRouter }).admitted, "admits forceIncludeRouter");
  assert(
    filter.evaluate({
      to: unknownTarget,
      authorizationList: [
        { chainId: "0x1", address: poolExtraTouch, nonce: "0x0", yParity: "0x0", r: "0x1", s: "0x2" },
      ],
    }).admitted,
    "admits EIP-7702 delegate matching touch address",
  );
  assert.equal(filter.evaluate({ to: unknownTarget }).admitted, false, "drops unknown target");
  assert.equal(filter.evaluate({ to: null }).admitted, false, "drops contract creation");

  const mMetrics = filter.metrics();
  assert.equal(mMetrics.admittedCount, 7);
  assert.equal(mMetrics.admittedByDirectCount, 7);
  assert.equal(mMetrics.admittedByLearnedCount, 0);
  assert.equal(mMetrics.admittedByToCount, 6);
  assert.equal(mMetrics.admittedByDelegateCount, 1);
  assert.equal(mMetrics.droppedCount, 2);
  assert.equal(mMetrics.droppedUnmatchedAddressCount, 1);
  assert.equal(mMetrics.droppedNoTargetCount, 1);
});

test("IndirectCallerTracker learns callers from synthetic mined blocks, ignores failed/WETH-only txs, reloads persisted JSON, and enforces LRU eviction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "indirect-caller-test-"));
  const seedPath = join(dir, "indirect-callers-seed.json");
  const persistPath = join(dir, "learned-callers.json");

  const poolAddr = "0x1111111111111111111111111111111111111111";
  const claimDep = "0x2222222222222222222222222222222222222222";
  const seedCaller = "0xaaaa000000000000000000000000000000000001";
  const indirectA = "0xbbbb000000000000000000000000000000000002";
  const indirectEoa7702 = "0xcccc000000000000000000000000000000000003";
  const delegate7702 = "0xdddd000000000000000000000000000000000004";
  const wethOnlyCaller = "0xeeee000000000000000000000000000000000005";
  const revertedCaller = "0xffff000000000000000000000000000000000006";

  try {
    writeFileSync(
      seedPath,
      JSON.stringify({
        schemaVersion: 1,
        callers: [{ address: seedCaller, txCount: 4, lastBlock: 90 }],
      }),
      "utf8",
    );

    const tracker = new IndirectCallerTracker({
      triggerAddresses: [poolAddr, claimDep, WETH],
      directAddresses: [poolAddr, claimDep, WETH],
      maxEntries: 3,
      seedPath,
      persistPath,
    });
    assert.equal(tracker.seededCount, 1);
    assert.equal(tracker.has(seedCaller), true);
    // WETH is excluded from default nonTriggerLogEmitters
    assert.equal(tracker.triggerAddresses.has(WETH.toLowerCase()), false);

    // Block 100: learn indirectA (log on poolAddr) + indirectEoa7702 & delegate7702 (log on claimDep),
    // ignore wethOnlyCaller (only WETH log) and revertedCaller (status: 0).
    const hA = "0x" + "1a".repeat(32);
    const h7702 = "0x" + "2b".repeat(32);
    const hWeth = "0x" + "3c".repeat(32);
    const hRev = "0x" + "4d".repeat(32);

    const obs100 = tracker.observeCanonicalBlock({
      blockNumber: 100,
      logs: [
        { address: poolAddr, topics: [], transactionHash: hA },
        { address: claimDep, topics: [], transactionHash: h7702 },
        { address: WETH, topics: [], transactionHash: hWeth },
        { address: poolAddr, topics: [], transactionHash: hRev },
      ],
      txTargetsByHash: new Map([
        [hA, { to: indirectA }],
        [h7702, { to: indirectEoa7702, delegates: [delegate7702] }],
        [hWeth, { to: wethOnlyCaller }],
        [hRev, { to: revertedCaller, status: 0 }],
      ]),
    });

    assert.equal(obs100.matchedTxHashes, 3);
    assert.equal(obs100.recordedCallers, 3);
    assert.equal(tracker.has(indirectA), true);
    assert.equal(tracker.has(indirectEoa7702), true);
    assert.equal(tracker.has(delegate7702), true);
    assert.equal(tracker.has(wethOnlyCaller), false);
    assert.equal(tracker.has(revertedCaller), false);
    // LRU maxEntries = 3: inserting indirectA + indirectEoa7702 + delegate7702 evicted seedCaller!
    assert.equal(tracker.size, 3);
    assert.equal(tracker.has(seedCaller), false, "oldest seedCaller evicted at capacity=3");
    assert.equal(tracker.evictionCount, 1);

    // Block 101: refresh indirectA to MRU, then add a new caller -> evicts oldest (indirectEoa7702)
    const callerNew = "0x9999000000000000000000000000000000000007";
    const hA2 = "0x" + "5e".repeat(32);
    const hNew = "0x" + "6f".repeat(32);
    tracker.observeCanonicalBlock({
      blockNumber: 101,
      logs: [
        { address: poolAddr, topics: [], transactionHash: hA2 },
        { address: claimDep, topics: [], transactionHash: hNew },
      ],
      txTargetsByHash: new Map([
        [hA2, { to: indirectA }],
        [hNew, { to: callerNew }],
      ]),
    });
    assert.equal(tracker.size, 3);
    assert.equal(tracker.has(indirectA), true, "refreshed MRU entry survives eviction");
    assert.equal(tracker.get(indirectA)?.lastSeenBlock, 101);
    assert.equal(tracker.get(indirectA)?.hits, 2);
    assert.equal(tracker.has(indirectEoa7702), false, "oldest unrefreshed entry evicted");
    assert.equal(tracker.has(delegate7702), true);
    assert.equal(tracker.has(callerNew), true);
    assert.equal(tracker.evictionCount, 2);

    // Restart reload from persisted JSON (without seedPath to prove persistence alone restores state)
    const reloaded = new IndirectCallerTracker({
      triggerAddresses: [poolAddr, claimDep],
      directAddresses: [poolAddr, claimDep],
      maxEntries: 3,
      persistPath,
    });
    assert.equal(reloaded.size, 3);
    assert.equal(reloaded.has(indirectA), true);
    assert.equal(reloaded.get(indirectA)?.lastSeenBlock, 101);
    assert.equal(reloaded.get(indirectA)?.hits, 2);
    assert.equal(reloaded.has(delegate7702), true);
    assert.equal(reloaded.has(callerNew), true);
    assert.equal(reloaded.has(indirectEoa7702), false);

    // Admission filter tiering & metrics split: direct vs learned vs dropped
    const filter = new PublicMempoolAdmissionFilter({
      addresses: new Set([poolAddr, claimDep]),
      indirectCallerTracker: reloaded,
    });
    const unknownTarget = "0x7777000000000000000000000000000000000008";

    const dDirect = filter.evaluate({ to: poolAddr });
    assert.equal(dDirect.admitted, true);
    assert.equal(dDirect.tier, "direct");
    assert.equal(dDirect.reason, "to");

    const dDirectDel = filter.evaluate({
      to: unknownTarget,
      authorizationList: [{ chainId: "0x1", address: claimDep, nonce: "0x0", yParity: "0x0", r: "0x1", s: "0x2" }],
    });
    assert.equal(dDirectDel.admitted, true);
    assert.equal(dDirectDel.tier, "direct");
    assert.equal(dDirectDel.reason, "eip7702_delegate");

    const dLearned = filter.evaluate({ to: indirectA });
    assert.equal(dLearned.admitted, true);
    assert.equal(dLearned.tier, "learned");
    assert.equal(dLearned.reason, "learned_to");

    const dLearnedDel = filter.evaluate({
      to: unknownTarget,
      authorizationList: [{ chainId: "0x1", address: delegate7702, nonce: "0x0", yParity: "0x0", r: "0x1", s: "0x2" }],
    });
    assert.equal(dLearnedDel.admitted, true);
    assert.equal(dLearnedDel.tier, "learned");
    assert.equal(dLearnedDel.reason, "learned_eip7702_delegate");

    assert.equal(filter.evaluate({ to: unknownTarget }).admitted, false);
    assert.equal(filter.evaluate({ to: null }).admitted, false);

    const stats = filter.metrics();
    assert.equal(stats.admittedCount, 4);
    assert.equal(stats.admittedByDirectCount, 2);
    assert.equal(stats.admittedByLearnedCount, 2);
    assert.equal(stats.admittedByToCount, 2);
    assert.equal(stats.admittedByDelegateCount, 2);
    assert.equal(stats.droppedCount, 2);
    assert.equal(stats.learnedCallerCount, 3);

    // Verify end-to-end zero-RPC wiring from parseBlockScanObservedHeader + readBlockTouchedStateKeys onCanonicalBlockLogs
    const zeroRpcPool = "0x3333000000000000000000000000000000000009";
    const zeroRpcCaller = "0x8888000000000000000000000000000000000010";
    const zeroRpcTxHash = "0x" + "9a".repeat(32);
    const parentHash = "0x" + "01".repeat(32);
    const blockHash = "0x" + "02".repeat(32);
    const rawHeader = {
      number: "0x200",
      hash: blockHash,
      parentHash,
      timestamp: "0x" + (1767747672).toString(16),
      gasUsed: "0x1000",
      gasLimit: "0x2000",
      baseFeePerGas: "0x400",
      transactions: [
        {
          hash: zeroRpcTxHash,
          from: "0x" + "12".repeat(20),
          to: zeroRpcCaller,
          type: "0x2",
          transactionIndex: "0x0",
          chainId: "0x1",
          maxFeePerGas: "0x2",
          maxPriorityFeePerGas: "0x1",
        },
      ],
    };
    const parsedHeader = parseBlockScanObservedHeader(rawHeader, 0x200, 1n);
    const txTargets = observedBlockTxTargets(parsedHeader);
    assert(txTargets && txTargets.get(zeroRpcTxHash)?.to === zeroRpcCaller);

    const touchSet = buildPublicMempoolTouchAddressSet({
      canonicalIntakeTargets: [],
      forceIncludeRouters: [],
      additionalAddresses: [zeroRpcPool],
    });
    const blockTracker = new IndirectCallerTracker({
      triggerAddresses: touchSet.learnTriggerAddresses,
      directAddresses: touchSet.addresses,
    });
    const mockProvider: BlockTouchedProvider = {
      async getLogs() {
        return [{ address: zeroRpcPool, topics: [], data: "0x", blockHash, transactionHash: zeroRpcTxHash }];
      },
      async send() {
        return [];
      },
    };
    await readBlockTouchedStateKeys(
      mockProvider,
      0x200,
      ADDR.UNISWAP_V4_POOL_MANAGER,
      parsedHeader,
      undefined,
      undefined,
      {
        mode: "logs",
        onCanonicalBlockLogs: (ev) => {
          blockTracker.observeCanonicalBlock({
            blockNumber: ev.blockNumber,
            logs: ev.logs,
            txTargetsByHash: txTargets,
          });
        },
      },
    );
    assert.equal(blockTracker.has(zeroRpcCaller), true, "canonical block logs learned caller with zero extra RPC");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PublicMempoolWsCollector handles full-tx fallback to hash batching, dedupe, stale drops, and bounded drop-oldest queue", async () => {
  const wallet = new ethers.Wallet("0x" + "3b".repeat(32));
  const rawList: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < 6; i++) {
    const raw = await wallet.signTransaction({
      type: 2,
      chainId: 1,
      to: POOL_A,
      value: 0n,
      gasLimit: 80_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 100_000_000n,
      nonce: i,
      data: "0x3593564c00",
    });
    rawList.push(raw);
    hashes.push(ethers.keccak256(raw).toLowerCase());
  }

  const rpcByHash = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < rawList.length; i++) {
    const p = ethers.Transaction.from(rawList[i]!);
    rpcByHash.set(hashes[i]!, {
      hash: hashes[i]!,
      from: wallet.address,
      to: p.to,
      input: p.data,
      value: toHexQuantity(p.value),
      gas: toHexQuantity(p.gasLimit),
      nonce: toHexQuantity(p.nonce),
      type: "0x2",
      chainId: "0x1",
      maxFeePerGas: toHexQuantity(p.maxFeePerGas!),
      maxPriorityFeePerGas: toHexQuantity(p.maxPriorityFeePerGas!),
      r: p.signature!.r,
      s: p.signature!.s,
      yParity: toHexQuantity(p.signature!.yParity),
      // Mark index 0 as already mined!
      ...(i === 0 ? { blockNumber: "0x100" } : {}),
    });
  }

  const srv = startMockWsServer((sendJson, msg: any) => {
    if (msg.batch) {
      sendJson(
        msg.batch.map((req: any) => ({
          jsonrpc: "2.0",
          id: req.id,
          result:
            req.method === "eth_getTransactionByHash"
              ? rpcByHash.get(String(req.params[0]).toLowerCase()) ?? null
              : null,
        })),
      );
      return;
    }
    if (msg.method === "eth_subscribe") {
      if (msg.params?.[1] === true) {
        // Simulate node rejecting full-tx flag -> triggers hash-only fallback
        sendJson({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "invalid params" } });
      } else {
        sendJson({ jsonrpc: "2.0", id: msg.id, result: "0xsub_hashes" });
      }
    }
  });

  const wsUrl = await srv.listen();
  const filter = new PublicMempoolAdmissionFilter({
    canonicalIntakeTargets: [],
    forceIncludeRouters: [],
    additionalAddresses: [POOL_A],
  });
  const collector = new PublicMempoolWsCollector({
    wsUrl,
    admissionFilter: filter,
    maxDispatchQueueSize: 2,
    fetchBatchSize: 10,
    fetchBatchDelayMs: 5,
  });

  const delivered: BackrunPendingTxEvent[] = [];
  collector.onPendingTx((tx) => delivered.push(tx));

  try {
    await collector.start();
    assert.equal(collector.getSubscriptionId(), "0xsub_hashes");

    // Pre-mark nonce < 2 as already used on-chain so nonce 1 is dropped as stale.
    collector.pruneSenderNoncesBelow(wallet.address, 2n);

    // Pause dispatch while pushing batch so bounded drop-oldest queue (max=2) keeps newest 2 (nonces 4 and 5).
    collector.setDispatchPaused(true);
    for (const h of [hashes[0]!, hashes[1]!, hashes[2]!, hashes[2]!, hashes[3]!, hashes[4]!, hashes[5]!]) {
      srv.pushJson({
        jsonrpc: "2.0",
        method: "eth_subscription",
        params: { subscription: "0xsub_hashes", result: h },
      });
    }

    // Wait for batched eth_getTransactionByHash to finish
    await new Promise((r) => setTimeout(r, 80));
    collector.setDispatchPaused(false);
    await collector.flushDispatchQueue();

    assert.equal(delivered.length, 2);
    assert.deepEqual(
      delivered.map((d) => d.hash),
      [hashes[4]!, hashes[5]!],
      "bounded drop-oldest queue must retain the newest 2 admitted txs",
    );
    assert.equal(delivered[0]!.rawSignedTx, rawList[4]!.toLowerCase());
    assert.equal(collector.duplicateDropped, 1);
    assert.equal(collector.staleMinedDropped, 1);
    assert.equal(collector.staleNonceDropped, 1);
    assert.equal(collector.queueDroppedOldest, 2);
  } finally {
    await collector.stop();
    await srv.close();
  }
});

test("BuilderBundleExecutor enforces [victim, ours] ordering, revert protection, StandingGuard/permit fail-closed, and shadow fields", async () => {
  const prevPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevId = process.env.SEARCHER_LIVE_SESSION_ID;
  const permitDir = mkdtempSync(join(process.cwd(), ".builder-permit-test."));
  const permitPath = join(permitDir, "permit.json");
  const shadowPath = join(permitDir, "backrun-builder-shadow.jsonl");
  const ourWallet = new ethers.Wallet("0x" + "11".repeat(32));
  const victimWallet = new ethers.Wallet("0x" + "44".repeat(32));

  const victimRawSignedTx = await victimWallet.signTransaction({
    type: 2,
    chainId: 1,
    to: POOL_A,
    value: 0n,
    gasLimit: 100_000n,
    maxFeePerGas: 3_000_000_000n,
    maxPriorityFeePerGas: 100_000_000n,
    nonce: 10,
    data: "0x3593564c00",
  });
  const victimHash = ethers.keccak256(victimRawSignedTx).toLowerCase();

  const writePermit = (overrides: Record<string, unknown> = {}) => {
    const now = Date.now();
    writeFileSync(
      permitPath,
      JSON.stringify({
        schemaVersion: 1,
        runId: "test-builder-permit-1",
        mode: "backrun",
        profitMode: "positive-ev",
        wallet: ourWallet.address,
        executor: EXECUTOR,
        chainId: 1,
        status: "active",
        firstTargetBlock: 100,
        lastTargetBlock: 106,
        maxBlocks: 7,
        startedAtMs: now - 1_000,
        deadlineAtMs: now + 60_000,
        validUntilMs: now + 20_000,
        baselineBalanceWei: "100000000000000000",
        minimumBalanceWei: "80000000000000000",
        maxWalletWei: "200000000000000000",
        ...overrides,
      }),
      { mode: 0o600 },
    );
    chmodSync(permitPath, 0o600);
  };

  try {
    chmodSync(permitDir, 0o700);
    writePermit();
    process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
    process.env.SEARCHER_LIVE_SESSION_ID = "test-builder-permit-1";

    // Refuses live mode without allowLiveSubmission=true
    assert.throws(
      () => new BuilderBundleExecutor({ dryRun: false, signerPrivateKey: ourWallet.privateKey, executorAddress: EXECUTOR }),
      /allowLiveSubmission=true/,
    );

    const sentRequests: Array<{ builder: string; url: string; headers: Record<string, string>; body: any }> = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body ?? "{}"));
      const u = String(url);
      const builder = u.includes("flashbots") ? "flashbots" : u.includes("titan") ? "titan" : "beaverbuild";
      sentRequests.push({ builder, url: u, headers, body });
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: "0x" + "cc".repeat(32) } }),
        { status: 200 },
      );
    };

    const exec = new BuilderBundleExecutor({
      builderNames: "flashbots,titan,beaverbuild",
      fetch: mockFetch,
      dryRun: false,
      allowLiveSubmission: true,
      allowOurTxRevert: true,
      targetBlockSpan: 2,
      shadowLogPath: shadowPath,
      signerPrivateKey: ourWallet.privateKey,
      executorAddress: EXECUTOR,
      creditLiveMarkerPath: MISSING_CREDIT_MARKER,
      resolveEdgeForStandingGuard: (id) =>
        id === "credit-edge"
          ? { leavesStandingPosition: true, slotKind: "lend" }
          : { leavesStandingPosition: false, slotKind: "swap" },
      getOwnerNonce: async () => 12,
      getOwnerBalanceWei: async () => 100_000_000_000_000_000n,
    });

    const mkWave = (targetBlock: number, edgeIds = ["e1", "e2"]) => {
      const baseFee = 1_000_000_000n;
      const gasUsed = 250_000n;
      const baseCost = gasUsed * baseFee;
      const gross = 1_000_000_000_000_000n;
      const bid = ((gross - baseCost) * 9500n) / 10_000n;
      return {
        wave: 1 as const,
        victimTxHash: victimHash,
        targetBlock,
        replacementUuid: `${victimHash}:${targetBlock}`,
        edgeIds,
        amountInWeth: E18,
        profitToken: WETH,
        expectedGrossProfitRaw: gross,
        bribeMode: "coinbase-transfer" as const,
        maxPriorityFeePerGas: 0n,
        fastV3SweepSupported: true,
        preWethBalance: 1n,
        executeCalldataHex: buildExecuteCalldata(new Uint8Array([0x00])),
        sweepCalldataHex: buildExecuteCalldata(new Uint8Array([0x00])),
        expectedGrossProfitWeth: gross,
        expectedBaseGasCostWei: baseCost,
        coinbaseBidWei: bid,
        expectedNetProfitWei: gross - baseCost - bid,
        gasUsed,
        nextBaseFeePerGas: baseFee,
        evalMs: 15,
      };
    };

    // 1. Refuses missing victimRawSignedTx
    const noVictim = await exec.submitEvaluatedWave(mkWave(103));
    assert.equal(noVictim.accepted, false);
    assert.equal(noVictim.rejectedReason, "missing_victim_raw_tx");
    assert.equal(sentRequests.length, 0);

    // 2. Refuses mismatched victimRawSignedTx
    const wrongHash = await exec.submitEvaluatedWave({ ...mkWave(103), victimTxHash: "0x" + "aa".repeat(32) }, victimRawSignedTx);
    assert.equal(wrongHash.accepted, false);
    assert.equal(wrongHash.rejectedReason, "victim_raw_tx_hash_mismatch");
    assert.equal(sentRequests.length, 0);

    // 3. StandingGuard rejects unauthorized credit edge before signing
    const standingBlocked = await exec.submitEvaluatedWave(mkWave(103, ["e1", "credit-edge"]), victimRawSignedTx);
    assert.equal(standingBlocked.accepted, false);
    assert.equal(standingBlocked.rejectedReason, "standing_position_unauthorized");
    assert.equal(sentRequests.length, 0);

    // 4. Valid live submission fans out to all 3 builders with [victimRawSignedTx, ourSignedBackrunTx],
    //    Flashbots auth header, and revertingTxHashes containing ONLY our tx (never victim!).
    const okRes = await exec.submitEvaluatedWave(mkWave(103), victimRawSignedTx);
    assert.equal(okRes.accepted, true);
    assert.equal(sentRequests.length, 6, "3 builders x 2 target blocks (103, 104)");
    for (const r of sentRequests) {
      const bundleParam = r.body.params[0];
      assert.equal(bundleParam.txs.length, 2);
      assert.equal(bundleParam.txs[0], victimRawSignedTx, "txs[0] must be victim");
      const ourSignedTx = bundleParam.txs[1];
      const ourTxHash = ethers.keccak256(ourSignedTx).toLowerCase();
      assert.equal(ethers.Transaction.from(ourSignedTx).nonce, 12);
      assert.deepEqual(bundleParam.revertingTxHashes, [ourTxHash], "only our tx may be in revertingTxHashes");
      assert(!bundleParam.revertingTxHashes.includes(victimHash));
      if (r.builder === "flashbots") {
        assert(r.headers["X-Flashbots-Signature"]?.startsWith(`${ourWallet.address}:`));
      } else {
        assert.equal(r.headers["X-Flashbots-Signature"], undefined);
      }
    }

    // Check shadow log fields + compatibility with --shadow-log parser
    const shadowLines = readFileSync(shadowPath, "utf8").trim().split("\n");
    assert.equal(shadowLines.length, 2);
    const parsedShadow = JSON.parse(shadowLines[0]!) as Record<string, unknown>;
    assert.equal(parsedShadow.channel, "builder");
    assert.equal(parsedShadow.txCount, 2);
    assert.deepEqual(parsedShadow.builders, ["flashbots", "titan", "beaverbuild"]);
    const groups = parseShadowSubmissionGroups(shadowPath);
    assert.equal(groups.length, 1);
    assert.equal(groups[0]!.victimTxHash, victimHash);
    assert.equal(groups[0]!.submissionCount, 2);

    // 5. Permit failure fails closed with zero HTTP calls
    sentRequests.length = 0;
    writePermit({ status: "pending" });
    await assert.rejects(() => exec.submitEvaluatedWave(mkWave(103), victimRawSignedTx), /bounded-live:inactive/);
    assert.equal(sentRequests.length, 0);

    // 6. Verify revert safety helper rejects victim hash in revertingTxHashes or wrong order
    const { payload } = buildSafeBuilderBundlePayload({
      victimTxHash: victimHash,
      victimRawSignedTx,
      signedBackrunRawTx: victimRawSignedTx.replace(/00$/, "00") === victimRawSignedTx
        ? await ourWallet.signTransaction({ type: 2, chainId: 1, to: EXECUTOR, nonce: 99, gasLimit: 50_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 100_000_000n, data: "0x" })
        : victimRawSignedTx,
      targetBlock: 103,
      allowOurTxRevert: false,
    });
    assert.equal(payload.revertingTxHashes, undefined);
    assert.throws(
      () => assertBuilderBundleRevertSafe({ ...payload, revertingTxHashes: [victimHash] }, victimHash, ethers.keccak256(payload.txs[1]!)),
      /victim tx must NEVER be in revertingTxHashes/,
    );
  } finally {
    if (prevPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = prevPath;
    if (prevId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = prevId;
    rmSync(permitDir, { recursive: true, force: true });
  }
});

test("PublicMempool trigger config parsing and per-source wave routing isolate MEV Blocker vs Public Mempool", async () => {
  assert.deepEqual(parseBackrunTriggerConfig(undefined), { mode: "off", mevBlocker: false, publicMempool: false, builderStateStream: false, servo: false, mevShare: false });
  assert.deepEqual(parseBackrunTriggerConfig("off"), { mode: "off", mevBlocker: false, publicMempool: false, builderStateStream: false, servo: false, mevShare: false });
  assert.deepEqual(parseBackrunTriggerConfig("mev-blocker"), { mode: "mev-blocker", mevBlocker: true, publicMempool: false, builderStateStream: false, servo: false, mevShare: false });
  assert.deepEqual(parseBackrunTriggerConfig("public-mempool"), { mode: "public-mempool", mevBlocker: false, publicMempool: true, builderStateStream: false, servo: false, mevShare: false });
  assert.deepEqual(parseBackrunTriggerConfig("servo"), { mode: "servo", mevBlocker: false, publicMempool: false, builderStateStream: false, servo: true, mevShare: false });
  assert.deepEqual(parseBackrunTriggerConfig("mev-blocker,public-mempool"), {
    mode: "mev-blocker,public-mempool",
    mevBlocker: true,
    publicMempool: true,
    builderStateStream: false,
    servo: false,
    mevShare: false,
  });
  assert.deepEqual(parseBackrunTriggerConfig("public-mempool, mev-blocker"), {
    mode: "mev-blocker,public-mempool",
    mevBlocker: true,
    publicMempool: true,
    builderStateStream: false,
    servo: false,
    mevShare: false,
  });
  assert.throws(() => parseBackrunTriggerConfig("ofa"), /SEARCHER_BACKRUN_TRIGGER/);
  assert.throws(() => parseBackrunTriggerConfig("mev-blocker,mev-blocker"), /duplicate/);

  const settings = parsePublicMempoolTriggerEnv({
    env: {
      SEARCHER_PUBLIC_MEMPOOL_CONCURRENCY: "4",
      SEARCHER_PUBLIC_MEMPOOL_QUEUE_SIZE: "128",
      SEARCHER_PUBLIC_MEMPOOL_BUILDERS: "flashbots,titan",
      SEARCHER_BACKRUN_SHADOW_LOG: "/tmp/run-1/backrun-shadow.jsonl",
    },
    rpcUrl: "https://node.example.invalid/v2/key",
    cwd: "/tmp/app",
  });
  assert.equal(settings.wsUrl, "wss://node.example.invalid/v2/key");
  assert.equal(settings.concurrency, 4);
  assert.equal(settings.queueSize, 128);
  assert.deepEqual(settings.builders.map((b) => b.name), ["flashbots", "titan"]);
  assert.equal(settings.shadowLogPath, "/tmp/run-1/backrun-builder-shadow.jsonl");
  assert.throws(() => resolveConfiguredBuilderEndpoints("unknown-builder"), /unknown builder endpoint/);

  // Routing by source: MEV Blocker -> mevBlockerExecutor only; public-mempool -> builderExecutor only
  const mevRouted: string[] = [];
  const builderRouted: Array<{ victim: string; raw?: string }> = [];
  const mevExec = {
    async submitEvaluatedWave(w: { victimTxHash: string }) {
      mevRouted.push(w.victimTxHash);
      return { mode: "dry-run" as const, accepted: true, replacementUuid: w.victimTxHash, targetBlock: 100 };
    },
  };
  const bExec = {
    async submitEvaluatedWave(w: { victimTxHash: string }, raw?: string) {
      builderRouted.push({ victim: w.victimTxHash, raw });
      return { channel: "builder" as const, mode: "dry-run" as const, accepted: true, replacementUuid: w.victimTxHash, targetBlock: 100 };
    },
  };

  const baseTx: BackrunPendingTxEvent = {
    source: "mev-blocker",
    receivedAtMs: Date.now(),
    hash: "0x" + "11".repeat(32),
    from: VICTIM_FROM,
    to: POOL_A,
    data: "0x3593564c",
    value: "0x0",
    gas: "0x50000",
    nonce: "0x1",
  };
  const dummyWave = {
    wave: 1 as const,
    victimTxHash: baseTx.hash,
    targetBlock: 100,
    replacementUuid: `${baseTx.hash}:100`,
    edgeIds: ["e1"],
    amountInWeth: E18,
    executeCalldataHex: "0x",
    sweepCalldataHex: "0x",
    expectedGrossProfitWeth: 10n,
    expectedBaseGasCostWei: 1n,
    coinbaseBidWei: 5n,
    expectedNetProfitWei: 4n,
    gasUsed: 10n,
    nextBaseFeePerGas: 1n,
    evalMs: 1,
  };

  await routeBackrunWaveBySource({ tx: baseTx, wave: dummyWave, mevBlockerExecutor: mevExec as any, builderExecutor: bExec as any });
  assert.deepEqual(mevRouted, [baseTx.hash]);
  assert.deepEqual(builderRouted, []);

  await routeBackrunWaveBySource({
    tx: { ...baseTx, source: "public-mempool", rawSignedTx: "0x02deadbeef" },
    wave: dummyWave,
    mevBlockerExecutor: mevExec as any,
    builderExecutor: bExec as any,
  });
  assert.deepEqual(mevRouted, [baseTx.hash]);
  assert.deepEqual(builderRouted, [{ victim: baseTx.hash, raw: "0x02deadbeef" }]);

  // Multi-tx / unmined chained prior nonce or wrong source must NOT route to 2-tx public builder channel
  await routeBackrunWaveBySource({
    tx: { ...baseTx, source: "public-mempool", rawSignedTx: "0x02deadbeef" },
    wave: { ...dummyWave, chainedPriorNonce: 0n },
    mevBlockerExecutor: mevExec as any,
    builderExecutor: bExec as any,
  });
  await routeBackrunWaveBySource({
    tx: { ...baseTx, source: "public-mempool", rawSignedTx: "0x02deadbeef" },
    wave: { ...dummyWave, prefixTxCount: 2 },
    mevBlockerExecutor: mevExec as any,
    builderExecutor: bExec as any,
  });
  await routeBackrunWaveBySource({
    tx: { ...baseTx, source: "public-mempool", rawSignedTx: "0x02deadbeef" },
    wave: { ...dummyWave, victimSource: "mev-blocker" },
    mevBlockerExecutor: mevExec as any,
    builderExecutor: bExec as any,
  });
  assert.equal(builderRouted.length, 1);
});

test("Commit 1: N=100 preserves N+1/N+2 bundles, same-height reorg cancels old parentHash + Bombora + state-stream, and pinned ownerState deduplicates RPCs", async () => {
  const wallet = new ethers.Wallet("0x" + "44".repeat(32));
  const victimSigner = new ethers.Wallet("0x" + "55".repeat(32));
  const victimRaw = await victimSigner.signTransaction({
    to: POOL_A,
    data: "0x3593564c",
    value: 0n,
    nonce: 7,
    chainId: 1,
    type: 2,
    gasLimit: 120_000n,
    maxFeePerGas: 30_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
  });
  const victimHash = ethers.keccak256(victimRaw).toLowerCase();
  const ourRaw100 = await wallet.signTransaction({
    to: EXECUTOR,
    data: "0x1234",
    value: 0n,
    nonce: 1,
    chainId: 1,
    type: 2,
    gasLimit: 200_000n,
    maxFeePerGas: 20_000_000_000n,
    maxPriorityFeePerGas: 0n,
  });

  let currentHead: { number: number; hash: string } | undefined = {
    number: 99,
    hash: "0x" + "99".repeat(32),
  };
  const cancelCalls: Array<{ builder: string; uuid: string }> = [];
  const builders = resolveConfiguredBuilderEndpoints("bombora,titan,quasar");
  const exec = new BuilderBundleExecutor({
    builders,
    dryRun: false,
    allowLiveSubmission: true,
    signerPrivateKey: wallet.privateKey,
    executorAddress: EXECUTOR,
    minNetProfitWei: 1_000_000_000_000n,
    getCurrentHead: () => currentHead,
    boundedSession: {
      assertActive() {},
    } as any,
    transport: {
      async sendToBuilder(b) {
        return { builder: b.name, accepted: true, bundleHash: "0x" + "ab".repeat(32) };
      },
      async cancelAtBuilder(b, uuid) {
        cancelCalls.push({ builder: b.name, uuid });
        return true;
      },
    },
  });

  // 1. Submit target 100 on head 99
  const sub100 = await exec.submitBackrun({
    victimTxHash: victimHash,
    victimRawSignedTx: victimRaw,
    signedBackrunRawTx: ourRaw100,
    targetBlock: 100,
    originHeadNumber: 99,
    parentBlockHash: "0x" + "99".repeat(32),
    replacementUuid: `${victimHash}:100`,
    expectedGrossProfitWeth: 20_000_000_000_000_000n,
    expectedBaseGasCostWei: 100_000_000_000_000n,
    coinbaseBidWei: 15_000_000_000_000_000n,
    expectedNetProfitWei: 4_900_000_000_000_000n,
    gasUsed: 200_000n,
    edgeIds: [],
    amountInWeth: E18,
    wave: 1,
    evalMs: 5,
  });
  assert.equal(sub100.accepted, true);

  // 2. Head advances to (100, hashA), and before 500ms cleanup fires, bundles for 101 & 102 are submitted!
  const hash100A = "0x" + "a0".repeat(32);
  currentHead = { number: 100, hash: hash100A };
  const sub101 = await exec.submitBackrun({
    victimTxHash: victimHash,
    victimRawSignedTx: victimRaw,
    signedBackrunRawTx: ourRaw100,
    targetBlock: 101,
    originHeadNumber: 100,
    parentBlockHash: hash100A,
    replacementUuid: `${victimHash}:101`,
    expectedGrossProfitWeth: 20_000_000_000_000_000n,
    expectedBaseGasCostWei: 100_000_000_000_000n,
    coinbaseBidWei: 15_000_000_000_000_000n,
    expectedNetProfitWei: 4_900_000_000_000_000n,
    gasUsed: 200_000n,
    edgeIds: [],
    amountInWeth: E18,
    wave: 1,
    evalMs: 5,
  });
  const sub102 = await exec.submitBackrun({
    victimTxHash: victimHash,
    victimRawSignedTx: victimRaw,
    signedBackrunRawTx: ourRaw100,
    targetBlock: 102,
    originHeadNumber: 100,
    parentBlockHash: hash100A,
    replacementUuid: `${victimHash}:102`,
    expectedGrossProfitWeth: 20_000_000_000_000_000n,
    expectedBaseGasCostWei: 100_000_000_000_000n,
    coinbaseBidWei: 14_000_000_000_000_000n,
    expectedNetProfitWei: 5_900_000_000_000_000n,
    gasUsed: 200_000n,
    edgeIds: [],
    amountInWeth: E18,
    wave: 1,
    evalMs: 5,
  });
  assert.equal(sub101.accepted, true);
  assert.equal(sub102.accepted, true);

  // Passing head=100 MUST ONLY cancel target<=100, preserving 101 and 102, and Bombora MUST be included in cancel targets!
  const evictedAt100 = await exec.cancelExpiredBundles(100, hash100A);
  assert.equal(evictedAt100, 1);
  const expectedWireUuid100 = encodeBuilderWireReplacementUuid(`${victimHash}:100`, "public-a");
  assert.match(
    expectedWireUuid100,
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.deepEqual(
    cancelCalls.map((c) => `${c.builder}:${c.uuid}`),
    [`bombora:${expectedWireUuid100}`, `titan:${expectedWireUuid100}`],
  );
  assert.equal(exec.expiredEvictedCount, 1);
  assert.equal(exec.cancelRequestedCount, 2);
  assert.equal(exec.cancelConfirmedCount, 2);

  // 3. Same-height reorg at 100 (hash100A -> hash100B): must cancel 101 & 102 and block stale parentHash sends!
  cancelCalls.length = 0;
  const hash100B = "0x" + "b0".repeat(32);
  currentHead = { number: 100, hash: hash100B };
  const staleReject = await exec.submitBackrun({
    victimTxHash: victimHash,
    victimRawSignedTx: victimRaw,
    signedBackrunRawTx: ourRaw100,
    targetBlock: 101,
    originHeadNumber: 100,
    parentBlockHash: hash100A,
    replacementUuid: `${victimHash}:101`,
    expectedGrossProfitWeth: 20_000_000_000_000_000n,
    expectedBaseGasCostWei: 100_000_000_000_000n,
    coinbaseBidWei: 16_000_000_000_000_000n,
    expectedNetProfitWei: 3_900_000_000_000_000n,
    gasUsed: 200_000n,
    edgeIds: [],
    amountInWeth: E18,
    wave: 2,
    evalMs: 5,
  });
  assert.equal(staleReject.accepted, false);
  assert.equal(staleReject.rejectedReason, "stale_parent_block_hash");

  const reorgEvicted = await exec.cancelExpiredBundles(100, hash100B);
  assert.equal(reorgEvicted, 2);
  assert.equal(cancelCalls.length, 4); // bombora + titan for 101 and 102

  // 4. Head disappearance (`undefined`) blocks submission pre-send
  currentHead = undefined;
  const noHeadReject = await exec.submitBackrun({
    victimTxHash: victimHash,
    victimRawSignedTx: victimRaw,
    signedBackrunRawTx: ourRaw100,
    targetBlock: 101,
    originHeadNumber: 100,
    parentBlockHash: hash100B,
    replacementUuid: `${victimHash}:101`,
    expectedGrossProfitWeth: 20_000_000_000_000_000n,
    expectedBaseGasCostWei: 100_000_000_000_000n,
    coinbaseBidWei: 16_000_000_000_000_000n,
    expectedNetProfitWei: 3_900_000_000_000_000n,
    gasUsed: 200_000n,
    edgeIds: [],
    amountInWeth: E18,
    wave: 1,
    evalMs: 5,
  });
  assert.equal(noHeadReject.accepted, false);
  assert.equal(noHeadReject.rejectedReason, "missing_canonical_head");

  // 5. PinnedOwnerStateReader deduplicates concurrent in-flight RPCs per headHash
  let rpcCalls = 0;
  const reader = createPinnedOwnerStateReader({
    provider: {
      async send(method: string) {
        rpcCalls++;
        await new Promise((r) => setTimeout(r, 10));
        return method === "eth_getBalance" ? "0xde0b6b3a7640000" : "0x2a";
      },
    },
    ownerAddress: wallet.address,
    getCurrentHead: () => ({
      number: 100,
      hash: hash100B,
      parentHash: "0x" + "99".repeat(32),
      timestamp: 1000,
      baseFeePerGas: 1n,
      gasLimit: 30_000_000n,
      gasUsed: 15_000_000n,
    }),
  });
  const [s1, s2, s3] = await Promise.all([reader.read(hash100B), reader.read(hash100B), reader.read()]);
  assert.equal(rpcCalls, 2); // exactly 1 eth_getBalance + 1 eth_getTransactionCount!
  assert.equal(s1.nonce, 42);
  assert.equal(s1, s2);
  assert.equal(s2, s3);
});

test("BackrunOverlayGraph permits Curve multi-coin LP add_liquidity -> remove_liquidity_one_coin while blocking same-pool swap-swap and swap-mint collisions", () => {
  const curvePool = "0xa1f8a6807c402e4a15ef4eba36528a3fed24e577";
  const curveLp = "0xf43211935c781d5ca1a41d2041f397b8a7366c7a";
  const frxEth = "0x5e8422345238f34275888049021821e8e08caa1f";
  const E18 = 10n ** 18n;

  const graph = new BackrunOverlayGraph();
  const pub = testPublication([
    // Curve multi-coin LP pool: add_liquidity (0x0b4c7e4d), remove_liquidity_one_coin (0x1a4d01d2), plus exchange (0x3df02124)
    {
      edge: { edgeId: "curve-mint-weth", selector: "0x0b4c7e4d", poolAddress: curvePool, instanceKey: curvePool, tokenIn: WETH, tokenOut: curveLp, leavesStandingPosition: false },
      quote: { amountIn: E18, amountOut: E18 },
    },
    {
      edge: { edgeId: "curve-mint-frx", selector: "0x0b4c7e4d", poolAddress: curvePool, instanceKey: curvePool, tokenIn: frxEth, tokenOut: curveLp, leavesStandingPosition: false },
      quote: { amountIn: E18, amountOut: E18 },
    },
    {
      edge: { edgeId: "curve-burn-frx", selector: "0x1a4d01d2", poolAddress: curvePool, instanceKey: curvePool, tokenIn: curveLp, tokenOut: frxEth, leavesStandingPosition: false },
      quote: { amountIn: E18, amountOut: (E18 * 102n) / 100n },
    },
    {
      edge: { edgeId: "curve-burn-weth", selector: "0x1a4d01d2", poolAddress: curvePool, instanceKey: curvePool, tokenIn: curveLp, tokenOut: WETH, leavesStandingPosition: false },
      quote: { amountIn: E18, amountOut: E18 },
    },
    {
      edge: { edgeId: "curve-swap-frx-weth", selector: "0x3df02124", poolAddress: curvePool, instanceKey: curvePool, tokenIn: frxEth, tokenOut: WETH, leavesStandingPosition: false },
      quote: { amountIn: E18, amountOut: (E18 * 110n) / 100n },
    },
    // External pool B closing frxEth -> WETH
    {
      edge: { edgeId: "ext-frx-weth", selector: "0x128acb08", poolAddress: POOL_B, instanceKey: POOL_B, tokenIn: frxEth, tokenOut: WETH, leavesStandingPosition: false },
      quote: { amountIn: E18, amountOut: (E18 * 99n) / 100n },
    },
  ]);
  graph.applyPricing(pub);

  // Victim improves external pool B (frxEth -> WETH) to 1.03, making WETH -> curveLp -> frxEth -> WETH profitable (+5%)
  const res = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "ext-frx-weth", amountIn: E18, amountOut: (E18 * 103n) / 100n }],
    { maxHops: 4, minSpreadBps: 10 },
  );
  const paths = res.candidates.map((c) => c.edgeIds.join("->"));
  assert(
    paths.includes("curve-mint-weth->curve-burn-frx->ext-frx-weth"),
    `expected mint->burn->ext cycle, got: ${JSON.stringify(paths)}`,
  );
  // Swap on the same Curve pool MUST NOT combine with mint or burn on that Curve pool
  assert(
    !paths.some((p) => p.includes("curve-swap-frx-weth") && (p.includes("curve-mint-") || p.includes("curve-burn-"))),
    `must block swap+mint/burn on same pool, got: ${JSON.stringify(paths)}`,
  );
  // Related edge expansion on physical pool must still cover all mint, burn, and swap edges
  const expanded = graph.expandRelatedEdgeIds(["curve-mint-weth"]);
  assert(expanded.has("curve-burn-frx"));
  assert(expanded.has("curve-swap-frx-weth"));
});

test("VictimOverlayEvaluator defaults to 9900 bps (99%) bribe and safely caps thin +EV deals at distributable - minNetProfitWei", async () => {
  const E18 = 10n ** 18n;
  const graph = new BackrunOverlayGraph();
  const pub = testPublication([
    {
      edge: { edgeId: "e-a-weth-usdc", selector: "0x128acb08", poolAddress: POOL_A, instanceKey: POOL_A, tokenIn: WETH, tokenOut: USDC, leavesStandingPosition: false },
      quote: { amountIn: E18, amountOut: 3000n * 10n ** 6n },
    },
    {
      edge: { edgeId: "e-b-usdc-weth", selector: "0x128acb08", poolAddress: POOL_B, instanceKey: POOL_B, tokenIn: USDC, tokenOut: WETH, leavesStandingPosition: false },
      quote: { amountIn: 3000n * 10n ** 6n, amountOut: (E18 * 102n) / 100n },
    },
  ]);
  graph.applyPricing(pub);

  const runCase = async (grossWei: bigint, expectedBidWei: bigint) => {
    const baseFee = 100_000_000n; // 0.1 gwei
    const coarseGas = 180_000n;
    const finalGas = 195_000n;
    const head = { ...SAMPLE_HEAD, baseFeePerGas: baseFee };
    const v3DummyCode = "0x6000" + BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX + BOTVM_V3_FAST_OPCODES_MAGIC_HEX;
    const validExec = buildExecuteCalldata(new Uint8Array([0x01, 0x22]));
    let simCall = 0;
    const rpc: BackrunRpcTransport = {
      async postSingle(req) {
        simCall++;
        if (simCall === 1) {
          // Round 3a coarse solver batch
          return {
            id: req.id,
            result: [
              {
                calls: [
                  {
                    status: "0x1",
                    returnData: encodeMockSolverBatchResults([
                      { ok: true, gasUsed: coarseGas, preBal: 500n, postBal: 500n + grossWei },
                      { ok: false, gasUsed: 120_000n, preBal: 500n, postBal: 500n },
                    ]),
                  },
                ],
              },
            ],
          };
        }
        // Round 3b final verification
        const preOwner = 10_000n * 10n ** 18n;
        const pack = (x: bigint) => x.toString(16).padStart(64, "0");
        return {
          id: req.id,
          result: [
            {
              calls: [
                { status: "0x1", returnData: "0x" + pack(preOwner) + pack(0n) },
                { status: "0x1", gasUsed: "0x" + finalGas.toString(16), returnData: "0x" },
                { status: "0x1", returnData: "0x" + pack(preOwner + (grossWei - expectedBidWei) - finalGas * baseFee) + pack(expectedBidWei) },
              ],
            },
          ],
        };
      },
      async postBatch(reqs) {
        return reqs.map((req) => ({ id: req.id, result: "0x0" }));
      },
    };
    const compiler: BackrunRouteCompiler = {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executorRuntimeCode: v3DummyCode,
      preferRawEntry: true,
      compileQuoteProbeItem: () => null,
      compileCycleExecution: ({ edgeIds }) => ({
        executeCalldataHex: validExec,
        profitToken: ADDR.WETH,
        rotatedEdgeIds: edgeIds,
      }),
    };
    const evaluator = newEvaluator({
      rpc,
      graph,
      routeCompiler: compiler,
      coarseGridWeth: [10n ** 17n, 10n ** 18n],
      minNetProfitWei: 1_000_000_000_000n, // 0.000001 ETH
      enableWave2Refine: false,
      builderChannelLowerFirst: false,
    });
    const waves: BackrunEvaluatedWave[] = [];
    const report = await evaluator.evaluateStateOverride({
      streamName: "bombora",
      snapshotSeq: 1,
      head,
      stateDiff: { ["0x9999999999999999999999999999999999999999"]: { ["0x" + "01".padStart(64, "0")]: "0x" + "01".padStart(64, "0") } },
      pricedEdgeIds: [],
      preCachedQuotes: [{ edgeId: "e-a-weth-usdc", amountIn: E18, amountOut: 3100n * 10n ** 6n }],
      onWaveReady: (w) => { waves.push(w); },
    });
    return { report, waves };
  };

  const baseFee = 100_000_000n;
  const estBaseGas = (180_000n + 15_000n + 21_000n) * baseFee; // 216,000 * 0.1 gwei
  const finalBaseGas = 195_000n * baseFee;

  // 1. Thick deal: distributable = 0.001 ETH -> exact 99.0% bribe
  const thickDistributable = 1_000_000_000_000_000n; // 0.001 ETH
  const thickExpectedBid = (thickDistributable * 9900n) / 10_000n;
  const thick = await runCase(estBaseGas + thickDistributable, thickExpectedBid);
  assert.equal(thick.report.outcome, "profitable_opportunity", `thick=${thick.report.outcome} err=${thick.report.errorMessage ?? "none"}`);
  assert.equal(thick.waves.length, 1);
  assert.equal(thick.waves[0]!.coinbaseBidWei, thickExpectedBid);
  assert.equal(thick.waves[0]!.expectedNetProfitWei, estBaseGas + thickDistributable - finalBaseGas - thickExpectedBid);

  // 2. Thin +EV deal: distributable = 0.000031 ETH (1% would be 0.31e12 < 1e12 minNetProfitWei);
  //    MUST cap bid at distributable - minNetProfitWei = 0.000030 ETH (~96.8%) instead of dropping!
  const thinDistributable = 31_000_000_000_000n; // 0.000031 ETH
  const thinExpectedBid = 30_000_000_000_000n; // distributable - 1e12
  const thin = await runCase(estBaseGas + thinDistributable, thinExpectedBid);
  assert.equal(thin.report.outcome, "profitable_opportunity");
  assert.equal(thin.waves.length, 1);
  assert.equal(thin.waves[0]!.coinbaseBidWei, thinExpectedBid);
  assert(thin.waves[0]!.expectedNetProfitWei >= 1_000_000_000_000n);
});

test("mixed logs and verified cold calls prepare the standby leg under the dependency cap", async () => {
  const [first, , other] = makeBaseGraphItems();
  const graph = overlayGraph([{ edge: first!.edge }, other!]);
  const cold = first!.edge.edgeId;
  const direct = other!.edge.edgeId;
  const seen: string[] = [];
  const calls = [cold, direct, ...Array.from({ length: 14 }, (_, i) => `dep-${i}`)];
  let header: any;
  const evaluator = newEvaluator({
    graph,
    rpc: {
      async postBatch(reqs) {
        header = (reqs[0]!.params[0] as any).blockStateCalls[0].blockOverrides;
        return [{ id: 1, result: [{ calls: [{ status: "0x1", logs: [{ address: POOL_B }] }] }] }];
      },
      async postSingle() { throw Error("probe should stop after compilation"); },
    },
    classifyVictimLogs: (logs, source, meta) => classifyVictimLogs({
      source, logs, victimCallTarget: meta?.callTarget, victimSender: meta?.sender,
      resolver: (_obs, _source, _hit, physical) => { physical?.([direct]); return [direct, "unrelated"]; },
      resolveCallTargetEdges: addr => addr === ROUTER_TO.toLowerCase() ? calls : [],
      isRoutable: id => id !== cold,
      isWakeableViaCallTarget: id => id === cold,
    }),
    routeCompiler: {
      ownerAddress: OWNER, executorAddress: EXECUTOR,
      isEdgeFastReady: id => id === direct,
      prepareEdges: async ids => { seen.push(...ids); },
      compileQuoteProbeItem: () => null,
      compileCycleExecution: () => null,
    },
  });
  const report = await evaluator.evaluate({
    tx: { source: "historical-replay", receivedAtMs: Date.now(), hash: "0x" + "77".repeat(32),
      from: VICTIM_FROM, to: ROUTER_TO, nonce: "0x1", gas: "0x50000", data: "0x1234", value: "0x0" },
    skipSenderNonceCheck: true, head: SAMPLE_HEAD,
    targetBlockOverrides: { timestamp: SAMPLE_HEAD.timestamp + 36, baseFeePerGas: 123n, prevRandao: SAMPLE_HEAD.hash, feeRecipient: POOL_A },
  });
  assert.equal(header.time, "0x" + (SAMPLE_HEAD.timestamp + 36).toString(16));
  assert.equal(header.baseFeePerGas, "0x7b");
  assert.equal(header.prevRandao, SAMPLE_HEAD.hash);
  assert.deepEqual(seen, [direct, cold, ...calls.slice(2, 13)]);
  assert.equal(report.impact?.dependencyEdgeIds.includes(direct), false);
  assert.ok(report.impact?.rawTouchedAddresses?.includes(ROUTER_TO.toLowerCase()));
  assert.equal(graph.getQuote(cold), undefined);
  assert.equal(report.round2Funnel?.capped, 4);
});

test("BackrunOverlayGraph 6-hop pruning aligns with BlockScan: 100bps drawdown, multi-coin LP extra_touches split, and inline protocol repeats", () => {
  const E18 = 10n ** 18n;
  const TOK_A = "0x1000000000000000000000000000000000000001";
  const TOK_B = "0x1000000000000000000000000000000000000002";
  const TOK_C = "0x1000000000000000000000000000000000000003";
  const S_USDC = "0x1000000000000000000000000000000000000004";
  const TOK_D = "0x1000000000000000000000000000000000000005";
  const P1 = "0x2000000000000000000000000000000000000001";
  const P2 = "0x2000000000000000000000000000000000000002";
  const P3 = "0x2000000000000000000000000000000000000003";
  const P4 = "0x2000000000000000000000000000000000000004";
  const P5 = "0x2000000000000000000000000000000000000005";
  const P6 = "0x2000000000000000000000000000000000000006";
  const P7 = "0x2000000000000000000000000000000000000007";
  const P8 = "0x2000000000000000000000000000000000000008";

  // 1. 6-hop where BOTH directions from the victim signal dip to -40 bps before recovering (+39 bps total):
  //    pruned under old 30 bps default, admitted under new 100 bps default.
  {
    const M1 = "0x2100000000000000000000000000000000000001";
    const M2 = "0x2100000000000000000000000000000000000002";
    const M3 = "0x2100000000000000000000000000000000000003";
    const M4 = "0x2100000000000000000000000000000000000004";
    const M5 = "0x2100000000000000000000000000000000000005";
    const graph = overlayGraph([
      { edge: { edgeId: "h1", poolAddress: P1, instanceKey: P1, tokenIn: WETH, tokenOut: USDC, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: (E18 * 9_940n) / 10_000n } }, // -60 bps
      { edge: { edgeId: "h2", poolAddress: P2, instanceKey: P2, tokenIn: USDC, tokenOut: TOK_A, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: (E18 * 9_900n) / 10_000n } }, // victim -> +10 bps
      { edge: { edgeId: "h3", poolAddress: P3, instanceKey: P3, tokenIn: TOK_A, tokenOut: TOK_B, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: (E18 * 10_010n) / 10_000n } }, // +10 bps
      { edge: { edgeId: "h4", poolAddress: P4, instanceKey: P4, tokenIn: TOK_B, tokenOut: TOK_C, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: (E18 * 9_940n) / 10_000n } }, // -60 bps
      { edge: { edgeId: "h5", poolAddress: P5, instanceKey: P5, tokenIn: TOK_C, tokenOut: TOK_D, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: (E18 * 10_070n) / 10_000n } }, // +70 bps
      { edge: { edgeId: "h6", poolAddress: P6, instanceKey: P6, tokenIn: TOK_D, tokenOut: WETH, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: (E18 * 10_070n) / 10_000n } }, // +70 bps
      // 1-hop 1:1 marks to WETH (no reverse WETH->tok so no spurious shorter cycles)
      { edge: { edgeId: "ref-usdc", poolAddress: M1, instanceKey: M1, tokenIn: USDC, tokenOut: WETH, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: E18 } },
      { edge: { edgeId: "ref-a", poolAddress: M2, instanceKey: M2, tokenIn: TOK_A, tokenOut: WETH, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: E18 } },
      { edge: { edgeId: "ref-b", poolAddress: M3, instanceKey: M3, tokenIn: TOK_B, tokenOut: WETH, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: E18 } },
      { edge: { edgeId: "ref-c", poolAddress: M4, instanceKey: M4, tokenIn: TOK_C, tokenOut: WETH, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: E18 } },
      { edge: { edgeId: "ref-d", poolAddress: M5, instanceKey: M5, tokenIn: TOK_D, tokenOut: WETH, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: E18 } },
    ]);
    const strict30 = graph.enumerateWithPostVictimOverlay(
      [{ edgeId: "h2", amountIn: E18, amountOut: (E18 * 10_010n) / 10_000n }],
      { maxHops: 6, minSpreadBps: 10, maxPrefixDrawdownBps: 30 },
    );
    const default100 = graph.enumerateWithPostVictimOverlay(
      [{ edgeId: "h2", amountIn: E18, amountOut: (E18 * 10_010n) / 10_000n }],
      { maxHops: 6, minSpreadBps: 10 },
    );
    assert(
      !strict30.candidates.some((c) => c.edgeIds.join("->") === "h1->h2->h3->h4->h5->h6"),
      "old 30bps drawdown must prune the -40bps prefix branch",
    );
    assert(
      default100.candidates.some((c) => c.edgeIds.join("->") === "h1->h2->h3->h4->h5->h6"),
      `default 100bps drawdown must admit 6-hop branch, got: ${JSON.stringify(default100.candidates.map((c) => c.edgeIds))}`,
    );
  }

  // 2. 6-hop protocol-edge token re-entry (WETH->USDC->TOK_A->TOK_B->sUSDC -(protocol)-> USDC->WETH)
  //    while rejecting higher-spread swap-only repeated-USDC cycle BEFORE Rust maxResults cap.
  {
    const graph = overlayGraph([
      { edge: { edgeId: "p-e0", poolAddress: P1, instanceKey: P1, tokenIn: WETH, tokenOut: USDC, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: E18 } },
      { edge: { edgeId: "p-e1", poolAddress: P2, instanceKey: P2, tokenIn: USDC, tokenOut: TOK_A, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: E18 } },
      { edge: { edgeId: "p-e2", poolAddress: P3, instanceKey: P3, tokenIn: TOK_A, tokenOut: TOK_B, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: (E18 * 95n) / 100n } },
      { edge: { edgeId: "p-e3", poolAddress: P4, instanceKey: P4, tokenIn: TOK_B, tokenOut: S_USDC, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: E18 } },
      { edge: { edgeId: "p-e4", poolAddress: P5, instanceKey: P5, tokenIn: S_USDC, tokenOut: USDC, leavesStandingPosition: false, slotKind: "protocol" }, quote: { amountIn: E18, amountOut: E18 } },
      { edge: { edgeId: "p-e5", poolAddress: P6, instanceKey: P6, tokenIn: USDC, tokenOut: WETH, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: E18 } },
      // Invalid swap-only higher-spread repeat on USDC: TOK_B -> TOK_C -> USDC
      { edge: { edgeId: "bad-e6", poolAddress: P7, instanceKey: P7, tokenIn: TOK_B, tokenOut: TOK_C, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: (E18 * 125n) / 100n } },
      { edge: { edgeId: "bad-e7", poolAddress: P8, instanceKey: P8, tokenIn: TOK_C, tokenOut: USDC, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: (E18 * 125n) / 100n } },
      // Reference mark for TOK_A (4 hops from WETH without a direct mark)
      { edge: { edgeId: "ref-pa", poolAddress: "0x2200000000000000000000000000000000000001", instanceKey: "0x2200000000000000000000000000000000000001", tokenIn: TOK_A, tokenOut: WETH, leavesStandingPosition: false }, quote: { amountIn: E18, amountOut: E18 } },
    ]);
    const disabled = graph.enumerateWithPostVictimOverlay(
      [{ edgeId: "p-e2", amountIn: E18, amountOut: (E18 * 108n) / 100n }],
      { maxHops: 6, minSpreadBps: 10, allowProtocolRepeats: false },
    );
    assert.equal(disabled.candidates.length, 0, "allowProtocolRepeats=false must block USDC re-entry");

    const enabled = graph.enumerateWithPostVictimOverlay(
      [{ edgeId: "p-e2", amountIn: E18, amountOut: (E18 * 108n) / 100n }],
      { maxHops: 6, minSpreadBps: 10, maxCandidates: 1 },
    );
    assert.deepEqual(
      enabled.candidates.map((c) => c.edgeIds.join("->")),
      ["p-e0->p-e1->p-e2->p-e3->p-e4->p-e5"],
      "default allowProtocolRepeats=true must find protocol re-entry and reject swap-only repeat",
    );
  }

  // 3. Multi-coin LP pool where add_liquidity carries extra stateResourceKeys (differing from burn's resources).
  {
    const curvePool = "0x3000000000000000000000000000000000000001";
    const extraController = "0x3000000000000000000000000000000000000099";
    const curveLp = "0x3000000000000000000000000000000000000002";
    const frxEth = "0x3000000000000000000000000000000000000003";
    const primaryRes = `pool:${curvePool}`;
    const extraRes = `pool:${extraController}`;
    const graph = overlayGraph([
      {
        edge: {
          edgeId: "lp-mint-weth", selector: "0x0b4c7e4d", poolAddress: curvePool, instanceKey: curvePool,
          stateResourceKey: primaryRes, resources: [primaryRes, extraRes],
          tokenIn: WETH, tokenOut: curveLp, leavesStandingPosition: false, slotKind: "protocol",
        },
        quote: { amountIn: E18, amountOut: E18 },
      },
      {
        edge: {
          edgeId: "lp-mint-frx", selector: "0x0b4c7e4d", poolAddress: curvePool, instanceKey: curvePool,
          stateResourceKey: primaryRes, resources: [primaryRes, extraRes],
          tokenIn: frxEth, tokenOut: curveLp, leavesStandingPosition: false, slotKind: "protocol",
        },
        quote: { amountIn: E18, amountOut: E18 },
      },
      {
        edge: {
          edgeId: "lp-burn-frx", selector: "0xf1dc3cc9", poolAddress: curvePool, instanceKey: curvePool,
          stateResourceKey: primaryRes, resources: [primaryRes],
          tokenIn: curveLp, tokenOut: frxEth, leavesStandingPosition: false, slotKind: "protocol",
        },
        quote: { amountIn: E18, amountOut: (E18 * 102n) / 100n },
      },
      {
        edge: {
          edgeId: "lp-burn-weth", selector: "0xf1dc3cc9", poolAddress: curvePool, instanceKey: curvePool,
          stateResourceKey: primaryRes, resources: [primaryRes],
          tokenIn: curveLp, tokenOut: WETH, leavesStandingPosition: false, slotKind: "protocol",
        },
        quote: { amountIn: E18, amountOut: E18 },
      },
      {
        edge: {
          edgeId: "lp-swap-frx-weth", selector: "0x3df02124", poolAddress: curvePool, instanceKey: curvePool,
          stateResourceKey: primaryRes, resources: [primaryRes],
          tokenIn: frxEth, tokenOut: WETH, leavesStandingPosition: false,
        },
        quote: { amountIn: E18, amountOut: (E18 * 110n) / 100n },
      },
      {
        edge: { edgeId: "ext-close", poolAddress: POOL_B, instanceKey: POOL_B, tokenIn: frxEth, tokenOut: WETH, leavesStandingPosition: false },
        quote: { amountIn: E18, amountOut: (E18 * 99n) / 100n },
      },
    ]);
    const res = graph.enumerateWithPostVictimOverlay(
      [{ edgeId: "ext-close", amountIn: E18, amountOut: (E18 * 103n) / 100n }],
      { maxHops: 4, minSpreadBps: 10 },
    );
    const paths = res.candidates.map((c) => c.edgeIds.join("->"));
    assert(
      paths.includes("lp-mint-weth->lp-burn-frx->ext-close"),
      `multi-coin LP pool with differing extra resources must admit mint->burn, got: ${JSON.stringify(paths)}`,
    );
    assert(
      !paths.some((p) => p.includes("lp-swap-frx-weth") && (p.includes("lp-mint-") || p.includes("lp-burn-"))),
      `swap must still conflict with mint/burn on primary pool, got: ${JSON.stringify(paths)}`,
    );
  }
});

test("PublicMempoolWsCollector supports alchemy_pendingTransactions direct mode and auto-upgrades silent hash-only downgrade", async () => {
  assert.equal(isAlchemyWsEndpoint("wss://eth-mainnet.g.alchemy.com/v2/test"), true);
  assert.equal(isAlchemyWsEndpoint("wss://eth-mainnet.alchemyapi.io/v2/test"), true);
  assert.equal(isAlchemyWsEndpoint("ws://127.0.0.1:8546"), false);
  assert.equal(isAlchemyWsEndpoint("wss://evil-alchemy.com.attacker.io/v2/test"), false);

  const wallet = new ethers.Wallet("0x" + "4c".repeat(32));
  const rawList: string[] = [];
  const txObjs: Record<string, unknown>[] = [];
  for (let i = 0; i < 4; i++) {
    const raw = await wallet.signTransaction({
      type: 2,
      chainId: 1,
      to: POOL_A,
      value: 0n,
      gasLimit: 90_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 100_000_000n,
      nonce: i,
      data: "0x3593564c00",
    });
    const p = ethers.Transaction.from(raw);
    const hash = ethers.keccak256(raw).toLowerCase();
    rawList.push(raw);
    txObjs.push({
      hash,
      from: wallet.address,
      to: p.to,
      input: p.data,
      value: toHexQuantity(p.value),
      gas: toHexQuantity(p.gasLimit),
      nonce: toHexQuantity(p.nonce),
      type: "0x2",
      chainId: "0x1",
      maxFeePerGas: toHexQuantity(p.maxFeePerGas!),
      maxPriorityFeePerGas: toHexQuantity(p.maxPriorityFeePerGas!),
      r: p.signature!.r,
      s: p.signature!.s,
      yParity: toHexQuantity(p.signature!.yParity),
    });
  }

  // Case 1: Direct alchemy mode receives full tx objects with 0 eth_getTransactionByHash calls.
  {
    const subscribedParams: unknown[][] = [];
    const srv = startMockWsServer((sendJson, msg: any) => {
      if (msg.method === "eth_subscribe") {
        subscribedParams.push(msg.params);
        if (msg.params?.[0] === "alchemy_pendingTransactions") {
          sendJson({ jsonrpc: "2.0", id: msg.id, result: "0xsub_alc" });
        } else {
          sendJson({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unexpected sub" } });
        }
      }
    });
    const wsUrl = await srv.listen();
    const filter = new PublicMempoolAdmissionFilter({
      canonicalIntakeTargets: [],
      forceIncludeRouters: [],
      additionalAddresses: [POOL_A],
    });
    const collector = new PublicMempoolWsCollector({
      wsUrl,
      admissionFilter: filter,
      fullTxSubscriptionMode: "alchemy",
      requireRawSignedTx: true,
    });
    const delivered: BackrunPendingTxEvent[] = [];
    collector.onPendingTx((tx) => delivered.push(tx));
    try {
      await collector.start();
      assert.equal(collector.getSubscriptionMode(), "alchemy_full");
      assert.deepEqual(subscribedParams, [["alchemy_pendingTransactions"]]);
      srv.pushJson({
        jsonrpc: "2.0",
        method: "eth_subscription",
        params: { subscription: "0xsub_alc", result: txObjs[0]! },
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0]!.rawSignedTx, rawList[0]!.toLowerCase());
      assert.equal(collector.fullTxNotificationsReceived, 1);
      assert.equal(collector.hashNotificationsReceived, 0);
      assert.equal(collector.rpcFetchBatches, 0);
      assert.equal(collector.missingTxDropped, 0);
    } finally {
      await collector.stop();
      await srv.close();
    }
  }

  // Case 2: Auto mode against a proxy that silently accepts newPendingTransactions(true) and pushes
  //         string hashes automatically upgrades in-place to alchemy_pendingTransactions and unsubscribes old sub.
  {
    const unsubscribed: string[] = [];
    const rpcByHash = new Map<string, Record<string, unknown>>(
      txObjs.map((o) => [String(o.hash).toLowerCase(), o]),
    );
    const srv = startMockWsServer((sendJson, msg: any) => {
      if (msg.batch) {
        sendJson(
          msg.batch.map((req: any) => ({
            jsonrpc: "2.0",
            id: req.id,
            result: req.method === "eth_getTransactionByHash" ? rpcByHash.get(String(req.params[0]).toLowerCase()) ?? null : null,
          })),
        );
        return;
      }
      if (msg.method === "eth_subscribe") {
        if (msg.params?.[0] === "newPendingTransactions" && msg.params?.[1] === true) {
          sendJson({ jsonrpc: "2.0", id: msg.id, result: "0xsub_silent_hashes" });
        } else if (msg.params?.[0] === "alchemy_pendingTransactions") {
          sendJson({ jsonrpc: "2.0", id: msg.id, result: "0xsub_upgraded_alc" });
        }
      } else if (msg.method === "eth_unsubscribe") {
        unsubscribed.push(String(msg.params?.[0]));
        sendJson({ jsonrpc: "2.0", id: msg.id, result: true });
      }
    });
    const wsUrl = await srv.listen();
    const filter = new PublicMempoolAdmissionFilter({
      canonicalIntakeTargets: [],
      forceIncludeRouters: [],
      additionalAddresses: [POOL_A],
    });
    const collector = new PublicMempoolWsCollector({
      wsUrl,
      admissionFilter: filter,
      fetchBatchSize: 10,
      fetchBatchDelayMs: 5,
    });
    const delivered: BackrunPendingTxEvent[] = [];
    collector.onPendingTx((tx) => delivered.push(tx));
    try {
      await collector.start();
      assert.equal(collector.getSubscriptionMode(), "standard_full");
      // Server silently sends 3 string hashes -> triggers auto-upgrade to alchemy_pendingTransactions
      for (let i = 0; i < 3; i++) {
        srv.pushJson({
          jsonrpc: "2.0",
          method: "eth_subscription",
          params: { subscription: "0xsub_silent_hashes", result: String(txObjs[i]!.hash) },
        });
      }
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(collector.getSubscriptionMode(), "alchemy_full");
      assert.equal(collector.getSubscriptionId(), "0xsub_upgraded_alc");
      assert.equal(collector.fullTxUpgrades, 1);
      assert.deepEqual(unsubscribed, ["0xsub_silent_hashes"]);
      const fetchBatchesBeforeFull = collector.rpcFetchBatches;

      // Subsequent full-tx push on upgraded sub delivers directly with 0 new RPC fetch batches!
      srv.pushJson({
        jsonrpc: "2.0",
        method: "eth_subscription",
        params: { subscription: "0xsub_upgraded_alc", result: txObjs[3]! },
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(collector.fullTxNotificationsReceived, 1);
      assert.equal(collector.rpcFetchBatches, fetchBatchesBeforeFull);
      assert(delivered.some((d) => d.hash === String(txObjs[3]!.hash)));
    } finally {
      await collector.stop();
      await srv.close();
    }
  }
});
