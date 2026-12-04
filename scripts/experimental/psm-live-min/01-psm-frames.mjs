// Step 2: translate raw SQL rows into the frame/log contract used by the live
// Family discovery kernel.
//
// The important field is `discoveryInput`: it must contain the FULL calldata
// for every PSM-family method. If only the 4-byte selector is kept, the live
// kernel cannot read the child transfer arguments.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PSM_SELECTOR = "0x95991276";
const MAX_CALLDATA_LENGTH = 131_074;

const familyDir = new URL(
  "../../../listener/src/searcher/venues/selector-native/selector-95991276-family/",
  import.meta.url,
);

const rule = JSON.parse(
  readFileSync(new URL("edge-discovery.json", familyDir), "utf8"),
);

const familyInputSelectors = new Set(rule.source.inputs ?? []);
const familyOutputSelectors = new Set(rule.source.outputs ?? []);

const [inputPath, outputDir] = process.argv.slice(2);

if (!inputPath || !outputDir) {
  throw new Error(
    "usage: node 01-psm-frames.mjs <psm-transactions.ndjson> <output-dir>",
  );
}

function selectorOf(calldata) {
  return typeof calldata === "string" ? calldata.slice(0, 10) : null;
}

function isFamilyInput(calldata) {
  return familyInputSelectors.has(selectorOf(calldata));
}

function isFamilyOutput(calldata) {
  return familyOutputSelectors.has(selectorOf(calldata));
}

function toFrame(trace) {
  return {
    path: trace.trace_address,
    ok: String(trace.status) === "1",
    kind:
      trace.trace_type === "call"
        ? trace.call_type || "call"
        : trace.trace_type,
    sender: trace.from_address,
    target: trace.to_address,
    input: trace.input,
    value: trace.value,
    output: trace.output,

    // Live SQL only populates discoveryInput for family method calls.
    discoveryInput:
      isFamilyInput(trace.input) &&
      typeof trace.input === "string" &&
      trace.input.length <= MAX_CALLDATA_LENGTH
        ? trace.input
        : null,

    // Live SQL only populates discoveryOutput when the return data is exactly
    // one 32-byte word.
    discoveryOutput:
      isFamilyOutput(trace.input) &&
      typeof trace.output === "string" &&
      trace.output.length === 66
        ? trace.output
        : null,
  };
}

function toLog(log) {
  return {
    idx: Number(log.log_index),
    emitter: log.log_address,
    topics: log.topics,
    data: log.data,
  };
}

function toFrameRow(transaction) {
  return {
    tx_hash: transaction.tx_hash,
    block_number: transaction.block_number,
    frames: (transaction.traces ?? []).map(toFrame),
    logs: (transaction.logs ?? []).map(toLog),
  };
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function writeNdjson(path, rows) {
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

const transactions = readFileSync(inputPath, "utf8")
  .trimEnd()
  .split("\n")
  .map(JSON.parse);

const frameRows = transactions.map(toFrameRow);

writeNdjson(join(outputDir, "psm-frames.ndjson"), frameRows);

const summary = {
  transactions: frameRows.length,
  frames: frameRows.reduce((count, row) => count + row.frames.length, 0),
  psmFrames: frameRows.reduce(
    (count, row) =>
      count +
      row.frames.filter((frame) => selectorOf(frame.input) === PSM_SELECTOR)
        .length,
    0,
  ),
  discoveryInput: frameRows.reduce(
    (count, row) =>
      count + row.frames.filter((frame) => frame.discoveryInput !== null).length,
    0,
  ),
};

writeJson(join(outputDir, "psm-frames-summary.json"), summary);

console.log(JSON.stringify(summary, null, 2));
