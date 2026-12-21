import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Interface, toBeHex } from "ethers";
import { RevmFatalError, RevmStrictError, type InputFundingOverrides } from "../revm-sim-client.js";

export type PinnedNodeRpc = (method: string, params: readonly unknown[]) => Promise<any>;
export type NodeTracePolicy = "allow" | "forbid";
const ERC20 = new Interface(["function balanceOf(address) view returns(uint256)"]);
const UINT = 1n << 256n;
const FULL_WORD = UINT - 1n;
const SENTINEL = (1n << 255n) | 0x314159265358979323846264338327950288419716939937510n;
const CACHE_LIMIT = 4096;
// Bounds on observed access data, not guesses about storage layout. The supplied
// RPC retains its existing scheduler, request budget, deadline and cancellation.
const TRACE_LIMIT = 128;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const WORD = /^0x[0-9a-f]{64}$/i;
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function tracedSlots(trace: unknown, token: string): ReadonlyMap<string, bigint> {
  if (!record(trace)) throw new RevmStrictError("observation", "invalid node input funding prestate trace");
  const accounts = Object.entries(trace), seen = new Set<string>();
  if (accounts.length > TRACE_LIMIT) throw new RevmStrictError("observation", "node input funding trace account limit");
  let storage: Record<string, unknown> = {};
  for (const [address, account] of accounts) {
    const normalized = address.toLowerCase();
    if (!ADDRESS.test(address) || seen.has(normalized) || !record(account))
      throw new RevmStrictError("observation", "invalid node input funding prestate account");
    seen.add(normalized);
    if (normalized !== token) continue;
    if (account.storage !== undefined && !record(account.storage))
      throw new RevmStrictError("observation", "invalid node input funding prestate storage");
    storage = account.storage as Record<string, unknown> | undefined ?? {};
  }
  const entries = Object.entries(storage), slots = new Map<string, bigint>();
  if (entries.length > TRACE_LIMIT) throw new RevmStrictError("observation", "node input funding trace slot limit");
  for (const [slot, value] of entries) {
    const normalized = slot.toLowerCase();
    if (!WORD.test(slot) || typeof value !== "string" || !WORD.test(value) || slots.has(normalized))
      throw new RevmStrictError("observation", "invalid node input funding prestate slot");
    slots.set(normalized, BigInt(value));
  }
  return slots;
}
/** Geth CreateAccessList accepts the same pinned block selector as eth_call.
 * Its execution error is a result field, not necessarily a JSON-RPC error.
 * Access lists nominate keys only; independently read their values at that
 * exact source and retain all existing account-isolation proofs below.
 * API: ethereum/go-ethereum internal/ethapi/api.go CreateAccessList/AccessList.
 */
async function accessListKeys(rpc: PinnedNodeRpc, call: Record<string, string>, block: unknown,
  token: string): Promise<ReadonlySet<string>> {
  const result: unknown = await rpc("eth_createAccessList", [call, block]);
  if (!record(result) || Object.keys(result).some(key => !["accessList", "gasUsed", "error"].includes(key)) ||
      !Array.isArray(result.accessList) || result.accessList.length > TRACE_LIMIT ||
      result.error !== undefined && result.error !== "" ||
      typeof result.gasUsed !== "string" || result.gasUsed.length > 18 || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(result.gasUsed) ||
      BigInt(result.gasUsed) <= 0n || BigInt(result.gasUsed) > BigInt(call.gas!))
    throw new RevmStrictError("observation", "node input funding access list incomplete");
  const addresses = new Set<string>();
  let keys = new Set<string>();
  for (const row of result.accessList) {
    if (!record(row) || Object.keys(row).some(key => !["address", "storageKeys"].includes(key)) ||
        typeof row.address !== "string" || !ADDRESS.test(row.address) ||
        addresses.has(row.address.toLowerCase()) || !Array.isArray(row.storageKeys) || row.storageKeys.length > TRACE_LIMIT)
      throw new RevmStrictError("observation", "invalid node input funding access list account");
    const normalized = row.address.toLowerCase(), slots = new Set<string>();
    addresses.add(normalized);
    for (const slot of row.storageKeys) {
      if (typeof slot !== "string" || !WORD.test(slot) || slots.has(slot.toLowerCase()))
        throw new RevmStrictError("observation", "invalid node input funding access list slot");
      slots.add(slot.toLowerCase());
    }
    if (normalized === token) keys = slots;
  }
  return keys;
}

async function readAccessListSlotValues(rpc: PinnedNodeRpc, token: string, keys: readonly string[],
  block: unknown): Promise<ReadonlyMap<string, bigint>> {
  if (keys.length === 0) return new Map();
  const reads = await Promise.allSettled(keys.map(async slot =>
    [slot, uint(await rpc("eth_getStorageAt", [token, slot, block]))] as const));
  for (const read of reads) {
    if (read.status === "rejected" && read.reason instanceof RevmFatalError) throw read.reason;
  }
  return new Map(reads.map(read => {
    if (read.status === "rejected") throw read.reason;
    return read.value;
  }));
}
export type NodeFundingProof = {
  slot: string;
  balance: bigint;
  mask: bigint;
  word: bigint;
  reusedBinding?: NodeFundingSlotBinding;
};
export type NodeFundingProofResolver = (key: string,
  prove: (rpc: PinnedNodeRpc, candidateRpc?: PinnedNodeRpc) => Promise<NodeFundingProof>) => Promise<NodeFundingProof>;
export interface NodeFundingSlotBinding {
  readonly slot: string;
  readonly mask: bigint;
}
export interface NodeFundingCache {
  /** Hints only. Every new source must re-observe and re-prove account isolation unless reuseBindingsAcrossBlocks is enabled. */
  readonly slots: Map<string, string>;
  /** Process-local proven (slot, mask) bindings, never persisted across restarts. */
  readonly bindings?: Map<string, NodeFundingSlotBinding>;
  /** When true, reuse proven (slot, mask) across blocks in this process via one pinned eth_getStorageAt read and auto-refresh on mismatch. */
  readonly reuseBindingsAcrossBlocks?: boolean;
}
export function createNodeFundingCache(options?: { readonly reuseBindingsAcrossBlocks?: boolean }): NodeFundingCache {
  return {
    slots: new Map(),
    bindings: new Map(),
    ...(options?.reuseBindingsAcrossBlocks ? { reuseBindingsAcrossBlocks: true } : {}),
  };
}

/**
 * Loads previously proven `(token:account) -> { slot, mask }` bindings into a `NodeFundingCache`.
 * Every loaded binding is still self-verified via pinned `eth_getStorageAt` and execution observation
 * (auto-reproving on any proxy upgrade or overflow).
 */
export function loadNodeFundingCacheFromFile(filePath: string, target: NodeFundingCache): number {
  if (!existsSync(filePath)) return 0;
  let loaded = 0;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as {
      format?: string;
      bindings?: Record<string, { slot?: string; mask?: string }>;
    };
    if (raw?.format !== "node-funding-cache/v1" || !raw.bindings || typeof raw.bindings !== "object") return 0;
    for (const [k, v] of Object.entries(raw.bindings)) {
      if (!v || typeof v.slot !== "string" || !WORD.test(v.slot) || typeof v.mask !== "string" || !/^0x[0-9a-f]+$/i.test(v.mask)) {
        continue;
      }
      const mask = BigInt(v.mask);
      if (mask <= 0n || mask > FULL_WORD) continue;
      const slot = v.slot.toLowerCase();
      target.slots.set(k, slot);
      target.bindings?.set(k, { slot, mask });
      loaded++;
      if (loaded >= CACHE_LIMIT) break;
    }
  } catch {
    return 0;
  }
  return loaded;
}

export function saveNodeFundingCacheToFile(filePath: string, cache: NodeFundingCache): void {
  const bindings: Record<string, { slot: string; mask: string }> = {};
  if (cache.bindings) {
    for (const [k, v] of cache.bindings.entries()) {
      bindings[k] = { slot: v.slot, mask: `0x${v.mask.toString(16)}` };
    }
  }
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify({ format: "node-funding-cache/v1", bindings }) + "\n", "utf8");
    renameSync(tmp, filePath);
  } catch {
    // Non-fatal on read-only fixtures.
  }
}
function uint(data: unknown): bigint {
  if (typeof data !== "string" || !WORD.test(data)) throw new RevmStrictError("observation", "node input balance unavailable");
  return BigInt(data);
}

/** No transfers from pools/holders, allowance writes, code replacement or local
 * EVM. Only a proven direct balance slot is changed in the isolated RPC call.
 * Observe the actual funded account, never transplant a historical pool's slot.
 * Supports a full word or a proven contiguous low-bit balance field. Other bits
 * retain their source values. Shared, shifted, external-ledger and nonlinear
 * layouts are not guessed; the independent execution observation still applies.
 * Existing input inventory is retained: initialization adds the requested input.
 */
export class NodeInputFunding {
  private readonly proofs = new Map<string, Promise<NodeFundingProof>>();
  constructor(private readonly rpc: PinnedNodeRpc, private readonly block: unknown,
    private readonly cache: NodeFundingCache = createNodeFundingCache(),
    private readonly completed = new Map<string, NodeFundingProof>(),
    private readonly resolveProof?: NodeFundingProofResolver,
    private readonly tracePolicy: NodeTracePolicy = "allow",
    /** Base-state access keys and words are candidates only. V1 uses its own
     * execution RPC for every balance, witness, mask and sentinel validation. */
    private readonly candidateRpc?: PinnedNodeRpc) {
    if (tracePolicy !== "allow" && tracePolicy !== "forbid") throw new RevmStrictError("observation", "invalid node funding trace policy");
  }

  async prepare(deals: readonly { token: string; to: string; amount: string }[]) {
    const writes: Record<string, { stateDiff: Record<string, string> }> = {};
    const expected: { token: string; account: string; balance: bigint; slot: string; reusedBinding?: NodeFundingSlotBinding }[] = [];
    for (const deal of deals) {
      const token = deal.token.toLowerCase(), account = deal.to.toLowerCase(), amount = BigInt(deal.amount);
      if (!ADDRESS.test(token) || !ADDRESS.test(account) || amount < 0n || amount >= UINT || token === account)
        throw new RevmStrictError("observation", "invalid node input funding");
      const key = `${token}:${account}`;
      const resolveForKey = (): Promise<NodeFundingProof> => {
        let proof = this.proofs.get(key);
        if (!proof) {
          proof = this.completed.has(key) ? Promise.resolve(this.completed.get(key)!)
            : this.resolveProof ? this.resolveProof(key, (rpc, candidates) => this.prove(token, account, key, rpc, candidates))
            : this.prove(token, account, key);
          this.proofs.set(key, proof);
          void proof.catch(() => { if (this.proofs.get(key) === proof) this.proofs.delete(key); });
        }
        return proof;
      };
      let proved = await resolveForKey();
      if (proved.reusedBinding && proved.balance + amount > proved.mask) {
        if (this.cache.bindings?.get(key) === proved.reusedBinding) this.cache.bindings.delete(key);
        if (this.cache.slots.get(key) === proved.slot) this.cache.slots.delete(key);
        if (this.completed.get(key)?.reusedBinding === proved.reusedBinding) this.completed.delete(key);
        this.proofs.delete(key);
        proved = await resolveForKey();
      }
      const { slot, balance, mask, word, reusedBinding } = proved;
      this.completed.set(key, proved);
      const funded = balance + amount;
      if (funded > mask) throw new RevmStrictError("observation", "node input funding overflow");
      const row = writes[token] ??= { stateDiff: {} };
      if (row.stateDiff[slot] !== undefined) throw new RevmStrictError("observation", "duplicate node input funding slot");
      row.stateDiff[slot] = toBeHex((word & ~mask) | funded, 32);
      expected.push({ token, account, balance: funded, slot, ...(reusedBinding ? { reusedBinding } : {}) });
    }
    return { overrides: writes as InputFundingOverrides, expected };
  }

  private async prove(token: string, account: string, key: string, rpc = this.rpc,
    candidateRpc = this.candidateRpc ?? rpc) {
    if (this.cache.reuseBindingsAcrossBlocks === true) {
      const bound = this.cache.bindings?.get(key);
      if (bound !== undefined) {
        try {
          const word = uint(await candidateRpc("eth_getStorageAt", [token, bound.slot, this.block]));
          const balance = word & bound.mask;
          return { slot: bound.slot, balance, mask: bound.mask, word, reusedBinding: bound };
        } catch (error) {
          if (error instanceof RevmFatalError) throw error;
          if (!(error instanceof RevmStrictError && error.kind === "observation")) throw error;
          if (this.cache.bindings?.get(key) === bound) this.cache.bindings.delete(key);
          if (this.cache.slots.get(key) === bound.slot) this.cache.slots.delete(key);
        }
      }
    }
    const call = (owner: string) => ({ to: token, data: ERC20.encodeFunctionData("balanceOf", [owner]), gas: "0x30d40",
      // Explicit zero fees avoid createAccessList fee defaults and use the
      // same zero-price execution context for its matching balance reads.
      ...(this.tracePolicy === "forbid" ? { gasPrice: "0x0" } : {}) });
    const read = async (owner: string, stateDiff?: Record<string, string>) => {
      try { return uint(await rpc("eth_call",
        stateDiff ? [call(owner), this.block, { [token]: { stateDiff } }] : [call(owner), this.block])); }
      catch (error) {
        if (error instanceof Error && "code" in error && error.code === 3)
          throw new RevmStrictError("observation", "node input funding balance proof reverted");
        throw error;
      }
    };
    let balance: bigint;
    let witnessBalance: bigint;
    let accessed: ReadonlyMap<string, bigint>;
    let sharedKeys: ReadonlySet<string>;
    const witness = token, hint = this.cache.slots.get(key);
    this.cache.slots.delete(key);

    if (this.tracePolicy === "forbid") {
      // Access-list mode: discover nominated keys for account & witness first (0 eth_getStorageAt),
      // subtract shared/proxy/config keys BEFORE reading storage, then read eth_getStorageAt ONLY
      // for account-exclusive candidate keys (typically 1 slot vs 6-14 slots on proxy tokens).
      const sourceReads = await Promise.allSettled([
        read(account),
        read(witness),
        accessListKeys(candidateRpc, call(account), this.block, token),
        accessListKeys(candidateRpc, call(witness), this.block, token),
      ] as const);
      for (const result of sourceReads)
        if (result.status === "rejected" && result.reason instanceof RevmFatalError) throw result.reason;
      const [balanceRead, witnessRead, accountKeysRead, witnessKeysRead] = sourceReads;
      if (balanceRead.status === "rejected") throw balanceRead.reason;
      if (witnessRead.status === "rejected") throw witnessRead.reason;
      if (accountKeysRead.status === "rejected") throw accountKeysRead.reason;
      if (witnessKeysRead.status === "rejected") throw witnessKeysRead.reason;
      balance = balanceRead.value;
      witnessBalance = witnessRead.value;
      sharedKeys = witnessKeysRead.value;
      const exclusiveKeys = [...accountKeysRead.value].filter(slot => !sharedKeys.has(slot));
      accessed = await readAccessListSlotValues(candidateRpc, token, exclusiveKeys, this.block);
    } else {
      const tracedFor = async (owner: string) =>
        tracedSlots(await rpc("debug_traceCall", [call(owner), this.block, {
          tracer: "prestateTracer", tracerConfig: { diffMode: false, disableCode: true, disableStorage: false }, timeout: "5s",
        }]), token);
      // All four reads use the same pinned, unmodified source and have no data
      // dependency. Let the existing transport scheduler bound their overlap.
      // Settle the whole cohort before returning (including on failure). A
      // concurrent source-integrity fault must still reach the source owner;
      // ordinary failures retain their original precedence.
      const sourceReads = await Promise.allSettled([
        read(account), read(witness), tracedFor(account), tracedFor(witness),
      ] as const);
      for (const result of sourceReads)
        if (result.status === "rejected" && result.reason instanceof RevmFatalError) throw result.reason;
      const [balanceRead, witnessRead, accessedRead, sharedRead] = sourceReads;
      if (balanceRead.status === "rejected") throw balanceRead.reason;
      if (witnessRead.status === "rejected") throw witnessRead.reason;
      if (accessedRead.status === "rejected") throw accessedRead.reason;
      if (sharedRead.status === "rejected") throw sharedRead.reason;
      balance = balanceRead.value;
      witnessBalance = witnessRead.value;
      accessed = accessedRead.value;
      sharedKeys = new Set(sharedRead.value.keys());
    }
    // A packed word can contain flags above the observed balance. Its field is
    // learned below, never supplied by a token-specific slot or width hint.
    const slots = [...accessed].filter(([slot, word]) => word >= balance && !sharedKeys.has(slot)).map(([slot]) => slot);
    if (hint && slots.includes(hint)) slots.splice(0, 0, ...slots.splice(slots.indexOf(hint), 1));
    const verify = async (slot: string, mask: bigint, word: bigint) => {
      // Isolated writes only: changing all traced keys together can corrupt a
      // proxy or a global parameter. The odd difference keeps the two values
      // distinct for every nonzero contiguous low-bit mask, including one bit.
      const v1 = SENTINEL & mask;
      const v2 = (SENTINEL + 0x123456789abcdefn) & mask;
      const s1 = { [slot]: toBeHex((word & ~mask) | v1, 32) };
      const s2 = { [slot]: toBeHex((word & ~mask) | v2, 32) };
      if (await read(account, s1) !== v1) return false;
      const checks = await Promise.allSettled([
        read(witness, s1),
        read(account, s2),
        read(witness, s2),
      ] as const);
      for (const r of checks) {
        if (r.status === "rejected" && r.reason instanceof RevmFatalError) throw r.reason;
      }
      for (const r of checks) {
        if (r.status === "rejected") throw r.reason;
      }
      const [w1, a2, w2] = checks as [
        PromiseFulfilledResult<bigint>,
        PromiseFulfilledResult<bigint>,
        PromiseFulfilledResult<bigint>,
      ];
      return w1.value === witnessBalance && a2.value === v2 && w2.value === witnessBalance;
    };
    const proven: NodeFundingProof[] = [];
    for (const slot of slots) {
      // RPC failures, cancellations and reverts remain failures of this proof;
      // they are never swallowed or converted into guessed storage candidates.
      const word = accessed.get(slot)!;
      if (word === balance && await verify(slot, FULL_WORD, word)) {
        proven.push({ slot, balance, mask: FULL_WORD, word });
      } else {
        // All ones discovers a candidate field width, not a proof by itself.
        // Re-read two distinct values with source flags preserved before using
        // the field. A failed full-word proof cannot be rescued as full-word.
        const mask = await read(account, { [slot]: toBeHex(FULL_WORD, 32) });
        if (mask > 0n && mask < FULL_WORD && (mask & (mask + 1n)) === 0n &&
            (word & mask) === balance && await verify(slot, mask, word))
          proven.push({ slot, balance, mask, word });
      }
      if (proven.length > 1) throw new RevmStrictError("observation", "node input funding ambiguous balance layout");
    }
    if (proven.length !== 1) throw new RevmStrictError("observation", "node input funding unsupported balance layout");
    const proof = proven[0]!;
    this.cache.slots.set(key, proof.slot);
    if (this.cache.slots.size > CACHE_LIMIT) this.cache.slots.delete(this.cache.slots.keys().next().value!);
    if (this.cache.bindings) {
      this.cache.bindings.set(key, { slot: proof.slot, mask: proof.mask });
      if (this.cache.bindings.size > CACHE_LIMIT) this.cache.bindings.delete(this.cache.bindings.keys().next().value!);
    }
    return proof;
  }
}
