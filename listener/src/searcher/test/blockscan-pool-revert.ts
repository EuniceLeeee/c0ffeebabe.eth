import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ethers } from "ethers";
import { RuntimeAmountProgram, runtimeAmountFlowAdapter, runtimeSettlementFlowHash } from "../../adapters/runtime-amount-program.js";
import { assertBalanceAdapter } from "../../adapters/assert-balance.js";
import { erc20ApproveAdapter, erc20TransferAdapter } from "../../adapters/erc20.js";
import { register } from "../../adapters/registry.js";
import { compileSelectorNativeFundingFamily } from "../venues/selector-native-funding.js";
import { normalizeSelectorNativeFundingDefinition } from "../venues/selector-native-funding-definition.js";
import { compilePlan } from "../../shared/compiler/compiler.js";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import { buildEthSimulateV1ExecutionInput, validateEthSimulateV1ExecutionInput } from "../simulator/eth-simulate-v1.js";
import { HOP_DIAGNOSTIC_SLOT, directRevertedRuntimeHop, type DirectRevertEvidence } from "../simulator/direct-revert-hop.js";
import { runtimeProgramMatchesCall } from "../simulator/runtime-program-match.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { buildBlockScanEthView } from "../blockscan-eth-view.js";
import { BlockScanPoolRevertAttributor, poolRevertFilterEnabled } from "../blockscan-pool-revert.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { scanBlockStateFromResolvedMids, type BlockScanCoreConfig, type ResolvedBlockScanQuote } from "../detector/blockscan-scanner-core.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { revertedRuntimeHop, type RevertCallFrame } from "../simulator/revert-hop.js";
import type { SimulationResult } from "../simulator/botvm-simulator.js";
import type { ResolvedPlan } from "../solver/solver.js";
import { blockScanEdgeKey } from "../venues/blockscan-state-capability.js";

const addr = (n: number) => ethers.getAddress("0x" + n.toString(16).padStart(40, "0"));
const executor = addr(1), owner = addr(2), a = ADDR.WETH.toLowerCase(), b = addr(4);
const edge = (target: string, tokenIn = a, tokenOut = b): TokenEdge => ({
  target, tokenIn, tokenOut, adapterId: "univ2-swap", slotKind: "swap",
  edgeKind: "swap", leavesStandingPosition: false,
});
const edges = [edge(addr(11)), edge(addr(12), b, a)];
const abi = new ethers.Interface(["function exchange(uint256 amount,bytes32 identity)", "error Error(string)"]);
const data = abi.encodeFunctionData("exchange", [0n, ethers.ZeroHash]);
const program = (target: string) => ethers.hexlify(new RuntimeAmountProgram()
  .constant(1, 2n).math("add", 2, 0, 1).equal(0, 0)
  .call(target, data, { patches: [{ offset: 4, reg: 0 }] }).bytes());
const legs = edges.map(e => ({ tokenIn: e.tokenIn, tokenOut: e.tokenOut, program: program(e.target) }));
const plan: ResolvedPlan = {
  root: { adapterId: "runtime-amount-flow", target: executor, tokenIn: a, tokenOut: a,
    amount: 100n, params: { legs: JSON.stringify(legs), minimumReturn: 101n }, children: [] },
  flashAmount: 100n, profitToken: a, netProfit: 1n, templateName: "pool attribution",
};
const failedCall: RevertCallFrame = { type: "CALL", from: executor, to: edges[0]!.target,
  input: abi.encodeFunctionData("exchange", [100n, ethers.ZeroHash]), error: "execution reverted", output: "0x" };
const trace: RevertCallFrame = { type: "CALL", from: owner, to: executor, input: "0xaabb",
  error: "execution reverted", output: abi.encodeErrorResult("Error", ["runtime external call"]),
  calls: [failedCall] };
assert(runtimeProgramMatchesCall(legs[0]!.program, failedCall));
assert(!runtimeProgramMatchesCall(legs[0]!.program, { ...failedCall, type: "STATICCALL" }));
assert(!runtimeProgramMatchesCall(legs[0]!.program, { ...failedCall,
  input: abi.encodeFunctionData("exchange", [100n, "0x" + "11".repeat(32)]) }));
assert(!runtimeProgramMatchesCall(legs[0]!.program.slice(0, -2), failedCall));
assert.equal(revertedRuntimeHop(plan, edges, trace, executor), 0);
for (const variant of [
  { ...trace, error: undefined },
  { ...trace, output: abi.encodeErrorResult("Error", ["runtime minimum output"]) },
  { ...trace, calls: [{ ...failedCall, error: "out of gas" }] },
  { ...trace, calls: [failedCall, { ...failedCall, error: undefined }] },
  { ...trace, calls: [{ ...failedCall, from: owner }] },
]) assert.equal(revertedRuntimeHop(plan, edges, variant, executor), null);
assert.equal(revertedRuntimeHop({ ...plan, root: { ...plan.root, params: {
  ...plan.root.params, legs: JSON.stringify([legs[0], legs[0]]),
} } }, [edges[0]!, edges[0]!], trace, executor), null, "ambiguous repeated call cannot poison a pool");
assert.equal(revertedRuntimeHop(plan, [edge(addr(13)), edges[1]!], trace, executor), null,
  "a Family-emitted support call cannot be relabelled as another pool");

const source = { number: 100, hash: "0x" + "aa".repeat(32), generation: 1 };
register(runtimeAmountFlowAdapter);
const inputContext = { source, owner, executor,
  header: { number: 100, hash: source.hash, parentHash: ethers.ZeroHash,
    timestamp: 1800000000, baseFeePerGas: 1n, gasUsed: 30000000n, gasLimit: 60000000n, transactionHashes: [] },
  profitToken: a,
  executorRuntimeCode: loadBotVmRuntimeCode(owner), diagnosticKey: "0x" + "34".repeat(32),
};
const executionInput = buildEthSimulateV1ExecutionInput({ ...inputContext,
  scriptHex: ethers.hexlify(compilePlan(plan.root, executor)) });
assert.equal(executionInput.schemaVersion, 4);
assert.deepEqual(validateEthSimulateV1ExecutionInput(JSON.parse(JSON.stringify(executionInput))), executionInput);
const withWrongStorage = JSON.parse(JSON.stringify(executionInput));
withWrongStorage.simulateParams[0].blockStateCalls[0].stateOverrides[executor].stateDiff[HOP_DIAGNOSTIC_SLOT] = ethers.ZeroHash;
assert.throws(() => validateEthSimulateV1ExecutionInput(withWrongStorage));
const diagnosticAbi = new ethers.Interface([
  "error RuntimeHopFailed(uint256 hop,address target,bytes32 flowHash,bytes reason,bytes32 proof)",
]);
const directEvidence = (hop: number, reason = "0x", target = edges[hop]!.target): DirectRevertEvidence => {
  const flowHash = ethers.keccak256(compilePlan(plan.root, executor).slice(4));
  const proof = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ["bytes32", "uint256", "address", "bytes32", "bytes32"],
    [executionInput.diagnosticKey, hop, target, flowHash, ethers.keccak256(reason)],
  ));
  return { executionInput, gasUsed: "123456", returnData: diagnosticAbi.encodeErrorResult("RuntimeHopFailed",
    [hop, target, flowHash, reason, proof]) };
};
const evidence = directEvidence(0);
assert.equal(directRevertedRuntimeHop(plan, edges, evidence)?.hopIndex, 0);
// Chain diagnosis retains the production bytecode and the same authenticated
// hop proof. Replaying a naked RuntimeHopFailed without the key stays rejected.
const chainInput = buildEthSimulateV1ExecutionInput({ ...inputContext,
  executorRuntimeCode: undefined, chainExecutorRuntimeCode: inputContext.executorRuntimeCode,
  scriptHex: executionInput.scriptHex });
assert.equal(chainInput.schemaVersion, 7);
assert.deepEqual(chainInput.simulateParams[0].blockStateCalls[0].stateOverrides[executor],
  { stateDiff: { [HOP_DIAGNOSTIC_SLOT]: inputContext.diagnosticKey } });
assert.equal(directRevertedRuntimeHop(plan, edges, { ...evidence, executionInput: chainInput })?.hopIndex, 0);
const noDiagnosis = buildEthSimulateV1ExecutionInput({ ...inputContext,
  executorRuntimeCode: undefined, diagnosticKey: undefined, scriptHex: executionInput.scriptHex });
assert.equal(directRevertedRuntimeHop(plan, edges, { ...evidence, executionInput: noDiagnosis }), null);
for (const mutate of [
  (x: any) => { x.simulateParams[0].blockStateCalls[0].stateOverrides[executor].code = inputContext.executorRuntimeCode.code; },
  (x: any) => { delete x.chainExecutorRuntimeCode; },
  (x: any) => { x.chainExecutorRuntimeCode.keccak256 = ethers.ZeroHash; },
  (x: any) => { x.schemaVersion = 4; },
]) {
  const changed = JSON.parse(JSON.stringify(chainInput)); mutate(changed);
  assert.throws(() => validateEthSimulateV1ExecutionInput(changed));
  assert.equal(directRevertedRuntimeHop(plan, edges, { ...evidence, executionInput: changed }), null);
}
assert.equal(directRevertedRuntimeHop({ ...plan, flashAmount: 99n }, edges, evidence), null);
assert.equal(directRevertedRuntimeHop(plan, edges, { ...evidence,
  returnData: evidence.returnData.slice(0, -2) + "aa" }), null, "foreign errors cannot forge the envelope");
assert.equal(directRevertedRuntimeHop(plan, edges, { ...evidence,
  errorData: "0xdeadbeef" }), null, "conflicting original response bytes are unresolved");
assert.equal(directRevertedRuntimeHop(plan, edges, { ...evidence,
  executionInput: { ...executionInput, diagnosticKey: "0x" + "56".repeat(32) } }), null, "another trial cannot replay the proof");
// Compact callback execution is authenticated against both the original route
// witness and the exact final calldata. No trace or balance query is needed.
const compactPlan: ResolvedPlan = { ...plan, root: { ...plan.root, params: { ...plan.root.params,
  settlementProgram: ethers.hexlify(new RuntimeAmountProgram().constant(1, 1n).bytes()) } } };
const compactInput = buildEthSimulateV1ExecutionInput({ ...inputContext,
  scriptHex: ethers.hexlify(compilePlan(compactPlan.root, executor)) });
const compactHash = runtimeSettlementFlowHash(100n, 101n, legs);
const envelope = (hop: number, reason: string, key = executionInput.diagnosticKey!, hash = compactHash) =>
  diagnosticAbi.encodeErrorResult("RuntimeHopFailed", [hop, edges[hop]!.target, hash, reason,
    ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "uint256", "address", "bytes32", "bytes32"], [key, hop, edges[hop]!.target, hash, ethers.keccak256(reason)]))]);
const compactEvidence = { ...evidence, executionInput: compactInput, returnData: envelope(1, envelope(0, "0xabcd")) };
const rawChainInput = buildEthSimulateV1ExecutionInput({ ...inputContext,
  scriptHex: compactInput.scriptHex, executorRuntimeCode: undefined,
  chainExecutorRuntimeCode: inputContext.executorRuntimeCode, executionEntry: "raw" });
assert.equal(rawChainInput.schemaVersion, 8);
assert.deepEqual(rawChainInput.simulateParams[0].blockStateCalls[0].stateOverrides[executor],
  { stateDiff: { [HOP_DIAGNOSTIC_SLOT]: inputContext.diagnosticKey } });
assert.equal(directRevertedRuntimeHop(compactPlan, edges, { ...compactEvidence, executionInput: rawChainInput })?.hopIndex, 0);
assert.deepEqual(directRevertedRuntimeHop(compactPlan, edges, compactEvidence),
  { hopIndex: 0, callTarget: edges[0]!.target.toLowerCase(), rawReason: "0xabcd" });
for (const returnData of [envelope(1, "0xabcd"), envelope(1, envelope(0, "0xabcd", ethers.ZeroHash)),
  envelope(0, "0xabcd", executionInput.diagnosticKey!, ethers.ZeroHash)]) {
  assert.equal(directRevertedRuntimeHop(compactPlan, edges, { ...compactEvidence, returnData }), null,
    "masked or forged callback failures cannot blacklist the opening venue");
}
assert.equal(directRevertedRuntimeHop(compactPlan, edges, { ...compactEvidence, executionInput }), null,
  "diagnostic and submitted script must not diverge");
for (const field of ["calldata", "wire", "diagnostic-storage"]) {
  const drifted = JSON.parse(JSON.stringify(compactInput));
  if (field === "calldata") drifted.calldata = executionInput.calldata;
  if (field === "wire") drifted.simulateParams[0].blockStateCalls[0].calls[1].data = executionInput.calldata;
  if (field === "diagnostic-storage") {
    drifted.simulateParams[0].blockStateCalls[0].stateOverrides[executor].stateDiff[HOP_DIAGNOSTIC_SLOT] = ethers.ZeroHash;
  }
  assert.equal(directRevertedRuntimeHop(compactPlan, edges, { ...compactEvidence, executionInput: drifted }), null,
    `${field} drift cannot supply pool attribution`);
}
let traceCalls = 0;
const sim: SimulationResult = { success: false, netProfit: 0n, grossProfit: 0n, gasUsed: 0n,
  profitToken: a, calldata: executionInput.calldata,
  failure: { kind: "revert", code: "TRANSACTION_REVERTED", cause: new Error("fixture") },
  revertEvidence: evidence,
  traceRevert: async () => { traceCalls++; throw new Error("must not add a trace request"); },
};
const root = mkdtempSync(join(tmpdir(), "pool-revert-test-"));
const control = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 3000 });
const request = () => ({ source, edges, p: 100n, trials: [{ plan, sim }], ...control() });
try {
  const cache = new BlockScanSimRejectCache();
  const writer = new BlockScanPoolRevertAttributor(cache, root);
  const path = await writer.record(request());
  assert(path);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  const chainCache = new BlockScanSimRejectCache();
  const chainWriter = new BlockScanPoolRevertAttributor(chainCache, root);
  assert(await chainWriter.record({ ...request(), trials: [{ plan,
    sim: { ...sim, revertEvidence: { ...evidence, executionInput: chainInput } } }] }));
  assert(chainCache.hasPool(edges[0]!));
  assert(!chainCache.hasPool(edges[1]!));
  assert.equal(traceCalls, 0, "chain mode must not request a trace");
  assert.equal(saved.trials[0].attribution.callTarget, edges[0]!.target.toLowerCase());
  assert.equal(saved.trials[0].returnData, evidence.returnData);
  assert.equal(saved.policy, "p-revert-failed-hop-any-cause");
  assert.equal(saved.trials[0].executionInput.source.hash, source.hash);
  assert(cache.hasPool(edges[0]!));
  assert(!cache.hasPool(edges[1]!), "the shared tail pool remains eligible");
  assert.equal(cache.hasPool(edge(edges[0]!.target, b, a)), true);
  assert.equal(new BlockScanSimRejectCache().hasPool(edges[0]!), false);
  cache.clear();
  assert(!cache.hasPool(edges[0]!));
  for (const variant of [
    { ...sim, revertEvidence: undefined },
    { ...sim, revertEvidence: { ...evidence, returnData: "0x" } },
    { ...sim, revertEvidence: { ...evidence, executionInput: { ...executionInput,
      source: { ...source, hash: "0x" + "bb".repeat(32) } } } },
    { ...sim, revertEvidence: { ...evidence, returnData: abi.encodeErrorResult("Error", ["min profit"]) } },
    { ...sim, failure: { kind: "rpc", code: 429, cause: new Error("rate limit") } },
    { ...sim, success: true },
  ]) {
    assert.equal(await writer.record({ ...request(), trials: [{ plan, sim: variant }] }), null);
    assert(!cache.hasPool(edges[0]!));
  }
  assert.equal(await writer.record({ ...request(), p: 99n }), null, "only P is eligible");
  assert.equal(await writer.record({ ...request(), signal: AbortSignal.abort() }), null);
  assert.equal(await writer.record({ ...request(), deadlineAtMs: 0 }), null);
  assert.equal(await writer.record({ ...request(), trials: [{ plan, sim }, { plan, sim: { ...sim,
    revertEvidence: directEvidence(1),
  } }] }), null, "different P-trial attribution stays unresolved");
  const unwritable = new BlockScanPoolRevertAttributor(cache, join(path, "not-a-directory"));
  assert.equal(await unwritable.record(request()), null);
  assert(!cache.hasPool(edges[0]!), "unsaved evidence must never create pool policy");
  // Policy deliberately does not classify reasons. A hop-specific executor
  // floor or token/support call is eligible, but no other hop inherits it.
  for (const reason of ["runtime minimum output", "token transfer failed", "unsupported error"]) {
    assert(await writer.record({ ...request(), trials: [{ plan, sim: { ...sim,
      revertEvidence: directEvidence(1, abi.encodeErrorResult("Error", [reason]), b),
    } }] }));
    assert(cache.hasPool(edges[1]!));
    assert(!cache.hasPool(edges[0]!));
    cache.clear();
  }
  assert.equal(traceCalls, 0);
  const shared = { ...edges[0]!, instanceKey: "logical-instance-1" };
  assert(cache.recordPool(shared, sim, { amount: 100n, p: 100n }));
  assert(!cache.hasPool({ ...shared, instanceKey: "logical-instance-2" }));
  const id1 = { ...edges[0]!, poolId: "0x" + "11".repeat(32) };
  assert(cache.recordPool(id1, sim, { amount: 100n, p: 100n }));
  assert(!cache.hasPool({ ...id1, poolId: "0x" + "22".repeat(32) }));

  // Flash-loan wrapped (Morpho 0xe0232b42) 0x0c and native-ETH 0x0e flows:
  // unwrap authenticated outer RuntimeHopFailed, attribute genuine hop reverts,
  // and refuse to blame downstream/closing 0x0c hops on "runtime minimum output".
  register(assertBalanceAdapter);
  register(erc20ApproveAdapter);
  register(erc20TransferAdapter);
  const morphoDef = normalizeSelectorNativeFundingDefinition(JSON.parse(readFileSync(
    new URL("../venues/selector-native/selector-e0232b42-family/selector-e0232b42.json", import.meta.url), "utf8")));
  const morphoPlugin = compileSelectorNativeFundingFamily(morphoDef);
  register(morphoPlugin.actionAdapters[0]!);
  const morphoProvider = addr(77).toLowerCase();
  const morphoBinding = {
    chainId: 1, provider: morphoProvider, selector: morphoDef.selector,
    signature: morphoDef.signature, asset: a,
  };
  const morphoSource = morphoPlugin.funding.liquidity.sources([a], [morphoBinding])[0]!;
  const morphoOffer = {
    fundingId: morphoSource.fundingId, asset: a, binding: morphoSource.binding,
    liquidityHolder: morphoSource.liquidityHolder, liquidityResourceKey: morphoSource.liquidityResourceKey,
    maxBorrow: 10_000n, fee: 0n, feeRate: 0n, feeScale: 1n,
    actionAdapterId: morphoPlugin.actionAdapters[0]!.id, planningPriority: 0, liquidityPriority: 0,
  };
  const wrapPlan = (flowNode: ResolvedPlan["root"]): ResolvedPlan => ({
    root: morphoPlugin.funding.repayment.buildBorrowFragment({
      offer: morphoOffer, amount: 100n, minProfit: 1n,
      children: [{ requirements: [], nodes: [flowNode] }],
    }).nodes[0]!,
    flashAmount: 100n, profitToken: a, netProfit: 1n, templateName: "wrapped-pool-attribution",
  });
  const wrapEnvelope = (wrappedRoot: ResolvedPlan["root"], innerBytes: string, outerFlowOverride?: string, outerTargetOverride?: string) => {
    const rootBytes = compilePlan(wrappedRoot, executor);
    const outerHash = outerFlowOverride ?? ethers.hexlify(rootBytes.slice(39, 71));
    const outerTarget = outerTargetOverride ?? morphoProvider;
    const outerProof = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "uint256", "address", "bytes32", "bytes32"],
      [executionInput.diagnosticKey, 0n, outerTarget, outerHash, ethers.keccak256(innerBytes)],
    ));
    return diagnosticAbi.encodeErrorResult("RuntimeHopFailed", [0n, outerTarget, outerHash, innerBytes, outerProof]);
  };

  const wrapped0c = wrapPlan(plan.root);
  const wrapped0cInput = buildEthSimulateV1ExecutionInput({
    ...inputContext, executorRuntimeCode: undefined, chainExecutorRuntimeCode: inputContext.executorRuntimeCode,
    scriptHex: ethers.hexlify(compilePlan(wrapped0c.root, executor)),
  });
  const innerFlow0cHash = ethers.keccak256(compilePlan(plan.root, executor).slice(4));
  const inner0c = (hop: number, reasonHex: string) => envelope(hop, reasonHex, executionInput.diagnosticKey!, innerFlow0cHash);
  for (const hop of [0, 1]) {
    const ret = wrapEnvelope(wrapped0c.root, inner0c(hop, "0xdeadbeef"));
    const wCache = new BlockScanSimRejectCache();
    const wWriter = new BlockScanPoolRevertAttributor(wCache, root);
    const rec = await wWriter.record({
      ...request(),
      trials: [{ plan: wrapped0c, sim: { ...sim, calldata: wrapped0cInput.calldata,
        revertEvidence: { executionInput: wrapped0cInput, gasUsed: "123456", returnData: ret } } }],
    });
    assert(rec, `wrapped 0x0c call revert at hop ${hop} must record pool`);
    assert(wCache.hasPool(edges[hop]!));
    assert(!wCache.hasPool(edges[1 - hop]!));
  }
  const minOutErr = abi.encodeErrorResult("Error", ["runtime minimum output"]);
  assert.equal(directRevertedRuntimeHop(wrapped0c, edges, {
    executionInput: wrapped0cInput, gasUsed: "123456", returnData: wrapEnvelope(wrapped0c.root, inner0c(0, minOutErr)),
  })?.hopIndex, 0, "hop 0 zero output at full P still attributes hop 0");
  assert.equal(directRevertedRuntimeHop(wrapped0c, edges, {
    executionInput: wrapped0cInput, gasUsed: "123456", returnData: wrapEnvelope(wrapped0c.root, inner0c(1, minOutErr)),
  }), null, "wrapped 0x0c hop > 0 minimum output must not blame downstream/closing pool");
  assert.equal(directRevertedRuntimeHop(wrapped0c, edges, {
    executionInput: wrapped0cInput, gasUsed: "123456",
    returnData: wrapEnvelope(wrapped0c.root, inner0c(0, "0xdeadbeef"), "0x" + "99".repeat(32)),
  }), null, "forged outer flowHash must be rejected");
  assert.equal(directRevertedRuntimeHop(wrapped0c, edges, {
    executionInput: wrapped0cInput, gasUsed: "123456",
    returnData: wrapEnvelope(wrapped0c.root, inner0c(0, "0xdeadbeef"), undefined, addr(88)),
  }), null, "forged outer target must be rejected");

  // Native ETH (ZeroAddress) 0x0e flow inside flash loan wrapper
  const nativeEdges = [
    edge(addr(21), a, ethers.ZeroAddress),
    edge(addr(22), ethers.ZeroAddress, b),
    edge(addr(23), b, a),
  ];
  const nativeLegs = nativeEdges.map(e => ({ tokenIn: e.tokenIn, tokenOut: e.tokenOut, program: program(e.target) }));
  const nativeFlowNode: ResolvedPlan["root"] = {
    adapterId: "runtime-amount-flow", target: executor, tokenIn: a, tokenOut: a,
    amount: 100n, params: { legs: JSON.stringify(nativeLegs), minimumReturn: 101n }, children: [],
  };
  const wrappedNative = wrapPlan(nativeFlowNode);
  const wrappedNativeInput = buildEthSimulateV1ExecutionInput({
    ...inputContext, executorRuntimeCode: undefined, chainExecutorRuntimeCode: inputContext.executorRuntimeCode,
    scriptHex: ethers.hexlify(compilePlan(wrappedNative.root, executor)),
  });
  const nativeHash = runtimeSettlementFlowHash(100n, 101n, nativeLegs);
  const innerNativeHop1 = diagnosticAbi.encodeErrorResult("RuntimeHopFailed", [
    1, nativeEdges[1]!.target, nativeHash, "0xcafebabe",
    ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "uint256", "address", "bytes32", "bytes32"],
      [executionInput.diagnosticKey, 1, nativeEdges[1]!.target, nativeHash, ethers.keccak256("0xcafebabe")],
    )),
  ]);
  const nativeCache = new BlockScanSimRejectCache();
  const nativeWriter = new BlockScanPoolRevertAttributor(nativeCache, root);
  assert(await nativeWriter.record({
    source, edges: nativeEdges, p: 100n, ...control(),
    trials: [{ plan: wrappedNative, sim: { ...sim, calldata: wrappedNativeInput.calldata,
      revertEvidence: { executionInput: wrappedNativeInput, gasUsed: "123456", returnData: wrapEnvelope(wrappedNative.root, innerNativeHop1) } } }],
  }));
  assert(nativeCache.hasPool(nativeEdges[1]!));
  assert(!nativeCache.hasPool(nativeEdges[0]!));
  assert(!nativeCache.hasPool(nativeEdges[2]!));
} finally { rmSync(root, { recursive: true, force: true }); }
for (const value of [undefined, "0"]) assert.equal(poolRevertFilterEnabled(value), false);
assert.equal(poolRevertFilterEnabled("1"), true);
assert.throws(() => poolRevertFilterEnabled("true"));

// A toxic pool changes the K=1 anchor. Filtering must rebuild from full effective
// mids before pairing/ranking; deleting its resulting routes afterwards differs.
const allEdges = [11, 12, 13].flatMap(n => [edge(addr(n)), edge(addr(n), b, a)]);
const mids = new Map<string, ResolvedBlockScanQuote>(allEdges.map((e, i) => [blockScanEdgeKey(e), {
  kind: "v2", pool: e.target, edges: [e],
  mid: [1000, 0.001, 1, 1.1, 1, 1][i]!, feeBps: 0, depthProxy: 0,
  quoteAmountIn: 1000n, quoteAmountOut: [1000000n, 1n, 1000n, 1100n, 1000n, 1000n][i]!,
}]));
const cfg: BlockScanCoreConfig = { maxHops: 3, minSpreadBps: 0, maxCandidates: 1,
  budgetMs: 10000, ethSignalPairsPerToken: 1, pricedTokens: new Map([[a, { maxBorrow: 10n ** 18n }]]) };
const view = buildBlockScanEthView(allEdges, mids, 1, false);
const snapshot = () => JSON.stringify([...mids], (_key, value) => typeof value === "bigint" ? value.toString() : value);
const before = snapshot();
const base = { sourceBlock: 100, swapTouched: null, cfg, mids };
const off = scanBlockStateFromResolvedMids({ ...base, edges: allEdges, ethView: view });
assert(off.opportunities.some(o => o.seedEdges.some(e => e.target === addr(11))));
const on = scanBlockStateFromResolvedMids({ ...base, edges: allEdges, ethView: view,
  poolRevertExcludedEdge: e => e.target === addr(11) });
const expected = scanBlockStateFromResolvedMids({ ...base, edges: allEdges.filter(e => e.target !== addr(11)) });
assert(on.opportunities.length > 0);
assert.deepEqual(on.opportunities, expected.opportunities);
assert(on.opportunities.every(o => o.seedEdges.every(e => e.target !== addr(11))));
assert.equal(snapshot(), before, "the published effective table stays complete");
console.log("blockscan-pool-revert PASS (original-sim proof, any reason, no trace, P-only, persistence, run lifetime, pre-pair filtering)");

const fixtureDirectory = process.env.MEV_POOL_REVERT_FIXTURES;
if (fixtureDirectory) {
  const cache = new BlockScanSimRejectCache();
  const writer = new BlockScanPoolRevertAttributor(cache, join(fixtureDirectory, "verified-attribution"));
  let attributed = 0;
  let batTail: TokenEdge | undefined;
  for (const id of [1, 689, 4000, 6300, 6871]) {
    const fixture = JSON.parse(readFileSync(join(fixtureDirectory, `fixture-${id}.json`), "utf8"),
      (_key, value) => value?.$type === "bigint" ? BigInt(value.value) : value) as {
      expectedHop: number | null; expectedTarget: string | null; edges: TokenEdge[]; trace: RevertCallFrame;
      input: { plan: ResolvedPlan; originalResult: SimulationResult;
        source: typeof source; executionInput: typeof executionInput & { simulateParams: [
          { blockStateCalls: Array<{ calls: unknown[]; stateOverrides: unknown; blockOverrides: unknown }> }, unknown
        ] }; params: [unknown, unknown, { stateOverrides: unknown; blockOverrides: unknown }] };
    };
    const saved = fixture.input;
    const block = saved.executionInput.simulateParams[0].blockStateCalls[0]!;
    assert.deepEqual(saved.params[0], block.calls[1]);
    assert.deepEqual(saved.params[1], saved.executionInput.simulateParams[1]);
    assert.deepEqual(saved.params[2].stateOverrides, block.stateOverrides);
    assert.deepEqual(saved.params[2].blockOverrides, block.blockOverrides);
    const p = 2_000_000_000_000_000n;
    if (!saved.originalResult.success) assert.equal(saved.plan.flashAmount, p);
    if (id === 6871) batTail = fixture.edges.find(e => e.target.toLowerCase() === "0xae614a7a56cb79c04df2aeba6f5dab80a39ca78e");
    assert.equal(fixture.trace.input?.toLowerCase(), saved.executionInput.calldata.toLowerCase());
    const hop = revertedRuntimeHop(saved.plan, fixture.edges, fixture.trace, saved.executionInput.executor);
    assert.equal(hop, fixture.expectedHop, `saved production trial ${id}`);
    if (hop !== null) assert.equal(fixture.edges[hop]!.target.toLowerCase(), fixture.expectedTarget);
    // Historical trace decoding remains an offline diagnostic, never new-live policy.
    if (hop !== null) attributed++;
    console.log(JSON.stringify({ trial: id, historicalHopIndex: hop }));
  }
  assert.equal(attributed, 2);
  assert(batTail);
  assert(!cache.hasPool(batTail),
    "BAT tail must not inherit the AMPL failures");
  console.log("saved production traces PASS: two AMPL hops, two executor guards, BAT success control");
}
