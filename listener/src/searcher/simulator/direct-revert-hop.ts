import { AbiCoder, Interface, ZeroAddress, ZeroHash, getBytes, keccak256, toUtf8Bytes } from "ethers";
import { isBotVmV4CompactDynamicScript } from "../../shared/executor/botvm-v4-dynamic-compiler.js";
import { compilePlan } from "../../shared/compiler/compiler.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import { runtimeSettlementFlowHash } from "../../adapters/runtime-amount-program.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { ResolvedPlan } from "../solver/solver.js";
import { validateEthSimulateV1ExecutionInput, type EthSimulateV1ExecutionInput } from "./eth-simulate-v1.js";

export const HOP_DIAGNOSTIC_SLOT = keccak256(toUtf8Bytes("BotVM.runtime.hop.diagnostic.key.v1"));
const ABI = new Interface(["error RuntimeHopFailed(uint256 hop,address target,bytes32 flowHash,bytes reason,bytes32 proof)"]);
const ERROR_ABI = new Interface(["error Error(string)"]);
const RUNTIME_MINIMUM_OUTPUT_ERROR = ERROR_ABI.encodeErrorResult("Error", ["runtime minimum output"]).toLowerCase();

/** Compatibility detection only. Production freezes the locally built executor
 * code at startup; a remote contract/selector is never the code authority. */
const HOP_DIAGNOSTIC_NEEDLE = HOP_DIAGNOSTIC_SLOT.slice(2);
const hopDiagnosticsSupportCache = new Map<string, boolean>();
export function supportsHopDiagnostics(code: string): boolean {
  const cached = hopDiagnosticsSupportCache.get(code);
  if (cached !== undefined) return cached;
  const supported = code.toLowerCase().includes(HOP_DIAGNOSTIC_NEEDLE);
  if (hopDiagnosticsSupportCache.size >= 64) hopDiagnosticsSupportCache.clear();
  hopDiagnosticsSupportCache.set(code, supported);
  return supported;
}

export interface DirectRevertEvidence {
  readonly executionInput: EthSimulateV1ExecutionInput;
  readonly returnData: string;
  readonly errorData?: string;
  readonly gasUsed: string;
}

/** Only our authenticated hop envelope is interpreted. Pool/token/funding
 * revert bytes inside `reason` are opaque, including lookalike custom errors.
 * The flow hash binds P, every leg and the return floors to the original plan. */
export function directRevertedRuntimeHop(plan: ResolvedPlan, edges: readonly TokenEdge[], saved: DirectRevertEvidence): {
  hopIndex: number; callTarget: string; rawReason: string;
} | null {
  try {
    // Rebuild the canonical snapshot: the route witness must bind the actual
    // calldata and simulation payload, not only a parallel scriptHex field.
    const input = validateEthSimulateV1ExecutionInput(saved.executionInput);
    if (isBotVmV4CompactDynamicScript(input.scriptHex)) return null;
    const code = input.executorRuntimeCode ?? ("chainExecutorRuntimeCode" in input ? input.chainExecutorRuntimeCode : undefined);
    if (!("diagnosticKey" in input) || !input.diagnosticKey || /^0x0{64}$/i.test(input.diagnosticKey) ||
        !code || !supportsHopDiagnostics(code.code)) return null;
    // Providers may put bytes in either field. Conflicting nonempty results
    // cannot supply a trustworthy attribution.
    if (saved.errorData && saved.errorData !== "0x" && saved.returnData !== "0x" &&
        saved.errorData.toLowerCase() !== saved.returnData.toLowerCase()) return null;
    const bytes = saved.returnData === "0x" ? saved.errorData : saved.returnData;
    if (!bytes) return null;
    const flows: ResolvedPlan["root"][] = [];
    const visit = (node: ResolvedPlan["root"]): void => {
      if (node.adapterId === "runtime-amount-flow") flows.push(node);
      node.children.forEach(visit);
    };
    visit(plan.root);
    const flow = flows[0];
    if (flows.length !== 1 || !flow || flow.amount !== plan.flashAmount || typeof flow.params.legs !== "string" ||
        typeof flow.params.minimumReturn !== "bigint") return null;
    const legs = JSON.parse(flow.params.legs) as { tokenIn: string; tokenOut: string; program: string }[];
    if (!Array.isArray(legs) || legs.length !== edges.length || legs.some((leg, i) =>
      leg.tokenIn.toLowerCase() !== edges[i]!.tokenIn.toLowerCase() ||
      leg.tokenOut.toLowerCase() !== edges[i]!.tokenOut.toLowerCase())) return null;
    const rootScript = compilePlan(plan.root, input.executor);
    if (bytesToHex(rootScript) !== input.scriptHex.toLowerCase()) return null;
    const decodeEnvelope = (raw: string) => {
      try {
        const decoded = ABI.parseError(raw);
        if (!decoded || ABI.encodeErrorResult(decoded.fragment, decoded.args).toLowerCase() !== raw.toLowerCase()) return null;
        const [hop, target, flowHash, reason, proof] = decoded.args;
        const normalizedFlowHash = String(flowHash).toLowerCase();
        if (hop < 0n || normalizedFlowHash === ZeroHash || getBytes(target).length !== 20) return null;
        const expected = keccak256(AbiCoder.defaultAbiCoder().encode(
          ["bytes32", "uint256", "address", "bytes32", "bytes32"],
          [input.diagnosticKey, hop, target, flowHash, keccak256(reason)],
        ));
        if (expected !== String(proof).toLowerCase()) return null;
        return { hop: BigInt(hop), callTarget: String(target).toLowerCase(), flowHash: normalizedFlowHash, rawReason: String(reason).toLowerCase() };
      } catch { return null; }
    };
    const wrapped = plan.root !== flow;
    let flowBytes = bytes;
    if (wrapped) {
      if (plan.root.children[0] !== flow || rootScript.length <= 92 || rootScript[0] !== 14 ||
          rootScript[36] !== 1 || rootScript[37] !== 9 || rootScript[38] !== 0 || rootScript[71] !== 1) return null;
      const outerFlowHash = bytesToHex(rootScript.subarray(39, 71));
      const outerTarget = bytesToHex(rootScript.subarray(72, 92));
      if (outerFlowHash === ZeroHash || outerTarget !== plan.root.target.toLowerCase()) return null;
      const outer = decodeEnvelope(bytes);
      if (!outer || outer.hop !== 0n || outer.callTarget !== outerTarget || outer.flowHash !== outerFlowHash) return null;
      flowBytes = outer.rawReason;
    }
    const script = wrapped ? compilePlan(flow, input.executor) : rootScript;
    const settlement = typeof flow.params.settlementProgram === "string";
    const zero = ZeroAddress.toLowerCase();
    const nativeFlow = !settlement && legs.some(leg =>
      leg.tokenIn.toLowerCase() === zero || leg.tokenOut.toLowerCase() === zero);
    const usesSettlementHash = settlement || nativeFlow;
    if (script[0] !== (usesSettlementHash ? 14 : 12)) return null;
    const expectedFlow = usesSettlementHash
      ? runtimeSettlementFlowHash(flow.amount, flow.params.minimumReturn, legs)
      : keccak256(script.slice(4));
    const decode = (raw: string) => {
      const env = decodeEnvelope(raw);
      if (!env || env.hop >= BigInt(edges.length) || env.flowHash !== expectedFlow) return null;
      return { hopIndex: Number(env.hop), callTarget: env.callTarget, rawReason: env.rawReason };
    };
    let result = decode(flowBytes);
    if (!result) return null;
    if (settlement) {
      // Only independently authenticated nested envelopes may move attribution
      // into a callback's prefix. External lookalike errors remain opaque.
      for (let depth = 0; depth < 8; depth++) {
        const child = decode(result.rawReason);
        if (!child) break;
        result = child;
        if (depth === 7 && decode(result.rawReason)) return null;
      }
      // A deferred venue may replace the callback's error. Its outer failure
      // alone cannot prove whether that venue or an upstream payment failed.
      // Preserve the original response; reject the route, not a guessed pool.
      if (result.hopIndex === edges.length - 1) return null;
    } else if (wrapped && script[0] === 12 && result.rawReason === RUNTIME_MINIMUM_OUTPUT_ERROR && result.hopIndex > 0) {
      // On funded 0x0c flows, hop > 0 "runtime minimum output" either reflects
      // whole-cycle unprofitability on the closing hop (output < P + minProfit)
      // or upstream 1-unit dust starvation. Reject the route without blaming a
      // healthy downstream/closing pool; genuine call reverts still attribute.
      return null;
    }
    return result;
  } catch { return null; }
}
