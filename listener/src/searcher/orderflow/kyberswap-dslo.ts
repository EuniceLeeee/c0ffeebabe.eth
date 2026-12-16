import { ethers } from "ethers";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { backrunEdgeRecord, type PublicOverlayQuote } from "../backrun/backrun-overlay-graph.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";

export const DSLO = "0xcab2fa2eeab7065b45cbcf6e3936dde2506b4f6c";
const UNITS = 100_000n;
const ORDER = "uint256 salt,address makerAsset,address takerAsset,address maker,address receiver,address allowedSender," +
  "uint256 makingAmount,uint256 takingAmount,uint256 feeConfig,bytes makerAssetData,bytes takerAssetData," +
  "bytes getMakerAmount,bytes getTakerAmount,bytes predicate,bytes interaction";
const abi = new ethers.Interface([
  "function fillOrderTo(((" + ORDER + ") order,(bytes orderSignature,bytes opSignature) signature," +
  "uint32 opExpireTime,address target,bytes callbackData) params," +
  "(uint256 makingAmount,uint256 takingAmount,uint256 thresholdAmount) amountData,address sender)",
]);
const orderTypes = { Order: ORDER.split(",").map(field => {
  const [type, name] = field.split(" ");
  return { type: type!, name: name! };
}) };
const domain = { name: "Kyber DSLO Protocol", version: "1", chainId: 1, verifyingContract: DSLO };
type Row = Record<string, unknown>;
const min = (a: bigint, b: bigint) => a < b ? a : b;
function uint(v: unknown): bigint {
  if (!(typeof v === "string" && /^\d{1,78}$/.test(v)) && !Number.isSafeInteger(v)) throw Error("uint");
  const n = BigInt(String(v));
  if (n < 0n || n > ethers.MaxUint256) throw Error("uint");
  return n;
}
function hex(v: unknown, maxBytes = 2048): string {
  if (typeof v !== "string" || v.length > maxBytes * 2 + 2) throw Error("bytes");
  const data = "0x" + v.replace(/^0x/i, "").toLowerCase();
  if (!ethers.isHexString(data, true) || data.length > maxBytes * 2 + 2) throw Error("bytes");
  return data;
}
function address(v: unknown): string {
  if (typeof v !== "string" || !ethers.isHexString(v, 20)) throw Error("address");
  return v.toLowerCase();
}
const fee = (amount: bigint, rate: bigint) => (amount * rate + UNITS - 1n) / UNITS;

export function parseDsloOrder(row: Row, executor: string, targetTime: number) {
  try {
    const id = uint(row.id).toString();
    const expiry = Number(uint(row.expiredAt));
    if (id === "0" || uint(row.chainId) !== 1n || address(row.contractAddress) !== DSLO ||
        !Number.isSafeInteger(expiry) || expiry <= targetTime + 3) return null;
    const makerAsset = address(row.makerAsset), takerAsset = address(row.takerAsset);
    const allowedSender = address(row.allowedSenders);
    if (makerAsset === takerAsset || [makerAsset, takerAsset, address(row.maker), address(executor)].includes(ethers.ZeroAddress) ||
        (allowedSender !== ethers.ZeroAddress && allowedSender !== executor.toLowerCase())) return null;
    const makingAmount = uint(row.makingAmount), takingAmount = uint(row.takingAmount);
    const remainingTaking = takingAmount - uint(row.filledTakingAmount);
    let remainingMaking = makingAmount - uint(row.filledMakingAmount);
    for (const cap of [row.availableMakingAmount, row.makerBalanceAllowance]) {
      if (cap != null) remainingMaking = min(remainingMaking, uint(cap));
    }
    if (remainingMaking <= 0n || remainingTaking <= 0n || makingAmount * takingAmount > ethers.MaxUint256) return null;
    const feeConfig = uint(row.feeConfig);
    const rate = (feeConfig & ((1n << 160n) - 1n)) === 0n ? 0n : (feeConfig >> 160n) & 0xffffffffn;
    const takerFee = (feeConfig >> 192n) !== 0n;
    if (rate >= UNITS) return null;
    const order = {
      salt: uint(row.salt), makerAsset, takerAsset, maker: address(row.maker), receiver: address(row.receiver),
      allowedSender, makingAmount, takingAmount, feeConfig,
      makerAssetData: hex(row.makerAssetData ?? ""), takerAssetData: hex(row.takerAssetData ?? ""),
      getMakerAmount: hex(row.getMakerAmount), getTakerAmount: hex(row.getTakerAmount),
      predicate: hex(row.predicate ?? ""), interaction: hex(row.interaction ?? ""),
    };
    // Only standard linear getters. Empty getters require full fills, arbitrary getters have unknown pricing.
    const amounts = ethers.toBeHex(makingAmount, 32).slice(2) + ethers.toBeHex(takingAmount, 32).slice(2);
    if (order.getMakerAmount !== "0xf4a215c3" + amounts || order.getTakerAmount !== "0x296637bf" + amounts ||
        [order.makerAssetData, order.takerAssetData, order.interaction, hex(row.permit ?? "")].some(x => x !== "0x")) return null;
    const signature = hex(row.signature);
    if (signature === "0x") return null; // ERC-1271 maker signatures are variable length.
    const orderHash = ethers.TypedDataEncoder.hash(domain, orderTypes, order);
    if (row.orderHash != null && hex(row.orderHash) !== orderHash) return null;
    const maxTaking = min(remainingTaking, remainingMaking * takingAmount / makingAmount);
    const maxInput = maxTaking + (takerFee ? fee(maxTaking, rate) : 0n);
    if (maxInput <= 1n || maxInput > ethers.MaxUint256 / UNITS) return null;
    const quote = (budget: bigint) => {
      if (budget <= 0n || budget > maxInput) return null;
      const taking = takerFee ? budget * UNITS / (UNITS + rate) : budget;
      // The fee rounds up. Some exact debits are impossible, even though the budget covers the fill.
      if (takerFee && taking + fee(taking, rate) !== budget) return null;
      const gross = taking * makingAmount / takingAmount;
      const net = takerFee ? gross : gross - fee(gross, rate);
      return net > 0n ? { taking, net } : null;
    };
    const out = quote(maxInput);
    if (!out || out.net <= 1n) return null;
    return { id, order, orderHash, signature, expiry, executor: executor.toLowerCase(),
      takerFee, rate, maxInput, amountOut: out.net, quote };
  } catch { return null; }
}
export type DsloOrder = NonNullable<ReturnType<typeof parseDsloOrder>>;

export function encodeDsloFill(o: DsloOrder, opSignature: string, opExpiry: number, taking = 0n, threshold = 0n) {
  return abi.encodeFunctionData("fillOrderTo", [
    [o.order, [o.signature, opSignature], opExpiry, o.executor, "0x"], [0n, taking, threshold], ethers.ZeroAddress,
  ]);
}

export function signedDsloQuote(o: DsloOrder, op: Row, targetTime: number, observedAtMs: number): PublicOverlayQuote | null {
  try {
    const expiry = Number(uint(op.operatorSignatureExpiredAt));
    const signature = hex(op.operatorSignature, 65);
    if (uint(op.chainId) !== 1n || uint(op.id).toString() !== o.id ||
        expiry > 0xffffffff || !ethers.isHexString(signature, 65)) return null;
    const expiresAtMs = Math.min(observedAtMs + 36_000, (Math.min(o.expiry, expiry) - 3) * 1000);
    if (expiresAtMs <= Math.max(observedAtMs, targetTime * 1000)) return null;
    const edge = backrunEdgeRecord(Object.freeze({
      adapterId: "kyberswap-dslo", target: DSLO, instanceKey: "dslo:" + o.orderHash,
      tokenIn: o.order.takerAsset, tokenOut: o.order.makerAsset, slotKind: "swap", ...deriveEdgeTaxonomy("swap"),
    }));
    // r0 = actual preceding leg output. Checked subtraction rejects over-cap input.
    const vm = new RuntimeAmountProgram().constant(1, o.maxInput).math("sub", 2, 1, 0);
    const withFee = o.takerFee && o.rate !== 0n;
    if (withFee) vm.constant(3, UNITS).constant(4, UNITS + o.rate).math("mul", 5, 0, 3).math("div", 5, 5, 4);
    vm.allowance(edge.tokenIn, DSLO)
      .call(DSLO, encodeDsloFill(o, signature, expiry), { patches: [{ offset: 68, reg: withFee ? 5 : 0 }] })
      // DSLO returns the actual taking debit including fee. Reject stale partial fills and rounding residue.
      .load(6, 32).equal(6, 0);
    return Object.freeze({ edge, edgeId: edge.edgeId, amountIn: o.maxInput, amountOut: o.amountOut,
      maxInput: o.maxInput, executor: o.executor, expiresAtMs, program: ethers.hexlify(vm.bytes()) });
  } catch { return null; }
}
