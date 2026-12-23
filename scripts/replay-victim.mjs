#!/usr/bin/env node
/**
 * Deterministic Per-Victim & State-Stream Replay + 12-Stage Stall Attribution CLI.
 *
 * Examples:
 *   node scripts/replay-victim.mjs --run <runDir> --summary
 *   node scripts/replay-victim.mjs --run <runDir> --tx 0xd61f4f4b... [--replay-exact]
 *   node scripts/replay-victim.mjs --run <runDir> --stream titan-eu --seq 4600
 *   node scripts/replay-victim.mjs --run <runDir> --missed-arbs --top 20
 *   node scripts/replay-victim.mjs --run <runDir> --tx 0xd61f4f4b... --export-regression-fixture /tmp/case.json
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { tsImport } from "../listener/node_modules/tsx/dist/esm/api/index.mjs";

const USAGE =
  "Usage: node scripts/replay-victim.mjs --run <runDir> [--summary] [--tx <hash>] [--stream <name> --seq <n>] [--missed-arbs] [--top <n>] [--replay-exact] [--rpc-url <url>] [--archive-rpc-file <file>] [--export-regression-fixture <file>] [--json]";

function readRpcUrlFromFile(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    return raw.MAINNET_RPC_URL ?? raw.rpcUrl ?? raw.url ?? null;
  } catch {
    return null;
  }
}

function replacer(_k, v) {
  return typeof v === "bigint" ? v.toString() : v;
}

async function main() {
  const { values } = parseArgs({
    options: {
      run: { type: "string" },
      summary: { type: "boolean", default: false },
      tx: { type: "string" },
      stream: { type: "string" },
      seq: { type: "string" },
      "missed-arbs": { type: "boolean", default: false },
      top: { type: "string", default: "20" },
      "max-blocks": { type: "string", default: "120" },
      "replay-exact": { type: "boolean", default: false },
      "rpc-url": { type: "string" },
      "archive-rpc-file": { type: "string", default: "/home/eunice/ds-rpc.json" },
      "export-regression-fixture": { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });

  if (values.help || !values.run) {
    console.log(USAGE);
    process.exit(values.help ? 0 : 1);
  }

  const runDir = resolve(values.run);
  if (!existsSync(runDir)) {
    console.error(`Run directory not found: ${runDir}`);
    process.exit(1);
  }

  const modUrl = pathToFileURL(
    resolve(new URL("../listener/src/searcher/backrun/victim-replay-engine.ts", import.meta.url).pathname),
  ).href;
  const engine = await tsImport(modUrl, import.meta.url);

  const localRpcUrl =
    values["rpc-url"] ??
    readRpcUrlFromFile("/opt/mev-cloud/manual-live/rpc-private.json") ??
    "http://127.0.0.1:8545";
  const archiveRpcUrl = readRpcUrlFromFile(values["archive-rpc-file"]);
  const localRpc = engine.createSimpleJsonRpcClient(localRpcUrl);
  const archiveRpc =
    archiveRpcUrl && archiveRpcUrl !== localRpcUrl ? engine.createSimpleJsonRpcClient(archiveRpcUrl) : null;

  const loaded = engine.loadUnifiedRunTraces(runDir);
  const output = {};

  if (values.summary || (!values.tx && !values.stream && !values["missed-arbs"])) {
    output.summary = engine.summarizeRunStalls(runDir, loaded);
  }

  if (values.tx) {
    const q = values.tx.toLowerCase();
    const matched = loaded.traces.find(
      (t) =>
        t.victimTxHash?.toLowerCase() === q ||
        (t.victimTxHash && q.startsWith(t.victimTxHash.toLowerCase())) ||
        (t.victimTxHash && t.victimTxHash.toLowerCase().startsWith(q)),
    );
    const knownCatalog = engine.loadKnownCatalogAddressesFromRun(runDir);
    const ourWallet = engine.loadOurWalletFromRun(runDir);
    let postmortem = null;
    if (/^0x[0-9a-f]{64}$/.test(q)) {
      postmortem = await engine.runVictimOnChainPostmortem({
        rpc: localRpc,
        victimTxHash: q,
        ourTrace: matched ?? null,
        ourWallet,
        knownCatalogAddresses: knownCatalog,
      });
    }
    let exactReplay = null;
    if (values["replay-exact"] && /^0x[0-9a-f]{64}$/.test(q)) {
      exactReplay = await engine.replayVictimExactAgainstParent({
        localRpc,
        archiveRpc,
        victimTxHash: q,
        knownCatalogAddresses: knownCatalog,
      });
    }
    output.victim = {
      query: q,
      trace: matched ?? null,
      postmortem,
      exactReplay,
    };
    if (values["export-regression-fixture"] && matched) {
      output.exportedFixture = engine.exportVictimRegressionFixture({
        outputPath: values["export-regression-fixture"],
        trace: matched,
        postmortem,
        exactReplay,
      });
    }
  }

  if (values.stream) {
    const seqNum = values.seq !== undefined ? Number(values.seq) : undefined;
    const matched = loaded.traces.filter(
      (t) =>
        t.kind === "state_stream" &&
        t.streamName === values.stream &&
        (seqNum === undefined || t.streamSeq === seqNum),
    );
    output.stateStream = {
      stream: values.stream,
      seq: seqNum ?? null,
      matchedCount: matched.length,
      traces: matched.slice(-10),
    };
  }

  if (values["missed-arbs"]) {
    output.missedArbs = await engine.scanRunMissedArbs({
      runDir,
      rpc: localRpc,
      top: Number(values.top) || 20,
      maxBlocks: Number(values["max-blocks"]) || 120,
    });
  }

  if (values.json) {
    console.log(JSON.stringify(output, replacer, 2));
    return;
  }

  // Human-readable structured report
  if (output.summary) {
    const s = output.summary;
    console.log(`=== Flight Recorder Run Summary (${s.sourceMode}) ===`);
    console.log(`runDir:       ${s.runDir}`);
    console.log(`totalTraces:  ${s.totalTraces}  submitted: ${s.submittedCount}`);
    console.log(
      `latencyMs:    stateStream p50=${s.latencyMs.stateStreamP50 ?? "na"}ms p90=${s.latencyMs.stateStreamP90 ?? "na"}ms | backrun p50=${s.latencyMs.backrunP50 ?? "na"}ms p90=${s.latencyMs.backrunP90 ?? "na"}ms`,
    );
    console.log("bySource:", JSON.stringify(s.bySource));
    console.log("byStage: ", JSON.stringify(s.byStage));
    console.log("byStall: ", JSON.stringify(s.byStall));
    console.log("");
  }
  if (output.victim) {
    const { trace, postmortem, exactReplay } = output.victim;
    console.log(`=== Victim Inspection: ${output.victim.query} ===`);
    if (trace) {
      console.log(
        `trace: source=${trace.source} targetBlock=${trace.targetBlock} stage=${trace.terminalStage} stall=${trace.stallName} total=${trace.totalMs}ms submitted=${trace.submitted}`,
      );
      console.log("timingsMs:", JSON.stringify(trace.timingsMs));
      for (const w of trace.waterfall) {
        console.log(`  [${w.stageName}] ${w.stallName} elapsed=${(w.elapsedUs / 1000).toFixed(2)}ms`);
      }
    } else {
      console.log("trace: NOT FOUND in run records (dropped before eval or never received)");
    }
    if (postmortem) {
      console.log(`postmortem: verdict=${postmortem.verdict} block=${postmortem.includedBlockNumber} txIndex=${postmortem.victimTxIndex}`);
      console.log(`  detail: ${postmortem.explanation}`);
      if (postmortem.uncoveredEmitters.length > 0) {
        console.log(`  uncoveredVictimPools: ${postmortem.uncoveredEmitters.join(", ")}`);
      }
      if (postmortem.onChainWinner) {
        const w = postmortem.onChainWinner;
        console.log(
          `  onChainWinner: tx=${w.txHash} pos=#${w.txIndex} priorityFee=${w.priorityFeePaidWei} wei sharedPools=${w.sharedNonTokenPools.length} winnerOnlyPools=${w.winnerOnlyNonTokenPools.length}`,
        );
      }
    }
    if (exactReplay) {
      console.log(
        `exactReplay (${exactReplay.rpcSource}): parent=${exactReplay.parentBlockNumber} success=${exactReplay.victimSimulatedSuccess} gas=${exactReplay.victimGasUsed} wall=${exactReplay.simWallMs}ms emitters=${exactReplay.nonTokenEmitters.length} uncovered=${exactReplay.uncoveredAddresses.length}`,
      );
    }
    if (output.exportedFixture) {
      console.log(`exportedFixture: ${output.exportedFixture}`);
    }
    console.log("");
  }
  if (output.stateStream) {
    console.log(`=== State-Stream Inspection (${output.stateStream.stream} seq=${output.stateStream.seq}) ===`);
    for (const t of output.stateStream.traces) {
      console.log(
        `  seq=${t.streamSeq} target=${t.targetBlock} stage=${t.terminalStage} stall=${t.stallName} total=${t.totalMs}ms submitted=${t.submitted} timings=${JSON.stringify(t.timingsMs)}`,
      );
    }
    console.log("");
  }
  if (output.missedArbs) {
    const m = output.missedArbs;
    console.log(
      `=== On-Chain Missed Backruns Scan (${m.blocksScanned} blocks, ${m.totalOnChainBackrunsDetected} on-chain backruns detected) ===`,
    );
    console.log("verdictCounts:", JSON.stringify(m.verdictCounts));
    for (let i = 0; i < m.topMissed.length; i++) {
      const item = m.topMissed[i];
      const w = item.onChainWinner;
      console.log(
        `  #${i + 1} block=${item.includedBlockNumber} verdict=${item.verdict} victim=${item.victimTxHash} winner=${w?.txHash ?? "na"} fee=${w?.priorityFeePaidWei ?? 0n}wei` +
          (item.ourTraceSummary ? ` | OURS: ${item.ourTraceSummary}` : " | OURS: unseen"),
      );
    }
  }
}

main().catch((err) => {
  console.error(`[replay-victim] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
