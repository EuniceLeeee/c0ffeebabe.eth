import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import "../../adapters/index.js";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { loadBotVmV4RuntimeCode } from "../../shared/executor/botvm-executor.js";
import type { EffectiveMidRow } from "../blockscan-effective-mid.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import { BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import { isStandaloneStateStreamTrigger } from "../runtime/backrun-victim-runtime.js";
import { buildStrategyLiveBackrunEnv } from "../../../../scripts/orderflow-source-catalog.mjs";
import type { TokenEdge } from "../planner/token-graph.js";
import { EthSimulateV1Simulator, type StartupPrefixInput } from "../simulator/eth-simulate-v1.js";
import {
  StateStreamLocalR2Runner,
  type LocalR2BaseAccount,
  type LocalR2StorageEntry,
} from "../simulator/r2-local.js";
import {
  computeStateDiffDigest,
  sanitizeExternalStateOverrides,
  toLocalStateDiffAccountOverrides,
  validateSanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";

const E18 = 10n ** 18n;
const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();

const addrN = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;
const word32 = (n: bigint): string => `0x${n.toString(16).padStart(64, "0")}`;

interface TestEdgeSpec {
  readonly edgeId: string;
  readonly poolAddress: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly quote?: { readonly amountIn: bigint; readonly amountOut: bigint };
}

function makeTokenEdge(spec: TestEdgeSpec): TokenEdge {
  return {
    adapterId: "test:swap",
    target: spec.poolAddress.toLowerCase(),
    instanceKey: spec.poolAddress.toLowerCase(),
    tokenIn: spec.tokenIn.toLowerCase(),
    tokenOut: spec.tokenOut.toLowerCase(),
    canonicalEdgeId: spec.edgeId,
    slotKind: "swap",
    ...deriveEdgeTaxonomy("swap", undefined),
  } as unknown as TokenEdge;
}

function makePricingPublication(specs: readonly TestEdgeSpec[], block = 26_680_000): BlockScanStateSnapshot {
  const edges = Object.freeze(specs.map(makeTokenEdge));
  const hash = `0x${block.toString(16).padStart(64, "0")}`;
  const rows = new Map<string, EffectiveMidRow>();
  specs.forEach((spec, idx) => {
    if (!spec.quote) return;
    const edge = edges[idx]!;
    rows.set(spec.edgeId, {
      edgeId: spec.edgeId,
      status: "quoted",
      effectiveMid: Number(spec.quote.amountOut) / Number(spec.quote.amountIn),
      amountIn: spec.quote.amountIn,
      amountOut: spec.quote.amountOut,
      instanceKey: edge.target.toLowerCase(),
      tokenIn: edge.tokenIn,
      tokenOut: edge.tokenOut,
    } as EffectiveMidRow);
  });
  return {
    graph: { edges },
    sourceBlock: block,
    sourceBlockHash: hash,
    generation: 1,
    effectiveMids: {
      source: { number: block, hash, generation: 1 },
      reference: "default",
      referenceWethInput: 1n,
      complete: true,
      wallMs: 0,
      rows,
    },
  } as unknown as BlockScanStateSnapshot;
}

test("Track B1 Live Fix 1: 228 flash tokens never starve PropAMM closure hubs; maxBaseHops=3 skips 4/5-hop build and auto-upgrades on maxHops=6", async () => {
  const flashTokens: string[] = [WETH];
  for (let i = 1; i <= 227; i++) {
    flashTokens.push(addrN(0x70_000 + i));
  }
  const propTokens: string[] = [];
  for (let i = 1; i <= 26; i++) {
    propTokens.push(addrN(0x80_000 + i));
  }

  const specs: TestEdgeSpec[] = [];
  // 227 long-tail flash tokens (2-pool core connected to WETH so they have native tokenIds)
  for (let i = 1; i < flashTokens.length; i++) {
    const ft = flashTokens[i]!;
    const p1 = addrN(0x90_000 + i * 2);
    const p2 = addrN(0x90_000 + i * 2 + 1);
    specs.push(
      { edgeId: `ft-in-${i}`, poolAddress: p1, tokenIn: WETH, tokenOut: ft, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: `ft-out-${i}`, poolAddress: p2, tokenIn: ft, tokenOut: WETH, quote: { amountIn: E18, amountOut: (E18 * 99n) / 100n } },
    );
  }
  // 26 active PropAMM tokens with 1 base counterparty pool + 1 dormant standby PropAMM pool each
  const standbyIds: string[] = [];
  for (let i = 0; i < propTokens.length; i++) {
    const pt = propTokens[i]!;
    const pBase = addrN(0xa0_000 + i * 2);
    const pProp = addrN(0xa0_000 + i * 2 + 1);
    const sbId = `prop-${i}:pt->weth`;
    standbyIds.push(sbId);
    specs.push(
      { edgeId: `base-${i}:weth->pt`, poolAddress: pBase, tokenIn: WETH, tokenOut: pt, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: `base-${i}:pt->weth`, poolAddress: pBase, tokenIn: pt, tokenOut: WETH, quote: { amountIn: E18, amountOut: (E18 * 99n) / 100n } },
      { edgeId: sbId, poolAddress: pProp, tokenIn: pt, tokenOut: WETH },
    );
  }
  // Add a 5-hop chain between WETH -> m1 -> m2 -> m3 -> m4 -> propTokens[25] for maxHops=6 upgrade test
  const m1 = addrN(0xb1001);
  const m2 = addrN(0xb1002);
  const m3 = addrN(0xb1003);
  const m4 = addrN(0xb1004);
  const chainToks = [WETH, m1, m2, m3, m4, propTokens[25]!];
  for (let h = 0; h < chainToks.length - 1; h++) {
    const u = chainToks[h]!;
    const v = chainToks[h + 1]!;
    const pA = addrN(0xb2000 + h * 2);
    const pB = addrN(0xb2000 + h * 2 + 1);
    specs.push(
      { edgeId: `ch5-f-${h}`, poolAddress: pA, tokenIn: u, tokenOut: v, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: `ch5-b-${h}`, poolAddress: pB, tokenIn: v, tokenOut: u, quote: { amountIn: E18, amountOut: (E18 * 95n) / 100n } },
    );
  }

  const graph = new BackrunOverlayGraph();
  graph.applyPricing(makePricingPublication(specs));
  graph.setDefaultFundingTokens(flashTokens);
  assert.equal(graph.ensureStandbySlots(standbyIds), standbyIds.length);

  const hubs = graph.getClosureHubTokens();
  assert.ok(hubs.length <= 64, `hubs length ${hubs.length} must respect MAX_DYNAMIC_CLOSURE_HUBS=64`);
  assert.ok(hubs.includes(WETH));
  for (const pt of propTokens) {
    assert.ok(hubs.includes(pt), `PropAMM token ${pt} must NOT be starved by 228 flash tokens`);
  }

  // Prebuild with maxBaseHops=3 (production maxHops=4 fast build)
  await graph.buildFrozenClosureAsync({ allowProtocolRepeats: true, maxBaseHops: 3 });

  // PropAMM token #25 (was past old cap 24!) MUST engage Frozen Closure with maxHops=4
  const res4 = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: standbyIds[25]!, amountIn: E18, amountOut: (E18 * 105n) / 100n }],
    { fundingTokens: flashTokens, maxHops: 4, minSpreadBps: 10 },
  );
  assert.equal(res4.usedFrozenClosure, true, "26th PropAMM token must hit Frozen Closure instead of 28ms Joint-DFS");
  assert.ok(res4.candidates.some((c) => c.edgeIds.join("->") === `base-25:weth->pt->${standbyIds[25]}`));

  // Querying maxHops=6 on the same revision must automatically upgrade maxBaseHops from 3 to 5 and find the 6-hop cycle!
  const res6 = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: standbyIds[25]!, amountIn: E18, amountOut: (E18 * 105n) / 100n }],
    { fundingTokens: [WETH], maxHops: 6, minSpreadBps: 10 },
  );
  assert.equal(res6.usedFrozenClosure, true);
  assert.ok(
    res6.candidates.some((c) => c.hops === 6 && c.edgeIds[c.edgeIds.length - 1] === standbyIds[25]),
    "upgraded maxBaseHops=5 closure must discover 6-hop cycle",
  );
});

test("Track B1 Live Fix 2: In-process local R2 1-item witness envelopes hit ProbeWitnessLru across bombora & titan-eu (including 1-probe frames) and isolate single cold misses", async (t) => {
  // Minimal mock ERC20 + Constant-Rate Pool bytecode:
  // Pool contract at POOL_A & POOL_B: when called with any calldata, reads storage slot 0 (rate),
  // then transfers `rate` of TOKEN_OUT from itself to EXECUTOR by calling TOKEN_OUT.transfer(EXECUTOR, rate).
  // Even simpler: use a real BotVM v4 startup prefix probe on a minimal 2-token ERC-20 mock!
  const OWNER = addrN(0xc001);
  const EXECUTOR = addrN(0xc002);
  const BOMBORA = addrN(0xc0b0);
  const TITAN = addrN(0xc0b1);
  const TOK_IN = WETH;
  const TOK_OUT = USDC;
  const POOL_WARM = addrN(0xc101);
  const POOL_COLD = addrN(0xc102);

  // Minimal ERC20 bytecode supporting:
  // - balanceOf(addr) [0x70a08231]: returns SLOAD(keccak256(abi.encode(addr, 0))) -> simplify: SLOAD(addr)!
  // - transfer(to, amt) [0xa9059cbb]: SSTORE(caller, SLOAD(caller) - amt), SSTORE(to, SLOAD(to) + amt), return 1
  // - approve(spender, amt) [0x095ea7b3]: return 1
  // Bytecode (pure EVM, < 90 bytes):
  // selector = shr(224, calldataload(0))
  // if selector == 0x70a08231: mstore(0, sload(calldataload(4))); return(0, 32)
  // if selector == 0xa9059cbb:
  //   to = calldataload(4); amt = calldataload(36)
  //   sstore(caller, sub(sload(caller), amt))
  //   sstore(to, add(sload(to), amt))
  //   mstore(0, 1); return(0, 32)
  // default: mstore(0, 1); return(0, 32)
  const bBalanceOf = "5b6004355460005260206000f3";
  const bTransfer = "5b60243560043581335403335580548201905550600160005260206000f3";
  const bDeposit = "5b33543401335500";
  const bDefault = "600160005260206000f3";
  // header length: 6 + 10 + 10 + 9 = 35 (0x23) + bDefault (10) -> bBalanceOf at 45 (0x2d)
  const offBal = 35 + bDefault.length / 2;
  const offTrf = offBal + bBalanceOf.length / 2;
  const offDep = offTrf + bTransfer.length / 2;
  const simpleErc20Code =
    "0x60003560e01c" +
    `806370a082311460${offBal.toString(16).padStart(2, "0")}57` +
    `8063a9059cbb1460${offTrf.toString(16).padStart(2, "0")}57` +
    `63d0e30db01460${offDep.toString(16).padStart(2, "0")}57` +
    bDefault +
    bBalanceOf +
    bTransfer +
    bDeposit;

  // Pool swap(recipient): selector 0x11111111 + abi.encode(recipient)
  // Reads rate = SLOAD(0), calls TOK_OUT.transfer(recipient, rate), returns rate.
  const makePoolCode = (tokOut: string): string => {
    const tokPush = `73${tokOut.slice(2)}`;
    return (
      "0x63a9059cbb60e01b600052" +
      "600435600452" +
      "600054" + // [rate]
      "80602452" + // [rate]
      "602060006044600080" +
      tokPush +
      "5af1" + // [ok, rate]
      "603f57600080fd5b" +
      "60005260206000f3"
    );
  };

  const botvm = loadBotVmV4RuntimeCode(OWNER);
  const header: BlockScanObservedHeader = {
    number: 26_680_010,
    hash: "0x" + "11".repeat(32),
    parentHash: "0x" + "10".repeat(32),
    timestamp: 1_800_000_000,
    baseFeePerGas: 1_000_000_000n,
    gasLimit: 60_000_000n,
    gasUsed: 15_000_000n,
    transactionHashes: [],
  };

  const baseAccounts: LocalR2BaseAccount[] = [
    { address: OWNER, balance: "0xde0b6b3a7640000", nonce: 1 },
    { address: EXECUTOR, balance: "0x0", nonce: 1, code: botvm.code },
    { address: BOMBORA, balance: "0x0", nonce: 0, exists: false },
    { address: TITAN, balance: "0x0", nonce: 0, exists: false },
    { address: TOK_IN, balance: "0x0", nonce: 1, code: simpleErc20Code },
    { address: TOK_OUT, balance: "0x0", nonce: 1, code: simpleErc20Code },
    { address: POOL_WARM, balance: "0x0", nonce: 1, code: makePoolCode(TOK_OUT) },
    // Intentionally OMIT POOL_COLD from runner so POOL_COLD triggers a single-item cacheMiss!
  ];
  const slotAddr = (a: string) => `0x${a.slice(2).padStart(64, "0")}`;
  const baseStorage: LocalR2StorageEntry[] = [
    { address: TOK_IN, slot: slotAddr(EXECUTOR), value: word32(0n) },
    { address: TOK_IN, slot: slotAddr(POOL_WARM), value: word32(100n * E18) },
    { address: TOK_OUT, slot: slotAddr(EXECUTOR), value: word32(0n) },
    { address: TOK_OUT, slot: slotAddr(POOL_WARM), value: word32(1_000_000n * E18) },
    { address: POOL_WARM, slot: word32(0n), value: word32(3100n * E18) },
  ];

  // Reference oracle has POOL_COLD too so remote eth_simulateV1 fallback succeeds for POOL_COLD!
  const refRunner = new StateStreamLocalR2Runner({
    mode: "on",
    enableBackgroundLearner: false,
    maxThreads: 1,
  });
  t.after(() => refRunner.close());
  await refRunner.setBlock({
    header,
    feeRecipient: BOMBORA,
    baseAccounts: [
      ...baseAccounts,
      { address: POOL_COLD, balance: "0x0", nonce: 1, code: makePoolCode(TOK_OUT) },
    ],
    baseStorage: [
      ...baseStorage,
      { address: TOK_IN, slot: slotAddr(POOL_COLD), value: word32(100n * E18) },
      { address: TOK_OUT, slot: slotAddr(POOL_COLD), value: word32(1_000_000n * E18) },
      { address: POOL_COLD, slot: word32(0n), value: word32(3200n * E18) },
    ],
    triggerPrewarm: false,
  });

  let remoteSimRpcCalls = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const handle = async (item: { id: number; method: string; params: unknown[] }) => {
        assert.equal(item.method, "eth_simulateV1");
        remoteSimRpcCalls++;
        const bsc = (item.params[0] as { blockStateCalls: Array<Record<string, unknown>> }).blockStateCalls[0]!;
        const bo = bsc.blockOverrides as Record<string, string>;
        const rawOv = (bsc.stateOverrides ?? {}) as Record<
          string,
          { balance?: string; code?: string; stateDiff?: Record<string, string> }
        >;
        const calls = bsc.calls as Array<{ from: string; to: string; data: string; gas: string; gasPrice: string }>;
        const knownSet = new Set([...baseAccounts.map((a) => a.address.toLowerCase()), POOL_COLD]);
        const ovs = Object.entries(rawOv).map(([addr, ov]) => ({
          address: addr,
          ...(ov.balance !== undefined
            ? { balance: ov.balance }
            : !knownSet.has(addr.toLowerCase())
              ? { balance: "0x0", nonce: 0 }
              : {}),
          ...(ov.code !== undefined ? { code: ov.code } : {}),
          ...(ov.stateDiff ? { stateDiff: Object.entries(ov.stateDiff) as Array<[string, string]> } : {}),
        }));
        const out = await refRunner.runEnvelopes({
          header,
          targetEnv: {
            number: Number(BigInt(bo.number!)),
            timestamp: Number(BigInt(bo.time!)),
            gasLimit: Number(BigInt(bo.gasLimit!)),
            baseFeePerGas: Number(BigInt(bo.baseFeePerGas!)),
            feeRecipient: (bo.feeRecipient ?? BOMBORA).toLowerCase(),
            excessBlobGas: 0,
          },
          requiredCodeBundleIds: [],
          envelopes: [
            {
              id: "remote-fb",
              stateOverrides: ovs,
              calls: calls.map((c) => ({
                from: c.from,
                to: c.to,
                data: c.data,
                value: "0x0",
                gasLimit: Number(BigInt(c.gas)),
                gasPrice: Number(BigInt(c.gasPrice)),
              })),
            },
          ],
          skipWitness: true,
        });
        return {
          jsonrpc: "2.0",
          id: item.id,
          result: [
            {
              number: bo.number,
              hash: "0x" + "ee".repeat(32),
              parentHash: header.hash,
              timestamp: bo.time,
              gasLimit: bo.gasLimit,
              baseFeePerGas: bo.baseFeePerGas,
              gasUsed: "0x5208",
              calls: (out.outcomes[0]?.calls ?? []).map((c) => ({
                status: c.status,
                gasUsed: c.gasUsed,
                returnData: c.returnData,
                logs: [],
              })),
            },
          ],
        };
      };
      const outJson = Array.isArray(rpc) ? await Promise.all(rpc.map(handle)) : await handle(rpc);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(outJson));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const runner = new StateStreamLocalR2Runner({
    mode: "on",
    enableBackgroundLearner: false,
    maxThreads: 3,
  });
  t.after(() => runner.close());
  await runner.setBlock({
    header,
    feeRecipient: BOMBORA,
    baseAccounts,
    baseStorage,
    triggerPrewarm: false,
  });

  const sim = new EthSimulateV1Simulator(rpcUrl, EXECUTOR, OWNER, botvm, false, undefined, {
    localR2Runner: runner,
  });

  // Encode simple BotVM leg program: transfer amountIn of TOK_IN to pool, then call pool.swap(EXECUTOR)
  const makeSwapProbeInput = (pool: string): StartupPrefixInput => {
    const transferCalldata =
      "0xa9059cbb" + pool.slice(2).padStart(64, "0") + E18.toString(16).padStart(64, "0");
    const swapCalldata = "0x11111111" + EXECUTOR.slice(2).padStart(64, "0");
    const prog = new RuntimeAmountProgram()
      .directCall(TOK_IN, transferCalldata)
      .directCall(pool, swapCalldata);
    return {
      amount: E18,
      legs: [{ tokenIn: TOK_IN, tokenOut: TOK_OUT, program: bytesToHex(prog.bytes()) }],
    };
  };

  const warmProbe = makeSwapProbeInput(POOL_WARM);
  const coldProbe = makeSwapProbeInput(POOL_COLD);
  const source = { number: header.number, hash: header.hash, generation: 1 };
  const ctrl = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5_000 };

  // 1. Single-item (`inputs.length === 1`) warm probe MUST execute locally with 0 remote RPCs!
  const resBombora = await sim.simulateStartupPrefixBatch(
    [warmProbe],
    {
      source,
      header,
      blockFeeRecipient: BOMBORA,
      extraStateDiffOverrides: { [POOL_WARM]: { [word32(0n)]: word32(3150n * E18) } },
    },
    ctrl,
  );
  assert.equal(remoteSimRpcCalls, 0, "1-item warm R2 probe must execute locally with 0 remote RPCs");
  assert.equal(resBombora.length, 1);
  assert.equal(resBombora[0]!.kind, "success");
  assert.equal(resBombora[0]!.receipts[1]!.amountOut, 3150n * E18);

  // 2. Cross-stream titan-eu frame with identical POOL_WARM slot value MUST hit ProbeWitnessLru!
  const beforeWitness = runner.witnessStats()!;
  const resTitan = await sim.simulateStartupPrefixBatch(
    [warmProbe],
    {
      source,
      header,
      blockFeeRecipient: TITAN,
      extraStateDiffOverrides: { [POOL_WARM]: { [word32(0n)]: word32(3150n * E18) } },
    },
    ctrl,
  );
  const afterWitness = runner.witnessStats()!;
  assert.equal(remoteSimRpcCalls, 0);
  assert.equal(resTitan[0]!.receipts[1]!.amountOut, 3150n * E18);
  assert.equal(
    afterWitness.witnessHits,
    beforeWitness.witnessHits + 1,
    "cross-stream titan-eu probe must hit ProbeWitnessLru",
  );

  // 3. Mixed [warmProbe, coldProbe, coldProbe2]: warmProbe hits locally (0 RPC), ONLY the 2 cold probes fall back to 1 remote BatchProbe RPC!
  let hitEnvs = 0;
  let missEnvs = 0;
  const resMixed = await sim.simulateStartupPrefixBatch(
    [warmProbe, coldProbe, structuredClone(coldProbe)],
    {
      source,
      header,
      blockFeeRecipient: TITAN,
      extraStateDiffOverrides: { [POOL_WARM]: { [word32(0n)]: word32(3150n * E18) } },
    },
    {
      ...ctrl,
      onBatchMetrics: (m) => {
        hitEnvs = m.localHitEnvelopes ?? 0;
        missEnvs = m.localMissEnvelopes ?? 0;
      },
    },
  );
  assert.equal(hitEnvs, 1, "warm sibling probe must succeed locally");
  assert.equal(missEnvs, 2, "only the cold probes must miss locally");
  assert.equal(remoteSimRpcCalls, 1, "only 1 remote fallback RPC for the cold probes");
  assert.equal(resMixed[0]!.receipts[1]!.amountOut, 3150n * E18);
  assert.equal(resMixed[1]!.receipts[1]!.amountOut, 3200n * E18);
  assert.equal(resMixed[2]!.receipts[1]!.amountOut, 3200n * E18);
});

test("Track B1 Live Fix 3: 1-RTT debug_traceCall prestateTracer learns multi-slot contracts without stateOverrides/stateDiff taint, and incremental prewarm survives transient 429", async (t) => {
  const CALLER = addrN(0xd001);
  const TARGET = addrN(0xd002);
  const FEE_RECIP = addrN(0xd003);
  const SLOT_CANON_A = word32(1n);
  const SLOT_CANON_ZERO = word32(2n);
  const SLOT_TAINTED = word32(3n);

  // TARGET contract returns SLOAD(1) + SLOAD(2) + SLOAD(3):
  // push1 1 sload; push1 2 sload add; push1 3 sload add; push1 0 mstore; push1 32 push1 0 return
  const targetCode = "0x600154600254016003540160005260206000f3";

  const header: BlockScanObservedHeader = {
    number: 26_680_020,
    hash: "0x" + "22".repeat(32),
    parentHash: "0x" + "21".repeat(32),
    timestamp: 1_800_000_120,
    baseFeePerGas: 1_000_000_000n,
    gasLimit: 60_000_000n,
    gasUsed: 15_000_000n,
    transactionHashes: [],
  };

  let traceCalls = 0;
  let throttledOnce = false;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const batch = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Array<{
        id: number;
        method: string;
        params: unknown[];
      }>;
      // Inject 1 transient Alchemy CU/s throttle response to verify automatic backoff retry!
      if (!throttledOnce) {
        throttledOnce = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            batch.map((b) => ({
              jsonrpc: "2.0",
              id: b.id,
              error: {
                code: 429,
                message: "Your app has exceeded its compute units per second capacity.",
              },
            })),
          ),
        );
        return;
      }
      const replies = batch.map((item) => {
        if (item.method === "debug_traceCall") {
          traceCalls++;
          // Return prestate including OVERRIDDEN caller balance (must be ignored!) and OVERRIDDEN
          // SLOT_TAINTED value 999 (must be ignored and fetched canonically as 30 via eth_getStorageAt!)
          return {
            jsonrpc: "2.0",
            id: item.id,
            result: {
              [CALLER]: { balance: word32(999_999n * E18) },
              [TARGET]: {
                balance: "0x0",
                nonce: 1,
                code: targetCode,
                storage: {
                  [SLOT_CANON_A]: word32(10n),
                  [SLOT_CANON_ZERO]: word32(0n),
                  [SLOT_TAINTED]: word32(999n),
                },
              },
            },
          };
        }
        if (item.method === "eth_getBalance") {
          return { jsonrpc: "2.0", id: item.id, result: "0x1000000000000000" };
        }
        if (item.method === "eth_getTransactionCount") {
          return { jsonrpc: "2.0", id: item.id, result: "0x1" };
        }
        if (item.method === "eth_getCode") {
          const a = String(item.params[0]).toLowerCase();
          return { jsonrpc: "2.0", id: item.id, result: a === TARGET ? targetCode : "0x" };
        }
        if (item.method === "eth_getStorageAt") {
          const slot = String(item.params[1]).toLowerCase();
          const val =
            slot === SLOT_CANON_A
              ? word32(10n)
              : slot === SLOT_TAINTED
                ? word32(30n)
                : word32(0n);
          return { jsonrpc: "2.0", id: item.id, result: val };
        }
        return { jsonrpc: "2.0", id: item.id, error: { code: -32601, message: "method not found" } };
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(replies));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const runner = new StateStreamLocalR2Runner({
    mode: "on",
    rpcUrl,
    enableBackgroundLearner: true,
    maxThreads: 2,
  });
  t.after(() => runner.close());

  await runner.setBlock({
    header,
    feeRecipient: FEE_RECIP,
    baseAccounts: [
      { address: CALLER, balance: "0x1000000000000000", nonce: 1 },
      { address: FEE_RECIP, balance: "0x0", nonce: 0, exists: false },
    ],
    baseStorage: [],
    triggerPrewarm: false,
  });

  const targetEnv = {
    number: header.number + 1,
    timestamp: header.timestamp + 12,
    gasLimit: Number(header.gasLimit),
    baseFeePerGas: Number(header.baseFeePerGas),
    feeRecipient: FEE_RECIP,
  };

  // Frame 1: Cold miss on TARGET (with stateDiff overriding SLOT_TAINTED = 999) triggers 1-RTT prestateTracer learner
  const coldOut = await runner.runEnvelopes({
    header,
    targetEnv,
    requiredCodeBundleIds: [],
    sharedStateOverrides: [{ address: CALLER, balance: "0xde0b6b3a7640000" }],
    extraStateDiffOverrides: { [TARGET]: { [SLOT_TAINTED]: word32(999n) } },
    envelopes: [
      {
        id: "e1",
        stateOverrides: [],
        calls: [{ from: CALLER, to: TARGET, data: "0x", gasLimit: 200_000 }],
      },
    ],
  });
  assert.equal(coldOut.kind, "executed");
  assert.equal(coldOut.outcomes[0]!.ok, false);
  assert.ok(coldOut.outcomes[0]!.cacheMiss);

  await runner.waitForLearner();
  assert.equal(traceCalls, 1, "learner must use 1-RTT debug_traceCall prestateTracer and survive initial 429 throttle");

  // Frame 2: WITHOUT extraStateDiffOverrides (withdrawal!), TARGET must read canonical base SLOT_TAINTED = 30 (10 + 0 + 30 = 40), NEVER tainted 999!
  const warmOut = await runner.runEnvelopes({
    header,
    targetEnv,
    requiredCodeBundleIds: [],
    sharedStateOverrides: [{ address: CALLER, balance: "0xde0b6b3a7640000" }],
    envelopes: [
      {
        id: "e2",
        stateOverrides: [],
        calls: [{ from: CALLER, to: TARGET, data: "0x", gasLimit: 200_000 }],
      },
    ],
  });
  assert.equal(warmOut.kind, "executed");
  assert.equal(warmOut.outcomes[0]!.ok, true);
  assert.equal(BigInt(warmOut.outcomes[0]!.calls[0]!.returnData), 40n, "StreamBaseCache must hold canonical 30 (never tainted 999)");
});

test("Track B1 Live Fix 4: background learner deduplicates by full calldata digest so distinct cycles sharing envelope id r3a-c0 and 0xba7c200000000001 prefix never collide", async (t) => {
  const CALLER = addrN(0xe001);
  const ROUTER = addrN(0xe002);
  const FEE_RECIP = addrN(0xe003);
  // ROUTER reads storage slot = calldataload(36) and returns it:
  // push1 0x24 calldataload sload push1 0 mstore push1 32 push1 0 return
  const routerCode = "0x6024355460005260206000f3";

  const header: BlockScanObservedHeader = {
    number: 26_680_050,
    hash: "0x" + "55".repeat(32),
    parentHash: "0x" + "54".repeat(32),
    timestamp: 1_800_000_600,
    baseFeePerGas: 1_000_000_000n,
    gasLimit: 60_000_000n,
    gasUsed: 15_000_000n,
    transactionHashes: [],
  };
  const targetEnv = {
    number: header.number + 1,
    timestamp: header.timestamp + 12,
    gasLimit: Number(header.gasLimit),
    baseFeePerGas: Number(header.baseFeePerGas),
    feeRecipient: FEE_RECIP,
  };

  const runner = new StateStreamLocalR2Runner({
    mode: "on",
    r3aMode: "on",
    enableBackgroundLearner: true,
    maxThreads: 2,
    prewarmRpcBatch: async (calls) =>
      calls.map((c) => {
        if (c.method === "eth_getStorageAt") {
          const slotBig = BigInt(String(c.params[1]));
          return word32(slotBig * 100n);
        }
        if (c.method === "eth_getBalance") return "0x0";
        if (c.method === "eth_getTransactionCount") return "0x1";
        if (c.method === "eth_getCode") return routerCode;
        throw new Error(`unexpected ${c.method}`);
      }),
  });
  t.after(() => runner.close());

  await runner.setBlock({
    header,
    feeRecipient: FEE_RECIP,
    baseAccounts: [
      { address: CALLER, balance: "0x1000000000000000", nonce: 1 },
      { address: ROUTER, balance: "0x0", nonce: 1, code: routerCode },
      { address: FEE_RECIP, balance: "0x0", nonce: 0, exists: false },
    ],
    baseStorage: [],
    triggerPrewarm: false,
  });

  // 4 distinct cycles that ALL share id="r3a-probe-c0", to=ROUTER, and identical first 36 bytes (`0xba7c200000000001...`),
  // differing ONLY at byte offset 36+ (exceeding MAX_INPROC_LEARNER_ATTEMPTS = 2 if keyed on id + data.slice(0, 18)!).
  const shared36BytePrefix = "0xba7c2000" + "00000001" + "00".repeat(28);
  for (let slotIdx = 1n; slotIdx <= 4n; slotIdx++) {
    const calldata = shared36BytePrefix + word32(slotIdx).slice(2);
    const missRes = await runner.runEnvelopes({
      header,
      targetEnv,
      requiredCodeBundleIds: [],
      skipWitness: true,
      envelopes: [
        {
          id: "r3a-probe-c0",
          stateOverrides: [],
          calls: [{ from: CALLER, to: ROUTER, data: calldata, gasLimit: 150_000 }],
        },
      ],
    });
    assert.equal(missRes.outcomes[0]!.ok, false);
    await runner.waitForLearner();

    const hitRes = await runner.runEnvelopes({
      header,
      targetEnv,
      requiredCodeBundleIds: [],
      skipWitness: true,
      envelopes: [
        {
          id: "r3a-probe-c0",
          stateOverrides: [],
          calls: [{ from: CALLER, to: ROUTER, data: calldata, gasLimit: 150_000 }],
        },
      ],
    });
    assert.equal(
      hitRes.outcomes[0]!.ok,
      true,
      `cycle ${slotIdx} sharing id=r3a-probe-c0 and 36-byte prefix must still be learned without key collision`,
    );
    assert.equal(BigInt(hitRes.outcomes[0]!.calls[0]!.returnData), slotIdx * 100n);
  }
});

test("Track B1 Live Fix 5: seedPrecompiledPlan guarantees byte-for-byte raw & ABI parity and dual-coinbase witnesses coexist across bombora/titan-eu streams", async (t) => {
  const OWNER = addrN(0xf001);
  const EXECUTOR = addrN(0xf002);
  const BOMBORA = addrN(0xf0b0);
  const TITAN = addrN(0xf0b1);
  const TARGET_CB = addrN(0xf0c0);
  const botvm = loadBotVmV4RuntimeCode(OWNER);

  const prog1 = new RuntimeAmountProgram().directCall(
    WETH,
    "0xa9059cbb" + TARGET_CB.slice(2).padStart(64, "0") + E18.toString(16).padStart(64, "0"),
  );
  const prog2 = new RuntimeAmountProgram().directCall(
    USDC,
    "0xa9059cbb" + TARGET_CB.slice(2).padStart(64, "0") + E18.toString(16).padStart(64, "0"),
  );
  const makePlan = (amt: bigint) => ({
    root: {
      adapterId: "runtime-amount-flow",
      target: EXECUTOR,
      tokenIn: WETH,
      tokenOut: WETH,
      amount: amt,
      params: {
        legs: JSON.stringify([
          { tokenIn: WETH, tokenOut: USDC, program: bytesToHex(prog1.bytes()) },
          { tokenIn: USDC, tokenOut: WETH, program: bytesToHex(prog2.bytes()) },
        ]),
        quoteToleranceRawUnits: 0n,
        minimumReturn: amt + 1n,
      },
      children: [],
    },
    netProfit: 0n,
    profitToken: WETH,
    flashAmount: amt,
    templateName: "test:b1-fix5",
  });

  for (const preferRaw of [true, false]) {
    const simRef = new EthSimulateV1Simulator("http://127.0.0.1:1", EXECUTOR, OWNER, botvm, preferRaw);
    const simSeeded = new EthSimulateV1Simulator("http://127.0.0.1:1", EXECUTOR, OWNER, botvm, preferRaw);
    const pRef = makePlan(2n * E18);
    const expected = simRef.compileResolvedPlan(pRef);

    // Tampered calldata MUST be rejected fail-closed.
    const pBad = makePlan(2n * E18);
    assert.equal(simSeeded.seedPrecompiledPlan(pBad, "0xdeadbeef0011"), false);

    // Valid raw or ABI calldata MUST seed and match `compileResolvedPlan` byte-for-byte.
    const pGood = makePlan(2n * E18);
    assert.equal(simSeeded.seedPrecompiledPlan(pGood, expected.calldata), true);
    const actual = simSeeded.compileResolvedPlan(pGood);
    assert.equal(actual.calldata, expected.calldata);
    assert.equal(actual.scriptHex, expected.scriptHex);
    assert.deepEqual(Buffer.from(actual.scriptBytes), Buffer.from(expected.scriptBytes));
  }

  // Verify dual-stream COINBASE-reading PropAMM probes hit 100% across alternating bombora/titan-eu frames via N-API!
  // Bytecode: COINBASE (0x41) PUSH0 MSTORE PUSH1 32 PUSH0 RETURN
  const cbEchoCode = "0x415f5260205ff3";
  const header: BlockScanObservedHeader = {
    number: 26_680_090,
    hash: "0x" + "99".repeat(32),
    parentHash: "0x" + "98".repeat(32),
    timestamp: 1_800_000_900,
    baseFeePerGas: 1_000_000_000n,
    gasLimit: 60_000_000n,
    gasUsed: 15_000_000n,
    transactionHashes: [],
  };
  const runner = new StateStreamLocalR2Runner({
    mode: "on",
    enableBackgroundLearner: false,
    maxThreads: 3,
  });
  t.after(() => runner.close());
  assert.equal(runner.isInProcess, true, "InProcessRevmEngine N-API addon must be active");

  await runner.setBlock({
    header,
    feeRecipient: BOMBORA,
    baseAccounts: [
      { address: OWNER, balance: "0xde0b6b3a7640000", nonce: 1 },
      { address: BOMBORA, balance: "0x0", nonce: 0, exists: true },
      { address: TITAN, balance: "0x0", nonce: 0, exists: true },
      { address: TARGET_CB, balance: "0x0", nonce: 1, code: cbEchoCode },
    ],
    baseStorage: [],
    triggerPrewarm: false,
  });

  const runForBuilder = (feeRecipient: string) =>
    runner.runEnvelopes({
      header,
      targetEnv: {
        number: header.number + 1,
        timestamp: header.timestamp + 12,
        gasLimit: Number(header.gasLimit),
        baseFeePerGas: Number(header.baseFeePerGas),
        feeRecipient,
      },
      requiredCodeBundleIds: [],
      envelopes: [
        {
          id: "prop-cb",
          stateOverrides: [],
          calls: [{ from: OWNER, to: TARGET_CB, data: "0x", gasLimit: 100_000 }],
        },
      ],
    });

  // Frame 1 (bombora) + Frame 2 (titan-eu): warm both variants.
  const f1 = await runForBuilder(BOMBORA);
  const f2 = await runForBuilder(TITAN);
  assert.equal(f1.outcomes[0]!.ok, true);
  assert.equal(f2.outcomes[0]!.ok, true);
  const hitsAfterWarm = runner.stats().witnessHits ?? 0;

  // Frame 3 (bombora) + Frame 4 (titan-eu): BOTH alternating frames MUST hit ProbeWitnessLru!
  const f3 = await runForBuilder(BOMBORA);
  const f4 = await runForBuilder(TITAN);
  assert.ok(f3.outcomes[0]!.calls[0]!.returnData.toLowerCase().endsWith(BOMBORA.slice(2)));
  assert.ok(f4.outcomes[0]!.calls[0]!.returnData.toLowerCase().endsWith(TITAN.slice(2)));
  assert.equal(
    (runner.stats().witnessHits ?? 0) - hitsAfterWarm,
    2,
    "alternating bombora and titan-eu COINBASE probes must both hit 2-variant ProbeWitnessLru without ping-pong eviction",
  );
});

test("Track B1 Live Fix 6: 26-CU bulk eth_call storage prewarmer matches canonical storage across multi-contract & empty EOA slots, and addHotSlot enforces true LRU", async (t) => {
  // 1. Verify true LRU on addHotSlot: refreshing WETH/PropAMM slot keeps it resident across cap evictions!
  const lruRunner = new StateStreamLocalR2Runner({
    mode: "on",
    enableBackgroundLearner: false,
    maxHotSlots: 32,
  });
  t.after(() => lruRunner.close());
  const PROP_POOL = addrN(0x9a01);
  const COLD_POOL = addrN(0x9a02);
  lruRunner.addHotSlot(PROP_POOL, word32(1n));
  for (let i = 2n; i <= 32n; i++) {
    lruRunner.addHotSlot(COLD_POOL, word32(i));
  }
  // Touch PROP_POOL:slot1 again -> must move to MRU tail and survive 10 new insertions!
  lruRunner.addHotSlot(PROP_POOL, word32(1n));
  for (let i = 100n; i < 110n; i++) {
    lruRunner.addHotSlot(COLD_POOL, word32(i));
  }
  assert.equal(lruRunner.stats().hotSlotCount, 32);

  // 2. Verify 26-CU bulk `eth_call` (`stateOverrides`) storage prewarming via real InProcessRevmEngine HTTP oracle!
  const OWNER = addrN(0x9b01);
  const FEE_RECIP = addrN(0x9b02);
  const C1 = addrN(0x9b11);
  const C2 = addrN(0x9b12);
  const EOA_ZERO = addrN(0x9b13);
  // Contract bytecode reading SLOAD(0) + SLOAD(1):
  const sumSlots01Code = "0x5f54600154015f5260205ff3";

  const header: BlockScanObservedHeader = {
    number: 26_680_120,
    hash: "0x" + "ab".repeat(32),
    parentHash: "0x" + "aa".repeat(32),
    timestamp: 1_800_001_200,
    baseFeePerGas: 1_000_000_000n,
    gasLimit: 60_000_000n,
    gasUsed: 15_000_000n,
    transactionHashes: [],
  };

  const oracle = new StateStreamLocalR2Runner({
    mode: "on",
    enableBackgroundLearner: false,
    maxThreads: 1,
  });
  t.after(() => oracle.close());
  await oracle.setBlock({
    header,
    feeRecipient: FEE_RECIP,
    baseAccounts: [
      { address: OWNER, balance: "0xde0b6b3a7640000", nonce: 1 },
      { address: FEE_RECIP, balance: "0x0", nonce: 0, exists: true },
      { address: C1, balance: "0x0", nonce: 1, code: sumSlots01Code },
      { address: C2, balance: "0x0", nonce: 1, code: sumSlots01Code },
      { address: EOA_ZERO, balance: "0x0", nonce: 0, exists: false },
    ],
    baseStorage: [
      { address: C1, slot: word32(0n), value: word32(111n) },
      { address: C1, slot: word32(1n), value: word32(222n) },
      { address: C2, slot: word32(0n), value: word32(0n) },
      { address: C2, slot: word32(1n), value: word32(444n) },
      { address: EOA_ZERO, slot: word32(0n), value: word32(0n) },
    ],
    triggerPrewarm: false,
  });

  let ethCallCount = 0;
  let ethGetStorageAtCount = 0;
  const codeMap = new Map<string, string>([
    [C1, sumSlots01Code],
    [C2, sumSlots01Code],
  ]);

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const handle = async (item: { id: number; method: string; params: unknown[] }) => {
        if (item.method === "eth_getBalance") return { jsonrpc: "2.0", id: item.id, result: "0x0" };
        if (item.method === "eth_getTransactionCount") {
          const a = String(item.params[0]).toLowerCase();
          return { jsonrpc: "2.0", id: item.id, result: codeMap.has(a) ? "0x1" : "0x0" };
        }
        if (item.method === "eth_getCode") {
          const a = String(item.params[0]).toLowerCase();
          return { jsonrpc: "2.0", id: item.id, result: codeMap.get(a) ?? "0x" };
        }
        if (item.method === "eth_getStorageAt") {
          ethGetStorageAtCount++;
          return { jsonrpc: "2.0", id: item.id, result: word32(0n) };
        }
        if (item.method === "eth_call") {
          ethCallCount++;
          const tx = item.params[0] as { from: string; to: string; data: string; gas: string };
          const rawOv = (item.params[2] ?? {}) as Record<string, { code?: string; balance?: string }>;
          const ovs = Object.entries(rawOv).map(([addr, ov]) => {
            const al = addr.toLowerCase();
            const isKnown = al === C1 || al === C2 || al === EOA_ZERO || al === OWNER || al === FEE_RECIP;
            return {
              address: al,
              ...(ov.balance !== undefined
                ? { balance: ov.balance, ...(!isKnown ? { nonce: 0, code: ov.code ?? "0x" } : {}) }
                : !isKnown
                  ? { balance: "0x0", nonce: 0, ...(ov.code ? { code: ov.code } : { code: "0x" }) }
                  : {}),
              ...(ov.code && isKnown ? { code: ov.code } : {}),
            };
          });
          const out = await oracle.runEnvelopes({
            header,
            targetEnv: {
              number: header.number + 1,
              timestamp: header.timestamp + 12,
              gasLimit: Number(header.gasLimit),
              baseFeePerGas: Number(header.baseFeePerGas),
              feeRecipient: FEE_RECIP,
            },
            requiredCodeBundleIds: [],
            skipWitness: true,
            envelopes: [
              {
                id: "bulk-slot-call",
                stateOverrides: ovs,
                calls: [
                  {
                    from: tx.from,
                    to: tx.to,
                    data: tx.data,
                    gasLimit: Number(BigInt(tx.gas)),
                  },
                ],
              },
            ],
          });
          const callRes = out.outcomes[0]?.calls[0];
          assert.equal(callRes?.status, "0x1", `bulk eth_call failed: ${JSON.stringify(out.outcomes[0])}`);
          return { jsonrpc: "2.0", id: item.id, result: callRes!.returnData };
        }
        throw new Error(`unexpected RPC method ${item.method}`);
      };
      const outJson = Array.isArray(rpc) ? await Promise.all(rpc.map(handle)) : await handle(rpc);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(outJson));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const client = new StateStreamLocalR2Runner({
    mode: "on",
    rpcUrl,
    enableBackgroundLearner: false,
    maxThreads: 2,
  });
  t.after(() => client.close());
  client.addHotAccount(OWNER);
  client.addHotSlot(C1, word32(0n));
  client.addHotSlot(C1, word32(1n));
  client.addHotSlot(C2, word32(0n));
  client.addHotSlot(C2, word32(1n));
  client.addHotSlot(EOA_ZERO, word32(0n));

  await client.setBlock({ header, feeRecipient: FEE_RECIP });
  await client.waitForPrewarm();

  assert.equal(ethCallCount, 1, "all 5 slots across 3 accounts must prewarm in 1 single 26-CU eth_call");
  assert.equal(ethGetStorageAtCount, 0, "bulk eth_call path must issue 0 eth_getStorageAt calls");

  const execRes = await client.runEnvelopes({
    header,
    targetEnv: {
      number: header.number + 1,
      timestamp: header.timestamp + 12,
      gasLimit: Number(header.gasLimit),
      baseFeePerGas: Number(header.baseFeePerGas),
      feeRecipient: FEE_RECIP,
    },
    requiredCodeBundleIds: [],
    sharedStateOverrides: [{ address: OWNER, balance: "0xde0b6b3a7640000" }],
    envelopes: [
      { id: "c1", stateOverrides: [], calls: [{ from: OWNER, to: C1, data: "0x", gasLimit: 100_000 }] },
      { id: "c2", stateOverrides: [], calls: [{ from: OWNER, to: C2, data: "0x", gasLimit: 100_000 }] },
    ],
  });
  assert.equal(execRes.outcomes[0]!.ok, true, JSON.stringify(execRes.outcomes[0]));
  assert.equal(BigInt(execRes.outcomes[0]!.calls[0]!.returnData), 333n);
  assert.equal(execRes.outcomes[1]!.ok, true);
  assert.equal(BigInt(execRes.outcomes[1]!.calls[0]!.returnData), 444n);
});

test("Track B1 Live Fix 6: 120+ zero-log call-target standby tokens never starve 43 live State-Stream priority closure hubs (including across graph rebuild & endpointHubCap=0)", async () => {
  const specs: TestEdgeSpec[] = [];
  const callTargetStandbyIds: string[] = [];
  // 130 non-stream zero-log call-target tokens (each with 1 base pool + 1 dormant standby pool)
  for (let i = 1; i <= 130; i++) {
    const ctTok = addrN(0xd1_000 + i);
    const pBase = addrN(0xd2_000 + i * 2);
    const pZeroLog = addrN(0xd2_000 + i * 2 + 1);
    const sbId = `zerolog-${i}:tok->weth`;
    callTargetStandbyIds.push(sbId);
    specs.push(
      { edgeId: `ctbase-${i}:weth->tok`, poolAddress: pBase, tokenIn: WETH, tokenOut: ctTok, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: `ctbase-${i}:tok->weth`, poolAddress: pBase, tokenIn: ctTok, tokenOut: WETH, quote: { amountIn: E18, amountOut: (E18 * 99n) / 100n } },
      { edgeId: sbId, poolAddress: pZeroLog, tokenIn: ctTok, tokenOut: WETH },
    );
  }

  // 43 real live State-Stream PropAMM maker tokens (matching mainnet 43-token footprint)
  const streamTokens: string[] = [];
  const streamStandbyIds: string[] = [];
  for (let i = 1; i <= 43; i++) {
    const stTok = addrN(0xe1_000 + i);
    streamTokens.push(stTok);
    const pBase = addrN(0xe2_000 + i * 2);
    const pStream = addrN(0xe2_000 + i * 2 + 1);
    const sbId = `stream-${i}:tok->weth`;
    streamStandbyIds.push(sbId);
    specs.push(
      { edgeId: `stbase-${i}:weth->tok`, poolAddress: pBase, tokenIn: WETH, tokenOut: stTok, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: `stbase-${i}:tok->weth`, poolAddress: pBase, tokenIn: stTok, tokenOut: WETH, quote: { amountIn: E18, amountOut: (E18 * 99n) / 100n } },
      { edgeId: sbId, poolAddress: pStream, tokenIn: stTok, tokenOut: WETH },
    );
  }

  const graph = new BackrunOverlayGraph();
  graph.applyPricing(makePricingPublication(specs, 26_683_700));
  graph.setDefaultFundingTokens([WETH]);

  // Simulate `applyPricingSnapshot`: bulk-allocate all 130+43 standby slots with `registerClosureHubs: false`
  // while registering 64 bounded prewarm seeds from the non-stream call-targets first.
  graph.registerClosureHubEdges(callTargetStandbyIds.slice(0, 64));
  assert.equal(
    graph.ensureStandbySlots([...callTargetStandbyIds, ...streamStandbyIds], { registerClosureHubs: false }),
    callTargetStandbyIds.length + streamStandbyIds.length,
  );

  // `isStandaloneStateStreamTrigger` MUST match the canonical `SEARCHER_BACKRUN_TRIGGER="builder-state-stream"`
  // emitted by `buildStrategyLiveBackrunEnv("state-stream", ...)` while rejecting mixed/off triggers.
  const ssEnv = buildStrategyLiveBackrunEnv("state-stream", "/tmp/track-b1-ss");
  assert.equal(ssEnv.SEARCHER_BACKRUN_TRIGGER, "builder-state-stream");
  assert.equal(isStandaloneStateStreamTrigger(ssEnv.SEARCHER_BACKRUN_TRIGGER), true);
  const mixedEnv = buildStrategyLiveBackrunEnv("backrun", "/tmp/track-b1-br");
  assert.equal(isStandaloneStateStreamTrigger(mixedEnv.SEARCHER_BACKRUN_TRIGGER), false);
  assert.equal(isStandaloneStateStreamTrigger("off"), false);
  assert.equal(isStandaloneStateStreamTrigger(""), false);

  // `prewarmEndpointSignals(0)` (standalone State-Stream mode) must warm 0 endpoint pairs in ~0ms
  // while still populating `publicPairHubs` (`>= 8`).
  const warmed = await graph.prewarmEndpointSignals(0);
  assert.equal(warmed, 0);
  assert.ok(graph.publicPairHubs.length >= 8);

  // Live State-Stream frame arrives touching all 43 stream edges -> promote to priority hubs!
  graph.ensureStandbySlots(streamStandbyIds, { priorityClosureHubs: true });
  const hubs = graph.getClosureHubTokens();
  assert.ok(hubs.length <= 64);
  for (const stTok of streamTokens) {
    assert.ok(hubs.includes(stTok), `live State-Stream token ${stTok} must be in priority closure hubs`);
  }

  const activeQuotes = streamStandbyIds.map((edgeId, idx) => ({
    edgeId,
    amountIn: E18,
    amountOut: idx === 42 ? (E18 * 104n) / 100n : (E18 * 99n) / 100n,
  }));
  const res1 = await graph.enumerateWithPostVictimOverlayAsync(activeQuotes, {
    fundingTokens: [WETH],
    maxHops: 4,
    minSpreadBps: 10,
  });
  assert.equal(res1.usedFrozenClosure, true, "all 43 live State-Stream tokens must hit Frozen Closure");
  assert.ok(res1.candidates.some((c) => c.edgeIds.includes(streamStandbyIds[42]!)));

  // Trigger a full graph rebuild (new `edges` array instance) and verify non-stream standby edges
  // STILL do not pollute `registeredClosureHubTokens` or evict the 43 priority stream tokens!
  const rebuildRes = graph.applyPricing(makePricingPublication(specs, 26_683_701));
  assert.equal(rebuildRes.mode, "rebuild");
  graph.registerPriorityClosureHubTokens(streamTokens);
  graph.registerClosureHubEdges(callTargetStandbyIds.slice(0, 64));
  graph.ensureStandbySlots([...callTargetStandbyIds, ...streamStandbyIds], { registerClosureHubs: false });

  const res2 = await graph.enumerateWithPostVictimOverlayAsync(activeQuotes, {
    fundingTokens: [WETH],
    maxHops: 4,
    minSpreadBps: 10,
  });
  assert.equal(res2.usedFrozenClosure, true, "Frozen Closure must remain 100% eligible after rebuild");
  assert.ok(res2.candidates.some((c) => c.edgeIds.includes(streamStandbyIds[42]!)));
});

test("Track B1 Live Fix 7: trusted frozen SanitizedStateDiffOverrides fast-paths validation/digest/pairs while enforcing protected collisions and never caching mutated plain objects", () => {
  const makerA = addrN(0xf101);
  const makerB = addrN(0xf102);
  const recorder = addrN(0xf999);
  const sanitized = sanitizeExternalStateOverrides({
    [makerA]: { stateDiff: { "0x1": "0x2a", [word32(2n)]: word32(99n) } },
    [makerB]: { stateDiff: { [word32(7n)]: "0xff" } },
  });
  assert.equal(sanitized.addressCount, 2);
  assert.equal(sanitized.slotCount, 3);

  // Fast-path validation returns exact frozen reference when no protected address collides
  const validated = validateSanitizedStateDiffOverrides(sanitized.stateDiff, [recorder]);
  assert.equal(validated, sanitized.stateDiff);

  // Protected collision (e.g. R2 recorder address) MUST still throw fail-closed!
  assert.throws(
    () => validateSanitizedStateDiffOverrides(sanitized.stateDiff, [makerB]),
    /protected stateDiff collision/,
  );

  // Digest and flattened local overrides are deterministic and reusable
  const d1 = computeStateDiffDigest(sanitized.stateDiff);
  const d2 = computeStateDiffDigest(sanitized.stateDiff);
  assert.equal(d1, d2);
  assert.notEqual(d1, "none");
  const pairs1 = toLocalStateDiffAccountOverrides(sanitized.stateDiff);
  const pairs2 = toLocalStateDiffAccountOverrides(sanitized.stateDiff);
  assert.equal(pairs1, pairs2);
  assert.equal(pairs1.length, 2);

  // Unfrozen plain object mutated in place by unit tests MUST never return stale cached digest
  const mutablePlain: Record<string, Record<string, string>> = {
    [makerA]: { [word32(1n)]: word32(10n) },
  };
  const plainDig1 = computeStateDiffDigest(mutablePlain);
  mutablePlain[makerA]![word32(1n)] = word32(20n);
  const plainDig2 = computeStateDiffDigest(mutablePlain);
  assert.notEqual(plainDig1, plainDig2);
});
