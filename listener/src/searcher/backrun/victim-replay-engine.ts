import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  buildFlightRecorderSqliteIndex,
  classifyEvaluationOutcome,
  listFlightRecorderSegmentFiles,
  openNodeSqliteDatabase,
  scrubFlightRecorderMessage,
  SOURCE_KIND,
  STAGE_ID,
  STAGE_NAME_BY_ID,
  STALL_CODE,
  STALL_NAME_BY_CODE,
  type StallCodeValue,
} from "./victim-flight-recorder.js";
import type { BackrunEvaluationOutcome } from "./victim-evaluator.js";

const COMMON_TOKEN_NOISE = new Set([
  "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", // WETH
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // USDC
  "0xdac17f958d2ee523a2206206994597c13d831ec7", // USDT
  "0x6b175474e89094c44da98b954eedeac495271d0f", // DAI
  "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", // WBTC
]);

const TRANSFER_TOPIC0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export interface ReplayRpcClient {
  readonly rpcUrl: string;
  call<T = unknown>(method: string, params: readonly unknown[]): Promise<T>;
}

export function createSimpleJsonRpcClient(rpcUrl: string, timeoutMs = 15_000): ReplayRpcClient {
  let nextId = 1;
  return {
    rpcUrl,
    async call<T = unknown>(method: string, params: readonly unknown[]): Promise<T> {
      const resp = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) {
        throw new Error(`RPC HTTP ${resp.status} for ${method}`);
      }
      const json = (await resp.json()) as { result?: T; error?: { code?: number; message?: string } };
      if (json.error) {
        throw new Error(`RPC ${method} error (${json.error.code ?? "?"}): ${json.error.message ?? "unknown"}`);
      }
      return json.result as T;
    },
  };
}

export interface StageWaterfallEntry {
  readonly stageId: number;
  readonly stageName: string;
  readonly stallCode: number;
  readonly stallName: string;
  readonly elapsedUs: number;
  readonly timestampMs: number;
  readonly detail: Record<string, unknown>;
}

export interface UnifiedVictimTrace {
  readonly traceKey: string;
  readonly kind: "victim_tx" | "state_stream";
  readonly source: string;
  readonly victimTxHash?: string;
  readonly streamName?: string;
  readonly streamSeq?: number;
  readonly targetBlock: number;
  readonly parentBlockHash?: string;
  readonly outcome: string;
  readonly terminalStage: string;
  readonly stallCode: number;
  readonly stallName: string;
  readonly totalMs: number;
  readonly timingsMs: Record<string, number>;
  readonly receivedAtMs?: number;
  readonly submitted: boolean;
  readonly grossProfitWei?: string;
  readonly coinbaseBidWei?: string;
  readonly netProfitWei?: string;
  readonly gasUsed?: string;
  readonly edgeIds?: readonly string[];
  readonly uncoveredAddresses?: readonly string[];
  readonly waterfall: readonly StageWaterfallEntry[];
  readonly anchors?: Record<string, unknown>;
  readonly rawPayload?: Record<string, unknown>;
}

export interface OnChainBackrunCandidate {
  readonly txHash: string;
  readonly txIndex: number;
  readonly from: string;
  readonly to: string | null;
  readonly gasUsed: bigint;
  readonly effectiveGasPrice: bigint;
  readonly priorityFeePaidWei: bigint;
  readonly sharedNonTokenPools: readonly string[];
  readonly winnerOnlyNonTokenPools: readonly string[];
  readonly isOurWallet: boolean;
}

export interface VictimPostmortemResult {
  readonly victimTxHash: string;
  readonly includedBlockNumber: number | null;
  readonly includedBlockHash: string | null;
  readonly victimTxIndex: number | null;
  readonly victimSucceeded: boolean | null;
  readonly victimNonTokenEmitters: readonly string[];
  readonly uncoveredEmitters: readonly string[];
  readonly onChainWinner: OnChainBackrunCandidate | null;
  readonly verdict:
    | "WIN_OUR_TX"
    | "LOSS_LATENCY"
    | "LOSS_BRIBE"
    | "LOSS_COVERAGE"
    | "LOSS_SIZING_ROUTE"
    | "LOSS_FALSE_NEGATIVE"
    | "NO_ONCHAIN_ARB"
    | "VICTIM_NOT_MINED";
  readonly explanation: string;
}

export interface ExactReplayResult {
  readonly victimTxHash: string;
  readonly parentBlockNumber: number;
  readonly parentBlockHash: string;
  readonly rpcSource: "local-reth" | "archive-fallback";
  readonly victimSimulatedSuccess: boolean;
  readonly victimGasUsed: number;
  readonly touchedAddresses: readonly string[];
  readonly nonTokenEmitters: readonly string[];
  readonly uncoveredAddresses: readonly string[];
  readonly simWallMs: number;
  readonly revertReason?: string;
}

export interface RunStallSummary {
  readonly runDir: string;
  readonly sourceMode: "flight-recorder" | "legacy-run-artifacts";
  readonly totalTraces: number;
  readonly bySource: Readonly<Record<string, number>>;
  readonly byStall: Readonly<Record<string, number>>;
  readonly byStage: Readonly<Record<string, number>>;
  readonly submittedCount: number;
  readonly latencyMs: {
    readonly stateStreamP50: number | null;
    readonly stateStreamP90: number | null;
    readonly backrunP50: number | null;
    readonly backrunP90: number | null;
  };
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return Number(sorted[idx]!.toFixed(2));
}

function parseJsonlSafe(filePath: string): Record<string, unknown>[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8");
  const out: Record<string, unknown>[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        out.push(obj as Record<string, unknown>);
      }
    } catch {
      // ignore truncated trailing lines
    }
  }
  return out;
}

export function loadKnownCatalogAddressesFromRun(runDir: string): Set<string> {
  const known = new Set<string>();
  const scanText = (text: string): void => {
    const matches = text.match(/0x[0-9a-fA-F]{40}/g);
    if (matches) {
      for (const m of matches) known.add(m.toLowerCase());
    }
  };
  const scanFile = (filePath: string): void => {
    if (!existsSync(filePath)) return;
    try {
      const raw = readFileSync(filePath);
      const text = filePath.endsWith(".gz") ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
      scanText(text);
    } catch {
      // ignore
    }
  };
  scanFile(join(runDir, "sql-topology-cache.json"));
  const cfgPath = join(runDir, "config.json");
  if (existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
      const readyRoot = typeof cfg.SEARCHER_READY_ROOT === "string" ? cfg.SEARCHER_READY_ROOT : null;
      const sqlInput = typeof cfg.SEARCHER_SQL_LIVE_INPUT_PATH === "string" ? cfg.SEARCHER_SQL_LIVE_INPUT_PATH : null;
      if (readyRoot) {
        scanFile(join(readyRoot, "candidate-instances.ndjson.gz"));
        scanFile(join(readyRoot, "claim-instances.ndjson.gz"));
        scanFile(join(readyRoot, "edge-touch-bindings.json"));
        scanFile(join(readyRoot, "claim-touch-bindings.json"));
      }
      if (sqlInput) scanFile(sqlInput);
    } catch {
      // ignore
    }
  }
  return known;
}

export function loadOurWalletFromRun(runDir: string): string | null {
  for (const fname of ["permit.json", "request.json", "run-contract.json"]) {
    const p = join(runDir, fname);
    if (!existsSync(p)) continue;
    try {
      const obj = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
      const w = obj.wallet ?? obj.owner ?? obj.executor;
      if (typeof w === "string" && /^0x[0-9a-fA-F]{40}$/.test(w)) return w.toLowerCase();
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Loads all unified victim & state-stream traces from a run directory.
 * Prefers native `flight-recorder/` segments + SQLite index; seamlessly falls back to
 * reconstructing unified traces from legacy run artifacts (`live.log`, `*-shadow.jsonl`,
 * `events.jsonl`) so pre-Phase-0 runs (like Frankfurt's first 100-block run) are immediately analyzable.
 */
export function loadUnifiedRunTraces(runDir: string): {
  readonly sourceMode: "flight-recorder" | "legacy-run-artifacts";
  readonly traces: UnifiedVictimTrace[];
} {
  const frDir = join(runDir, "flight-recorder");
  if (existsSync(frDir)) {
    const dbPath = join(frDir, "index.sqlite");
    const segFiles = listFlightRecorderSegmentFiles(frDir);
    let needsRebuild = segFiles.length > 0 && !existsSync(dbPath);
    if (!needsRebuild && segFiles.length > 0 && existsSync(dbPath)) {
      const dbMtimeMs = statSync(dbPath).mtimeMs;
      for (const sf of segFiles) {
        if (statSync(join(frDir, sf)).mtimeMs > dbMtimeMs) {
          needsRebuild = true;
          break;
        }
      }
    }
    if (needsRebuild) {
      buildFlightRecorderSqliteIndex(frDir);
    }
    if (existsSync(dbPath)) {
      const db = openNodeSqliteDatabase(dbPath, { readOnly: true });
      try {
        const rows = db
          .prepare(
            `SELECT trace_id, timestamp_ns, elapsed_us, target_block, stage_id, stage_name,
                    source_name, stall_code, stall_name, is_terminal, victim_tx_hash,
                    stream_name, stream_seq, outcome, gross_wei, net_wei, payload_json
             FROM trace_events ORDER BY trace_id ASC, id ASC`,
          )
          .all() as Array<Record<string, unknown>>;
        const grouped = new Map<number, Array<Record<string, unknown>>>();
        for (const r of rows) {
          const tid = Number(r.trace_id);
          let arr = grouped.get(tid);
          if (!arr) {
            arr = [];
            grouped.set(tid, arr);
          }
          arr.push(r);
        }
        const traces: UnifiedVictimTrace[] = [];
        for (const [tid, group] of grouped.entries()) {
          const last = group[group.length - 1]!;
          let victimTxHash: string | undefined;
          let streamName: string | undefined;
          let streamSeq: number | undefined;
          let parentBlockHash: string | undefined;
          let outcome: string | undefined;
          let receivedAtMs: number | undefined;
          let grossProfitWei: string | undefined;
          let coinbaseBidWei: string | undefined;
          let netProfitWei: string | undefined;
          let gasUsed: string | undefined;
          let edgeIds: readonly string[] | undefined;
          let uncoveredAddresses: readonly string[] | undefined;
          let anchors: Record<string, unknown> | undefined;
          let mergedTimings: Record<string, number> = {};
          let maxElapsedUs = 0;
          let lastPayload: Record<string, unknown> = {};
          const waterfall: StageWaterfallEntry[] = [];

          for (const ev of group) {
            const p =
              typeof ev.payload_json === "string"
                ? (JSON.parse(ev.payload_json) as Record<string, unknown>)
                : {};
            lastPayload = p;
            const eu = Number(ev.elapsed_us);
            if (eu > maxElapsedUs) maxElapsedUs = eu;
            if (typeof ev.victim_tx_hash === "string") victimTxHash = ev.victim_tx_hash;
            else if (typeof p.victimTxHash === "string") victimTxHash = p.victimTxHash;
            if (typeof ev.stream_name === "string") streamName = ev.stream_name;
            else if (typeof p.streamName === "string") streamName = p.streamName;
            if (typeof ev.stream_seq === "number") streamSeq = ev.stream_seq;
            else if (typeof p.seq === "number") streamSeq = p.seq;
            if (typeof ev.outcome === "string") outcome = ev.outcome;
            else if (typeof p.outcome === "string") outcome = p.outcome;
            if (typeof p.receivedAtMs === "number") receivedAtMs = p.receivedAtMs;
            if (p.timingsMs && typeof p.timingsMs === "object") {
              mergedTimings = { ...mergedTimings, ...(p.timingsMs as Record<string, number>) };
            }
            if (p.anchors && typeof p.anchors === "object") {
              anchors = { ...(anchors ?? {}), ...(p.anchors as Record<string, unknown>) };
              if (typeof anchors.parentBlockHash === "string") parentBlockHash = anchors.parentBlockHash;
            }
            const wave = p.winningWave as Record<string, unknown> | undefined;
            if (typeof ev.gross_wei === "string") grossProfitWei = ev.gross_wei;
            else if (typeof wave?.grossProfitWei === "string") grossProfitWei = wave.grossProfitWei;
            else if (typeof p.grossProfitWei === "string") grossProfitWei = p.grossProfitWei;
            if (typeof wave?.coinbaseBidWei === "string") coinbaseBidWei = wave.coinbaseBidWei;
            else if (typeof p.coinbaseBidWei === "string") coinbaseBidWei = p.coinbaseBidWei;
            if (typeof ev.net_wei === "string") netProfitWei = ev.net_wei;
            else if (typeof wave?.expectedNetProfitWei === "string") netProfitWei = wave.expectedNetProfitWei;
            else if (typeof p.expectedNetProfitWei === "string") netProfitWei = p.expectedNetProfitWei;
            if (typeof wave?.gasUsed === "string") gasUsed = wave.gasUsed;
            else if (typeof p.gasUsed === "string") gasUsed = p.gasUsed;
            if (Array.isArray(wave?.edgeIds)) edgeIds = wave.edgeIds.map(String);
            else if (Array.isArray(p.edgeIds)) edgeIds = p.edgeIds.map(String);
            const impact = p.impact as Record<string, unknown> | undefined;
            if (Array.isArray(impact?.uncoveredAddresses)) {
              uncoveredAddresses = impact.uncoveredAddresses.map(String);
            }
            waterfall.push({
              stageId: Number(ev.stage_id),
              stageName: String(ev.stage_name),
              stallCode: Number(ev.stall_code),
              stallName: String(ev.stall_name),
              elapsedUs: eu,
              timestampMs: Number(BigInt(String(ev.timestamp_ns)) / 1_000_000n),
              detail: p,
            });
          }

          traces.push({
            traceKey: victimTxHash ?? (streamName && streamSeq !== undefined ? `${streamName}:${streamSeq}` : `trace:${tid}`),
            kind: streamName && !victimTxHash ? "state_stream" : "victim_tx",
            source: String(last.source_name),
            ...(victimTxHash ? { victimTxHash } : {}),
            ...(streamName ? { streamName } : {}),
            ...(streamSeq !== undefined ? { streamSeq } : {}),
            targetBlock: Number(last.target_block),
            ...(parentBlockHash ? { parentBlockHash } : {}),
            outcome: outcome ?? String(last.stall_name),
            terminalStage: String(last.stage_name),
            stallCode: Number(last.stall_code),
            stallName: String(last.stall_name),
            totalMs: Number((maxElapsedUs / 1000).toFixed(3)),
            timingsMs: mergedTimings,
            ...(receivedAtMs !== undefined ? { receivedAtMs } : {}),
            submitted: group.some((g) => Number(g.stall_code) === STALL_CODE.SUBMITTED_TO_BUILDER),
            ...(grossProfitWei ? { grossProfitWei } : {}),
            ...(coinbaseBidWei ? { coinbaseBidWei } : {}),
            ...(netProfitWei ? { netProfitWei } : {}),
            ...(gasUsed ? { gasUsed } : {}),
            ...(edgeIds ? { edgeIds } : {}),
            ...(uncoveredAddresses ? { uncoveredAddresses } : {}),
            waterfall,
            ...(anchors ? { anchors } : {}),
            rawPayload: lastPayload,
          });
        }
        if (traces.length > 0) {
          return { sourceMode: "flight-recorder", traces };
        }
      } finally {
        db.close();
      }
    }
  }

  // Fallback: reconstruct unified traces from legacy run files (backrun-shadow, state-stream-shadow, live.log).
  const traces: UnifiedVictimTrace[] = [];
  const shadowByVictimPrefix = new Map<string, Record<string, unknown>>();
  for (const fname of ["backrun-shadow.jsonl", "backrun-servo-shadow.jsonl", "backrun-pamm-overlay-shadow.jsonl"]) {
    for (const row of parseJsonlSafe(join(runDir, fname))) {
      const vh = typeof row.victimTxHash === "string" ? row.victimTxHash.toLowerCase() : null;
      if (vh) {
        shadowByVictimPrefix.set(vh.slice(0, 14), row);
        shadowByVictimPrefix.set(vh, row);
      }
    }
  }
  const ssShadowByKey = new Map<string, Record<string, unknown>>();
  for (const row of parseJsonlSafe(join(runDir, "state-stream-shadow.jsonl"))) {
    if (typeof row.streamName === "string" && typeof row.snapshotSeq === "number") {
      ssShadowByKey.set(`${row.streamName}:${row.snapshotSeq}`, row);
    }
  }

  const liveLogPath = join(runDir, "live.log");
  if (existsSync(liveLogPath)) {
    const lines = readFileSync(liveLogPath, "utf8").split(/\r?\n/);
    let currentHead = 0;
    let currentHeadHash = "";
    for (const line of lines) {
      if (line.startsWith("[searcher/source-header] ")) {
        try {
          const h = JSON.parse(line.slice("[searcher/source-header] ".length)) as {
            sourceBlock?: number;
            sourceBlockHash?: string;
          };
          if (typeof h.sourceBlock === "number") currentHead = h.sourceBlock;
          if (typeof h.sourceBlockHash === "string") currentHeadHash = h.sourceBlockHash;
        } catch {
          // ignore
        }
        continue;
      }
      if (line.startsWith("[searcher/backrun-mempool] source=")) {
        const src = line.match(/source=([^ ]+)/)?.[1] ?? "unknown";
        const victimPrefix = line.match(/victim=(0x[0-9a-fA-F]+)/)?.[1]?.toLowerCase() ?? "";
        const outcome = (line.match(/outcome=([^ ]+)/)?.[1] ?? "rpc_error") as BackrunEvaluationOutcome;
        const numField = (k: string): number | undefined => {
          const m = line.match(new RegExp(`\\b${k}=([0-9.]+)ms`));
          return m ? Number(m[1]) : undefined;
        };
        const totalMs = numField("total") ?? 0;
        const r2MaxRpc = numField("r2MaxRpc");
        const r3aMaxRpc = numField("r3aMaxRpc");
        const receivedAtMs = line.match(/receivedAtMs=(\d+)/)?.[1] ? Number(line.match(/receivedAtMs=(\d+)/)![1]) : undefined;
        const bestGross = line.match(/bestGross=(\d+)/)?.[1];
        const gas = line.match(/gas=(\d+)/)?.[1];
        const shadow = shadowByVictimPrefix.get(victimPrefix);
        const fullHash = typeof shadow?.victimTxHash === "string" ? shadow.victimTxHash.toLowerCase() : victimPrefix;
        const targetBlock = typeof shadow?.targetBlock === "number" ? shadow.targetBlock : currentHead + 1;
        const { stageId, stallCode } = classifyEvaluationOutcome(outcome, {
          hasR2Timing: r2MaxRpc !== undefined,
          hasR3aTiming: r3aMaxRpc !== undefined,
        });
        const timingsMs: Record<string, number> = { total: totalMs };
        for (const k of ["r2Prep", "r2MaxRpc", "r2RpcCrit", "r3aMaxRpc", "r3aBuild", "r3aComp", "r3aTmpl", "r3aDec"]) {
          const v = numField(k);
          if (v !== undefined) timingsMs[k] = v;
        }
        traces.push({
          traceKey: fullHash,
          kind: "victim_tx",
          source: src,
          victimTxHash: fullHash,
          targetBlock,
          ...(currentHeadHash ? { parentBlockHash: currentHeadHash } : {}),
          outcome,
          terminalStage: STAGE_NAME_BY_ID[stageId] ?? `STAGE_${stageId}`,
          stallCode,
          stallName: STALL_NAME_BY_CODE[stallCode] ?? `STALL_${stallCode}`,
          totalMs,
          timingsMs,
          ...(receivedAtMs !== undefined ? { receivedAtMs } : {}),
          submitted: Boolean(shadow),
          ...(bestGross ? { grossProfitWei: bestGross } : typeof shadow?.grossProfitWei === "string" ? { grossProfitWei: shadow.grossProfitWei } : {}),
          ...(typeof shadow?.coinbaseBidWei === "string" ? { coinbaseBidWei: shadow.coinbaseBidWei } : {}),
          ...(typeof shadow?.netProfitWei === "string" ? { netProfitWei: shadow.netProfitWei } : {}),
          ...(gas ? { gasUsed: gas } : typeof shadow?.gasUsed === "string" ? { gasUsed: shadow.gasUsed } : {}),
          ...(Array.isArray(shadow?.edgeIds) ? { edgeIds: shadow.edgeIds.map(String) } : {}),
          waterfall: [
            {
              stageId,
              stageName: STAGE_NAME_BY_ID[stageId] ?? `STAGE_${stageId}`,
              stallCode,
              stallName: STALL_NAME_BY_CODE[stallCode] ?? `STALL_${stallCode}`,
              elapsedUs: Math.round(totalMs * 1000),
              timestampMs: receivedAtMs ?? 0,
              detail: { outcome, timingsMs, shadow: shadow ?? null },
            },
          ],
        });
        continue;
      }
      if (line.startsWith("[searcher/state-stream] stream=")) {
        const streamName = line.match(/stream=([^ ]+)/)?.[1] ?? "state-stream";
        const seq = Number(line.match(/seq=(\d+)/)?.[1] ?? 0);
        const targetBlock = Number(line.match(/target=(\d+)/)?.[1] ?? currentHead + 1);
        const outcome = (line.match(/outcome=([^ ]+)/)?.[1] ?? "rpc_error") as BackrunEvaluationOutcome;
        const numField = (k: string): number | undefined => {
          const m = line.match(new RegExp(`\\b${k}=([0-9.]+)ms`));
          return m ? Number(m[1]) : undefined;
        };
        const totalMs = numField("total") ?? 0;
        const r2 = numField("r2");
        const r3a = numField("r3a");
        const receivedAtMs = line.match(/receivedAtMs=(\d+)/)?.[1] ? Number(line.match(/receivedAtMs=(\d+)/)![1]) : undefined;
        const bestGross = line.match(/bestGross=(\d+)/)?.[1];
        const gas = line.match(/gas=(\d+)/)?.[1];
        const shadow = ssShadowByKey.get(`${streamName}:${seq}`);
        const { stageId, stallCode } = classifyEvaluationOutcome(outcome, {
          hasR2Timing: r2 !== undefined,
          hasR3aTiming: r3a !== undefined,
        });
        const timingsMs: Record<string, number> = { total: totalMs };
        for (const k of ["r2", "r2LocMs", "r2RpcCrit", "enum", "r3a", "r3aMaxRpc", "r3aRpcCrit", "r3aBuild", "r3b"]) {
          const v = numField(k);
          if (v !== undefined) timingsMs[k] = v;
        }
        traces.push({
          traceKey: `${streamName}:${seq}`,
          kind: "state_stream",
          source: streamName,
          streamName,
          streamSeq: seq,
          targetBlock,
          ...(currentHeadHash ? { parentBlockHash: currentHeadHash } : {}),
          outcome,
          terminalStage: STAGE_NAME_BY_ID[stageId] ?? `STAGE_${stageId}`,
          stallCode,
          stallName: STALL_NAME_BY_CODE[stallCode] ?? `STALL_${stallCode}`,
          totalMs,
          timingsMs,
          ...(receivedAtMs !== undefined ? { receivedAtMs } : {}),
          submitted: Boolean(shadow),
          ...(bestGross ? { grossProfitWei: bestGross } : {}),
          ...(gas ? { gasUsed: gas } : {}),
          waterfall: [
            {
              stageId,
              stageName: STAGE_NAME_BY_ID[stageId] ?? `STAGE_${stageId}`,
              stallCode,
              stallName: STALL_NAME_BY_CODE[stallCode] ?? `STALL_${stallCode}`,
              elapsedUs: Math.round(totalMs * 1000),
              timestampMs: receivedAtMs ?? 0,
              detail: { outcome, timingsMs, shadow: shadow ?? null },
            },
          ],
        });
      }
    }
  }
  return { sourceMode: "legacy-run-artifacts", traces };
}

export function summarizeRunStalls(runDir: string, loaded = loadUnifiedRunTraces(runDir)): RunStallSummary {
  const bySource: Record<string, number> = {};
  const byStall: Record<string, number> = {};
  const byStage: Record<string, number> = {};
  const ssMs: number[] = [];
  const brMs: number[] = [];
  let submittedCount = 0;

  for (const t of loaded.traces) {
    bySource[t.source] = (bySource[t.source] ?? 0) + 1;
    byStall[t.stallName] = (byStall[t.stallName] ?? 0) + 1;
    byStage[t.terminalStage] = (byStage[t.terminalStage] ?? 0) + 1;
    if (t.submitted) submittedCount++;
    if (t.totalMs > 0) {
      if (t.kind === "state_stream") ssMs.push(t.totalMs);
      else brMs.push(t.totalMs);
    }
  }
  return {
    runDir,
    sourceMode: loaded.sourceMode,
    totalTraces: loaded.traces.length,
    bySource,
    byStall,
    byStage,
    submittedCount,
    latencyMs: {
      stateStreamP50: percentile(ssMs, 0.5),
      stateStreamP90: percentile(ssMs, 0.9),
      backrunP50: percentile(brMs, 0.5),
      backrunP90: percentile(brMs, 0.9),
    },
  };
}

interface RpcReceipt {
  readonly transactionHash: string;
  readonly transactionIndex: string;
  readonly blockNumber: string;
  readonly blockHash: string;
  readonly from: string;
  readonly to: string | null;
  readonly status: string;
  readonly gasUsed: string;
  readonly effectiveGasPrice?: string;
  readonly logs: ReadonlyArray<{
    readonly address: string;
    readonly topics: readonly string[];
    readonly data: string;
  }>;
}

function extractNonTokenPoolEmitters(logs: RpcReceipt["logs"]): string[] {
  const emitters = new Set<string>();
  for (const log of logs) {
    const addr = log.address.toLowerCase();
    if (COMMON_TOKEN_NOISE.has(addr)) continue;
    // Skip pure ERC20 Transfer-only contracts unless they emit a non-Transfer DEX/pool event
    const topic0 = log.topics[0]?.toLowerCase();
    if (topic0 && topic0 !== TRANSFER_TOPIC0) {
      emitters.add(addr);
    }
  }
  return [...emitters];
}

/**
 * S11_POSTMORTEM: Checks the canonical block where `victimTxHash` landed, locates any adjacent
 * on-chain backrun transaction (`victimTxIndex + 1..3`) sharing pool emitters, and attributes
 * why we won or lost (`WIN_OUR_TX`, `LOSS_LATENCY`, `LOSS_BRIBE`, `LOSS_COVERAGE`,
 * `LOSS_SIZING_ROUTE`, `LOSS_FALSE_NEGATIVE`, `NO_ONCHAIN_ARB`).
 */
export async function runVictimOnChainPostmortem(input: {
  readonly rpc: ReplayRpcClient;
  readonly victimTxHash: string;
  readonly ourTrace?: UnifiedVictimTrace | null;
  readonly ourWallet?: string | null;
  readonly knownCatalogAddresses?: ReadonlySet<string>;
}): Promise<VictimPostmortemResult> {
  const hashLow = input.victimTxHash.toLowerCase();
  const receipt = await input.rpc.call<RpcReceipt | null>("eth_getTransactionReceipt", [hashLow]);
  if (!receipt) {
    return {
      victimTxHash: hashLow,
      includedBlockNumber: null,
      includedBlockHash: null,
      victimTxIndex: null,
      victimSucceeded: null,
      victimNonTokenEmitters: [],
      uncoveredEmitters: [],
      onChainWinner: null,
      verdict: "VICTIM_NOT_MINED",
      explanation: "Victim transaction has no canonical receipt (dropped, replaced, or unmined).",
    };
  }
  const blockNumber = Number(BigInt(receipt.blockNumber));
  const victimTxIndex = Number(BigInt(receipt.transactionIndex));
  const victimSucceeded = receipt.status === "0x1";
  const victimPools = extractNonTokenPoolEmitters(receipt.logs);
  const victimPoolSet = new Set(victimPools);
  const uncoveredEmitters = input.knownCatalogAddresses
    ? victimPools.filter((a) => !input.knownCatalogAddresses!.has(a))
    : [];

  const blockReceipts = await input.rpc.call<RpcReceipt[] | null>("eth_getBlockReceipts", [
    receipt.blockNumber,
  ]);
  const blockObj = await input.rpc.call<{ baseFeePerGas?: string } | null>("eth_getBlockByNumber", [
    receipt.blockNumber,
    false,
  ]);
  const baseFee = blockObj?.baseFeePerGas ? BigInt(blockObj.baseFeePerGas) : 0n;

  const ourWalletLow = input.ourWallet ? input.ourWallet.toLowerCase() : null;
  let winner: OnChainBackrunCandidate | null = null;
  if (Array.isArray(blockReceipts) && victimPoolSet.size > 0) {
    for (let idx = victimTxIndex + 1; idx <= Math.min(blockReceipts.length - 1, victimTxIndex + 3); idx++) {
      const cand = blockReceipts[idx];
      if (!cand || cand.status !== "0x1") continue;
      if (cand.from.toLowerCase() === receipt.from.toLowerCase()) continue;
      const candPools = extractNonTokenPoolEmitters(cand.logs);
      const shared = candPools.filter((a) => victimPoolSet.has(a));
      if (shared.length === 0) continue;
      const winnerOnly = candPools.filter((a) => !victimPoolSet.has(a));
      if (winnerOnly.length === 0) continue;
      const gasUsed = BigInt(cand.gasUsed);
      const effPrice = cand.effectiveGasPrice ? BigInt(cand.effectiveGasPrice) : baseFee;
      const priorityFeePerGas = effPrice > baseFee ? effPrice - baseFee : 0n;
      const isOurWallet = Boolean(
        ourWalletLow &&
          (cand.from.toLowerCase() === ourWalletLow || cand.to?.toLowerCase() === ourWalletLow),
      );
      winner = {
        txHash: cand.transactionHash.toLowerCase(),
        txIndex: idx,
        from: cand.from.toLowerCase(),
        to: cand.to ? cand.to.toLowerCase() : null,
        gasUsed,
        effectiveGasPrice: effPrice,
        priorityFeePaidWei: priorityFeePerGas * gasUsed,
        sharedNonTokenPools: shared,
        winnerOnlyNonTokenPools: winnerOnly,
        isOurWallet,
      };
      break;
    }
  }

  if (!winner) {
    return {
      victimTxHash: hashLow,
      includedBlockNumber: blockNumber,
      includedBlockHash: receipt.blockHash.toLowerCase(),
      victimTxIndex,
      victimSucceeded,
      victimNonTokenEmitters: victimPools,
      uncoveredEmitters,
      onChainWinner: null,
      verdict: "NO_ONCHAIN_ARB",
      explanation: "No adjacent on-chain backrun sharing victim pool emitters landed within +1..+3 tx positions.",
    };
  }
  if (winner.isOurWallet) {
    return {
      victimTxHash: hashLow,
      includedBlockNumber: blockNumber,
      includedBlockHash: receipt.blockHash.toLowerCase(),
      victimTxIndex,
      victimSucceeded,
      victimNonTokenEmitters: victimPools,
      uncoveredEmitters,
      onChainWinner: winner,
      verdict: "WIN_OUR_TX",
      explanation: `Our wallet landed the winning backrun at txIndex=${winner.txIndex} (${winner.txHash}).`,
    };
  }

  const winnerUncovered = input.knownCatalogAddresses
    ? [...winner.sharedNonTokenPools, ...winner.winnerOnlyNonTokenPools].filter(
        (a) => !input.knownCatalogAddresses!.has(a),
      )
    : [];
  const trace = input.ourTrace;
  if (!trace) {
    return {
      victimTxHash: hashLow,
      includedBlockNumber: blockNumber,
      includedBlockHash: receipt.blockHash.toLowerCase(),
      victimTxIndex,
      victimSucceeded,
      victimNonTokenEmitters: victimPools,
      uncoveredEmitters,
      onChainWinner: winner,
      verdict: winnerUncovered.length > 0 ? "LOSS_COVERAGE" : "LOSS_LATENCY",
      explanation:
        winnerUncovered.length > 0
          ? `Victim not evaluated by us and winner used ${winnerUncovered.length} pool(s) outside our catalog.`
          : "Victim was not evaluated by us before inclusion (never seen in time or dropped pre-eval).",
    };
  }
  if (trace.submitted) {
    const ourBid = trace.coinbaseBidWei ? BigInt(trace.coinbaseBidWei) : 0n;
    if (trace.totalMs > 50) {
      return {
        victimTxHash: hashLow,
        includedBlockNumber: blockNumber,
        includedBlockHash: receipt.blockHash.toLowerCase(),
        victimTxIndex,
        victimSucceeded,
        victimNonTokenEmitters: victimPools,
        uncoveredEmitters,
        onChainWinner: winner,
        verdict: "LOSS_LATENCY",
        explanation: `We submitted (ourBid=${ourBid} wei) after slow eval (${trace.totalMs.toFixed(1)}ms); winner ${winner.txHash} landed at pos #${winner.txIndex}.`,
      };
    }
    return {
      victimTxHash: hashLow,
      includedBlockNumber: blockNumber,
      includedBlockHash: receipt.blockHash.toLowerCase(),
      victimTxIndex,
      victimSucceeded,
      victimNonTokenEmitters: victimPools,
      uncoveredEmitters,
      onChainWinner: winner,
      verdict: "LOSS_BRIBE",
      explanation: `We submitted fast (${trace.totalMs.toFixed(1)}ms, bid=${ourBid} wei) but winner ${winner.txHash} outbid/beat us at pos #${winner.txIndex}.`,
    };
  }
  if (
    trace.stallCode === STALL_CODE.ABORT_EVAL_DEADLINE ||
    trace.stallCode === STALL_CODE.ABORT_PREEMPTED_BY_NEWER_FRAME ||
    trace.stallCode === STALL_CODE.ABORT_SLOT_DEADLINE
  ) {
    return {
      victimTxHash: hashLow,
      includedBlockNumber: blockNumber,
      includedBlockHash: receipt.blockHash.toLowerCase(),
      victimTxIndex,
      victimSucceeded,
      victimNonTokenEmitters: victimPools,
      uncoveredEmitters,
      onChainWinner: winner,
      verdict: "LOSS_LATENCY",
      explanation: `Our evaluation aborted (${trace.stallName}) at ${trace.totalMs.toFixed(1)}ms while winner ${winner.txHash} captured the backrun.`,
    };
  }
  if (winnerUncovered.length > 0 || trace.stallCode === STALL_CODE.DROP_R1_NO_IMPACTED_POOLS) {
    return {
      victimTxHash: hashLow,
      includedBlockNumber: blockNumber,
      includedBlockHash: receipt.blockHash.toLowerCase(),
      victimTxIndex,
      victimSucceeded,
      victimNonTokenEmitters: victimPools,
      uncoveredEmitters,
      onChainWinner: winner,
      verdict: "LOSS_COVERAGE",
      explanation: `Winner ${winner.txHash} used pool(s) outside our active catalog (${winnerUncovered.slice(0, 4).join(", ") || "victim pools uncovered"}); our stall=${trace.stallName}.`,
    };
  }
  if (
    trace.stallCode === STALL_CODE.DROP_R3A_NO_PROFITABLE_AMOUNT ||
    trace.stallCode === STALL_CODE.DROP_NET_PROFIT_BELOW_THRESHOLD ||
    trace.stallCode === STALL_CODE.DROP_ENUM_NO_CYCLE
  ) {
    return {
      victimTxHash: hashLow,
      includedBlockNumber: blockNumber,
      includedBlockHash: receipt.blockHash.toLowerCase(),
      victimTxIndex,
      victimSucceeded,
      victimNonTokenEmitters: victimPools,
      uncoveredEmitters,
      onChainWinner: winner,
      verdict: "LOSS_SIZING_ROUTE",
      explanation: `We saw the victim and pools, but stalled at ${trace.terminalStage} (${trace.stallName}); winner ${winner.txHash} found a profitable route using pools [${winner.winnerOnlyNonTokenPools.slice(0, 3).join(", ")}].`,
    };
  }
  return {
    victimTxHash: hashLow,
    includedBlockNumber: blockNumber,
    includedBlockHash: receipt.blockHash.toLowerCase(),
    victimTxIndex,
    victimSucceeded,
    victimNonTokenEmitters: victimPools,
    uncoveredEmitters,
    onChainWinner: winner,
    verdict: "LOSS_FALSE_NEGATIVE",
    explanation: `We rejected the victim at ${trace.terminalStage} (${trace.stallName}) even though on-chain backrun ${winner.txHash} succeeded.`,
  };
}

/**
 * Deterministic victim simulation replay against parent block (`N - 1`), preferring local Reth
 * (free for last 10,064 blocks ≈ 33h) and falling back to Archive RPC for older blocks.
 */
export async function replayVictimExactAgainstParent(input: {
  readonly localRpc: ReplayRpcClient;
  readonly archiveRpc?: ReplayRpcClient | null;
  readonly victimTxHash: string;
  readonly knownCatalogAddresses?: ReadonlySet<string>;
}): Promise<ExactReplayResult> {
  const hashLow = input.victimTxHash.toLowerCase();
  type FullRpcTx = {
    blockNumber?: string | null;
    from: string;
    to: string | null;
    input?: string;
    data?: string;
    value?: string;
    gas?: string;
    gasPrice?: string;
    maxFeePerGas?: string;
    maxPriorityFeePerGas?: string;
    maxFeePerBlobGas?: string;
    blobVersionedHashes?: string[];
    accessList?: unknown[];
    authorizationList?: unknown[];
  };
  let txObj: FullRpcTx | null = null;
  let localTxLookupFailed = false;
  try {
    txObj = await input.localRpc.call<FullRpcTx | null>("eth_getTransactionByHash", [hashLow]);
  } catch {
    localTxLookupFailed = true;
  }
  const useArchiveForTx = (!txObj || localTxLookupFailed) && Boolean(input.archiveRpc);
  const resolvedTx =
    txObj ??
    (input.archiveRpc
      ? await input.archiveRpc.call<FullRpcTx | null>("eth_getTransactionByHash", [hashLow])
      : null);
  if (!resolvedTx || !resolvedTx.blockNumber) {
    throw new Error(`Victim transaction ${hashLow} not found on local or archive RPC`);
  }
  const blockNum = Number(BigInt(resolvedTx.blockNumber));
  const parentNum = blockNum - 1;
  let localCanServe = false;
  if (!useArchiveForTx) {
    try {
      const headHex = await input.localRpc.call<string>("eth_blockNumber", []);
      const headNum = Number(BigInt(headHex));
      localCanServe = headNum - parentNum <= 10_000;
    } catch {
      localCanServe = false;
    }
  }
  const rpc = localCanServe || !input.archiveRpc ? input.localRpc : input.archiveRpc;
  const rpcSource: "local-reth" | "archive-fallback" = localCanServe || !input.archiveRpc ? "local-reth" : "archive-fallback";

  const parentHex = `0x${parentNum.toString(16)}`;
  const parentBlk = await rpc.call<{ hash: string; timestamp: string; gasLimit: string; baseFeePerGas?: string }>(
    "eth_getBlockByNumber",
    [parentHex, false],
  );
  const targetBlk = await rpc.call<{
    timestamp: string;
    gasLimit: string;
    baseFeePerGas?: string;
    miner?: string;
    mixHash?: string;
  }>("eth_getBlockByNumber", [resolvedTx.blockNumber, false]);
  const t0 = performance.now();
  const simRes = await rpc.call<
    Array<{
      calls?: Array<{
        status?: string;
        gasUsed?: string;
        error?: { message?: string };
        logs?: Array<{ address: string; topics?: string[]; data?: string }>;
      }>;
    }>
  >("eth_simulateV1", [
    {
      blockStateCalls: [
        {
          blockOverrides: {
            number: resolvedTx.blockNumber,
            time: targetBlk.timestamp,
            gasLimit: targetBlk.gasLimit,
            ...(targetBlk.baseFeePerGas ? { baseFeePerGas: targetBlk.baseFeePerGas } : {}),
            ...(targetBlk.miner ? { feeRecipient: targetBlk.miner } : {}),
            ...(targetBlk.mixHash ? { prevRandao: targetBlk.mixHash } : {}),
          },
          calls: [
            {
              from: resolvedTx.from,
              ...(resolvedTx.to ? { to: resolvedTx.to } : {}),
              data: resolvedTx.input ?? resolvedTx.data ?? "0x",
              value: resolvedTx.value ?? "0x0",
              ...(resolvedTx.gas ? { gas: resolvedTx.gas } : {}),
              ...(resolvedTx.maxFeePerGas
                ? {
                    maxFeePerGas: resolvedTx.maxFeePerGas,
                    ...(resolvedTx.maxPriorityFeePerGas
                      ? { maxPriorityFeePerGas: resolvedTx.maxPriorityFeePerGas }
                      : {}),
                  }
                : resolvedTx.gasPrice
                  ? { gasPrice: resolvedTx.gasPrice }
                  : {}),
              ...(resolvedTx.maxFeePerBlobGas ? { maxFeePerBlobGas: resolvedTx.maxFeePerBlobGas } : {}),
              ...(Array.isArray(resolvedTx.blobVersionedHashes) && resolvedTx.blobVersionedHashes.length > 0
                ? { blobVersionedHashes: resolvedTx.blobVersionedHashes }
                : {}),
              ...(Array.isArray(resolvedTx.accessList) && resolvedTx.accessList.length > 0
                ? { accessList: resolvedTx.accessList }
                : {}),
              ...(Array.isArray(resolvedTx.authorizationList) && resolvedTx.authorizationList.length > 0
                ? { authorizationList: resolvedTx.authorizationList }
                : {}),
            },
          ],
        },
      ],
      validation: false,
      traceTransfers: false,
      returnFullTransactions: false,
    },
    { blockHash: parentBlk.hash, requireCanonical: true },
  ]);
  const simWallMs = Number((performance.now() - t0).toFixed(2));
  const call0 = simRes?.[0]?.calls?.[0];
  const logs = (call0?.logs ?? []).map((l) => ({
    address: l.address.toLowerCase(),
    topics: l.topics ?? [],
    data: l.data ?? "0x",
  }));
  const touched = [...new Set(logs.map((l) => l.address))];
  const nonTokenEmitters = extractNonTokenPoolEmitters(logs);
  const uncoveredAddresses = input.knownCatalogAddresses
    ? nonTokenEmitters.filter((a) => !input.knownCatalogAddresses!.has(a))
    : [];
  return {
    victimTxHash: hashLow,
    parentBlockNumber: parentNum,
    parentBlockHash: parentBlk.hash.toLowerCase(),
    rpcSource,
    victimSimulatedSuccess: call0?.status === "0x1",
    victimGasUsed: call0?.gasUsed ? Number(BigInt(call0.gasUsed)) : 0,
    touchedAddresses: touched,
    nonTokenEmitters,
    uncoveredAddresses,
    simWallMs,
    ...(call0?.error?.message ? { revertReason: call0.error.message } : {}),
  };
}

/**
 * Scans all canonical blocks in a run window (`[first..last]`) on local Reth ($0 Alchemy)
 * to discover every on-chain adjacent backrun opportunity and cross-reference against our traces.
 */
export async function scanRunMissedArbs(input: {
  readonly runDir: string;
  readonly rpc: ReplayRpcClient;
  readonly top?: number;
  readonly maxBlocks?: number;
}): Promise<{
  readonly blocksScanned: number;
  readonly totalOnChainBackrunsDetected: number;
  readonly verdictCounts: Readonly<Record<string, number>>;
  readonly topMissed: ReadonlyArray<VictimPostmortemResult & { readonly ourTraceSummary: string | null }>;
}> {
  const { traces } = loadUnifiedRunTraces(input.runDir);
  const traceByHash = new Map<string, UnifiedVictimTrace>();
  for (const t of traces) {
    if (t.victimTxHash && t.victimTxHash.length === 66) {
      traceByHash.set(t.victimTxHash.toLowerCase(), t);
    }
  }
  const ourWallet = loadOurWalletFromRun(input.runDir);
  const knownCatalog = loadKnownCatalogAddressesFromRun(input.runDir);

  let firstBlock = 0;
  let lastBlock = 0;
  const endedPath = join(input.runDir, "ended.json");
  if (existsSync(endedPath)) {
    try {
      const e = JSON.parse(readFileSync(endedPath, "utf8")) as { first?: number; last?: number };
      if (typeof e.first === "number") firstBlock = e.first;
      if (typeof e.last === "number") lastBlock = e.last;
    } catch {
      // ignore
    }
  }
  if (firstBlock === 0 || lastBlock === 0) {
    let minBlk = Number.POSITIVE_INFINITY;
    let maxBlk = 0;
    for (let i = 0; i < traces.length; i++) {
      const b = traces[i]!.targetBlock;
      if (b > 0) {
        if (b < minBlk) minBlk = b;
        if (b > maxBlk) maxBlk = b;
      }
    }
    if (Number.isFinite(minBlk) && maxBlk > 0) {
      firstBlock = minBlk;
      lastBlock = maxBlk;
    }
  }
  if (firstBlock === 0 || lastBlock < firstBlock) {
    return { blocksScanned: 0, totalOnChainBackrunsDetected: 0, verdictCounts: {}, topMissed: [] };
  }
  const limit = Math.min(lastBlock - firstBlock + 1, input.maxBlocks ?? 120);
  const verdictCounts: Record<string, number> = {};
  const missed: Array<VictimPostmortemResult & { readonly ourTraceSummary: string | null }> = [];
  let totalBackruns = 0;

  for (let i = 0; i < limit; i++) {
    const blkNum = firstBlock + i;
    const blkHex = `0x${blkNum.toString(16)}`;
    let receipts: RpcReceipt[] | null = null;
    try {
      receipts = await input.rpc.call<RpcReceipt[] | null>("eth_getBlockReceipts", [blkHex]);
    } catch {
      continue;
    }
    if (!Array.isArray(receipts) || receipts.length < 2) continue;
    const blockObj = await input.rpc
      .call<{ baseFeePerGas?: string } | null>("eth_getBlockByNumber", [blkHex, false])
      .catch(() => null);
    const baseFee = blockObj?.baseFeePerGas ? BigInt(blockObj.baseFeePerGas) : 0n;

    // Identify adjacent backrun pairs (tx[k] swaps on pool P, tx[k+1] swaps on same pool P + >=1 other pool).
    const emittersByIdx = receipts.map((r) => (r.status === "0x1" ? extractNonTokenPoolEmitters(r.logs) : []));
    for (let k = 0; k < receipts.length - 1; k++) {
      const victimPools = emittersByIdx[k]!;
      if (victimPools.length === 0) continue;
      const nextPools = emittersByIdx[k + 1]!;
      if (nextPools.length < 2) continue;
      const vSet = new Set(victimPools);
      const shared = nextPools.filter((p) => vSet.has(p));
      if (shared.length === 0) continue;
      const winnerOnly = nextPools.filter((p) => !vSet.has(p));
      if (winnerOnly.length === 0) continue;
      const vRcpt = receipts[k]!;
      const wRcpt = receipts[k + 1]!;
      if (vRcpt.from.toLowerCase() === wRcpt.from.toLowerCase()) continue;

      totalBackruns++;
      const vHash = vRcpt.transactionHash.toLowerCase();
      const ourTrace = traceByHash.get(vHash) ?? null;
      const gasUsed = BigInt(wRcpt.gasUsed);
      const effPrice = wRcpt.effectiveGasPrice ? BigInt(wRcpt.effectiveGasPrice) : baseFee;
      const priorityWei = (effPrice > baseFee ? effPrice - baseFee : 0n) * gasUsed;
      const isOur = Boolean(
        ourWallet &&
          (wRcpt.from.toLowerCase() === ourWallet || wRcpt.to?.toLowerCase() === ourWallet),
      );
      const winnerUncovered = [...shared, ...winnerOnly].filter((a) => !knownCatalog.has(a));
      let verdict: VictimPostmortemResult["verdict"];
      let explanation: string;
      if (isOur) {
        verdict = "WIN_OUR_TX";
        explanation = `Won at block ${blkNum} pos #${k + 1}`;
      } else if (!ourTrace) {
        verdict = winnerUncovered.length > 0 ? "LOSS_COVERAGE" : "LOSS_LATENCY";
        explanation =
          winnerUncovered.length > 0
            ? `Not evaluated; winner used ${winnerUncovered.length} pool(s) outside SQL catalog`
            : "Victim not seen/admitted before block sealed (private flow or admission miss)";
      } else if (ourTrace.submitted) {
        verdict = ourTrace.totalMs > 50 ? "LOSS_LATENCY" : "LOSS_BRIBE";
        explanation = `Submitted in ${ourTrace.totalMs.toFixed(1)}ms; beaten by ${wRcpt.transactionHash}`;
      } else if (
        ourTrace.stallCode === STALL_CODE.ABORT_EVAL_DEADLINE ||
        ourTrace.stallCode === STALL_CODE.ABORT_PREEMPTED_BY_NEWER_FRAME ||
        ourTrace.stallCode === STALL_CODE.ABORT_SLOT_DEADLINE
      ) {
        verdict = "LOSS_LATENCY";
        explanation = `Aborted (${ourTrace.stallName}) at ${ourTrace.totalMs.toFixed(1)}ms`;
      } else if (winnerUncovered.length > 0 || ourTrace.stallCode === STALL_CODE.DROP_R1_NO_IMPACTED_POOLS) {
        verdict = "LOSS_COVERAGE";
        explanation = `Stalled ${ourTrace.stallName}; ${winnerUncovered.length} winner pool(s) uncovered`;
      } else {
        verdict = "LOSS_SIZING_ROUTE";
        explanation = `Stalled at ${ourTrace.terminalStage} (${ourTrace.stallName})`;
      }
      verdictCounts[verdict] = (verdictCounts[verdict] ?? 0) + 1;
      if (verdict !== "WIN_OUR_TX") {
        missed.push({
          victimTxHash: vHash,
          includedBlockNumber: blkNum,
          includedBlockHash: vRcpt.blockHash.toLowerCase(),
          victimTxIndex: k,
          victimSucceeded: true,
          victimNonTokenEmitters: victimPools,
          uncoveredEmitters: victimPools.filter((a) => !knownCatalog.has(a)),
          onChainWinner: {
            txHash: wRcpt.transactionHash.toLowerCase(),
            txIndex: k + 1,
            from: wRcpt.from.toLowerCase(),
            to: wRcpt.to ? wRcpt.to.toLowerCase() : null,
            gasUsed,
            effectiveGasPrice: effPrice,
            priorityFeePaidWei: priorityWei,
            sharedNonTokenPools: shared,
            winnerOnlyNonTokenPools: winnerOnly,
            isOurWallet: false,
          },
          verdict,
          explanation,
          ourTraceSummary: ourTrace
            ? `source=${ourTrace.source} stage=${ourTrace.terminalStage} stall=${ourTrace.stallName} total=${ourTrace.totalMs.toFixed(1)}ms`
            : null,
        });
      }
    }
  }

  // Rank missed arbs by priority fee paid (highest MEV value first), then by observed-by-us first.
  missed.sort((a, b) => {
    const aObs = a.ourTraceSummary ? 1 : 0;
    const bObs = b.ourTraceSummary ? 1 : 0;
    if (aObs !== bObs) return bObs - aObs;
    const aFee = a.onChainWinner?.priorityFeePaidWei ?? 0n;
    const bFee = b.onChainWinner?.priorityFeePaidWei ?? 0n;
    return aFee > bFee ? -1 : aFee < bFee ? 1 : 0;
  });

  return {
    blocksScanned: limit,
    totalOnChainBackrunsDetected: totalBackruns,
    verdictCounts,
    topMissed: missed.slice(0, input.top ?? 20),
  };
}

export function exportVictimRegressionFixture(input: {
  readonly outputPath: string;
  readonly trace: UnifiedVictimTrace;
  readonly postmortem?: VictimPostmortemResult | null;
  readonly exactReplay?: ExactReplayResult | null;
}): string {
  const abs = resolve(input.outputPath);
  mkdirSync(dirname(abs), { recursive: true });
  const fixture = {
    schema: "mev-victim-regression-fixture/v1",
    exportedAt: new Date().toISOString(),
    trace: input.trace,
    postmortem: input.postmortem
      ? {
          ...input.postmortem,
          onChainWinner: input.postmortem.onChainWinner
            ? {
                ...input.postmortem.onChainWinner,
                gasUsed: input.postmortem.onChainWinner.gasUsed.toString(),
                effectiveGasPrice: input.postmortem.onChainWinner.effectiveGasPrice.toString(),
                priorityFeePaidWei: input.postmortem.onChainWinner.priorityFeePaidWei.toString(),
              }
            : null,
        }
      : null,
    exactReplay: input.exactReplay ?? null,
  };
  const serialized = scrubFlightRecorderMessage(JSON.stringify(fixture, null, 2) + "\n");
  writeFileSync(abs, serialized, { encoding: "utf8", mode: 0o600 });
  return abs;
}

export { SOURCE_KIND, STAGE_ID, STALL_CODE, type StallCodeValue };
