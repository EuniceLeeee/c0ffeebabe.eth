import { ethers } from "ethers";
import { RuntimeAmountProgram, withRuntimeHopContext, type RuntimeAmountLeg, type RuntimeSettlementRequest } from "../../adapters/runtime-amount-program.js";
import type { ResolvedPlanNode } from "../../shared/types/plan.js";

type Leg = RuntimeAmountLeg & { readonly tokenIn: string; readonly tokenOut: string };
const token = new ethers.Interface(["function balanceOf(address) view returns(uint256)"]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Capability-driven composition. Every ABI, debt interpretation and receiver
 * is issued by its Family. No pool/Family id, protocol math or external quote. */
type SettlementInput = {
  legs: readonly Leg[]; executor: string;
  build(index: number, request: RuntimeSettlementRequest): RuntimeAmountLeg | null;
};
export function buildRuntimeSettlementRoot(input: SettlementInput & { amount: bigint; minimumProfit: bigint }): ResolvedPlanNode | null {
  if (input.amount <= 0n || input.minimumProfit < 1n) return null;
  return prepareRuntimeSettlement(input)?.(input.amount, input.minimumProfit) ?? null;
}

/** ABI layout is fixed: two uint256 heads followed by the tuple-array offset
 * and tail. Encode the immutable route once; only the two declared words vary. */
export function prepareRuntimeSettlementFlowHash(legs: readonly { tokenIn: string; tokenOut: string; program: string }[]) {
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ["uint256", "uint256", "tuple(address tokenIn,address tokenOut,bytes program)[]"], [0n, 0n, legs]);
  const tail = encoded.slice(2 + 64 * 2);
  return (amount: bigint, minimumReturn: bigint) => ethers.keccak256(
    ethers.toBeHex(amount, 32) + ethers.toBeHex(minimumReturn, 32).slice(2) + tail);
}

/** Prepare only amount-independent capability/quote/recipient programs. Every
 * amount still builds its own debt payment, witness and conservation guards. */
export function prepareRuntimeSettlement(input: SettlementInput):
  ((amount: bigint, minimumProfit: bigint) => ResolvedPlanNode | null) | null {
  const { executor } = input;
  const legs = input.legs.map(leg => ({ ...leg, settlement: leg.settlement && { ...leg.settlement } }));
  if (legs.length < 2 || legs.length > 6 || legs.slice(0, -1).some(leg => leg.inputMode !== undefined)) return null;
  const last = legs.at(-1)!;
  const recipient = last.settlement?.deferredInput;
  if (last.inputMode !== undefined && (last.inputMode !== "maximum" || !recipient || !same(recipient, executor))) return null;
  if (!recipient || !legs.slice(0, -1).every(leg => leg.settlement?.quoteOutput) ||
      !legs.at(-2)!.settlement?.directOutput) return null;
  if (!same(legs[0]!.tokenIn, last.tokenOut) || legs.some((leg, i) =>
    same(leg.tokenIn, leg.tokenOut) || i > 0 && !same(legs[i - 1]!.tokenOut, leg.tokenIn))) {
    throw new Error("runtime settlement continuity");
  }
  if (same(legs[0]!.tokenIn, ethers.ZeroAddress)) return null;
  if (same(legs.at(-2)!.tokenOut, ethers.ZeroAddress) && !same(recipient, executor)) return null;
  const flowHashAt = prepareRuntimeSettlementFlowHash(legs);
  const legsJson = JSON.stringify(legs);
  const quotes: RuntimeAmountLeg[] = [], fixedExecution: Array<Leg | null> = [];
  // A single upstream leg can settle the authenticated debt directly. Longer
  // prefixes retain receipt measurement at their custody boundaries.
  const directDebt = legs.length === 2 && legs[0]!.settlement?.settleOutput === true &&
    last.settlement?.deferredDebtInput === true;
  for (let i = 0; i < legs.length - 1; i++) {
    const quote = input.build(i, { kind: "quote-output", recipient: i === legs.length - 2 ? recipient : executor });
    const action = directDebt ? null
      : i === legs.length - 2 ? input.build(i, { kind: "direct-output", recipient }) : legs[i]!;
    if (!quote || (!directDebt && !action)) return null;
    quotes.push(quote); fixedExecution.push(action && { ...action, tokenIn: legs[i]!.tokenIn, tokenOut: legs[i]!.tokenOut });
  }
  const balanceData = new Map<string, string>();
  const balanceOf = (receiver: string) => {
    let data = balanceData.get(receiver);
    if (data === undefined) { data = token.encodeFunctionData("balanceOf", [receiver]); balanceData.set(receiver, data); }
    return data;
  };
  return (amount, minimumProfit) => {
    if (amount <= 0n || minimumProfit < 1n) return null;
    const flowHash = flowHashAt(amount, amount + minimumProfit);
    const tagged = (index: number, program: string): Uint8Array => withRuntimeHopContext(index, flowHash, program);
    const execution: Leg[] = [];
    for (let i = 0; i < fixedExecution.length; i++) {
      const action = directDebt ? input.build(i, { kind: "settle-output", recipient, amountIn: amount }) : fixedExecution[i];
      if (!action) return null;
      execution.push({ ...action, tokenIn: legs[i]!.tokenIn, tokenOut: legs[i]!.tokenOut });
    }
    // Measure each real receipt, including credit at the final debt recipient.
    // Every leg is limited to its working input and cannot consume old inventory.
    const readBalance = (p: RuntimeAmountProgram, asset: string, account: string, reg: number) =>
      same(asset, ethers.ZeroAddress) ? p.nativeBalance(reg) : p.call(asset, balanceOf(account), { static: true }).load(reg, 0);
    const payment = new RuntimeAmountProgram();
    if (directDebt) {
      // A fixed transfer argument is not proof of the sender's actual debit for
      // arbitrary ERC20s. Retain the spending bound; downstream debt validation
      // replaces only the duplicate output-credit measurements.
      readBalance(payment, legs[0]!.tokenIn, executor, 1)
        .constant(2, amount).math("sub", 1, 1, 2)
        .run(tagged(0, execution[0]!.program));
      readBalance(payment, legs[0]!.tokenIn, executor, 2)
        .equal(2, 1);
    }
    else {
    for (let i = 0; i < execution.length; i++) {
      const leg = execution[i]!, receiver = i === execution.length - 1 ? recipient : executor;
      readBalance(payment, leg.tokenIn, executor, 1)
        .constant(7, 0n).math("add", 7, 0, 7);
      readBalance(payment, leg.tokenOut, receiver, 2)
        .run(tagged(i, leg.program), 0, 3);
      readBalance(payment, leg.tokenIn, executor, 4)
        .math("sub", 4, 1, 4).constant(5, 1n).math("sub", 6, 4, 5).equal(4, 7);
      readBalance(payment, leg.tokenOut, receiver, 4)
        .math("sub", 0, 4, 2).constant(5, 1n).math("sub", 6, 0, 5);
    }
    }
    const deferred = input.build(legs.length - 1, { kind: "deferred-input",
      paymentAmount: amount, paymentProgram: ethers.hexlify(payment.bytes()), ...(directDebt ? { paymentInput: "debt" as const } : {}) });
    if (!deferred) return null;
    const assets = [...new Set(legs.map(leg => leg.tokenIn.toLowerCase()).filter(asset => !same(asset, ethers.ZeroAddress)))];
    const p = new RuntimeAmountProgram();
    assets.forEach((asset, i) => p.call(asset, balanceOf(executor), { static: true }).load(i + 1, 0));
    p.nativeBalance(7).constant(8, 0n).math("add", 8, 0, 8);
    quotes.forEach((quote, i) => p.run(tagged(i, quote.program), 8, 8, true));
    p.run(tagged(legs.length - 1, deferred.program), 8, 9);
    assets.forEach((asset, i) => {
      p.call(asset, balanceOf(executor), { static: true }).load(10, 0);
      if (i === 0) p.math("sub", 10, 10, 1).constant(11, minimumProfit).math("sub", 10, 10, 11);
      else if (last.inputMode === "maximum" && same(asset, last.tokenIn)) p.math("sub", 10, 10, i + 1);
      else p.equal(10, i + 1);
    });
    p.nativeBalance(10);
    if (last.inputMode === "maximum" && same(last.tokenIn, ethers.ZeroAddress)) p.math("sub", 10, 10, 7);
    else p.equal(10, 7);
    return { adapterId: "runtime-amount-flow", target: executor, tokenIn: legs[0]!.tokenIn, tokenOut: last.tokenOut,
      amount, children: [], params: { minimumReturn: amount + minimumProfit,
        legs: legsJson, settlementProgram: ethers.hexlify(p.bytes()) } };
  };
}
