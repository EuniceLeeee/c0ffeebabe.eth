import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bigQueryActivityRequest, BIGQUERY_ACTIVITY_SQL, getBigQueryActivityCutoff, dryRunBigQueryActivity,
  queryBigQueryActivityRows, readBigQueryTouchedRange,
  type BigQueryActivityRow, type BigQueryTouchedRangeInput,
} from "../blockscan-bigquery-activity.js";
import { assertAuthorizedBigQueryParquetSync } from "../parquet-trace-engine.js";

const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const tx = (n: number) => hash(n + 10_000);
const header = (n: number) => ({ hash: hash(n), parentHash: hash(n - 1), transactionHashes: [tx(n)], passiveTouchedAddresses: [address(99)] });
const base = (end = 102): BigQueryTouchedRangeInput => ({ previousSource: { number: 100, hash: hash(100) },
  targetNumber: end, target: header(end), readHeader: async n => header(n), startTimestamp: 1, endTimestamp: 1000,
  poolManager: address(200), deadlineAtMs: Date.now() + 60_000,
});
const blockRows = (n: number): BigQueryActivityRow[] => [
  { n, k: 0, p: { hash: hash(n), parent_hash: hash(n - 1), transaction_count: 1 } },
  { n, k: 1, p: { hash: tx(n), transaction_index: 0, block_hash: hash(n) } },
  { n, k: 2, p: { log_index: 0, transaction_hash: tx(n), transaction_index: 0, block_hash: hash(n), address: address(3), topics: [], data: "0x" } },
  { n, k: 3, p: { transaction_hash: tx(n), transaction_index: 0, block_hash: hash(n),
    from_address: address(1), to_address: address(2), input: "0x1234", output: "0x", gas: 1000, gas_used: 200,
    trace_type: "call", call_type: "call", value: "0", status: 1, error: null, subtraces: 0, trace_address: "" } },
];
async function* stream(rows: readonly BigQueryActivityRow[]) { for (const row of rows) yield row; }

test("BigQuery range reuses production classifier with original source and deduplicates across blocks", async () => {
  const seen: number[] = [];
  const result = await readBigQueryTouchedRange({ ...base(), resolver: (_observation, source) => {
    seen.push(source.number); return ["shared-state-key"];
  } }, stream([...blockRows(101), ...blockRows(102)]));
  assert.deepEqual([...result].sort(), [address(1), address(2), address(3), address(99), "shared-state-key"].sort());
  assert.deepEqual(seen, [101, 101, 102, 102]);
});

test("public BigQuery NULL root path is accepted, a missing trace path is not", async () => {
  const rows = blockRows(101);
  rows[3]!.p.trace_address = null;
  assert((await readBigQueryTouchedRange(base(101), stream(rows))).has(address(2)));
  delete rows[3]!.p.trace_address;
  await assert.rejects(readBigQueryTouchedRange(base(101), stream(rows)), /trace path/);
});

test("passive dependency owners are refreshed even without an indexed call observation", async () => {
  const resolver = Object.assign((): readonly string[] => [], {
    passiveStateKeys: (addresses: readonly string[]) => addresses.includes(address(99)) ? ["opaque:dependent-pool"] : [],
  });
  const touched = await readBigQueryTouchedRange({ ...base(101), resolver }, stream(blockRows(101)));
  assert(touched.has("opaque:dependent-pool"));
});

test("BigQuery retains failed subtrees, static calls, creations, selfdestruct, Transfer parties and singleton keys", async () => {
  const rows = blockRows(101);
  rows[2]!.p.topics = ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", hash(7), hash(8)];
  rows.splice(3, 0, { n: 101, k: 2, p: { ...rows[2]!.p, log_index: 1, address: address(200), topics: [hash(2000), hash(2001)] } });
  rows[4]!.p.subtraces = 3;
  rows[4]!.p.status = 0;
  const root = rows[4]!.p;
  rows.push({ n: 101, k: 3, p: { ...root, trace_address: "0", subtraces: 0, call_type: "staticcall", to_address: address(20), error: "reverted" } });
  rows.push({ n: 101, k: 3, p: { ...root, trace_address: "1", subtraces: 0, trace_type: "create", to_address: address(21) } });
  rows.push({ n: 101, k: 3, p: { ...root, trace_address: "2", subtraces: 0, trace_type: "suicide", to_address: address(22), gas: null, gas_used: null, input: null } });
  const result = await readBigQueryTouchedRange(base(101), stream(rows));
  for (const value of [7, 8, 20, 21, 22, 200]) assert(result.has(address(value)), `missing ${value}`);
  assert(result.has(hash(2001)));
});

for (const [name, mutate] of [
  ["missing interior block", (rows: BigQueryActivityRow[]) => rows.splice(0, 4)],
  ["missing target block", (rows: BigQueryActivityRow[]) => rows.splice(4)],
  ["duplicate block", (rows: BigQueryActivityRow[]) => rows.splice(1, 0, rows[0]!)],
  ["missing transaction", (rows: BigQueryActivityRow[]) => rows.splice(1, 1)],
  ["wrong transaction", (rows: BigQueryActivityRow[]) => { rows[1]!.p.hash = hash(3); }],
  ["missing trace", (rows: BigQueryActivityRow[]) => rows.splice(3, 1)],
  ["missing child", (rows: BigQueryActivityRow[]) => { rows[3]!.p.subtraces = 1; }],
  ["orphan trace", (rows: BigQueryActivityRow[]) => { rows[3]!.p.trace_address = "0"; }],
  ["unknown trace kind", (rows: BigQueryActivityRow[]) => { rows[3]!.p.trace_type = "other"; }],
  ["wrong log source", (rows: BigQueryActivityRow[]) => { rows[2]!.p.block_hash = hash(9); }],
  ["missing first log", (rows: BigQueryActivityRow[]) => { rows[2]!.p.log_index = 1; }],
  ["broken parent", (rows: BigQueryActivityRow[]) => { rows[4]!.p.parent_hash = hash(99); }],
] as const) test(`BigQuery refuses ${name} instead of publishing partial touched`, async () => {
  const rows = [...blockRows(101), ...blockRows(102)]; mutate(rows);
  await assert.rejects(readBigQueryTouchedRange(base(), stream(rows)));
});

test("BigQuery empty blocks still require contiguous block rows and canonical passive activity", async () => {
  const input = { ...base(101), target: { ...header(101), transactionHashes: [] } };
  const rows = blockRows(101).slice(0, 1); rows[0]!.p.transaction_count = 0;
  assert.deepEqual([...await readBigQueryTouchedRange(input, stream(rows))], [address(99)]);
  await assert.rejects(readBigQueryTouchedRange(input, stream([])), /missing or duplicate block/);
});

test("BigQuery abort and exhausted deadline do not return accumulated activity", async () => {
  const controller = new AbortController();
  async function* interrupted() { yield* blockRows(101); controller.abort(); yield* blockRows(102); }
  await assert.rejects(readBigQueryTouchedRange({ ...base(), signal: controller.signal }, interrupted()));
  await assert.rejects(readBigQueryTouchedRange({ ...base(), deadlineAtMs: 0 }, stream([])), /deadline/);
});

test("BigQuery refuses unsupported consensus coverage at target or any interior block", async () => {
  const rows = [...blockRows(101), ...blockRows(102)];
  await assert.rejects(readBigQueryTouchedRange({ ...base(), target: { ...header(102), passiveTouchedAddresses: undefined } }, stream(rows)), /consensus activity coverage/);
  await assert.rejects(readBigQueryTouchedRange({ ...base(), readHeader: async n => ({ ...header(n), passiveTouchedAddresses: undefined }) }, stream(rows)), /consensus activity coverage/);
});

test("BigQuery activity SQL is decommissioned and all HTTP entrypoints fail closed with zero fetch calls", async context => {
  assert.match(BIGQUERY_ACTIVITY_SQL, /BIGQUERY_PROHIBITED/);
  assert.throws(() => bigQueryActivityRequest({ ...base(), config: { maximumBytesBilled: String(101 * 1024 ** 3) } }), /billing cap/);
  let requests = 0;
  context.mock.method(globalThis, "fetch", async () => { requests++; throw new Error("unexpected HTTP"); });
  await assert.rejects(async () => {
    for await (const _row of queryBigQueryActivityRows(base(101))) { /* unreachable */ }
  }, /BIGQUERY_PROHIBITED/);
  await assert.rejects(dryRunBigQueryActivity(base()), /BIGQUERY_PROHIBITED/);
  await assert.rejects(readBigQueryTouchedRange(base(101)), /BIGQUERY_PROHIBITED/);
  await assert.rejects(
    getBigQueryActivityCutoff({ fromNumber: 101, toNumber: 102, startTimestamp: 1, endTimestamp: 1000, deadlineAtMs: Date.now() + 60_000 }),
    /BIGQUERY_PROHIBITED/,
  );
  assert.equal(requests, 0);
});

test("assertAuthorizedBigQueryParquetSync allows only gs:// destination with explicit MEV_ALLOW_BIGQUERY_PARQUET_SYNC=1", () => {
  const prev = process.env.MEV_ALLOW_BIGQUERY_PARQUET_SYNC;
  try {
    delete process.env.MEV_ALLOW_BIGQUERY_PARQUET_SYNC;
    assert.throws(() => assertAuthorizedBigQueryParquetSync("gs://contract_yoyo_use4/mev-parquet-store/eth-mainnet-raw"), /BIGQUERY_PROHIBITED/);
    process.env.MEV_ALLOW_BIGQUERY_PARQUET_SYNC = "1";
    assert.throws(() => assertAuthorizedBigQueryParquetSync("/tmp/local-parquet"), /BIGQUERY_PROHIBITED/);
    assert.doesNotThrow(() => assertAuthorizedBigQueryParquetSync("gs://contract_yoyo_use4/mev-parquet-store/eth-mainnet-raw"));
  } finally {
    if (prev === undefined) delete process.env.MEV_ALLOW_BIGQUERY_PARQUET_SYNC;
    else process.env.MEV_ALLOW_BIGQUERY_PARQUET_SYNC = prev;
  }
});
