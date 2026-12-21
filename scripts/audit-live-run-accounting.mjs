#!/usr/bin/env node
import { existsSync, lstatSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { tsImport } from "../listener/node_modules/tsx/dist/esm/api/index.mjs";

const USAGE =
  "Usage: node scripts/audit-live-run-accounting.mjs (--run-dir <dir> | --shadow-log <file> [--frames-log <file>] [--evidence-log <file>]) [--json]";

function scrubSafeText(text, redactBuilderTextFn) {
  const base = typeof redactBuilderTextFn === "function" ? redactBuilderTextFn(String(text)) : String(text);
  return base
    .replace(/wss?:\/\/[^\s"'<>\\]+/gi, "[redacted-ws-url]")
    .replace(/https?:\/\/[^\s"'<>\\]+/gi, "[redacted-url]");
}

function assertExistingFile(filePath, flagName) {
  const resolved = resolve(filePath);
  if (!existsSync(resolved) || !lstatSync(resolved).isFile()) {
    throw new Error(`${flagName} file not found: ${flagName}`);
  }
  return resolved;
}

function assertExistingDir(dirPath) {
  const resolved = resolve(dirPath);
  if (!existsSync(resolved) || !lstatSync(resolved).isDirectory()) {
    throw new Error("--run-dir directory not found");
  }
  return resolved;
}

function formatHumanSummary(summary) {
  const lines = [
    "=== Live Run Submission & Frame Accounting ===",
    `uniqueSubmissions:         ${summary.uniqueSubmissions}`,
    `dynamicReusedWaves:        ${summary.dynamicReusedWaves}`,
    `submittedStateStreamWaves: ${summary.submittedStateStreamWaves}`,
    `matchedSubmittedFrames:    ${summary.matchedSubmittedFrames}`,
    `submittedFrameCoveragePct: ${summary.submittedFrameCoveragePct}%`,
    `cancelledSubmissions:      ${summary.cancelledSubmissions}`,
    `unmatchedSubmissionIds:    ${
      summary.unmatchedSubmissionIds.length > 0 ? summary.unmatchedSubmissionIds.join(", ") : "none"
    }`,
    "perBuilderCounts:",
  ];
  const builders = Object.keys(summary.perBuilderCounts).sort();
  if (builders.length === 0) {
    lines.push("  (none)");
  } else {
    for (const b of builders) {
      const c = summary.perBuilderCounts[b];
      lines.push(
        `  ${b}: sent=${c.sent} accepted=${c.accepted} rejected=${c.rejected} cancelled=${c.cancelled} uniqueSubmissions=${c.uniqueSubmissions}`,
      );
    }
  }
  return lines.join("\n");
}

export async function runAuditLiveRunAccountingCli(
  argv = process.argv.slice(2),
  io = { stdout: (line) => console.log(line), stderr: (line) => console.error(line) },
) {
  const { redactBuilderText } = await tsImport(
    "../listener/src/shared/builder-observations.ts",
    import.meta.url,
  );
  const { summarizeRunSubmissionAndFrameAccounting } = await tsImport(
    "../listener/src/searcher/orderflow/orderflow-evidence.ts",
    import.meta.url,
  );

  try {
    const parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        "run-dir": { type: "string" },
        "shadow-log": { type: "string" },
        "frames-log": { type: "string" },
        "evidence-log": { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    const v = parsed.values;
    if (v.help) {
      io.stdout(USAGE);
      return { ok: true, summary: null };
    }

    const hasRunDir = typeof v["run-dir"] === "string" && v["run-dir"].trim().length > 0;
    const hasExplicitLogs =
      (typeof v["shadow-log"] === "string" && v["shadow-log"].trim().length > 0) ||
      (typeof v["frames-log"] === "string" && v["frames-log"].trim().length > 0) ||
      (typeof v["evidence-log"] === "string" && v["evidence-log"].trim().length > 0);

    if (!hasRunDir && !hasExplicitLogs) {
      throw new Error(USAGE);
    }

    const accountingInput = {
      ...(hasRunDir ? { runDir: assertExistingDir(v["run-dir"].trim()) } : {}),
      ...(v["shadow-log"]?.trim()
        ? { shadowLogPath: assertExistingFile(v["shadow-log"].trim(), "--shadow-log") }
        : {}),
      ...(v["frames-log"]?.trim()
        ? { framesLogPath: assertExistingFile(v["frames-log"].trim(), "--frames-log") }
        : {}),
      ...(v["evidence-log"]?.trim()
        ? { builderEvidenceLogPath: assertExistingFile(v["evidence-log"].trim(), "--evidence-log") }
        : {}),
    };

    const summary = summarizeRunSubmissionAndFrameAccounting(accountingInput);
    const rendered = v.json ? JSON.stringify(summary, null, 2) : formatHumanSummary(summary);
    io.stdout(scrubSafeText(rendered, redactBuilderText));
    return { ok: true, summary };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(scrubSafeText(msg, redactBuilderText));
    return { ok: false, summary: null };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runAuditLiveRunAccountingCli().then((res) => {
    if (!res.ok) process.exitCode = 1;
  });
}
