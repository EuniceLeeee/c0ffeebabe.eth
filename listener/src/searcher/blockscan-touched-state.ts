type RpcErrorShape = { code?: unknown; data?: unknown; message?: unknown };
function getEthersCallRpcError(error: unknown): RpcErrorShape | undefined {
  if (!error || typeof error !== "object") return undefined;
  const item = error as { code?: unknown; info?: { error?: unknown; payload?: { method?: unknown } } };
  const method = item.info?.payload?.method;
  const inner = item.info?.error;
  return item.code === "CALL_EXCEPTION" && (method === "eth_call" || method === "eth_estimateGas") &&
    inner !== null && typeof inner === "object" ? inner as RpcErrorShape : undefined;
}
function isRpcThrottleError(error: unknown): boolean {
  let cause: unknown = error;
  for (let depth = 0; depth < 8 && cause; depth++) {
    const item = cause as { code?: unknown; data?: unknown; status?: unknown; statusCode?: unknown; message?: unknown; cause?: unknown };
    const rpcError = getEthersCallRpcError(cause);
    if (rpcError !== undefined) { cause = rpcError; continue; }
    if (item.code === 3 || item.code === "CALL_EXCEPTION" ||
        (item.code === -32000 && typeof item.data === "string" && /^0x[0-9a-f]*$/i.test(item.data))) return false;
    if (item.code === 429 || item.status === 429 || item.statusCode === 429) return true;
    const message = typeof item.message === "string" ? item.message : String(cause);
    if (/\bexecution revert(?:ed)?\b/i.test(message)) { cause = item.cause; continue; }
    if (/\bHTTP[ :]+429\b|\btoo many requests\b|\brate.?limit\b|(?:compute units|throughput|quota).*(?:exceed|limit|capacity)/i.test(message) ||
        /\b(?:quota|compute[ -]units?)\b.*\b(?:exhaust(?:ed|ion)|deplet(?:ed|ion))\b/i.test(message)) return true;
    cause = item.cause;
  }
  return false;
}

const RANK_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const RANK_APPROVAL_TOPIC = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const RANK_DEPOSIT_TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const RANK_WITHDRAWAL_TOPIC = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
const RANK_WETH_ADDR = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
function settlementAssetRankingActors(log: { address: string; topics: readonly string[]; data: string }): readonly string[] | { readonly possibleSupplyHolder: string } | null {
  const [topic, ...words] = log.topics;
  if (!/^0x[0-9a-f]{64}$/i.test(log.data) || !words.every(w => /^0x0{24}[0-9a-f]{40}$/i.test(w))) return null;
  const owners = words.map(w => "0x" + w.slice(-40).toLowerCase());
  const t = topic?.toLowerCase();
  if (owners.some(a => /^0x0{40}$/.test(a))) {
    const nonzero = owners.filter(a => !/^0x0{40}$/.test(a));
    return t === RANK_TRANSFER_TOPIC && owners.length === 2 && nonzero.length === 1 ? { possibleSupplyHolder: nonzero[0]! } : null;
  }
  if ((t === RANK_TRANSFER_TOPIC || t === RANK_APPROVAL_TOPIC) && owners.length === 2) return owners;
  if (log.address.toLowerCase() === RANK_WETH_ADDR && (t === RANK_DEPOSIT_TOPIC || t === RANK_WITHDRAWAL_TOPIC) && owners.length === 1) return owners;
  return null;
}

export interface PhysicalHit {
  readonly directPools: readonly { poolAddress: string; poolId?: string }[];
  readonly directLegIds: readonly string[];
  readonly fallbackLegIds: readonly string[];
  readonly fallbackManagers: readonly string[];
  readonly invalidatedLegIds?: readonly string[];
  readonly invalidatedManagers?: readonly string[];
}
export interface PoolTouchCounts {
  discard(hash: string): void;
  begin(n: number, hash: string, parent: string, mode: string): {
    hit(h: PhysicalHit): void;
    seal(complete: boolean): void;
  };
}
export interface UnadaptedActivityRadar {
  observeBlock?(...args: readonly unknown[]): void;
}
export type BlockTouchedObservation =
  | {
      readonly kind: "call";
      readonly target: string;
      readonly sender?: string;
      readonly data: string;
      readonly transactionHash?: string;
      readonly traceAddress?: readonly number[];
      readonly opaque?: unknown;
      readonly evidenceSource?: unknown;
    }
  | {
      readonly kind: "log";
      readonly address: string;
      readonly topics: readonly string[];
      readonly data: string;
      readonly transactionHash?: string;
    };

function isHexChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isFastHexBytes(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const len = value.length;
  if (len < 2 || (len & 1) !== 0 || value.charCodeAt(0) !== 48 || value.charCodeAt(1) !== 120) return false;
  for (let i = 2; i < len; i++) {
    if (!isHexChar(value.charCodeAt(i))) return false;
  }
  return true;
}

function isFastHash64(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 66 || value.charCodeAt(0) !== 48 || value.charCodeAt(1) !== 120) return false;
  for (let i = 2; i < 66; i++) {
    if (!isHexChar(value.charCodeAt(i))) return false;
  }
  return true;
}

function isFastAddressTopic(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 66 || value.charCodeAt(0) !== 48 || value.charCodeAt(1) !== 120) return false;
  for (let i = 2; i < 26; i++) {
    if (value.charCodeAt(i) !== 48) return false;
  }
  for (let i = 26; i < 66; i++) {
    if (!isHexChar(value.charCodeAt(i))) return false;
  }
  return true;
}

const EMPTY_ENDPOINTS: string[] = [];

/** A pool's balance can change without an event emitted by the pool. Reuse
 * exactly the activity reader's fungible transfer shape, not the token emitter. */
export function blockTransferEndpoints(topics: readonly string[]): string[] {
  if (topics.length !== 3) return EMPTY_ENDPOINTS;
  const t0 = topics[0];
  if (t0 === undefined || t0.length !== 66 || (t0 !== ERC20_TRANSFER_TOPIC && t0.toLowerCase() !== ERC20_TRANSFER_TOPIC)) {
    return EMPTY_ENDPOINTS;
  }
  const t1 = topics[1];
  const t2 = topics[2];
  const ok1 = isFastAddressTopic(t1);
  const ok2 = isFastAddressTopic(t2);
  if (ok1 && ok2) {
    return [`0x${t1.slice(26).toLowerCase()}`, `0x${t2.slice(26).toLowerCase()}`];
  }
  if (ok1) return [`0x${t1.slice(26).toLowerCase()}`];
  if (ok2) return [`0x${t2.slice(26).toLowerCase()}`];
  return EMPTY_ENDPOINTS;
}

/** A stable, root/generation-bound interpreter; replace it when its bindings change. */
export type BlockTouchedStateKeyResolver = ((
  observation: BlockTouchedObservation,
  block: { readonly number: number; readonly hash: string },
  countHit?:(hit:PhysicalHit)=>void,
  physicalHit?: (ids:readonly string[],poolKeys?:readonly string[])=>void,
) => readonly string[]) & {
  readonly poolTouchCounts?:()=>PoolTouchCounts|undefined;
  readonly unadaptedActivityRadar?: () => UnadaptedActivityRadar | undefined;
  readonly observeRawBlockLogs?: (
    logs: readonly { readonly address: string; readonly topics: readonly string[]; readonly data?: string; readonly transactionHash?: string }[],
    block: { readonly number: number; readonly hash: string; readonly parentHash: string },
    mode: string,
  ) => void;
  /** Non-call state writes have no log/calldata to interpret. Conservatively
   * refresh declared dependency owners; never fabricate a Family observation. */
  readonly passiveStateKeys?: (addresses: readonly string[], block: { readonly number: number; readonly hash: string },countHit?:(hit:PhysicalHit)=>void,physicalHit?:(ids:readonly string[],poolKeys?:readonly string[])=>void) => readonly string[];
  readonly supportsPhysicalRankingScope?:()=>boolean;
  readonly supportsSqlPoolPriceScope?:()=>boolean;
  readonly rankAssetActors?:(log:Extract<BlockTouchedObservation,{kind:"log"}>)=>readonly string[]|{readonly possibleSupplyHolder:string}|null|undefined;
  /**
   * Explicit canonical-only commit boundary for runtime `invalidate-bindings` events.
   * Speculative / unmined callers (e.g. Backrun simulation) MUST NEVER invoke this;
   * only completed canonical block processing commits global binding invalidations.
   */
  readonly commitCanonicalBindingInvalidations?: (legIds: readonly string[]) => number;
};

type Height={readonly number:number;readonly hash:string};
type RankBlock={readonly blocked:ReadonlySet<string>;readonly poolKeys:ReadonlySet<string>;readonly changed:ReadonlySet<string>;readonly ownerPairs:ReadonlySet<string>;readonly uncertainAssets:ReadonlySet<string>;readonly possibleSupply:ReadonlySet<string>};
interface DirectStateHolderFacts {
  readonly ownerPairs: ReadonlySet<string>;
  readonly uncertainAssets: ReadonlySet<string>;
}
const EMPTY_HOLDER_FACTS: DirectStateHolderFacts = Object.freeze({
  ownerPairs: new Set<string>(),
  uncertainAssets: new Set<string>(),
});
// Input authority belongs to the same validated result as the existing activity reader.
// A copied/restored/indexed/partial set cannot obtain a packet by supplying a hash.
const rankedInputs=new WeakMap<ReadonlySet<string>,{resolver:BlockTouchedStateKeyResolver;base:Height;target:Height;data:RankBlock}>();
const directStateHolderFactsBySet = new WeakMap<ReadonlySet<string>, DirectStateHolderFacts>();

/**
 * Returns verified per-block `(asset, holder)` activity derived from canonical block logs
 * (`Transfer`/`Approval`/`Deposit`/`Withdrawal` + `unclassifiedWatch` fail-closed tracking).
 */
export function readDirectStateAssetHolderActivity(touched: ReadonlySet<string>): {
  isAssetHolderDirty(asset: string, holder: string): boolean;
} | undefined {
  const facts = directStateHolderFactsBySet.get(touched);
  if (!facts) return undefined;
  return {
    isAssetHolderDirty(asset: string, holder: string): boolean {
      const a = asset.toLowerCase();
      const h = holder.toLowerCase();
      return facts.uncertainAssets.has(a) || facts.ownerPairs.has(`${a}/${h}`);
    },
  };
}
type PoolFacts=Pick<RankBlock,"poolKeys"|"blocked">;
type PoolSpan={readonly resolver:BlockTouchedStateKeyResolver;readonly base:Height;readonly target:Height;readonly facts:PoolFacts;
  readonly interpretation:object;readonly current:()=>boolean};
// A plain set, replayed key, receipt or caller-created poolId cannot attest a span.
// Only the original, fully covered RPC range below can issue an atomic fragment.
const atomicPoolSpans=new WeakMap<ReadonlySet<string>,PoolSpan&{readonly observed:readonly string[]}>();
const stitchedPoolSpans=new WeakMap<ReadonlySet<string>,PoolSpan>();
const retainedPoolBlocks=new WeakMap<ReadonlySet<string>,{
  readonly resolver:BlockTouchedStateKeyResolver;
  readonly number:number;
  readonly hash:string;
  readonly parentHash:string;
  readonly interpretation:object;
  readonly current:()=>boolean;
  readonly facts:PoolFacts;
  readonly observed:readonly string[];
}>();
const sameHeight=(a:Height,b:Height)=>a.number===b.number&&a.hash===b.hash;
/** SQL enumeration-price scheduling only: never extend the general historical-ranking
 * or execution authority to a stitched, recovered, or indexed key set. */
export function sqlPoolPriceActivityScope(keys:ReadonlySet<string>,resolver:BlockTouchedStateKeyResolver,base:Height,target:Height){
  const p=stitchedPoolSpans.get(keys);
  if(!p)return physicalRankingScope(keys,resolver,base,target);
  if(!p.current()||p.resolver!==resolver||!sameHeight(p.base,base)||!sameHeight(p.target,target))return;
  return {poolDirty:(id:string)=>p.facts.blocked.has(id),touchedPoolKey:(k:string)=>p.facts.poolKeys.has(k),touchedPoolKeys:p.facts.poolKeys};
}
/** Bind a verified two-branch reorg union (oldBranch rolled back to commonAncestor,
 * then newBranch applied to target) as an incremental SQL pool-price span from
 * previousSource to target, avoiding a full-graph price table rebuild on reorgs. */
export function registerReorgPoolPriceSpan(input:{
  readonly previousSource:Height;
  readonly commonAncestor:Height;
  readonly oldBranch:readonly (Height&{readonly parentHash:string})[];
  readonly newBranch:readonly (Height&{readonly parentHash:string})[];
  readonly blockSets:readonly ReadonlySet<string>[];
  readonly targetKeys:ReadonlySet<string>;
}):void{
  const {previousSource,commonAncestor,oldBranch,newBranch,blockSets,targetKeys}=input;
  const allBlocks=[...oldBranch,...newBranch];
  if(!targetKeys||allBlocks.length===0||allBlocks.length!==blockSets.length||newBranch.length===0)return;
  const target=newBranch[newBranch.length-1]!;
  if(target.number<=previousSource.number)return;
  let expectedOldHash=previousSource.hash.toLowerCase(),expectedOldNum=previousSource.number;
  for(const b of oldBranch){
    if(b.number!==expectedOldNum||b.hash.toLowerCase()!==expectedOldHash)return;
    expectedOldHash=b.parentHash.toLowerCase();
    expectedOldNum=b.number-1;
  }
  if(commonAncestor.number!==expectedOldNum||commonAncestor.hash.toLowerCase()!==expectedOldHash)return;
  let expectedParent=commonAncestor.hash.toLowerCase(),expectedNewNum=commonAncestor.number+1;
  for(const b of newBranch){
    if(b.number!==expectedNewNum||b.parentHash.toLowerCase()!==expectedParent)return;
    expectedParent=b.hash.toLowerCase();
    expectedNewNum=b.number+1;
  }
  let owner:NonNullable<ReturnType<typeof retainedPoolBlocks.get>>|undefined;
  const observed=new Set<string>(),poolKeys=new Set<string>(),blocked=new Set<string>();
  for(let i=0;i<allBlocks.length;i++){
    const b=allBlocks[i]!,s=blockSets[i]!,p=retainedPoolBlocks.get(s);
    if(!p||!p.current()||p.number!==b.number||p.hash!==b.hash.toLowerCase()||
       p.parentHash!==b.parentHash.toLowerCase()||
       (owner&&(owner.resolver!==p.resolver||owner.interpretation!==p.interpretation))||
       s.size!==p.observed.length||p.observed.some(k=>!s.has(k)))return;
    owner=p;
    for(const k of p.observed)observed.add(k);
    for(const k of p.facts.poolKeys)poolKeys.add(k);
    for(const k of p.facts.blocked)blocked.add(k);
  }
  if(!owner||targetKeys.size!==observed.size||[...observed].some(k=>!targetKeys.has(k)))return;
  stitchedPoolSpans.set(targetKeys,{
    base:{number:previousSource.number,hash:previousSource.hash.toLowerCase()},
    target:{number:target.number,hash:target.hash.toLowerCase()},
    resolver:owner.resolver,
    interpretation:owner.interpretation,
    current:owner.current,
    facts:{poolKeys,blocked},
  });
}
export function sqlPoolPriceSpanUnion(start:Height){
  const base={...start},observed=new Set<string>(),poolKeys=new Set<string>(),blocked=new Set<string>();
  const holderOwnerPairs=new Set<string>(),holderUncertainAssets=new Set<string>();
  let holderCovered=true;
  let cursor=base,owner:PoolSpan|undefined,complete=true;
  return {append(keys:ReadonlySet<string>,from:Height,to:Height){
    if(!complete)return;
    const p=atomicPoolSpans.get(keys);
    if(!p||!p.current()||!sameHeight(cursor,from)||!sameHeight(p.base,from)||!sameHeight(p.target,to)||
       to.number<=from.number||to.number-from.number>MAX_ACTIVITY_TRANSITIONS||
       (owner&&owner.interpretation!==p.interpretation)||keys.size!==p.observed.length||p.observed.some(k=>!keys.has(k))){
      complete=false;observed.clear();poolKeys.clear();blocked.clear();holderOwnerPairs.clear();holderUncertainAssets.clear();holderCovered=false;owner=undefined;return;
    }
    owner=p;cursor={...p.target};
    for(const k of p.observed)observed.add(k);
    for(const k of p.facts.poolKeys)poolKeys.add(k);
    for(const k of p.facts.blocked)blocked.add(k);
    const hf=directStateHolderFactsBySet.get(keys);
    if(!hf)holderCovered=false;
    else if(holderCovered){
      for(const pair of hf.ownerPairs)holderOwnerPairs.add(pair);
      for(const asset of hf.uncertainAssets)holderUncertainAssets.add(asset);
    }
  },finish(target:Height){
    if(!complete||!owner||!owner.current()||!sameHeight(cursor,target))return;
    // New publication never mutates an older one if a later call extends this checkpoint.
    const out=new Set(observed);
    stitchedPoolSpans.set(out,{base,target:{...cursor},resolver:owner.resolver,interpretation:owner.interpretation,current:owner.current,
      facts:{poolKeys:new Set(poolKeys),blocked:new Set(blocked)}});
    if(holderCovered){
      directStateHolderFactsBySet.set(out,Object.freeze({
        ownerPairs:new Set(holderOwnerPairs),
        uncertainAssets:new Set(holderUncertainAssets),
      }));
    }
    return out;
  }};
}
/** Non-authorizing identity test for returning a *single* unmodified
 * already-verified RPC set from the startup collector. There is no setter.
 * Pricing independently checks the exact producer/root. */
export function hasCanonicalPhysicalRankingInput(keys:ReadonlySet<string>,base:Height,target:Height):boolean{
  const p=rankedInputs.get(keys);
  return !!p&&target.number>base.number&&p.base.number===base.number&&p.base.hash===base.hash&&
    p.target.number===target.number&&p.target.hash===target.hash;
}
export function physicalRankingScope(keys:ReadonlySet<string>,resolver:BlockTouchedStateKeyResolver,base:Height,target:Height){
  const p=rankedInputs.get(keys);if(!p||p.resolver!==resolver||p.base.number!==base.number||p.base.hash!==base.hash||
    p.target.number!==target.number||p.target.hash!==target.hash||target.number<=base.number)return;
  return {poolDirty:(id:string)=>p.data.blocked.has(id),touchedPoolKey:(key:string)=>p.data.poolKeys.has(key),touchedPoolKeys:p.data.poolKeys,addressDirty:(a:string)=>p.data.changed.has(a),
    assetHolder:(a:string,o:string)=>p.data.ownerPairs.has(a+"/"+o),
    uncertainAsset:(a:string,thirdPartySupplyIndependent=false)=>p.data.uncertainAssets.has(a)||(!thirdPartySupplyIndependent&&p.data.possibleSupply.has(a))};
}

export interface BlockTouchedLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data?: string;
  readonly transactionHash?: string;
  readonly blockHash?: string;
  readonly removed?: boolean;
}

export interface BlockTouchedProvider {
  getLogs(filter: {
    readonly fromBlock: number;
    readonly toBlock: number;
  } | { readonly blockHash: string }): Promise<readonly BlockTouchedLog[]>;
  send(method: string, params: Array<unknown>): Promise<unknown>;
}

export interface BlockTouchedCanonicalAnchor {
  readonly hash: string;
  readonly parentHash: string;
  /** Full already-observed header transaction list, in order; never default missing data to []. */
  readonly transactionHashes: readonly string[];
  /** Caller-observed non-trace activity (including miner/withdrawals
   * and any protocol-level writes not represented by transaction callTracer).
   * Omission contributes no additional passive addresses to the refresh set. */
  readonly passiveTouchedAddresses?: readonly string[];
  /** Deduplicated top-level transaction `to` addresses from the observed full-tx header (for 0-log `call-target` refresh in logs mode). */
  readonly topLevelCallTargets?: readonly string[];
}

/** Shadow is an observation sink only. Its result can never enter the reader's
 * live set or completed caches, and no shadow promise is joined here. */
export interface BlockTouchedReadOptions {
  readonly mode?: "trace" | "logs-shadow" | "logs";
  /** Optional bounded lookahead for multi-block historical catch-up ranges.
   * Defaults to 1 (strict sequential reads). Chain validation, resolver calls,
   * and memoization always execute strictly in sequential block order. */
  readonly prefetchConcurrency?: number;
  /** Skip non-authoritative diagnostic observers (radar / pool touch counters)
   * during large multi-block historical catch-up scans. Defaults to false. */
  readonly skipDiagnostics?: boolean;
  /** Non-authoritative observer notified once per freshly processed canonical
   * block with its validated logs. Errors are ignored so live reads never block. */
  readonly onCanonicalBlockLogs?: (event: {
    readonly blockNumber: number;
    readonly blockHash: string;
    readonly logs: readonly BlockTouchedLog[];
  }) => void;
  readonly shadow?: {
    begin(number: number, anchor: BlockTouchedCanonicalAnchor): {
      observeLogs(keys: Iterable<string>): void;
      failLogs(): void;
    } | undefined;
  };
}

export const MAX_ACTIVITY_TRANSITIONS = 2048;
/** A broken range is not by itself proof that its published base was reorged. */
export class BlockActivityRangeInvalidatedError extends Error {}

interface CompletedBlockActivity {
  readonly anchor: BlockTouchedCanonicalAnchor;
  readonly touchedKeys: readonly string[];
  readonly rank?:RankBlock;
  readonly holderFacts?: DirectStateHolderFacts;
}
// Completed data only, scoped to the existing reader's provider. A cancelled
// range keeps its settled blocks, never promises, failed children or quote authority.
const completedByProvider = new WeakMap<BlockTouchedProvider, {
  readonly poolManager: string;
  readonly resolver: BlockTouchedStateKeyResolver | undefined;
  readonly mode: "trace" | "logs-shadow" | "logs";
  readonly blocks: Map<number, CompletedBlockActivity>;
}>();

interface RetainedBlockActivity extends CompletedBlockActivity { readonly number: number; }
const retainedByProvider = new WeakMap<BlockTouchedProvider, {
  readonly poolManager: string;
  readonly resolver: BlockTouchedStateKeyResolver | undefined;
  readonly mode: "trace" | "logs-shadow" | "logs";
  readonly blocks: Map<string, RetainedBlockActivity>;
}>();

/** Reorg recovery may need an orphan whose trace RPC no longer serves. Reuse
 * only a completely validated block under this exact interpreter and anchor.
 * These are historical touched keys, never canonicality or pricing authority. */
export async function readRetainedBlockTouchedStateKeys(
  provider: BlockTouchedProvider, blockNumber: number, poolManager: string,
  anchor: BlockTouchedCanonicalAnchor, resolver?: BlockTouchedStateKeyResolver,
  control?: { readonly signal?: AbortSignal; readonly deadlineAtMs?: number },
  options?: BlockTouchedReadOptions,
): Promise<ReadonlySet<string>> {
  const pinned = snapshotAnchor(anchor, blockNumber);
  const assertOpen = () => {
    control?.signal?.throwIfAborted();
    if (control?.deadlineAtMs !== undefined && Date.now() >= control.deadlineAtMs)
      throw new Error("retained activity deadline exceeded");
  };
  assertOpen();
  const memo = retainedByProvider.get(provider);
  const found = memo?.poolManager === poolManager.toLowerCase() && memo.resolver === resolver &&
    memo.mode === (options?.mode ?? "trace")
    ? memo.blocks.get(pinned.hash) : undefined;
  if (found !== undefined) {
    if (found.number !== blockNumber || !sameAnchor(found.anchor, pinned))
      throw new BlockActivityRangeInvalidatedError("retained activity anchor mismatch");
    const out = new Set(found.touchedKeys);
    if (found.holderFacts) {
      directStateHolderFactsBySet.set(out, found.holderFacts);
    }
    if (found.rank && resolver && memo) {
      rankedInputs.set(out, {
        resolver,
        base: { number: blockNumber - 1, hash: pinned.parentHash },
        target: { number: blockNumber, hash: pinned.hash },
        data: found.rank,
      });
      if (resolver.supportsSqlPoolPriceScope?.() === true) {
        retainedPoolBlocks.set(out, {
          resolver, number: blockNumber, hash: pinned.hash, parentHash: pinned.parentHash,
          interpretation: memo, current: () => retainedByProvider.get(provider) === memo,
          facts: { poolKeys: found.rank.poolKeys, blocked: found.rank.blocked },
          observed: found.touchedKeys,
        });
      }
    }
    return out;
  }
  return readTouchedBlock(provider, blockNumber, poolManager, pinned, assertOpen, resolver, options);
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const QUANTITY_RE = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;
const CALL_TYPES = new Set(["CALL", "CALLCODE", "DELEGATECALL", "STATICCALL", "CREATE", "CREATE2", "SELFDESTRUCT", "SUICIDE"]);
const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/**
 * Reads log identities and call targets into the single refresh set consumed
 * by block-scan pricing. Optional catch-up covers every transition after the
 * previous source, with at most MAX_ACTIVITY_TRANSITIONS (2048) transitions and no partial-range return.
 * Same-height/same-hash is an empty set without I/O; rollback
 * or same-height reorg rejects before I/O. Ordinary one-block calls are unchanged.
 */
export async function readBlockTouchedStateKeys(
  provider: BlockTouchedProvider,
  blockNumber: number,
  uniswapV4PoolManager: string,
  anchor?: BlockTouchedCanonicalAnchor,
  range?: {
    readonly previousSource: { readonly number: number; readonly hash: string };
    readonly captureSqlPoolSpan?:true;
    readonly readHeader: (number: number) => Promise<BlockTouchedCanonicalAnchor>;
    readonly signal?: AbortSignal;
    readonly deadlineAtMs?: number;
  },
  resolver?: BlockTouchedStateKeyResolver,
  options?: BlockTouchedReadOptions,
): Promise<ReadonlySet<string>> {
  // Snapshot before either async read; later caller mutation cannot re-anchor it.
  const pinned = anchor === undefined ? undefined : snapshotAnchor(anchor, blockNumber);
  if (resolver !== undefined && pinned === undefined) {
    throw new Error("activity resolver requires a canonical block anchor");
  }
  if (options?.mode !== undefined && options.mode !== "trace" && pinned === undefined) {
    throw new Error("logs-shadow activity requires a canonical block anchor");
  }
  if (range === undefined) return readTouchedBlock(provider, blockNumber, uniswapV4PoolManager, pinned, undefined, resolver, options);
  if (pinned === undefined) throw new Error("activity range requires a canonical target anchor");
  if (!isRecord(range)) throw new Error("malformed activity range");
  const { previousSource, readHeader, signal, deadlineAtMs } = range;
  if (!isRecord(previousSource)) throw new Error("malformed activity range");
  const { number: previousNumber, hash: rawPreviousHash } = previousSource;
  if (!Number.isSafeInteger(previousNumber) || previousNumber < 0 ||
      !matches(HASH_RE, rawPreviousHash) || typeof readHeader !== "function" ||
      (deadlineAtMs !== undefined && !Number.isFinite(deadlineAtMs))) throw new Error("malformed activity range");
  const previousHash = rawPreviousHash.toLowerCase();
  const transitions = blockNumber - previousNumber;
  if (transitions < 0 || transitions > MAX_ACTIVITY_TRANSITIONS) {
    throw new Error(`activity range must contain 0..${MAX_ACTIVITY_TRANSITIONS} forward transitions; full refresh required`);
  }
  const assertOpen = (): void => {
    if (signal?.aborted) throw signal.reason ?? new Error("activity range aborted");
    if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) throw new Error("activity range deadline exceeded");
  };
  assertOpen();
  const touched = new Set<string>();
  if (transitions === 0) {
    if (previousHash !== pinned.hash) throw new Error("same-height activity range source hash mismatch");
    directStateHolderFactsBySet.set(touched, EMPTY_HOLDER_FACTS);
    return touched;
  }
  const poolManager = uniswapV4PoolManager.toLowerCase();
  const mode = options?.mode ?? "trace";
  if (mode !== "trace" && mode !== "logs-shadow" && mode !== "logs") throw new Error("invalid block activity mode");
  const prefetchConcurrency =
    options?.prefetchConcurrency !== undefined &&
    Number.isSafeInteger(options.prefetchConcurrency) &&
    options.prefetchConcurrency > 1
      ? Math.min(options.prefetchConcurrency, 32)
      : 1;
  let memo = completedByProvider.get(provider);
  if (memo === undefined || memo.poolManager !== poolManager || memo.resolver !== resolver || memo.mode !== mode) {
    // Log-to-state-key interpretation is part of the existing reader input.
    // Changing the manager or root/generation interpreter cannot borrow a
    // union derived under different dependency bindings or mutation semantics.
    memo = { poolManager, resolver, mode, blocks: new Map() };
    completedByProvider.set(provider, memo);
  }
  const completed = memo.blocks;
  const rejectChain = (message: string): never => {
    completed.clear();
    // Retire this table as well: an older pending invocation may settle later,
    // but cannot refill the provider's current memo after invalidation.
    if (completedByProvider.get(provider)?.blocks === completed) completedByProvider.delete(provider);
    throw new BlockActivityRangeInvalidatedError(message);
  };
  const cachedTarget = completed.get(blockNumber);
  if (cachedTarget !== undefined && !sameAnchor(cachedTarget.anchor, pinned)) {
    rejectChain("cached activity target anchor mismatch");
  }
  const seenHashes = new Set([previousHash]);
  let rankCovered=resolver?.supportsPhysicalRankingScope?.()===true||resolver?.supportsSqlPoolPriceScope?.()===true;
  const poolKeys=new Set<string>(),blocked=new Set<string>(),changed=new Set<string>(),ownerPairs=new Set<string>(),uncertainAssets=new Set<string>(),possibleSupply=new Set<string>();
  let holderCovered = true;
  const holderOwnerPairs = new Set<string>();
  const holderUncertainAssets = new Set<string>();
  let lastHash = previousHash;
  const recordObservation = (number: number, header: BlockTouchedCanonicalAnchor, blockTouched: ReadonlySet<string>): CompletedBlockActivity => {
    const observation: CompletedBlockActivity = Object.freeze({
      anchor: header,
      touchedKeys: Object.freeze([...blockTouched]),
      rank: rankedInputs.get(blockTouched)?.data,
      holderFacts: directStateHolderFactsBySet.get(blockTouched),
    });
    const concurrent = completed.get(number);
    if (concurrent !== undefined && !sameAnchor(concurrent.anchor, header)) {
      rejectChain("cached activity concurrent block anchor mismatch");
    }
    completed.set(number, observation);
    while (completed.size > MAX_ACTIVITY_TRANSITIONS) completed.delete(completed.keys().next().value!);
    return observation;
  };
  const mergeObservation = (observation: CompletedBlockActivity, header: BlockTouchedCanonicalAnchor): void => {
    for (const key of observation.touchedKeys) touched.add(key);
    if (!observation.holderFacts) {
      holderCovered = false;
    } else if (holderCovered) {
      for (const pair of observation.holderFacts.ownerPairs) holderOwnerPairs.add(pair);
      for (const asset of observation.holderFacts.uncertainAssets) holderUncertainAssets.add(asset);
    }
    if(rankCovered){if(!observation.rank)rankCovered=false;else {
      for(const key of observation.rank.poolKeys)poolKeys.add(key);
      for(const id of observation.rank.blocked)blocked.add(id);
      for(const a of observation.rank.changed)changed.add(a);
      for(const pair of observation.rank.ownerPairs)ownerPairs.add(pair);
      for(const a of observation.rank.uncertainAssets)uncertainAssets.add(a);
      for(const a of observation.rank.possibleSupply)possibleSupply.add(a);
    }}
    seenHashes.add(header.hash);
    lastHash = header.hash;
  };
  if (prefetchConcurrency <= 1 || transitions <= 1) {
    for (let number = previousNumber + 1; number <= blockNumber; number++) {
      assertOpen();
      let observation = completed.get(number);
      // The caller already supplied the frozen target header. Only missing
      // historical headers belong to this invocation's incremental reads.
      const header = number === blockNumber ? pinned
        : observation?.anchor ?? snapshotAnchor(await readHeader(number), number);
      assertOpen();
      if (header.parentHash !== lastHash || seenHashes.has(header.hash)) {
        rejectChain("activity range canonical hash chain mismatch or duplicate");
      }
      if (observation !== undefined && !sameAnchor(observation.anchor, header)) {
        rejectChain("cached activity block anchor mismatch");
      }
      if (observation === undefined) {
        const blockTouched = await readTouchedBlock(provider, number, uniswapV4PoolManager, header, assertOpen, resolver, options);
        assertOpen();
        observation = recordObservation(number, header, blockTouched);
      }
      mergeObservation(observation, header);
    }
  } else if (mode !== "trace" && transitions >= 4) {
    // Fast segmented multi-block logs catch-up (25-block eth_getLogs ranges with adaptive halving
    // + concurrent canonical header pipeline). Every block's header chain, txHashes, passive
    // consensus addresses, and logs are still verified through the exact `processTouchedBlockActivity`
    // validator so all WeakMap attestations (`rankedInputs`, `atomicPoolSpans`, `directStateHolderFactsBySet`)
    // remain 100% bit-for-bit identical to single-block reads while cutting eth_getLogs RPCs by 25x.
    const SEGMENT_BLOCKS = 25;
    let windowStopped = false;
    let nextHeaderToLaunch = previousNumber + 1;
    const headerInFlight = new Map<number, Promise<PromiseSettledResult<BlockTouchedCanonicalAnchor | null>>>();
    const launchHeader = (n: number): Promise<PromiseSettledResult<BlockTouchedCanonicalAnchor | null>> =>
      Promise.resolve().then(async (): Promise<BlockTouchedCanonicalAnchor | null> => {
        if (windowStopped) return null;
        assertOpen();
        if (n === blockNumber) return pinned;
        return snapshotAnchor(await readHeader(n), n);
      }).then(
        value => ({ status: "fulfilled" as const, value }),
        reason => ({ status: "rejected" as const, reason }),
      );
    const fillHeaders = (): void => {
      while (!windowStopped && nextHeaderToLaunch <= blockNumber && headerInFlight.size < prefetchConcurrency) {
        const n = nextHeaderToLaunch++;
        if (completed.has(n)) continue;
        headerInFlight.set(n, launchHeader(n));
      }
    };
    const commitCanonicalSubrange = (
      fromBlk: number,
      toBlk: number,
      headersByNum: ReadonlyMap<number, BlockTouchedCanonicalAnchor>,
      logsByHash: ReadonlyMap<string, readonly BlockTouchedLog[]>,
    ): void => {
      for (let b = fromBlk; b <= toBlk; b++) {
        assertOpen();
        const header = headersByNum.get(b)!;
        const blockLogs = logsByHash.get(header.hash) ?? [];
        let ticket: ReturnType<NonNullable<BlockTouchedReadOptions["shadow"]>["begin"]> = undefined;
        if (mode === "logs-shadow") {
          try { ticket = options?.shadow?.begin(b, header); } catch { /* Diagnostic only. */ }
        }
        let blockTouched: ReadonlySet<string>;
        try {
          blockTouched = processTouchedBlockActivity(
            provider, b, uniswapV4PoolManager, header, assertOpen, resolver, mode, blockLogs, undefined, options?.skipDiagnostics === true, options?.onCanonicalBlockLogs,
          );
          try { void Promise.resolve(ticket?.observeLogs(new Set(blockTouched))).catch(() => {}); } catch { /* Diagnostic only. */ }
        } catch (error) {
          try { void Promise.resolve(ticket?.failLogs()).catch(() => {}); } catch { /* Preserve the live error. */ }
          throw error;
        }
        assertOpen();
        const observation = recordObservation(b, header, blockTouched);
        mergeObservation(observation, header);
      }
    };

    const fetchAndCommitSegmentLogsAdaptive = async (
      fromBlk: number,
      toBlk: number,
      headersByNum: ReadonlyMap<number, BlockTouchedCanonicalAnchor>,
    ): Promise<void> => {
      assertOpen();
      if (fromBlk === toBlk) {
        const hdr = headersByNum.get(fromBlk)!;
        const singleLogs = await provider.getLogs({ blockHash: hdr.hash });
        assertOpen();
        commitCanonicalSubrange(
          fromBlk,
          toBlk,
          headersByNum,
          new Map<string, readonly BlockTouchedLog[]>([[hdr.hash, [...singleLogs]]]),
        );
        return;
      }
      let canonicalByHash: Map<string, BlockTouchedLog[]> | null = null;
      try {
        const rangeLogs = await provider.getLogs({ fromBlock: fromBlk, toBlock: toBlk });
        assertOpen();
        const byHash = new Map<string, BlockTouchedLog[]>();
        for (let b = fromBlk; b <= toBlk; b++) {
          byHash.set(headersByNum.get(b)!.hash, []);
        }
        let allMatchedCanonical = true;
        for (const log of rangeLogs) {
          if (log.removed === true) continue;
          const bh = typeof log.blockHash === "string" ? log.blockHash.toLowerCase() : "";
          const bucket = byHash.get(bh);
          if (!bucket) {
            allMatchedCanonical = false;
            break;
          }
          bucket.push(log);
        }
        if (allMatchedCanonical) {
          canonicalByHash = byHash;
        }
      } catch (err) {
        if (isRpcThrottleError(err)) throw err;
        assertOpen();
      }
      if (canonicalByHash !== null) {
        commitCanonicalSubrange(fromBlk, toBlk, headersByNum, canonicalByHash);
        return;
      }
      const mid = (fromBlk + toBlk) >> 1;
      await fetchAndCommitSegmentLogsAdaptive(fromBlk, mid, headersByNum);
      await fetchAndCommitSegmentLogsAdaptive(mid + 1, toBlk, headersByNum);
    };

    try {
      let cursorNum = previousNumber + 1;
      while (cursorNum <= blockNumber) {
        fillHeaders();
        assertOpen();
        const cachedObs = completed.get(cursorNum);
        if (cachedObs !== undefined) {
          const header = cursorNum === blockNumber ? pinned : cachedObs.anchor;
          if (header.parentHash !== lastHash || seenHashes.has(header.hash)) {
            rejectChain("activity range canonical hash chain mismatch or duplicate");
          }
          if (!sameAnchor(cachedObs.anchor, header)) {
            rejectChain("cached activity block anchor mismatch");
          }
          mergeObservation(cachedObs, header);
          cursorNum++;
          continue;
        }
        let segEnd = Math.min(blockNumber, cursorNum + SEGMENT_BLOCKS - 1);
        for (let probe = cursorNum + 1; probe <= segEnd; probe++) {
          if (completed.has(probe)) {
            segEnd = probe - 1;
            break;
          }
        }
        const segHeaders = new Map<number, BlockTouchedCanonicalAnchor>();
        for (let b = cursorNum; b <= segEnd; b++) {
          fillHeaders();
          const pending = headerInFlight.get(b);
          if (pending !== undefined) headerInFlight.delete(b);
          const settled = await (pending ?? launchHeader(b));
          fillHeaders();
          if (settled.status === "rejected") throw settled.reason;
          assertOpen();
          const header = settled.value;
          if (header === null) throw new Error("activity range aborted");
          const expectedParent = b === cursorNum ? lastHash : segHeaders.get(b - 1)!.hash;
          if (header.parentHash !== expectedParent || seenHashes.has(header.hash)) {
            rejectChain("activity range canonical hash chain mismatch or duplicate");
          }
          segHeaders.set(b, header);
        }
        await fetchAndCommitSegmentLogsAdaptive(cursorNum, segEnd, segHeaders);
        cursorNum = segEnd + 1;
      }
    } finally {
      windowStopped = true;
      if (headerInFlight.size > 0) {
        await Promise.allSettled(headerInFlight.values());
      }
    }
  } else {
    interface PrefetchedRawBlock {
      readonly header: BlockTouchedCanonicalAnchor;
      readonly logs: readonly BlockTouchedLog[];
      readonly traces: unknown;
    }
    let windowStopped = false;
    let nextToLaunch = previousNumber + 1;
    const inFlight = new Map<number, Promise<PromiseSettledResult<PrefetchedRawBlock | null>>>();
    const launchBlock = (n: number): Promise<PromiseSettledResult<PrefetchedRawBlock | null>> =>
      Promise.resolve().then(async (): Promise<PrefetchedRawBlock | null> => {
        if (windowStopped) return null;
        assertOpen();
        const header = n === blockNumber ? pinned : snapshotAnchor(await readHeader(n), n);
        if (windowStopped) return null;
        assertOpen();
        const { logs, traces } = await fetchRawBlockActivity(provider, n, header, assertOpen, mode);
        return { header, logs, traces };
      }).then(
        value => ({ status: "fulfilled" as const, value }),
        reason => ({ status: "rejected" as const, reason }),
      );
    const fillWindow = (): void => {
      while (!windowStopped && nextToLaunch <= blockNumber && inFlight.size < prefetchConcurrency) {
        const n = nextToLaunch++;
        if (completed.has(n)) continue;
        inFlight.set(n, launchBlock(n));
      }
    };
    try {
      for (let number = previousNumber + 1; number <= blockNumber; number++) {
        fillWindow();
        assertOpen();
        let observation = completed.get(number);
        if (observation !== undefined) {
          const header = number === blockNumber ? pinned : observation.anchor;
          if (header.parentHash !== lastHash || seenHashes.has(header.hash)) {
            rejectChain("activity range canonical hash chain mismatch or duplicate");
          }
          if (!sameAnchor(observation.anchor, header)) {
            rejectChain("cached activity block anchor mismatch");
          }
          mergeObservation(observation, header);
          continue;
        }
        const pending = inFlight.get(number);
        if (pending !== undefined) inFlight.delete(number);
        const settled = await (pending ?? launchBlock(number));
        fillWindow();
        if (settled.status === "rejected") throw settled.reason;
        assertOpen();
        const prefetched = settled.value;
        if (prefetched === null) throw new Error("activity range aborted");
        const { header, logs, traces } = prefetched;
        if (header.parentHash !== lastHash || seenHashes.has(header.hash)) {
          rejectChain("activity range canonical hash chain mismatch or duplicate");
        }
        let ticket: ReturnType<NonNullable<BlockTouchedReadOptions["shadow"]>["begin"]> = undefined;
        if (mode === "logs-shadow") {
          try { ticket = options?.shadow?.begin(number, header); } catch { /* Diagnostic only. */ }
        }
        let blockTouched: ReadonlySet<string>;
        try {
          blockTouched = processTouchedBlockActivity(
            provider, number, uniswapV4PoolManager, header, assertOpen, resolver, mode, logs, traces, options?.skipDiagnostics === true, options?.onCanonicalBlockLogs,
          );
          try { void Promise.resolve(ticket?.observeLogs(new Set(blockTouched))).catch(() => {}); } catch { /* Diagnostic only. */ }
        } catch (error) {
          try { void Promise.resolve(ticket?.failLogs()).catch(() => {}); } catch { /* Preserve the live error. */ }
          throw error;
        }
        assertOpen();
        observation = recordObservation(number, header, blockTouched);
        mergeObservation(observation, header);
      }
    } finally {
      windowStopped = true;
      if (inFlight.size > 0) {
        await Promise.allSettled(inFlight.values());
      }
    }
  }
  assertOpen();
  if (holderCovered) {
    directStateHolderFactsBySet.set(touched, Object.freeze({
      ownerPairs: holderOwnerPairs,
      uncertainAssets: holderUncertainAssets,
    }));
  }
  // Only a whole chain reaching the supplied target returns the shared union.
  // Cached blocks cannot silently relabel a fork. Each caller gets a fresh Set.
  if(rankCovered&&resolver){
    const base={number:previousNumber,hash:previousHash},target={number:blockNumber,hash:pinned.hash};
    rankedInputs.set(touched,{resolver,base,target,data:{blocked,poolKeys,changed,ownerPairs,uncertainAssets,possibleSupply}});
    if(range.captureSqlPoolSpan===true&&resolver.supportsSqlPoolPriceScope?.()===true){
      atomicPoolSpans.set(touched,{resolver,base,target,interpretation:memo,current:()=>completedByProvider.get(provider)===memo,
        facts:{poolKeys,blocked},observed:[...touched]});
    }
  }
  return touched;
}

async function readTouchedBlock(
  provider: BlockTouchedProvider,
  blockNumber: number,
  uniswapV4PoolManager: string,
  pinned?: BlockTouchedCanonicalAnchor,
  assertOpen: () => void = () => {},
  resolver?: BlockTouchedStateKeyResolver,
  options?: BlockTouchedReadOptions,
): Promise<ReadonlySet<string>> {
  assertOpen();
  const mode = options?.mode ?? "trace";
  if (mode !== "trace" && mode !== "logs-shadow" && mode !== "logs") throw new Error("invalid block activity mode");
  let ticket: ReturnType<NonNullable<BlockTouchedReadOptions["shadow"]>["begin"]> = undefined;
  // Start only after the header/range anchor was checked, before awaiting logs.
  // A diagnostic callback, including a synchronous throw, has no live authority.
  if (mode === "logs-shadow" && pinned !== undefined) {
    try { ticket = options?.shadow?.begin(blockNumber, pinned); } catch { /* Diagnostic only. */ }
  }
  try {
    const touched = await readTouchedBlockActivity(provider, blockNumber, uniswapV4PoolManager,
      pinned, assertOpen, resolver, mode, options?.skipDiagnostics === true, options?.onCanonicalBlockLogs);
    try { void Promise.resolve(ticket?.observeLogs(new Set(touched))).catch(() => {}); } catch { /* Diagnostic only. */ }
    return touched;
  } catch (error) {
    try { void Promise.resolve(ticket?.failLogs()).catch(() => {}); } catch { /* Preserve the live error. */ }
    throw error;
  }
}

async function fetchRawBlockActivity(
  provider: BlockTouchedProvider,
  blockNumber: number,
  pinned: BlockTouchedCanonicalAnchor | undefined,
  assertOpen: () => void,
  mode: "trace" | "logs-shadow" | "logs",
): Promise<{ readonly logs: readonly BlockTouchedLog[]; readonly traces: unknown }> {
  const traceMethod = pinned === undefined ? "debug_traceBlockByNumber" : "debug_traceBlockByHash";
  const [logsResult, tracesResult] = await Promise.allSettled([
    Promise.resolve().then(() => {
      assertOpen();
      return provider.getLogs(pinned === undefined
        ? { fromBlock: blockNumber, toBlock: blockNumber } : { blockHash: pinned.hash });
    }),
    mode !== "trace" ? Promise.resolve(undefined) : Promise.resolve().then(() => {
      assertOpen();
      return provider.send(traceMethod, [
        pinned === undefined ? `0x${blockNumber.toString(16)}` : pinned.hash,
        { tracer: "callTracer", tracerConfig: { onlyTopCall: false } },
      ]);
    }),
  ]);
  // Strict mode owns both reads. Logs-shadow owns only the log read; its
  // independent trace is never part of this pass or its drain barrier.
  // Preserve transport-fatal evidence even if its sibling or owner concurrently
  // cancelled this range. The shared classifier retains typed-revert exclusions.
  for (const result of [logsResult, tracesResult]) {
    if (result.status === "rejected" && isRpcThrottleError(result.reason)) throw result.reason;
  }
  assertOpen();
  if (logsResult.status === "rejected") throw logsResult.reason;
  if (tracesResult.status === "rejected") throw tracesResult.reason;
  return { logs: logsResult.value, traces: tracesResult.value };
}

async function readTouchedBlockActivity(
  provider: BlockTouchedProvider,
  blockNumber: number,
  uniswapV4PoolManager: string,
  pinned: BlockTouchedCanonicalAnchor | undefined,
  assertOpen: () => void,
  resolver: BlockTouchedStateKeyResolver | undefined,
  mode: "trace" | "logs-shadow" | "logs",
  skipDiagnostics = false,
  onCanonicalBlockLogs?: BlockTouchedReadOptions["onCanonicalBlockLogs"],
): Promise<ReadonlySet<string>> {
  const { logs, traces } = await fetchRawBlockActivity(provider, blockNumber, pinned, assertOpen, mode);
  return processTouchedBlockActivity(
    provider, blockNumber, uniswapV4PoolManager, pinned, assertOpen, resolver, mode, logs, traces, skipDiagnostics, onCanonicalBlockLogs,
  );
}

function processTouchedBlockActivity(
  provider: BlockTouchedProvider,
  blockNumber: number,
  uniswapV4PoolManager: string,
  pinned: BlockTouchedCanonicalAnchor | undefined,
  assertOpen: () => void,
  resolver: BlockTouchedStateKeyResolver | undefined,
  mode: "trace" | "logs-shadow" | "logs",
  logs: readonly BlockTouchedLog[],
  traces: unknown,
  skipDiagnostics: boolean,
  onCanonicalBlockLogs?: BlockTouchedReadOptions["onCanonicalBlockLogs"],
): ReadonlySet<string> {
  // Keep hash-bound completed facts independently of the canonical range memo.
  // Invalidating a range must not erase the old branch needed to repair it.
  let retained = pinned === undefined ? undefined : retainedByProvider.get(provider);
  if (pinned !== undefined && (retained === undefined ||
      retained.poolManager !== uniswapV4PoolManager.toLowerCase() || retained.resolver !== resolver || retained.mode !== mode)) {
    retained = { poolManager: uniswapV4PoolManager.toLowerCase(), resolver, mode, blocks: new Map() };
    retainedByProvider.set(provider, retained);
  }
  const measured = skipDiagnostics ? undefined : (pinned && beginOptionalPoolCounts(resolver, blockNumber, pinned, mode));
  const canonicalInvalidatedLegIds = pinned !== undefined ? new Set<string>() : undefined;
  const onCanonicalHit: ((h: PhysicalHit) => void) | undefined =
    measured !== undefined || canonicalInvalidatedLegIds !== undefined
      ? (h: PhysicalHit) => {
          measured?.hit(h);
          if (canonicalInvalidatedLegIds && h.invalidatedLegIds && h.invalidatedLegIds.length > 0) {
            for (const id of h.invalidatedLegIds) canonicalInvalidatedLegIds.add(id);
          }
        }
      : undefined;
  const touched = new Set<string>();
  const rank=pinned?.passiveTouchedAddresses!==undefined&&(resolver?.supportsPhysicalRankingScope?.()===true||resolver?.supportsSqlPoolPriceScope?.()===true)
    ?{blocked:new Set<string>(),poolKeys:new Set<string>(),changed:new Set<string>(),ownerPairs:new Set<string>(),uncertainAssets:new Set(pinned.passiveTouchedAddresses),possibleSupply:new Set<string>()}:undefined;
  const holderFacts = pinned !== undefined
    ? Object.freeze({
        ownerPairs: new Set<string>(),
        uncertainAssets: new Set<string>(pinned.passiveTouchedAddresses ?? []),
      })
    : undefined;
  const seenBlockedIds = new Set<readonly string[]>();
  const seenTouchedKeys = new Set<readonly string[]>();
  const observed=rank?(ids:readonly string[],poolKeys?:readonly string[])=>{
    if (!Object.isFrozen(ids) || !seenBlockedIds.has(ids)) {
      if (Object.isFrozen(ids)) seenBlockedIds.add(ids);
      for(const id of ids)rank.blocked.add(id);
    }
    if (poolKeys !== undefined) {
      for(const key of poolKeys)rank.poolKeys.add(key);
    }
  }:undefined;
  const manager = uniswapV4PoolManager.toLowerCase();
  const resolve = resolver === undefined ? undefined : (observation: BlockTouchedObservation): void => {
    assertOpen();
    if(rank&&observation.kind==="log"){
      try{
        const a=observation.address,owners=resolver.rankAssetActors?resolver.rankAssetActors(observation):null;
        if(owners===null)rank.uncertainAssets.add(a);
        else if(owners&&"possibleSupplyHolder" in owners){
          const holder=owners.possibleSupplyHolder;
          if(!/^0x[0-9a-f]{40}$/.test(holder)||/^0x0{40}$/.test(holder))rank.uncertainAssets.add(a);
          else {rank.possibleSupply.add(a);rank.ownerPairs.add(a+"/"+holder);}
        }
        else if(owners)for(const owner of owners)rank.ownerPairs.add(a+"/"+owner);
      }catch{rank.uncertainAssets.add(observation.address);}
    }
    const keys = resolver(observation, { number: blockNumber, hash: pinned!.hash }, onCanonicalHit, observed);
    if (!Array.isArray(keys)) {
      throw new Error("activity resolver returned malformed state keys");
    }
    if (!Object.isFrozen(keys) || !seenTouchedKeys.has(keys)) {
      for (let ki = 0; ki < keys.length; ki++) {
        const key = keys[ki];
        if (typeof key !== "string" || key.length === 0) {
          throw new Error("activity resolver returned malformed state keys");
        }
        touched.add(key.toLowerCase());
      }
      if (Object.isFrozen(keys)) seenTouchedKeys.add(keys);
    }
    assertOpen();
  };

  if (pinned !== undefined && !Array.isArray(logs)) throw new Error("anchored block logs must be an array");
  const txHashSet = pinned !== undefined
    ? new Set(pinned.transactionHashes.map(hash => hash.toLowerCase()))
    : undefined;
  for (const log of logs) {
    if (pinned !== undefined) {
      if (!isRecord(log) || !matches(ADDRESS_RE, log.address) || !isFastHash64(log.blockHash) ||
          log.blockHash.toLowerCase() !== pinned.hash || (log.removed !== undefined && log.removed !== false) ||
          !Array.isArray(log.topics)) {
        throw new Error("anchored block contains malformed or mismatched logs");
      }
      for (let ti = 0; ti < log.topics.length; ti++) {
        if (!isFastHash64(log.topics[ti])) {
          throw new Error("anchored block contains malformed or mismatched logs");
        }
      }
    }
    const logAddr = log.address.toLowerCase();
    if (pinned !== undefined) {
      // Pool-manager logs also change their emitter; poolIds are not addresses.
      touched.add(logAddr);
      if (holderFacts) {
        try {
          const actors = settlementAssetRankingActors({
            address: logAddr,
            topics: log.topics,
            data: typeof log.data === "string" ? log.data : "0x",
          });
          if (actors === null) {
            holderFacts.uncertainAssets.add(logAddr);
          } else if ("possibleSupplyHolder" in actors) {
            const holder = actors.possibleSupplyHolder.toLowerCase();
            if (ADDRESS_RE.test(holder) && !/^0x0{40}$/.test(holder)) {
              holderFacts.ownerPairs.add(`${logAddr}/${holder}`);
            } else {
              holderFacts.uncertainAssets.add(logAddr);
            }
          } else {
            for (const owner of actors) {
              holderFacts.ownerPairs.add(`${logAddr}/${owner.toLowerCase()}`);
            }
          }
        } catch {
          holderFacts.uncertainAssets.add(logAddr);
        }
      }
    }
    if (logAddr === manager) {
      const poolId = log.topics[1];
      if (poolId !== undefined) touched.add(poolId.toLowerCase());
    } else {
      touched.add(logAddr);
    }
    // A direct token donation changes a pool's balance headroom without a
    // pool call or Sync. Reuse these already-fetched logs; ERC721 Transfer
    // has four topics and must not be interpreted as an ERC20 balance move.
    const transferEndpoints = blockTransferEndpoints(log.topics);
    for (let ei = 0; ei < transferEndpoints.length; ei++) touched.add(transferEndpoints[ei]!);
    if (resolve !== undefined) {
      const txHashLower = typeof log.transactionHash === "string" ? log.transactionHash.toLowerCase() : undefined;
      if (!isFastHexBytes(log.data) || (log.transactionHash !== undefined &&
          (txHashLower === undefined || !isFastHash64(log.transactionHash) || !txHashSet!.has(txHashLower)))) {
        throw new Error("activity resolver requires complete canonical log observations");
      }
      resolve({ kind: "log", address: logAddr, topics: log.topics.slice(), data: log.data,
        ...(txHashLower === undefined ? {} : { transactionHash: txHashLower }) });
    }
  }
  if (pinned !== undefined && !skipDiagnostics) {
    try {
      resolver?.observeRawBlockLogs?.(logs, { number: blockNumber, hash: pinned.hash, parentHash: pinned.parentHash }, mode);
    } catch { /* Diagnostic only. */ }
  }

  if (mode === "trace") {
    const traceUncertain = new Set<string>();
    for (const key of collectTraceTouchedStateKeys(traces, blockNumber, pinned, resolver, assertOpen, onCanonicalHit, observed, traceUncertain)) touched.add(key);
    for (const target of traceUncertain) {
      rank?.uncertainAssets.add(target);
      holderFacts?.uncertainAssets.add(target);
    }
  } else if (pinned?.topLevelCallTargets !== undefined && pinned.topLevelCallTargets.length > 0) {
    for (const targetAddr of pinned.topLevelCallTargets) {
      const clean = targetAddr.toLowerCase();
      if (resolve !== undefined) {
        resolve({
          kind: "call",
          target: clean,
          sender: "0x0000000000000000000000000000000000000000",
          data: "0x",
        });
      } else {
        touched.add(clean);
      }
    }
  }

  for (const address of pinned?.passiveTouchedAddresses ?? []) touched.add(address);
  if (pinned?.passiveTouchedAddresses !== undefined && resolver?.passiveStateKeys !== undefined) {
    assertOpen();
    const keys = resolver.passiveStateKeys(pinned.passiveTouchedAddresses, { number: blockNumber, hash: pinned.hash },measured?.hit,observed);
    if (!Array.isArray(keys) || keys.some(key => typeof key !== "string" || key.length === 0)) {
      throw new Error("activity resolver returned malformed passive state keys");
    }
    for (const key of keys) touched.add(key.toLowerCase());
    assertOpen();
  }
  assertOpen();
  if(rank&&pinned&&resolver){
    // Independent internal address view; downstream mutation of its own Set
    // cannot erase a previously observed economic dependency from this packet.
    for(const key of touched)if(ADDRESS_RE.test(key))rank.changed.add(key);
    rankedInputs.set(touched,{resolver,base:{number:blockNumber-1,hash:pinned.parentHash},target:{number:blockNumber,hash:pinned.hash},data:rank});
  }
  if (holderFacts) {
    directStateHolderFactsBySet.set(touched, holderFacts);
  }
  if (pinned !== undefined && retained !== undefined && retainedByProvider.get(provider) === retained) {
    const observedKeys = Object.freeze([...touched]);
    retained.blocks.set(pinned.hash, Object.freeze({ number: blockNumber, anchor: pinned,
      touchedKeys: observedKeys, rank, ...(holderFacts ? { holderFacts } : {}) }));
    if (rank && resolver?.supportsSqlPoolPriceScope?.() === true) {
      const currentRetained = retained;
      retainedPoolBlocks.set(touched, {
        resolver, number: blockNumber, hash: pinned.hash, parentHash: pinned.parentHash,
        interpretation: currentRetained, current: () => retainedByProvider.get(provider) === currentRetained,
        facts: { poolKeys: rank.poolKeys, blocked: rank.blocked },
        observed: observedKeys,
      });
    }
    while (retained.blocks.size > MAX_ACTIVITY_TRANSITIONS)
      retained.blocks.delete(retained.blocks.keys().next().value!);
  }
  if (pinned !== undefined && onCanonicalBlockLogs !== undefined) {
    try {
      onCanonicalBlockLogs({
        blockNumber,
        blockHash: pinned.hash,
        logs,
      });
    } catch {
      /* Non-authoritative observer never interrupts canonical block processing. */
    }
  }
  if (pinned !== undefined && canonicalInvalidatedLegIds !== undefined && canonicalInvalidatedLegIds.size > 0) {
    resolver?.commitCanonicalBindingInvalidations?.([...canonicalInvalidatedLegIds]);
  }
  measured?.seal(pinned?.passiveTouchedAddresses!==undefined);
  return touched;
}

// Counts are evidence about activity, never a prerequisite for reading it.
// Retire a partially-filled bucket on any observer error (including a seal
// that throws after writing). Do not catch the actual Family resolver.
function beginOptionalPoolCounts(resolver:BlockTouchedStateKeyResolver|undefined,n:number,
  {hash,parentHash}:BlockTouchedCanonicalAnchor,mode:string){
  let journal:PoolTouchCounts|undefined, ticket:ReturnType<PoolTouchCounts["begin"]>|undefined;
  const retire=()=>{
    ticket=undefined;
    try{journal?.discard(hash);}catch{/* A broken observer has no authority over activity. */}
  };
  try{
    journal=resolver?.poolTouchCounts?.();
    if(!journal)return;
    ticket=journal.begin(n,hash,parentHash,mode);
  }catch{retire();return;}
  return {
    hit:(h:PhysicalHit)=>{try{ticket?.hit(h);}catch{retire();}},
    seal:(complete:boolean)=>{try{ticket?.seal(complete);}catch{retire();}},
  };
}

/** Pure validation/classification for the detached trace observer. No provider,
 * retained memo, live Set or pricing publication is reachable from this path. */
export function collectBlockTraceTouchedStateKeys(
  traces: unknown,
  blockNumber: number,
  anchor?: BlockTouchedCanonicalAnchor,
  resolver?: BlockTouchedStateKeyResolver,
): ReadonlySet<string> {
  const pinned = anchor === undefined ? undefined : snapshotAnchor(anchor, blockNumber);
  if (resolver !== undefined && pinned === undefined) throw new Error("activity resolver requires a canonical block anchor");
  return collectTraceTouchedStateKeys(traces, blockNumber, pinned, resolver, () => {});
}

function collectTraceTouchedStateKeys(
  traces: unknown,
  blockNumber: number,
  pinned: BlockTouchedCanonicalAnchor | undefined,
  resolver: BlockTouchedStateKeyResolver | undefined,
  assertOpen: () => void,
  countHit?:(hit:PhysicalHit)=>void,
  physicalHit?:(ids:readonly string[],poolKeys?:readonly string[])=>void,uncertainAssets?:Set<string>,
): ReadonlySet<string> {
  const traceMethod = pinned === undefined ? "debug_traceBlockByNumber" : "debug_traceBlockByHash";
  const touched = new Set<string>();
  const resolve = resolver === undefined ? undefined : (observation: BlockTouchedObservation): void => {
    assertOpen();
    if(observation.kind==="call")uncertainAssets?.add(observation.target.toLowerCase());
    const keys = resolver(observation, { number: blockNumber, hash: pinned!.hash },countHit,physicalHit);
    if (!Array.isArray(keys) || keys.some(key => typeof key !== "string" || key.length === 0)) {
      throw new Error("activity resolver returned malformed state keys");
    }
    for (const key of keys) touched.add(key.toLowerCase());
    assertOpen();
  };
  if (!Array.isArray(traces)) {
    throw new Error(`${traceMethod} must return an array`);
  }
  if (pinned !== undefined && traces.length !== pinned.transactionHashes.length) {
    throw new Error("anchored block trace transaction count mismatch");
  }
  for (const [index, trace] of traces.entries()) {
    if (!isRecord(trace) || !("result" in trace)) {
      throw new Error(`block trace ${index} is missing its callTracer result`);
    }
    if (trace.error !== undefined && trace.error !== null) {
      throw new Error(`block trace ${index} failed`);
    }
    if (pinned !== undefined && (trace.truncated === true || trace.incomplete === true)) {
      throw new Error(`anchored block trace ${index} is incomplete`);
    }
    if (pinned === undefined) {
      addCallTargets(trace.result, touched);
    } else {
      if (!matches(HASH_RE, trace.txHash) || trace.txHash.toLowerCase() !== pinned.transactionHashes[index]) {
        throw new Error(`anchored block trace ${index} transaction hash mismatch`);
      }
      addAnchoredCallAddresses(trace.result, touched, resolve, trace.txHash.toLowerCase());
    }
  }

  assertOpen();
  return touched;
}

function sameAnchor(left: BlockTouchedCanonicalAnchor, right: BlockTouchedCanonicalAnchor): boolean {
  const addrSetKey = (addresses: readonly string[] | undefined) => addresses === undefined
    ? undefined : JSON.stringify([...new Set(addresses)].sort());
  return left.hash === right.hash && left.parentHash === right.parentHash &&
    left.transactionHashes.length === right.transactionHashes.length &&
    left.transactionHashes.every((hash, index) => hash === right.transactionHashes[index]) &&
    addrSetKey(left.passiveTouchedAddresses) === addrSetKey(right.passiveTouchedAddresses) &&
    addrSetKey(left.topLevelCallTargets) === addrSetKey(right.topLevelCallTargets);
}

function snapshotAnchor(anchor: BlockTouchedCanonicalAnchor, number: number): BlockTouchedCanonicalAnchor {
  if (!isRecord(anchor) || !Number.isSafeInteger(number) || number < 0 ||
      !matches(HASH_RE, anchor.hash) || !matches(HASH_RE, anchor.parentHash) ||
      !Array.isArray(anchor.transactionHashes)) throw new Error("malformed canonical block activity anchor");
  const hashes = new Set<string>();
  for (const hash of anchor.transactionHashes) {
    if (!matches(HASH_RE, hash) || hashes.has(hash.toLowerCase())) throw new Error("malformed or duplicate anchored transaction hash");
    hashes.add(hash.toLowerCase());
  }
  const passive = anchor.passiveTouchedAddresses;
  const passiveSnapshot: string[] = [];
  if (passive !== undefined) {
    if (!Array.isArray(passive)) throw new Error("malformed passive block activity addresses");
    for (const address of passive) {
      if (!matches(ADDRESS_RE, address)) throw new Error("malformed passive block activity addresses");
      passiveSnapshot.push(address.toLowerCase());
    }
  }
  const topCalls = anchor.topLevelCallTargets;
  const topCallsSnapshot: string[] = [];
  if (topCalls !== undefined) {
    if (!Array.isArray(topCalls)) throw new Error("malformed top-level call target addresses");
    for (const address of topCalls) {
      if (!matches(ADDRESS_RE, address)) throw new Error("malformed top-level call target addresses");
      topCallsSnapshot.push(address.toLowerCase());
    }
  }
  return Object.freeze({ hash: anchor.hash.toLowerCase(), parentHash: anchor.parentHash.toLowerCase(),
    transactionHashes: Object.freeze([...hashes]),
    ...(passive === undefined ? {} : { passiveTouchedAddresses: Object.freeze(passiveSnapshot) }),
    ...(topCalls === undefined ? {} : { topLevelCallTargets: Object.freeze(topCallsSnapshot) }),
  });
}

function addAnchoredCallAddresses(
  root: unknown,
  touched: Set<string>,
  resolve?: (observation: BlockTouchedObservation) => void,
  transactionHash?: string,
): void {
  // Require completed callTracer fields, not a target-only projection. As with
  // getLogs, completeness still relies on the provider honoring the requested
  // full tracer: a silently omitted, otherwise well-formed subtree is not attestable here.
  const pending = [root];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const frame = pending.pop();
    if (!isRecord(frame) || seen.has(frame) || typeof frame.type !== "string" || !CALL_TYPES.has(frame.type) ||
        !matches(ADDRESS_RE, frame.from) || !matches(QUANTITY_RE, frame.gas) || !matches(QUANTITY_RE, frame.gasUsed) ||
        !isFastHexBytes(frame.input) || (frame.output !== undefined && !isFastHexBytes(frame.output)) ||
        (frame.value !== undefined && !matches(QUANTITY_RE, frame.value)) ||
        (frame.error !== undefined && (typeof frame.error !== "string" || !frame.error)) ||
        frame.truncated === true || frame.incomplete === true) {
      throw new Error("anchored block trace contains a malformed or incomplete call frame");
    }
    seen.add(frame);
    touched.add(frame.from.toLowerCase());
    if (matches(ADDRESS_RE, frame.to)) {
      // CALL targets, created addresses, and SELFDESTRUCT recipients use `to`.
      touched.add(frame.to.toLowerCase());
      resolve?.({ kind: "call", target: frame.to.toLowerCase(), sender: frame.from.toLowerCase(),
        data: frame.input, ...(transactionHash === undefined ? {} : { transactionHash }) });
    } else if (frame.to !== undefined || (frame.type !== "CREATE" && frame.type !== "CREATE2") || !frame.error) {
      throw new Error("anchored block trace contains a malformed call target");
    }
    if (frame.calls !== undefined) {
      if (!Array.isArray(frame.calls)) throw new Error("anchored block trace contains malformed nested calls");
      for (const child of frame.calls) pending.push(child);
    }
  }
}

function matches(pattern: RegExp, value: unknown): value is string {
  return typeof value === "string" && pattern.test(value);
}

function addCallTargets(frame: unknown, touched: Set<string>): void {
  if (!isRecord(frame)) {
    throw new Error("block trace contains a malformed call frame");
  }
  if (typeof frame.to === "string" && ADDRESS_RE.test(frame.to)) {
    touched.add(frame.to.toLowerCase());
  } else if (
    frame.to !== undefined ||
    (frame.type !== "CREATE" && frame.type !== "CREATE2")
  ) {
    throw new Error("block trace contains a malformed call target");
  }
  // A failed creation may not have a destination yet, but its nested calls
  // still contribute activity. Malformed responses never prove clean state.
  if (frame.calls === undefined) return;
  if (!Array.isArray(frame.calls)) {
    throw new Error("block trace contains malformed nested calls");
  }
  for (const child of frame.calls) addCallTargets(child, touched);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
