import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import {
  DEFAULT_CREDIT_SELECTORS,
  classifyPhysicalNonConversionFrame,
  classifyPhysicalNonConversionFrameWithFlow,
  createLightweightTxFlowIndex,
  createPhysicalTxContext,
  filterPhysicallyValidDiscoveredEdges,
} from "./live-conversion-physics.mjs";

const sha256Hex = (s) => createHash("sha256").update(s).digest("hex");

export const GCS_SECRET_PLACEHOLDER = "/*__MEV_GCS_SECRET_LINE__*/";

export function injectGcsSecretIntoSql(sql, bearerToken = process.env.MEV_GCS_BEARER_TOKEN) {
  let out = sql;
  const overrideThreads = Number(process.env.MEV_DUCKDB_THREADS ?? "");
  if (Number.isInteger(overrideThreads) && overrideThreads >= 1) {
    out = out.replace(/SET threads = \d+;/g, `SET threads = ${overrideThreads};`);
  }
  const memLimit = String(process.env.MEV_DUCKDB_MEMORY_LIMIT ?? "").trim();
  if (memLimit && !out.includes("SET memory_limit")) {
    out = out.replace(/(SET threads = \d+;\n)/, `$1SET memory_limit = '${memLimit.replaceAll("'", "''")}';\n`);
  }
  if (!out.includes(GCS_SECRET_PLACEHOLDER)) return out;
  const tok = String(bearerToken ?? "").trim();
  if (!tok) {
    throw new Error("MEV_GCS_BEARER_TOKEN is required to run GCS DuckDB SQL");
  }
  return out.replaceAll(
    GCS_SECRET_PLACEHOLDER,
    `CREATE OR REPLACE SECRET gcs_tok (TYPE GCS, BEARER_TOKEN '${tok.replaceAll("'", "''")}');`,
  );
}

function cmpNullableAsc(a, b) {
  if (a === b) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  return a < b ? -1 : 1;
}

function compareExamples(a, b) {
  const aNoConflict = a.conflictingFlow?.tokenIn == null ? 1 : 0;
  const bNoConflict = b.conflictingFlow?.tokenIn == null ? 1 : 0;
  if (aNoConflict !== bNoConflict) return aNoConflict - bNoConflict;
  let c = cmpNullableAsc(a.txHash, b.txHash);
  if (c !== 0) return c;
  c = cmpNullableAsc(a.callPath, b.callPath);
  if (c !== 0) return c;
  return cmpNullableAsc(a.receiptIndices, b.receiptIndices);
}

function isNewerFundingWitness(candidate, incumbent) {
  const bnA = Number(candidate.block_number);
  const bnB = Number(incumbent.block_number);
  if (bnA !== bnB) return bnA > bnB;
  const tiA = Number(candidate.transaction_index);
  const tiB = Number(incumbent.transaction_index);
  if (tiA !== tiB) return tiA > tiB;
  const taA = String(candidate.trace_address ?? "");
  const taB = String(incumbent.trace_address ?? "");
  return taA < taB;
}

function fundingPartitionKey(r) {
  const failure = r.failure ?? null;
  return JSON.stringify([
    r.offerKey ?? null,
    failure,
    failure === null ? null : r.provider.toLowerCase(),
    failure === null ? null : r.selector.toLowerCase(),
  ]);
}

const isParquetEngineWorker =
  parentPort !== null &&
  workerData != null &&
  typeof workerData === "object" &&
  workerData.__isCustomParquetWorker !== true &&
  (workerData.__isParquetTraceWorker === true ||
    "udfBody" in workerData ||
    "fundingUdfBody" in workerData ||
    "mapRowBody" in workerData);

const compiledTraceFlowsCache = new Map();
function resolveTraceFlowsFn(udfBody) {
  if (udfBody) {
    let fn = compiledTraceFlowsCache.get(udfBody);
    if (!fn) {
      fn = new Function("frames", "logs", udfBody);
      compiledTraceFlowsCache.set(udfBody, fn);
    }
    return fn;
  }
  if (workerData?.udfBody) {
    return resolveTraceFlowsFn(workerData.udfBody);
  }
  throw new Error("missing udfBody for traceFlows");
}

const compiledFundingFnCache = new Map();
function resolveFundingFn(fundingUdfBody) {
  if (fundingUdfBody) {
    let fn = compiledFundingFnCache.get(fundingUdfBody);
    if (!fn) {
      fn = new Function("target", "input", fundingUdfBody);
      compiledFundingFnCache.set(fundingUdfBody, fn);
    }
    return fn;
  }
  if (workerData?.fundingUdfBody) {
    return resolveFundingFn(workerData.fundingUdfBody);
  }
  throw new Error("missing fundingUdfBody for fundingOffers");
}

const defaultDuckdbBin = workerData?.duckdbBin || process.env.DUCKDB_BIN || "duckdb";

let duckdbTmpSeq = 0;

export async function streamDuckDbJsonLines(bin, sql, onRow) {
  const tmpDir = `/tmp/mev_duck_${process.pid}_${++duckdbTmpSeq}`;
  const sqlWithTmp = `SET temp_directory = '${tmpDir}';\n${sql}`;
  const effectiveSql = injectGcsSecretIntoSql(sqlWithTmp);
  const child = spawn(bin, ["-jsonlines"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 32768) stderr += chunk;
    });
    child.stdin.end(effectiveSql);

    child.stdout.setEncoding("utf8");
    let rowError = null;
    let killedByWorker = false;
    let remainder = "";
    const abortOnRowError = (err) => {
      rowError = err;
      if (child.exitCode === null && child.signalCode === null) {
        killedByWorker = true;
        child.kill("SIGTERM");
      }
    };
    child.stdout.on("data", (chunk) => {
      if (rowError) return;
      let start = 0;
      let nl = chunk.indexOf("\n", start);
      if (nl === -1) {
        remainder += chunk;
        return;
      }
      const firstLine = remainder ? remainder + chunk.slice(0, nl) : chunk.slice(0, nl);
      remainder = "";
      if (firstLine) {
        const cleanFirst = firstLine.endsWith("\r") ? firstLine.slice(0, -1) : firstLine;
        if (cleanFirst) {
          try {
            onRow(JSON.parse(cleanFirst));
          } catch (err) {
            abortOnRowError(err);
            return;
          }
        }
      }
      start = nl + 1;
      while ((nl = chunk.indexOf("\n", start)) !== -1) {
        const rawLine = chunk.slice(start, nl);
        start = nl + 1;
        const clean = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!clean) continue;
        try {
          onRow(JSON.parse(clean));
        } catch (err) {
          abortOnRowError(err);
          return;
        }
      }
      if (start < chunk.length) {
        remainder = chunk.slice(start);
      }
    });
    child.stdout.on("end", () => {
      if (rowError || !remainder) return;
      const clean = remainder.endsWith("\r") ? remainder.slice(0, -1) : remainder;
      remainder = "";
      if (!clean) return;
      try {
        onRow(JSON.parse(clean));
      } catch (err) {
        rowError = err;
      }
    });

    const { code: exitCode, signal: exitSignal } = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => resolve({ code, signal }));
    });

    const errText = stderr.trim();
    if (!killedByWorker && exitSignal) {
      throw new Error(`duckdb terminated by signal ${exitSignal}${errText ? `: ${errText}` : ""}`);
    }
    if (exitCode !== 0 && exitCode !== null) {
      throw new Error(`duckdb exited with code ${exitCode}: ${errText}`);
    }
    if (rowError) {
      const suffix = exitSignal ? ` [signal=${exitSignal}]` : "";
      throw errText
        ? new Error(
            `duckdb stream error (${errText})${suffix}: ${rowError instanceof Error ? rowError.message : String(rowError)}`,
          )
        : suffix
          ? new Error(`duckdb stream error${suffix}: ${rowError instanceof Error ? rowError.message : String(rowError)}`)
          : rowError;
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function topUncoveredFromMap(map, limit) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, limit)
    .map(([target, count]) => ({ target, count }));
}

function isSameCallSubtree(a, b) {
  if (a === b) return true;
  if (a === "" || b === "") return true;
  return a.startsWith(b + ",") || b.startsWith(a + ",");
}

export async function runEdgesAndCensusTask(task, workerInit = {}) {
  const {
    duckdbSql,
    duckdbSqls,
    selectors = [],
    edgeSelectors,
    allSelectors = false,
    censusOnly = false,
    uncoveredLimit = 200,
    hasExecutionParams = true,
    hasHookData = true,
    includePhysicalExclusion = false,
    allowedDiscoveryTopics = workerInit.allowedDiscoveryTopics,
  } = task;

  const duckdbBin = task.duckdbBin || workerInit.duckdbBin || defaultDuckdbBin;
  const rawUdfBody = task.udfBody ?? workerInit.udfBody;
  const traceFlowsFn = resolveTraceFlowsFn(rawUdfBody);
  const creditSelectorSet = new Set(DEFAULT_CREDIT_SELECTORS);
  const extraCredit = task.creditSelectors ?? workerInit.creditSelectors;
  if (Array.isArray(extraCredit)) {
    for (const s of extraCredit) creditSelectorSet.add(String(s).toLowerCase());
  }
  const creditListMatch = /\bconst familyCreditSelectors=(\[[^\n]+\]);/.exec(String(rawUdfBody ?? ""));
  if (creditListMatch?.[1]) {
    try {
      for (const s of JSON.parse(creditListMatch[1])) {
        creditSelectorSet.add(String(s).toLowerCase());
      }
    } catch {}
  }
  const rulesMatch = /\bconst familyRules=(\{[^\n]+\});/.exec(String(rawUdfBody ?? ""));
  if (rulesMatch?.[1]) {
    try {
      const parsedRules = JSON.parse(rulesMatch[1]);
      for (const [sel, r] of Object.entries(parsedRules)) {
        if (r?.domain === "credit") creditSelectorSet.add(sel.toLowerCase());
      }
    } catch {}
  }

  const sortedSelectors = [...new Set(selectors.map((s) => s.toLowerCase()))].sort();
  const selectorSet = new Set(sortedSelectors);
  const edgeSelectorSet = Array.isArray(edgeSelectors)
    ? new Set(edgeSelectors.map((s) => String(s).toLowerCase()))
    : selectorSet;
  const skipEdges = censusOnly || (!allSelectors && edgeSelectorSet.size === 0);
  const sqlList = Array.isArray(duckdbSqls) && duckdbSqls.length > 0 ? duckdbSqls : [duckdbSql];
  const allowedTopicSet =
    Array.isArray(allowedDiscoveryTopics) && allowedDiscoveryTopics.length > 0
      ? new Set(allowedDiscoveryTopics.map((t) => String(t).toLowerCase()))
      : null;

  const censusAcc = new Map();
  for (const s of sortedSelectors) {
    censusAcc.set(s, {
      selectorTxCount: 0,
      coveredTxCount: 0,
      rawFullyCoveredTxCount: 0,
      fullyCoveredTxCount: 0,
      classifiedExcludedTxCount: 0,
      selectorCallCount: 0,
      preDedupDiscoveredCallCount: 0,
      classifiedExcludedCallCount: 0,
      classifiedExcludedByReason: {},
      uncoveredByTarget: new Map(),
      rawUncoveredByTarget: new Map(),
      crossFamilyCollisionBuckets: new Map(),
    });
  }

  const edgeAcc = new Map();
  const addrRe = /^0x[0-9a-f]{40}$/;

  const onTraceRow = (row) => {
    if (!Array.isArray(row.frames)) return;
    const txHash = row.txHash;
    const frames = row.frames;
    const logs = row.logs || [];

    for (let i = 1; i < logs.length; i++) {
      if (logs[i].idx < logs[i - 1].idx) {
        logs.sort((a, b) => a.idx - b.idx);
        break;
      }
    }

    let discoveryLogs = logs;
    if (allowedTopicSet !== null) {
      let hasExtraTopic = false;
      for (let i = 0; i < logs.length; i++) {
        const t0 = logs[i].topics?.[0];
        if (typeof t0 === "string" && !allowedTopicSet.has(t0.toLowerCase())) {
          hasExtraTopic = true;
          break;
        }
      }
      if (hasExtraTopic) {
        discoveryLogs = logs.map((l) => {
          const t0 = l.topics?.[0];
          if (typeof t0 === "string" && !allowedTopicSet.has(t0.toLowerCase())) {
            return { idx: l.idx, emitter: l.emitter, topics: [], data: null };
          }
          return l;
        });
      }
    }

    const rawDiscovered = traceFlowsFn(frames, discoveryLogs) || [];
    let txFlowIdx = null;
    let txPhysicalCtx = null;
    const getTxPhysicalCtx = () => {
      if (txPhysicalCtx === null) {
        txPhysicalCtx = txFlowIdx ? txFlowIdx.getFullCtx() : createPhysicalTxContext(frames, logs);
      }
      return txPhysicalCtx;
    };
    const discovered =
      rawDiscovered.length > 0
        ? (
            (txFlowIdx = createLightweightTxFlowIndex(frames, logs, null)),
            filterPhysicallyValidDiscoveredEdges(rawDiscovered, frames, logs, txFlowIdx, {
              creditSelectors: creditSelectorSet,
            })
          )
        : rawDiscovered;

    const badPrefixes = [];
    for (let i = 0; i < frames.length; i++) {
      const a = frames[i];
      if (a.path !== "" && (!a.ok || a.kind === "staticcall")) {
        badPrefixes.push(a.path + ",");
      }
    }

    const discCounts = new Map();
    for (let i = 0; i < discovered.length; i++) {
      const d = discovered[i];
      if (d && selectorSet.has(d.selector)) {
        const k = d.selector + "\0" + (d.callPath ?? "");
        discCounts.set(k, (discCounts.get(k) ?? 0) + 1);
      }
    }

    let perTxBySel = null;
    let hasAnyUncovered = false;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (f.kind !== "call" || !f.ok || typeof f.target !== "string" || !addrRe.test(f.target)) {
        continue;
      }
      const sig = typeof f.input === "string" ? f.input.slice(0, 10).toLowerCase() : "";
      if (!selectorSet.has(sig)) continue;

      let revertedOrStaticAncestor = false;
      const fPath = f.path ?? "";
      if (fPath !== "") {
        for (let j = 0; j < badPrefixes.length; j++) {
          if (fPath.startsWith(badPrefixes[j])) {
            revertedOrStaticAncestor = true;
            break;
          }
        }
      }
      if (revertedOrStaticAncestor) continue;

      perTxBySel ??= new Map();
      let list = perTxBySel.get(sig);
      if (!list) {
        list = [];
        perTxBySel.set(sig, list);
      }
      const edgesOnCall = discCounts.get(sig + "\0" + fPath) ?? 0;
      if (edgesOnCall === 0) hasAnyUncovered = true;
      list.push({ path: fPath, target: f.target.toLowerCase(), edgesOnCall });
    }

    if (perTxBySel) {
      const physicalCtx =
        includePhysicalExclusion && hasAnyUncovered ? getTxPhysicalCtx() : null;

      for (const [sig, calls] of perTxBySel.entries()) {
        const cEntry = censusAcc.get(sig);
        let txDiscoveredEdges = 0;
        let txCoveredCalls = 0;
        let txExcludedCalls = 0;
        const uncoveredValidCalls = [];

        for (let i = 0; i < calls.length; i++) {
          const c = calls[i];
          if (c.edgesOnCall > 0) {
            txDiscoveredEdges += c.edgesOnCall;
            txCoveredCalls += 1;
          } else if (physicalCtx !== null) {
            cEntry.rawUncoveredByTarget.set(
              c.target,
              (cEntry.rawUncoveredByTarget.get(c.target) ?? 0) + 1,
            );
            const { reason, flow } = classifyPhysicalNonConversionFrameWithFlow(
              { path: c.path },
              physicalCtx,
              {
                creditSelectors: creditSelectorSet,
                realReserveOnly: creditSelectorSet.has(sig),
              },
            );
            if (reason !== null) {
              txExcludedCalls += 1;
              cEntry.classifiedExcludedCallCount += 1;
              cEntry.classifiedExcludedByReason[reason] =
                (cEntry.classifiedExcludedByReason[reason] ?? 0) + 1;
            } else {
              uncoveredValidCalls.push({ ...c, flow });
              cEntry.uncoveredByTarget.set(
                c.target,
                (cEntry.uncoveredByTarget.get(c.target) ?? 0) + 1,
              );
            }
          } else {
            uncoveredValidCalls.push(c);
            cEntry.uncoveredByTarget.set(
              c.target,
              (cEntry.uncoveredByTarget.get(c.target) ?? 0) + 1,
            );
          }
        }

        cEntry.selectorTxCount += 1;
        cEntry.selectorCallCount += calls.length;
        cEntry.preDedupDiscoveredCallCount += txDiscoveredEdges;

        if (txDiscoveredEdges > 0) {
          cEntry.coveredTxCount += 1;
          if (txCoveredCalls === calls.length) {
            cEntry.rawFullyCoveredTxCount += 1;
          }
          if (includePhysicalExclusion) {
            if (txCoveredCalls + txExcludedCalls === calls.length) {
              cEntry.fullyCoveredTxCount += 1;
            }
          } else if (txCoveredCalls === calls.length) {
            cEntry.fullyCoveredTxCount += 1;
          }
        } else if (includePhysicalExclusion && txExcludedCalls === calls.length) {
          cEntry.classifiedExcludedTxCount += 1;
        } else if (uncoveredValidCalls.length > 0) {
          const txClauses = new Set();
          for (let i = 0; i < uncoveredValidCalls.length; i++) {
            const c = uncoveredValidCalls[i];
            const alts = new Set([`${c.target}||*`]);
            if (c.flow) {
              alts.add(`${c.target}|~flow|${c.flow.assetIn}>${c.flow.assetOut}`);
            }
            for (let j = 0; j < discovered.length; j++) {
              const d = discovered[j];
              if (!d || typeof d.selector !== "string") continue;
              const dSel = d.selector.toLowerCase();
              if (dSel === sig) continue;
              if (!isSameCallSubtree(d.callPath ?? "", c.path)) continue;
              const dPoolId = d.poolId == null ? "" : String(d.poolId).toLowerCase();
              const dPoolAddr = String((d.poolId == null ? d.poolAddress : d.selectorTarget) ?? "").toLowerCase();
              if (dPoolAddr) {
                alts.add(`${dPoolAddr}|${dPoolId}|${dSel}`);
              }
            }
            txClauses.add([...alts].sort().join(";"));
          }
          const comboKey = [...txClauses].sort().join("&");
          cEntry.crossFamilyCollisionBuckets.set(
            comboKey,
            (cEntry.crossFamilyCollisionBuckets.get(comboKey) ?? 0) + 1,
          );
        }
      }
    }

    if (skipEdges) return;

    for (let i = 0; i < discovered.length; i++) {
      const e = discovered[i];
      if (!e || (!allSelectors && !edgeSelectorSet.has(e.selector))) continue;

      const observedPoolAddress = e.poolAddress ?? null;
      const poolId = e.poolId ?? null;
      const poolAddress = poolId === null ? observedPoolAddress : (e.selectorTarget ?? null);
      const tokenIn = e.tokenIn ?? null;
      const tokenOut = e.tokenOut ?? null;
      const selectorTarget = e.selectorTarget ?? null;
      const hookData = e.hookData ?? null;
      const paramPayload = e.paramPayload ?? null;

      const cf = e.conflictingFlow != null
        ? {
            tokenIn: e.conflictingFlow.tokenIn ?? null,
            tokenOut: e.conflictingFlow.tokenOut ?? null,
            evidence: e.conflictingFlow.evidence ?? null,
            receiptIndices: e.conflictingFlow.receiptIndices ?? null,
          }
        : null;

      const ex = {
        txHash,
        selectorTarget,
        observedPoolAddress,
        callPath: e.callPath ?? null,
        innerSwapPath: e.innerSwapPath ?? null,
        ...(hasHookData ? { hookData } : {}),
        receiptIndices: e.receiptIndices ?? null,
        evidence: e.evidence ?? null,
        amountPoolOutRaw: e.amountPoolOutRaw ?? null,
        amountReceivedOutRaw: e.amountReceivedOutRaw ?? null,
        amountVenueInRaw: e.amountVenueInRaw ?? null,
        amountPayerInRaw: e.amountPayerInRaw ?? null,
        conflictingFlow: cf,
      };

      const groupKey = [
        e.selector,
        poolAddress ?? "",
        poolId ?? "",
        tokenIn ?? "",
        tokenOut ?? "",
      ].join("\t");

      let g = edgeAcc.get(groupKey);
      if (!g) {
        const paramSha = paramPayload !== null ? sha256Hex(paramPayload) : null;
        g = {
          selector: e.selector,
          poolAddress,
          poolId,
          tokenIn,
          tokenOut,
          count: 1,
          targetNonNull: selectorTarget !== null ? 1 : 0,
          minTarget: selectorTarget,
          maxTarget: selectorTarget,
          hookNonNull: hookData !== null ? 1 : 0,
          minHook: hookData,
          maxHook: hookData,
          paramNonNull: paramPayload !== null ? 1 : 0,
          paramNull: paramPayload === null ? 1 : 0,
          minParamSha: paramSha,
          maxParamSha: paramSha,
          sampleParam: paramPayload,
          evidenceSet: new Set(e.evidence != null ? [e.evidence] : []),
          bestExample: ex,
        };
        edgeAcc.set(groupKey, g);
      } else {
        g.count += 1;
        if (selectorTarget !== null) {
          g.targetNonNull += 1;
          if (g.minTarget === null || selectorTarget < g.minTarget) g.minTarget = selectorTarget;
          if (g.maxTarget === null || selectorTarget > g.maxTarget) g.maxTarget = selectorTarget;
        }
        if (hookData !== null) {
          g.hookNonNull += 1;
          if (g.minHook === null || hookData < g.minHook) g.minHook = hookData;
          if (g.maxHook === null || hookData > g.maxHook) g.maxHook = hookData;
        }
        if (paramPayload !== null) {
          const pSha = sha256Hex(paramPayload);
          g.paramNonNull += 1;
          if (g.minParamSha === null || pSha < g.minParamSha) g.minParamSha = pSha;
          if (g.maxParamSha === null || pSha > g.maxParamSha) g.maxParamSha = pSha;
          if (g.sampleParam === null) g.sampleParam = paramPayload;
        } else {
          g.paramNull += 1;
        }
        if (e.evidence != null) g.evidenceSet.add(e.evidence);
        if (compareExamples(ex, g.bestExample) < 0) {
          g.bestExample = ex;
        }
      }
    }
  };

  const effectiveSqlList = (() => {
    const nonEmpty = sqlList.filter((s) => typeof s === "string" && s.trim().length > 0);
    if (nonEmpty.length === 0) return [];
    if (nonEmpty.some((s) => s.includes("gs://") || s.includes(GCS_SECRET_PLACEHOLDER))) {
      return nonEmpty;
    }
    let sharedPreamble = null;
    let sharedSelect = null;
    let sharedWhere = null;
    const allFileTokens = [];
    const stmtRe = /^SELECT\n([\s\S]*?)\nFROM read_parquet\(\[([^\]]+)\]\)\nWHERE ([\s\S]*?)$/;
    for (const sqlItem of nonEmpty) {
      const selPos = sqlItem.indexOf("\nSELECT\n");
      const startsSel = sqlItem.startsWith("SELECT\n");
      if (selPos < 0 && !startsSel) return nonEmpty;
      const pre = startsSel ? "" : sqlItem.slice(0, selPos + 1);
      const body = startsSel ? sqlItem : sqlItem.slice(selPos + 1);
      if (sharedPreamble === null) sharedPreamble = pre;
      else if (sharedPreamble !== pre) return nonEmpty;
      const parts = body
        .split(/;\s*(?:\r?\n|$)/)
        .map((p) => p.trim())
        .filter(Boolean);
      if (parts.length === 0) return nonEmpty;
      for (const p of parts) {
        const m = stmtRe.exec(p);
        if (!m) return nonEmpty;
        if (sharedSelect === null) {
          sharedSelect = m[1];
          sharedWhere = m[3];
        } else if (sharedSelect !== m[1] || sharedWhere !== m[3]) {
          return nonEmpty;
        }
        allFileTokens.push(m[2]);
      }
    }
    if (allFileTokens.length <= 1) return nonEmpty;
    // Coalesce all tasks into one single DuckDB process while keeping 4 shards per SELECT statement so peak ZSTD buffer stays <1 GiB
    const mergedStmts = [];
    const chunksPerStmt = 1;
    for (let i = 0; i < allFileTokens.length; i += chunksPerStmt) {
      const joinedFiles = allFileTokens.slice(i, i + chunksPerStmt).join(",");
      mergedStmts.push(
        `SELECT\n${sharedSelect}\nFROM read_parquet([${joinedFiles}])\nWHERE ${sharedWhere};`,
      );
    }
    return [`${sharedPreamble}${mergedStmts.join("\n")}\n`];
  })();

  for (const sqlItem of effectiveSqlList) {
    await streamDuckDbJsonLines(duckdbBin, sqlItem, onTraceRow);
  }

  const censusOut = {};
  for (const [sel, c] of censusAcc.entries()) {
    censusOut[sel] = {
      ...(includePhysicalExclusion ? { censusSchemaVersion: 2 } : {}),
      selectorTxCount: c.selectorTxCount,
      coveredTxCount: c.coveredTxCount,
      ...(includePhysicalExclusion ? { rawFullyCoveredTxCount: c.rawFullyCoveredTxCount } : {}),
      fullyCoveredTxCount: c.fullyCoveredTxCount,
      ...(includePhysicalExclusion ? { classifiedExcludedTxCount: c.classifiedExcludedTxCount } : {}),
      selectorCallCount: c.selectorCallCount,
      preDedupDiscoveredCallCount: c.preDedupDiscoveredCallCount,
      ...(includePhysicalExclusion
        ? {
            classifiedExcludedCallCount: c.classifiedExcludedCallCount,
            classifiedExcludedByReason: { ...c.classifiedExcludedByReason },
            rawUncoveredTargets: topUncoveredFromMap(c.rawUncoveredByTarget, Math.min(25, uncoveredLimit)),
          }
        : {}),
      uncoveredTargets: topUncoveredFromMap(c.uncoveredByTarget, uncoveredLimit),
      ...(c.crossFamilyCollisionBuckets.size > 0
        ? {
            crossFamilyCollisionBuckets: Object.fromEntries(
              [...c.crossFamilyCollisionBuckets.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
            ),
          }
        : {}),
    };
  }

  const edgesOut = [];
  if (!skipEdges) {
    for (const g of edgeAcc.values()) {
      const callTarget = g.targetNonNull > 0 && g.minTarget === g.maxTarget ? g.minTarget : null;
      const hookDataState =
        g.hookNonNull === 0 ? "absent" : g.minHook === g.maxHook ? "uniform" : "nonuniform";
      const hookData = hookDataState === "uniform" ? g.minHook : null;
      const paramConsensus =
        g.paramNonNull === 0
          ? "not-declared"
          : g.paramNull > 0 || g.minParamSha !== g.maxParamSha
            ? "nonuniform"
            : "uniform";
      const executionParams = paramConsensus === "uniform" ? g.sampleParam : null;
      const evidenceTypes = [...g.evidenceSet].sort();

      edgesOut.push({
        selector: g.selector,
        poolAddress: g.poolAddress,
        poolId: g.poolId,
        tokenIn: g.tokenIn,
        tokenOut: g.tokenOut,
        callTarget,
        observedTargetSelector: true,
        verified: false,
        observations: String(g.count),
        ...(hasHookData ? { hookData, hookDataState } : {}),
        ...(hasExecutionParams ? { paramConsensus, executionParams } : {}),
        evidenceTypes,
        example: g.bestExample,
      });
    }
  }

  return { edges: edgesOut, census: censusOut };
}

export async function runFundingTask(task, workerInit = {}) {
  const { duckdbSql, rules } = task;
  const duckdbBin = task.duckdbBin || workerInit.duckdbBin || defaultDuckdbBin;
  const fundingRowsFn = resolveFundingFn(task.fundingUdfBody ?? workerInit.fundingUdfBody);
  const rulesBySelector = new Map(rules.map((r) => [r.selector.toLowerCase(), r]));
  const relevantSigs = new Set();
  for (const r of rules) {
    relevantSigs.add(r.selector.toLowerCase());
    relevantSigs.add(r.callback.toLowerCase());
  }

  const byKey = new Map();

  await streamDuckDbJsonLines(duckdbBin, duckdbSql, (tx) => {
    if (!Array.isArray(tx.traces)) return;
    const traces = tx.traces;
    const failed = [];
    for (let i = 0; i < traces.length; i++) {
      if (traces[i].status !== 1) {
        failed.push(traces[i].trace_address ?? "");
      }
    }

    const isCommitted = (tracePath) => {
      if (tracePath == null) return false;
      for (let i = 0; i < failed.length; i++) {
        const p = failed[i];
        if (p == null || p === "" || tracePath === p || tracePath.indexOf(p + ",") === 0) return false;
      }
      return true;
    };

    const calls = [];
    for (let i = 0; i < traces.length; i++) {
      const f = traces[i];
      if (f.trace_type !== "call" || f.call_type !== "call" || f.status !== 1) continue;
      const sig = typeof f.input === "string" ? f.input.slice(0, 10) : "";
      if (!relevantSigs.has(sig)) continue;
      const traceAddr = f.trace_address ?? "";
      if (!isCommitted(traceAddr)) continue;
      calls.push({
        trace_address: traceAddr,
        from_address: f.from_address,
        to_address: f.to_address,
        input: f.input,
        sig,
      });
    }

    const fundingFrames = [];
    for (const c of calls) {
      const rule = rulesBySelector.get(c.sig);
      if (rule) {
        fundingFrames.push({
          ...c,
          provider: c.to_address,
          selector: rule.selector,
          callback: rule.callback,
        });
      }
    }
    if (fundingFrames.length === 0) return;

    const callbacksByFundingPath = new Map();
    for (const c of calls) {
      let bestOwner = null;
      for (const f of fundingFrames) {
        if (
          c.from_address === f.provider &&
          c.sig === f.callback &&
          c.trace_address !== f.trace_address &&
          (f.trace_address === "" || c.trace_address.startsWith(f.trace_address + ","))
        ) {
          if (!bestOwner || f.trace_address.length > bestOwner.trace_address.length) {
            bestOwner = f;
          }
        }
      }
      if (bestOwner) {
        let list = callbacksByFundingPath.get(bestOwner.trace_address);
        if (!list) {
          list = [];
          callbacksByFundingPath.set(bestOwner.trace_address, list);
        }
        list.push(c.trace_address);
      }
    }

    for (const f of fundingFrames) {
      const cbs = callbacksByFundingPath.get(f.trace_address);
      let callback_path = null;
      if (cbs && cbs.length > 0) {
        cbs.sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
        callback_path = cbs[0];
      }

      const rawOutputs =
        callback_path === null
          ? [JSON.stringify({ failure: "no-committed-provider-callback" })]
          : fundingRowsFn(f.provider, f.input);

      for (const rawJson of rawOutputs) {
        const parsed = JSON.parse(rawJson);
        const item =
          parsed.failure == null
            ? {
                offerKey: parsed.offerKey,
                asset: parsed.asset,
                provider: f.provider,
                selector: f.selector,
                callback: f.callback,
                block_number: Number(tx.block_number),
                block_hash: tx.block_hash,
                tx_hash: tx.tx_hash,
                transaction_index: Number(tx.transaction_index),
                trace_address: f.trace_address,
                callback_path,
                input: f.input,
                observations: 1,
              }
            : {
                failure: parsed.failure,
                provider: f.provider,
                selector: f.selector,
                callback: f.callback,
                block_number: Number(tx.block_number),
                block_hash: tx.block_hash,
                tx_hash: tx.tx_hash,
                transaction_index: Number(tx.transaction_index),
                trace_address: f.trace_address,
                callback_path,
                observations: 1,
              };

        const k = fundingPartitionKey(item);
        const cur = byKey.get(k);
        if (!cur) {
          byKey.set(k, item);
        } else {
          const obs = cur.observations + 1;
          const winner = isNewerFundingWitness(item, cur) ? item : cur;
          byKey.set(k, { ...winner, observations: obs });
        }
      }
    }
  });

  return { rows: [...byKey.values()] };
}

export async function runSqlRowsTask(task, workerInit = {}) {
  const duckdbBin = task.duckdbBin || workerInit.duckdbBin || defaultDuckdbBin;
  const rows = [];
  await streamDuckDbJsonLines(duckdbBin, task.duckdbSql, (row) => {
    rows.push(row);
  });
  return { rows };
}

export async function runCustomJsMapTask(task, workerInit = {}) {
  const duckdbBin = task.duckdbBin || workerInit.duckdbBin || defaultDuckdbBin;
  const initStateBody = task.initStateBody ?? workerInit.initStateBody ?? "return {};";
  const mapRowBody = task.mapRowBody ?? workerInit.mapRowBody;
  const finalizeBatchBody = task.finalizeBatchBody ?? workerInit.finalizeBatchBody ?? "return state;";
  if (!mapRowBody) {
    throw new Error("custom_js_map task requires mapRowBody");
  }
  const initFn = new Function("workerInit", "helpers", initStateBody);
  const mapFn = new Function("row", "state", "helpers", mapRowBody);
  const finalizeFn = new Function("state", "helpers", finalizeBatchBody);
  const helpers = { createPhysicalTxContext, classifyPhysicalNonConversionFrame, sha256Hex };
  const state = initFn(workerInit, helpers);
  await streamDuckDbJsonLines(duckdbBin, task.duckdbSql, (row) => {
    mapFn(row, state, helpers);
  });
  return { batchResult: finalizeFn(state, helpers) };
}

export async function dispatchWorkerTask(msg, workerInit = {}) {
  if (msg.mode === "edges_and_census" || msg.mode === "census_only") {
    return runEdgesAndCensusTask(
      { ...msg, censusOnly: msg.mode === "census_only" },
      workerInit,
    );
  }
  if (msg.mode === "funding") {
    return runFundingTask(msg, workerInit);
  }
  if (msg.mode === "sql_rows") {
    return runSqlRowsTask(msg, workerInit);
  }
  if (msg.mode === "custom_js_map") {
    return runCustomJsMapTask(msg, workerInit);
  }
  throw new Error(`unknown worker mode: ${msg.mode}`);
}

if (isParquetEngineWorker) {
  parentPort.on("message", async (msg) => {
    try {
      if (msg.type === "shutdown") {
        process.exit(0);
      }
      const result = await dispatchWorkerTask(msg, workerData ?? {});
      parentPort.postMessage({ taskId: msg.taskId, ok: true, result });
    } catch (err) {
      parentPort.postMessage({
        taskId: msg.taskId,
        ok: false,
        error: err instanceof Error ? err.stack ?? err.message : String(err),
      });
    }
  });
}

async function runCliMain() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "task-file": { type: "string" },
      "out-file": { type: "string" },
    },
  });
  if (!values["task-file"] || !values["out-file"]) {
    throw new Error("Usage: parquet-trace-worker.mjs --task-file FILE --out-file FILE");
  }
  const spec = JSON.parse(await fsp.readFile(values["task-file"], "utf8"));
  const workerInit = spec.workerInit ?? {};
  const tasks = Array.isArray(spec.tasks) ? spec.tasks : [spec.task];
  let results;
  if (
    spec.coalesceEdgesAndCensus === true &&
    Array.isArray(spec.tasks) &&
    tasks.length > 1 &&
    tasks.every((t) => t && (t.mode === "edges_and_census" || t.mode === "census_only"))
  ) {
    const mergedTask = {
      ...tasks[0],
      duckdbSqls: tasks.map((t) => t.duckdbSql),
    };
    results = [await dispatchWorkerTask(mergedTask, workerInit)];
  } else {
    results = [];
    for (const t of tasks) {
      results.push(await dispatchWorkerTask(t, workerInit));
    }
  }
  const outPayload = Array.isArray(spec.tasks) ? { results } : { result: results[0] };
  const tmpOut = `${values["out-file"]}.tmp-${process.pid}`;
  await fsp.writeFile(tmpOut, JSON.stringify(outPayload));
  await fsp.rename(tmpOut, values["out-file"]);
}

if (
  parentPort === null &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  runCliMain().catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  });
}
