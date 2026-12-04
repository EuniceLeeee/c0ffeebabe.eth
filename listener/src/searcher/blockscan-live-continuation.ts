import { scannerConsumesEdge } from "./blockscan-pricing-delta.js";
import { applyStartupTargetFilters } from "./blockscan-startup-filter.js";
import { blockScanEdgeKey, exactSetHash, type VerifiedGraphView } from "./venues/blockscan-state-capability.js";
import { edgeInstanceKey } from "./venues/route-instance-identity.js";
import type { TokenEdge } from "./planner/token-graph.js";
import { restoreEffectiveMidReplayState, exportEffectiveMidReplayState,
  isReconciledFromAnchoredEffectiveTable } from "./blockscan-effective-mid.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { open, readFile, mkdir, rename, lstat, unlink, copyFile } from "node:fs/promises";
import { readFileSync, readdirSync, existsSync, createReadStream } from "node:fs";
import { isAbsolute, join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { serialize, deserialize } from "node:v8";
import { historicalBaselineData } from "./blockscan-historical-benchmark.js";
import type { HistoricalPricingBaseline, StrictCurrentRuntimeCoordinator } from "./strict-current-runtime-coordinator.js";
import type { BlockScanAmountReference } from "./blockscan-amount-reference.js";
import type { StartupContinuationState, StartupExecutionPreflight } from "./blockscan-startup-execution-preflight.js";
import { type SimRejectContinuation, BlockScanSimRejectCache } from "./blockscan-sim-reject-cache.js";
import { exportEffectiveMidReplayDelta, type EffectiveMidReplayDelta,
  type EffectiveAmountReference, type EffectiveMidSnapshot } from "./blockscan-effective-mid.js";
import type { BlockScanStateSnapshot } from "./blockscan-state-coordinator.js";

export interface LivePricingContinuation {
  readonly version: 1;
  readonly identity: string;
  readonly pricing: HistoricalPricingBaseline;
  readonly amounts: ReturnType<BlockScanAmountReference["exportHistoricalBaseline"]>;
  readonly startup: StartupContinuationState;
  readonly simRejects: SimRejectContinuation;
}
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
// Process-local, read-side provenance. A copy or a file's digest alone isn't a
// native price table that this store actually read and checked against both headers.
const checkedAnchors=new WeakMap<LivePricingContinuation,EffectiveMidSnapshot>();

export interface LiveContinuationDelta {
  readonly version: 2;
  readonly previous: EffectiveMidSnapshot["source"];
  readonly source: EffectiveMidSnapshot["source"];
  readonly effective: EffectiveMidReplayDelta | null;
  readonly disabled: readonly string[];
  readonly reopenedDisabled?: readonly string[];
  readonly amounts: ReturnType<BlockScanAmountReference["takeContinuationDelta"]>;
  readonly startup: ReturnType<StartupExecutionPreflight["takeContinuationDelta"]>;
  readonly simRejects: ReturnType<BlockScanSimRejectCache["takeContinuationDelta"]>;
}

interface JournalPointer {
  version: 2;
  identity: string;
  baseline: { file: string; digest: string; identity: string;
    historical?: { file: string; digest: string } };
  head: { file: string; digest: string; sequence: number } | null;
}
interface WriterSegment { readonly identity:string; readonly first:number; readonly last:number }
const sameSource = (a: EffectiveMidSnapshot["source"], b: EffectiveMidSnapshot["source"]) =>
  a.number === b.number && a.hash === b.hash && a.generation === b.generation;

export function liveContinuationEnabled(value?: string): boolean {
  assert(value === undefined || value === "0" || value === "1",
    "SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED must be 0 or 1");
  return value === "1";
}

/** A scoped Ready may cold-start only when the operator explicitly requests fresh prices. */
export function liveReadySubsetPriceMode(env: NodeJS.ProcessEnv): "resume" | "fresh" | undefined {
  if (env.SEARCHER_BLOCKSCAN_LIVE_READY_SUBSET !== "1") return undefined;
  const enabled = env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED;
  if (enabled === "1") return "resume";
  assert(enabled === "0", "live Ready subset requires explicit fresh or resumed prices");
  assert(!env.SEARCHER_BLOCKSCAN_LIVE_SUBSET_PARENT_DIR &&
    !env.SEARCHER_BLOCKSCAN_LIVE_SUBSET_PARENT_COMPATIBILITY &&
    !env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_COMPATIBILITY, "fresh subset cannot import old prices");
  const dest = env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR;
  assert(dest && isAbsolute(dest) && (!existsSync(dest) || !readdirSync(dest).length),
    "fresh subset requires a new or empty continuation directory");
  return "fresh";
}

/** Header observers also update the amount-reference module. Restore its
 * data first, then verify both anchors before installing any pricing state. */
export async function validateLiveContinuationAnchors(
  data: LivePricingContinuation, amounts: BlockScanAmountReference,
  observeHeader: (number: number) => Promise<{ readonly hash: string }>,
): Promise<void> {
  checkedAnchors.delete(data);
  amounts.restoreHistoricalBaseline(data.amounts);
  amounts.takeContinuationDelta(); // Start recording post-baseline anchor observations.
  for (const at of [data.pricing.pricing, data.pricing.raw]) {
    const header = await observeHeader(at.sourceBlock);
    assert(header.hash.toLowerCase() === at.sourceBlockHash.toLowerCase(),
      "live continuation anchor reorged; use fresh-prices explicitly");
  }
  const table=data.pricing.pricing.effectiveMids;
  if(table?.complete && sameSource(table.source,{number:data.pricing.pricing.sourceBlock,
    hash:data.pricing.pricing.sourceBlockHash,generation:data.pricing.pricing.generation}))checkedAnchors.set(data,table);
}

/** Semantic producers, not consumer ranking/solver code. A pricing, Family,
 * compiler or simulation edit invalidates old data; unrelated CLI/telemetry
 * changes need not force another bootstrap. No stored execution authority. */
export function liveContinuationIdentity(context: unknown,
  root = fileURLToPath(new URL("../", import.meta.url))): string {
  return sha(JSON.stringify([1, context, liveContinuationFiles(root)]));
}

export function liveContinuationFiles(root = fileURLToPath(new URL("../", import.meta.url))): [string, string][] {
  const files: string[] = [];
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (["test", "tests", "fixtures"].includes(entry.name) || /\.test\./.test(entry.name)) continue;
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && /\.(ts|js|json)$/.test(entry.name)) files.push(child);
    }
  };
  for (const dir of ["adapters", "shared", "searcher/venues", "searcher/simulator"]) walk(join(root, dir));
  for (const name of ["compiler.ts", "encoder.ts", "types.ts"]) files.push(join(root, name));
  for (const name of ["main", "blockscan-runtime-loop", "pinned-reth-quote-backend",
    "blockscan-observed-header", "strict-ready-graph-view",
    "blockscan-effective-mid", "blockscan-amount-reference", "strict-current-runtime-coordinator",
    "strict-production-runtime-session", "strict-central-adapter-runtime", "adapter-family-exact-quote-cache",
    "blockscan-startup-execution-preflight", "blockscan-startup-node-simulation", "blockscan-live-continuation",
    "blockscan-touched-state", "blockscan-sim-reject-cache", "execution-asset-boundary",
    "exact-prefix-plan"]) files.push(join(root, "searcher", name + ".ts"));
  // Absent in the sealed v1 producer. Its original identity is still computed
  // exactly, while new consumers bind the new shared wiring as well.
  for (const name of ["blockscan-activity-transport", "blockscan-startup-filter", "blockscan-startup-catchup", "blockscan-bigquery-activity", "blockscan-reorg-activity"]) {
    const path = join(root, "searcher", name + ".ts");
    if (existsSync(path)) files.push(path);
  }
  // Legacy producer inventories predate the shared pool-price scheduler.
  // Preserve those historical identities; bind both modules for the new producer.
  const prefixFailure=join(root,"searcher/startup-prefix-failure.ts");
  if(existsSync(prefixFailure))files.push(prefixFailure,join(root,"searcher/pool-leg-refresh.ts"));
  return files.sort().map(path => [relative(root, path), sha(readFileSync(path))]);
}

/** Explicit, reviewed migration only: old evidence keeps its producer identity.
 * All semantic producer files are compared, not just a caller-provided subset.
 * Family/compiler changes are rejected. Simulator diagnosis-only changes need
 * the same exact inventory comparison and independent compatibility review. */
export function compatibleLiveContinuationIdentity(context: unknown, manifestPath: string,
  root = fileURLToPath(new URL("../", import.meta.url))): string {
  const proof = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert(proof.schema === "reviewed-live-continuation-v1" && proof.review?.verdict === "compatible" &&
    isAbsolute(proof.producerSourceRoot), "invalid continuation compatibility manifest");
  const producer = liveContinuationFiles(proof.producerSourceRoot), consumer = liveContinuationFiles(root);
  assert(sha(JSON.stringify(producer)) === proof.producerFilesSha256 &&
    sha(JSON.stringify(consumer)) === proof.consumerFilesSha256, "continuation code changed after review");
  const before = new Map(producer), after = new Map(consumer);
  const changes = [...new Set([...before.keys(), ...after.keys()])].sort().filter(file => before.get(file) !== after.get(file))
    .map(file => ({ file, beforeSha256: before.get(file) ?? null, afterSha256: after.get(file) ?? null }));
  const eligible = new Set(["main", "blockscan-runtime-loop", "blockscan-live-continuation",
    "blockscan-effective-mid", "blockscan-amount-reference", "strict-current-runtime-coordinator",
    "blockscan-startup-execution-preflight", "blockscan-sim-reject-cache", "blockscan-activity-transport",
    "blockscan-startup-filter", "blockscan-startup-catchup", "blockscan-bigquery-activity",
    "blockscan-touched-state", "strict-production-runtime-session", "blockscan-reorg-activity",
    "blockscan-observed-header"].map(name => `searcher/${name}.ts`));
  // Only an explicitly reviewed transport-scheduling migration is eligible;
  // this is not automatic permission to reuse prices across quote-semantic edits.
  // The complete inventories, exact changes and independent review still bind it.
  eligible.add("searcher/pinned-reth-quote-backend.ts");
  eligible.add("searcher/simulator/eth-simulate-v1.ts");
  eligible.add("searcher/simulator/direct-revert-hop.ts");
  // Activity coverage is re-established over the entire restored B→T range;
  // no persisted activity proof is trusted. Still require the exact source diff
  // and independent review, including any consensus-profile expansion.
  eligible.add("shared/state/ethereum-block-activity.ts");
  // Submission policy is not persisted execution authority. These files still
  // require an exact source diff and independent review, like all migrations.
  for (const name of ["bounded-live-session", "submission-fees", "profit-mode"])
    eligible.add(`shared/${name}.ts`);
  assert(changes.length && changes.every(change => eligible.has(change.file) && change.afterSha256 !== null),
    "continuation migration changed execution semantics or an unreviewed file");
  assert.deepEqual(changes, proof.changes, "continuation changes differ from reviewed manifest");
  const reviewBytes = readFileSync(resolve(dirname(manifestPath), proof.review.evidencePath));
  assert(sha(reviewBytes) === proof.review.evidenceSha256,
    "continuation migration evidence changed");
  if (proof.producerSpreadBps !== undefined) {
    const current = context as { fixedWethInput?: unknown; spreadBps?: unknown };
    const review = JSON.parse(reviewBytes.toString("utf8"));
    // An enumeration threshold cannot change a fixed input amount. Gas-derived
    // reference amounts are NOT eligible for this context-only migration.
    assert(typeof current.fixedWethInput === "string" && /^[1-9][0-9]*$/.test(current.fixedWethInput) &&
      Number.isFinite(current.spreadBps) && Number(current.spreadBps) >= 0 &&
      Number.isFinite(proof.producerSpreadBps) && proof.producerSpreadBps >= 0 &&
      review.producerSpreadBps === proof.producerSpreadBps && review.consumerSpreadBps === current.spreadBps &&
      review.fixedWethInput === current.fixedWethInput, "unreviewed or non-fixed continuation threshold change");
    return liveContinuationIdentity({ ...current, spreadBps: proof.producerSpreadBps }, proof.producerSourceRoot);
  }
  return liveContinuationIdentity(context, proof.producerSourceRoot);
}

/** Independent review for SQL native stores, never inferred from an unreviewed change.
 * The immutable release must pin an independently accepted manifest, not compute
 * its expected digest from a file it has just received. Policy, diff review and
 * evidence of read-side/forward semantics live in that external verifier. */
export function reviewedNativeSqlResume(input:{
  manifest:string; releasePin:string; directory:string; dryOnly:boolean; sqlInputSha256:string|undefined;
  context:unknown; root?:string;
}):{producerIdentity:string; producerIdentities:readonly string[]; readonly currentWriterTailVerified:boolean;
  readonly changedSelectors:ReadonlySet<string>;
  checkRead:(store:LivePricingContinuationStore,data:LivePricingContinuation|null)=>void} {
  const hex=(s:unknown)=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
  assert(input.dryOnly&&isAbsolute(input.directory)&&isAbsolute(input.manifest)&&hex(input.releasePin)&&hex(input.sqlInputSha256),
    "incomplete or non-dry native SQL resume request");
  const bytes=readFileSync(input.manifest);
  assert.equal(sha(bytes),input.releasePin,"native SQL release pin mismatch");
  const r=JSON.parse(bytes.toString("utf8")),ctx=input.context as {topology?:string;sqlInputFingerprint?:string};
  // Reopening a mixed journal written lastly by this exact version does not
  // make this version an independently compatible historical revision.
  const identicalTail=r.schema==="reviewed-native-sql-current-tail-v5";
  const ordered=identicalTail||r.schema==="reviewed-native-sql-ordered-resume-v4";
  const three=r.schema==="reviewed-native-sql-mixed-resume-v3",mixed=ordered||three||r.schema==="reviewed-native-sql-mixed-resume-v2";
  assert((r.schema==="reviewed-native-sql-resume-v1"||mixed)&&r.verdict==="approved-for-bounded-dry-run"&&r.pointerFormat===2&&
    r.scope==="native-source-bound-pricing-only"&&r.executionAuthorityUpgrade===false&&
    hex(r.independentEvidenceSha256)&&
    typeof r.independentEvidencePath==="string"&&isAbsolute(r.independentEvidencePath),"ineligible native SQL review");
  assert.equal(sha(readFileSync(r.independentEvidencePath)),r.independentEvidenceSha256,"independent evidence changed");
  assert(typeof ctx?.topology==="string"&&ctx.topology.startsWith("sql-edges:")&&hex(ctx.sqlInputFingerprint)&&
    r.sqlInputSha256===input.sqlInputSha256,"native SQL input differs");
  const root=input.root??fileURLToPath(new URL("../",import.meta.url));
  const b=sqlContinuationSourceFiles(root),bb=new Map(b);
  assert.equal(sha(JSON.stringify(b)),r.consumerAllSourceSha256,"native consumer inventory differs");
  const changedSelectorSet=new Set<string>();
  // Compare BOTH actual historical source inventories directly against this
  // consumer. No inheritance of one producer's previous acceptance, naked ID,
  // renaming or checkpoint conversion. Roles aren't interchangeable.
  const reviewProducer=(p:{producerRoot:string;producerAllSourceSha256:string;producerIdentity:string;producerSqlInputFingerprint?:string;producerTopology?:string;changes:unknown}):string=>{
    assert(typeof p?.producerRoot==="string"&&isAbsolute(p.producerRoot),"missing native producer source");
    if(p.producerSqlInputFingerprint!==undefined){
      assert(hex(p.producerSqlInputFingerprint)&&p.producerSqlInputFingerprint!==ctx.sqlInputFingerprint,
        "invalid or redundant native producer SQL fingerprint");
    }
    if(p.producerTopology!==undefined){
      assert(typeof p.producerTopology==="string"&&p.producerTopology.startsWith("sql-edges:")&&p.producerTopology!==ctx.topology,
        "invalid or redundant native producer SQL topology");
    }
    const a=sqlContinuationSourceFiles(p.producerRoot),aa=new Map(a);
    assert.equal(sha(JSON.stringify(a)),p.producerAllSourceSha256,"native producer inventory differs");
    const changes=[...new Set([...aa.keys(),...bb.keys()])].sort().filter(k=>aa.get(k)!==bb.get(k))
      .map(file=>({file,beforeSha256:aa.get(file)??null,afterSha256:bb.get(file)??null}));
    assert(changes.length>0||p.producerSqlInputFingerprint!==undefined||p.producerTopology!==undefined,"native migration is not required");
    assert.deepEqual(changes,p.changes,"native migration changed outside the independently reviewed bytes");
    for(const {file} of changes){
      const m=/^searcher\/venues\/selector-native\/selector-([0-9a-f]{8})-family\//.exec(file);
      if(m)changedSelectorSet.add(`0x${m[1]}`);
    }
    const pCtx={
      ...ctx,
      ...(p.producerTopology!==undefined?{topology:p.producerTopology}:{}),
      ...(p.producerSqlInputFingerprint!==undefined?{sqlInputFingerprint:p.producerSqlInputFingerprint}:{}),
    };
    const id=liveContinuationIdentity(pCtx,p.producerRoot);
    assert.equal(id,p.producerIdentity,"native producer identity differs");
    return id;
  };
  if(ordered)assert(Array.isArray(r.producers)&&r.producers.length>=2&&
    !["baselineProducer","intermediateProducer","pointerProducer"].some(k=>Object.hasOwn(r,k)),
    "expected only the ordered list of independently reviewed historical writers");
  const roles=ordered?r.producers:three?[r.baselineProducer,r.intermediateProducer,r.pointerProducer]:
    mixed?[r.baselineProducer,r.pointerProducer]:[r];
  const current=liveContinuationIdentity(ctx,root);
  const producerIdentities:readonly string[]=Object.freeze(roles.map((p:Parameters<typeof reviewProducer>[0],i:number)=>{
    if(!identicalTail||i!==roles.length-1)return reviewProducer(p);
    assert(p.producerRoot===resolve(root)&&p.producerIdentity===current&&p.producerAllSourceSha256===r.consumerAllSourceSha256,
      "current archive tail is not the running source");
    assert.deepEqual(p.changes,[],"current source cannot have a migration diff");
    return current;
  }));
  const baselineId=producerIdentities[0],producerIdentity=producerIdentities[producerIdentities.length-1];
  assert(!mixed||producerIdentity!==baselineId,"mixed native review requires distinct producers");
  if(three||ordered){
    assert(new Set(producerIdentities).size===producerIdentities.length && (identicalTail?
      producerIdentity===current:!producerIdentities.includes(current)),
      "distinct archive writers and a distinct consumer required");
    assert(Array.isArray(r.writerSegments)&&r.writerSegments.length===producerIdentities.length,"missing native writer segments");
    let next=1;
    for(const [i,s] of r.writerSegments.entries()){
      assert(s && s.identity===producerIdentities[i] && s.first===next && Number.isSafeInteger(s.last)&&s.last>=next,
        "invalid native writer segment");
      next=s.last+1;
    }
  }
  // The archived identity already authenticates the actual entire argument object
  // (including SQL fingerprint), not a reconstruction of it supplied by an author.
  const ptr=liveContinuationPointer(input.directory);
  assert(hex(r.pointerSha256)&&ptr.identity===producerIdentity&&ptr.digest===r.pointerSha256,"wrong native journal");
  return {producerIdentity,producerIdentities,currentWriterTailVerified:identicalTail,changedSelectors:changedSelectorSet,checkRead:(store,data)=>{
    assert(store.restoredNativePointerSha256()===r.pointerSha256&&data?.identity===baselineId,
      "actual native read differs from reviewed journal");
    if(three||ordered)assert.deepEqual(store.restoredWriterSegments(),r.writerSegments,"actual native writer history differs");
    assert.deepEqual(data.pricing.pricing.effectiveMids?.source,r.source,"actual native pricing source differs");
    assert.deepEqual({number:data.pricing.raw.sourceBlock,hash:data.pricing.raw.sourceBlockHash,generation:data.pricing.raw.generation},
      r.rawSource,"actual native raw source differs");
  }};
}

/** Used only by explicit SQL restore/migration review, never on ordinary startup. */
export function sqlContinuationSourceFiles(root: string): [string, string][] {
  const out: [string, string][] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, {withFileTypes:true})) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else {
        assert(entry.isFile(), "non-regular SQL source entry");
        out.push([relative(root, file), sha(readFileSync(file))]);
      }
    }
  };
  walk(root);
  return out.sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
}

/** A journal can retain a baseline and deltas from multiple reviewed producers.
 * Each producer must be checked directly against this consumer, not transitively
 * trusted via another release. Nested sets and bare identity lists are rejected. */
export function compatibleLiveContinuationIdentities(context: unknown, manifestPath: string,
  root = fileURLToPath(new URL("../", import.meta.url))): readonly string[] {
  const proof = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (proof.schema === "reviewed-live-continuation-v1")
    return [compatibleLiveContinuationIdentity(context, manifestPath, root)];
  assert(proof.schema === "reviewed-live-continuation-set-v1" && Array.isArray(proof.manifests) &&
    proof.manifests.length > 0 && proof.manifests.length <= 16, "invalid continuation compatibility set");
  return [...new Set<string>(proof.manifests.map((entry: { path: string; sha256: string }) => {
    assert(typeof entry?.path === "string" && /^[a-f0-9]{64}$/.test(entry.sha256),
      "invalid continuation compatibility reference");
    const path = resolve(dirname(manifestPath), entry.path);
    assert(sha(readFileSync(path)) === entry.sha256, "continuation compatibility proof changed");
    return compatibleLiveContinuationIdentity(context, path, root);
  }))];
}


/** V8 restores repeated string values as separate allocations. Share those
 * immutable values once, after the journal has authenticated and replayed.
 * Object identity, collection order and every persisted value stay unchanged;
 * the temporary dictionary is released before the live pipeline starts. */
function shareContinuationStrings<T>(root: T): T {
  const strings = new Map<string, string>();
  const seen = new WeakSet<object>();
  const visit = (value: any): any => {
    if (typeof value === "string") {
      if (value.length < 16) return value;
      const shared = strings.get(value);
      if (shared !== undefined) return shared;
      strings.set(value, value);
      return value;
    }
    if (value === null || typeof value !== "object" ||
        seen.has(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
    seen.add(value);
    if (value instanceof Map) {
      const entries = [...value];
      value.clear();
      for (const [key, entry] of entries) value.set(visit(key), visit(entry));
    } else if (value instanceof Set) {
      const entries = [...value];
      value.clear();
      for (const entry of entries) value.add(visit(entry));
    } else {
      for (const key of Object.keys(value)) value[key] = visit(value[key]);
    }
    return value;
  };
  return visit(root);
}

/** One immutable baseline, then hash-chained, atomic delta commits. There is
 * deliberately no periodic full-table write or full-table fallback. */
export class LivePricingContinuationStore {
  private writerHistory:readonly WriterSegment[]=[];
  private lastNativeRead?:WeakRef<LivePricingContinuation>;
  private readPointerSha256:string|null=null;
  private pointer: JournalPointer | null = null;
  private source: EffectiveMidSnapshot["source"] | null = null;
  private readonly acceptedIdentities: ReadonlySet<string>;
  private readonly allowCrossIdentityRead: boolean;
  constructor(private readonly directory: string, readonly identity: string,
    compatibleIdentity?: string | readonly string[] | { readonly allowCrossIdentityRead?: boolean },
    options?: { readonly allowCrossIdentityRead?: boolean }) {
    assert(isAbsolute(directory) && /^[a-f0-9]{64}$/.test(identity), "invalid live continuation location");
    const isCompatOptions =
      compatibleIdentity !== undefined &&
      typeof compatibleIdentity !== "string" &&
      !Array.isArray(compatibleIdentity);
    const compatList = isCompatOptions ? undefined : (compatibleIdentity as string | readonly string[] | undefined);
    const resolvedOptions = isCompatOptions
      ? (compatibleIdentity as { readonly allowCrossIdentityRead?: boolean })
      : options;
    const previous = typeof compatList === "string" ? [compatList] : compatList ?? [];
    assert(previous.every(value => /^[a-f0-9]{64}$/.test(value)), "invalid compatible continuation identity");
    this.acceptedIdentities = new Set([identity, ...previous]);
    this.allowCrossIdentityRead = resolvedOptions?.allowCrossIdentityRead === true;
  }
  private acceptsIdentity(candidate: unknown): candidate is string {
    return typeof candidate === "string" && /^[a-f0-9]{64}$/.test(candidate) &&
      (this.allowCrossIdentityRead || this.acceptedIdentities.has(candidate));
  }
  private async privatePath(path: string, directory: boolean) {
    const stat = await lstat(path);
    assert(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
      (stat.mode & 0o077) === 0 && (!process.getuid || stat.uid === process.getuid()),
    "live continuation must be private, owned and not a symlink");
  }
  private file(name: string): string {
    assert(/^[a-zA-Z0-9.-]+$/.test(name), "invalid continuation file name");
    return join(this.directory, name);
  }
  private async exists(name: string): Promise<boolean> {
    try { await this.privatePath(this.file(name), false); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }
  private async atomic(name: string, payload: Buffer): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.privatePath(this.directory, true);
    const temporary = this.file("pending-" + randomUUID() + ".tmp");
    try {
      const handle = await open(temporary, "wx", 0o600);
      try {
        // No Buffer.concat of a baseline-sized buffer.
        await handle.writeFile(Buffer.from(sha(payload) + "\n"));
        await handle.writeFile(payload); await handle.sync();
      } finally { await handle.close(); }
      await rename(temporary, this.file(name));
      const dir = await open(this.directory, "r");
      try { await dir.sync(); } finally { await dir.close(); }
    } finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
  }
  private async decode(name: string, expected?: string, checkedBytes?:(bytes:Buffer)=>void): Promise<{ value: any; digest: string }> {
    await this.privatePath(this.file(name), false);
    const bytes = await readFile(this.file(name));
    const digest = bytes.subarray(0, 64).toString();
    assert(bytes.length > 65 && bytes[64] === 10 && sha(bytes.subarray(65)) === digest &&
      (expected === undefined || digest === expected), "live continuation checksum mismatch");
    checkedBytes?.(bytes);
    return { value: deserialize(bytes.subarray(65)), digest };
  }
  private async commit(pointer: JournalPointer | null): Promise<void> {
    await this.atomic("current.bin", serialize({ version: 2, pointer }));
    this.readPointerSha256=null;
    this.lastNativeRead=undefined;
    this.pointer = pointer;
  }
  async read(): Promise<LivePricingContinuation | null> {
    this.lastNativeRead=undefined;
    this.writerHistory=[];
    this.readPointerSha256=null; let consumedPointerSha256:string|null=null;
    try { await this.privatePath(this.directory, true); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    let pointer: JournalPointer | null;
    let legacy: LivePricingContinuation | undefined;
    if (await this.exists("current.bin")) {
      const current = (await this.decode("current.bin",undefined,bytes=>{consumedPointerSha256=sha(bytes);})).value;
      assert(current.version === 2, "invalid continuation pointer version");
      pointer = current.pointer;
      if (!pointer) return null; // Explicit fresh round, even if an old v1 file remains.
      assert(pointer.version === 2 && this.acceptsIdentity(pointer.identity), "live continuation is incompatible");
    } else {
      if (!await this.exists("latest.bin")) return null;
      const old = await this.decode("latest.bin");
      legacy = old.value;
      pointer = { version: 2, identity: this.identity,
        baseline: { file: "latest.bin", digest: old.digest, identity: old.value.identity }, head: null };
    }
    let data: LivePricingContinuation;
    if (pointer.baseline.historical) {
      const seed = (await this.decode(pointer.baseline.file, pointer.baseline.digest)).value;
      const historical = pointer.baseline.historical;
      await this.privatePath(this.file(historical.file), false);
      const bytes = await readFile(this.file(historical.file));
      assert(sha(bytes) === historical.digest, "historical continuation baseline checksum mismatch");
      const baseline = deserialize(bytes);
      assert(baseline.version === 1 && seed.version === 1, "historical continuation baseline version mismatch");
      data = { ...seed, pricing: baseline.pricing };
    } else data = legacy ?? (await this.decode(pointer.baseline.file, pointer.baseline.digest)).value;
    assert(data.version === 1 && data.identity === pointer.baseline.identity &&
      this.acceptsIdentity(data.identity),
      "live continuation is incompatible; use fresh-prices explicitly");
    assert(data.pricing.pricing.effectiveMids?.complete && data.startup.version === 1 && data.simRejects?.version === 1,
      "live continuation is incomplete");
    // Walk only committed records. Uncommitted/partial side files are ignored;
    // any missing/corrupt committed record is an error, never a skipped block.
    const chain: NonNullable<JournalPointer["head"]>[] = [];
    const history:WriterSegment[]=[];
    let head = pointer.head;
    while (head) {
      assert(Number.isSafeInteger(head.sequence) && head.sequence > 0, "invalid continuation sequence");
      const record = (await this.decode(head.file, head.digest)).value;
      assert(record.version === 2 && this.acceptsIdentity(record.identity) && record.sequence === head.sequence &&
        (chain.length !== 0 || record.identity === pointer.identity) &&
        record.baseline === sha(JSON.stringify(pointer.baseline)) &&
        (record.previous === null ? head.sequence === 1 : record.previous.sequence === head.sequence - 1),
      "broken continuation chain");
      const last=history.at(-1);
      if(last && last.identity===record.identity)history[history.length-1]={...last,first:head.sequence};
      else history.push({identity:record.identity,first:head.sequence,last:head.sequence});
      chain.push(head); head = record.previous;
    }
    const replay = new ContinuationReplay(data);
    for (const record of chain.reverse()) replay.apply((await this.decode(record.file, record.digest)).value.delta);
    const restored = replay.finish();
    this.pointer = pointer; this.source = restored.pricing.pricing.effectiveMids!.source;
    const shared=shareContinuationStrings(restored);
    if(consumedPointerSha256)this.lastNativeRead=new WeakRef(shared);
    this.writerHistory=Object.freeze(history.reverse().map(s=>Object.freeze(s)));
    this.readPointerSha256=consumedPointerSha256;return shared;
  }
  /** For historical enumeration only. Generic restores, clones and unanchored
   * tables may not initialize the SQL pool-ranking cache. */
  ownsAnchoredEffectiveTable(data:LivePricingContinuation,table:EffectiveMidSnapshot):boolean {
    const anchored=checkedAnchors.get(data);
    return this.readPointerSha256!==null && this.lastNativeRead?.deref()===data &&
      ((table===data.pricing.pricing.effectiveMids && anchored===table) ||
        isReconciledFromAnchoredEffectiveTable(anchored,table)) &&
      !!this.source && sameSource(this.source,table.source);
  }
  /** Digest of the pointer this store already consumed (not a second read by filename). */
  restoredNativePointerSha256():string|null {
    return this.readPointerSha256;
  }
  restoredWriterSegments():readonly WriterSegment[]{return this.readPointerSha256?this.writerHistory:[];}
  /** Explicit new logical round: retire the old pointer before any warmup.
   * A failed fresh startup must not resume an older round on the next launch. */
  async beginFreshRound(): Promise<string | null> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.privatePath(this.directory, true);
    const previous = await this.exists("current.bin") ? "current.bin" : await this.exists("latest.bin") ? "latest.bin" : null;
    const archived = previous ? this.file("previous-" + randomUUID() + ".bin") : null;
    if (previous && archived) await copyFile(this.file(previous), archived);
    // Atomic tombstone prevents resuming any older round after a failed startup.
    await this.commit(null); this.source = null;
    return archived;
  }
  /** Initial baseline ONLY. Repeated calls fail instead of copying the table. */
  async write(data: LivePricingContinuation): Promise<void> {
    assert(this.pointer === null && data.version === 1 && data.identity === this.identity && data.pricing.pricing.effectiveMids?.complete,
      "only complete compatible pricing can be checkpointed");
    if (await this.exists("current.bin")) assert((await this.decode("current.bin")).value.pointer === null,
      "full baseline already exists; append native deltas instead");
    else assert(!await this.exists("latest.bin"), "existing baseline must be restored, not overwritten");
    const payload = serialize(historicalBaselineData(data));
    const file = "baseline-" + randomUUID() + ".bin";
    await this.atomic(file, payload);
    await this.commit({ version: 2, identity: this.identity,
      baseline: { file, digest: sha(payload), identity: data.identity }, head: null });
    this.source = data.pricing.pricing.effectiveMids!.source;
  }
  /** Existing historical CLI baseline: copy already serialized bytes using the
   * filesystem, without exporting/duplicating the live price table. The small
   * envelope carries current auxiliary state and the exact original checksum. */
  async seedHistorical(file: string, digest: string, state: Omit<LivePricingContinuation, "pricing">,
    source: EffectiveMidSnapshot["source"]): Promise<void> {
    assert(this.pointer === null && state.identity === this.identity && /^[a-f0-9]{64}$/.test(digest), "invalid historical seed");
    if (await this.exists("current.bin")) assert((await this.decode("current.bin")).value.pointer === null, "baseline already exists");
    await mkdir(this.directory, { recursive: true, mode: 0o700 }); await this.privatePath(this.directory, true);
    const name = "historical-" + randomUUID() + ".bin";
    await copyFile(file, this.file(name));
    await this.privatePath(this.file(name), false);
    const hasher = createHash("sha256");
    for await (const bytes of createReadStream(this.file(name))) hasher.update(bytes);
    assert(hasher.digest("hex") === digest, "historical seed changed while copying");
    const handle = await open(this.file(name), "r");
    try { await handle.sync(); } finally { await handle.close(); }
    const envelope = serialize(state), seed = "seed-" + randomUUID() + ".bin";
    await this.atomic(seed, envelope);
    await this.commit({ version: 2, identity: this.identity, head: null,
      baseline: { file: seed, digest: sha(envelope), identity: this.identity, historical: { file: name, digest } } });
    this.source = source;
  }
  async append(delta: LiveContinuationDelta): Promise<number> {
    assert(this.pointer && this.source && delta.version === 2 && sameSource(delta.previous, this.source),
      "continuation delta does not follow committed source");
    assert(delta.source.number >= this.source.number && delta.source.generation >= this.source.generation &&
      (delta.source.number !== this.source.number || delta.source.hash === this.source.hash) &&
      (delta.effective ? sameSource(delta.effective.source, delta.source) : sameSource(delta.source, this.source)),
    "continuation source changed without a valid pricing delta");
    const pointer = this.pointer;
    const sequence = (pointer.head?.sequence ?? 0) + 1;
    const payload = serialize(historicalBaselineData({ version: 2, identity: this.identity, sequence,
      baseline: sha(JSON.stringify(pointer.baseline)), previous: pointer.head, delta }));
    const digest = sha(payload), file = `delta-${sequence}-${digest}.bin`;
    await this.atomic(file, payload);
    await this.commit({ ...pointer, identity: this.identity, head: { file, digest, sequence } });
    this.source = delta.source;
    return payload.length;
  }
}

/** Startup-only reconstruction. Mutates exclusively decoded data; never clones
 * a full row map per delta and never supplies persisted execution authority. */
class ContinuationReplay {
  private effective: EffectiveMidSnapshot;
  private readonly rows;
  private readonly byToken: Map<string, EffectiveAmountReference>;
  private readonly byRow: Map<string, EffectiveAmountReference>;
  private readonly poolOrigins: Map<string, [import("./blockscan-effective-mid.js").EffectiveMidRow, EffectiveAmountReference]>;
  private readonly disabled;
  private readonly startup;
  private readonly routes;
  private readonly pools;
  private readonly headers;
  private readonly samples;
  constructor(private readonly base: LivePricingContinuation) {
    this.effective = base.pricing.pricing.effectiveMids!;
    this.rows = this.effective.rows as Map<string, import("./blockscan-effective-mid.js").EffectiveMidRow>;
    const lineage = base.pricing.lineage;
    this.byToken = new Map(lineage.byToken.map(([key, id]) => [key, lineage.references[id]!]));
    this.byRow = new Map(lineage.byRow.map(([key, id]) => [key, lineage.references[id]!]));
    this.poolOrigins = new Map();
    for (const [key, row, id] of lineage.poolOrigins ?? []) {
      const ref = lineage.references[id];
      if (ref) this.poolOrigins.set(key, [row, ref]);
    }
    for (const [key, row] of this.rows) {
      const ref = this.byRow.get(key);
      if (row.status === "quoted" && ref) this.poolOrigins.set(key, [row, ref]);
    }
    this.disabled = new Set(base.pricing.disabledInstances);
    this.startup = new Map(base.startup.rows);
    this.routes = new Set(base.simRejects.routes); this.pools = new Set(base.simRejects.pools);
    this.headers = new Map(base.amounts.headers.map(h => [h.number, h]));
    this.samples = new Map(base.amounts.samples.map(s => [s.source.number, s]));
  }
  apply(delta: LiveContinuationDelta): void {
    assert(delta.version === 2 && sameSource(delta.previous, this.effective.source) &&
      delta.source.number >= delta.previous.number && delta.source.generation >= delta.previous.generation &&
      (delta.source.number !== delta.previous.number || delta.source.hash === delta.previous.hash), "invalid continuation source chain");
    if (delta.effective) {
      const edit = delta.effective;
      assert(sameSource(edit.source, delta.source), "effective delta source mismatch");
      for (const key of edit.removals) { this.rows.delete(key); this.byRow.delete(key); this.poolOrigins.delete(key); }
      for (const key of edit.dirtyUnfunded ?? []) this.poolOrigins.delete(key);
      for (const [key, row, reference] of edit.updates) {
        assert(key === row.edgeId, "invalid continuation row identity");
        this.rows.set(key, row);
        if (reference) this.byRow.set(key, reference); else this.byRow.delete(key);
        if (row.status === "quoted" && reference) this.poolOrigins.set(key, [row, reference]);
        else if (row.status !== "missing-valuation") this.poolOrigins.delete(key);
      }
      for (const key of edit.tokenRemovals) this.byToken.delete(key);
      for (const [key, ref] of edit.tokenUpdates) this.byToken.set(key, ref);
      const nextEntryTokens = edit.entryTokens ?? this.effective.entryTokens;
      this.effective = { source: edit.source, maxInputPathHops: edit.maxInputPathHops,
        ...(nextEntryTokens?.length ? { entryTokens: nextEntryTokens } : {}),
        reference: edit.reference, referenceWethInput: edit.referenceWethInput,
        wallMs: edit.wallMs, complete: true, rows: this.rows };
    } else assert(sameSource(delta.source, delta.previous), "missing effective delta");
    for (const id of delta.reopenedDisabled ?? []) this.disabled.delete(id);
    for (const id of delta.disabled) this.disabled.add(id);
    if (delta.startup.reset) this.startup.clear();
    for (const [id, row] of delta.startup.rows) this.startup.set(id, row);
    if (delta.simRejects.reset) { this.routes.clear(); this.pools.clear(); }
    for (const id of delta.simRejects.routes) this.routes.add(id);
    for (const id of delta.simRejects.pools) this.pools.add(id);
    if (delta.amounts.reset) { this.headers.clear(); this.samples.clear(); }
    for (const id of delta.amounts.removedHeaders) this.headers.delete(id);
    for (const id of delta.amounts.removedSamples) this.samples.delete(id);
    for (const row of delta.amounts.headers) { this.headers.delete(row.number); this.headers.set(row.number, row); }
    for (const row of delta.amounts.samples) { this.samples.delete(row.source.number); this.samples.set(row.source.number, row); }
  }
  finish(): LivePricingContinuation {
    const references: EffectiveAmountReference[] = [], ids = new Map<EffectiveAmountReference, number>();
    const id = (ref: EffectiveAmountReference) => {
      let found = ids.get(ref);
      if (found === undefined) { found = references.length; ids.set(ref, found); references.push(ref); }
      return found;
    };
    const poolOrigins = [...this.poolOrigins]
      .filter(([key]) => this.rows.get(key)?.status === "missing-valuation")
      .map(([key, [row, ref]]) => [key, row, id(ref)] as const);
    const at = this.effective.source, previous = this.base.pricing.pricing;
    return { ...this.base, pricing: { ...this.base.pricing,
      pricing: { ...previous, sourceBlock: at.number, sourceBlockHash: at.hash, generation: at.generation,
        graph: { ...previous.graph, sourceBlock: at.number, sourceBlockHash: at.hash, generation: at.generation },
        effectiveMids: this.effective },
      lineage: { version: 1, source: at, weth: this.base.pricing.lineage.weth, maxInputPathHops: this.effective.maxInputPathHops,
        ...(this.effective.entryTokens?.length ? { entryTokens: this.effective.entryTokens } : {}),
        references,
        byToken: [...this.byToken].map(([key, ref]) => [key, id(ref)]),
        byRow: [...this.byRow].map(([key, ref]) => [key, id(ref)]),
        ...(poolOrigins.length ? { poolOrigins } : {}) }, disabledInstances: [...this.disabled] },
      startup: { version: 1, rows: [...this.startup] },
      simRejects: { version: 1, routes: [...this.routes], pools: [...this.pools] },
      amounts: { version: 1, headers: [...this.headers.values()], samples: [...this.samples.values()] } };
  }
}

/** Shared live/CLI lifecycle adapter. Native publication edits and auxiliary
 * writes are captured synchronously; bounded serial I/O retains no full-table
 * snapshots after the one-time baseline. Failure is visible and stops saving,
 * never falls back to a full export or skips a record. */
export class LivePricingContinuationWriter {
  private previous: BlockScanStateSnapshot | null = null;
  private raw: BlockScanStateSnapshot | null = null;
  private pending = Promise.resolve();
  private queued = 0;
  private failure: unknown;
  constructor(private readonly input: {
    store: LivePricingContinuationStore; coordinator: StrictCurrentRuntimeCoordinator;
    amounts: BlockScanAmountReference; startup: Pick<StartupExecutionPreflight, "exportContinuation" | "takeContinuationDelta">;
    simRejects: BlockScanSimRejectCache; restored?: boolean;
    onEvent: (event: Record<string, unknown>) => void;
  }) {
    if (input.restored) {
      const current = input.coordinator.continuationPricing();
      this.previous = current.pricing; this.raw = current.raw;
      assert(this.previous?.effectiveMids?.complete && this.raw, "restored journal requires installed pricing");
      input.amounts.startContinuationTracking();
    }
  }
  private hotPassActive = false;
  private deferredPricing: BlockScanStateSnapshot | null = null;
  setHotPassActive(active: boolean): void {
    this.hotPassActive = active;
  }
  capture(options?: { readonly fromHotRecordPricing?: boolean }): void {
    if (this.failure) return;
    try {
      const start = performance.now();
      const { raw, pricing } = this.input.coordinator.continuationPricing();
      if (!raw || !pricing?.effectiveMids?.complete) return;
      if (options?.fromHotRecordPricing && this.hotPassActive && this.previous !== null) {
        if (this.deferredPricing === null || this.deferredPricing === pricing) {
          this.deferredPricing = pricing;
          return;
        }
      }
      this.deferredPricing = null;
      assert(this.raw === null || this.raw === raw, "continuation raw basis changed; journal stopped");
      // Keep at most a few small edits in flight. A slow/broken disk cannot
      // retain an unbounded chain of full pricing publications in memory.
      assert(this.queued < 8, "continuation storage backlog; journal stopped");
      const amounts = this.input.amounts.takeContinuationDelta();
      const startup = this.input.startup.takeContinuationDelta();
      const simRejects = this.input.simRejects.takeContinuationDelta();
      const disabled = this.input.coordinator.takeContinuationDisabled();
      const reopenedDisabled = this.input.coordinator.takeContinuationReopenedDisabled?.() ?? [];
      let write: () => Promise<unknown>, kind: string;
      if (!this.previous) {
        const baseline: LivePricingContinuation = { version: 1, identity: this.input.store.identity,
          pricing: this.input.coordinator.exportHistoricalBaseline(), amounts: this.input.amounts.exportHistoricalBaseline(),
          startup: this.input.startup.exportContinuation(), simRejects: this.input.simRejects.exportContinuation() };
        write = () => this.input.store.write(baseline); kind = "baseline";
      } else {
        const effective = pricing === this.previous ? null : exportEffectiveMidReplayDelta(pricing.effectiveMids, this.previous.effectiveMids!);
        if (!effective && !disabled.length && !reopenedDisabled.length && !startup.reset && !startup.rows.length && !simRejects.reset &&
          !simRejects.routes.length && !simRejects.pools.length && !amounts.reset && !amounts.headers.length &&
          !amounts.samples.length && !amounts.removedHeaders.length && !amounts.removedSamples.length) return;
        const delta: LiveContinuationDelta = { version: 2, previous: this.previous.effectiveMids!.source,
          source: pricing.effectiveMids.source, effective, disabled,
          ...(reopenedDisabled.length ? { reopenedDisabled } : {}),
          amounts, startup, simRejects };
        write = () => this.input.store.append(delta); kind = "delta";
      }
      this.raw = raw; this.previous = pricing;
      const sourceBlock = pricing.sourceBlock, captureMs = performance.now() - start;
      this.queued++;
      this.pending = this.pending.then(async () => {
        if (this.failure) return;
        const start = performance.now();
        const bytes = await write();
        this.input.onEvent({ phase: "saved", kind, sourceBlock, captureMs, wallMs: performance.now() - start,
          ...(typeof bytes === "number" ? { bytes } : {}) });
      }).catch(error => this.fail(error)).finally(() => { this.queued--; });
    } catch (error) { this.fail(error); }
  }
  private fail(error: unknown) {
    if (this.failure) return;
    this.failure = error;
    this.input.amounts.stopContinuationTracking();
    this.input.onEvent({ phase: "save-failed", previousCompleteCommitRetained: true,
      reason: String(error).replace(/https?:\/\/[^\s"'`]+/g, "[REDACTED_RPC]") });
  }
  async flush(): Promise<void> {
    if (this.deferredPricing !== null) {
      this.hotPassActive = false;
      this.capture();
    }
    await this.pending;
    if (this.failure) throw this.failure;
  }
}

/** A sealed pointer is compared before and after both reads of the immutable source journal. */
export function liveContinuationPointer(directory: string): {identity:string;digest:string} {
  const bytes=readFileSync(join(directory,"current.bin"));
  const digest=sha(bytes.subarray(65));
  assert(bytes[64]===10 && bytes.subarray(0,64).toString()===digest,"invalid parent pointer checksum");
  const p=deserialize(bytes.subarray(65));
  assert(p.version===2 && p.pointer?.version===2 && /^[a-f0-9]{64}$/.test(p.pointer.identity),"invalid subset parent pointer");
  return {identity:p.pointer.identity,digest:sha(bytes)};
}

/** Reconcile one live Family selection within one sealed Ready, in either direction. */
export async function reconcileLiveContinuationFamilies(input: {
  parent: LivePricingContinuation;
  identity: string;
  liveFamilies: readonly string[];
  priorFamilies: readonly string[];
  owner: (edge:TokenEdge)=>string | undefined;
  rawGraph: VerifiedGraphView;
  graph: VerifiedGraphView;
  weth: string;
  prepareRaw: (previous: BlockScanStateSnapshot, graph: VerifiedGraphView) => Promise<BlockScanStateSnapshot>;
  rebuild: (raw: BlockScanStateSnapshot, previous: EffectiveMidSnapshot,
    touched: ReadonlySet<string>, disabled: ReadonlySet<string>) => Promise<EffectiveMidSnapshot>;
}): Promise<LivePricingContinuation> {
  const { parent, graph, rawGraph } = input;
  const allowed = new Set(input.liveFamilies), priorFamilies = new Set(input.priorFamilies);
  assert(allowed.size > 0 && allowed.size === input.liveFamilies.length &&
    priorFamilies.size > 0 && priorFamilies.size === input.priorFamilies.length, "invalid live Family selection");
  const prior = parent.pricing.pricing, raw = parent.pricing.raw, effective = prior.effectiveMids;
  assert(effective?.complete && graph.sourceBlock === prior.sourceBlock && graph.sourceBlockHash === prior.sourceBlockHash &&
    graph.generation === prior.generation && rawGraph.generation === raw.generation &&
    rawGraph.sourceBlock === raw.sourceBlock && rawGraph.sourceBlockHash === raw.sourceBlockHash, "selection anchors differ");
  const keys = new Set(graph.edges.map(blockScanEdgeKey));
  assert.equal(keys.size, graph.edges.length, "duplicate selected edge");
  for (const [before, after] of [[prior.graph, graph], [raw.graph, rawGraph]] as const) {
    const oldEdges = new Map(before.edges.map(edge => [blockScanEdgeKey(edge), edge]));
    const nextEdges = new Map(after.edges.map(edge => [blockScanEdgeKey(edge), edge]));
    assert.equal(nextEdges.size, after.edges.length, "duplicate selected edge");
    for (const edge of before.edges) {
      const family = input.owner(edge);
      assert(family && priorFamilies.has(family), "unbound parent edge owner");
      if (allowed.has(family)) assert.deepEqual(nextEdges.get(blockScanEdgeKey(edge)), edge, "retained edge metadata changed");
    }
    for (const edge of after.edges) {
      const family = input.owner(edge), old = oldEdges.get(blockScanEdgeKey(edge));
      assert(family && allowed.has(family), "unbound selected edge owner");
      if (old) assert.deepEqual(edge, old, "retained edge metadata changed");
      else assert(!priorFamilies.has(family), "retained Family changed its Ready edge set");
    }
  }
  restoreEffectiveMidReplayState(effective, parent.pricing.lineage, prior.graph.edges, input.weth);
  // The same raw reconciliation runs for add/remove/mixed/no-op selections.
  // Its production session reads only new Ready instances at the old raw anchor.
  const rawPricing = await input.prepareRaw(raw, rawGraph);
  assert(rawPricing.graph === rawGraph && rawPricing.sourceBlock === raw.sourceBlock &&
    rawPricing.sourceBlockHash === raw.sourceBlockHash && rawPricing.generation === raw.generation,
    "reconciled raw pricing source or graph differs");
  const owners = rawPricing.pricingFamilyIdByEdgeKey!, states = rawPricing.pricingStateKeyByEdgeKey!;
  const pricedKeys = new Set(graph.edges.filter(edge => scannerConsumesEdge(edge) || states.has(blockScanEdgeKey(edge))).map(blockScanEdgeKey));
  for (const key of pricedKeys) {
    assert(states.has(key) && owners.has(key), "selected Ready pricing metadata is missing");
    if (effective.rows.has(key)) {
      assert.equal(states.get(key), prior.pricingStateKeyByEdgeKey?.get(key), "retained state key changed");
      assert.equal(owners.get(key), prior.pricingFamilyIdByEdgeKey?.get(key), "retained pricing owner changed");
    }
  }
  const affected = new Set<string>();
  const affectedRows = new Set<string>();
  for (const [key, ref] of parent.pricing.lineage.byRow) {
    if (keys.has(key) && parent.pricing.lineage.references[ref]!.path.some(step => !keys.has(step.edgeId))) {
      const state = states.get(key); assert(state, "retained effective row lost its state key"); affected.add(state.toLowerCase()); affectedRows.add(key);
    }
  }
  const groups = new Map(graph.edges.map(edge => [JSON.stringify([owners.get(blockScanEdgeKey(edge)),edgeInstanceKey(edge)]),true]));
  const disabledInstances = parent.pricing.disabledInstances.filter(key => groups.has(key));
  const disabledGroups = new Set(disabledInstances);
  const pool = (edge: TokenEdge) => edge.instanceKey ?? JSON.stringify([edge.adapterId,edge.target.toLowerCase(),edge.poolId?.toLowerCase() ?? null]);
  const selectedPools = new Set(graph.edges.map(pool));
  const pools = parent.simRejects.pools.filter(id => selectedPools.has(id)), rejected = new Set(pools);
  const rows = parent.startup.rows.filter(([id,entry]) => keys.has(id) &&
    Array.isArray(entry.observation.prefixEdges) && entry.observation.prefixEdges.every(edge => keys.has(edge)));
  // A bare previous final-sim pool key cannot prove which prefix established it.
  // Carry a retained denial only if the normal target-revert policy independently
  // derives it from a surviving observation. Otherwise refuse the migration.
  const provedDenials = new BlockScanSimRejectCache();
  applyStartupTargetFilters({enabled:true,edges:graph.edges,rows:rows.map(([,entry])=>entry.observation),
    cache:provedDenials,record:()=>{}});
  const provedPools = new Set(provedDenials.exportContinuation().pools);
  assert(pools.every(key=>provedPools.has(key)), "retained pool denial lacks surviving prefix evidence");
  const group = (edge: TokenEdge) => JSON.stringify([owners.get(blockScanEdgeKey(edge)),edgeInstanceKey(edge)]);
  // An automatic all-directions failure is amount-dependent. Recheck the entire retained
  // instance if a prefix disappeared, or its tombstone no longer carries the original prefix.
  // An explicit attributed pool revert stays binding independently of this auto policy.
  const recheck = new Set<string>();
  for (const edge of graph.edges) {
    const id = blockScanEdgeKey(edge), key = group(edge);
    if (disabledGroups.has(key) && !rejected.has(pool(edge)) &&
        (affectedRows.has(id) || effective.rows.get(id)?.status === "disabled-for-run")) recheck.add(key);
  }
  const disabled = new Set<string>();
  for (const edge of graph.edges) {
    const id = blockScanEdgeKey(edge), key = group(edge);
    if (rejected.has(pool(edge)) || (disabledGroups.has(key) && !recheck.has(key))) disabled.add(id);
    else if (recheck.has(key)) {
      const state = states.get(id); assert(state, "automatic exclusion lost its state key");
      affected.add(state.toLowerCase());
    }
  }
  const next = await input.rebuild(rawPricing, effective, affected, disabled);
  assert(sameSource(next.source, effective.source), "selected effective source changed");
  assert(next.complete && next.rows.size === pricedKeys.size && [...next.rows.keys()].every(key => pricedKeys.has(key)), "incomplete selected price table");
  // Apply the producer's positive-input, all-directions failure rule to the new evidence.
  // In particular, missing valuation cannot keep an old automatic exclusion alive.
  const perBlock = new Set(rawPricing.perBlockRefreshStateKeys);
  for (const edge of graph.edges) {
    const key = group(edge);
    if (!recheck.has(key)) continue;
    const id = blockScanEdgeKey(edge), row = next.rows.get(id), state = states.get(id);
    const failed = row && row.amountIn !== null && row.amountIn > 0n &&
      (row.status === "quote-failed" || row.status === "unsupported" || row.status === "no-output") &&
      (state === undefined || !perBlock.has(state));
    if (!failed) disabledGroups.delete(key);
  }
  const lineage = exportEffectiveMidReplayState(next);
  restoreEffectiveMidReplayState(next,lineage,graph.edges,input.weth);
  const pricing = { ...rawPricing, generation: prior.generation, sourceBlock: prior.sourceBlock, sourceBlockHash: prior.sourceBlockHash,
    graph, effectiveMids: next };
  console.log("[searcher/live-family-reconcile] " + JSON.stringify({ source: next.source, parentRows: effective.rows.size,
    liveRows: next.rows.size, addedFamilies: input.liveFamilies.filter(id => !priorFamilies.has(id)),
    removedFamilies: input.priorFamilies.filter(id => !allowed.has(id)), invalidatedStateKeys: affected.size, recheckedAutoExclusions: recheck.size, families: input.liveFamilies, startupObservations: rows.length }));
  return { version: 1, identity: input.identity, amounts: parent.amounts,
    pricing: { version: 1, raw: rawPricing, pricing, lineage, disabledInstances: [...disabledGroups] }, startup: {version:1,rows},
    simRejects: { version:1, pools, routes: parent.simRejects.routes } };
}

/** Existing callers keep the same entry point; there is only one reconciliation flow. */
export const projectLiveContinuationSubset = reconcileLiveContinuationFamilies;

/** Reconcile startup observations and simulation-reject caches across a Ready update:
 * retain startup observations only when target + all prefix steps remain bound,
 * drop stale pools removed from Ready and reopen any pool touched by unbound edges. */
export function reconcileContinuationAuxiliaryToReady(input: {
  readonly startup: StartupContinuationState;
  readonly simRejects: SimRejectContinuation;
  readonly nextEdges: readonly TokenEdge[];
  readonly retainedBoundEdgeIds: ReadonlySet<string>;
  readonly unboundEdgeIds: ReadonlySet<string>;
}): {
  readonly startup: StartupContinuationState;
  readonly simRejects: SimRejectContinuation;
  readonly removedSimRejectPools: number;
} {
  const poolKey = (edge: TokenEdge) =>
    edge.instanceKey ?? JSON.stringify([edge.adapterId, edge.target.toLowerCase(), edge.poolId?.toLowerCase() ?? null]);
  const survivingPools = new Set(input.nextEdges.map(poolKey));
  const unboundPools = new Set(
    input.nextEdges.filter(edge => input.unboundEdgeIds.has(blockScanEdgeKey(edge))).map(poolKey),
  );
  const rows = input.startup.rows.filter(([id, entry]) =>
    input.retainedBoundEdgeIds.has(id) &&
    Array.isArray(entry.observation.prefixEdges) &&
    entry.observation.prefixEdges.every(step => typeof step === "string" && input.retainedBoundEdgeIds.has(step)),
  );
  const pools = input.simRejects.pools.filter(id => survivingPools.has(id) && !unboundPools.has(id));
  return {
    startup: { version: 1, rows },
    simRejects: { version: 1, routes: [], pools },
    removedSimRejectPools: input.simRejects.pools.length - pools.length,
  };
}
