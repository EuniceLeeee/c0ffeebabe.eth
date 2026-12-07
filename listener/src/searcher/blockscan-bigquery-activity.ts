import {
  BlockActivityRangeInvalidatedError, readBlockTouchedStateKeys,
  type BlockTouchedCanonicalAnchor, type BlockTouchedProvider, type BlockTouchedStateKeyResolver,
} from "./blockscan-touched-state.js";

export interface BigQueryActivityConfig {
  readonly project?: string;
  readonly location?: string;
  readonly gcloudConfiguration?: string;
  readonly authMode?: "gcloud" | "metadata" | "token-file";
  readonly tokenFile?: string;
  readonly maximumBytesBilled?: string;
}

export interface BigQueryActivityRow {
  readonly n: number;
  readonly k: number;
  readonly p: Record<string, unknown>;
}

export interface BigQueryTouchedRangeInput {
  readonly previousSource: { readonly number: number; readonly hash: string };
  readonly targetNumber: number;
  readonly target: BlockTouchedCanonicalAnchor;
  /** Canonical RPC headers retain the existing consensus/passive-activity gate. */
  readonly readHeader: (number: number) => Promise<BlockTouchedCanonicalAnchor>;
  readonly startTimestamp: number;
  readonly endTimestamp: number;
  readonly poolManager: string;
  readonly resolver?: BlockTouchedStateKeyResolver;
  readonly signal?: AbortSignal;
  readonly deadlineAtMs: number;
  readonly config?: BigQueryActivityConfig;
}

type BigQueryQueryWindow = Pick<BigQueryTouchedRangeInput,
  "targetNumber" | "startTimestamp" | "endTimestamp" | "signal" | "deadlineAtMs" | "config"> & {
    readonly previousSource: { readonly number: number };
  };

const HASH = /^0x[0-9a-f]{64}$/i;
const DEFAULT_MAX_BYTES = String(100 * 1024 ** 3);
const MAX_BLOCK_ROWS = 1_000_000;
const BIGQUERY_DISABLED_ERROR =
  "BIGQUERY_PROHIBITED: Live/catchup BigQuery queries are disabled project-wide; only authorized GCS Parquet source sync (syncParquetTraceStore) is allowed.";

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`BigQuery activity: ${message}`);
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function integer(value: unknown): number {
  requireValue(typeof value === "number" || (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)), "invalid integer");
  const number = Number(value);
  requireValue(Number.isSafeInteger(number) && number >= 0, "integer outside safe range");
  return number;
}
function hash(value: unknown): string {
  requireValue(typeof value === "string" && HASH.test(value), "invalid hash");
  return value.toLowerCase();
}
function quantity(value: unknown): string {
  requireValue(typeof value === "number" ? Number.isSafeInteger(value) && value >= 0
    : typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value), "invalid quantity");
  return `0x${BigInt(value as string | number).toString(16)}`;
}
function open(input: Pick<BigQueryTouchedRangeInput, "signal" | "deadlineAtMs">): void {
  input.signal?.throwIfAborted();
  requireValue(Date.now() < input.deadlineAtMs, "deadline exceeded");
}

/** Decommissioned: BigQuery activity SQL is disabled project-wide. */
export const BIGQUERY_ACTIVITY_SQL = "/* BIGQUERY_PROHIBITED */";

export function bigQueryActivityRequest(input: BigQueryQueryWindow): Record<string, unknown> {
  const first = input.previousSource.number + 1;
  requireValue(Number.isSafeInteger(first) && first > 0 && Number.isSafeInteger(input.targetNumber) && input.targetNumber >= first,
    "invalid forward range");
  requireValue(Number.isSafeInteger(input.startTimestamp) && input.startTimestamp >= 0 &&
    Number.isSafeInteger(input.endTimestamp) && input.endTimestamp >= input.startTimestamp, "invalid timestamp bounds");
  const maximumBytesBilled = input.config?.maximumBytesBilled ?? DEFAULT_MAX_BYTES;
  requireValue(/^[1-9][0-9]*$/.test(maximumBytesBilled) && BigInt(maximumBytesBilled) <= BigInt(DEFAULT_MAX_BYTES),
    "billing cap must be positive and at most 100 GiB");
  return { query: BIGQUERY_ACTIVITY_SQL, useLegacySql: false, parameterMode: "NAMED", maximumBytesBilled,
    location: input.config?.location ?? "US", timeoutMs: 10_000, maxResults: 2_000,
    queryParameters: Object.entries({ first, last: input.targetNumber, start_ts: input.startTimestamp, end_ts: input.endTimestamp })
      .map(([name, value]) => ({ name, parameterType: { type: "INT64" }, parameterValue: { value: String(value) } })),
  };
}

/** Decommissioned: BigQuery activity queries are prohibited project-wide. */
export async function* queryBigQueryActivityRows(_input: BigQueryTouchedRangeInput): AsyncGenerator<BigQueryActivityRow> {
  throw new Error(BIGQUERY_DISABLED_ERROR);
}

/** Decommissioned: BigQuery dry-run queries are prohibited project-wide. */
export async function dryRunBigQueryActivity(_input: BigQueryQueryWindow): Promise<{ totalBytesProcessed: string }> {
  throw new Error(BIGQUERY_DISABLED_ERROR);
}

export interface BigQueryActivityCutoffInput {
  readonly fromNumber: number;
  readonly toNumber: number;
  readonly startTimestamp: number;
  readonly endTimestamp: number;
  readonly signal?: AbortSignal;
  readonly deadlineAtMs: number;
  readonly config?: BigQueryActivityConfig;
}

/** Decommissioned: BigQuery cutoff queries are prohibited project-wide. */
export async function getBigQueryActivityCutoff(_input: BigQueryActivityCutoffInput): Promise<number | null> {
  throw new Error(BIGQUERY_DISABLED_ERROR);
}

function normalizedTraces(rows: readonly Record<string, unknown>[], transactions: readonly string[]): unknown[] {
  const groups = transactions.map(() => new Map<string, { row: Record<string, unknown>; frame: Record<string, unknown> }>());
  for (const row of rows) {
    const index = integer(row.transaction_index);
    requireValue(index < transactions.length && hash(row.transaction_hash) === transactions[index], "trace transaction mismatch");
    // The public ethereum-etl table stores an empty root path as SQL NULL.
    // Missing fields are not roots; explicit NULL and empty string are equivalent.
    const path = row.trace_address === null ? "" : row.trace_address;
    requireValue(typeof path === "string" && /^(?:[0-9]+(?:,[0-9]+)*)?$/.test(path), "invalid trace path");
    requireValue(path === "" || path.split(",").every(part => String(integer(part)) === part), "noncanonical trace path");
    requireValue(!groups[index]!.has(path), "duplicate trace path");
    requireValue(row.status === 0 || row.status === 1 || row.status === "0" || row.status === "1", "missing trace status");
    let type: string;
    if (row.trace_type === "call") {
      requireValue(typeof row.call_type === "string" && ["call", "callcode", "delegatecall", "staticcall"].includes(row.call_type), "unknown call type");
      type = row.call_type.toUpperCase();
    } else if (row.trace_type === "create") type = "CREATE";
    else if (row.trace_type === "suicide") type = "SELFDESTRUCT";
    else throw new Error("BigQuery activity: unsupported trace type");
    const suicide = type === "SELFDESTRUCT";
    const failed = row.status === 0 || row.status === "0";
    const frame: Record<string, unknown> = { type, from: row.from_address,
      input: suicide && row.input == null ? "0x" : row.input,
      gas: quantity(suicide && row.gas == null ? 0 : row.gas),
      gasUsed: quantity((suicide || failed) && row.gas_used == null ? 0 : row.gas_used),
      ...(row.output == null ? {} : { output: row.output }),
      ...(row.value == null ? {} : { value: quantity(row.value) }),
      ...(row.to_address == null ? {} : { to: row.to_address }),
      ...(row.error == null || row.error === "" ? {} : { error: row.error }),
      calls: [],
    };
    if (type === "CREATE" && row.to_address == null && failed && !frame.error) frame.error = "creation failed";
    groups[index]!.set(path, { row, frame });
  }
  return groups.map((group, index) => {
    requireValue(group.has(""), "missing transaction root trace");
    const childIndexes = new Map<string, Set<number>>();
    for (const [path, { frame }] of group) {
      if (path === "") continue;
      const parts = path.split(",");
      const child = integer(parts.pop());
      const parent = parts.join(",");
      const node = group.get(parent);
      requireValue(node, "orphan trace");
      const indexes = childIndexes.get(parent) ?? new Set<number>();
      indexes.add(child); childIndexes.set(parent, indexes);
      (node.frame.calls as unknown[]).push(frame);
    }
    for (const [path, { row }] of group) {
      const count = integer(row.subtraces), children = childIndexes.get(path) ?? new Set<number>();
      requireValue(count === children.size && [...children].every(child => child < count), "incomplete trace children");
    }
    return { txHash: transactions[index], result: group.get("")!.frame };
  });
}

/** Same production touched classifier, only the observation transport differs.
 * Like RPC's full callTracer/getLogs, complete provider extraction is a trust
 * boundary; SQL continuity/count/tree checks reject partial ingestion, not forge
 * cryptographic execution proofs from the indexer's own rows. */
export async function readBigQueryTouchedRange(
  input: BigQueryTouchedRangeInput,
  rows: AsyncIterable<BigQueryActivityRow> = queryBigQueryActivityRows(input),
): Promise<ReadonlySet<string>> {
  open(input);
  bigQueryActivityRequest(input);
  requireValue(Array.isArray(input.target.passiveTouchedAddresses), "target lacks supported consensus activity coverage");
  const touched = new Set<string>();
  let previous = { number: input.previousSource.number, hash: hash(input.previousSource.hash) };
  const targetHash = hash(input.target.hash);
  let pending: BigQueryActivityRow[] = [];
  let pendingNumber = previous.number + 1;
  let lastKind = -1;
  const consume = async (): Promise<void> => {
    open(input);
    requireValue(pending.length > 0 && pending[0]!.k === 0 && pending.filter(row => row.k === 0).length === 1, "missing or duplicate block");
    const block = pending[0]!.p;
    const anchor = pendingNumber === input.targetNumber ? input.target : await input.readHeader(pendingNumber);
    requireValue(Array.isArray(anchor.passiveTouchedAddresses), "block lacks supported consensus activity coverage");
    const blockHash = hash(block.hash);
    if (blockHash !== hash(anchor.hash) || hash(block.parent_hash) !== hash(anchor.parentHash) ||
        hash(anchor.parentHash) !== previous.hash) throw new BlockActivityRangeInvalidatedError("BigQuery activity canonical chain mismatch");
    const transactions = pending.filter(row => row.k === 1).map(row => row.p)
      .sort((a, b) => integer(a.transaction_index) - integer(b.transaction_index));
    requireValue(integer(block.transaction_count) === transactions.length && transactions.length === anchor.transactionHashes.length,
      "missing transaction coverage");
    transactions.forEach((row, index) => requireValue(integer(row.transaction_index) === index && hash(row.hash) === hash(anchor.transactionHashes[index]),
      "transaction order/hash mismatch"));
    for (const row of pending) if (row.k !== 0) requireValue(hash(row.p.block_hash) === blockHash, "observation block mismatch");
    const rawLogs = pending.filter(row => row.k === 2).map(row => row.p)
      .sort((a, b) => integer(a.log_index) - integer(b.log_index));
    const logs = rawLogs.map((row, index) => {
      requireValue(integer(row.log_index) === index && integer(row.transaction_index) < transactions.length &&
        hash(row.transaction_hash) === hash(anchor.transactionHashes[integer(row.transaction_index)]), "log index/transaction mismatch");
      return { address: row.address as string, topics: row.topics as string[], data: row.data as string,
        transactionHash: row.transaction_hash as string, blockHash };
    });
    const traces = normalizedTraces(pending.filter(row => row.k === 3).map(row => row.p), anchor.transactionHashes.map(hash));
    const provider: BlockTouchedProvider = {
      async getLogs() { return logs; },
      async send() { return traces; },
    };
    const keys = await readBlockTouchedStateKeys(provider, pendingNumber, input.poolManager, anchor, {
      previousSource: previous, readHeader: input.readHeader, signal: input.signal, deadlineAtMs: input.deadlineAtMs,
    }, input.resolver);
    open(input);
    for (const key of keys) touched.add(key);
    previous = { number: pendingNumber, hash: blockHash };
    pending = []; lastKind = -1;
  };
  for await (const row of rows) {
    open(input);
    requireValue(Number.isSafeInteger(row.n) && row.n >= pendingNumber && row.n <= input.targetNumber &&
      Number.isSafeInteger(row.k) && row.k >= 0 && row.k <= 3 && record(row.p), "out-of-range activity row");
    if (row.n !== pendingNumber) {
      await consume();
      requireValue(row.n === pendingNumber + 1, "missing block coverage");
      pendingNumber = row.n;
    }
    requireValue(row.k >= lastKind, "unordered activity rows");
    pending.push(row); lastKind = row.k;
    requireValue(pending.length <= MAX_BLOCK_ROWS, "block exceeds bounded observation limit");
  }
  await consume();
  requireValue(previous.number === input.targetNumber && previous.hash === targetHash, "incomplete target coverage");
  open(input);
  return touched;
}
