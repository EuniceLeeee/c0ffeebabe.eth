import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Interface, ZeroAddress, toBeHex } from "ethers";
import {
  SelectorDiscoveryParityError,
  assertSelectorPreDedupParity,
  evaluatePreAggregatedSelectorParity,
  evaluateSelectorPreDedupParity,
  formatSelectorPreDedupParityReport,
  streamUpstreamObservationsBySelector,
  type ParityReceiptLog,
  type ParityTraceFrame,
  type ParityTxSample,
} from "../selector-discovery-parity-gate.js";
import {
  buildSelectorFunnelReport,
  formatSelectorFunnelReport,
} from "../analyze-selector-funnel.js";
import {
  mergeSelectorTxCounts,
  normalizeBigQuerySelectorCensusRow,
  renderLightweightSelectorCallCensusSql,
  renderSelectorParityCensusSql,
  summarizeUpstreamObservationsBySelector,
} from "../sql-incremental-window-cli.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import type { SelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import {
  verifySelectorRealTxFixture,
  type RealTxSelectorFixture,
} from "./selector-real-tx-replay-testkit.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const listenerDir = resolve(__dirname, "../../..");

const ROUTER = "0x1111111111111111111111111111111111111111";
const USER = "0x2222222222222222222222222222222222222222";
const CURVE_POOL = "0xdc24316b9ae028f1497c275eb9192a3ea0f67022";
const CURVE_IMPL = "0x9999999999999999999999999999999999999999";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const STETH = "0xae7ab96520de3a18e5e111b5eaab095312d7fe84";

const CURVE_SELECTOR = "0x3df02124";
const TOKEN_EXCHANGE_TOPIC = "0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const CURVE_ABI = new Interface([
  "function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy) payable returns (uint256)",
  "event TokenExchange(address indexed buyer, int128 sold_id, uint256 tokens_sold, int128 bought_id, uint256 tokens_bought)",
]);
const ERC20_EVENTS = new Interface([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "function transferFrom(address from, address to, uint256 value) returns (bool)",
  "function transfer(address to, uint256 value) returns (bool)",
]);

const CURVE_FAMILY_RULE = {
  type: "familyModule",
  source: {
    eventTopic0: TOKEN_EXCHANGE_TOPIC,
    transferTopic: TRANSFER_TOPIC,
    inputs: [CURVE_SELECTOR, "0xa9059cbb", "0x23b872dd"],
    outputs: [CURVE_SELECTOR],
  },
} as const;

function isDescendantOf(nodePath: string, ancestorPath: string): boolean {
  if (ancestorPath === "") return nodePath !== "";
  return nodePath.startsWith(`${ancestorPath},`);
}

function matchCurveExchangeByInputAmount(f: any, l: any): boolean | undefined {
  if (f.kind !== "call" || f.selector !== CURVE_SELECTOR) return undefined;
  if (l.emitter !== f.target || l.topics.length !== 2 || l.data?.length !== 2 + 4 * 64) return false;
  const dxWord = f.input.slice(10 + 2 * 64, 10 + 3 * 64);
  const soldWord = l.data.slice(2 + 1 * 64, 2 + 2 * 64);
  return dxWord === soldWord;
}

/** Buggy pre-fix Curve `discover.mjs` that silently dropped native ETH swaps (`ins.length !== 1 || outs.length !== 1`). */
function buggyErc20OnlyCurveDiscover(n: any, _c: unknown, ctx: any) {
  if (n.kind !== "call" || n.selector !== CURVE_SELECTOR) return;
  const ev = ctx.uniqueLog(n, TOKEN_EXCHANGE_TOPIC, matchCurveExchangeByInputAmount);
  if (!ev) return;
  const word = (d: string, i: number) => d.slice(2 + i * 64, 2 + (i + 1) * 64);
  const amountIn = BigInt("0x" + word(ev.data, 1));
  const amountOut = BigInt("0x" + word(ev.data, 3));
  if (amountIn <= 0n || amountOut <= 0n) return;

  const topicAddr = (t: string) => "0x" + t.slice(26).toLowerCase();
  const ins: Array<{ log: any; token: string; amount: bigint }> = [];
  const outs: Array<{ log: any; token: string; amount: bigint }> = [];
  for (const l of ctx.byTopic.get(TRANSFER_TOPIC) ?? []) {
    if (l.topics.length !== 3 || l.data?.length !== 66) continue;
    const owners: Set<any> | undefined = ctx.owners.get(l);
    if (!owners || ![...owners].every(o => isDescendantOf(o.path, n.path))) continue;
    const from = topicAddr(l.topics[1]);
    const to = topicAddr(l.topics[2]);
    const v = BigInt(l.data);
    if (to === n.target && v === amountIn) ins.push({ log: l, token: l.emitter, amount: v });
    if (from === n.target && v === amountOut) outs.push({ log: l, token: l.emitter, amount: v });
  }
  if (ins.length !== 1 || outs.length !== 1) return; // <-- BUG: silently drops native ETH!
  const i = ins[0]!;
  const o = outs[0]!;
  if (i.log.idx >= ev.idx || o.log.idx >= ev.idx) return;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: null,
    innerSwapPath: null,
    tokenIn: i.token,
    tokenOut: o.token,
    receiptIndices: [i.log.idx, o.log.idx, ev.idx].join(","),
    receiptRoles: ["in", "out", "event"],
    evidence: "curve-token-exchange",
    amountVenueInRaw: String(i.amount),
    amountPayerInRaw: String(i.amount),
    amountPoolOutRaw: String(o.amount),
    amountReceivedOutRaw: String(o.amount),
  };
}

/** Native-ETH-aware Curve `discover` handling ERC-20<->ERC-20, ETH->ERC-20, and ERC-20->ETH. */
function nativeAwareCurveDiscover(n: any, _c: unknown, ctx: any) {
  if (n.kind !== "call" || n.selector !== CURVE_SELECTOR) return;
  const ev = ctx.uniqueLog(n, TOKEN_EXCHANGE_TOPIC, matchCurveExchangeByInputAmount);
  if (!ev) return;
  const word = (d: string, i: number) => d.slice(2 + i * 64, 2 + (i + 1) * 64);
  const amountIn = BigInt("0x" + word(ev.data, 1));
  const amountOut = BigInt("0x" + word(ev.data, 3));
  if (amountIn <= 0n || amountOut <= 0n) return;

  const topicAddr = (t: string) => "0x" + t.slice(26).toLowerCase();
  const ins: Array<{ log: any; token: string; amount: bigint }> = [];
  const outs: Array<{ log: any; token: string; amount: bigint }> = [];
  for (const l of ctx.byTopic.get(TRANSFER_TOPIC) ?? []) {
    if (l.topics.length !== 3 || l.data?.length !== 66) continue;
    const owners: Set<any> | undefined = ctx.owners.get(l);
    if (!owners || ![...owners].every(o => isDescendantOf(o.path, n.path))) continue;
    const from = topicAddr(l.topics[1]);
    const to = topicAddr(l.topics[2]);
    const v = BigInt(l.data);
    if (to === n.target && v === amountIn) ins.push({ log: l, token: l.emitter, amount: v });
    if (from === n.target && v === amountOut) outs.push({ log: l, token: l.emitter, amount: v });
  }

  const msgValue = BigInt(n.value || "0");
  const ethOutChildren = (n.children ?? []).filter(
    (c: any) => c.kind === "call" && c.sender === n.target && BigInt(c.value || "0") === amountOut,
  );

  let tokenIn: string | undefined;
  let tokenOut: string | undefined;
  const receiptIndices: number[] = [];
  const receiptRoles: string[] = [];

  if (msgValue === amountIn && ins.length === 0) {
    tokenIn = ZeroAddress;
  } else if (ins.length === 1 && msgValue === 0n && ins[0]!.log.idx < ev.idx) {
    tokenIn = ins[0]!.token;
    receiptIndices.push(ins[0]!.log.idx);
    receiptRoles.push("in");
  }

  if (ethOutChildren.length === 1 && outs.length === 0) {
    tokenOut = ZeroAddress;
  } else if (outs.length === 1 && outs[0]!.log.idx < ev.idx) {
    tokenOut = outs[0]!.token;
    receiptIndices.push(outs[0]!.log.idx);
    receiptRoles.push("out");
  }

  if (!tokenIn || !tokenOut || tokenIn === tokenOut) return;
  receiptIndices.push(ev.idx);
  receiptRoles.push("event");

  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: null,
    innerSwapPath: null,
    tokenIn,
    tokenOut,
    receiptIndices: receiptIndices.join(","),
    receiptRoles,
    evidence: "curve-token-exchange",
    amountVenueInRaw: String(amountIn),
    amountPayerInRaw: String(amountIn),
    amountPoolOutRaw: String(amountOut),
    amountReceivedOutRaw: String(amountOut),
  };
}

function encodeTransferLog(idx: number, token: string, from: string, to: string, amount: bigint): ParityReceiptLog {
  const encoded = ERC20_EVENTS.encodeEventLog("Transfer", [from, to, amount]);
  return {
    idx,
    emitter: token.toLowerCase(),
    topics: encoded.topics.map(t => t.toLowerCase()),
    data: encoded.data.toLowerCase(),
  };
}

function encodeCurveExchangeLog(
  idx: number,
  pool: string,
  buyer: string,
  soldId: number,
  tokensSold: bigint,
  boughtId: number,
  tokensBought: bigint,
): ParityReceiptLog {
  const encoded = CURVE_ABI.encodeEventLog("TokenExchange", [buyer, soldId, tokensSold, boughtId, tokensBought]);
  return {
    idx,
    emitter: pool.toLowerCase(),
    topics: encoded.topics.map(t => t.toLowerCase()),
    data: encoded.data.toLowerCase(),
  };
}

test("assertSelectorPreDedupParity passes on multi-call tx (2 calls -> same pool+pair dedup to 1 unique edge, ignoring reverted/staticcall/delegatecall frames)", async () => {
  const amtIn1 = 1_000_000_000_000_000_000n;
  const amtOut1 = 3_200_000_000n;
  const amtIn2 = 2_000_000_000_000_000_000n;
  const amtOut2 = 6_390_000_000n;

  const callInput1 = CURVE_ABI.encodeFunctionData("exchange", [0, 1, amtIn1, 1n]).toLowerCase();
  const callInput2 = CURVE_ABI.encodeFunctionData("exchange", [0, 1, amtIn2, 1n]).toLowerCase();

  const frames: ParityTraceFrame[] = [
    {
      path: "",
      ok: true,
      kind: "call",
      sender: USER,
      target: ROUTER,
      input: "0xdeadbeef",
      value: "0",
      output: "0x",
    },
    // Call #1 to Curve pool (WETH -> USDC)
    {
      path: "0",
      ok: true,
      kind: "call",
      sender: ROUTER,
      target: CURVE_POOL,
      input: callInput1,
      value: "0",
      output: toBeHex(amtOut1, 32),
    },
    {
      path: "0,0",
      ok: true,
      kind: "call",
      sender: CURVE_POOL,
      target: WETH,
      input: ERC20_EVENTS.encodeFunctionData("transferFrom", [ROUTER, CURVE_POOL, amtIn1]).toLowerCase(),
      value: "0",
      output: toBeHex(1, 32),
    },
    {
      path: "0,1",
      ok: true,
      kind: "call",
      sender: CURVE_POOL,
      target: USDC,
      input: ERC20_EVENTS.encodeFunctionData("transfer", [ROUTER, amtOut1]).toLowerCase(),
      value: "0",
      output: toBeHex(1, 32),
    },
    // Proxy delegatecall inside Call #1 sharing the same selector (must NOT double-count!)
    {
      path: "0,2",
      ok: true,
      kind: "delegatecall",
      sender: CURVE_POOL,
      target: CURVE_IMPL,
      input: callInput1,
      value: "0",
      output: toBeHex(amtOut1, 32),
    },
    // Call #2 in the SAME tx hitting the EXACT SAME Curve pool + (WETH -> USDC) direction!
    {
      path: "1",
      ok: true,
      kind: "call",
      sender: ROUTER,
      target: CURVE_POOL,
      input: callInput2,
      value: "0",
      output: toBeHex(amtOut2, 32),
    },
    {
      path: "1,0",
      ok: true,
      kind: "call",
      sender: CURVE_POOL,
      target: WETH,
      input: ERC20_EVENTS.encodeFunctionData("transferFrom", [ROUTER, CURVE_POOL, amtIn2]).toLowerCase(),
      value: "0",
      output: toBeHex(1, 32),
    },
    {
      path: "1,1",
      ok: true,
      kind: "call",
      sender: CURVE_POOL,
      target: USDC,
      input: ERC20_EVENTS.encodeFunctionData("transfer", [ROUTER, amtOut2]).toLowerCase(),
      value: "0",
      output: toBeHex(1, 32),
    },
    // Reverted branch with an inner `ok: true` subcall (must NOT count in selectorCallCount!)
    {
      path: "2",
      ok: false,
      kind: "call",
      sender: ROUTER,
      target: ROUTER,
      input: "0x12345678",
      value: "0",
      output: "0x",
    },
    {
      path: "2,0",
      ok: true,
      kind: "call",
      sender: ROUTER,
      target: CURVE_POOL,
      input: callInput1,
      value: "0",
      output: toBeHex(amtOut1, 32),
    },
    // Staticcall branch (must NOT count in selectorCallCount!)
    {
      path: "3",
      ok: true,
      kind: "staticcall",
      sender: ROUTER,
      target: CURVE_POOL,
      input: callInput1,
      value: "0",
      output: toBeHex(amtOut1, 32),
    },
  ];

  const logs: ParityReceiptLog[] = [
    encodeTransferLog(0, WETH, ROUTER, CURVE_POOL, amtIn1),
    encodeTransferLog(1, USDC, CURVE_POOL, ROUTER, amtOut1),
    encodeCurveExchangeLog(2, CURVE_POOL, ROUTER, 0, amtIn1, 1, amtOut1),
    encodeTransferLog(3, WETH, ROUTER, CURVE_POOL, amtIn2),
    encodeTransferLog(4, USDC, CURVE_POOL, ROUTER, amtOut2),
    encodeCurveExchangeLog(5, CURVE_POOL, ROUTER, 0, amtIn2, 1, amtOut2),
  ];

  const multiCallTx: ParityTxSample = {
    txHash: "0x" + "11".repeat(32),
    blockNumber: 26_400_001,
    frames,
    logs,
  };

  const result = await assertSelectorPreDedupParity({
    selector: CURVE_SELECTOR,
    transactions: [multiCallTx],
    rule: CURVE_FAMILY_RULE,
    discoverFn: nativeAwareCurveDiscover,
  });

  assert.equal(result.selectorTxCount, 1);
  assert.equal(result.coveredTxCount, 1);
  assert.equal(result.fullyCoveredTxCount, 1);
  assert.equal(result.selectorCallCount, 2);
  assert.equal(result.preDedupDiscoveredCallCount, 2);
  assert.equal(result.postDedupUniqueEdgeCount, 1, "both calls hit the same (pool, WETH, USDC) and dedup to 1 unique edge");
  assert.equal(result.callParityOk, true);
  assert.equal(result.txParityOk, true);
  assert.equal(result.parityOk, true);
  assert.equal(result.uncoveredCalls.length, 0);

  const report = formatSelectorPreDedupParityReport(result);
  assert.match(report, /status=PASS/);
  assert.match(report, /calls=2\/2 \(100\.0%\)/);
  assert.match(report, /txs=1\/1 \(full=1, 100\.0%\)/);
  assert.match(report, /uniqueEdgesPostDedup=1/);
});

test("assertSelectorPreDedupParity fails hard when discover.mjs silently drops Curve native ETH calls (value > 0 or native ETH output)", async () => {
  const erc20In = 5_000_000_000n;
  const erc20Out = 1_500_000_000_000_000_000n;
  const ethIn = 2_000_000_000_000_000_000n;
  const stethOut = 1_998_000_000_000_000_000n;
  const stethIn = 3_000_000_000_000_000_000n;
  const ethOut = 2_997_000_000_000_000_000n;

  // Tx 1: Pure ERC-20 swap (USDC -> WETH) -> 2 Transfer logs
  const txErc20: ParityTxSample = {
    txHash: "0x" + "a1".repeat(32),
    blockNumber: 26_400_010,
    frames: [
      {
        path: "",
        ok: true,
        kind: "call",
        sender: USER,
        target: CURVE_POOL,
        input: CURVE_ABI.encodeFunctionData("exchange", [0, 1, erc20In, 1n]).toLowerCase(),
        value: "0",
        output: toBeHex(erc20Out, 32),
      },
      {
        path: "0",
        ok: true,
        kind: "call",
        sender: CURVE_POOL,
        target: USDC,
        input: ERC20_EVENTS.encodeFunctionData("transferFrom", [USER, CURVE_POOL, erc20In]).toLowerCase(),
        value: "0",
        output: toBeHex(1, 32),
      },
      {
        path: "1",
        ok: true,
        kind: "call",
        sender: CURVE_POOL,
        target: WETH,
        input: ERC20_EVENTS.encodeFunctionData("transfer", [USER, erc20Out]).toLowerCase(),
        value: "0",
        output: toBeHex(1, 32),
      },
    ],
    logs: [
      encodeTransferLog(0, USDC, USER, CURVE_POOL, erc20In),
      encodeTransferLog(1, WETH, CURVE_POOL, USER, erc20Out),
      encodeCurveExchangeLog(2, CURVE_POOL, USER, 0, erc20In, 1, erc20Out),
    ],
  };

  // Tx 2: Native ETH input swap (ETH -> stETH, msg.value = 2 ETH, ONLY 1 ERC-20 Transfer log!)
  const txNativeEthIn: ParityTxSample = {
    txHash: "0x" + "b2".repeat(32),
    blockNumber: 26_400_011,
    frames: [
      {
        path: "",
        ok: true,
        kind: "call",
        sender: USER,
        target: ROUTER,
        input: "0x11223344",
        value: String(ethIn),
        output: "0x",
      },
      {
        path: "0",
        ok: true,
        kind: "call",
        sender: ROUTER,
        target: CURVE_POOL,
        input: CURVE_ABI.encodeFunctionData("exchange", [0, 1, ethIn, 1n]).toLowerCase(),
        value: String(ethIn),
        output: toBeHex(stethOut, 32),
      },
      {
        path: "0,0",
        ok: true,
        kind: "call",
        sender: CURVE_POOL,
        target: STETH,
        input: ERC20_EVENTS.encodeFunctionData("transfer", [ROUTER, stethOut]).toLowerCase(),
        value: "0",
        output: toBeHex(1, 32),
      },
    ],
    logs: [
      encodeTransferLog(0, STETH, CURVE_POOL, ROUTER, stethOut),
      encodeCurveExchangeLog(1, CURVE_POOL, ROUTER, 0, ethIn, 1, stethOut),
    ],
  };

  // Tx 3: Native ETH output swap (stETH -> ETH, 1 ERC-20 Transfer in + 1 child ETH call out!)
  const txNativeEthOut: ParityTxSample = {
    txHash: "0x" + "c3".repeat(32),
    blockNumber: 26_400_012,
    frames: [
      {
        path: "",
        ok: true,
        kind: "call",
        sender: USER,
        target: CURVE_POOL,
        input: CURVE_ABI.encodeFunctionData("exchange", [1, 0, stethIn, 1n]).toLowerCase(),
        value: "0",
        output: toBeHex(ethOut, 32),
      },
      {
        path: "0",
        ok: true,
        kind: "call",
        sender: CURVE_POOL,
        target: STETH,
        input: ERC20_EVENTS.encodeFunctionData("transferFrom", [USER, CURVE_POOL, stethIn]).toLowerCase(),
        value: "0",
        output: toBeHex(1, 32),
      },
      {
        path: "1",
        ok: true,
        kind: "call",
        sender: CURVE_POOL,
        target: USER,
        input: "0x",
        value: String(ethOut),
        output: "0x",
      },
    ],
    logs: [
      encodeTransferLog(0, STETH, USER, CURVE_POOL, stethIn),
      encodeCurveExchangeLog(1, CURVE_POOL, USER, 1, stethIn, 0, ethOut),
    ],
  };

  // 1. Buggy ERC-20-only discover.mjs silently drops both native ETH calls -> Gate MUST fail hard!
  await assert.rejects(
    () =>
      assertSelectorPreDedupParity({
        selector: CURVE_SELECTOR,
        transactions: [txErc20, txNativeEthIn, txNativeEthOut],
        rule: CURVE_FAMILY_RULE,
        discoverFn: buggyErc20OnlyCurveDiscover,
      }),
    err => {
      assert(err instanceof SelectorDiscoveryParityError);
      assert.equal(err.result.selectorCallCount, 3);
      assert.equal(err.result.preDedupDiscoveredCallCount, 1);
      assert.equal(err.result.selectorTxCount, 3);
      assert.equal(err.result.coveredTxCount, 1);
      assert.equal(err.result.uncoveredCalls.length, 2);
      assert.equal(err.result.uncoveredCalls[0]!.txHash, txNativeEthIn.txHash);
      assert.equal(err.result.uncoveredCalls[0]!.callPath, "0");
      assert.equal(err.result.uncoveredCalls[0]!.value, String(ethIn));
      assert.equal(err.result.uncoveredCalls[1]!.txHash, txNativeEthOut.txHash);
      assert.match(err.message, /selectorCallCount=3 preDedupDiscoveredCallCount=1/);
      assert.match(err.message, /selectorTxCount=3 coveredTxCount=1/);
      assert.match(err.message, new RegExp(`uncoveredTargets=${CURVE_POOL}\\(2\\)`));
      assert.match(err.message, new RegExp(`value=${ethIn}`));
      return true;
    },
  );

  // 2. Partial-tx regression: 1 tx containing BOTH an ERC-20 call AND a native-ETH call!
  // Even though coveredTxCount === 1 === selectorTxCount (>= 1 edge in tx), callParity & fullyCoveredTxCount MUST fail!
  const txMixedTwoCalls: ParityTxSample = {
    txHash: "0x" + "d4".repeat(32),
    blockNumber: 26_400_013,
    frames: [
      { path: "", ok: true, kind: "call", sender: USER, target: ROUTER, input: "0xabcdef01", value: String(ethIn), output: "0x" },
      {
        path: "0",
        ok: true,
        kind: "call",
        sender: ROUTER,
        target: CURVE_POOL,
        input: CURVE_ABI.encodeFunctionData("exchange", [0, 1, erc20In, 1n]).toLowerCase(),
        value: "0",
        output: toBeHex(erc20Out, 32),
      },
      {
        path: "0,0",
        ok: true,
        kind: "call",
        sender: CURVE_POOL,
        target: USDC,
        input: ERC20_EVENTS.encodeFunctionData("transferFrom", [ROUTER, CURVE_POOL, erc20In]).toLowerCase(),
        value: "0",
        output: toBeHex(1, 32),
      },
      {
        path: "0,1",
        ok: true,
        kind: "call",
        sender: CURVE_POOL,
        target: WETH,
        input: ERC20_EVENTS.encodeFunctionData("transfer", [ROUTER, erc20Out]).toLowerCase(),
        value: "0",
        output: toBeHex(1, 32),
      },
      {
        path: "1",
        ok: true,
        kind: "call",
        sender: ROUTER,
        target: CURVE_POOL,
        input: CURVE_ABI.encodeFunctionData("exchange", [0, 1, ethIn, 1n]).toLowerCase(),
        value: String(ethIn),
        output: toBeHex(stethOut, 32),
      },
      {
        path: "1,0",
        ok: true,
        kind: "call",
        sender: CURVE_POOL,
        target: STETH,
        input: ERC20_EVENTS.encodeFunctionData("transfer", [ROUTER, stethOut]).toLowerCase(),
        value: "0",
        output: toBeHex(1, 32),
      },
    ],
    logs: [
      encodeTransferLog(0, USDC, ROUTER, CURVE_POOL, erc20In),
      encodeTransferLog(1, WETH, CURVE_POOL, ROUTER, erc20Out),
      encodeCurveExchangeLog(2, CURVE_POOL, ROUTER, 0, erc20In, 1, erc20Out),
      encodeTransferLog(3, STETH, CURVE_POOL, ROUTER, stethOut),
      encodeCurveExchangeLog(4, CURVE_POOL, ROUTER, 0, ethIn, 1, stethOut),
    ],
  };

  await assert.rejects(
    () =>
      assertSelectorPreDedupParity({
        selector: CURVE_SELECTOR,
        transactions: [txMixedTwoCalls],
        rule: CURVE_FAMILY_RULE,
        discoverFn: buggyErc20OnlyCurveDiscover,
      }),
    err => {
      assert(err instanceof SelectorDiscoveryParityError);
      assert.equal(err.result.selectorTxCount, 1);
      assert.equal(err.result.coveredTxCount, 1);
      assert.equal(err.result.fullyCoveredTxCount, 0);
      assert.equal(err.result.selectorCallCount, 2);
      assert.equal(err.result.preDedupDiscoveredCallCount, 1);
      return true;
    },
  );

  // 3. Fixed native-ETH-aware discover.mjs passes strict pre-dedup parity on all 4 transactions!
  const fixedResult = await assertSelectorPreDedupParity({
    selector: CURVE_SELECTOR,
    transactions: [txErc20, txNativeEthIn, txNativeEthOut, txMixedTwoCalls],
    rule: CURVE_FAMILY_RULE,
    discoverFn: nativeAwareCurveDiscover,
  });
  assert.equal(fixedResult.selectorTxCount, 4);
  assert.equal(fixedResult.coveredTxCount, 4);
  assert.equal(fixedResult.fullyCoveredTxCount, 4);
  assert.equal(fixedResult.selectorCallCount, 5);
  assert.equal(fixedResult.preDedupDiscoveredCallCount, 5);
  assert.equal(fixedResult.parityOk, true);
});

test("verifySelectorRealTxFixture enforces pre-dedup parity by default, rejects uncovered frames, and CLI gate works end-to-end", async () => {
  const fixturePath = fileURLToPath(new URL("./fixtures/real-tx/selector-767691e7.real-tx.json", import.meta.url));
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as RealTxSelectorFixture;

  // 1. Default strict enforcement passes on 100% parity fixture
  const passAnalysis = await verifySelectorRealTxFixture(fixture, { log: () => {} });
  assert.equal(passAnalysis.callParityOk, true);
  assert.equal(passAnalysis.txParityOk, true);
  assert.equal(passAnalysis.preDedupDiscoveredCallCount, passAnalysis.selectorCallCount);
  assert.equal(passAnalysis.coveredTxCount, passAnalysis.selectorTxCount);

  // 2. Uncovered call frame fails default acceptance gate
  const collisionTarget = "0x00000000000000000000000000000000deadbeef";
  const baseTx = fixture.transactions[0]!;
  const uncoveredTx = {
    ...baseTx,
    txHash: "0x" + "ee".repeat(32),
    frames: baseTx.frames.map(f =>
      f.input.slice(0, 10).toLowerCase() === "0x767691e7" ? { ...f, target: collisionTarget } : f,
    ),
    logs: [],
  };
  const augmentedFixture: RealTxSelectorFixture = {
    ...fixture,
    transactions: [baseTx, uncoveredTx],
  };

  await assert.rejects(
    () => verifySelectorRealTxFixture(augmentedFixture, { log: () => {} }),
    new RegExp(`uncoveredTargets=${collisionTarget}\\(1\\)`),
  );

  // 3. Explicit classifiedNonSwapExclude satisfies strict parity
  const classified = await verifySelectorRealTxFixture(augmentedFixture, {
    classifiedNonSwapExclude: frame =>
      frame.target?.toLowerCase() === collisionTarget ? "4byte-selector-collision" : null,
    log: () => {},
  });
  assert.equal(classified.callParityOk, true);
  assert.equal(classified.txParityOk, true);
  assert.equal(classified.classifiedExcludedCallCount, 1);
  assert.equal(classified.classifiedExcludedTxCount, 1);

  // 4. Test CLI entry point (--fixture and --export-dir)
  const tmpDir = mkdtempSync(join(tmpdir(), "w6-parity-cli-"));
  try {
    const cliPass = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/searcher/selector-discovery-parity-gate.ts", "--fixture", fixturePath],
      { cwd: listenerDir, encoding: "utf8" },
    );
    assert.equal(cliPass.status, 0, cliPass.stderr);
    assert.match(cliPass.stdout, /selector=0x767691e7 status=PASS/);

    const badFixtureFile = join(tmpDir, "bad.real-tx.json");
    writeFileSync(badFixtureFile, JSON.stringify(augmentedFixture));
    const cliFail = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/searcher/selector-discovery-parity-gate.ts", "--fixture", badFixtureFile],
      { cwd: listenerDir, encoding: "utf8" },
    );
    assert.equal(cliFail.status, 1);
    assert.match(cliFail.stderr, /Selector pre-dedup discovery parity gate failed for 0x767691e7/);
    assert.match(cliFail.stderr, new RegExp(`uncoveredTargets=${collisionTarget}\\(1\\)`));

    // Export-dir CLI mode with selector-tx-counts.json + upstream/edges.json
    const expDir = join(tmpDir, "export");
    mkdirSync(join(expDir, "upstream"), { recursive: true });
    writeFileSync(
      join(expDir, "upstream/edges.json"),
      JSON.stringify([{ selector: "0x3df02124", observations: "15" }], null, 2) + "\n",
    );
    writeFileSync(
      join(expDir, "selector-tx-counts.json"),
      JSON.stringify(
        {
          "0x3df02124": {
            selectorTxCount: 20,
            coveredTxCount: 15,
            selectorCallCount: 20,
            preDedupDiscoveredCallCount: 15,
            uncoveredTargets: [{ target: CURVE_POOL, count: 5 }],
          },
        },
        null,
        2,
      ) + "\n",
    );
    const cliExportFail = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/searcher/selector-discovery-parity-gate.ts", "--export-dir", expDir],
      { cwd: listenerDir, encoding: "utf8" },
    );
    assert.equal(cliExportFail.status, 1);
    assert.match(cliExportFail.stdout, /calls=15\/20 \(75\.0%\)/);
    assert.match(cliExportFail.stderr, /selectorCallCount=20 preDedupDiscoveredCallCount=15/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("analyze-selector-funnel formats pre-dedup call/tx parity, upstream observations fallback, and <100% parity warnings", async () => {
  const curveDef = GENERATED_PRODUCTION_FAMILY_ENTRIES
    .map(e => e.module.selectorFamilyModule.definition)
    .find(d => d.selector === "0x3df02124")! as SelectorNativeExecutionDefinition;
  const v2Def = GENERATED_PRODUCTION_FAMILY_ENTRIES
    .map(e => e.module.selectorFamilyModule.definition)
    .find(d => d.selector === "0x022c0d9f")! as SelectorNativeExecutionDefinition;

  const makeEdge = (selector: string, poolAddr: string): SqlPriceEdge => ({
    candidateInstanceKey: sqlDirectionId({
      chainId: 1,
      selector,
      poolAddress: poolAddr,
      poolId: null,
      poolNamespace: null,
      tokenIn: WETH,
      tokenOut: USDC,
      tokenInId: null,
      tokenOutId: null,
    }),
    chainId: 1,
    selector,
    poolAddress: poolAddr,
    poolId: null,
    poolNamespace: null,
    tokenIn: WETH,
    tokenOut: USDC,
    tokenInId: null,
    tokenOutId: null,
  });

  const tmpDir = mkdtempSync(join(tmpdir(), "w6-funnel-obs-"));
  try {
    const edgesJsonPath = join(tmpDir, "edges.json");
    writeFileSync(
      edgesJsonPath,
      JSON.stringify(
        [
          { selector: "0x022c0d9f", observations: "120" },
          { selector: "0x022c0d9f", observations: "30" },
          { selector: "0x3df02124", observations: "80" },
        ],
        null,
        2,
      ) + "\n",
    );
    const upstreamObs = await streamUpstreamObservationsBySelector(edgesJsonPath);
    assert.equal(upstreamObs.get("0x022c0d9f"), 150);
    assert.equal(upstreamObs.get("0x3df02124"), 80);

    // 0x022c0d9f has no selector-tx-counts entry (simulating legacy export -> shows obs=150)
    // 0x3df02124 has <100% pre-dedup parity (80/100 calls, 75/95 txs -> triggers [!] warning!)
    const report = buildSelectorFunnelReport({
      exportDir: tmpDir,
      continuationDir: null,
      definitions: new Map([
        ["0x022c0d9f", v2Def],
        ["0x3df02124", curveDef],
      ]),
      candidateEdges: [
        makeEdge("0x022c0d9f", "0x" + "11".repeat(20)),
        makeEdge("0x3df02124", CURVE_POOL),
      ],
      upstreamObservationsBySelector: upstreamObs,
      txCoverageBySelector: new Map([
        [
          "0x3df02124",
          {
            selectorTxCount: 95,
            coveredTxCount: 75,
            selectorCallCount: 100,
            preDedupDiscoveredCallCount: 80,
            uncoveredTargets: [{ target: CURVE_POOL, count: 20 }],
          },
        ],
      ]),
    });

    const v2Row = report.rows.find(r => r.selector === "0x022c0d9f")!;
    assert.equal(v2Row.upstreamObservations, 150);
    assert.equal(v2Row.preDedupDiscoveredCallCount, 150);
    assert.equal(v2Row.selectorCallCount, null);
    assert.equal(v2Row.preDedupParityOk, null);

    const curveRow = report.rows.find(r => r.selector === "0x3df02124")!;
    assert.equal(curveRow.selectorTxCount, 95);
    assert.equal(curveRow.coveredTxCount, 75);
    assert.equal(curveRow.selectorCallCount, 100);
    assert.equal(curveRow.preDedupDiscoveredCallCount, 80);
    assert.equal(curveRow.callCoveragePct, 80);
    assert.equal(curveRow.preDedupParityOk, false);

    const formatted = formatSelectorFunnelReport(report);
    assert.match(formatted, /①call\/①'obs\(%\)/);
    assert.match(formatted, /obs=150/);
    assert.match(formatted, /75\/95 \(79%\)!/);
    assert.match(formatted, /80\/100 \(80%\)!/);
    assert.match(formatted, /Pre-Dedup Discovery Parity Warnings \(<100%\):/);
    assert.match(
      formatted,
      new RegExp(`\\[!\\] 0x3df02124: tx=75/95 \\(79\\.0%\\), calls=80/100 \\(80\\.0%\\) \\| uncoveredTargets=${CURVE_POOL}\\(20\\)`),
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sql-incremental-window-cli renders partition-aware pre-dedup census SQL and merges incremental selector-tx-counts", () => {
  const sampleBaseEdgeSql = `CREATE TEMP FUNCTION traceFlows() RETURNS ARRAY<STRUCT<selector STRING, callPath STRING>> LANGUAGE js AS 'return [];';

WITH canonical_trace AS (
SELECT tx_hash,receipt_status,traces,logs FROM \`eth-token-480803.Ready.eth_mainnet_raw\` WHERE block_number BETWEEN 26378390 AND 26514787
), observedCalls AS (
  SELECT t.tx_hash AS txHash, e.*
  FROM canonical_trace AS t
  CROSS JOIN UNNEST(traceFlows()) e WHERE t.receipt_status=1
), observations AS (
  SELECT * FROM observedCalls
)
SELECT selector FROM observations
WHERE selector IN ('0x022c0d9f','0x3df02124')
GROUP BY selector;`;

  const censusSql = renderSelectorParityCensusSql(sampleBaseEdgeSql, ["0x3df02124", "0x022c0d9f"]);
  assert.match(censusSql, /validSelectorCalls AS \(/);
  assert.match(censusSql, /STARTS_WITH\(f\.trace_address, CONCAT\(a\.trace_address, ','\)\)/);
  assert.match(censusSql, /COUNT\(d\.txHash\) AS discoveredEdgesOnCall/);
  assert.match(censusSql, /SUM\(txDiscoveredCalls\) AS preDedupDiscoveredCallCount/);
  assert.match(censusSql, /FROM UNNEST\(\['0x022c0d9f','0x3df02124'\]\) AS s/);

  const lightSql = renderLightweightSelectorCallCensusSql(
    "SELECT tx_hash, receipt_status, traces FROM `proj.ds.tbl` WHERE block_number BETWEEN 1 AND 10",
    ["0x3df02124"],
  );
  assert.match(lightSql, /COUNT\(DISTINCT txHash\) AS selectorTxCount/);
  assert.doesNotMatch(lightSql, /logs/);

  const norm = normalizeBigQuerySelectorCensusRow({
    selector: "0x3df02124",
    selectorTxCount: "50",
    coveredTxCount: "48",
    fullyCoveredTxCount: "47",
    selectorCallCount: "60",
    preDedupDiscoveredCallCount: "58",
    uncoveredTargets: [{ target: CURVE_POOL.toUpperCase(), count: "2" }],
  });
  assert.deepEqual(norm, {
    selector: "0x3df02124",
    entry: {
      selectorTxCount: 50,
      coveredTxCount: 48,
      fullyCoveredTxCount: 47,
      selectorCallCount: 60,
      preDedupDiscoveredCallCount: 58,
      uncoveredTargets: [{ target: CURVE_POOL, count: 2 }],
    },
  });

  const obsMap = summarizeUpstreamObservationsBySelector(
    [
      { selector: "0x022c0d9f", observations: "100" },
      { selector: "0x022c0d9f", observations: "25" },
    ],
    ["0x022c0d9f", "0x3df02124"],
  );
  assert.equal(obsMap.get("0x022c0d9f"), 125);
  assert.equal(obsMap.get("0x3df02124"), 0);

  // Merge prior + delta for unchanged 0x022c0d9f, while replacing modified 0x3df02124 across full window
  const mergedCounts = mergeSelectorTxCounts({
    selectors: ["0x022c0d9f", "0x3df02124"],
    prior: {
      "0x022c0d9f": {
        selectorTxCount: 100,
        coveredTxCount: 98,
        fullyCoveredTxCount: 98,
        selectorCallCount: 120,
        preDedupDiscoveredCallCount: 118,
        uncoveredTargets: [{ target: ROUTER, count: 2 }],
      },
      "0x3df02124": {
        selectorTxCount: 50,
        coveredTxCount: 30, // stale pre-fix count
        fullyCoveredTxCount: 30,
        selectorCallCount: 55,
        preDedupDiscoveredCallCount: 35,
        uncoveredTargets: [{ target: CURVE_POOL, count: 20 }],
      },
    },
    delta: {
      "0x022c0d9f": {
        selectorTxCount: 20,
        coveredTxCount: 19,
        fullyCoveredTxCount: 19,
        selectorCallCount: 25,
        preDedupDiscoveredCallCount: 24,
        uncoveredTargets: [{ target: ROUTER, count: 1 }, { target: USER, count: 1 }],
      },
    },
    replacedSelectors: new Set(["0x3df02124"]),
    replacement: {
      "0x3df02124": {
        selectorTxCount: 70,
        coveredTxCount: 70,
        fullyCoveredTxCount: 70,
        selectorCallCount: 80,
        preDedupDiscoveredCallCount: 80,
        uncoveredTargets: [],
      },
    },
  });

  assert.deepEqual(mergedCounts["0x022c0d9f"], {
    selectorTxCount: 120,
    coveredTxCount: 117,
    fullyCoveredTxCount: 117,
    selectorCallCount: 145,
    preDedupDiscoveredCallCount: 142,
    uncoveredTargets: [
      { target: ROUTER, count: 3 },
      { target: USER, count: 1 },
    ],
  });
  assert.deepEqual(mergedCounts["0x3df02124"], {
    selectorTxCount: 70,
    coveredTxCount: 70,
    fullyCoveredTxCount: 70,
    selectorCallCount: 80,
    preDedupDiscoveredCallCount: 80,
    uncoveredTargets: [],
  });

  const refreshedParity = evaluatePreAggregatedSelectorParity({
    selector: "0x3df02124",
    selectorTxCount: mergedCounts["0x3df02124"]!.selectorTxCount!,
    coveredTxCount: mergedCounts["0x3df02124"]!.coveredTxCount!,
    selectorCallCount: mergedCounts["0x3df02124"]!.selectorCallCount!,
    preDedupDiscoveredCallCount: mergedCounts["0x3df02124"]!.preDedupDiscoveredCallCount,
    uncoveredTargets: mergedCounts["0x3df02124"]!.uncoveredTargets,
  });
  assert.equal(refreshedParity.parityOk, true);
});
