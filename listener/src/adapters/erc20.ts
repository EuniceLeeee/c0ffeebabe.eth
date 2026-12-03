import { ethers } from "ethers";
import { addressToBytes, concatBytes, encodeCall, uint256ToBytes } from "../encoder.js";
import type { ActionAdapter, ResolvedPlanNode } from "../types.js";

const iface = new ethers.Interface([
  "function approve(address spender, uint256 amount)",
  "function transfer(address to, uint256 amount)",
]);

const APPROVE_SELECTOR = new Uint8Array([0x09, 0x5e, 0xa7, 0xb3]);
const TRANSFER_SELECTOR = new Uint8Array([0xa9, 0x05, 0x9c, 0xbb]);
const ZERO_PAD_12 = new Uint8Array(12);
const checkedAddrCache = new Map<string, string>();
function fastValidAddress(addr: string): string {
  const hit = checkedAddrCache.get(addr);
  if (hit !== undefined) return hit;
  const cs = ethers.getAddress(addr);
  if (checkedAddrCache.size >= 4096) checkedAddrCache.clear();
  checkedAddrCache.set(addr, cs);
  checkedAddrCache.set(cs, cs);
  return cs;
}

export const erc20ApproveAdapter: ActionAdapter = {
  id: "erc20-approve",
  isWrapper: false,
  field2Offset: null,
  descriptor: {
    adapterId: "erc20-approve",
    lineage: "erc20-infra",
    edgeKind: null,
    action: "approve",
    canSendValue: false,
    leavesStandingPositionDefault: false,
  },

  encode(node: ResolvedPlanNode, executor: string, _inner: Uint8Array) {
    const spender = (node.params.spender as string) || executor;
    const amount = (node.params.amount as bigint) ?? node.amount;
    const minimum = node.params.minimumAllowance;
    if (minimum !== undefined) {
      if (typeof minimum !== "bigint" || minimum <= 0n || typeof amount !== "bigint" ||
          amount < minimum || amount >= 1n << 256n || node.children.length || _inner.length ||
          fastValidAddress(node.target) === ethers.ZeroAddress || fastValidAddress(spender) === ethers.ZeroAddress) {
        throw new Error("invalid conditional ERC20 allowance");
      }
      // Generic runtime primitive: reuse current allowance, never a quote-time
      // cache. Preserve the Family's grant ceiling; no implicit MAX_UINT policy.
      return concatBytes(new Uint8Array([0x0a]), addressToBytes(node.target), addressToBytes(spender),
        uint256ToBytes(minimum), uint256ToBytes(amount));
    }
    fastValidAddress(spender);
    if (typeof amount === "bigint" && amount >= 0n && amount <= ethers.MaxUint256) {
      return encodeCall(node.target, concatBytes(APPROVE_SELECTOR, ZERO_PAD_12, addressToBytes(spender), uint256ToBytes(amount)));
    }
    const calldata = iface.encodeFunctionData("approve", [spender, amount]);
    return encodeCall(node.target, ethers.getBytes(calldata));
  },

  matchTrace(_target: string, selector: string) {
    return selector === "0x095ea7b3";
  },
};

export const erc20TransferAdapter: ActionAdapter = {
  id: "erc20-transfer",
  isWrapper: false,
  field2Offset: null,
  descriptor: {
    adapterId: "erc20-transfer",
    lineage: "erc20-infra",
    edgeKind: null,
    action: "transfer",
    canSendValue: false,
    leavesStandingPositionDefault: false,
  },

  encode(node: ResolvedPlanNode, executor: string, _inner: Uint8Array) {
    const to = (node.params.to as string) || executor;
    const amount = (node.params.amount as bigint) ?? node.amount;
    fastValidAddress(to);
    if (typeof amount === "bigint" && amount >= 0n && amount <= ethers.MaxUint256) {
      return encodeCall(node.target, concatBytes(TRANSFER_SELECTOR, ZERO_PAD_12, addressToBytes(to), uint256ToBytes(amount)));
    }
    const calldata = iface.encodeFunctionData("transfer", [to, amount]);
    return encodeCall(node.target, ethers.getBytes(calldata));
  },

  matchTrace(_target: string, selector: string) {
    return selector === "0xa9059cbb";
  },
};
