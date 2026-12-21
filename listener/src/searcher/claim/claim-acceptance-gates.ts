import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, Interface, ZeroAddress } from "ethers";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import {
  assertExecutionRounding,
  MAX_EXECUTION_ROUNDING_RAW_UNITS,
  resolveBlockScanExecutionRounding,
} from "../../shared/executor/amount-rounding.js";
import { postJsonRpc } from "../../shared/state/state-backend.js";
import { assembleClaimExecutionPlan } from "./claim-exit-planner.js";
import {
  CLAIM_ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT,
  CLAIM_ACCEPTANCE_SCHEMA_VERSION as GUARD_CLAIM_ACCEPTANCE_SCHEMA_VERSION,
  computeIndependentProgramHash,
} from "../protocol-acceptance-receipt.js";
import type { ExternalContractLogFact, ZeroLogLeafWriteFact } from "../parquet-edge-touch-bindings.js";
import type { SqlExtraPoolTouch } from "../strict-production-runtime-session.js";
import type { SelectorTxCensusEntry } from "../sql-incremental-window-cli.js";
import type { EthSimulateV1PrefixCall } from "../simulator/eth-simulate-v1.js";
import {
  batchMulticall3Aggregate3,
  batchReadExtCodeHashes,
  isEmptyExtCodeHash,
} from "../simulator/acceptance-batch-rpc.js";
import {
  buildPrefixReplayBlockOverrides,
  isInfrastructureReplayError,
  PREFIX_REPLAY_DEFAULT_CALL_GAS,
  type PrefixReplayBlockOverrides,
} from "../simulator/prefix-replay.js";

import {
  writeClaimBindingStoreSync,
  writeClaimTouchBindingsTableSync,
  type ClaimBindingEntry,
  type ClaimBindingStoreDocument,
  type ClaimInstanceRow,
  type ClaimTouchBindingRow,
  type ClaimWitnessRecord,
} from "../sql-claim-tables.js";
import type { ClaimFamilyPlugin, ClaimIdentitySide } from "../venues/adapter-family-plugin.js";
import type { AdapterRequest, AdapterRequestResult, CanonicalSource } from "../venues/adapter-request-program.js";
import type { CanonicalValue } from "../venues/canonical-value.js";
import { postEthSimulateV1 } from "../venues/declarative-claim-proof.js";
import { normalizeSelectorNativeClaimDefinition } from "../venues/selector-native-claim.js";
import type { SelectorNativeProgram } from "../venues/selector-native-definition.js";
import { selectExecutionPrograms } from "../venues/selector-program-role.js";
import {
  collectClaimRule43CausalTargets,
  computeTemplateCodeHash,
  evaluateClaimRule4,
  extractClaimTouchBindings,
  mergeClaimRule43IntoAuditResult,
  type ClaimExternalObservabilityProbeFn,
  type ClaimRule4AuditResult,
  type ClaimTraceCallFn,
} from "./claim-touch-bindings.js";
import {
  createJsonRpcClaimRule43Probers,
  runClaimRule43CausalPrecisionGate,
  type ClaimRule43CandidateTxResolverFn,
  type ClaimRule43TxProbeFn,
} from "./claim-rule4-causal-replay.js";
import type { WitnessSourceStore } from "../witness-replay/witness-source-store.js";

/** Gas budget appended after the 5B prefix: claim surplus reads + BotVM claim + balance reads. */
const CLAIM_GATE3_PROBE_GAS_BUDGET = 4n * PREFIX_REPLAY_DEFAULT_CALL_GAS;

const ZERO_ADDR = ZeroAddress.toLowerCase();
const ERC20_BAL_IFACE = new Interface(["function balanceOf(address) view returns (uint256)"]);
const PROBE_SENDER = "0x0000000000000000000000000000000000000001";
const NATIVE_BALANCE_OBSERVER = "0x000000000000000000000000000000000000beef";
const DEFAULT_GATE3_OWNER = "0x000000000000000000000000000000000000dEaD";
const DEFAULT_GATE3_EXECUTOR = "0x000000000000000000000000000000000000c0de";
const MAX_SIM_NATIVE_BALANCE_HEX = "0x56bc75e2d63100000"; // 100 ETH for gas only
const CLAIM_PROBE_GAS = "0x493e0";
const CLAIM_BOTVM_GAS = "0x500000";
const DEFAULT_BATCH_SIZE = 160;
const DOMINANT_CLUSTER_MIN_SHARE = 0.05;

export const CLAIM_ACCEPTANCE_SCHEMA_VERSION = GUARD_CLAIM_ACCEPTANCE_SCHEMA_VERSION;
export const DEFAULT_CLAIM_GATE1_MIN_DISCOVERY_PCT = CLAIM_ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT;

export function evaluateClaimConservation(input: {
  readonly naturalSurplus: bigint;
  readonly actualClaimed: bigint;
  readonly maxRoundingRawUnits?: bigint;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const maxTol = input.maxRoundingRawUnits ?? resolveBlockScanExecutionRounding();
  assertExecutionRounding(maxTol);
  if (input.actualClaimed <= 0n) {
    return {
      ok: false,
      reason: `actualClaimed=${input.actualClaimed} <= 0 (naturalSurplus=${input.naturalSurplus})`,
    };
  }
  if (input.actualClaimed > input.naturalSurplus) {
    return {
      ok: false,
      reason: `actualClaimed (${input.actualClaimed}) exceeds naturalSurplus (${input.naturalSurplus})`,
    };
  }
  const diff = input.naturalSurplus - input.actualClaimed;
  if (diff > maxTol) {
    return {
      ok: false,
      reason: `conservation mismatch: naturalSurplus=${input.naturalSurplus}, actualClaimed=${input.actualClaimed}, diff=${diff} > tol=${maxTol}`,
    };
  }
  return { ok: true };
}

function nativeBalanceReaderCode(targetLower: string): string {
  // PUSH20 <target> BALANCE PUSH0 MSTORE PUSH1 32 PUSH0 RETURN
  return `0x73${targetLower.replace(/^0x/, "")}315f5260205ff3`;
}

export interface ClaimGate1Result {
  readonly passed: boolean;
  readonly dormantZeroTx: boolean;
  readonly selectorTxCount: number;
  readonly physicalExcludedTxCount: number;
  readonly validSelectorTxCount: number;
  readonly coveredTxCount: number;
  readonly fullyCoveredTxCount: number;
  readonly txDiscoveryPct: number | null;
  readonly fullTxDiscoveryPct: number | null;
  readonly failureReasons: readonly string[];
}

export function evaluateClaimGate1(input: {
  readonly selector: string;
  readonly census: SelectorTxCensusEntry | undefined;
  readonly minDiscoveryPct?: number;
}): ClaimGate1Result {
  const minPct = input.minDiscoveryPct ?? DEFAULT_CLAIM_GATE1_MIN_DISCOVERY_PCT;
  const sel = input.selector.toLowerCase();
  const c = input.census;
  if (!c || typeof c.selectorTxCount !== "number") {
    return Object.freeze({
      passed: false,
      dormantZeroTx: false,
      selectorTxCount: 0,
      physicalExcludedTxCount: 0,
      validSelectorTxCount: 0,
      coveredTxCount: 0,
      fullyCoveredTxCount: 0,
      txDiscoveryPct: null,
      fullTxDiscoveryPct: null,
      failureReasons: Object.freeze([`Gate 1 FAIL: missing claimCensus entry for ${sel}`]),
    });
  }
  const selectorTxCount = c.selectorTxCount;
  const physicalExcludedTxCount = c.classifiedExcludedTxCount ?? 0;
  const validSelectorTxCount = Math.max(0, selectorTxCount - physicalExcludedTxCount);
  const coveredTxCount = c.coveredTxCount ?? 0;
  const fullyCoveredTxCount = c.fullyCoveredTxCount ?? 0;

  if (validSelectorTxCount === 0) {
    return Object.freeze({
      passed: true,
      dormantZeroTx: true,
      selectorTxCount,
      physicalExcludedTxCount,
      validSelectorTxCount: 0,
      coveredTxCount: 0,
      fullyCoveredTxCount: 0,
      txDiscoveryPct: null,
      fullTxDiscoveryPct: null,
      failureReasons: Object.freeze([]),
    });
  }

  const txDiscoveryPct = (coveredTxCount / validSelectorTxCount) * 100;
  const fullTxDiscoveryPct = (fullyCoveredTxCount / validSelectorTxCount) * 100;
  const failureReasons: string[] = [];
  if (txDiscoveryPct < minPct) {
    failureReasons.push(
      `Gate 1 FAIL: txDiscoveryPct ${txDiscoveryPct.toFixed(2)}% (${coveredTxCount}/${validSelectorTxCount}) < ${minPct}%`,
    );
  }
  if (fullTxDiscoveryPct < minPct) {
    failureReasons.push(
      `Gate 1 FAIL: fullTxDiscoveryPct ${fullTxDiscoveryPct.toFixed(2)}% (${fullyCoveredTxCount}/${validSelectorTxCount}) < ${minPct}%`,
    );
  }
  return Object.freeze({
    passed: failureReasons.length === 0,
    dormantZeroTx: false,
    selectorTxCount,
    physicalExcludedTxCount,
    validSelectorTxCount,
    coveredTxCount,
    fullyCoveredTxCount,
    txDiscoveryPct,
    fullTxDiscoveryPct,
    failureReasons: Object.freeze(failureReasons),
  });
}

export interface ClaimProgramDescriptor {
  readonly programId: string;
  readonly programKey: string;
  readonly programHash: string;
}

export interface SelectorNativeClaimProgramDescriptor extends ClaimProgramDescriptor {
  readonly hasSurplusFlow: boolean;
  readonly debitZero: boolean;
}

const __claimDir = dirname(fileURLToPath(import.meta.url));
const __selectorNativeVenuesDir = join(__claimDir, "..", "venues", "selector-native");

/**
 * Canonical Claim execution program id matching `compileSelectorNativeClaimFamily`
 * (`routes.directions[0].id` or fallback `program-${index}`).
 */
export function claimExecutionProgramId(prog: SelectorNativeProgram, index: number): string {
  const routeDirs = Array.isArray(prog.routes?.directions)
    ? (prog.routes!.directions as readonly Record<string, any>[])
    : [];
  return typeof routeDirs[0]?.id === "string" && routeDirs[0]!.id.length > 0
    ? routeDirs[0]!.id
    : `program-${index}`;
}

/**
 * Single shared Claim execution program descriptor builder used identically by
 * Unified Acceptance (`protocol-acceptance-test.ts`) and Ready 7200 companion
 * materialization (`runtime/sql-ready-builder.ts`) so `programId`, `programKey`, and
 * `programHash` always match `compileSelectorNativeClaimFamily(...)` without
 * introducing `.mjs`/`.d.mts` imports into the 174-family runtime capability closure.
 */
export function resolveSelectorNativeClaimProgramDescriptors(
  raw: unknown,
  options?: {
    readonly familyDir?: string;
    readonly programFiles?: readonly string[];
  },
): readonly SelectorNativeClaimProgramDescriptor[] {
  const def = normalizeSelectorNativeClaimDefinition(raw);
  const execEntries = selectExecutionPrograms(def);
  const selectorHex = def.selector.toLowerCase().replace(/^0x/, "");
  const defaultFamilyDir = join(__selectorNativeVenuesDir, `selector-${selectorHex}-family`);
  const familyDir =
    options?.familyDir ?? (existsSync(defaultFamilyDir) ? defaultFamilyDir : undefined);

  return Object.freeze(
    execEntries.map((entry, index) => {
      const programId = claimExecutionProgramId(entry.program, index);
      const candidateProgFile = options?.programFiles?.[index] ?? `${programId}.program.json`;
      const programHash =
        familyDir && existsSync(join(familyDir, "programs", candidateProgFile))
          ? computeIndependentProgramHash(familyDir, candidateProgFile, entry.programKey)
          : createHash("sha256").update(entry.programKey).digest("hex");
      const hasSurplusFlow = Boolean(entry.program.surplusFlow);
      const execEffects = Array.isArray(entry.program.execution?.effects)
        ? (entry.program.execution.effects as ReadonlyArray<{
            readonly kind?: unknown;
            readonly maximum?: unknown;
            readonly equals?: unknown;
          }>)
        : [];
      const debitEffect = execEffects.find((e) => e?.kind === "debit");
      const debitZero = Boolean(
        debitEffect && String(debitEffect.maximum) === "0" && debitEffect.equals === undefined,
      );
      return Object.freeze({
        programId,
        programKey: entry.programKey,
        programHash,
        hasSurplusFlow,
        debitZero,
      });
    }),
  );
}

export interface ClaimGate2Transport {
  readonly batchEthCallAtSource: (input: {
    readonly calls: readonly { readonly id: string; readonly to: string; readonly data: string }[];
    readonly source: CanonicalSource;
  }) => Promise<readonly AdapterRequestResult[]>;
  readonly getCodeAtSource: (input: {
    readonly addresses: readonly string[];
    readonly source: CanonicalSource;
  }) => Promise<ReadonlyMap<string, string>>;
}

export function createJsonRpcClaimGate2Transport(rpcUrl: string): ClaimGate2Transport {
  return {
    async batchEthCallAtSource({ calls, source }) {
      if (calls.length === 0) return [];
      const dedup: { to: string; data: string }[] = [];
      const idxByKey = new Map<string, number>();
      const reqMap: number[] = [];
      for (const c of calls) {
        const k = `${c.to.toLowerCase()}:${c.data.toLowerCase()}`;
        let idx = idxByKey.get(k);
        if (idx === undefined) {
          idx = dedup.length;
          idxByKey.set(k, idx);
          dedup.push({ to: c.to.toLowerCase(), data: c.data.toLowerCase() });
        }
        reqMap.push(idx);
      }
      const dedupRes: Array<{ ok: boolean; data: string }> = new Array(dedup.length);
      const claimRpcSend = async (method: string, params: readonly unknown[]): Promise<unknown> => {
        const res = await postJsonRpc(
          rpcUrl,
          { jsonrpc: "2.0", id: 1, method, params },
          AbortSignal.timeout(25_000),
        );
        if (res.statusCode < 200 || res.statusCode >= 300) {
          throw new Error(`claim gate2 ${method} HTTP ${res.statusCode}`);
        }
        const body = (res.body ?? {}) as { readonly error?: { readonly message?: string }; readonly result?: unknown };
        if (body.error) {
          throw new Error(`claim gate2 ${method} error: ${body.error.message ?? JSON.stringify(body.error)}`);
        }
        return body.result;
      };
      let usedMulticall = false;
      try {
        const mcRes = await batchMulticall3Aggregate3({
          rpc: claimRpcSend,
          calls: dedup.map((c) => ({ target: c.to, callData: c.data, allowFailure: true })),
          blockTag: { blockHash: source.hash, requireCanonical: true },
          chunkSize: 200,
          concurrency: 4,
        });
        for (let i = 0; i < dedup.length; i++) {
          dedupRes[i] = { ok: mcRes[i]!.success, data: mcRes[i]!.returnData };
        }
        usedMulticall = true;
      } catch {
        usedMulticall = false;
      }
      if (!usedMulticall) {
        for (let start = 0; start < dedup.length; start += DEFAULT_BATCH_SIZE) {
          const slice = dedup.slice(start, start + DEFAULT_BATCH_SIZE);
          const simCalls = await postEthSimulateV1({
            rpcUrl,
            blockStateCalls: [
              {
                calls: slice.map((c) => ({
                  from: PROBE_SENDER,
                  to: c.to,
                  data: c.data,
                  value: "0x0",
                  gas: CLAIM_PROBE_GAS,
                  gasPrice: "0x0",
                })),
              },
            ],
            sourceHash: source.hash,
            timeoutMs: 15_000,
          });
          assert.equal(simCalls.length, slice.length, "claim gate2 eth_simulateV1 length mismatch");
          for (let i = 0; i < slice.length; i++) {
            const r = simCalls[i]!;
            dedupRes[start + i] = {
              ok: r.status === "0x1",
              data: typeof r.returnData === "string" ? r.returnData.toLowerCase() : "0x",
            };
          }
        }
      }
      const provenance = Object.freeze({
        kind: "revm-strict",
        fingerprint: `claim-gate2:${source.hash.toLowerCase()}`,
      });
      return calls.map((c, i) => {
        const r = dedupRes[reqMap[i]!]!;
        return r.ok
          ? Object.freeze({
              id: c.id,
              ok: true as const,
              completion: "returned" as const,
              source,
              provenance,
              data: r.data,
            })
          : Object.freeze({
              id: c.id,
              ok: false as const,
              source,
              failure: "rpc" as const,
            });
      });
    },
    async getCodeAtSource({ addresses, source }) {
      const unique = [...new Set(addresses.map((a) => a.toLowerCase()))].sort();
      const out = new Map<string, string>();
      if (unique.length === 0) return out;
      const blockRef = { blockHash: source.hash, requireCanonical: true };
      const fetchCodeBatch = async (addrsToFetch: readonly string[]): Promise<Map<string, string>> => {
        const fetched = new Map<string, string>();
        const chunkSize = 64;
        for (let start = 0; start < addrsToFetch.length; start += chunkSize) {
          const slice = addrsToFetch.slice(start, start + chunkSize);
          const batch = slice.map((addr, idx) => ({
            jsonrpc: "2.0",
            id: idx + 1,
            method: "eth_getCode",
            params: [addr, blockRef],
          }));
          const res = await postJsonRpc(
            rpcUrl,
            batch as unknown as Parameters<typeof postJsonRpc>[1],
            AbortSignal.timeout(30_000),
          );
          if (res.statusCode < 200 || res.statusCode >= 300) {
            throw new Error(`claim gate2 eth_getCode HTTP ${res.statusCode}`);
          }
          const items = Array.isArray(res.body) ? (res.body as Array<{ id: number; result?: string }>) : [];
          const byId = new Map(items.map((x) => [x.id, x.result]));
          for (let i = 0; i < slice.length; i++) {
            const code = byId.get(i + 1);
            fetched.set(slice[i]!, typeof code === "string" ? code.toLowerCase() : "0x");
          }
        }
        return fetched;
      };
      // Deduplicate factory clones via 1-call BatchExtCodeHash (26 CU per 300 addresses)
      // and only invoke eth_getCode ONCE per unique non-empty EXTCODEHASH.
      if (unique.length >= 4) {
        try {
          const claimRpcSend = async (method: string, params: readonly unknown[]): Promise<unknown> => {
            const res = await postJsonRpc(
              rpcUrl,
              { jsonrpc: "2.0", id: 1, method, params },
              AbortSignal.timeout(25_000),
            );
            if (res.statusCode < 200 || res.statusCode >= 300) {
              throw new Error(`claim gate2 ${method} HTTP ${res.statusCode}`);
            }
            const body = (res.body ?? {}) as { readonly error?: { readonly message?: string }; readonly result?: unknown };
            if (body.error) {
              throw new Error(`claim gate2 ${method} error: ${body.error.message ?? JSON.stringify(body.error)}`);
            }
            return body.result;
          };
          const hashByAddr = await batchReadExtCodeHashes({
            rpc: claimRpcSend,
            addresses: unique,
            blockTag: blockRef,
            chunkSize: 300,
            concurrency: 4,
          });
          const repByHash = new Map<string, string>();
          const membersByHash = new Map<string, string[]>();
          for (const addr of unique) {
            const ch = hashByAddr.get(addr);
            if (!ch || isEmptyExtCodeHash(ch)) {
              out.set(addr, "0x");
              continue;
            }
            if (!repByHash.has(ch)) {
              repByHash.set(ch, addr);
              membersByHash.set(ch, [addr]);
            } else {
              membersByHash.get(ch)!.push(addr);
            }
          }
          if (repByHash.size > 0) {
            const repCodes = await fetchCodeBatch([...repByHash.values()]);
            for (const [ch, members] of membersByHash.entries()) {
              const code = repCodes.get(repByHash.get(ch)!) ?? "0x";
              for (const m of members) out.set(m, code);
            }
          }
          return out;
        } catch {
          out.clear();
        }
      }
      const fallback = await fetchCodeBatch(unique);
      for (const [k, v] of fallback.entries()) out.set(k, v);
      return out;
    },
  };
}

export interface ClaimGate2Result {
  readonly passed: boolean;
  readonly discoveredEdges: number;
  readonly objectiveExcludedEdges: number;
  readonly effectiveQuotableEdges: number;
  readonly boundEdges: number;
  readonly effectiveQuotedPct: number;
  readonly candidateBindings: Readonly<Record<string, ClaimBindingEntry>>;
  readonly unboundGapInstanceKeys: readonly string[];
  readonly objectiveExcludedKeys: readonly string[];
  readonly boundCountByProgramId: Readonly<Record<string, number>>;
  readonly failureReasons: readonly string[];
}

export function deriveClaimActionGroupKey(input: {
  readonly programId: string;
  readonly target: string;
  readonly sideKey: string;
  readonly sideCount: number;
}): string {
  const targetLow = input.target.toLowerCase();
  // Multi-side targets sharing one atomic call (e.g. V2 skim sweeping token0 & token1 together)
  // share `<programId>:<target>`; single-side claims scope per side.
  return input.sideCount >= 2 ? `${input.programId}:${targetLow}` : `${input.programId}:${targetLow}:${input.sideKey}`;
}

/**
 * Orthogonal Gate 2 (`anchorBlock` pure native cold readiness & objective exclusion funnel):
 * - ZERO synthetic pool funding, ZERO historical witness replay!
 * - Decodes identity & probes every enabled `program.surplusFlow` natively at `anchorBlock`.
 * - Natural `0n` surplus or deficit empty pool is valid cold readiness.
 * - Only independently proven empty-code targets enter `objectiveExcludedEdges`.
 */
export async function evaluateClaimGate2(input: {
  readonly selector: string;
  readonly instances: readonly ClaimInstanceRow[];
  readonly claimPlugin: ClaimFamilyPlugin;
  readonly programs: readonly ClaimProgramDescriptor[];
  readonly anchorSource: CanonicalSource;
  readonly transport: ClaimGate2Transport;
  readonly minQuotedPct?: number;
}): Promise<ClaimGate2Result> {
  const minQuotedPct = input.minQuotedPct ?? 85;
  const sel = input.selector.toLowerCase();
  const matchingInstances = input.instances.filter((i) => i.selector.toLowerCase() === sel);
  const discoveredEdges = matchingInstances.length;
  const boundCountByProgramId: Record<string, number> = Object.fromEntries(
    input.programs.map((p) => [p.programId, 0]),
  );

  if (discoveredEdges === 0) {
    return Object.freeze({
      passed: true,
      discoveredEdges: 0,
      objectiveExcludedEdges: 0,
      effectiveQuotableEdges: 0,
      boundEdges: 0,
      effectiveQuotedPct: 0,
      candidateBindings: Object.freeze({}),
      unboundGapInstanceKeys: Object.freeze([]),
      objectiveExcludedKeys: Object.freeze([]),
      boundCountByProgramId: Object.freeze(boundCountByProgramId),
      failureReasons: Object.freeze([]),
    });
  }

  const uniqueTargets = [...new Set(matchingInstances.map((i) => i.target.toLowerCase()))].sort();
  const codeByTarget = await input.transport.getCodeAtSource({
    addresses: uniqueTargets,
    source: input.anchorSource,
  });

  // 1. Batch identity reads at anchorBlock for all non-empty-code targets.
  const identityCalls: { id: string; to: string; data: string }[] = [];
  const identitySliceByTarget = new Map<string, { start: number; requests: readonly AdapterRequest[] }>();
  for (const target of uniqueTargets) {
    const code = codeByTarget.get(target) ?? "0x";
    if (!code || code === "0x") continue;
    const reqs = input.claimPlugin.claim.identity.buildRequests({
      target,
      source: input.anchorSource,
    });
    const start = identityCalls.length;
    for (const req of reqs) {
      assert.equal(req.kind, "eth-call", `unsupported claim identity request kind ${req.kind}`);
      identityCalls.push({ id: `${target}:${req.id}`, to: req.to, data: req.data });
    }
    identitySliceByTarget.set(target, { start, requests: reqs });
  }

  const identityResults = await input.transport.batchEthCallAtSource({
    calls: identityCalls,
    source: input.anchorSource,
  });

  const sidesByTarget = new Map<string, readonly ClaimIdentitySide[]>();
  for (const [target, slice] of identitySliceByTarget.entries()) {
    const mapped = slice.requests.map((req, j) => {
      const r = identityResults[slice.start + j]!;
      return Object.freeze({ ...r, id: req.id }) as AdapterRequestResult;
    });
    try {
      const sides = input.claimPlugin.claim.identity.decode({
        target,
        source: input.anchorSource,
        results: mapped,
      });
      sidesByTarget.set(target, sides);
    } catch {
      // Identity failed on a non-empty-code contract -> stays in unadapted gap (not objective exclusion).
    }
  }

  // 2. Build native anchorBlock surplusFlow probe requests for every (instance, enabledProgram).
  interface PendingProgramProbe {
    readonly instance: ClaimInstanceRow;
    readonly side: ClaimIdentitySide;
    readonly otherTokens: readonly string[];
    readonly sideCount: number;
    readonly program: ClaimProgramDescriptor;
    readonly metadata: Record<string, unknown>;
    readonly requests: readonly AdapterRequest[];
    readonly start: number;
  }

  const probeCalls: { id: string; to: string; data: string }[] = [];
  const probesByInstanceKey = new Map<string, PendingProgramProbe[]>();
  const objectiveExcludedKeys: string[] = [];
  const unboundGapInstanceKeys: string[] = [];

  for (const inst of matchingInstances) {
    const targetLow = inst.target.toLowerCase();
    const code = codeByTarget.get(targetLow) ?? "0x";
    if (!code || code === "0x") {
      objectiveExcludedKeys.push(inst.claimInstanceKey);
      continue;
    }
    const sides = sidesByTarget.get(targetLow);
    if (!sides || sides.length === 0) {
      unboundGapInstanceKeys.push(inst.claimInstanceKey);
      continue;
    }
    const tokenOutLow = inst.tokenOut.toLowerCase();
    const matchedSides = sides.filter((s) => s.tokenOut.toLowerCase() === tokenOutLow);
    if (matchedSides.length !== 1) {
      unboundGapInstanceKeys.push(inst.claimInstanceKey);
      continue;
    }
    const side = matchedSides[0]!;
    const otherTokens = Object.freeze(
      [...new Set(sides.map((s) => s.tokenOut.toLowerCase()).filter((t) => t !== tokenOutLow))].sort(),
    );
    const list: PendingProgramProbe[] = [];
    for (const prog of input.programs) {
      const baseMeta =
        side.metadata && typeof side.metadata === "object" && !Array.isArray(side.metadata)
          ? (side.metadata as Record<string, unknown>)
          : {};
      const metadata: Record<string, unknown> = { ...baseMeta, programId: prog.programId };
      try {
        const reqs = input.claimPlugin.claim.pricing.buildRequests({
          target: targetLow,
          tokenOut: tokenOutLow,
          sideKey: side.sideKey,
          metadata: metadata as CanonicalValue,
          source: input.anchorSource,
        });
        const start = probeCalls.length;
        for (const req of reqs) {
          assert.equal(req.kind, "eth-call", `unsupported claim pricing request kind ${req.kind}`);
          probeCalls.push({
            id: `${inst.claimInstanceKey}:${prog.programId}:${req.id}`,
            to: req.to,
            data: req.data,
          });
        }
        list.push({
          instance: inst,
          side,
          otherTokens,
          sideCount: sides.length,
          program: prog,
          metadata,
          requests: reqs,
          start,
        });
      } catch {
        // Program cannot encode requests for this instance.
      }
    }
    probesByInstanceKey.set(inst.claimInstanceKey, list);
  }

  const probeResults = await input.transport.batchEthCallAtSource({
    calls: probeCalls,
    source: input.anchorSource,
  });

  // 3. Decode native anchorBlock cold readiness per (instance, program); require unique match.
  const candidateBindings: Record<string, ClaimBindingEntry> = {};
  const templateHashByTarget = new Map<string, string>();
  const getTemplateHash = (targetLow: string): string => {
    let h = templateHashByTarget.get(targetLow);
    if (!h) {
      h = computeTemplateCodeHash(codeByTarget.get(targetLow) ?? "0x");
      templateHashByTarget.set(targetLow, h);
    }
    return h;
  };

  for (const [key, probes] of probesByInstanceKey.entries()) {
    const succeeded: PendingProgramProbe[] = [];
    for (const probe of probes) {
      const mapped = probe.requests.map((req, j) => {
        const r = probeResults[probe.start + j]!;
        return Object.freeze({ ...r, id: req.id }) as AdapterRequestResult;
      });
      if (mapped.some((r) => !r.ok)) continue;
      try {
        const detail = input.claimPlugin.claim.pricing.decodeSurplusDetail({
          target: probe.instance.target,
          tokenOut: probe.instance.tokenOut,
          sideKey: probe.side.sideKey,
          metadata: probe.metadata as CanonicalValue,
          source: input.anchorSource,
          results: mapped,
        });
        // Native cold state: surplus >= 0n (including 0n or deficit empty pool) is valid readiness.
        if (detail.surplus >= 0n) {
          succeeded.push(probe);
        }
      } catch {
        // Decoding/revert failure -> program does not match this instance.
      }
    }

    if (succeeded.length === 1) {
      const win = succeeded[0]!;
      const targetLow = win.instance.target.toLowerCase();
      const actionGroupKey = deriveClaimActionGroupKey({
        programId: win.program.programId,
        target: targetLow,
        sideKey: win.side.sideKey,
        sideCount: win.sideCount,
      });
      candidateBindings[key] = Object.freeze({
        claimInstanceKey: key,
        selector: sel,
        target: targetLow,
        tokenOut: win.instance.tokenOut.toLowerCase(),
        programKey: win.program.programKey,
        programId: win.program.programId,
        programHash: win.program.programHash,
        sideKey: win.side.sideKey,
        otherTokens: win.otherTokens,
        metadata: Object.freeze({ ...win.metadata }),
        actionGroupKey,
        anchorBlockHash: input.anchorSource.hash.toLowerCase(),
        templateCodeHash: getTemplateHash(targetLow),
      });
      boundCountByProgramId[win.program.programId] = (boundCountByProgramId[win.program.programId] ?? 0) + 1;
    } else {
      // 0 matches or >1 ambiguous matches -> unadapted gap (never silently pick variant[0]).
      unboundGapInstanceKeys.push(key);
    }
  }

  const objectiveExcludedEdges = objectiveExcludedKeys.length;
  const effectiveQuotableEdges = Math.max(0, discoveredEdges - objectiveExcludedEdges);
  const boundEdges = Object.keys(candidateBindings).length;
  const effectiveQuotedPct = effectiveQuotableEdges > 0 ? (boundEdges / effectiveQuotableEdges) * 100 : 0;
  const failureReasons: string[] = [];
  if (effectiveQuotableEdges === 0 && discoveredEdges > 0) {
    failureReasons.push(`Gate 2 FAIL: all ${discoveredEdges} claim instances were empty-code/unquotable`);
  } else if (effectiveQuotableEdges > 0 && effectiveQuotedPct < minQuotedPct) {
    failureReasons.push(
      `Gate 2 FAIL: native anchorBlock cold readiness ${effectiveQuotedPct.toFixed(2)}% (${boundEdges}/${effectiveQuotableEdges}) < ${minQuotedPct}%`,
    );
  }

  return Object.freeze({
    passed: failureReasons.length === 0,
    discoveredEdges,
    objectiveExcludedEdges,
    effectiveQuotableEdges,
    boundEdges,
    effectiveQuotedPct,
    candidateBindings: Object.freeze(candidateBindings),
    unboundGapInstanceKeys: Object.freeze(unboundGapInstanceKeys.sort()),
    objectiveExcludedKeys: Object.freeze(objectiveExcludedKeys.sort()),
    boundCountByProgramId: Object.freeze(boundCountByProgramId),
    failureReasons: Object.freeze(failureReasons),
  });
}

export interface ClaimGate3BotVmReplayInput {
  readonly witness: ClaimWitnessRecord;
  readonly binding: ClaimBindingEntry;
  readonly claimPlugin: ClaimFamilyPlugin;
  readonly shareScaledTokens?: ReadonlySet<string>;
  readonly maxRoundingRawUnits?: bigint;
}

export interface ClaimGate3BotVmReplayOutcome {
  readonly ok: boolean;
  readonly mode: "5A" | "5B" | "none";
  readonly naturalSurplus: bigint;
  readonly actualClaimed: bigint;
  readonly reason?: string;
  /** True ONLY when an independent 0-synthetic-state raw `tokenOut.transfer(executor, naturalSurplus)` from `target` loses tokens (fee-on-transfer token). */
  readonly tokenTransferTaxed?: boolean;
}

export type ClaimGate3ReplayFn = (
  input: ClaimGate3BotVmReplayInput,
) => Promise<ClaimGate3BotVmReplayOutcome>;

function blockTxToPrefixCall(tx: Record<string, any>): EthSimulateV1PrefixCall {
  return {
    from: String(tx.from).toLowerCase(),
    to: tx.to ? String(tx.to).toLowerCase() : "",
    data: typeof tx.input === "string" ? tx.input : "0x",
    value: typeof tx.value === "string" ? tx.value : "0x0",
    gas: typeof tx.gas === "string" ? tx.gas : "0x1000000",
    ...(tx.maxFeePerGas !== undefined
      ? {
          maxFeePerGas: String(tx.maxFeePerGas),
          ...(tx.maxPriorityFeePerGas !== undefined
            ? { maxPriorityFeePerGas: String(tx.maxPriorityFeePerGas) }
            : {}),
        }
      : { gasPrice: typeof tx.gasPrice === "string" ? tx.gasPrice : "0x0" }),
    ...(tx.type !== undefined ? { type: String(tx.type) } : {}),
    ...(Array.isArray(tx.accessList) ? { accessList: tx.accessList } : {}),
    ...(Array.isArray(tx.authorizationList) ? { authorizationList: tx.authorizationList } : {}),
    ...(Array.isArray(tx.blobVersionedHashes) && tx.blobVersionedHashes.length > 0
      ? { blobVersionedHashes: tx.blobVersionedHashes }
      : {}),
  };
}

function normalizePrefixForEthSimulate(calls: readonly EthSimulateV1PrefixCall[]): readonly Record<string, unknown>[] {
  return calls.map((c) => ({
    from: c.from,
    ...(c.to ? { to: c.to } : {}),
    data: c.data,
    value: c.value ?? "0x0",
    gas: c.gas ?? "0x1000000",
    ...(c.maxFeePerGas !== undefined
      ? {
          maxFeePerGas: c.maxFeePerGas,
          ...(c.maxPriorityFeePerGas !== undefined ? { maxPriorityFeePerGas: c.maxPriorityFeePerGas } : {}),
        }
      : { gasPrice: c.gasPrice ?? "0x0" }),
    ...(c.type !== undefined ? { type: c.type } : {}),
    ...(c.accessList !== undefined ? { accessList: c.accessList } : {}),
    ...(c.authorizationList !== undefined ? { authorizationList: c.authorizationList } : {}),
    ...(c.blobVersionedHashes && c.blobVersionedHashes.length > 0
      ? { blobVersionedHashes: c.blobVersionedHashes }
      : {}),
  }));
}

/**
 * Compile the real BotVM execution step (`runtime-claim-exit-flow` with 0 exit legs) for a
 * bound Claim instance — delegates directly to the shared `assembleClaimExecutionPlan`
 * used by Live `buildClaimExitPlan`.
 */
export function buildCompiledClaimBotVmCalldata(input: {
  readonly binding: ClaimBindingEntry;
  readonly claimPlugin: ClaimFamilyPlugin;
  readonly executor: string;
}): string {
  const executor = getAddress(input.executor);
  const tokenOut = getAddress(input.binding.tokenOut);
  const claimProgramHex = input.claimPlugin.claim.execution.buildPseudoLegProgram({
    target: input.binding.target,
    tokenOut,
    executor,
    recipient: executor,
    sideKey: input.binding.sideKey,
    metadata: input.binding.metadata as CanonicalValue,
  });
  const actionAdapterId = input.claimPlugin.manifest.ownedActionAdapterIds[0];
  assert(actionAdapterId, "claim plugin missing ownedActionAdapterIds[0]");
  const assembled = assembleClaimExecutionPlan({
    claimActionAdapterId: actionAdapterId,
    claimTarget: input.binding.target,
    claimProgram: claimProgramHex,
    claimToken: tokenOut,
    settlementToken: tokenOut,
    exitLegs: [],
    executor,
    minimumReturn: 1n,
    quoteToleranceRawUnits: 0n,
    preferRawEntry: true,
  });
  assert(assembled, "assembleClaimExecutionPlan failed for zero-exit-leg Claim Gate 3 plan");
  return assembled.calldata;
}

/**
 * Natural historical Witness `5A || 5B` real compiled BotVM replay over JSON-RPC `eth_simulateV1`:
 * - ZERO synthetic donor transfers, ZERO synthetic balance seeding on pools or executor!
 * - 5A tests `witness.blockNumber - 1` block-top pre-state.
 * - 5B replays `[0 .. witness.transactionIndex - 1]` from `witness.blockNumber` on top of `witness.blockNumber - 1`.
 * - Enforces exact conservation: 0 wei error on standard ERC-20; <= 1 wei ONLY on share-scaled rebase tokens.
 * - Forbids any negative token/ETH delta on executor; allows >= 0n positive sibling inflow.
 */
export function createJsonRpcClaimGate3Replayer(options: {
  readonly rpcUrl: string;
  readonly owner?: string;
  readonly executor?: string;
}): ClaimGate3ReplayFn {
  const owner = getAddress(options.owner ?? DEFAULT_GATE3_OWNER).toLowerCase();
  const executor = getAddress(options.executor ?? DEFAULT_GATE3_EXECUTOR).toLowerCase();
  const botVmCode = loadBotVmRuntimeCode(owner).code;
  const blockCache = new Map<number, Record<string, any>>();
  const headerCache = new Map<number, Record<string, any>>();

  const getBlockHeader = async (blockNumber: number): Promise<Record<string, any>> => {
    const cachedFull = blockCache.get(blockNumber);
    if (cachedFull) return cachedFull;
    const cachedHdr = headerCache.get(blockNumber);
    if (cachedHdr) return cachedHdr;
    const res = await postJsonRpc(
      options.rpcUrl,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getBlockByNumber",
        params: [`0x${blockNumber.toString(16)}`, false],
      },
      AbortSignal.timeout(30_000),
    );
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`eth_getBlockByNumber(${blockNumber}, false) HTTP ${res.statusCode}`);
    }
    const blk = (res.body as { readonly result?: Record<string, any> })?.result;
    if (!blk || typeof blk.hash !== "string") {
      throw new Error(`eth_getBlockByNumber(${blockNumber}, false) returned null`);
    }
    headerCache.set(blockNumber, blk);
    return blk;
  };

  const getBlockWithTxs = async (blockNumber: number): Promise<Record<string, any>> => {
    const cached = blockCache.get(blockNumber);
    if (cached) return cached;
    const res = await postJsonRpc(
      options.rpcUrl,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getBlockByNumber",
        params: [`0x${blockNumber.toString(16)}`, true],
      },
      AbortSignal.timeout(30_000),
    );
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`eth_getBlockByNumber(${blockNumber}) HTTP ${res.statusCode}`);
    }
    const blk = (res.body as { readonly result?: Record<string, any> })?.result;
    if (!blk || typeof blk.hash !== "string") {
      throw new Error(`eth_getBlockByNumber(${blockNumber}) returned null`);
    }
    blockCache.set(blockNumber, blk);
    headerCache.set(blockNumber, blk);
    return blk;
  };

  const simulateAtPreState = async (params: {
    readonly parentSource: CanonicalSource;
    readonly blockOverrides?: PrefixReplayBlockOverrides;
    readonly prefixCalls: readonly EthSimulateV1PrefixCall[];
    readonly binding: ClaimBindingEntry;
    readonly claimPlugin: ClaimFamilyPlugin;
    readonly maxRoundingRawUnits: bigint;
    readonly mode: "5A" | "5B";
  }): Promise<ClaimGate3BotVmReplayOutcome> => {
    const { binding, claimPlugin, parentSource } = params;
    const surplusReqs = claimPlugin.claim.pricing.buildRequests({
      target: binding.target,
      tokenOut: binding.tokenOut,
      sideKey: binding.sideKey,
      metadata: binding.metadata as CanonicalValue,
      source: parentSource,
    });
    const observedTokens = [
      ...new Set(
        [binding.tokenOut, ...binding.otherTokens]
          .map((t) => t.toLowerCase())
          .filter((t) => t !== ZERO_ADDR),
      ),
    ];
    const balData = ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [executor]);
    const botVmCalldata = buildCompiledClaimBotVmCalldata({ binding, claimPlugin, executor });

    const normPrefix = normalizePrefixForEthSimulate(params.prefixCalls);
    const surplusCalls = surplusReqs.map((req) => {
      assert.equal(req.kind, "eth-call", `unsupported claim pricing request kind ${req.kind}`);
      return {
        from: PROBE_SENDER,
        to: req.to.toLowerCase(),
        data: req.data.toLowerCase(),
        value: "0x0",
        gas: CLAIM_PROBE_GAS,
        gasPrice: "0x0",
      };
    });
    const balCalls = observedTokens.map((tok) => ({
      from: PROBE_SENDER,
      to: tok,
      data: balData,
      value: "0x0",
      gas: CLAIM_PROBE_GAS,
      gasPrice: "0x0",
    }));
    const nativeCall = {
      from: PROBE_SENDER,
      to: NATIVE_BALANCE_OBSERVER,
      data: "0x",
      value: "0x0",
      gas: "0x10000",
      gasPrice: "0x0",
    };
    const botVmCall = {
      from: owner,
      to: executor,
      data: botVmCalldata,
      value: "0x0",
      gas: CLAIM_BOTVM_GAS,
      gasPrice: "0x0",
    };

    const allCalls = [
      ...normPrefix,
      ...surplusCalls,
      ...balCalls,
      nativeCall,
      botVmCall,
      ...balCalls,
      nativeCall,
    ];

    const simOutcomes = await postEthSimulateV1({
      rpcUrl: options.rpcUrl,
      blockStateCalls: [
        {
          ...(params.blockOverrides ? { blockOverrides: params.blockOverrides } : {}),
          stateOverrides: {
            // ONLY BotVM executable bytecode on executor & gas ETH on owner (ZERO synthetic pool/token funding!).
            [owner]: { balance: MAX_SIM_NATIVE_BALANCE_HEX },
            [executor]: { code: botVmCode },
            [NATIVE_BALANCE_OBSERVER]: { code: nativeBalanceReaderCode(executor) },
          },
          calls: allCalls,
        },
      ],
      sourceHash: parentSource.hash,
      timeoutMs: 25_000,
    });
    if (simOutcomes.length !== allCalls.length) {
      return { ok: false, mode: params.mode, naturalSurplus: 0n, actualClaimed: 0n, reason: "eth_simulateV1 length mismatch" };
    }

    const pLen = normPrefix.length;
    const surplusStart = pLen;
    const preBalStart = surplusStart + surplusCalls.length;
    const preNativeIdx = preBalStart + balCalls.length;
    const botIdx = preNativeIdx + 1;
    const postBalStart = botIdx + 1;
    const postNativeIdx = postBalStart + balCalls.length;

    const provenance = Object.freeze({
      kind: "revm-strict",
      fingerprint: `claim-gate3:${parentSource.hash.toLowerCase()}`,
    });
    const surplusMapped: AdapterRequestResult[] = surplusReqs.map((req, i) => {
      const r = simOutcomes[surplusStart + i]!;
      return r.status === "0x1"
        ? Object.freeze({
            id: req.id,
            ok: true as const,
            completion: "returned" as const,
            source: parentSource,
            provenance,
            data: typeof r.returnData === "string" ? r.returnData.toLowerCase() : "0x",
          })
        : Object.freeze({ id: req.id, ok: false as const, source: parentSource, failure: "rpc" as const });
    });
    if (surplusMapped.some((r) => !r.ok)) {
      return { ok: false, mode: params.mode, naturalSurplus: 0n, actualClaimed: 0n, reason: "surplusFlow reverted at pre-state" };
    }
    const decodedSurplus = claimPlugin.claim.pricing.decodeSurplusDetail({
      target: binding.target,
      tokenOut: binding.tokenOut,
      sideKey: binding.sideKey,
      metadata: binding.metadata as CanonicalValue,
      source: parentSource,
      results: surplusMapped,
    });
    const naturalSurplus = decodedSurplus.surplus;
    if (naturalSurplus === 0n) {
      return { ok: false, mode: params.mode, naturalSurplus: 0n, actualClaimed: 0n, reason: "natural-surplus-zero" };
    }

    const botOut = simOutcomes[botIdx];
    if (!botOut || botOut.status !== "0x1") {
      return {
        ok: false,
        mode: params.mode,
        naturalSurplus,
        actualClaimed: 0n,
        reason: `BotVM execution reverted: ${botOut?.error?.message ?? "revert"}`,
      };
    }

    const preNat = BigInt(
      simOutcomes[preNativeIdx]?.returnData && /^0x[0-9a-fA-F]{64}$/.test(simOutcomes[preNativeIdx]!.returnData!)
        ? simOutcomes[preNativeIdx]!.returnData!
        : "0x0",
    );
    const postNat = BigInt(
      simOutcomes[postNativeIdx]?.returnData && /^0x[0-9a-fA-F]{64}$/.test(simOutcomes[postNativeIdx]!.returnData!)
        ? simOutcomes[postNativeIdx]!.returnData!
        : "0x0",
    );
    const nativeDelta = postNat - preNat;

    const deltas = new Map<string, bigint>();
    for (let i = 0; i < observedTokens.length; i++) {
      const preCall = simOutcomes[preBalStart + i];
      const postCall = simOutcomes[postBalStart + i];
      if (preCall?.status !== "0x1" || postCall?.status !== "0x1") {
        return {
          ok: false,
          mode: params.mode,
          naturalSurplus,
          actualClaimed: 0n,
          reason: `balanceOf probe failed for ${observedTokens[i]}`,
        };
      }
      const preBal = ERC20_BAL_IFACE.decodeFunctionResult("balanceOf", preCall.returnData ?? "0x")[0] as bigint;
      const postBal = ERC20_BAL_IFACE.decodeFunctionResult("balanceOf", postCall.returnData ?? "0x")[0] as bigint;
      deltas.set(observedTokens[i]!, postBal - preBal);
    }

    const tokenOutLow = binding.tokenOut.toLowerCase();
    const actualClaimed = tokenOutLow === ZERO_ADDR ? nativeDelta : (deltas.get(tokenOutLow) ?? 0n);

    // Forbid ANY negative token or native ETH debit on executor (gasPrice = 0x0).
    if (tokenOutLow !== ZERO_ADDR && nativeDelta < 0n) {
      return {
        ok: false,
        mode: params.mode,
        naturalSurplus,
        actualClaimed,
        reason: `unexpected negative native ETH delta on executor: ${nativeDelta}`,
      };
    }
    const allowedSiblings = new Set(binding.otherTokens.map((t) => t.toLowerCase()));
    for (const [tok, delta] of deltas.entries()) {
      if (tok === tokenOutLow) continue;
      if (delta < 0n) {
        return {
          ok: false,
          mode: params.mode,
          naturalSurplus,
          actualClaimed,
          reason: `forbidden negative token delta on executor for ${tok}: ${delta}`,
        };
      }
      if (delta > 0n && !allowedSiblings.has(tok)) {
        return {
          ok: false,
          mode: params.mode,
          naturalSurplus,
          actualClaimed,
          reason: `unverified non-sibling token inflow on executor for ${tok}: ${delta}`,
        };
      }
    }

    // Exact conservation aligned with repository execution rounding invariant (amount-rounding.ts):
    // allows at most 1 token raw unit (1 wei) downward share-division rounding (covering both
    // external-storage share-scaled tokens like eETH and self-contained share-scaled rebase
    // tokens like Lido stETH / AMPL / aToken); >= 2 wei discrepancy still fails hard.
    const conservation = evaluateClaimConservation({
      naturalSurplus,
      actualClaimed,
      maxRoundingRawUnits: params.maxRoundingRawUnits,
    });
    if (!conservation.ok) {
      let tokenTransferTaxed = false;
      if (tokenOutLow !== ZERO_ADDR && actualClaimed > 0n && actualClaimed < naturalSurplus) {
        try {
          const rawXferIface = new Interface(["function transfer(address to, uint256 amount) returns (bool)"]);
          const rawXferCall = {
            from: binding.target.toLowerCase(),
            to: tokenOutLow,
            data: rawXferIface.encodeFunctionData("transfer", [executor, naturalSurplus]).toLowerCase(),
            value: "0x0",
            gas: CLAIM_PROBE_GAS,
            gasPrice: "0x0",
          };
          const singleBalCall = {
            from: PROBE_SENDER,
            to: tokenOutLow,
            data: balData,
            value: "0x0",
            gas: CLAIM_PROBE_GAS,
            gasPrice: "0x0",
          };
          const taxCheckCalls = [...normPrefix, singleBalCall, rawXferCall, singleBalCall];
          const taxOutcomes = await postEthSimulateV1({
            rpcUrl: options.rpcUrl,
            blockStateCalls: [
              {
                ...(params.blockOverrides ? { blockOverrides: params.blockOverrides } : {}),
                stateOverrides: {
                  [binding.target.toLowerCase()]: { balance: MAX_SIM_NATIVE_BALANCE_HEX },
                },
                calls: taxCheckCalls,
              },
            ],
            sourceHash: parentSource.hash,
            timeoutMs: 15_000,
          });
          if (taxOutcomes.length === taxCheckCalls.length) {
            const preTaxCall = taxOutcomes[normPrefix.length];
            const xferOut = taxOutcomes[normPrefix.length + 1];
            const postTaxCall = taxOutcomes[normPrefix.length + 2];
            if (preTaxCall?.status === "0x1" && xferOut?.status === "0x1" && postTaxCall?.status === "0x1") {
              const preTaxBal = ERC20_BAL_IFACE.decodeFunctionResult("balanceOf", preTaxCall.returnData ?? "0x")[0] as bigint;
              const postTaxBal = ERC20_BAL_IFACE.decodeFunctionResult("balanceOf", postTaxCall.returnData ?? "0x")[0] as bigint;
              const rawReceived = postTaxBal - preTaxBal;
              const rawTransferCheck = evaluateClaimConservation({
                naturalSurplus,
                actualClaimed: rawReceived,
                maxRoundingRawUnits: params.maxRoundingRawUnits,
              });
              if (rawReceived > 0n && !rawTransferCheck.ok) {
                tokenTransferTaxed = true;
              }
            }
          }
        } catch {
          // Fail closed: leave tokenTransferTaxed = false so any uncertain mismatch fails the cluster.
        }
      }
      return {
        ok: false,
        mode: params.mode,
        naturalSurplus,
        actualClaimed,
        reason: `${conservation.reason} [target=${binding.target} tokenOut=${tokenOutLow}]`,
        ...(tokenTransferTaxed ? { tokenTransferTaxed: true } : {}),
      };
    }

    return { ok: true, mode: params.mode, naturalSurplus, actualClaimed };
  };

  return async ({ witness, binding, claimPlugin, shareScaledTokens, maxRoundingRawUnits }) => {
    const parentBlk = await getBlockHeader(witness.blockNumber - 1);
    const parentSource: CanonicalSource = Object.freeze({
      number: witness.blockNumber - 1,
      hash: String(parentBlk.hash).toLowerCase(),
      generation: witness.blockNumber - 1,
    });
    const resolvedTol =
      maxRoundingRawUnits !== undefined
        ? maxRoundingRawUnits
        : shareScaledTokens?.has(binding.tokenOut.toLowerCase())
          ? MAX_EXECUTION_ROUNDING_RAW_UNITS
          : resolveBlockScanExecutionRounding();
    assertExecutionRounding(resolvedTol);

    // 5A: Block-top pre-state at witnessBlock - 1 (covers cross-block leftover surplus).
    const res5A = await simulateAtPreState({
      parentSource,
      prefixCalls: [],
      binding,
      claimPlugin,
      maxRoundingRawUnits: resolvedTol,
      mode: "5A",
    });
    if (res5A.ok) return res5A;
    if (res5A.reason !== "natural-surplus-zero" && res5A.naturalSurplus > 1n) {
      return res5A;
    }

    // 5B: Replay [0 .. witness.transactionIndex - 1] from witness.blockNumber on top of parent block.
    const witnessBlk = await getBlockWithTxs(witness.blockNumber);
    const txs = Array.isArray(witnessBlk.transactions) ? (witnessBlk.transactions as Record<string, any>[]) : [];
    const prefixCalls: EthSimulateV1PrefixCall[] = [];
    for (let i = 0; i < txs.length && i < witness.transactionIndex; i++) {
      prefixCalls.push(blockTxToPrefixCall(txs[i]!));
    }
    // Shared prefix-replay overrides: the prefix sums declared gas limits, so the block gas
    // limit must be raised or the simulator rejects the replay ("Block gas limit exceeded").
    const blockOverrides = buildPrefixReplayBlockOverrides({
      blockNumber: String(witnessBlk.number ?? `0x${witness.blockNumber.toString(16)}`),
      blockTimestamp: String(witnessBlk.timestamp ?? "0x0"),
      baseFeePerGasHex: typeof witnessBlk.baseFeePerGas === "string" ? witnessBlk.baseFeePerGas : undefined,
      blockGasLimitHex: typeof witnessBlk.gasLimit === "string" ? witnessBlk.gasLimit : undefined,
      feeRecipient: typeof witnessBlk.miner === "string" ? witnessBlk.miner : undefined,
      prefixCalls,
      extraCallGas: CLAIM_GATE3_PROBE_GAS_BUDGET,
    });
    return simulateAtPreState({
      parentSource,
      blockOverrides,
      prefixCalls,
      binding,
      claimPlugin,
      maxRoundingRawUnits: resolvedTol,
      mode: "5B",
    });
  };
}

export interface ClaimClusterVerificationResult {
  readonly clusterKey: string;
  readonly programId: string;
  readonly programKey: string;
  readonly sideKey: string;
  readonly templateCodeHash: string;
  readonly instanceCount: number;
  readonly passed: boolean;
  readonly mode: "5A" | "5B" | "none";
  readonly witnessTxHash: string | null;
  readonly naturalSurplus: string;
  readonly actualClaimed: string;
  readonly failureReason?: string;
  /** Every witness attempt failed on infrastructure; no protocol verdict, instances not revoked. */
  readonly inconclusive?: true;
}

export interface ClaimGate3Result {
  readonly passed: boolean;
  readonly allProgramsVerified: boolean;
  readonly clusters: readonly ClaimClusterVerificationResult[];
  readonly revokedInstanceKeys: readonly string[];
  readonly survivingBindings: Readonly<Record<string, ClaimBindingEntry>>;
  readonly recomputedBoundEdges: number;
  readonly recomputedEffectiveQuotedPct: number;
  readonly programResults: readonly {
    readonly programId: string;
    readonly programKey: string;
    readonly programHash: string;
    readonly quotedEdges: number;
    readonly verified: boolean;
    readonly witnessTxHash: string | null;
    readonly preStateExactMatch: boolean;
    readonly postVictimBackrunOk: boolean;
    readonly failureReason?: string;
  }[];
  readonly failureReasons: readonly string[];
}

/**
 * Orthogonal Gate 3 (Historical natural non-zero Witness `5A || 5B` + real compiled BotVM conservation):
 * - Buckets Gate 2 candidate bindings by `(programKey, sideKey, templateCodeHash)` and samples EVERY
 *   dominant bytecode cluster (>= 5% share within `(programKey, sideKey)`, always >= 1 largest cluster).
 * - Runs zero-hit enabled Program challenge against unbound gap / available witnesses (no standby free pass!).
 * - Any failed cluster IMMEDIATELY revokes all instances in that cluster from Gate 2 bindings and
 *   recomputes Gate 2 coverage (`>= 85%`)!
 */
export async function evaluateClaimGate3(input: {
  readonly selector: string;
  readonly instances: readonly ClaimInstanceRow[];
  readonly gate2: ClaimGate2Result;
  readonly claimPlugin: ClaimFamilyPlugin;
  readonly programs: readonly ClaimProgramDescriptor[];
  readonly replay: ClaimGate3ReplayFn;
  readonly shareScaledTokens?: ReadonlySet<string>;
  readonly minQuotedPct?: number;
  readonly familySemanticDigest?: string;
  readonly cacheFilePath?: string;
}): Promise<ClaimGate3Result> {
  const minQuotedPct = input.minQuotedPct ?? 85;
  const sel = input.selector.toLowerCase();
  const instanceByKey = new Map(input.instances.map((i) => [i.claimInstanceKey, i]));
  const failureReasons: string[] = [];

  type CachedClusterPass = {
    readonly mode: "5A" | "5B";
    readonly witnessTxHash: string;
    readonly naturalSurplus: string;
    readonly actualClaimed: string;
  };
  let diskCache: Record<string, CachedClusterPass> = {};
  let diskCacheDirty = false;
  if (input.cacheFilePath && existsSync(input.cacheFilePath)) {
    try {
      const parsed = JSON.parse(readFileSync(input.cacheFilePath, "utf8")) as {
        format?: string;
        entries?: Record<string, CachedClusterPass>;
      };
      if (parsed?.format === "claim-gate3-replay-cache/v1" && parsed.entries && typeof parsed.entries === "object") {
        diskCache = { ...parsed.entries };
      }
    } catch {
      diskCache = {};
    }
  }

  // Group candidate bindings by (programId, sideKey) -> templateCodeHash -> entries[].
  type Bucket = {
    readonly program: ClaimProgramDescriptor;
    readonly sideKey: string;
    readonly templateCodeHash: string;
    readonly entries: ClaimBindingEntry[];
  };
  const progById = new Map(input.programs.map((p) => [p.programId, p]));
  const branchTotals = new Map<string, number>();
  const buckets = new Map<string, Bucket>();

  for (const entry of Object.values(input.gate2.candidateBindings)) {
    const prog = progById.get(entry.programId);
    if (!prog) continue;
    const branchKey = `${entry.programKey}\0${entry.sideKey}`;
    branchTotals.set(branchKey, (branchTotals.get(branchKey) ?? 0) + 1);
    const tpl = entry.templateCodeHash ?? "unknown";
    const clusterKey = `${entry.programKey}\0${entry.sideKey}\0${tpl}`;
    let b = buckets.get(clusterKey);
    if (!b) {
      b = { program: prog, sideKey: entry.sideKey, templateCodeHash: tpl, entries: [] };
      buckets.set(clusterKey, b);
    }
    b.entries.push(entry);
  }

  // Select dominant clusters (>= 5% share per (programKey, sideKey), plus always largest cluster).
  const byBranch = new Map<string, Bucket[]>();
  for (const b of buckets.values()) {
    const branchKey = `${b.program.programKey}\0${b.sideKey}`;
    const arr = byBranch.get(branchKey) ?? [];
    arr.push(b);
    byBranch.set(branchKey, arr);
  }

  const selectedBuckets: Bucket[] = [];
  for (const [branchKey, list] of byBranch.entries()) {
    list.sort((a, b) => b.entries.length - a.entries.length || a.templateCodeHash.localeCompare(b.templateCodeHash));
    const total = branchTotals.get(branchKey) ?? 1;
    for (let i = 0; i < list.length; i++) {
      const b = list[i]!;
      if (i === 0 || b.entries.length / total >= DOMINANT_CLUSTER_MIN_SHARE) {
        selectedBuckets.push(b);
      }
    }
  }

  const clusterResults: ClaimClusterVerificationResult[] = [];
  const revokedKeys = new Set<string>();
  const verifiedWitnessByProg = new Map<string, { txHash: string; mode: "5A" | "5B" }>();
  const failedReasonByProg = new Map<string, string>();
  const failedWitnessByProg = new Map<string, string>();

  for (const bucket of selectedBuckets) {
    // Collect ranked natural witnesses across instances in this cluster (preferring prepaidIn === 0 & > 1 wei).
    const candidates: { readonly entry: ClaimBindingEntry; readonly witness: ClaimWitnessRecord }[] = [];
    for (const entry of bucket.entries) {
      const inst = instanceByKey.get(entry.claimInstanceKey);
      if (!inst) continue;
      for (const w of inst.witnesses) {
        candidates.push({ entry, witness: w });
      }
    }
    candidates.sort((a, b) => {
      const ap = a.witness.prepaidInRaw === "0" ? 0 : 1;
      const bp = b.witness.prepaidInRaw === "0" ? 0 : 1;
      if (ap !== bp) return ap - bp;
      const ad = BigInt(a.witness.netClaimRaw) > 1n ? 0 : 1;
      const bd = BigInt(b.witness.netClaimRaw) > 1n ? 0 : 1;
      if (ad !== bd) return ad - bd;
      return b.witness.blockNumber - a.witness.blockNumber;
    });

    let passed = false;
    let bestOutcome: ClaimGate3BotVmReplayOutcome = {
      ok: false,
      mode: "none",
      naturalSurplus: 0n,
      actualClaimed: 0n,
      reason: "no natural non-zero witness available in cluster",
    };
    let winningTxHash: string | null = null;

    // Try up to 8 top witnesses in case recent witnesses had 1-wei dust rounding to 0 or a chain-proven fee-on-transfer tokenOut.
    const taxedTokensInBucket = new Set<string>();
    const maxAttempts = Math.min(8, candidates.length);
    let attemptsRun = 0;
    // A protocol verdict is any replay that actually executed (pass, dust, mismatch, taxed) or a
    // non-infrastructure throw. Infrastructure throws move on to the next witness.
    let protocolVerdict = false;
    let infraFailures = 0;
    let lastInfraReason: string | undefined;

    const clusterCacheKey = input.cacheFilePath
      ? createHash("sha256")
          .update(
            JSON.stringify({
              v: 1,
              sel,
              programId: bucket.program.programId,
              programKey: bucket.program.programKey,
              programHash: bucket.program.programHash,
              sideKey: bucket.sideKey,
              templateCodeHash: bucket.templateCodeHash,
              digest: input.familySemanticDigest ?? "",
            }),
          )
          .digest("hex")
      : undefined;
    const cachedPass = clusterCacheKey ? diskCache[clusterCacheKey] : undefined;
    if (
      cachedPass &&
      (cachedPass.mode === "5A" || cachedPass.mode === "5B") &&
      typeof cachedPass.witnessTxHash === "string" &&
      candidates.some((c) => c.witness.txHash.toLowerCase() === cachedPass.witnessTxHash.toLowerCase())
    ) {
      passed = true;
      protocolVerdict = true;
      winningTxHash = cachedPass.witnessTxHash;
      bestOutcome = {
        ok: true,
        mode: cachedPass.mode,
        naturalSurplus: BigInt(cachedPass.naturalSurplus),
        actualClaimed: BigInt(cachedPass.actualClaimed),
      };
    }

    for (let i = 0; !passed && i < candidates.length && attemptsRun < maxAttempts; i++) {
      const cand = candidates[i]!;
      const candTokenLow = cand.entry.tokenOut.toLowerCase();
      if (taxedTokensInBucket.has(candTokenLow)) continue;
      attemptsRun++;
      try {
        const outcome = await input.replay({
          witness: cand.witness,
          binding: cand.entry,
          claimPlugin: input.claimPlugin,
          shareScaledTokens: input.shareScaledTokens,
        });
        protocolVerdict = true;
        bestOutcome = outcome;
        if (outcome.ok) {
          passed = true;
          winningTxHash = cand.witness.txHash;
          if (clusterCacheKey && taxedTokensInBucket.size === 0 && (outcome.mode === "5A" || outcome.mode === "5B")) {
            diskCache[clusterCacheKey] = {
              mode: outcome.mode,
              witnessTxHash: cand.witness.txHash,
              naturalSurplus: outcome.naturalSurplus.toString(),
              actualClaimed: outcome.actualClaimed.toString(),
            };
            diskCacheDirty = true;
          }
          break;
        }
        if (outcome.tokenTransferTaxed === true) {
          taxedTokensInBucket.add(candTokenLow);
          for (const entry of bucket.entries) {
            if (entry.tokenOut.toLowerCase() === candTokenLow) {
              revokedKeys.add(entry.claimInstanceKey);
            }
          }
          continue;
        }
        // Only try next witness if this witness was 0/1-wei natural dust; genuine mismatch fails fast!
        const isDust = outcome.naturalSurplus <= 1n;
        if (!isDust) {
          winningTxHash = cand.witness.txHash;
          break;
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (isInfrastructureReplayError(err)) {
          infraFailures++;
          lastInfraReason = `${cand.witness.txHash}: ${reason}`;
          continue;
        }
        protocolVerdict = true;
        bestOutcome = {
          ok: false,
          mode: "none",
          naturalSurplus: 0n,
          actualClaimed: 0n,
          reason,
        };
        winningTxHash = cand.witness.txHash;
        break;
      }
    }
    const infraInconclusive = !passed && !protocolVerdict && infraFailures > 0;
    if (infraInconclusive) {
      bestOutcome = {
        ok: false,
        mode: "none",
        naturalSurplus: 0n,
        actualClaimed: 0n,
        reason: `INCONCLUSIVE(infra): ${infraFailures}/${attemptsRun} witness replay(s) failed on infrastructure (last ${lastInfraReason})`,
      };
    }

    const clusterKey = `${bucket.program.programId}:${bucket.sideKey}:${bucket.templateCodeHash.slice(0, 12)}`;
    clusterResults.push(
      Object.freeze({
        clusterKey,
        programId: bucket.program.programId,
        programKey: bucket.program.programKey,
        sideKey: bucket.sideKey,
        templateCodeHash: bucket.templateCodeHash,
        instanceCount: bucket.entries.length,
        passed,
        mode: bestOutcome.mode,
        witnessTxHash: winningTxHash,
        naturalSurplus: bestOutcome.naturalSurplus.toString(),
        actualClaimed: bestOutcome.actualClaimed.toString(),
        ...(!passed && bestOutcome.reason ? { failureReason: bestOutcome.reason } : {}),
        ...(infraInconclusive ? { inconclusive: true } : {}),
      }),
    );

    if (passed && winningTxHash && bestOutcome.mode !== "none") {
      if (!verifiedWitnessByProg.has(bucket.program.programId)) {
        verifiedWitnessByProg.set(bucket.program.programId, { txHash: winningTxHash, mode: bestOutcome.mode });
      }
    } else if (infraInconclusive) {
      // Infrastructure-only failures are not protocol evidence: keep the cluster's instances,
      // but block the family from PASS with an explicit INCONCLUSIVE reason.
      const msg = `Gate 3 INCONCLUSIVE [${sel}/${clusterKey}] (${bucket.entries.length} instance(s) kept, not revoked): ${bestOutcome.reason}`;
      failureReasons.push(msg);
      if (!failedReasonByProg.has(bucket.program.programId)) {
        failedReasonByProg.set(bucket.program.programId, msg);
      }
    } else {
      // Reverse invalidation: revoke EVERY instance in this failed cluster from Gate 2!
      for (const entry of bucket.entries) {
        revokedKeys.add(entry.claimInstanceKey);
      }
      const msg = `Gate 3 FAIL [${sel}/${clusterKey}] (${bucket.entries.length} instance(s) revoked${winningTxHash ? `, witness=${winningTxHash}` : ""}): ${bestOutcome.reason ?? "verification failed"}`;
      failureReasons.push(msg);
      if (!failedReasonByProg.has(bucket.program.programId)) {
        failedReasonByProg.set(bucket.program.programId, msg);
        if (winningTxHash) {
          failedWitnessByProg.set(bucket.program.programId, winningTxHash);
        }
      }
    }
  }

  // Zero-hit enabled Program challenge (NO standbyZeroHit free pass!).
  for (const prog of input.programs) {
    const boundCount = input.gate2.boundCountByProgramId[prog.programId] ?? 0;
    if (boundCount > 0) continue;
    let challengePassed = false;
    let challengeTx: string | null = null;
    // Try challenging against unbound gap instances first, then any selector instance.
    const gapKeys = input.gate2.unboundGapInstanceKeys;
    const fallbackKeys = input.instances.filter((i) => i.selector.toLowerCase() === sel).map((i) => i.claimInstanceKey);
    const challengePool = gapKeys.length > 0 ? gapKeys : fallbackKeys;
    for (const key of challengePool.slice(0, 4)) {
      const inst = instanceByKey.get(key);
      const witness = inst?.witnesses[0];
      if (!inst || !witness) continue;
      const synthBinding: ClaimBindingEntry = {
        claimInstanceKey: inst.claimInstanceKey,
        selector: sel,
        target: inst.target.toLowerCase(),
        tokenOut: inst.tokenOut.toLowerCase(),
        programKey: prog.programKey,
        programId: prog.programId,
        programHash: prog.programHash,
        sideKey: "challenge",
        otherTokens: [],
        metadata: { programId: prog.programId },
        actionGroupKey: `${prog.programId}:${inst.target.toLowerCase()}:challenge`,
        anchorBlockHash: "0x" + "0".repeat(64),
      };
      try {
        const res = await input.replay({
          witness,
          binding: synthBinding,
          claimPlugin: input.claimPlugin,
          shareScaledTokens: input.shareScaledTokens,
        });
        if (res.ok && res.mode !== "none") {
          challengePassed = true;
          challengeTx = witness.txHash;
          verifiedWitnessByProg.set(prog.programId, { txHash: witness.txHash, mode: res.mode });
          break;
        }
      } catch {
        // Continue challenge pool.
      }
    }
    if (!challengePassed) {
      const msg = `Gate 3 FAIL [${sel}/${prog.programId}]: zero-hit enabled program failed natural witness challenge (standbyZeroHit free pass forbidden)`;
      failureReasons.push(msg);
      failedReasonByProg.set(prog.programId, msg);
    } else if (challengeTx) {
      clusterResults.push(
        Object.freeze({
          clusterKey: `${prog.programId}:zero-hit-challenge`,
          programId: prog.programId,
          programKey: prog.programKey,
          sideKey: "challenge",
          templateCodeHash: "challenge",
          instanceCount: 0,
          passed: true,
          mode: verifiedWitnessByProg.get(prog.programId)?.mode ?? "5B",
          witnessTxHash: challengeTx,
          naturalSurplus: "1",
          actualClaimed: "1",
        }),
      );
    }
  }

  // Recompute surviving bindings and Gate 2 coverage after any cluster revocation.
  const survivingBindings: Record<string, ClaimBindingEntry> = {};
  const survivingCountByProg: Record<string, number> = Object.fromEntries(input.programs.map((p) => [p.programId, 0]));
  for (const [key, entry] of Object.entries(input.gate2.candidateBindings)) {
    if (revokedKeys.has(key)) continue;
    survivingBindings[key] = entry;
    survivingCountByProg[entry.programId] = (survivingCountByProg[entry.programId] ?? 0) + 1;
  }
  const recomputedBoundEdges = Object.keys(survivingBindings).length;
  const recomputedEffectiveQuotedPct =
    input.gate2.effectiveQuotableEdges > 0
      ? (recomputedBoundEdges / input.gate2.effectiveQuotableEdges) * 100
      : 0;

  if (
    revokedKeys.size > 0 &&
    input.gate2.effectiveQuotableEdges > 0 &&
    recomputedEffectiveQuotedPct < minQuotedPct
  ) {
    failureReasons.push(
      `Gate 2+3 linked FAIL: after revoking ${revokedKeys.size} failed-cluster instance(s), readiness dropped to ${recomputedEffectiveQuotedPct.toFixed(2)}% (${recomputedBoundEdges}/${input.gate2.effectiveQuotableEdges}) < ${minQuotedPct}%`,
    );
  }

  const programResults = input.programs.map((prog) => {
    const failedMsg = failedReasonByProg.get(prog.programId);
    const verifiedWin = verifiedWitnessByProg.get(prog.programId);
    const failedTx = failedWitnessByProg.get(prog.programId);
    const verified = !failedMsg && Boolean(verifiedWin);
    return Object.freeze({
      programId: prog.programId,
      programKey: prog.programKey,
      programHash: prog.programHash,
      quotedEdges: survivingCountByProg[prog.programId] ?? 0,
      verified,
      witnessTxHash: failedMsg ? (failedTx ?? verifiedWin?.txHash ?? null) : (verifiedWin?.txHash ?? null),
      preStateExactMatch: verified,
      postVictimBackrunOk: verified,
      ...(failedMsg ? { failureReason: failedMsg } : {}),
    });
  });

  if (diskCacheDirty && input.cacheFilePath) {
    try {
      mkdirSync(dirname(input.cacheFilePath), { recursive: true });
      const tmp = `${input.cacheFilePath}.tmp.${process.pid}.${randomUUID()}`;
      writeFileSync(
        tmp,
        JSON.stringify({ format: "claim-gate3-replay-cache/v1", entries: diskCache }, null, 2) + "\n",
        "utf8",
      );
      renameSync(tmp, input.cacheFilePath);
    } catch {
      // Non-fatal on read-only fixtures.
    }
  }

  const allProgramsVerified = programResults.length > 0 && programResults.every((p) => p.verified);
  return Object.freeze({
    passed: failureReasons.length === 0 && allProgramsVerified,
    allProgramsVerified,
    clusters: Object.freeze(clusterResults),
    revokedInstanceKeys: Object.freeze([...revokedKeys].sort()),
    survivingBindings: Object.freeze(survivingBindings),
    recomputedBoundEdges,
    recomputedEffectiveQuotedPct,
    programResults: Object.freeze(programResults),
    failureReasons: Object.freeze(failureReasons),
  });
}

export interface RunClaimFourGateAcceptanceInput {
  readonly selector: string;
  readonly instances: readonly ClaimInstanceRow[];
  readonly census: SelectorTxCensusEntry | undefined;
  readonly claimPlugin: ClaimFamilyPlugin;
  readonly programs: readonly ClaimProgramDescriptor[];
  readonly anchorSource: CanonicalSource;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly gate2Transport: ClaimGate2Transport;
  readonly gate3Replay: ClaimGate3ReplayFn;
  readonly rpcUrl?: string;
  readonly cacheDir?: string;
  readonly traceCall?: ClaimTraceCallFn;
  readonly probeObservability?: ClaimExternalObservabilityProbeFn;
  readonly precomputedDependenciesByKey?: ReadonlyMap<
    string,
    {
      readonly touches: readonly SqlExtraPoolTouch[];
      readonly silentExternalTargets?: readonly string[];
    }
  >;
  readonly shareScaledTokens?: ReadonlySet<string>;
  readonly familySemanticDigest?: string;
  readonly gate3CacheFilePath?: string;
  readonly rule43CacheFilePath?: string;
  /** Shared Parquet external-contract log & leaf-write facts passed from unified acceptance (optional). */
  readonly externalContractFacts?: ReadonlyMap<string, ExternalContractLogFact>;
  readonly leafWriteFacts?: ReadonlyMap<string, ZeroLogLeafWriteFact>;
  readonly parquetStoreUri?: string;
  readonly sourceStore?: WitnessSourceStore;
  readonly txIndexCache?: Map<string, number>;
  readonly lookupTxIndices?: (txHashes: readonly string[]) => Promise<ReadonlyMap<string, number>>;
  readonly claimRule43Probers?: {
    readonly resolveCandidateTxs: ClaimRule43CandidateTxResolverFn;
    readonly probeTx: ClaimRule43TxProbeFn;
  };
}

export interface ClaimFourGateFamilyReport {
  readonly selector: string;
  readonly passed: boolean;
  readonly dormantZeroTx: boolean;
  readonly gate1: ClaimGate1Result;
  readonly gate2: ClaimGate2Result;
  readonly gate3: ClaimGate3Result;
  readonly gate4: ClaimRule4AuditResult;
  readonly approvedBindings: Readonly<Record<string, ClaimBindingEntry>>;
  readonly touchRows: readonly ClaimTouchBindingRow[];
  readonly failureReasons: readonly string[];
}

/**
 * Orchestrates the 4 strictly orthogonal gates for one Claim family:
 * Gate 1 (Parquet discovery) -> Gate 2 (anchorBlock cold readiness) ->
 * Gate 3 (natural Witness BotVM conservation + cluster revocation) ->
 * Gate 4 (independent touch-bindings extraction & precursor audit + quarantine pruning).
 */
export async function runClaimFourGateAcceptance(
  input: RunClaimFourGateAcceptanceInput,
): Promise<ClaimFourGateFamilyReport> {
  const sel = input.selector.toLowerCase();
  const gate1 = evaluateClaimGate1({ selector: sel, census: input.census });

  if (gate1.dormantZeroTx) {
    const emptyGate2 = await evaluateClaimGate2({
      selector: sel,
      instances: [],
      claimPlugin: input.claimPlugin,
      programs: input.programs,
      anchorSource: input.anchorSource,
      transport: input.gate2Transport,
    });
    const emptyGate3: ClaimGate3Result = Object.freeze({
      passed: true,
      allProgramsVerified: true,
      clusters: Object.freeze([]),
      revokedInstanceKeys: Object.freeze([]),
      survivingBindings: Object.freeze({}),
      recomputedBoundEdges: 0,
      recomputedEffectiveQuotedPct: 0,
      programResults: Object.freeze(
        input.programs.map((p) =>
          Object.freeze({
            programId: p.programId,
            programKey: p.programKey,
            programHash: p.programHash,
            quotedEdges: 0,
            verified: true,
            witnessTxHash: null,
            preStateExactMatch: true,
            postVictimBackrunOk: true,
          }),
        ),
      ),
      failureReasons: Object.freeze([]),
    });
    const emptyGate4 = evaluateClaimRule4({
      selector: sel,
      instances: [],
      bindings: {},
      touchRows: [],
    });
    return Object.freeze({
      selector: sel,
      passed: gate1.passed && emptyGate4.passed,
      dormantZeroTx: true,
      gate1,
      gate2: emptyGate2,
      gate3: emptyGate3,
      gate4: emptyGate4,
      approvedBindings: Object.freeze({}),
      touchRows: Object.freeze([]),
      failureReasons: Object.freeze([...gate1.failureReasons, ...emptyGate4.failureReasons]),
    });
  }

  const gate2 = await evaluateClaimGate2({
    selector: sel,
    instances: input.instances,
    claimPlugin: input.claimPlugin,
    programs: input.programs,
    anchorSource: input.anchorSource,
    transport: input.gate2Transport,
  });

  // Extract touch bindings ahead of Gate 3 only to identify empirically share-scaled tokens
  // (tokens whose `balanceOf` staticcalls an external contract, e.g. eETH -> LiquidityPool) if not pre-supplied.
  const preGate4Touches = await extractClaimTouchBindings({
    instances: input.instances,
    bindings: gate2.candidateBindings,
    anchorBlock: input.anchorSource.number,
    anchorSource: input.anchorSource,
    claimPlugin: input.claimPlugin,
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
    rpcUrl: input.rpcUrl,
    ...(input.cacheDir ? { cacheDir: input.cacheDir } : {}),
    traceCall: input.traceCall,
    probeObservability: input.probeObservability,
    ...(input.externalContractFacts ? { externalContractFacts: input.externalContractFacts } : {}),
    ...(input.leafWriteFacts ? { leafWriteFacts: input.leafWriteFacts } : {}),
    ...(input.parquetStoreUri ? { parquetStoreUri: input.parquetStoreUri } : {}),
    precomputedDependenciesByKey: input.precomputedDependenciesByKey,
  });
  const derivedShareScaled = new Set<string>(
    [...(input.shareScaledTokens ?? [])].map((t) => t.toLowerCase()),
  );
  for (const row of preGate4Touches) {
    if (row.touches.length > 0 && row.tokenOut !== ZERO_ADDR) {
      derivedShareScaled.add(row.tokenOut.toLowerCase());
    }
  }

  const gate3 = await evaluateClaimGate3({
    selector: sel,
    instances: input.instances,
    gate2,
    claimPlugin: input.claimPlugin,
    programs: input.programs,
    replay: input.gate3Replay,
    shareScaledTokens: derivedShareScaled,
    familySemanticDigest: input.familySemanticDigest,
    cacheFilePath: input.gate3CacheFilePath,
  });

  // Keep touch rows strictly scoped to Gate-3-surviving instances before running Gate 4.
  const survivingSet = new Set(Object.keys(gate3.survivingBindings));
  const survivingTouchRows = preGate4Touches.filter((r) => survivingSet.has(r.claimInstanceKey));
  const baseGate4 = evaluateClaimRule4({
    selector: sel,
    instances: input.instances,
    bindings: gate3.survivingBindings,
    touchRows: survivingTouchRows,
  });

  const claimRule43Targets = collectClaimRule43CausalTargets({
    selector: sel,
    instances: input.instances,
    bindings: gate3.survivingBindings,
    touchRows: survivingTouchRows,
    externalContractFacts: input.externalContractFacts,
  });
  let gate4 = baseGate4;
  if (claimRule43Targets.length > 0) {
    if (input.claimRule43Probers || input.rpcUrl) {
      const probers =
        input.claimRule43Probers ??
        createJsonRpcClaimRule43Probers({
          rpcUrl: input.rpcUrl!,
          anchorBlock: input.anchorSource.number,
          windowFromBlock: input.fromBlock,
          claimPlugin: input.claimPlugin,
          bindings: gate3.survivingBindings,
          touchRows: survivingTouchRows,
          externalContractFacts: input.externalContractFacts,
          sourceStore: input.sourceStore,
          txIndexCache: input.txIndexCache,
          lookupTxIndices: input.lookupTxIndices,
        });
      const causalOutcomes = await runClaimRule43CausalPrecisionGate({
        targets: claimRule43Targets,
        familySemanticDigest: input.familySemanticDigest ?? "",
        cacheFilePath: input.rule43CacheFilePath,
        resolveCandidateTxs: probers.resolveCandidateTxs,
        probeTx: probers.probeTx,
        log: (line) => console.error(line),
      });
      gate4 = mergeClaimRule43IntoAuditResult(baseGate4, causalOutcomes, {
        expectedTargets: claimRule43Targets.map((t) => ({
          contractAddress: t.contractAddress,
          selector: t.selector,
        })),
      });
    } else {
      const synthesizedInconclusive = claimRule43Targets.map((t) =>
        Object.freeze({
          contractAddress: t.contractAddress,
          selector: t.selector,
          totalTargets: t.totalTargets,
          evaluatedTargets: 0,
          changedTargets: 0,
          changeRatio: null,
          sampledTxCount: 0,
          bestTxHash: null,
          status: "INCONCLUSIVE" as const,
          passed: false,
          failureReason: `Rule 4.3 INCONCLUSIVE (missing_rpc_or_prober): shared Claim contract ${t.contractAddress} (${t.totalTargets} targets in ${t.selector}) cannot skip causal replay`,
        }),
      );
      gate4 = mergeClaimRule43IntoAuditResult(baseGate4, synthesizedInconclusive, {
        expectedTargets: claimRule43Targets.map((t) => ({
          contractAddress: t.contractAddress,
          selector: t.selector,
        })),
      });
    }
  } else {
    gate4 = mergeClaimRule43IntoAuditResult(baseGate4, [], { expectedTargets: [] });
  }

  // Prune Gate-4 quarantined keys from approvedBindings so approved key set strictly equals
  // non-quarantined rows in claim-touch-bindings.ndjson.gz!
  const quarantinedSet = new Set(gate4.quarantinedKeys);
  const approvedBindings: Record<string, ClaimBindingEntry> = {};
  for (const [k, v] of Object.entries(gate3.survivingBindings)) {
    if (!quarantinedSet.has(k)) approvedBindings[k] = v;
  }

  const failureReasons = [
    ...gate1.failureReasons,
    ...gate2.failureReasons,
    ...gate3.failureReasons,
    ...gate4.failureReasons,
  ];
  const passed =
    failureReasons.length === 0 &&
    gate1.passed &&
    gate2.passed &&
    gate3.passed &&
    gate4.passed &&
    gate3.recomputedEffectiveQuotedPct >= 85;

  return Object.freeze({
    selector: sel,
    passed,
    dormantZeroTx: false,
    gate1,
    gate2,
    gate3,
    gate4,
    approvedBindings: Object.freeze(approvedBindings),
    touchRows: Object.freeze(survivingTouchRows),
    failureReasons: Object.freeze(failureReasons),
  });
}

/**
 * Seal the two acceptance-produced Claim tables in strict causal order (no circular hashes):
 * 1. `claim-bindings.json` (approved key set only, pinned to `sourceClaimsSha256`)
 * 2. `claim-touch-bindings.ndjson.gz` (pinned to `sourceClaimsSha256` & `claimBindingsSha256`,
 *    non-quarantined key set strictly equal to `claim-bindings.json` keys).
 */
export function sealClaimAcceptanceTablesSync(input: {
  readonly claimBindingsPath: string;
  readonly claimTouchBindingsPath: string;
  readonly anchorBlock: number;
  readonly anchorBlockHash: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly sourceClaimsSha256: string;
  readonly approvedBindings: Readonly<Record<string, ClaimBindingEntry>>;
  readonly touchRows: readonly ClaimTouchBindingRow[];
}): {
  readonly claimBindingsSha256: string;
  readonly claimTouchBindingsSha256: string;
  readonly boundClaimCount: number;
  readonly quarantinedClaimCount: number;
} {
  const approvedKeys = Object.keys(input.approvedBindings).sort();
  const nonQuarantinedTouchKeys = input.touchRows
    .filter((r) => !r.quarantined)
    .map((r) => r.claimInstanceKey)
    .sort();
  assert.deepEqual(
    approvedKeys,
    nonQuarantinedTouchKeys,
    "causal table closure invariant violated: approved claim-bindings keys must strictly equal non-quarantined claim-touch-bindings keys",
  );

  const bindingsDoc: ClaimBindingStoreDocument = {
    format: "claim-bindings/v1",
    chainId: 1,
    anchorBlock: input.anchorBlock,
    anchorBlockHash: input.anchorBlockHash.toLowerCase(),
    sourceClaimsSha256: input.sourceClaimsSha256.toLowerCase(),
    entries: input.approvedBindings,
  };
  const writtenBindings = writeClaimBindingStoreSync(input.claimBindingsPath, bindingsDoc);
  const writtenTouch = writeClaimTouchBindingsTableSync(input.claimTouchBindingsPath, {
    sourceClaimsSha256: input.sourceClaimsSha256,
    sourceClaimBindingsSha256: writtenBindings.sha256,
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
    chainId: 1,
    anchorBlockHash: input.anchorBlockHash.toLowerCase(),
    rows: input.touchRows,
  });

  return {
    claimBindingsSha256: writtenBindings.sha256,
    claimTouchBindingsSha256: writtenTouch.sha256,
    boundClaimCount: writtenTouch.header.boundClaimCount,
    quarantinedClaimCount: writtenTouch.header.quarantinedClaimCount,
  };
}
