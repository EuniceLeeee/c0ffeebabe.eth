import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { AbiCoder, concat, getBytes, hexlify, keccak256, toBeHex } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import {
  buildEffectiveMids,
  effectiveHistoricalRankingById,
  effectiveSearchPriceMembershipChanges,
  effectiveSearchPriceIds,
  exportEffectiveMidReplayDelta,
  exportEffectiveMidReplayState,
  withEffectiveRowColumns,
  type EffectiveMidSnapshot,
  type EffectivePricingInput,
} from "../blockscan-effective-mid.js";
import { BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import { createBlockScanStartupExecutionPreflight } from "../blockscan-startup-execution-preflight.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import {
  createStartupNodeSimulation,
  type StartupNodeInvocation,
  type StartupNodeSimulation,
} from "../blockscan-startup-node-simulation.js";
import {
  STARTUP_BATCH_ITEM_GAS_CAP,
  buildStartupBatchItem,
  decodeStartupBatchReturnData,
  encodeStartupBatchCalldata,
} from "../simulator/startup-prefix-batch-probe.js";
import { compileStartupPrefix } from "../simulator/startup-prefix-program.js";
import { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";

const ABI = AbiCoder.defaultAbiCoder();
const addr = (n: number) => toBeHex(n, 20).toLowerCase();
const b32 = (n: number) => toBeHex(n, 32).toLowerCase();
const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();
const USDT = ADDR.USDT.toLowerCase();
const WBTC = ADDR.WBTC.toLowerCase();

function makeEdge(id: string, tokenIn: string, tokenOut: string, resource?: string): TokenEdge {
  return Object.freeze({
    canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
    instanceKey: id,
    tokenIn: tokenIn.toLowerCase(),
    tokenOut: tokenOut.toLowerCase(),
    target: resource ?? id,
    ...(resource ? { stateResourceKey: resource } : {}),
    adapterId: "fixture",
    slotKind: "swap",
    edgeKind: "swap",
    leavesStandingPosition: false,
    executionVerification: "startup-simulation",
  });
}

test("fastPoolCarry + OriginsTokenIndex + 1-wave dispatch produces bit-for-bit identical snapshots, ranking hints, and replay deltas across multi-hop steady-state blocks", async () => {
  const edges: TokenEdge[] = [];
  // Hop 0 / prep bridges: WETH -> USDC (2 pools), WETH -> USDT (2 pools), WETH -> WBTC
  edges.push(makeEdge("bridge-usdc-1", WETH, USDC, "res:usdc-1"));
  edges.push(makeEdge("bridge-usdc-2", WETH, USDC, "res:usdc-2"));
  edges.push(makeEdge("bridge-usdt-1", WETH, USDT, "res:usdt-1"));
  edges.push(makeEdge("bridge-usdt-2", WETH, USDT, "res:usdt-2"));
  edges.push(makeEdge("bridge-wbtc-1", WETH, WBTC, "res:wbtc-1"));
  // Reverse directions sharing same resource as bridge-usdc-1 / bridge-usdt-1
  edges.push(makeEdge("rev-usdc-1", USDC, WETH, "res:usdc-1"));
  edges.push(makeEdge("rev-usdt-1", USDT, WETH, "res:usdt-1"));

  const tTokens = Array.from({ length: 60 }, (_, i) => addr(0x2000 + i));
  const uTokens = Array.from({ length: 40 }, (_, i) => addr(0x3000 + i));
  const vTokens = Array.from({ length: 25 }, (_, i) => addr(0x4000 + i));

  // Hop 1: USDC / USDT -> T_i (120 edges)
  for (let i = 0; i < tTokens.length; i++) {
    edges.push(makeEdge(`h1-usdc-${i}`, USDC, tTokens[i]!));
    edges.push(makeEdge(`h1-usdt-${i}`, USDT, tTokens[i]!));
  }
  // Hop 2: T_i -> U_i (80 edges)
  for (let i = 0; i < uTokens.length; i++) {
    edges.push(makeEdge(`h2-a-${i}`, tTokens[i]!, uTokens[i]!));
    edges.push(makeEdge(`h2-b-${i}`, tTokens[(i + 10) % tTokens.length]!, uTokens[i]!));
  }
  // Hop 3: U_i -> V_i (50 edges)
  for (let i = 0; i < vTokens.length; i++) {
    edges.push(makeEdge(`h3-a-${i}`, uTokens[i]!, vTokens[i]!));
    edges.push(makeEdge(`h3-b-${i}`, uTokens[(i + 5) % uTokens.length]!, vTokens[i]!));
  }
  // Hop 4: V_i -> WETH (25 edges) + unreachable orphans (20 edges)
  for (let i = 0; i < vTokens.length; i++) {
    edges.push(makeEdge(`h4-exit-${i}`, vTokens[i]!, WETH));
  }
  for (let i = 0; i < 20; i++) {
    edges.push(makeEdge(`orphan-${i}`, addr(0x9000 + i), addr(0x9500 + i)));
  }

  const graph = Object.freeze(edges);
  const entryTokens = new Set([USDC, USDT, WBTC]);
  const progByEdge = new Map<string, string>();
  graph.forEach((e, idx) => {
    progByEdge.set(String(e.canonicalEdgeId), toBeHex(idx + 1, 4));
  });
  const edgeByProg = new Map<string, string>();
  for (const [id, p] of progByEdge) edgeByProg.set(p, id);

  let failFirstBridgeAt104 = false;
  let forceRevertTargetAt104 = new Set<string>();

  const makeRunner = (useFastIndex: boolean) => {
    const planOwner = {};
    const waveCounts: number[][] = [];
    const sim = Object.assign(
      async (q: StartupNodeInvocation) => {
        const progs = q.legs.map((l) => l.program.toLowerCase());
        if (failFirstBridgeAt104 && q.source.number === 104 && progs[0] === progByEdge.get("bridge-usdc-1")) {
          return {
            kind: "revert" as const,
            failure: { hop: 0, reason: "0x" },
            receipts: [],
            returnData: "0x",
            gasUsed: 25_000n,
            targetBlock: q.source.number + 1,
            scriptHash: b32(999),
            inputFundingMode: "native-prefix" as const,
            simulationMs: 1,
            nodeQueueMs: 0,
          };
        }
        const lastEdge = edgeByProg.get(progs.at(-1)!);
        if (lastEdge && forceRevertTargetAt104.has(lastEdge) && q.source.number === 104) {
          return {
            kind: "revert" as const,
            failure: { hop: progs.length - 1, reason: "0x" },
            receipts: [],
            returnData: "0x",
            gasUsed: 30_000n,
            targetBlock: q.source.number + 1,
            scriptHash: b32(998),
            inputFundingMode: "native-prefix" as const,
            simulationMs: 1,
            nodeQueueMs: 0,
          };
        }
        let amt = q.amount;
        const receipts = [{ hop: -1, amountIn: amt, amountOut: amt, amountSpent: amt }];
        progs.forEach((p, idx) => {
          const eid = edgeByProg.get(p)!;
          const mult = eid === "bridge-usdc-1" ? 30n : eid === "bridge-usdt-1" ? 28n : 20n;
          const next = (amt * (mult + BigInt(q.source.number % 7))) / 10n;
          receipts.push({ hop: idx, amountIn: amt, amountOut: next, amountSpent: amt });
          amt = next;
        });
        return {
          kind: "success" as const,
          receipts,
          returnData: "0x",
          gasUsed: 120_000n,
          targetBlock: q.source.number + 1,
          scriptHash: b32(q.source.number * 100),
          inputFundingMode: "native-prefix" as const,
          simulationMs: 1,
          nodeQueueMs: 0,
        };
      },
      { stats: () => ({ requests: 1, retries: 0, simulations: 1, headers: 1, maxCuIn1000Ms: 1 }) },
    ) as StartupNodeSimulation;

    const pre = createBlockScanStartupExecutionPreflight({
      executor: addr(0xabc1),
      transactionOrigin: addr(0xabc2),
      simRejects: new BlockScanSimRejectCache(),
      concurrency: 64,
      simulateStandalone: sim,
    });
    const sessionFor = () =>
      ({
        executionVariantIds: (e: TokenEdge) => ["v:" + e.canonicalEdgeId],
        confirmExecutionVariant() {},
        buildRuntimeAmountLeg: ({ edge: e }: { edge: TokenEdge }) => ({
          program: progByEdge.get(String(e.canonicalEdgeId))!,
        }),
      }) as unknown as StrictProductionRuntimeSession;

    const step = async (
      blockNumber: number,
      previous?: EffectiveMidSnapshot,
      dirtyIds?: readonly string[],
      disabled: readonly string[] = [],
      decorateColumns = false,
    ) => {
      const hash = b32(blockNumber);
      const generation = blockNumber - 99;
      const pricing: EffectivePricingInput = {
        sourceBlock: blockNumber,
        sourceBlockHash: hash,
        generation,
        graph: { edges: graph },
        mids: new Map(),
        coverage: { resolvedEdgeKeys: [] },
        pricingStateKeyByEdgeKey: new Map(
          graph.map((e) => [String(e.canonicalEdgeId), String(e.canonicalEdgeId)]),
        ),
      };
      const dirtySet = new Set(dirtyIds ?? []);
      const waveSizes: number[] = [];
      let snap = await buildEffectiveMids({
        pricing,
        weth: WETH,
        entryTokens,
        fixedWethInput: 10_000_000_000_000_000n,
        maxInputPathHops: 4,
        gasCostWei: null,
        enumerationSpreadBps: 0,
        concurrency: 64,
        control: {},
        previous,
        touchedStateKeys: previous ? new Set(graph.map((e) => String(e.canonicalEdgeId))) : undefined,
        disabledEdgeIds: new Set(disabled),
        ...(dirtyIds !== undefined
          ? {
              poolPriceRefreshPlan: useFastIndex
                ? {
                    planOwner,
                    shouldRefresh: (e) => dirtySet.has(String(e.canonicalEdgeId)),
                    candidateRefreshEdgeIds: () => dirtySet,
                  }
                : {
                    shouldRefresh: (e) => dirtySet.has(String(e.canonicalEdgeId)),
                  },
            }
          : {}),
        prepareQuote: async (ids) => {
          waveSizes.push(ids.size);
        },
        quote: async (req) => {
          const out = await pre.quoteEffective({
            ...req,
            entryTokens,
            edges: graph,
            prepareQuote: async () => {},
            sessionFor,
          });
          assert(out);
          return out;
        },
      });
      waveCounts.push(waveSizes);
      if (decorateColumns) {
        const cols = new Map<string, { eth: any }>();
        for (const [id, r] of snap.rows) {
          if (r.status === "quoted") {
            cols.set(id, { eth: Object.freeze({ ethPerIn: 1, ethPerOut: 1 }) });
          }
        }
        if (cols.size > 0) snap = withEffectiveRowColumns(snap, cols);
      }
      return snap;
    };

    return { step, waveCounts };
  };

  const fast = makeRunner(true);
  const full = makeRunner(false);

  const incremental = new BackrunOverlayGraph();
  let previous: EffectiveMidSnapshot | undefined;
  let tracked = new Set<string>();
  const assertSnapshotsEqual = (a: EffectiveMidSnapshot, b: EffectiveMidSnapshot, label: string) => {
    const publication = (s: EffectiveMidSnapshot) => ({
      graph: { edges: graph }, sourceBlock: s.source.number, sourceBlockHash: s.source.hash,
      generation: s.source.generation, effectiveMids: s,
    });
    incremental.applyPricing(publication(a));
    const cold = new BackrunOverlayGraph();
    cold.applyPricing(publication(b));
    assert.equal(incremental.quotedEdgeCount, cold.quotedEdgeCount, label);
    assert.equal(incremental.historicalEdgeCount, cold.historicalEdgeCount, label);
    const edits = previous && effectiveSearchPriceMembershipChanges(a, previous, graph);
    if (a.source.number >= 102) assert(edits, label);
    if (edits) {
      for (const k of edits.removed) tracked.delete(k);
      for (const k of edits.added) tracked.add(k);
    } else tracked = new Set(effectiveSearchPriceIds(a, graph));
    assert.deepEqual(tracked, effectiveSearchPriceIds(b, graph), label);
    for (const id of a.rows.keys()) {
      assert.deepEqual(incremental.getQuote(id), cold.getQuote(id), label + " " + id);
    }
    previous = a;
    assert.equal(a.rows.size, b.rows.size, `${label}: rows.size`);
    for (const [key, ra] of a.rows) {
      const rb = b.rows.get(key);
      assert(rb, `${label}: missing row ${key}`);
      assert.equal(ra.status, rb.status, `${label}: status ${key}`);
      assert.equal(ra.amountIn, rb.amountIn, `${label}: amountIn ${key}`);
      assert.equal(ra.amountOut, rb.amountOut, `${label}: amountOut ${key}`);
      assert.equal(ra.effectiveMid, rb.effectiveMid, `${label}: effectiveMid ${key}`);
      assert.equal(
        ra.executionVerification?.receiptHash,
        rb.executionVerification?.receiptHash,
        `${label}: receiptHash ${key}`,
      );
      assert.equal(ra.failureEvidence, rb.failureEvidence, `${label}: failureEvidence ${key}`);
    }
    const rankA = effectiveHistoricalRankingById(a, graph)!;
    const rankB = effectiveHistoricalRankingById(b, graph)!;
    assert.equal(rankA.size, rankB.size, `${label}: rankOnly.size`);
    for (const [key, ea] of rankA) {
      const eb = rankB.get(key);
      assert(eb, `${label}: missing rank entry ${key}`);
      assert.deepEqual(ea.hint, eb.hint, `${label}: hint ${key}`);
    }
    const repA = exportEffectiveMidReplayState(a);
    const repB = exportEffectiveMidReplayState(b);
    assert.deepEqual(
      new Map(repA.poolOrigins ?? []),
      new Map(repB.poolOrigins ?? []),
      `${label}: poolOrigins`,
    );
  };

  const stripWall = ({ wallMs: _w, ...rest }: ReturnType<typeof exportEffectiveMidReplayDelta>) => rest;

  // Block 100: Cold bootstrap
  let sFast = await fast.step(100, undefined, undefined, [], true);
  let sFull = await full.step(100, undefined, undefined, [], true);
  assertSnapshotsEqual(sFast, sFull, "b100-cold");

  // Block 101: Initial transition to steady-state poolPlan (0 dirty)
  const prevFast100 = sFast;
  const prevFull100 = sFull;
  sFast = await fast.step(101, sFast, [], [], true);
  sFull = await full.step(101, sFull, [], [], true);
  assertSnapshotsEqual(sFast, sFull, "b101-clean-transition");
  assert.deepEqual(
    stripWall(exportEffectiveMidReplayDelta(sFast, prevFast100)),
    stripWall(exportEffectiveMidReplayDelta(sFull, prevFull100)),
  );

  // Block 102: Heavy multi-hop dirty set across Hops 0, 1, 2, 3, 4 + reverse resource-sharing edge
  const dirty102 = [
    "bridge-usdc-1",
    "rev-usdc-1",
    "h1-usdc-0",
    "h1-usdc-5",
    "h1-usdt-3",
    "h2-a-0",
    "h2-b-7",
    "h3-a-0",
    "h3-b-4",
    "h4-exit-0",
    "h4-exit-12",
    "orphan-3",
  ];
  const prevFast101 = sFast;
  const prevFull101 = sFull;
  sFast = await fast.step(102, sFast, dirty102, [], true);
  sFull = await full.step(102, sFull, dirty102, [], true);
  assertSnapshotsEqual(sFast, sFull, "b102-multihop-1wave");
  // Verify ALL 11 reachable dirty edges across hops 0..4 were dispatched in ONE SINGLE WAVE!
  assert.deepEqual(fast.waveCounts.at(-1), [11], "expected 1 single wave for all 11 reachable dirty hops");
  assert.deepEqual(
    stripWall(exportEffectiveMidReplayDelta(sFast, prevFast101)),
    stripWall(exportEffectiveMidReplayDelta(sFull, prevFull101)),
  );

  // Block 103: Toggle disabledEdgeIds (disable bridge-usdc-2 + h2-a-0, then re-enable next block)
  const prevFast102 = sFast;
  const prevFull102 = sFull;
  sFast = await fast.step(103, sFast, ["h1-usdc-2", "h3-a-2"], ["bridge-usdc-2", "h2-a-0"], true);
  sFull = await full.step(103, sFull, ["h1-usdc-2", "h3-a-2"], ["bridge-usdc-2", "h2-a-0"], true);
  assertSnapshotsEqual(sFast, sFull, "b103-disabled-toggle");
  assert.deepEqual(
    stripWall(exportEffectiveMidReplayDelta(sFast, prevFast102)),
    stripWall(exportEffectiveMidReplayDelta(sFull, prevFull102)),
  );

  // Block 104: Prefix failure fallback (bridge-usdc-1 fails -> falls back to bridge-usdc-2!) + target revert
  failFirstBridgeAt104 = true;
  forceRevertTargetAt104 = new Set(["h1-usdc-10"]);
  const prevFast103 = sFast;
  const prevFull103 = sFull;
  sFast = await fast.step(104, sFast, ["h1-usdc-9", "h1-usdc-10", "h3-a-3", "rev-usdc-1"], [], true);
  sFull = await full.step(104, sFull, ["h1-usdc-9", "h1-usdc-10", "h3-a-3", "rev-usdc-1"], [], true);
  assert.equal(sFast.rows.get("h1-usdc-9")?.status, "quoted", "falls back to bridge-usdc-2 and succeeds");
  assert.equal(sFast.rows.get("h1-usdc-10")?.status, "quote-failed", "target revert after prefix fallback");
  assert.equal(sFast.rows.get("h3-a-3")?.status, "missing-valuation", "deep child without alternate bridge becomes dirtyUnfunded");
  assertSnapshotsEqual(sFast, sFull, "b104-prefix-fallback-and-target-revert");
  assert.deepEqual(
    stripWall(exportEffectiveMidReplayDelta(sFast, prevFast103)),
    stripWall(exportEffectiveMidReplayDelta(sFull, prevFull103)),
  );

  // Block 105: Exhausted prefix -> dirtyUnfunded (both bridge-usdc-1 fails AND bridge-usdc-2 disabled)
  const prevFast104 = sFast;
  const prevFull104 = sFull;
  failFirstBridgeAt104 = false;
  forceRevertTargetAt104 = new Set();
  // Touch h1-usdc-11 while disabling BOTH bridge-usdc-1 and bridge-usdc-2 -> dirtyUnfunded!
  sFast = await fast.step(105, sFast, ["h1-usdc-11"], ["bridge-usdc-1", "bridge-usdc-2"], true);
  sFull = await full.step(105, sFull, ["h1-usdc-11"], ["bridge-usdc-1", "bridge-usdc-2"], true);
  assert.equal(sFast.rows.get("h1-usdc-11")?.status, "missing-valuation");
  assertSnapshotsEqual(sFast, sFull, "b105-dirtyUnfunded");
  assert.deepEqual(
    stripWall(exportEffectiveMidReplayDelta(sFast, prevFast104)),
    stripWall(exportEffectiveMidReplayDelta(sFull, prevFull104)),
  );

  // Block 106: Clean steady-state carry after re-enabling disabled edges
  sFast = await fast.step(106, sFast, [], [], true);
  sFull = await full.step(106, sFull, [], [], true);
  assertSnapshotsEqual(sFast, sFull, "b106-post-recovery-clean");
});

test("BatchProbe returnData codec decodes receipts, hop-attributed reverts, and near-gas-cap flags; node simulation coalesces 75 concurrent probes into 1 eth_simulateV1", async () => {
  const executor = addr(0x7777);
  const origin = addr(0x8888);
  const legProg = hexlify(new RuntimeAmountProgram().directCall(addr(0x1234), "0x12345678").bytes());

  const c1 = compileStartupPrefix(
    {
      amount: 1000n,
      legs: [
        { tokenIn: WETH, tokenOut: USDC, program: legProg },
        { tokenIn: USDC, tokenOut: USDT, program: legProg },
      ],
      maxInputPathHops: 4,
    },
    executor,
  );
  const c2 = compileStartupPrefix(
    {
      amount: 1000n,
      legs: [{ tokenIn: WETH, tokenOut: WBTC, program: legProg }],
      maxInputPathHops: 4,
    },
    executor,
  );
  const c3 = compileStartupPrefix(
    {
      amount: 1000n,
      legs: [{ tokenIn: WETH, tokenOut: USDC, program: legProg }],
      maxInputPathHops: 4,
    },
    executor,
  );

  const b1 = buildStartupBatchItem(c1, true)!;
  const b2 = buildStartupBatchItem(c2, true)!;
  const b3 = buildStartupBatchItem(c3, true)!;
  assert(b1 && b2 && b3);
  const batchData = encodeStartupBatchCalldata([b1, b2, b3]);
  assert(batchData.startsWith("0xba7c0000"));

  // Item 1: success with 3 receipts (hop -1 encoded as c1.fundingContext, then 0, 1)
  const rcptWords = concat([
    ABI.encode(["uint256", "uint256", "uint256", "uint256"], [BigInt(c1.fundingContext), 1000n, 1000n, 1000n]),
    ABI.encode(["uint256", "uint256", "uint256", "uint256"], [0n, 1000n, 2500n, 1000n]),
    ABI.encode(["uint256", "uint256", "uint256", "uint256"], [1n, 2500n, 2499n, 2500n]),
  ]);
  const item1Body = concat([
    ABI.encode(["uint256", "uint256", "uint256", "uint256"], [0xba7c0001n, 1n, 220_000n, 3n]),
    rcptWords,
  ]);
  // Item 2: unattributed OOG revert near gasCap -> nearGasCap = true
  const item2Body = ABI.encode(
    ["uint256", "uint256", "uint256", "uint256"],
    [0xba7c0001n, 0n, STARTUP_BATCH_ITEM_GAS_CAP - 50_000n, 0n],
  );
  // Item 3: ordinary empty revert far below gasCap -> nearGasCap = false
  const item3Body = ABI.encode(
    ["uint256", "uint256", "uint256", "uint256"],
    [0xba7c0001n, 0n, 95_000n, 0n],
  );

  const encodedReturn = concat([
    ABI.encode(["uint256"], [3n]),
    ABI.encode(["uint256"], [BigInt(getBytes(item1Body).length)]),
    item1Body,
    ABI.encode(["uint256"], [BigInt(getBytes(item2Body).length)]),
    item2Body,
    ABI.encode(["uint256"], [BigInt(getBytes(item3Body).length)]),
    item3Body,
  ]);

  const decoded = decodeStartupBatchReturnData(encodedReturn, [b1, b2, b3], "unit-test");
  assert.equal(decoded.length, 3);
  assert.equal(decoded[0]!.ok, true);
  assert.equal(decoded[0]!.nearGasCap, false);
  assert.equal(decoded[0]!.receipts.length, 3);
  assert.equal(decoded[0]!.receipts[2]!.amountOut, 2499n);
  assert.equal(decoded[1]!.ok, false);
  assert.equal(decoded[1]!.nearGasCap, true);
  assert.equal(decoded[2]!.ok, false);
  assert.equal(decoded[2]!.nearGasCap, false);

  // Verify HTTP JSON-RPC coalescing: 75 concurrent probes -> 1 eth_getBlockByNumber + 1 eth_simulateV1 (3 calls: 30 + 30 + 15)
  let simulateRpcCount = 0;
  let blockHeaderRpcCount = 0;
  let quoteOffset = 0n;
  const observedCallCounts: number[] = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.setHeader("content-type", "application/json");
      if (body.method === "eth_getBlockByNumber") {
        blockHeaderRpcCount++;
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              number: "0x64",
              hash: b32(100),
              parentHash: b32(99),
              timestamp: "0x65000000",
              baseFeePerGas: "0x3b9aca00",
              gasUsed: "0x100000",
              gasLimit: "0x3938700",
              mixHash: b32(77),
              transactions: [],
            },
          }),
        );
        return;
      }
      if (body.method === "eth_simulateV1") {
        simulateRpcCount++;
        const calls = body.params[0].blockStateCalls[0].calls as Array<{ input?: string; data?: string }>;
        observedCallCounts.push(calls.length);
        const callResults = calls.map((call, cIdx) => {
          const raw = getBytes((call.input ?? call.data)!);
          // Parse item count in runBatch stream: [0xba7c0000:4] then [amount:32][gasCap:32][len:32][data:len]
          let off = 4;
          const itemBodies: string[] = [];
          let itemIdx = 0;
          while (off < raw.length) {
            const amt = BigInt(hexlify(raw.slice(off, off + 32)));
            const cdLen = Number(BigInt(hexlify(raw.slice(off + 64, off + 96))));
            off += 96 + cdLen;
            const outAmt = amt + BigInt(cIdx * 100 + itemIdx + 1) + quoteOffset;
            const rWords = concat([
              ABI.encode(["uint256", "uint256", "uint256", "uint256"], [1n, amt, amt, amt]),
              ABI.encode(["uint256", "uint256", "uint256", "uint256"], [0n, amt, outAmt, amt]),
            ]);
            const ib = concat([
              ABI.encode(["uint256", "uint256", "uint256", "uint256"], [0xba7c0001n, 1n, 110_000n, 2n]),
              rWords,
            ]);
            itemBodies.push(ib);
            itemIdx++;
          }
          const retPayload = concat([
            ABI.encode(["uint256"], [BigInt(itemBodies.length)]),
            ...itemBodies.flatMap((ib) => [ABI.encode(["uint256"], [BigInt(getBytes(ib).length)]), ib]),
          ]);
          return {
            status: "0x1",
            gasUsed: "0x300000",
            returnData: retPayload,
            logs: [],
          };
        });
        const bo = body.params[0].blockStateCalls[0].blockOverrides;
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: [
              {
                number: bo.number,
                parentHash: b32(100),
                timestamp: bo.time,
                gasLimit: bo.gasLimit,
                baseFeePerGas: bo.baseFeePerGas,
                calls: callResults,
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 500;
      res.end(JSON.stringify({ error: "unexpected method " + body.method }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const nodeSim = createStartupNodeSimulation({
      rpcUrl: `http://127.0.0.1:${port}`,
      chainId: 1n,
      executor,
      transactionOrigin: origin,
      scheduler: new RethTransportScheduler({ capacity: 16, producerReserved: 8 }),
    });
    const source = { number: 100, hash: b32(100), generation: 1 };
    const ctl = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 15_000 };
    const promises = Array.from({ length: 75 }, (_, i) =>
      nodeSim({
        source,
        amount: BigInt(10_000 + i),
        legs: [{ tokenIn: WETH, tokenOut: USDC, program: legProg }],
        maxInputPathHops: 4,
        control: ctl,
        callerAuthority: { executor, transactionOrigin: origin },
      }),
    );
    const results = await Promise.all(promises);
    assert.equal(blockHeaderRpcCount, 1, "1 block header RPC");
    assert.equal(simulateRpcCount, 1, "75 concurrent probes coalesced into 1 single eth_simulateV1 RPC!");
    assert.deepEqual(observedCallCounts, [3], "packed as 3 calls (30 + 30 + 15) inside blockStateCalls[0]");
    for (let i = 0; i < 75; i++) {
      const r = results[i]!;
      assert.equal(r.kind, "success");
      const cIdx = Math.floor(i / 30);
      const itemIdx = i % 30;
      assert.equal(r.receipts[1]!.amountIn, BigInt(10_000 + i));
      assert.equal(r.receipts[1]!.amountOut, BigInt(10_000 + i + cIdx * 100 + itemIdx + 1));
    }
    assert.equal(nodeSim.stats().requests, 2, "1 header + 1 simulate RPC recorded");
    assert.equal(nodeSim.stats().simulations, 1, "1 simulate RPC recorded");

    const sim = new EthSimulateV1Simulator(`http://127.0.0.1:${port}`, executor, origin);
    const header = { ...source, parentHash: b32(99), timestamp: 1700000000, gasUsed: 10_000_000n,
      gasLimit: 60_000_000n, baseFeePerGas: 10n, transactionHashes: [] };
    const input = { amount: 1000n, legs: [{ tokenIn: WETH, tokenOut: USDC, program: legProg }] };
    const probe = async (slotValue: number) => {
      const result = await sim.simulateStartupPrefixBatch([input, structuredClone(input)], {
        source, header, extraStateDiffOverrides: { [addr(3)]: { [b32(0)]: b32(slotValue) } },
      }, ctl);
      assert.equal(result[0]!.scriptHash, keccak256(compileStartupPrefix(input, executor).scriptHex));
      assert.equal(result[0]!.receipts[1]!.amountIn, input.amount);
      assert.equal(result[1]!.receipts[1]!.amountOut, input.amount + 2n);
      return result[0]!.scriptHash;
    };
    const first = await probe(1);
    assert.equal(await probe(2), first);
    input.amount++;
    const resized = await probe(3);
    assert.notEqual(resized, first);
    input.legs[0]!.program = "0x0102";
    assert.notEqual(await probe(4), resized);
    input.legs[0]!.tokenIn = USDT;
    await assert.rejects(probe(5), /continuity/);
    assert.equal(simulateRpcCount, 5, "cached programs never skip measurement or admit malformed input");

    // Price refreshes supply a hop policy but no victim prefix or external diff.
    // Each repeated script still needs its own RPC and receipt from the current state.
    const priced = { amount: 2000n, legs: [{ tokenIn: WETH, tokenOut: USDC, program: legProg }], maxInputPathHops: 4 };
    for (const offset of [10n, 17n]) {
      quoteOffset = offset;
      const [out] = await sim.simulateStartupPrefixBatch([priced, structuredClone(priced)], { source, header }, ctl);
      assert.equal(out!.scriptHash, keccak256(compileStartupPrefix(priced, executor).scriptHex));
      assert.equal(out!.receipts[1]!.amountOut, priced.amount + 1n + offset);
    }
    const malformed = { ...priced, maxInputPathHops: NaN };
    await assert.rejects(sim.simulateStartupPrefixBatch([malformed, priced], { source, header }, ctl), /input path hops/);
    const multi = { ...priced, maxInputPathHops: 0,
      legs: [...priced.legs, { tokenIn: USDC, tokenOut: USDT, program: legProg }] };
    await assert.rejects(sim.simulateStartupPrefixBatch([multi, priced], { source, header }, ctl), /invalid startup prefix/);
    assert.equal(simulateRpcCount, 7);
  } finally {
    server.close();
  }
});
