import assert from "node:assert/strict";
import test from "node:test";
import { Interface } from "ethers";
import {
  ERC20_TRANSFER_TOPIC,
  RADAR_WETH_ADDRESS,
  UnadaptedActivityRadar,
  type RadarRawLog,
} from "../unadapted-activity-radar.js";
import {
  readBlockTouchedStateKeys,
  type BlockTouchedProvider,
  type BlockTouchedStateKeyResolver,
} from "../blockscan-touched-state.js";
import type { CanonicalEdgeId } from "../venues/blockscan-state-capability.js";
import { StrictProductionRuntimeRoot } from "../strict-production-runtime-session.js";
import { buildFamilyRouteGraphView } from "../adapter-family-graph-runtime.js";
import {
  FamilyCapabilityCatalog,
  FAMILY_CAPABILITY_NAMES,
  capabilityManifestHash,
} from "../venues/family-capability-catalog.js";
import { definedFamilyPluginContractSummary } from "../venues/adapter-family-plugin.js";
import { hashCanonical } from "../venues/canonical-value.js";
import { defineSelectorFamilyModule } from "../venues/selector-family-module.js";
import { issueSqlFamilyAlternatives } from "../venues/selector-native-sql-live-materializer.js";
import { createSqlEdgePriceLogScopes } from "../venues/sql-edge-price-log-scopes.js";
import { selectorExecutionResourceKey } from "../venues/selector-execution-keys.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";
import { sqlDirectionId } from "../sql-edge-price-index.js";
import type { TokenEdge } from "../planner/token-graph.js";
import legacyV2 from "./fixtures/legacy-selector-022c0d9f.json";

const addr = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;
const hash32 = (n: number): string => `0x${n.toString(16).padStart(64, "0")}`;
const topicAddr = (a: string): string => `0x${"0".repeat(24)}${a.slice(2).toLowerCase()}`;
const amountWord = (v: bigint): string => `0x${v.toString(16).padStart(64, "0")}`;

const USDC = addr(0xa0b8);
const WETH = RADAR_WETH_ADDRESS;
const DAI = addr(0x6b17);
const UNTRACKED_TOKEN = addr(0x9999);
const ROUTER = addr(0x1111);
const EOA = addr(0x2222);

const transferLog = (
  token: string,
  from: string,
  to: string,
  amount: bigint,
  txHash: string,
): RadarRawLog => ({
  address: token,
  topics: [ERC20_TRANSFER_TOPIC, topicAddr(from), topicAddr(to)],
  data: amountWord(amount),
  transactionHash: txHash,
});

const eventLog = (
  emitter: string,
  topic0: string,
  txHash: string,
  extraTopics: readonly string[] = [],
  data = "0x",
): RadarRawLog => ({
  address: emitter,
  topics: [topic0, ...extraTopics],
  data,
  transactionHash: txHash,
});

test("filters pass-through routers and classifies all 4 pool outcomes including singleton managers", () => {
  const quotedPool = addr(0x1001);
  const unquotedPool = addr(0x1002);
  const newUniV3Pool = addr(0x1003);
  const unknownVenue = addr(0x1004);
  const uniV4Manager = "0x000000000004444c5dc75cb358380d2e3de08a90";
  const newV4PoolId = hash32(0xabcd);
  const knownQuotedV4PoolId = hash32(0xabce);
  const balV2Vault = "0xba12222222228d8ba445958a75a0704d566bf2c8";
  const newBalPoolId = hash32(0xbeef);

  const UNIV3_SWAP = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
  const UNIV4_SWAP = "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f";
  const BAL_SWAP = "0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b";
  const CUSTOM_TOPICS = [hash32(0x501), hash32(0x502), hash32(0x503), hash32(0x504), hash32(0x505)];

  const radar = new UnadaptedActivityRadar({
    trackedAssets: [USDC, DAI],
    classifyPool(poolAddress, poolId) {
      if (poolAddress === quotedPool && poolId === null) {
        return { known: true, hasQuotedLeg: true, selectors: ["0x022c0d9f"] };
      }
      if (poolAddress === unquotedPool && poolId === null) {
        return { known: true, hasQuotedLeg: false, selectors: ["0x128acb08"] };
      }
      if (poolAddress === uniV4Manager && poolId === knownQuotedV4PoolId) {
        return { known: true, hasQuotedLeg: true, selectors: ["0x48c89491"] };
      }
      return { known: false };
    },
  });

  const tx1 = hash32(0x101);
  const tx2 = hash32(0x102);
  const tx3 = hash32(0x103);
  const tx4 = hash32(0x104);
  const tx5 = hash32(0x105);

  const logs: RadarRawLog[] = [
    // tx1: User -> ROUTER (100 USDC) -> quotedPool (100 USDC) -> ROUTER (1 WETH) -> EOA (1 WETH)
    // ROUTER nets to 0n on both USDC and WETH so must be filtered out; EOA nets +1 WETH (no in+out distinct);
    // quotedPool has +100 USDC, -1 WETH -> adaptedQuoted.
    transferLog(USDC, EOA, ROUTER, 100n, tx1),
    transferLog(USDC, ROUTER, quotedPool, 100n, tx1),
    transferLog(WETH, quotedPool, ROUTER, 1n, tx1),
    transferLog(WETH, ROUTER, EOA, 1n, tx1),
    // Also untracked token and 0-amount transfer should be ignored.
    transferLog(UNTRACKED_TOKEN, EOA, addr(0x7777), 50n, tx1),
    transferLog(USDC, addr(0x7777), EOA, 0n, tx1),
    // Also ERC721 transfer (4 topics) ignored.
    { address: USDC, topics: [ERC20_TRANSFER_TOPIC, topicAddr(EOA), topicAddr(addr(0x7777)), hash32(1)], data: amountWord(1n), transactionHash: tx1 },

    // tx2: unquotedPool swaps DAI -> WETH
    transferLog(DAI, EOA, unquotedPool, 200n, tx2),
    transferLog(WETH, unquotedPool, EOA, 2n, tx2),

    // tx3: newUniV3Pool emits UniV3 Swap
    transferLog(USDC, EOA, newUniV3Pool, 300n, tx3),
    transferLog(DAI, newUniV3Pool, EOA, 300n, tx3),
    eventLog(newUniV3Pool, UNIV3_SWAP, tx3),

    // tx4: unknownVenue emits 5 custom topics (capped at 4) + swaps USDC <-> WETH
    transferLog(USDC, EOA, unknownVenue, 400n, tx4),
    transferLog(WETH, unknownVenue, EOA, 4n, tx4),
    ...CUSTOM_TOPICS.map(t => eventLog(unknownVenue, t, tx4)),
    // Transfer topic should not appear in eventTopic0s
    transferLog(USDC, unknownVenue, unknownVenue, 1n, tx4),

    // tx5: Singleton managers (UniV4 known+quoted, UniV4 new, BalancerV2 new)
    // Even though manager itself moves USDC & WETH, singletonManagers must NOT appear as (manager, null) unknown venues.
    transferLog(USDC, EOA, uniV4Manager, 500n, tx5),
    transferLog(WETH, uniV4Manager, EOA, 5n, tx5),
    eventLog(uniV4Manager, UNIV4_SWAP, tx5, [knownQuotedV4PoolId]),
    eventLog(uniV4Manager, UNIV4_SWAP, tx5, [newV4PoolId]),
    transferLog(DAI, EOA, balV2Vault, 600n, tx5),
    transferLog(WETH, balV2Vault, EOA, 6n, tx5),
    eventLog(balV2Vault, BAL_SWAP, tx5, [newBalPoolId]),
  ];

  radar.observeBlockLogs({ number: 11, hash: hash32(11), parentHash: hash32(10) }, logs, "logs");

  const sum = radar.summary({ number: 10, hash: hash32(10) }, { number: 11, hash: hash32(11) }, "logs", true);
  assert.equal(sum.coverage, "complete_observed_input");
  if (sum.coverage !== "complete_observed_input") throw new Error("unreachable");

  assert.equal(sum.observedBlocks, 1);
  assert.equal(sum.adaptedQuotedPoolsHit, 2); // quotedPool + knownQuotedV4PoolId
  assert.equal(sum.unquotedKnownPoolsHit, 1);
  assert.equal(sum.newKnownProtocolPoolsHit, 3); // newUniV3Pool + newV4PoolId + newBalPoolId
  assert.equal(sum.unadaptedUnknownVenuesHit, 1); // unknownVenue only (ROUTER & singleton managers excluded)

  assert.deepEqual(sum.cumulativeTotals, {
    unquotedKnownPools: 1,
    newPoolsKnownProtocol: 3,
    unadaptedUnknownVenues: 1,
  });

  assert(sum.topLists);
  assert.equal(sum.topLists.unquotedKnownPools[0]?.poolAddress, unquotedPool);
  assert.deepEqual(sum.topLists.unquotedKnownPools[0]?.selectors, ["0x128acb08"]);
  assert.deepEqual(sum.topLists.unquotedKnownPools[0]?.samplePair, [DAI, WETH]);

  const v3Entry = sum.topLists.newPoolsKnownProtocol.find(e => e.poolAddress === newUniV3Pool);
  assert.equal(v3Entry?.protocolHint, "univ3-swap");
  assert.equal(v3Entry?.poolId, null);

  const v4Entry = sum.topLists.newPoolsKnownProtocol.find(e => e.poolAddress === uniV4Manager);
  assert.equal(v4Entry?.poolId, newV4PoolId);
  assert.equal(v4Entry?.protocolHint, "univ4-swap");

  const balEntry = sum.topLists.newPoolsKnownProtocol.find(e => e.poolAddress === balV2Vault);
  assert.equal(balEntry?.poolId, newBalPoolId);
  assert.equal(balEntry?.protocolHint, "balancer-v2-swap");

  assert.equal(sum.topLists.unadaptedUnknownVenues[0]?.poolAddress, unknownVenue);
  assert.deepEqual(sum.topLists.unadaptedUnknownVenues[0]?.eventTopic0s, CUSTOM_TOPICS.slice(0, 4));
  assert.equal(sum.topLists.unadaptedUnknownVenues[0]?.sampleTxHash, tx4);
  assert.equal(sum.topLists.unadaptedUnknownVenues.some(e => e.poolAddress === ROUTER || e.poolAddress === EOA), false);
});

test("re-observing the same block.hash is idempotent and span summary aggregates multi-block ranges", () => {
  const poolA = addr(0x2001);
  const poolB = addr(0x2002);
  const CUSTOM_SWAP = hash32(0x701);
  const radar = new UnadaptedActivityRadar({
    trackedAssets: [USDC],
    classifyPool: () => ({ known: false }),
  });

  const block11 = { number: 11, hash: hash32(11), parentHash: hash32(10) };
  const block12 = { number: 12, hash: hash32(12), parentHash: hash32(11) };

  const logs11 = [
    transferLog(USDC, EOA, poolA, 10n, hash32(0x21)),
    transferLog(WETH, poolA, EOA, 1n, hash32(0x21)),
    eventLog(poolA, CUSTOM_SWAP, hash32(0x21)),
  ];
  const logs12 = [
    transferLog(USDC, EOA, poolA, 20n, hash32(0x22)),
    transferLog(WETH, poolA, EOA, 2n, hash32(0x22)),
    eventLog(poolA, CUSTOM_SWAP, hash32(0x22)),
    transferLog(USDC, EOA, poolB, 30n, hash32(0x23)),
    transferLog(WETH, poolB, EOA, 3n, hash32(0x23)),
    eventLog(poolB, CUSTOM_SWAP, hash32(0x23)),
  ];

  radar.observeBlockLogs(block11, logs11, "logs");
  // Re-observe identical block11 hash — must not double-count cumulative stats.
  radar.observeBlockLogs({ number: 11, hash: hash32(11).toUpperCase(), parentHash: hash32(10) }, logs11, "logs");
  radar.observeBlockLogs(block12, logs12, "logs");

  const spanSum = radar.summary({ number: 10, hash: hash32(10) }, { number: 12, hash: hash32(12) }, "logs", true);
  assert.equal(spanSum.coverage, "complete_observed_input");
  if (spanSum.coverage !== "complete_observed_input") throw new Error("unreachable");
  assert.equal(spanSum.observedBlocks, 2);
  assert.equal(spanSum.unadaptedUnknownVenuesHit, 2);

  const entryA = spanSum.topLists!.unadaptedUnknownVenues.find(e => e.poolAddress === poolA)!;
  assert.equal(entryA.touchedBlocks, 2);
  assert.equal(entryA.swapTxCount, 2);
  assert.equal(entryA.lastBlock, 12);

  assert.equal(radar.summary({ number: 10, hash: hash32(999) }, { number: 12, hash: hash32(12) }, "logs").coverage, "unavailable");
  assert.equal(radar.summary({ number: 10, hash: hash32(10) }, { number: 12, hash: hash32(12) }, "trace").coverage, "unavailable");
  assert.equal(radar.summary({ number: 10, hash: hash32(10) }, { number: 300, hash: hash32(300) }, "logs").coverage, "unavailable");
});

test("pendingTxEnrichmentCandidates orders by touchedBlocks/swapTxCount, deduplicates attempts, and recordOuterCall attaches info", () => {
  const venueLow = addr(0x3001);
  const venueMed = addr(0x3002);
  const venueHigh = addr(0x3003);
  const CUSTOM_SWAP = hash32(0x702);
  const radar = new UnadaptedActivityRadar({
    trackedAssets: [USDC],
    classifyPool: () => ({ known: false }),
  });

  // Block 1: venueLow (1 tx), venueMed (2 tx), venueHigh (1 tx)
  radar.observeBlockLogs(
    { number: 1, hash: hash32(1), parentHash: hash32(0) },
    [
      transferLog(USDC, EOA, venueLow, 1n, hash32(0x31)),
      transferLog(WETH, venueLow, EOA, 1n, hash32(0x31)),
      eventLog(venueLow, CUSTOM_SWAP, hash32(0x31)),
      transferLog(USDC, EOA, venueMed, 1n, hash32(0x32)),
      transferLog(WETH, venueMed, EOA, 1n, hash32(0x32)),
      eventLog(venueMed, CUSTOM_SWAP, hash32(0x32)),
      transferLog(USDC, EOA, venueMed, 1n, hash32(0x33)),
      transferLog(WETH, venueMed, EOA, 1n, hash32(0x33)),
      eventLog(venueMed, CUSTOM_SWAP, hash32(0x33)),
      transferLog(USDC, EOA, venueHigh, 1n, hash32(0x34)),
      transferLog(WETH, venueHigh, EOA, 1n, hash32(0x34)),
      eventLog(venueHigh, CUSTOM_SWAP, hash32(0x34)),
    ],
    "logs",
  );
  // Block 2: venueHigh gets a 2nd block (2 blocks, 2 tx > 1 block, 2 tx)
  radar.observeBlockLogs(
    { number: 2, hash: hash32(2), parentHash: hash32(1) },
    [
      transferLog(USDC, EOA, venueHigh, 1n, hash32(0x35)),
      transferLog(WETH, venueHigh, EOA, 1n, hash32(0x35)),
      eventLog(venueHigh, CUSTOM_SWAP, hash32(0x35)),
    ],
    "logs",
  );

  const firstBatch = radar.pendingTxEnrichmentCandidates(2);
  assert.deepEqual(firstBatch, [
    { contract: venueHigh, txHash: hash32(0x35) },
    { contract: venueMed, txHash: hash32(0x33) },
  ]);

  // Handed-out candidates must not be returned again.
  const secondBatch = radar.pendingTxEnrichmentCandidates(2);
  assert.deepEqual(secondBatch, [{ contract: venueLow, txHash: hash32(0x31) }]);
  assert.deepEqual(radar.pendingTxEnrichmentCandidates(5), []);

  radar.recordOuterCall(venueHigh, { to: "0xABCDEF0000000000000000000000000000000001", selector: "0x1234ABCD" });

  const sum = radar.summary({ number: 0, hash: hash32(0) }, { number: 2, hash: hash32(2) }, "logs", true);
  assert.equal(sum.coverage, "complete_observed_input");
  if (sum.coverage !== "complete_observed_input") throw new Error("unreachable");
  const topVenue = sum.topLists!.unadaptedUnknownVenues[0]!;
  assert.equal(topVenue.poolAddress, venueHigh);
  assert.deepEqual(topVenue.outerCall, {
    to: "0xabcdef0000000000000000000000000000000001",
    selector: "0x1234abcd",
  });
});

test("enforces bounded eviction <= 2048 entries per leaderboard while retaining higher-activity pools", () => {
  const hotUnquoted = addr(0x800001);
  const hotNewProto = addr(0x800002);
  const hotUnknown = addr(0x800003);
  const UNIV3_SWAP = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
  const CUSTOM_SWAP = hash32(0x703);

  const radar = new UnadaptedActivityRadar({
    trackedAssets: [USDC],
    classifyPool(poolAddress) {
      if (poolAddress === hotUnquoted || poolAddress.startsWith("0x000000000000000000000000000000000001")) {
        return { known: true, hasQuotedLeg: false, selectors: ["0x11111111"] };
      }
      return { known: false };
    },
  });

  // Block 1 & 2: seed the 3 hot pools across 2 blocks so touchedBlocks === 2.
  for (const blockNum of [1, 2]) {
    const logs: RadarRawLog[] = [
      transferLog(USDC, EOA, hotUnquoted, 1n, hash32(blockNum * 10 + 1)),
      transferLog(WETH, hotUnquoted, EOA, 1n, hash32(blockNum * 10 + 1)),
      transferLog(USDC, EOA, hotNewProto, 1n, hash32(blockNum * 10 + 2)),
      transferLog(WETH, hotNewProto, EOA, 1n, hash32(blockNum * 10 + 2)),
      eventLog(hotNewProto, UNIV3_SWAP, hash32(blockNum * 10 + 2)),
      transferLog(USDC, EOA, hotUnknown, 1n, hash32(blockNum * 10 + 3)),
      transferLog(WETH, hotUnknown, EOA, 1n, hash32(blockNum * 10 + 3)),
      eventLog(hotUnknown, CUSTOM_SWAP, hash32(blockNum * 10 + 3)),
    ];
    radar.observeBlockLogs({ number: blockNum, hash: hash32(blockNum), parentHash: hash32(blockNum - 1) }, logs, "logs");
  }

  // Insert 2200 distinct 1-block entries into each of the 3 maps across blocks 3..25.
  let nextBlock = 3;
  for (let batch = 0; batch < 22; batch++) {
    const logs: RadarRawLog[] = [];
    for (let i = 0; i < 100; i++) {
      const idx = batch * 100 + i + 1;
      const uq = `0x${(0x0000000000000000000000000000000000010000 + idx).toString(16).padStart(40, "0")}`;
      const np = `0x${(0x0000000000000000000000000000000000020000 + idx).toString(16).padStart(40, "0")}`;
      const uk = `0x${(0x0000000000000000000000000000000000030000 + idx).toString(16).padStart(40, "0")}`;

      const txA = hash32(idx * 3 + 1000);
      const txB = hash32(idx * 3 + 1001);
      const txC = hash32(idx * 3 + 1002);

      logs.push(transferLog(USDC, EOA, uq, 1n, txA), transferLog(WETH, uq, EOA, 1n, txA));
      logs.push(transferLog(USDC, EOA, np, 1n, txB), transferLog(WETH, np, EOA, 1n, txB), eventLog(np, UNIV3_SWAP, txB));
      logs.push(transferLog(USDC, EOA, uk, 1n, txC), transferLog(WETH, uk, EOA, 1n, txC), eventLog(uk, CUSTOM_SWAP, txC));
    }
    radar.observeBlockLogs(
      { number: nextBlock, hash: hash32(nextBlock), parentHash: hash32(nextBlock - 1) },
      logs,
      "logs",
    );
    nextBlock++;
  }

  const sum = radar.summary({ number: 0, hash: hash32(0) }, { number: nextBlock - 1, hash: hash32(nextBlock - 1) }, "logs", true);
  assert.equal(sum.coverage, "complete_observed_input");
  if (sum.coverage !== "complete_observed_input") throw new Error("unreachable");

  assert.equal(sum.cumulativeTotals.unquotedKnownPools, 2048);
  assert.equal(sum.cumulativeTotals.newPoolsKnownProtocol, 2048);
  assert.equal(sum.cumulativeTotals.unadaptedUnknownVenues, 2048);

  assert.equal(sum.topLists!.unquotedKnownPools[0]?.poolAddress, hotUnquoted);
  assert.equal(sum.topLists!.newPoolsKnownProtocol[0]?.poolAddress, hotNewProto);
  assert.equal(sum.topLists!.unadaptedUnknownVenues[0]?.poolAddress, hotUnknown);
});

test("exception isolation: broken classifyPool and observeRawBlockLogs never disrupt activity reads", async () => {
  const brokenRadar = new UnadaptedActivityRadar({
    trackedAssets: [USDC],
    classifyPool() {
      throw new Error("boom in classifyPool");
    },
  });

  // Direct calls must not throw.
  brokenRadar.observeBlockLogs(
    { number: 1, hash: hash32(1), parentHash: hash32(0) },
    [transferLog(USDC, EOA, addr(0x4001), 10n, hash32(0x41)), transferLog(WETH, addr(0x4001), EOA, 1n, hash32(0x41))],
    "logs",
  );
  brokenRadar.observeBlockLogs(null as unknown as { number: number; hash: string; parentHash: string }, [], "logs");
  assert.equal(brokenRadar.summary({ number: 0, hash: hash32(0) }, { number: 1, hash: hash32(1) }, "logs").coverage, "complete_observed_input");

  // Throwing observeRawBlockLogs inside readBlockTouchedStateKeys must not break activity keys or cache.
  const manager = "0x000000000004444c5dc75cb358380d2e3de08a90";
  const txHash = hash32(0x555);
  const blockHash = hash32(11);
  const parentHash = hash32(10);
  const pool = addr(0x4002);
  let radarHookCalls = 0;

  const resolver: BlockTouchedStateKeyResolver = Object.assign(
    ((obs: Parameters<BlockTouchedStateKeyResolver>[0]) =>
      obs.kind === "log" ? [obs.address] : []) as BlockTouchedStateKeyResolver,
    {
      passiveStateKeys: () => [],
      observeRawBlockLogs: () => {
        radarHookCalls++;
        throw new Error("radar observer exploded");
      },
    },
  );

  const provider = {
    async getLogs() {
      return [
        {
          blockHash,
          address: USDC,
          topics: [ERC20_TRANSFER_TOPIC, topicAddr(EOA), topicAddr(pool)],
          data: amountWord(100n),
          transactionHash: txHash,
        },
        {
          blockHash,
          address: WETH,
          topics: [ERC20_TRANSFER_TOPIC, topicAddr(pool), topicAddr(EOA)],
          data: amountWord(1n),
          transactionHash: txHash,
        },
      ];
    },
    async send() {
      throw new Error("unexpected trace");
    },
  };

  const keys = await readBlockTouchedStateKeys(
    provider,
    11,
    manager,
    { hash: blockHash, parentHash, transactionHashes: [txHash], passiveTouchedAddresses: [] },
    undefined,
    resolver,
    { mode: "logs" },
  );

  assert.equal(radarHookCalls, 1);
  assert(keys.has(pool));
  assert(keys.has(EOA));
});

test("StrictProductionRuntimeRoot exposes radar via resolveBlockTouchedStateKeys and tracks updateRadarQuotedEdges", async () => {
  const source = { number: 42, generation: 42, hash: hash32(42) };
  const executor = addr(3);
  const transactionOrigin = addr(4);
  const poolAddr = addr(5);
  const tokenA = addr(6);
  const tokenB = addr(7);
  const manager = "0x000000000004444c5dc75cb358380d2e3de08a90";

  const edgeRow = {
    candidateInstanceKey: "",
    chainId: 1 as const,
    selector: "0x022c0d9f",
    poolAddress: poolAddr,
    poolId: null,
    poolNamespace: null,
    tokenIn: tokenA,
    tokenOut: tokenB,
    tokenInId: null,
    tokenOutId: null,
  };
  edgeRow.candidateInstanceKey = sqlDirectionId(edgeRow);

  const module = defineSelectorFamilyModule(legacyV2);
  const entries = FAMILY_CAPABILITY_NAMES.map(capability => ({
    familyId: module.plugin.manifest.familyId,
    capability,
    contractVersion: "test/v1",
    contentHash: hashCanonical({ family: module.plugin.manifest.familyId, capability }),
    semanticDependencies: [`contract:${capability}`],
    provenanceCommit: null,
  }));
  const catalog = new FamilyCapabilityCatalog({
    modules: [{
      sourceFile: "fixture/test.production.ts",
      plugin: module.plugin,
      definitionBoundaryHash: definedFamilyPluginContractSummary(module.plugin).definitionBoundaryHash,
    }],
    generatedManifest: {
      format: "adapter-family-capabilities-v1",
      entries,
      manifestHash: capabilityManifestHash(entries),
    },
  });

  const abi = new Interface(["function token0() view returns(address)", "function token1() view returns(address)"]);
  const alts = await issueSqlFamilyAlternatives({
    catalog,
    definition: module.definition as any,
    edge: edgeRow,
    source,
    executor,
    transactionOrigin,
    readCode: async () => "0x6000",
    read: async (_target, data) => {
      const f = abi.parseTransaction({ data })!.fragment;
      return abi.encodeFunctionResult(f, [f.name === "token0" ? tokenA : tokenB]);
    },
  });
  const instances = alts.alternatives.map(a => a.instance);
  const variants = buildFamilyRouteGraphView({
    routes: instances.flatMap(instance =>
      instance.routes.map((route, i) => ({
        family: catalog.forFamily(instance.familyId),
        descriptor: instance.descriptor,
        route,
        handle: instance.routeHandles[i]!,
      })),
    ),
  }).edges;

  const stateResourceKey = variants[0]?.stateResourceKey ?? selectorExecutionResourceKey({ chainId: 1, target: poolAddr });
  const graph: TokenEdge[] = [{
    canonicalEdgeId: edgeRow.candidateInstanceKey as CanonicalEdgeId,
    instanceKey: edgeRow.candidateInstanceKey,
    adapterId: module.plugin.manifest.ownedActionAdapterIds[0]!,
    target: poolAddr,
    observationTarget: poolAddr,
    stateResourceKey,
    tokenIn: tokenA,
    tokenOut: tokenB,
    slotKind: "swap",
    ...deriveEdgeTaxonomy("swap"),
    executionVerification: "startup-simulation",
  }];

  const root = new StrictProductionRuntimeRoot({
    catalog,
    readySource: source,
    readyGraph: graph,
    readyInstances: instances,
    readyFundingAssets: [],
    poolLogScopes: createSqlEdgePriceLogScopes([module.definition as any]),
    logicalRoutes: new Map([[edgeRow.candidateInstanceKey, variants]]),
  });

  const radar = root.resolveBlockTouchedStateKeys.unadaptedActivityRadar?.();
  assert(radar, "expected radar on logical StrictProductionRuntimeRoot");

  const tx1 = hash32(0x601);
  const tx2 = hash32(0x602);
  const provider: BlockTouchedProvider = {
    async getLogs(f) {
      const h = "blockHash" in f ? f.blockHash : hash32(43);
      const tx = h === hash32(43) ? tx1 : tx2;
      return [
        { blockHash: h, address: tokenA, topics: [ERC20_TRANSFER_TOPIC, topicAddr(EOA), topicAddr(poolAddr)], data: amountWord(50n), transactionHash: tx },
        { blockHash: h, address: tokenB, topics: [ERC20_TRANSFER_TOPIC, topicAddr(poolAddr), topicAddr(EOA)], data: amountWord(25n), transactionHash: tx },
      ];
    },
    async send() {
      throw new Error("unexpected trace");
    },
  };

  // Block 43: before quoted edges updated -> classified as unquotedKnownPoolsHit.
  await readBlockTouchedStateKeys(
    provider,
    43,
    manager,
    { hash: hash32(43), parentHash: hash32(42), transactionHashes: [tx1], passiveTouchedAddresses: [] },
    undefined,
    root.resolveBlockTouchedStateKeys,
    { mode: "logs" },
  );
  const s1 = radar.summary({ number: 42, hash: hash32(42) }, { number: 43, hash: hash32(43) }, "logs", true);
  assert.equal(s1.coverage, "complete_observed_input");
  if (s1.coverage !== "complete_observed_input") throw new Error("unreachable");
  assert.equal(s1.unquotedKnownPoolsHit, 1);
  assert.equal(s1.adaptedQuotedPoolsHit, 0);
  assert.deepEqual(s1.topLists!.unquotedKnownPools[0]?.selectors, ["0x022c0d9f"]);

  // Mark the edge quoted, then observe Block 44 -> classified as adaptedQuotedPoolsHit.
  root.updateRadarQuotedEdges([edgeRow.candidateInstanceKey]);
  await readBlockTouchedStateKeys(
    provider,
    44,
    manager,
    { hash: hash32(44), parentHash: hash32(43), transactionHashes: [tx2], passiveTouchedAddresses: [] },
    undefined,
    root.resolveBlockTouchedStateKeys,
    { mode: "logs" },
  );
  const s2 = radar.summary({ number: 43, hash: hash32(43) }, { number: 44, hash: hash32(44) }, "logs");
  assert.equal(s2.coverage, "complete_observed_input");
  if (s2.coverage !== "complete_observed_input") throw new Error("unreachable");
  assert.equal(s2.adaptedQuotedPoolsHit, 1);
  assert.equal(s2.unquotedKnownPoolsHit, 0);
});
