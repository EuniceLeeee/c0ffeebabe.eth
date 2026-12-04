// Step 3: run the live PSM Family discovery kernel.
//
// No PSM-specific matching logic is reimplemented here. The live kernel does
// the matching; this file only loads the PSM rule/module and writes the result.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PSM_SELECTOR = "0x95991276";

const repoRoot = new URL("../../../", import.meta.url);
const familyDir = new URL(
  "listener/src/searcher/venues/selector-native/selector-95991276-family/",
  repoRoot,
);

const [inputPath, outputDir] = process.argv.slice(2);

if (!inputPath || !outputDir) {
  throw new Error(
    "usage: node 02-psm-edge.mjs <psm-frames.ndjson> <output-dir>",
  );
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

const rule = JSON.parse(
  readFileSync(new URL("edge-discovery.json", familyDir), "utf8"),
);

const { discover } = await import(
  pathToFileURL(new URL("discover.mjs", familyDir).pathname).href
);

const { composeFamilyObservations } = await import(
  pathToFileURL(
    new URL("scripts/selector-family-discovery-compose.mjs", repoRoot).pathname,
  ).href
);

const rules = { [PSM_SELECTOR]: rule };
const modules = { [PSM_SELECTOR]: discover };

function discoverPsmEdges(frameRow) {
  const owned = composeFamilyObservations(
    [],
    frameRow.frames,
    frameRow.logs,
    rules,
    modules,
  );

  return owned.map((edge) => ({
    ...edge,
    txHash: frameRow.tx_hash,
    blockNumber: frameRow.block_number,
  }));
}

const frameRows = readFileSync(inputPath, "utf8")
  .trimEnd()
  .split("\n")
  .map(JSON.parse);

const edges = frameRows.flatMap(discoverPsmEdges);

writeJson(join(outputDir, "psm-edges.json"), edges);

writeJson(join(outputDir, "psm-edge-summary.json"), {
  selector: PSM_SELECTOR,
  edges: edges.length,
  transactions: [...new Set(edges.map((edge) => edge.txHash))],
});

console.log(
  JSON.stringify({ selector: PSM_SELECTOR, edges: edges.length }, null, 2),
);
