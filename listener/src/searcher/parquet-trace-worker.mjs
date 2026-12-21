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
  inspectPhysicalClaimFrame,
  verifyDiscoveredClaimPhysical0In1OutWithDetail,
} from "./live-conversion-physics.mjs";

const sha256Hex = (s) => createHash("sha256").update(s).digest("hex");

export const GCS_SECRET_PLACEHOLDER = "/*__MEV_GCS_SECRET_LINE__*/";
export const WITNESS_TX_TABLE_PLACEHOLDER = "/*__MEV_WITNESS_TX_TABLE__*/";
export const EXT_ADDR_TABLE_PLACEHOLDER = "/*__MEV_EXT_ADDR_TABLE__*/";

const WETH_MAINNET_LOWER = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const PERMIT2_MAINNET_LOWER = "0x000000000022d473030f116ddee9f6b43ac78ba3";
const ZERO_ADDR_LOWER = "0x0000000000000000000000000000000000000000";
const ERC20_TRANSFER_TOPIC0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ERC20_SETTLEMENT_OR_META_SELECTORS = new Set([
  "0xa9059cbb", // transfer(address,uint256)
  "0x23b872dd", // transferFrom(address,address,uint256)
  "0x095ea7b3", // approve(address,uint256)
  "0x70a08231", // balanceOf(address)
  "0xdd62ed3e", // allowance(address,address)
  "0x313ce567", // decimals()
  "0x18160ddd", // totalSupply()
  "0x06fdde03", // name()
  "0x95d89b41", // symbol()
  "0xd505accf", // permit(...)
  "0x3644e515", // DOMAIN_SEPARATOR()
  "0x7ecebe00", // nonces(address)
]);
const WETH_WRAP_SELECTORS = new Set([
  "0xd0e30db0", // deposit()
  "0x2e1a7d4d", // withdraw(uint256)
]);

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
    const rawBlk = row.blockNumber;
    const blockNumber =
      typeof rawBlk === "number" ? rawBlk : typeof rawBlk === "bigint" ? Number(rawBlk) : null;
    const rawTxIdx = row.transactionIndex;
    const transactionIndex =
      typeof rawTxIdx === "number" ? rawTxIdx : typeof rawTxIdx === "bigint" ? Number(rawTxIdx) : null;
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
        ...(blockNumber !== null && Number.isSafeInteger(blockNumber) && blockNumber >= 0 ? { blockNumber } : {}),
        ...(transactionIndex !== null && Number.isSafeInteger(transactionIndex) && transactionIndex >= 0
          ? { transactionIndex }
          : {}),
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

function expandExtAddrTableSql(rawSql, task, workerInit) {
  let sql = String(rawSql);
  if (sql.includes(EXT_ADDR_TABLE_PLACEHOLDER)) {
    const csvPath = ensureExtAddrsTempCsv(task.extAddressesCompact ?? workerInit.extAddressesCompact ?? "");
    const createExtSql =
      `CREATE OR REPLACE TEMP TABLE _mev_ext_addrs AS SELECT column0 AS addr, '0x000000000000000000000000' || right(column0, 40) AS padded FROM read_csv('${csvPath.replaceAll("'", "''")}', columns={'column0': 'VARCHAR'}, header=false);\n` +
      `CREATE OR REPLACE TEMP TABLE _mev_ext_map AS SELECT map_from_entries(list({'k': addr, 'v': true})) AS m FROM _mev_ext_addrs;`;
    sql = sql.replaceAll(EXT_ADDR_TABLE_PLACEHOLDER, createExtSql);
  }
  return sql;
}

export async function runSqlRowsTask(task, workerInit = {}) {
  const duckdbBin = task.duckdbBin || workerInit.duckdbBin || defaultDuckdbBin;
  const sql = expandExtAddrTableSql(task.duckdbSql, task, workerInit);
  const rows = [];
  await streamDuckDbJsonLines(duckdbBin, sql, (row) => {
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

function decodeTopicAddrLower(word) {
  if (typeof word !== "string" || word.length !== 66 || !/^0x0{24}[0-9a-f]{40}$/i.test(word)) {
    return null;
  }
  return "0x" + word.slice(26).toLowerCase();
}

function isWordAlignedAddrInCalldata(inputHex, addrLower) {
  if (typeof inputHex !== "string" || inputHex.length < 74 || typeof addrLower !== "string" || addrLower.length !== 42) {
    return false;
  }
  const targetWord = "000000000000000000000000" + addrLower.slice(2);
  for (let off = 10; off + 64 <= inputHex.length; off += 64) {
    if (inputHex.slice(off, off + 64) === targetWord) return true;
  }
  return false;
}

function parsePositiveCallValueBigInt(val) {
  if (typeof val !== "string" || val === "" || val === "0" || val === "0x0") return 0n;
  try {
    const n = BigInt(val);
    return n > 0n ? n : 0n;
  } catch {
    return 0n;
  }
}

export function extractPrunedSubtreeFacts(tx, rootPath, poolAddrRaw, tokenInRaw = "", tokenOutRaw = "", poolIdRaw = "") {
  const traces = tx.traces;
  if (!Array.isArray(traces) || traces.length === 0) return null;
  const poolAddr = String(poolAddrRaw || "").toLowerCase();
  const tokenIn = String(tokenInRaw || "").toLowerCase();
  const tokenOut = String(tokenOutRaw || "").toLowerCase();
  const poolIdLower = String(poolIdRaw || "").toLowerCase();
  const txFrom = String(tx.from_address ?? "").toLowerCase();
  const txHash = String(tx.tx_hash ?? "").toLowerCase();
  const blockNumber = Number(tx.block_number ?? 0);

  const byPath = new Map();
  for (let i = 0; i < traces.length; i++) {
    const raw = traces[i];
    const p = raw.trace_address == null ? "" : String(raw.trace_address);
    byPath.set(p, {
      path: p,
      ok: Number(raw.status) === 1,
      traceType: String(raw.trace_type ?? "").toLowerCase(),
      callType: String(raw.call_type ?? "").toLowerCase(),
      from: String(raw.from_address ?? "").toLowerCase(),
      to: String(raw.to_address ?? "").toLowerCase(),
      input: String(raw.input ?? "0x").toLowerCase(),
      value: String(raw.value ?? "0"),
      subtraces: Number(raw.subtraces ?? 0),
    });
  }

  let root = byPath.get(rootPath);
  if (!root || !root.ok) return null;

  // Verify entire ancestor chain from "" down to rootPath succeeded.
  if (rootPath !== "") {
    const parts = rootPath.split(",");
    let cur = "";
    const rootTx = byPath.get("");
    if (rootTx && !rootTx.ok) return null;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = i === 0 ? parts[0] : `${cur},${parts[i]}`;
      const anc = byPath.get(cur);
      if (!anc || !anc.ok) return null;
    }
  }

  // If root points to an outer lock/unlock wrapper (e.g. 0x48c89491) without innerSwapPath,
  // re-anchor to the matching inner swap frame on `poolAddr` for `{tokenIn, tokenOut}` if present.
  if (root.input.slice(0, 10) === "0x48c89491" && tokenIn.length === 42 && tokenOut.length === 42) {
    const pfx = rootPath === "" ? "" : `${rootPath},`;
    const padA = "000000000000000000000000" + (tokenIn < tokenOut ? tokenIn.slice(2) : tokenOut.slice(2));
    const padB = "000000000000000000000000" + (tokenIn < tokenOut ? tokenOut.slice(2) : tokenIn.slice(2));
    for (const [p, cand] of byPath.entries()) {
      if (!cand.ok || p === rootPath || (rootPath !== "" && !p.startsWith(pfx))) continue;
      if (
        cand.to === poolAddr &&
        cand.input.slice(0, 10) === "0xf3cd914c" &&
        cand.input.length >= 138 &&
        cand.input.slice(10, 74) === padA &&
        cand.input.slice(74, 138) === padB
      ) {
        root = cand;
        rootPath = p;
        break;
      }
    }
  }

  const prefix = rootPath === "" ? "" : `${rootPath},`;
  const childrenByPath = new Map();
  for (const [p, node] of byPath.entries()) {
    if (p === rootPath) continue;
    if (rootPath !== "" && !p.startsWith(prefix)) continue;
    const comma = p.lastIndexOf(",");
    const parentPath = comma < 0 ? "" : p.slice(0, comma);
    const ord = Number(comma < 0 ? p : p.slice(comma + 1));
    let list = childrenByPath.get(parentPath);
    if (!list) {
      list = [];
      childrenByPath.set(parentPath, list);
    }
    list.push({ ord, node });
  }
  for (const list of childrenByPath.values()) {
    list.sort((a, b) => a.ord - b.ord);
  }

  const subtreePaysTokenInBackToPool = (startPath) => {
    if (!tokenIn || !poolAddr) return false;
    let paysTokenIn = false;
    let sendsTokenOut = false;
    const stack = [startPath];
    while (stack.length > 0) {
      const curP = stack.pop();
      const kids = childrenByPath.get(curP);
      if (!kids) continue;
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i].node;
        if (!c.ok) continue;
        stack.push(c.path);
        if (c.traceType !== "call" || c.callType !== "call") continue;
        if (tokenIn === ZERO_ADDR_LOWER && c.to === poolAddr && parsePositiveCallValueBigInt(c.value) > 0n) {
          paysTokenIn = true;
        }
        const sel = c.input.length >= 10 ? c.input.slice(0, 10) : "";
        if (sel === "0xa9059cbb" && c.input.length >= 138) {
          const dst = decodeTopicAddrLower("0x" + c.input.slice(10, 74));
          if (dst === poolAddr) {
            if (c.to === tokenIn) paysTokenIn = true;
            if (tokenOut && c.to === tokenOut) sendsTokenOut = true;
          }
        } else if (sel === "0x23b872dd" && c.input.length >= 202) {
          const dst = decodeTopicAddrLower("0x" + c.input.slice(74, 138));
          if (dst === poolAddr) {
            if (c.to === tokenIn) paysTokenIn = true;
            if (tokenOut && c.to === tokenOut) sendsTokenOut = true;
          }
        }
      }
    }
    return paysTokenIn && !sendsTokenOut;
  };

  const activeAddresses = new Set();
  if (poolAddr) activeAddresses.add(poolAddr);
  if (root.to) activeAddresses.add(root.to);
  const settledTokens = new Set();
  const externalCallMap = new Map();

  const visit = (frame, logicalSelfAddr) => {
    if (logicalSelfAddr) activeAddresses.add(logicalSelfAddr);
    const kids = childrenByPath.get(frame.path);
    if (!kids) return;
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i].node;
      if (!child.ok || child.traceType !== "call") continue;
      const ct = child.callType;
      if (ct === "delegatecall" || ct === "callcode") {
        visit(child, logicalSelfAddr);
        continue;
      }
      if (ct !== "call" && ct !== "staticcall") continue;
      const target = child.to;
      if (!target || target.length !== 42) continue;

      // Universal topological callback pruning #1: bounce back to direct caller or tx.origin (excluding pool itself).
      if ((target === root.from || target === txFrom) && target !== poolAddr && target !== root.to) {
        continue;
      }
      // Universal physical callback pruning #2: third-party flash-swap recipient passed in root calldata repaying tokenIn.
      if (
        ct === "call" &&
        target !== poolAddr &&
        target !== root.to &&
        isWordAlignedAddrInCalldata(root.input, target) &&
        subtreePaysTokenInBackToPool(child.path)
      ) {
        continue;
      }

      const sel = child.input.length >= 10 ? child.input.slice(0, 10) : "0x";
      if (target === poolAddr || target === root.to || target === logicalSelfAddr) {
        activeAddresses.add(target);
        visit(child, target);
        continue;
      }

      const isInfra =
        target === PERMIT2_MAINNET_LOWER ||
        (target === WETH_MAINNET_LOWER &&
          (sel === "0x" || WETH_WRAP_SELECTORS.has(sel) || ERC20_SETTLEMENT_OR_META_SELECTORS.has(sel)));
      const isStdErc20 = ERC20_SETTLEMENT_OR_META_SELECTORS.has(sel);

      if (isInfra || isStdErc20) {
        if (sel === "0xa9059cbb" || sel === "0x23b872dd") {
          settledTokens.add(target);
        }
        // Skip binding token/Permit2/WETH itself as a pool, but still recurse into any third-party grandchild calls.
        visit(child, target);
        continue;
      }

      activeAddresses.add(target);
      const inputHead = child.input.slice(0, 778);
      const dedupKey = `${target}|${ct}|${inputHead}`;
      if (!externalCallMap.has(dedupKey)) {
        externalCallMap.set(dedupKey, {
          target,
          kind: ct,
          sel,
          inputHead,
          sender: logicalSelfAddr,
        });
      }
      visit(child, target);
    }
  };

  visit(root, root.to || poolAddr);

  const rawLogs = Array.isArray(tx.logs) ? tx.logs : [];
  const subtreeLogs = [];
  let keptTransfers = 0;
  for (let i = 0; i < rawLogs.length; i++) {
    const l = rawLogs[i];
    const addr = String(l.log_address ?? l.address ?? "").toLowerCase();
    const topics = Array.isArray(l.topics) ? l.topics.map((t) => String(t).toLowerCase()) : [];
    const data = String(l.data ?? "0x").toLowerCase();
    const t0 = topics[0] ?? "";
    const isTransfer = t0 === ERC20_TRANSFER_TOPIC0 && topics.length === 3;
    let relevant = activeAddresses.has(addr);
    if (!relevant && isTransfer) {
      const ep1 = decodeTopicAddrLower(topics[1]);
      const ep2 = decodeTopicAddrLower(topics[2]);
      if ((ep1 && activeAddresses.has(ep1)) || (ep2 && activeAddresses.has(ep2))) {
        relevant = true;
        if (addr.length === 42) settledTokens.add(addr);
      }
    }
    if (!relevant) continue;
    if (isTransfer && !activeAddresses.has(addr)) {
      const isEdgeToken = addr === tokenIn || addr === tokenOut;
      if (!isEdgeToken && keptTransfers >= 48) continue;
      keptTransfers += 1;
    }
    const matchesPoolId =
      poolIdLower.length > 2 &&
      (topics.includes(poolIdLower) || data.includes(poolIdLower.slice(2)));
    const isDirectPoolLog = addr === poolAddr && !isTransfer;
    if (subtreeLogs.length < 512 || matchesPoolId || isDirectPoolLog) {
      subtreeLogs.push({
        address: addr,
        topics,
        data: data.length <= 2050 ? data : data.slice(0, 2050),
        logIndex: Number(l.log_index ?? i),
      });
    }
  }

  return {
    txHash,
    blockNumber,
    txFrom,
    rootPath,
    poolAddr: poolAddr || root.to,
    rootTo: root.to,
    rootSelector: root.input.length >= 10 ? root.input.slice(0, 10) : "0x",
    rootInputHead: root.input.slice(0, 778),
    externalCalls: [...externalCallMap.values()],
    settledTokens: [...settledTokens].sort(),
    subtreeLogs,
  };
}

let cachedWitnessInitRef = null;
let cachedWitnessCtx = null;
let cachedExtAddrsRef = null;
let cachedExtAddrsCsvPath = null;

function ensureExtAddrsTempCsv(compactStr) {
  if (cachedExtAddrsRef === compactStr && cachedExtAddrsCsvPath) {
    return cachedExtAddrsCsvPath;
  }
  const addrs = String(compactStr || "")
    .split("\n")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^0x[0-9a-f]{40}$/.test(s));
  const digest = sha256Hex(addrs.join("\n")).slice(0, 16);
  const csvPath = `/tmp/mev_ext_addrs_${process.pid}_${digest}.csv`;
  if (!fs.existsSync(csvPath)) {
    const tmp = `${csvPath}.tmp-${Math.random().toString(36).slice(2)}`;
    fs.writeFileSync(tmp, (addrs.length > 0 ? addrs.join("\n") + "\n" : "0x0000000000000000000000000000000000000000\n"), "utf8");
    fs.renameSync(tmp, csvPath);
    process.once("exit", () => {
      try {
        fs.rmSync(csvPath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
    });
  }
  cachedExtAddrsRef = compactStr;
  cachedExtAddrsCsvPath = csvPath;
  return csvPath;
}

function ensureWitnessTargetsTempCsv(compactStr) {
  if (cachedWitnessInitRef === compactStr && cachedWitnessCtx) {
    return cachedWitnessCtx;
  }
  const targetsByTx = new Map();
  const lines = String(compactStr || "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const [txHashRaw, rootPathRaw, poolAddrRaw, tokenInRaw, tokenOutRaw, poolIdRaw] = line.split("\t");
    if (!txHashRaw) continue;
    const txHash = txHashRaw.toLowerCase();
    let list = targetsByTx.get(txHash);
    if (!list) {
      list = [];
      targetsByTx.set(txHash, list);
    }
    list.push({
      origRootPath: rootPathRaw ?? "",
      poolAddr: (poolAddrRaw ?? "").toLowerCase(),
      tokenIn: (tokenInRaw ?? "").toLowerCase(),
      tokenOut: (tokenOutRaw ?? "").toLowerCase(),
      poolId: (poolIdRaw ?? "").toLowerCase(),
    });
  }
  const digest = sha256Hex(String(compactStr || "")).slice(0, 16);
  const csvPath = `/tmp/mev_witness_txs_${process.pid}_${digest}.csv`;
  if (!fs.existsSync(csvPath)) {
    const tmp = `${csvPath}.tmp-${Math.random().toString(36).slice(2)}`;
    fs.writeFileSync(tmp, [...targetsByTx.keys()].join("\n") + "\n", "utf8");
    fs.renameSync(tmp, csvPath);
    process.once("exit", () => {
      try {
        fs.rmSync(csvPath, { force: true });
      } catch {
        // Ignore exit cleanup errors
      }
    });
  }
  cachedWitnessInitRef = compactStr;
  cachedWitnessCtx = { targetsByTx, csvPath };
  return cachedWitnessCtx;
}

export async function runTouchBindingsWitnessTask(task, workerInit = {}) {
  const duckdbBin = task.duckdbBin || workerInit.duckdbBin || defaultDuckdbBin;
  const compact = task.witnessTargetsCompact ?? workerInit.witnessTargetsCompact ?? "";
  const { targetsByTx, csvPath } = ensureWitnessTargetsTempCsv(compact);
  if (targetsByTx.size === 0) return { records: [] };

  const createTempSql = `CREATE OR REPLACE TEMP TABLE _mev_witness_txs AS SELECT column0 AS tx_hash FROM read_csv('${csvPath.replaceAll("'", "''")}', columns={'column0': 'VARCHAR'}, header=false);`;
  const sql = String(task.duckdbSql).replaceAll(WITNESS_TX_TABLE_PLACEHOLDER, createTempSql);

  const records = [];
  await streamDuckDbJsonLines(duckdbBin, sql, (tx) => {
    const txh = String(tx.tx_hash ?? "").toLowerCase();
    const targets = targetsByTx.get(txh);
    if (!targets) return;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const extracted = extractPrunedSubtreeFacts(tx, t.origRootPath, t.poolAddr, t.tokenIn, t.tokenOut, t.poolId);
      if (extracted) {
        records.push({
          ...extracted,
          rootPath: t.origRootPath,
          poolId: t.poolId,
        });
      }
    }
  });
  return { records };
}

export async function runTouchBindingsMultiTxTask(task, workerInit = {}) {
  const duckdbBin = task.duckdbBin || workerInit.duckdbBin || defaultDuckdbBin;
  const rawPools = task.multiTxPools ?? workerInit.multiTxPools;
  const compactPools = task.extAddressesCompact ?? workerInit.extAddressesCompact ?? "";
  const pools = Array.isArray(rawPools)
    ? new Set(rawPools.map((p) => String(p).toLowerCase()))
    : new Set(String(compactPools).split("\n").map((p) => p.trim().toLowerCase()).filter(Boolean));
  const selectors = new Set((task.multiTxSelectors ?? workerInit.multiTxSelectors ?? []).map((s) => String(s).toLowerCase()));
  const maxSamplesPerKey = Number(task.maxSamplesPerKey ?? workerInit.maxSamplesPerKey ?? 6);
  if (pools.size === 0 || selectors.size === 0) return { records: [] };

  const sql = expandExtAddrTableSql(task.duckdbSql, task, workerInit);
  const byKey = new Map();
  await streamDuckDbJsonLines(duckdbBin, sql, (tx) => {
    const traces = tx.traces;
    if (!Array.isArray(traces)) return;
    const txFrom = String(tx.from_address ?? "").toLowerCase();
    for (let i = 0; i < traces.length; i++) {
      const f = traces[i];
      if (Number(f.status) !== 1) continue;
      const traceType = String(f.trace_type ?? "").toLowerCase();
      const callType = String(f.call_type ?? "").toLowerCase();
      if (traceType !== "call" || callType !== "call") continue;
      const to = String(f.to_address ?? "").toLowerCase();
      if (!pools.has(to)) continue;
      const inp = String(f.input ?? "").toLowerCase();
      if (inp.length < 10) continue;
      const sel = inp.slice(0, 10);
      if (!selectors.has(sel)) continue;
      const argSlice = sel === "0xf3cd914c" ? inp.slice(10, 330) : inp.slice(10, 138);
      const sampleKey = `${sel}|${to}|${argSlice}`;
      let bucket = byKey.get(sampleKey);
      if (!bucket) {
        bucket = { callers: new Set(), items: [] };
        byKey.set(sampleKey, bucket);
      }
      if (bucket.items.length >= maxSamplesPerKey && bucket.callers.has(txFrom)) continue;
      if (bucket.items.length >= maxSamplesPerKey * 2) continue;
      const pathStr = f.trace_address == null ? "" : String(f.trace_address);
      const extracted = extractPrunedSubtreeFacts(tx, pathStr, to, "", "");
      if (extracted) {
        bucket.callers.add(txFrom);
        bucket.items.push(extracted);
      }
    }
  });

  const records = [];
  for (const bucket of byKey.values()) {
    bucket.items.sort((a, b) => b.blockNumber - a.blockNumber);
    for (let i = 0; i < Math.min(maxSamplesPerKey, bucket.items.length); i++) {
      records.push(bucket.items[i]);
    }
  }
  return { records };
}

export async function runTouchBindingsLeafWritesTask(task, workerInit = {}) {
  const duckdbBin = task.duckdbBin || workerInit.duckdbBin || defaultDuckdbBin;
  const rawTargets = task.zeroLogStaticTargets ?? workerInit.zeroLogStaticTargets;
  const compactTargets = task.extAddressesCompact ?? workerInit.extAddressesCompact ?? "";
  const targets = Array.isArray(rawTargets)
    ? new Set(rawTargets.map((a) => String(a).toLowerCase()))
    : new Set(String(compactTargets).split("\n").map((a) => a.trim().toLowerCase()).filter(Boolean));
  if (targets.size === 0) return { leafWrites: [] };

  // EVM immutability proof: any `(target, selector)` already observed executing cleanly under `STATICCALL`
  // (plus canonical read-only view selectors) cannot perform SSTORE/state mutation even when invoked via legacy `CALL`.
  const CANONICAL_READ_ONLY_VIEW_SELECTORS = new Set([
    "0x313ce567", // decimals()
    "0x7284e416", // description()
    "0x50d25bcd", // latestAnswer()
    "0xfeaf968c", // latestRoundData()
    "0x4c7afe60", // getPriceCap()
    "0x671528d4", // isCapped()
    "0x8198edbf", // getFeeRate(address)
    "0x848cc303", // getFeeRate(address,address)
  ]);
  const provenStaticByTarget = new Map();
  const rawStaticCompact = String(task.provenStaticSelectorsCompact ?? workerInit.provenStaticSelectorsCompact ?? "");
  if (rawStaticCompact.length > 0) {
    for (const line of rawStaticCompact.split("\n")) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const addr = line.slice(0, colon).trim().toLowerCase();
      if (!addr) continue;
      let selSet = provenStaticByTarget.get(addr);
      if (!selSet) {
        selSet = new Set();
        provenStaticByTarget.set(addr, selSet);
      }
      for (const s of line.slice(colon + 1).split(",")) {
        const clean = s.trim().toLowerCase();
        if (clean.length === 10 && clean.startsWith("0x")) selSet.add(clean);
      }
    }
  }

  const sql = expandExtAddrTableSql(task.duckdbSql, task, workerInit);
  const byTarget = new Map();
  await streamDuckDbJsonLines(duckdbBin, sql, (tx) => {
    const traces = tx.traces;
    if (!Array.isArray(traces)) return;
    const byPath = new Map();
    const hitTargetPaths = new Map();
    for (let i = 0; i < traces.length; i++) {
      const f = traces[i];
      if (Number(f.status) !== 1) continue;
      const p = f.trace_address == null ? "" : String(f.trace_address);
      byPath.set(p, f);
      if (String(f.trace_type ?? "").toLowerCase() !== "call") continue;
      if (String(f.call_type ?? "").toLowerCase() !== "call") continue;
      if (Number(f.subtraces ?? 0) !== 0) continue;
      const inp = String(f.input ?? "");
      if (inp.length < 10) continue;
      const to = String(f.to_address ?? "").toLowerCase();
      if (targets.has(to)) {
        const callSel = inp.slice(0, 10).toLowerCase();
        if (CANONICAL_READ_ONLY_VIEW_SELECTORS.has(callSel) || provenStaticByTarget.get(to)?.has(callSel)) continue;
        let paths = hitTargetPaths.get(to);
        if (!paths) {
          paths = [];
          hitTargetPaths.set(to, paths);
        }
        paths.push(p);
      }
    }
    if (hitTargetPaths.size === 0) return;

    const txLogSamplesByAddr = new Map();
    const logs = Array.isArray(tx.logs) ? tx.logs : [];
    for (let i = 0; i < logs.length; i++) {
      const l = logs[i];
      const la = String(l.log_address ?? l.address ?? "").toLowerCase();
      if (la.length !== 42 || la === WETH_MAINNET_LOWER || la === PERMIT2_MAINNET_LOWER) continue;
      const topics = Array.isArray(l.topics) ? l.topics.map((x) => String(x).toLowerCase()) : [];
      const t0 = topics[0] ?? "";
      if (t0 === ERC20_TRANSFER_TOPIC0 || t0 === "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925") {
        continue;
      }
      if (!txLogSamplesByAddr.has(la)) {
        const data = String(l.data ?? "0x").toLowerCase();
        txLogSamplesByAddr.set(la, {
          address: la,
          topics,
          data: data.length <= 2050 ? data : data.slice(0, 2050),
        });
      }
    }
    const txToRaw = String(tx.to_address ?? "").toLowerCase();
    const validTopLevelTxTo =
      txToRaw.length === 42 && txToRaw.startsWith("0x") && txToRaw !== "0x0000000000000000000000000000000000000000"
        ? txToRaw
        : null;
    for (const [t, writePaths] of hitTargetPaths.entries()) {
      // Collect only ancestor/caller contracts along the call path to `t`, preventing unrelated sibling
      // contracts in multi-protocol/batch transactions from contaminating `coEmittingLogAddrs`.
      const ancestorContracts = new Set();
      for (let pi = 0; pi < writePaths.length; pi++) {
        let cur = writePaths[pi];
        while (true) {
          const frame = byPath.get(cur);
          if (frame) {
            const fa = String(frame.from_address ?? "").toLowerCase();
            const ta = String(frame.to_address ?? "").toLowerCase();
            if (fa.length === 42 && fa !== t) ancestorContracts.add(fa);
            if (ta.length === 42 && ta !== t) ancestorContracts.add(ta);
          }
          if (cur === "") break;
          const comma = cur.lastIndexOf(",");
          cur = comma < 0 ? "" : cur.slice(0, comma);
        }
      }
      let entry = byTarget.get(t);
      if (!entry) {
        entry = {
          writeCount: 0,
          coEmittingSamples: new Map(),
          zeroLogWriteCount: 0,
          zeroLogTopLevelTargets: new Set(),
          missingTopLevelZeroLogWrites: 0,
        };
        byTarget.set(t, entry);
      }
      entry.writeCount += 1;
      let matchedCoLogs = 0;
      for (const a of ancestorContracts) {
        const samp = txLogSamplesByAddr.get(a);
        if (!samp) continue;
        matchedCoLogs += 1;
        if (!entry.coEmittingSamples.has(a) && entry.coEmittingSamples.size < 32) {
          entry.coEmittingSamples.set(a, samp);
        }
      }
      if (matchedCoLogs === 0) {
        entry.zeroLogWriteCount += 1;
        if (validTopLevelTxTo !== null) {
          if (entry.zeroLogTopLevelTargets.size < 32) {
            entry.zeroLogTopLevelTargets.add(validTopLevelTxTo);
          }
        } else {
          entry.missingTopLevelZeroLogWrites += 1;
        }
      }
    }
  });

  const leafWrites = [];
  for (const [target, entry] of byTarget.entries()) {
    const sortedAddrs = [...entry.coEmittingSamples.keys()].sort();
    const sampleLogs = {};
    for (const a of sortedAddrs) sampleLogs[a] = entry.coEmittingSamples.get(a);
    leafWrites.push({
      target,
      writeCount: entry.writeCount,
      coEmittingLogAddrs: sortedAddrs,
      coEmittingSampleLogs: sampleLogs,
      zeroLogWriteCount: entry.zeroLogWriteCount,
      zeroLogTopLevelTargets: [...entry.zeroLogTopLevelTargets].sort(),
      missingTopLevelZeroLogWrites: entry.missingTopLevelZeroLogWrites,
    });
  }
  return { leafWrites };
}

/**
 * Process a single Parquet tx row for Claim discovery + census using the exact same
 * central `.mjs` discovery engine (`traceFlowsFn`) and `live-conversion-physics.mjs`
 * frame ledger as Swap/Protocol/Credit, filtered to `claimSelectors`.
 */
export function processClaimTraceRow(row, state) {
  if (!row || !Array.isArray(row.frames)) return;
  const {
    traceFlowsFn,
    selectorSet,
    allowedTopicSet,
    censusAcc,
    obsAcc,
  } = state;

  const blockNumber = Number(row.blockNumber ?? row.block_number);
  const blockHash = String(row.blockHash ?? row.block_hash ?? "").toLowerCase();
  const txHash = String(row.txHash ?? row.tx_hash ?? "").toLowerCase();
  const transactionIndex = Number(row.transactionIndex ?? row.transaction_index ?? 0);
  const frames = row.frames;
  const logs = Array.isArray(row.logs) ? row.logs : [];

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
  let txPhysicalCtx = null;
  const getTxPhysicalCtx = () => {
    if (txPhysicalCtx === null) {
      txPhysicalCtx = createPhysicalTxContext(frames, logs);
    }
    return txPhysicalCtx;
  };

  // Validate discovered Claim observations against 0-in-1-out net of prepaidIn.
  const discoveredByCall = new Map();
  const addrRe = /^0x[0-9a-f]{40}$/;
  for (let i = 0; i < rawDiscovered.length; i++) {
    const d = rawDiscovered[i];
    if (!d || typeof d.selector !== "string") continue;
    const sel = d.selector.toLowerCase();
    if (!selectorSet.has(sel)) continue;
    const fullCtx = getTxPhysicalCtx();
    const checked = verifyDiscoveredClaimPhysical0In1OutWithDetail(d, fullCtx);
    if (checked.error !== null) continue;
    const callPath = typeof d.callPath === "string" ? d.callPath : "";
    const target = String(d.poolAddress ?? d.selectorTarget ?? "").toLowerCase();
    const tokenOut = String(d.tokenOut ?? "").toLowerCase();
    if (!addrRe.test(target) || target === ZERO_ADDR_LOWER || !addrRe.test(tokenOut)) continue;
    const key = `${sel}\0${callPath}`;
    let tokenSet = discoveredByCall.get(key);
    if (!tokenSet) {
      tokenSet = new Set();
      discoveredByCall.set(key, tokenSet);
    }
    tokenSet.add(tokenOut);

    const frameNode = fullCtx.byPath?.get(callPath);
    const calldata =
      typeof d.calldata === "string" && d.calldata.length >= 10
        ? d.calldata.toLowerCase()
        : typeof frameNode?.input === "string"
          ? frameNode.input.toLowerCase()
          : sel;
    const recipient =
      typeof d.recipient === "string" && addrRe.test(d.recipient.toLowerCase())
        ? d.recipient.toLowerCase()
        : typeof frameNode?.sender === "string" && addrRe.test(frameNode.sender.toLowerCase())
          ? frameNode.sender.toLowerCase()
          : target;

    const obsKey = `1:${blockHash}:${txHash}:${callPath}:${tokenOut}`;
    if (!obsAcc.has(obsKey)) {
      obsAcc.set(obsKey, {
        chainId: 1,
        selector: sel,
        target,
        poolNamespace: d.poolNamespace ?? null,
        poolId: d.poolId ?? null,
        tokenOut,
        blockNumber,
        blockHash,
        txHash,
        transactionIndex,
        traceAddress: callPath,
        calldata,
        recipient,
        amountOutRaw: String(checked.outflow),
        netClaimRaw: String(checked.netClaim),
        prepaidInRaw: String(checked.prepaidIn),
      });
    }
  }

  // Build committed selector calls for tx-level and full-call-level census.
  const badPrefixes = [];
  for (let i = 0; i < frames.length; i++) {
    const a = frames[i];
    if (a.path !== "" && (!a.ok || a.kind === "staticcall")) {
      badPrefixes.push(a.path + ",");
    }
  }
  const perTxBySel = new Map();
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (f.kind !== "call" || !f.ok || typeof f.target !== "string" || !addrRe.test(f.target.toLowerCase())) {
      continue;
    }
    const sig = typeof f.input === "string" ? f.input.slice(0, 10).toLowerCase() : "";
    if (!selectorSet.has(sig)) continue;
    const fPath = f.path ?? "";
    let revertedOrStaticAncestor = false;
    if (fPath !== "") {
      for (let j = 0; j < badPrefixes.length; j++) {
        if (fPath.startsWith(badPrefixes[j])) {
          revertedOrStaticAncestor = true;
          break;
        }
      }
    }
    if (revertedOrStaticAncestor) continue;
    let list = perTxBySel.get(sig);
    if (!list) {
      list = [];
      perTxBySel.set(sig, list);
    }
    list.push({ path: fPath, target: f.target.toLowerCase() });
  }

  if (perTxBySel.size === 0) return;
  const fullCtx = getTxPhysicalCtx();

  for (const [sig, calls] of perTxBySel.entries()) {
    const cEntry = censusAcc.get(sig);
    if (!cEntry) continue;
    let txAnyDiscovered = false;
    let txDiscoveredEdges = 0;
    let txFullyCoveredCalls = 0;
    let txExcludedCalls = 0;

    for (let i = 0; i < calls.length; i++) {
      const c = calls[i];
      const discoveredTokens = discoveredByCall.get(`${sig}\0${c.path}`);
      const discCount = discoveredTokens ? discoveredTokens.size : 0;
      const inspected = inspectPhysicalClaimFrame({ path: c.path }, fullCtx);

      if (discCount > 0) {
        txAnyDiscovered = true;
        txDiscoveredEdges += discCount;
        // Full call coverage requires discovering ALL positive netClaim outputs of this call
        // (e.g. both token0 and token1 on a dual-side skim).
        const allOutputsCovered =
          inspected.status === "claim" &&
          inspected.claims.length > 0 &&
          inspected.claims.every((cl) => discoveredTokens.has(cl.tokenOut));
        if (allOutputsCovered) {
          txFullyCoveredCalls += 1;
        } else {
          cEntry.uncoveredByTarget.set(c.target, (cEntry.uncoveredByTarget.get(c.target) ?? 0) + 1);
        }
      } else {
        cEntry.rawUncoveredByTarget.set(c.target, (cEntry.rawUncoveredByTarget.get(c.target) ?? 0) + 1);
        const { reason } = classifyPhysicalNonConversionFrameWithFlow(
          { path: c.path, selector: sig },
          fullCtx,
          { claimSelectors: selectorSet },
        );
        if (reason !== null) {
          txExcludedCalls += 1;
          cEntry.classifiedExcludedCallCount += 1;
          cEntry.classifiedExcludedByReason[reason] =
            (cEntry.classifiedExcludedByReason[reason] ?? 0) + 1;
        } else {
          cEntry.uncoveredByTarget.set(c.target, (cEntry.uncoveredByTarget.get(c.target) ?? 0) + 1);
        }
      }
    }

    cEntry.selectorTxCount += 1;
    cEntry.selectorCallCount += calls.length;
    cEntry.preDedupDiscoveredCallCount += txDiscoveredEdges;

    if (txAnyDiscovered) {
      cEntry.coveredTxCount += 1;
      if (txFullyCoveredCalls === calls.length) {
        cEntry.rawFullyCoveredTxCount += 1;
      }
      if (txFullyCoveredCalls + txExcludedCalls === calls.length) {
        cEntry.fullyCoveredTxCount += 1;
      }
    } else if (txExcludedCalls === calls.length) {
      // Exclude a tx ONLY when EVERY relevant claim call frame in the tx is objectively excluded.
      cEntry.classifiedExcludedTxCount += 1;
    }
  }
}

export async function runClaimInstancesAndCensusTask(task, workerInit = {}) {
  const {
    duckdbSql,
    duckdbSqls,
    selectors = [],
    uncoveredLimit = 200,
    allowedDiscoveryTopics = workerInit.allowedDiscoveryTopics,
  } = task;
  const duckdbBin = task.duckdbBin || workerInit.duckdbBin || defaultDuckdbBin;
  const rawUdfBody = task.udfBody ?? workerInit.udfBody;
  const traceFlowsFn = resolveTraceFlowsFn(rawUdfBody);
  const sortedSelectors = [...new Set(selectors.map((s) => String(s).toLowerCase()))].sort();
  const selectorSet = new Set(sortedSelectors);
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
    });
  }
  const obsAcc = new Map();
  const state = { traceFlowsFn, selectorSet, allowedTopicSet, censusAcc, obsAcc };

  const sqlList = Array.isArray(duckdbSqls) && duckdbSqls.length > 0 ? duckdbSqls : [duckdbSql];
  for (const sqlItem of sqlList) {
    if (typeof sqlItem !== "string" || !sqlItem.trim()) continue;
    await streamDuckDbJsonLines(duckdbBin, sqlItem, (row) => processClaimTraceRow(row, state));
  }

  const census = {};
  for (const [sel, e] of censusAcc.entries()) {
    census[sel] = {
      censusSchemaVersion: 2,
      selectorTxCount: e.selectorTxCount,
      coveredTxCount: e.coveredTxCount,
      rawFullyCoveredTxCount: e.rawFullyCoveredTxCount,
      fullyCoveredTxCount: e.fullyCoveredTxCount,
      classifiedExcludedTxCount: e.classifiedExcludedTxCount,
      selectorCallCount: e.selectorCallCount,
      preDedupDiscoveredCallCount: e.preDedupDiscoveredCallCount,
      classifiedExcludedCallCount: e.classifiedExcludedCallCount,
      classifiedExcludedByReason: e.classifiedExcludedByReason,
      uncoveredTargets: topUncoveredFromMap(e.uncoveredByTarget, uncoveredLimit),
      rawUncoveredTargets: topUncoveredFromMap(e.rawUncoveredByTarget, uncoveredLimit),
    };
  }
  return {
    observations: [...obsAcc.values()],
    census,
  };
}

export async function dispatchWorkerTask(msg, workerInit = {}) {
  if (msg.mode === "edges_and_census" || msg.mode === "census_only") {
    return runEdgesAndCensusTask(
      { ...msg, censusOnly: msg.mode === "census_only" },
      workerInit,
    );
  }
  if (msg.mode === "claim_instances_and_census") {
    return runClaimInstancesAndCensusTask(msg, workerInit);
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
  if (msg.mode === "touch_bindings_witness") {
    return runTouchBindingsWitnessTask(msg, workerInit);
  }
  if (msg.mode === "touch_bindings_multitx") {
    return runTouchBindingsMultiTxTask(msg, workerInit);
  }
  if (msg.mode === "touch_bindings_leaf_writes") {
    return runTouchBindingsLeafWritesTask(msg, workerInit);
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
