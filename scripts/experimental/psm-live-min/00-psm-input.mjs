// Step 1: keep only transactions that contain a PSM call.
//
// This is a coarse filter. It does not decide whether the PSM call is a valid
// edge; it keeps the whole transaction so later steps still have the complete
// trace tree and all receipt logs.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PSM_SELECTOR = "0x95991276";

const [inputPath, outputDir] = process.argv.slice(2);

if (!inputPath || !outputDir) {
  throw new Error("usage: node 00-psm-input.mjs <rows.json> <output-dir>");
}

function selectorOf(calldata) {
  return typeof calldata === "string" ? calldata.slice(0, 10) : null;
}

function hasPsmCall(transaction) {
  return (transaction.traces ?? []).some(
    (trace) => selectorOf(trace.input) === PSM_SELECTOR,
  );
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function writeNdjson(path, rows) {
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

const transactions = JSON.parse(readFileSync(inputPath, "utf8"));

if (!Array.isArray(transactions)) {
  throw new Error("input must be a JSON array of transaction rows");
}

const psmTransactions = transactions.filter(hasPsmCall);

writeNdjson(join(outputDir, "psm-transactions.ndjson"), psmTransactions);

writeJson(join(outputDir, "psm-input-summary.json"), {
  allRows: transactions.length,
  psmRows: psmTransactions.length,
  txHashes: psmTransactions.map((transaction) => transaction.tx_hash),
});

console.log(
  JSON.stringify(
    { allRows: transactions.length, psmRows: psmTransactions.length },
    null,
    2,
  ),
);
