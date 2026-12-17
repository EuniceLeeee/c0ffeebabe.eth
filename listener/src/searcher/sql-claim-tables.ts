import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { getAddress } from "ethers";
import type { SelectorTxCensusEntry } from "./sql-incremental-window-cli.js";
import type { SqlExtraPoolTouch } from "./strict-production-runtime-session.js";
import {
  computeTouchedEngineFingerprint,
  familyTouchedScopeForSelector,
} from "./venues/production-pool-log-scopes.js";

export const CLAIM_INSTANCES_FORMAT = "sql-live-claims/v1" as const;
export const CLAIM_BINDINGS_FORMAT = "claim-bindings/v1" as const;
export const CLAIM_TOUCH_BINDINGS_FORMAT = "claim-touch-bindings/v2" as const;
export const CLAIM_TOUCH_BINDINGS_SCHEMA_VERSION = 2 as const;
export const CLAIM_TOUCH_BINDINGS_SEMANTICS = "per-family-declarative-v2" as const;
export const DEFAULT_MAX_CLAIM_WITNESSES = 4;

const HEX_DIGEST_RE = /^[a-f0-9]{64}$/;
const WORD_HEX_RE = /^0x[a-f0-9]{64}$/;
const ADDR_HEX_RE = /^0x[a-f0-9]{40}$/;
const SEL_HEX_RE = /^0x[a-f0-9]{8}$/;
const HEX_BYTES_RE = /^0x(?:[a-f0-9]{2})*$/;
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const TRACE_PATH_RE = /^(?:|(?:0|[1-9]\d*)(?:,(?:0|[1-9]\d*))*)$/;
const UINT_DEC_RE = /^(?:0|[1-9]\d*)$/;
const POS_UINT_DEC_RE = /^[1-9]\d*$/;

const sha256Hex = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

function normalizeAddress(raw: unknown, label: string, allowZero = false): string {
  assert(typeof raw === "string" && raw.length > 0, `invalid ${label}`);
  const low = getAddress(raw).toLowerCase();
  if (!allowZero) assert(low !== ZERO_ADDR, `${label} cannot be zero address`);
  return low;
}

export interface ClaimInstanceCoordinates {
  readonly chainId: 1;
  readonly selector: string;
  readonly target: string;
  readonly poolNamespace: string | null;
  readonly poolId: string | null;
  readonly tokenOut: string;
}

export function claimInstanceKey(coords: ClaimInstanceCoordinates): string {
  assert.equal(coords.chainId, 1, "claim instance chainId must be 1");
  const selector = String(coords.selector).toLowerCase();
  assert(SEL_HEX_RE.test(selector), `invalid claim selector: ${selector}`);
  const target = normalizeAddress(coords.target, "claim target", false);
  const tokenOut = normalizeAddress(coords.tokenOut, "claim tokenOut", true);
  const poolNamespace = coords.poolNamespace ?? null;
  assert(
    poolNamespace === null || (typeof poolNamespace === "string" && poolNamespace.trim().length > 0),
    "invalid claim poolNamespace",
  );
  const poolId = coords.poolId === null ? null : String(coords.poolId).toLowerCase();
  assert(poolId === null || WORD_HEX_RE.test(poolId), `invalid claim poolId: ${String(poolId)}`);
  const payload = JSON.stringify([coords.chainId, selector, target, poolNamespace, poolId, tokenOut]);
  return `claim-edge:v1:${sha256Hex(payload)}`;
}

export interface ClaimWitnessRecord {
  readonly blockNumber: number;
  readonly blockHash: string;
  readonly txHash: string;
  readonly transactionIndex: number;
  readonly traceAddress: string;
  readonly calldata: string;
  readonly recipient: string;
  readonly amountOutRaw: string;
  readonly netClaimRaw: string;
  readonly prepaidInRaw: string;
}

export interface RawClaimObservationRow {
  readonly chainId: 1;
  readonly selector: string;
  readonly target: string;
  readonly poolNamespace: string | null;
  readonly poolId: string | null;
  readonly tokenOut: string;
  readonly blockNumber: number;
  readonly blockHash: string;
  readonly txHash: string;
  readonly transactionIndex: number;
  readonly traceAddress: string;
  readonly calldata: string;
  readonly recipient: string;
  readonly amountOutRaw: string;
  readonly netClaimRaw: string;
  readonly prepaidInRaw: string;
}

export interface ClaimInstanceRow {
  readonly claimInstanceKey: string;
  readonly familyId: string;
  readonly chainId: 1;
  readonly selector: string;
  readonly target: string;
  readonly poolNamespace: string | null;
  readonly poolId: string | null;
  readonly tokenOut: string;
  readonly observations: number;
  readonly witnesses: readonly ClaimWitnessRecord[];
}

export interface ClaimManifestDocument {
  readonly format: typeof CLAIM_INSTANCES_FORMAT;
  readonly chainId: 1;
  readonly claimFile: string;
  readonly claimSha256: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly cutoffHash: string;
  readonly rows: number;
  readonly selectors: readonly string[];
  readonly claimCensus?: Readonly<Record<string, SelectorTxCensusEntry>>;
}

export interface ClaimBindingEntry {
  readonly claimInstanceKey: string;
  readonly selector: string;
  readonly target: string;
  readonly tokenOut: string;
  readonly programKey: string;
  readonly programId: string;
  readonly programHash: string;
  readonly sideKey: string;
  readonly otherTokens: readonly string[];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly actionGroupKey: string;
  readonly anchorBlockHash: string;
  readonly templateCodeHash?: string;
}

export interface ClaimBindingStoreDocument {
  readonly format: typeof CLAIM_BINDINGS_FORMAT;
  readonly chainId: 1;
  readonly anchorBlock: number;
  readonly anchorBlockHash: string;
  readonly sourceClaimsSha256: string;
  readonly entries: Readonly<Record<string, ClaimBindingEntry>>;
}

export interface ClaimTouchBindingsHeader {
  readonly format: typeof CLAIM_TOUCH_BINDINGS_FORMAT;
  readonly schemaVersion: typeof CLAIM_TOUCH_BINDINGS_SCHEMA_VERSION;
  readonly bindingSemantics: typeof CLAIM_TOUCH_BINDINGS_SEMANTICS;
  readonly engineFingerprint: string;
  readonly touchedDigestBySelector: Readonly<Record<string, string>>;
  readonly chainId?: number;
  readonly anchorBlockHash?: string;
  readonly sourceClaimsSha256: string;
  readonly sourceClaimBindingsSha256: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly rowCount: number;
  readonly boundClaimCount: number;
  readonly quarantinedClaimCount: number;
  readonly totalExtraTouches: number;
  readonly totalExtraResourceKeys: number;
}

export interface ClaimTouchBindingRow {
  readonly v?: typeof CLAIM_TOUCH_BINDINGS_SCHEMA_VERSION;
  readonly claimInstanceKey: string;
  readonly selector: string;
  readonly target: string;
  readonly tokenOut: string;
  readonly actionGroupKey: string;
  readonly touches: readonly SqlExtraPoolTouch[];
  readonly resourceKeys: readonly string[];
  readonly quarantined: boolean;
  readonly silentExternalTargets?: readonly string[];
}

export interface LoadedClaimTouchBindingsTable {
  readonly header: ClaimTouchBindingsHeader;
  readonly sha256: string;
  readonly rowsByKey: ReadonlyMap<string, ClaimTouchBindingRow>;
  readonly touchesByKey: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  readonly resourceKeysByKey: ReadonlyMap<string, readonly string[]>;
  readonly quarantinedKeys: ReadonlySet<string>;
}

export function claimObservationUniqueKey(obs: Pick<
  RawClaimObservationRow,
  "chainId" | "blockHash" | "txHash" | "traceAddress" | "tokenOut"
>): string {
  return `${obs.chainId}:${obs.blockHash.toLowerCase()}:${obs.txHash.toLowerCase()}:${obs.traceAddress}:${obs.tokenOut.toLowerCase()}`;
}

export function compareClaimWitnessPriority(a: ClaimWitnessRecord, b: ClaimWitnessRecord): number {
  // 1. Pure grab frames (prepaidIn === 0) strictly ahead of mixed prepaid frames.
  const aZeroPrepaid = a.prepaidInRaw === "0" ? 0 : 1;
  const bZeroPrepaid = b.prepaidInRaw === "0" ? 0 : 1;
  if (aZeroPrepaid !== bZeroPrepaid) return aZeroPrepaid - bZeroPrepaid;

  // 2. Non-dust netClaim (> 1 wei) ahead of 1-wei dust frames.
  const aNonDust = BigInt(a.netClaimRaw) > 1n ? 0 : 1;
  const bNonDust = BigInt(b.netClaimRaw) > 1n ? 0 : 1;
  if (aNonDust !== bNonDust) return aNonDust - bNonDust;

  // 3. Most recent canonical block / txIndex first, then deterministic tie-breakers.
  if (a.blockNumber !== b.blockNumber) return b.blockNumber - a.blockNumber;
  if (a.transactionIndex !== b.transactionIndex) return b.transactionIndex - a.transactionIndex;
  if (a.txHash !== b.txHash) return a.txHash < b.txHash ? -1 : 1;
  return a.traceAddress < b.traceAddress ? -1 : a.traceAddress > b.traceAddress ? 1 : 0;
}

export function rankClaimWitnesses(
  witnesses: readonly ClaimWitnessRecord[],
  maxCount = DEFAULT_MAX_CLAIM_WITNESSES,
): readonly ClaimWitnessRecord[] {
  const byId = new Map<string, ClaimWitnessRecord>();
  for (const w of witnesses) {
    const k = `${w.blockHash.toLowerCase()}:${w.txHash.toLowerCase()}:${w.traceAddress}`;
    if (!byId.has(k)) byId.set(k, w);
  }
  const sorted = [...byId.values()].sort(compareClaimWitnessPriority);
  return Object.freeze(sorted.slice(0, Math.max(1, maxCount)));
}

export function assertValidClaimWitness(
  w: unknown,
  selector: string,
  window?: { readonly fromBlock: number; readonly toBlock: number; readonly cutoffHash: string },
): asserts w is ClaimWitnessRecord {
  assert(w && typeof w === "object" && !Array.isArray(w), "invalid claim witness object");
  const rec = w as Record<string, unknown>;
  assert(Number.isSafeInteger(rec.blockNumber) && (rec.blockNumber as number) >= 0, "invalid witness blockNumber");
  assert(typeof rec.blockHash === "string" && WORD_HEX_RE.test(rec.blockHash), "invalid witness blockHash");
  assert(typeof rec.txHash === "string" && WORD_HEX_RE.test(rec.txHash), "invalid witness txHash");
  assert(
    Number.isSafeInteger(rec.transactionIndex) && (rec.transactionIndex as number) >= 0,
    "invalid witness transactionIndex",
  );
  assert(typeof rec.traceAddress === "string" && TRACE_PATH_RE.test(rec.traceAddress), "invalid witness traceAddress");
  assert(
    typeof rec.calldata === "string" &&
      HEX_BYTES_RE.test(rec.calldata) &&
      rec.calldata.length >= 10 &&
      rec.calldata.slice(0, 10) === selector,
    "invalid witness calldata or selector mismatch",
  );
  assert(
    typeof rec.recipient === "string" && ADDR_HEX_RE.test(rec.recipient) && rec.recipient !== ZERO_ADDR,
    "invalid witness recipient",
  );
  assert(typeof rec.amountOutRaw === "string" && POS_UINT_DEC_RE.test(rec.amountOutRaw), "invalid witness amountOutRaw");
  assert(typeof rec.netClaimRaw === "string" && POS_UINT_DEC_RE.test(rec.netClaimRaw), "invalid witness netClaimRaw");
  assert(typeof rec.prepaidInRaw === "string" && UINT_DEC_RE.test(rec.prepaidInRaw), "invalid witness prepaidInRaw");
  if (window) {
    const bn = rec.blockNumber as number;
    assert(bn >= window.fromBlock && bn <= window.toBlock, `claim witness block ${bn} outside ${window.fromBlock}..${window.toBlock}`);
    if (bn === window.toBlock) {
      assert.equal(rec.blockHash, window.cutoffHash, "claim witness blockHash differs from cutoffHash at toBlock");
    }
  }
}

export function assertValidClaimInstanceRow(
  raw: unknown,
  window?: { readonly fromBlock: number; readonly toBlock: number; readonly cutoffHash: string },
): asserts raw is ClaimInstanceRow {
  assert(raw && typeof raw === "object" && !Array.isArray(raw), "invalid claim instance row");
  const r = raw as Record<string, unknown>;
  assert(!Object.hasOwn(r, "tokenIn"), "claim instance row must NEVER contain tokenIn");
  assert.equal(r.chainId, 1, "claim instance row chainId must be 1");
  assert(typeof r.familyId === "string" && r.familyId.length > 0, "claim instance row missing familyId");
  assert(typeof r.selector === "string" && SEL_HEX_RE.test(r.selector), "claim instance row invalid selector");
  assert(typeof r.target === "string" && ADDR_HEX_RE.test(r.target) && r.target !== ZERO_ADDR, "claim instance row invalid target");
  assert(
    r.poolNamespace === null || (typeof r.poolNamespace === "string" && r.poolNamespace.length > 0),
    "claim instance row invalid poolNamespace",
  );
  assert(r.poolId === null || (typeof r.poolId === "string" && WORD_HEX_RE.test(r.poolId)), "claim instance row invalid poolId");
  assert(typeof r.tokenOut === "string" && ADDR_HEX_RE.test(r.tokenOut), "claim instance row invalid tokenOut");
  assert(Number.isSafeInteger(r.observations) && (r.observations as number) >= 1, "claim instance row invalid observations");
  assert(Array.isArray(r.witnesses) && r.witnesses.length >= 1, "claim instance row requires >= 1 witness");
  const expectedKey = claimInstanceKey({
    chainId: 1,
    selector: r.selector,
    target: r.target,
    poolNamespace: r.poolNamespace as string | null,
    poolId: r.poolId as string | null,
    tokenOut: r.tokenOut,
  });
  assert.equal(r.claimInstanceKey, expectedKey, "claim instance key mismatch");
  for (const w of r.witnesses) {
    assertValidClaimWitness(w, r.selector, window);
  }
}

/**
 * Idempotent observation merger keyed by `(chainId, blockHash, txHash, traceAddress, tokenOut)`.
 * Supports overlapping block reruns, same-height blockHash reorg eviction, rolling window
 * trimming (`fromBlock..toBlock`), and single-selector full-window replacement.
 */
export function mergeClaimObservations(input: {
  readonly priorObservations: readonly RawClaimObservationRow[];
  readonly deltaObservations: readonly RawClaimObservationRow[];
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly cutoffHash: string;
  readonly replacedSelectors?: ReadonlySet<string>;
  readonly replacementObservations?: readonly RawClaimObservationRow[];
  readonly activeSelectors?: ReadonlySet<string>;
}): readonly RawClaimObservationRow[] {
  const replaced = input.replacedSelectors ?? new Set<string>();
  const active = input.activeSelectors;
  const cutoffHashLow = input.cutoffHash.toLowerCase();

  // Track authoritative blockHash at any height seen in delta/replacement (for reorg eviction).
  const freshBlockHashByHeight = new Map<number, string>();
  freshBlockHashByHeight.set(input.toBlock, cutoffHashLow);
  for (const obs of input.deltaObservations) {
    freshBlockHashByHeight.set(obs.blockNumber, obs.blockHash.toLowerCase());
  }
  for (const obs of input.replacementObservations ?? []) {
    freshBlockHashByHeight.set(obs.blockNumber, obs.blockHash.toLowerCase());
  }

  const byKey = new Map<string, RawClaimObservationRow>();
  const ingest = (obs: RawClaimObservationRow, isPrior: boolean): void => {
    const sel = obs.selector.toLowerCase();
    if (active && !active.has(sel)) return;
    if (isPrior && replaced.has(sel)) return;
    if (obs.blockNumber < input.fromBlock || obs.blockNumber > input.toBlock) return;
    const bh = obs.blockHash.toLowerCase();
    const expectedHash = freshBlockHashByHeight.get(obs.blockNumber);
    if (expectedHash && expectedHash !== bh) return;

    const normalized: RawClaimObservationRow = Object.freeze({
      chainId: 1,
      selector: sel,
      target: obs.target.toLowerCase(),
      poolNamespace: obs.poolNamespace ?? null,
      poolId: obs.poolId === null ? null : obs.poolId.toLowerCase(),
      tokenOut: obs.tokenOut.toLowerCase(),
      blockNumber: obs.blockNumber,
      blockHash: bh,
      txHash: obs.txHash.toLowerCase(),
      transactionIndex: obs.transactionIndex,
      traceAddress: obs.traceAddress,
      calldata: obs.calldata.toLowerCase(),
      recipient: obs.recipient.toLowerCase(),
      amountOutRaw: obs.amountOutRaw,
      netClaimRaw: obs.netClaimRaw,
      prepaidInRaw: obs.prepaidInRaw,
    });
    const k = claimObservationUniqueKey(normalized);
    if (!byKey.has(k)) byKey.set(k, normalized);
  };

  for (const obs of input.priorObservations) ingest(obs, true);
  for (const obs of input.deltaObservations) ingest(obs, false);
  for (const obs of input.replacementObservations ?? []) ingest(obs, false);

  return Object.freeze(
    [...byKey.values()].sort((a, b) => {
      if (a.blockNumber !== b.blockNumber) return a.blockNumber - b.blockNumber;
      if (a.transactionIndex !== b.transactionIndex) return a.transactionIndex - b.transactionIndex;
      if (a.txHash !== b.txHash) return a.txHash < b.txHash ? -1 : 1;
      if (a.traceAddress !== b.traceAddress) return a.traceAddress < b.traceAddress ? -1 : 1;
      return a.tokenOut < b.tokenOut ? -1 : a.tokenOut > b.tokenOut ? 1 : 0;
    }),
  );
}

/**
 * Deterministic projection from deduplicated `RawClaimObservationRow[]` to sealed
 * `ClaimInstanceRow[]` (strictly sorted by `claimInstanceKey`, max 4 prioritized witnesses).
 */
export function buildClaimInstancesFromObservations(input: {
  readonly observations: readonly RawClaimObservationRow[];
  readonly familyIdBySelector: ReadonlyMap<string, string>;
  readonly maxWitnesses?: number;
}): readonly ClaimInstanceRow[] {
  const maxWitnesses = input.maxWitnesses ?? DEFAULT_MAX_CLAIM_WITNESSES;
  const groups = new Map<
    string,
    {
      readonly key: string;
      readonly familyId: string;
      readonly selector: string;
      readonly target: string;
      readonly poolNamespace: string | null;
      readonly poolId: string | null;
      readonly tokenOut: string;
      readonly witnesses: ClaimWitnessRecord[];
      readonly seenObs: Set<string>;
    }
  >();

  for (const obs of input.observations) {
    const selector = obs.selector.toLowerCase();
    const familyId = input.familyIdBySelector.get(selector);
    assert(familyId, `missing familyId for claim selector ${selector}`);
    const key = claimInstanceKey({
      chainId: 1,
      selector,
      target: obs.target,
      poolNamespace: obs.poolNamespace,
      poolId: obs.poolId,
      tokenOut: obs.tokenOut,
    });
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        familyId,
        selector,
        target: obs.target.toLowerCase(),
        poolNamespace: obs.poolNamespace ?? null,
        poolId: obs.poolId === null ? null : obs.poolId.toLowerCase(),
        tokenOut: obs.tokenOut.toLowerCase(),
        witnesses: [],
        seenObs: new Set(),
      };
      groups.set(key, g);
    }
    const obsKey = claimObservationUniqueKey(obs);
    if (g.seenObs.has(obsKey)) continue;
    g.seenObs.add(obsKey);
    g.witnesses.push(
      Object.freeze({
        blockNumber: obs.blockNumber,
        blockHash: obs.blockHash.toLowerCase(),
        txHash: obs.txHash.toLowerCase(),
        transactionIndex: obs.transactionIndex,
        traceAddress: obs.traceAddress,
        calldata: obs.calldata.toLowerCase(),
        recipient: obs.recipient.toLowerCase(),
        amountOutRaw: obs.amountOutRaw,
        netClaimRaw: obs.netClaimRaw,
        prepaidInRaw: obs.prepaidInRaw,
      }),
    );
  }

  const out: ClaimInstanceRow[] = [];
  for (const g of groups.values()) {
    out.push(
      Object.freeze({
        claimInstanceKey: g.key,
        familyId: g.familyId,
        chainId: 1,
        selector: g.selector,
        target: g.target,
        poolNamespace: g.poolNamespace,
        poolId: g.poolId,
        tokenOut: g.tokenOut,
        observations: g.seenObs.size,
        witnesses: rankClaimWitnesses(g.witnesses, maxWitnesses),
      }),
    );
  }
  out.sort((a, b) => (a.claimInstanceKey < b.claimInstanceKey ? -1 : a.claimInstanceKey > b.claimInstanceKey ? 1 : 0));
  return Object.freeze(out);
}

export async function writeClaimInstancesAndManifest(input: {
  readonly outDir: string;
  readonly instances: readonly ClaimInstanceRow[];
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly cutoffHash: string;
  readonly selectors: readonly string[];
  readonly claimCensus?: Readonly<Record<string, SelectorTxCensusEntry>>;
  readonly claimFileName?: string;
  readonly manifestFileName?: string;
}): Promise<{
  readonly claimPath: string;
  readonly manifestPath: string;
  readonly claimSha256: string;
  readonly manifestSha256: string;
  readonly manifest: ClaimManifestDocument;
}> {
  const claimFileName = input.claimFileName ?? "claim-instances.ndjson.gz";
  const manifestFileName = input.manifestFileName ?? "claim-manifest.json";
  await fsp.mkdir(input.outDir, { recursive: true, mode: 0o755 });

  const sorted = [...input.instances].sort((a, b) =>
    a.claimInstanceKey < b.claimInstanceKey ? -1 : a.claimInstanceKey > b.claimInstanceKey ? 1 : 0,
  );
  const window = { fromBlock: input.fromBlock, toBlock: input.toBlock, cutoffHash: input.cutoffHash.toLowerCase() };
  const lines: string[] = [];
  for (const row of sorted) {
    assertValidClaimInstanceRow(row, window);
    lines.push(JSON.stringify(row));
  }
  const ndjsonText = lines.length > 0 ? lines.join("\n") + "\n" : "";
  const gzBytes = zlib.gzipSync(Buffer.from(ndjsonText, "utf8"), { level: 9, mtime: 0 } as zlib.ZlibOptions);
  const claimSha256 = sha256Hex(gzBytes);

  const claimPath = path.join(input.outDir, claimFileName);
  const tmpClaim = `${claimPath}.tmp-${process.pid}-${randomUUID()}`;
  await fsp.writeFile(tmpClaim, gzBytes, { mode: 0o644 });
  await fsp.rename(tmpClaim, claimPath);

  const manifest: ClaimManifestDocument = Object.freeze({
    format: CLAIM_INSTANCES_FORMAT,
    chainId: 1,
    claimFile: claimFileName,
    claimSha256,
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
    cutoffHash: input.cutoffHash.toLowerCase(),
    rows: sorted.length,
    selectors: Object.freeze([...new Set(input.selectors.map((s) => s.toLowerCase()))].sort()),
    ...(input.claimCensus ? { claimCensus: input.claimCensus } : {}),
  });
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  const manifestSha256 = sha256Hex(manifestBytes);
  const manifestPath = path.join(input.outDir, manifestFileName);
  const tmpManifest = `${manifestPath}.tmp-${process.pid}-${randomUUID()}`;
  await fsp.writeFile(tmpManifest, manifestBytes, { mode: 0o644 });
  await fsp.rename(tmpManifest, manifestPath);

  return { claimPath, manifestPath, claimSha256, manifestSha256, manifest };
}

export async function writeRawClaimObservationsGz(
  filePath: string,
  observations: readonly RawClaimObservationRow[],
): Promise<string> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o755 });
  const text = observations.length > 0 ? observations.map((r) => JSON.stringify(r)).join("\n") + "\n" : "";
  const gz = zlib.gzipSync(Buffer.from(text, "utf8"), { level: 9, mtime: 0 } as zlib.ZlibOptions);
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  await fsp.writeFile(tmp, gz, { mode: 0o644 });
  await fsp.rename(tmp, filePath);
  return sha256Hex(gz);
}

export async function readRawClaimObservationsGz(filePath: string): Promise<readonly RawClaimObservationRow[]> {
  if (!fs.existsSync(filePath)) return [];
  const buf = zlib.gunzipSync(await fsp.readFile(filePath));
  const out: RawClaimObservationRow[] = [];
  for (let start = 0; start < buf.length; ) {
    const nl = buf.indexOf(10, start);
    const end = nl < 0 ? buf.length : nl;
    const line = buf.toString("utf8", start, end).trim();
    start = end + 1;
    if (!line) continue;
    out.push(JSON.parse(line) as RawClaimObservationRow);
  }
  return Object.freeze(out);
}

export async function loadSqlClaimInstances(
  manifestPath: string,
  options?: {
    readonly expectedManifestSha256?: string;
    readonly expectedClaimSha256?: string;
    readonly expectedWindow?: { readonly fromBlock: number; readonly toBlock: number; readonly cutoffHash: string };
  },
): Promise<{
  readonly manifest: ClaimManifestDocument;
  readonly manifestSha256: string;
  readonly instances: readonly ClaimInstanceRow[];
}> {
  const absManifest = path.resolve(manifestPath);
  const manifestBytes = await fsp.readFile(absManifest);
  const manifestSha256 = sha256Hex(manifestBytes);
  if (options?.expectedManifestSha256) {
    assert(HEX_DIGEST_RE.test(options.expectedManifestSha256), "invalid expected claim manifest sha256");
    assert.equal(manifestSha256, options.expectedManifestSha256, `claim manifest content differs: ${absManifest}`);
  }
  const raw = JSON.parse(manifestBytes.toString("utf8")) as Record<string, unknown>;
  assert.equal(raw.format, CLAIM_INSTANCES_FORMAT, "invalid claim manifest format");
  assert.equal(raw.chainId, 1, "claim manifest chainId must be 1");
  assert(typeof raw.claimFile === "string" && raw.claimFile.length > 0, "claim manifest missing claimFile");
  assert(typeof raw.claimSha256 === "string" && HEX_DIGEST_RE.test(raw.claimSha256), "claim manifest invalid claimSha256");
  assert(
    Number.isSafeInteger(raw.fromBlock) &&
      Number.isSafeInteger(raw.toBlock) &&
      (raw.fromBlock as number) >= 0 &&
      (raw.toBlock as number) >= (raw.fromBlock as number),
    "claim manifest invalid block window",
  );
  assert(typeof raw.cutoffHash === "string" && WORD_HEX_RE.test(raw.cutoffHash), "claim manifest invalid cutoffHash");
  assert(Number.isSafeInteger(raw.rows) && (raw.rows as number) >= 0, "claim manifest invalid rows");
  assert(Array.isArray(raw.selectors), "claim manifest missing selectors");

  const manifest = raw as unknown as ClaimManifestDocument;
  if (options?.expectedClaimSha256) {
    assert.equal(manifest.claimSha256, options.expectedClaimSha256, "sealed claimSha256 differs from claim manifest");
  }
  if (options?.expectedWindow) {
    assert.equal(manifest.fromBlock, options.expectedWindow.fromBlock, "SQL claim and swap fromBlock differ");
    assert.equal(manifest.toBlock, options.expectedWindow.toBlock, "SQL claim and swap toBlock differ");
    assert.equal(manifest.cutoffHash, options.expectedWindow.cutoffHash, "SQL claim and swap cutoffHash differ");
  }

  const claimPath = path.resolve(path.dirname(absManifest), manifest.claimFile);
  const gzBytes = await fsp.readFile(claimPath);
  assert.equal(sha256Hex(gzBytes), manifest.claimSha256, `claim instances file digest mismatch: ${claimPath}`);
  const plain =
    gzBytes.length >= 2 && gzBytes[0] === 0x1f && gzBytes[1] === 0x8b
      ? zlib.gunzipSync(gzBytes)
      : gzBytes;
  const instances: ClaimInstanceRow[] = [];
  const seenKeys = new Set<string>();
  const window = { fromBlock: manifest.fromBlock, toBlock: manifest.toBlock, cutoffHash: manifest.cutoffHash };
  for (let start = 0; start < plain.length; ) {
    const nl = plain.indexOf(10, start);
    const end = nl < 0 ? plain.length : nl;
    const line = plain.toString("utf8", start, end).trim();
    start = end + 1;
    if (!line) continue;
    const parsed = JSON.parse(line) as unknown;
    assertValidClaimInstanceRow(parsed, window);
    assert(!seenKeys.has(parsed.claimInstanceKey), `duplicate claimInstanceKey: ${parsed.claimInstanceKey}`);
    seenKeys.add(parsed.claimInstanceKey);
    instances.push(Object.freeze(parsed));
  }
  assert.equal(instances.length, manifest.rows, "claim instances row count differs from manifest");
  return Object.freeze({
    manifest: Object.freeze(manifest),
    manifestSha256,
    instances: Object.freeze(instances),
  });
}

export function writeClaimBindingStoreSync(
  filePath: string,
  doc: ClaimBindingStoreDocument,
): { readonly path: string; readonly sha256: string } {
  assert.equal(doc.format, CLAIM_BINDINGS_FORMAT, "invalid claim-bindings format");
  assert.equal(doc.chainId, 1, "invalid claim-bindings chainId");
  assert(Number.isSafeInteger(doc.anchorBlock) && doc.anchorBlock >= 0, "invalid claim-bindings anchorBlock");
  assert(WORD_HEX_RE.test(doc.anchorBlockHash), "invalid claim-bindings anchorBlockHash");
  assert(HEX_DIGEST_RE.test(doc.sourceClaimsSha256), "invalid claim-bindings sourceClaimsSha256");

  const sortedEntries: Record<string, ClaimBindingEntry> = {};
  for (const key of Object.keys(doc.entries).sort()) {
    const entry = doc.entries[key]!;
    assert.equal(entry.claimInstanceKey, key, `claim binding key mismatch: ${key}`);
    assert(SEL_HEX_RE.test(entry.selector), `invalid claim binding selector: ${entry.selector}`);
    assert(ADDR_HEX_RE.test(entry.target) && entry.target !== ZERO_ADDR, `invalid claim binding target: ${entry.target}`);
    assert(ADDR_HEX_RE.test(entry.tokenOut), `invalid claim binding tokenOut: ${entry.tokenOut}`);
    assert(typeof entry.programKey === "string" && entry.programKey.length > 0, `missing programKey on ${key}`);
    assert(typeof entry.programId === "string" && entry.programId.length > 0, `missing programId on ${key}`);
    assert(typeof entry.programHash === "string" && HEX_DIGEST_RE.test(entry.programHash), `invalid programHash on ${key}`);
    assert(typeof entry.sideKey === "string" && entry.sideKey.length > 0, `missing sideKey on ${key}`);
    assert(typeof entry.actionGroupKey === "string" && entry.actionGroupKey.length > 0, `missing actionGroupKey on ${key}`);
    assert(WORD_HEX_RE.test(entry.anchorBlockHash), `invalid entry anchorBlockHash on ${key}`);
    sortedEntries[key] = entry;
  }

  const canonicalDoc: ClaimBindingStoreDocument = {
    format: CLAIM_BINDINGS_FORMAT,
    chainId: 1,
    anchorBlock: doc.anchorBlock,
    anchorBlockHash: doc.anchorBlockHash.toLowerCase(),
    sourceClaimsSha256: doc.sourceClaimsSha256.toLowerCase(),
    entries: sortedEntries,
  };
  const bytes = Buffer.from(JSON.stringify(canonicalDoc, null, 2) + "\n", "utf8");
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o755 });
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(tmp, bytes, { mode: 0o644 });
  fs.renameSync(tmp, filePath);
  return { path: path.resolve(filePath), sha256: sha256Hex(bytes) };
}

export interface LoadedClaimBindingStore {
  readonly doc: ClaimBindingStoreDocument;
  readonly sha256: string;
}

export function loadVerifiedClaimBindingStoreSync(
  filePath: string,
  expectedSha256?: string,
  options?: {
    readonly enforceSourceClaimsSha256?: string;
    readonly enforceAnchorBlockHash?: string;
  },
): LoadedClaimBindingStore {
  const abs = path.resolve(filePath);
  const bytes = fs.readFileSync(abs);
  const digest = sha256Hex(bytes);
  if (expectedSha256 !== undefined) {
    assert(HEX_DIGEST_RE.test(expectedSha256), "invalid expected claim-bindings sha256");
    assert.equal(digest, expectedSha256, `claim-bindings digest mismatch: ${abs}`);
  }
  const parsed = JSON.parse(bytes.toString("utf8")) as ClaimBindingStoreDocument;
  assert.equal(parsed.format, CLAIM_BINDINGS_FORMAT, "unsupported claim-bindings format");
  assert.equal(parsed.chainId, 1, "unsupported claim-bindings chainId");
  assert(WORD_HEX_RE.test(parsed.anchorBlockHash), "claim-bindings missing valid anchorBlockHash");
  assert(HEX_DIGEST_RE.test(parsed.sourceClaimsSha256), "claim-bindings missing sourceClaimsSha256");
  if (options?.enforceSourceClaimsSha256) {
    assert.equal(
      parsed.sourceClaimsSha256,
      options.enforceSourceClaimsSha256.toLowerCase(),
      "claim-bindings sourceClaimsSha256 differs from loaded claim-instances",
    );
  }
  if (options?.enforceAnchorBlockHash) {
    assert.equal(
      parsed.anchorBlockHash.toLowerCase(),
      options.enforceAnchorBlockHash.toLowerCase(),
      "claim-bindings anchorBlockHash differs from expected anchor block hash",
    );
  }
  assert(parsed.entries && typeof parsed.entries === "object" && !Array.isArray(parsed.entries), "invalid claim-bindings entries");
  for (const [key, entry] of Object.entries(parsed.entries)) {
    assert.equal(entry.claimInstanceKey, key, `claim binding entry key mismatch: ${key}`);
    assert(typeof entry.programId === "string" && entry.programId.length > 0, `claim binding missing programId: ${key}`);
    assert(typeof entry.sideKey === "string" && entry.sideKey.length > 0, `claim binding missing sideKey: ${key}`);
    assert(typeof entry.actionGroupKey === "string" && entry.actionGroupKey.length > 0, `claim binding missing actionGroupKey: ${key}`);
  }
  return Object.freeze({ doc: Object.freeze(parsed), sha256: digest });
}

export function writeClaimTouchBindingsTableSync(
  filePath: string,
  input: {
    readonly sourceClaimsSha256: string;
    readonly sourceClaimBindingsSha256: string;
    readonly fromBlock: number;
    readonly toBlock: number;
    readonly rows: readonly ClaimTouchBindingRow[];
    readonly engineFingerprint?: string;
    readonly touchedDigestBySelector?: Readonly<Record<string, string>>;
    readonly chainId?: number;
    readonly anchorBlockHash?: string;
  },
): { readonly path: string; readonly sha256: string; readonly header: ClaimTouchBindingsHeader } {
  const sorted = [...input.rows].sort((a, b) =>
    a.claimInstanceKey < b.claimInstanceKey ? -1 : a.claimInstanceKey > b.claimInstanceKey ? 1 : 0,
  );
  let boundClaimCount = 0;
  let quarantinedClaimCount = 0;
  let totalExtraTouches = 0;
  let totalExtraResourceKeys = 0;
  const selectorsSeen = new Set<string>();
  for (const r of sorted) {
    selectorsSeen.add(r.selector.toLowerCase());
    if (r.quarantined) quarantinedClaimCount += 1;
    else boundClaimCount += 1;
    totalExtraTouches += r.touches.length;
    totalExtraResourceKeys += r.resourceKeys.length;
  }
  const touchedDigestBySelector: Record<string, string> = {};
  if (input.touchedDigestBySelector) {
    for (const [sel, dig] of Object.entries(input.touchedDigestBySelector).sort(([a], [b]) => a.localeCompare(b))) {
      touchedDigestBySelector[sel.toLowerCase()] = dig.toLowerCase();
    }
  } else {
    for (const sel of [...selectorsSeen].sort()) {
      const fam = familyTouchedScopeForSelector(sel);
      if (fam) touchedDigestBySelector[sel] = fam.touchedDigest;
    }
  }
  const header: ClaimTouchBindingsHeader = Object.freeze({
    format: CLAIM_TOUCH_BINDINGS_FORMAT,
    schemaVersion: CLAIM_TOUCH_BINDINGS_SCHEMA_VERSION,
    bindingSemantics: CLAIM_TOUCH_BINDINGS_SEMANTICS,
    engineFingerprint: (input.engineFingerprint ?? computeTouchedEngineFingerprint()).toLowerCase(),
    touchedDigestBySelector: Object.freeze(touchedDigestBySelector),
    chainId: input.chainId ?? 1,
    ...(input.anchorBlockHash !== undefined ? { anchorBlockHash: input.anchorBlockHash.toLowerCase() } : {}),
    sourceClaimsSha256: input.sourceClaimsSha256.toLowerCase(),
    sourceClaimBindingsSha256: input.sourceClaimBindingsSha256.toLowerCase(),
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
    rowCount: sorted.length,
    boundClaimCount,
    quarantinedClaimCount,
    totalExtraTouches,
    totalExtraResourceKeys,
  });
  const lines = [
    JSON.stringify(header),
    ...sorted.map((r) => JSON.stringify({ ...r, v: CLAIM_TOUCH_BINDINGS_SCHEMA_VERSION })),
  ];
  const gz = zlib.gzipSync(Buffer.from(lines.join("\n") + "\n", "utf8"), { level: 9, mtime: 0 } as zlib.ZlibOptions);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o755 });
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(tmp, gz, { mode: 0o644 });
  fs.renameSync(tmp, filePath);
  return { path: path.resolve(filePath), sha256: sha256Hex(gz), header };
}

export function loadVerifiedClaimTouchBindingsTableSync(
  filePath: string,
  expectedSha256?: string,
  options?: {
    readonly enforceSourceClaimsSha256?: string;
    readonly enforceSourceClaimBindingsSha256?: string;
    readonly enforceEngineFingerprint?: string;
    readonly enforceTouchedDigestBySelector?: Readonly<Record<string, string>>;
    readonly enforceChainId?: number;
    readonly enforceAnchorBlockHash?: string;
    readonly requireAnchorBlockHash?: boolean;
  },
): LoadedClaimTouchBindingsTable {
  const abs = path.resolve(filePath);
  const gz = fs.readFileSync(abs);
  const digest = sha256Hex(gz);
  if (expectedSha256 !== undefined) {
    assert(HEX_DIGEST_RE.test(expectedSha256), "invalid expected claim-touch-bindings sha256");
    assert.equal(digest, expectedSha256, `claim-touch-bindings digest mismatch: ${abs}`);
  }
  const plain = zlib.gunzipSync(gz).toString("utf8");
  const rawLines = plain.split("\n").filter((l) => l.trim().length > 0);
  assert(rawLines.length >= 1, `empty claim-touch-bindings file: ${abs}`);
  const header = JSON.parse(rawLines[0]!) as ClaimTouchBindingsHeader;
  assert.equal(
    header.format,
    CLAIM_TOUCH_BINDINGS_FORMAT,
    `invalid claim-touch-bindings format in ${abs} (v1 tables are rejected; regenerate v2 table)`,
  );
  assert.equal(
    header.schemaVersion,
    CLAIM_TOUCH_BINDINGS_SCHEMA_VERSION,
    `invalid claim-touch-bindings schemaVersion in ${abs}`,
  );
  assert.equal(
    header.bindingSemantics,
    CLAIM_TOUCH_BINDINGS_SEMANTICS,
    `invalid or missing claim-touch-bindings v2 bindingSemantics in ${abs}`,
  );
  assert(
    typeof header.engineFingerprint === "string" && HEX_DIGEST_RE.test(header.engineFingerprint),
    `invalid or missing claim-touch-bindings v2 engineFingerprint in ${abs}`,
  );
  assert(
    header.touchedDigestBySelector !== null &&
      typeof header.touchedDigestBySelector === "object" &&
      !Array.isArray(header.touchedDigestBySelector),
    `invalid or missing claim-touch-bindings v2 touchedDigestBySelector in ${abs}`,
  );
  for (const [sel, dig] of Object.entries(header.touchedDigestBySelector)) {
    assert(
      SEL_HEX_RE.test(sel) && typeof dig === "string" && HEX_DIGEST_RE.test(dig),
      `malformed claim touchedDigestBySelector entry (${sel}) in ${abs}`,
    );
  }
  if (header.chainId !== undefined) {
    assert.equal(
      header.chainId,
      options?.enforceChainId ?? 1,
      `claim-touch-bindings chainId mismatch in ${abs}`,
    );
  } else if (options?.enforceChainId !== undefined) {
    assert.fail(`claim-touch-bindings missing required chainId (${options.enforceChainId}) in ${abs}`);
  }
  if (header.anchorBlockHash !== undefined) {
    assert(WORD_HEX_RE.test(header.anchorBlockHash), `malformed claim-touch-bindings anchorBlockHash in ${abs}`);
  }
  if (options?.enforceAnchorBlockHash !== undefined) {
    if (header.anchorBlockHash !== undefined) {
      assert.equal(
        header.anchorBlockHash.toLowerCase(),
        options.enforceAnchorBlockHash.toLowerCase(),
        `claim-touch-bindings anchorBlockHash mismatch in ${abs}`,
      );
    } else if (options.requireAnchorBlockHash) {
      assert.fail(`claim-touch-bindings missing required anchorBlockHash (${options.enforceAnchorBlockHash}) in ${abs}`);
    }
  }
  if (options?.enforceSourceClaimsSha256) {
    assert.equal(
      header.sourceClaimsSha256,
      options.enforceSourceClaimsSha256.toLowerCase(),
      "claim-touch-bindings sourceClaimsSha256 mismatch",
    );
  }
  if (options?.enforceSourceClaimBindingsSha256) {
    assert.equal(
      header.sourceClaimBindingsSha256,
      options.enforceSourceClaimBindingsSha256.toLowerCase(),
      "claim-touch-bindings sourceClaimBindingsSha256 mismatch",
    );
  }
  if (options?.enforceEngineFingerprint) {
    assert.equal(
      header.engineFingerprint.toLowerCase(),
      options.enforceEngineFingerprint.toLowerCase(),
      "claim-touch-bindings engineFingerprint mismatch",
    );
  }
  if (options?.enforceTouchedDigestBySelector) {
    for (const [sel, expectedDig] of Object.entries(options.enforceTouchedDigestBySelector)) {
      const actualDig = header.touchedDigestBySelector[sel.toLowerCase()];
      assert.equal(
        actualDig?.toLowerCase(),
        expectedDig.toLowerCase(),
        `claim-touch-bindings touchedDigest mismatch for ${sel}`,
      );
    }
  }
  const rowsByKey = new Map<string, ClaimTouchBindingRow>();
  const touchesByKey = new Map<string, readonly SqlExtraPoolTouch[]>();
  const resourceKeysByKey = new Map<string, readonly string[]>();
  const quarantinedKeys = new Set<string>();
  for (let i = 1; i < rawLines.length; i++) {
    const row = JSON.parse(rawLines[i]!) as ClaimTouchBindingRow;
    assert.equal(
      row.v,
      CLAIM_TOUCH_BINDINGS_SCHEMA_VERSION,
      `legacy/unversioned claim touch row rejected in ${abs} (expected row.v=${CLAIM_TOUCH_BINDINGS_SCHEMA_VERSION})`,
    );
    assert(typeof row.claimInstanceKey === "string" && row.claimInstanceKey.length > 0, "invalid claim touch row key");
    assert(!rowsByKey.has(row.claimInstanceKey), `duplicate claim touch row: ${row.claimInstanceKey}`);
    rowsByKey.set(row.claimInstanceKey, Object.freeze(row));
    touchesByKey.set(row.claimInstanceKey, Object.freeze(row.touches ?? []));
    resourceKeysByKey.set(row.claimInstanceKey, Object.freeze(row.resourceKeys ?? []));
    if (row.quarantined) quarantinedKeys.add(row.claimInstanceKey);
  }
  assert.equal(rowsByKey.size, header.rowCount, "claim-touch-bindings rowCount differs from header");
  return Object.freeze({
    header: Object.freeze(header),
    sha256: digest,
    rowsByKey,
    touchesByKey,
    resourceKeysByKey,
    quarantinedKeys,
  });
}
