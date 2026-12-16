import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";

export type RuntimeHostKind = "live" | "dry-run" | "acceptance" | "replay" | "benchmark";
export type RuntimeCodeSourceMode = "workspace" | "release";
export type ReplayExecutionMode = "production" | "adapter" | "diagnostic" | "benchmark";

export interface RuntimeClock {
  readonly nowMs: () => number;
  readonly hrtimeNs?: () => bigint;
}

export interface RuntimeCodeRootResolution {
  readonly sourceMode: RuntimeCodeSourceMode;
  readonly codeRoot: string;
  readonly listenerRoot: string;
  readonly replayCliPath: string;
  readonly venuesRoot: string;
  readonly releaseDir?: string;
  readonly releaseManifestPath?: string;
  readonly releaseCommit?: string;
}

export interface RuntimeProvenance {
  readonly hostKind: RuntimeHostKind;
  readonly sourceMode: RuntimeCodeSourceMode;
  readonly codeRoot: string;
  readonly releaseDir?: string;
  readonly commit?: string;
  readonly replayMode?: ReplayExecutionMode;
  /** Explicit audit trail of every non-production override; guaranteed empty for live and production replay. */
  readonly diagnosticOverrides: readonly string[];
}

export interface RuntimeEnvironment {
  readonly hostKind: RuntimeHostKind;
  readonly provenance: RuntimeProvenance;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly clock: RuntimeClock;
  readonly dryRun: boolean;
  readonly rpcUrl: string;
  readonly executor: string;
  readonly owner: string;
  readonly executorCode: string;
  readonly override?: BotVmRuntimeCode;
  readonly chainDiagnostics?: BotVmRuntimeCode;
  readonly readyDir?: string;
  readonly logsDir?: string;
  readonly stateDir?: string;
  readonly maxConcurrency?: number;
}

export const SYSTEM_RUNTIME_CLOCK: RuntimeClock = Object.freeze({
  nowMs: () => Date.now(),
  hrtimeNs: () => process.hrtime.bigint(),
});

export function parseReplayExecutionMode(raw: string | undefined, fallback: ReplayExecutionMode = "diagnostic"): ReplayExecutionMode {
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "production" ||
    normalized === "adapter" ||
    normalized === "diagnostic" ||
    normalized === "benchmark"
  ) {
    return normalized;
  }
  throw new Error(
    `Invalid --replay-mode: ${raw} (expected production | adapter | diagnostic | benchmark)`,
  );
}

export function parseRuntimeCodeSourceMode(
  raw: string | undefined,
  fallback: RuntimeCodeSourceMode = "workspace",
): RuntimeCodeSourceMode {
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "workspace" || normalized === "release") {
    return normalized;
  }
  throw new Error(`Invalid --runtime-source: ${raw} (expected workspace | release)`);
}

function readOptionalReleaseCommit(releaseDir: string): {
  readonly releaseManifestPath?: string;
  readonly releaseCommit?: string;
} {
  for (const rel of ["release.json", "acceptance/activation.json", "manifest.json"]) {
    const full = join(releaseDir, rel);
    if (!existsSync(full)) continue;
    try {
      const parsed = JSON.parse(readFileSync(full, "utf8")) as Record<string, unknown>;
      const commit =
        (typeof parsed.commit === "string" && parsed.commit) ||
        (typeof parsed.gitCommit === "string" && parsed.gitCommit) ||
        (typeof parsed.runtimeCommit === "string" && parsed.runtimeCommit) ||
        (parsed.config && typeof (parsed.config as Record<string, unknown>).SEARCHER_RUNTIME_COMMIT === "string"
          ? String((parsed.config as Record<string, unknown>).SEARCHER_RUNTIME_COMMIT)
          : undefined);
      return {
        releaseManifestPath: full,
        ...(commit ? { releaseCommit: commit } : {}),
      };
    } catch {
      return { releaseManifestPath: full };
    }
  }
  return {};
}

/**
 * Resolves the authoritative code root for either the live workspace or a sealed release package.
 * In `release` mode, refuses to silently execute workspace code over old Ready tables: the sealed
 * release directory MUST contain its own `listener/src` runtime tree.
 */
export function resolveRuntimeCodeRoot(input: {
  readonly mode: RuntimeCodeSourceMode;
  readonly workspaceListenerRoot: string;
  readonly releaseDir?: string;
}): RuntimeCodeRootResolution {
  if (input.mode === "workspace") {
    const listenerRoot = resolve(input.workspaceListenerRoot);
    const replayCliPath = join(listenerRoot, "src", "searcher", "live-dryrun-replay-cli.ts");
    const venuesRoot = join(listenerRoot, "src", "searcher", "venues", "selector-native");
    assert(existsSync(venuesRoot), `Workspace venuesRoot not found: ${venuesRoot}`);
    return Object.freeze({
      sourceMode: "workspace",
      codeRoot: resolve(listenerRoot, ".."),
      listenerRoot,
      replayCliPath,
      venuesRoot,
    });
  }

  assert(
    typeof input.releaseDir === "string" && input.releaseDir.trim().length > 0,
    "--runtime-source=release requires --release-dir <DIR>",
  );
  const resolvedReleaseDir = resolve(input.releaseDir);
  assert(existsSync(resolvedReleaseDir), `Sealed release directory not found: ${resolvedReleaseDir}`);

  const candidateListenerRoots = [
    join(resolvedReleaseDir, "runtime", "listener"),
    join(resolvedReleaseDir, "listener"),
  ];
  const matchedListenerRoot = candidateListenerRoots.find((candidate) =>
    existsSync(join(candidate, "src", "searcher", "venues", "selector-native")),
  );
  assert(
    matchedListenerRoot !== undefined,
    `Sealed release ${resolvedReleaseDir} is missing a packaged runtime/listener/src tree; refusing to run workspace code over release Ready tables`,
  );
  const replayCliPath = join(matchedListenerRoot, "src", "searcher", "live-dryrun-replay-cli.ts");
  assert(
    existsSync(replayCliPath),
    `Sealed release ${resolvedReleaseDir} is missing packaged replay CLI at ${replayCliPath}`,
  );
  const venuesRoot = join(matchedListenerRoot, "src", "searcher", "venues", "selector-native");
  const meta = readOptionalReleaseCommit(resolvedReleaseDir);
  return Object.freeze({
    sourceMode: "release",
    codeRoot: resolve(matchedListenerRoot, ".."),
    listenerRoot: matchedListenerRoot,
    replayCliPath,
    venuesRoot,
    releaseDir: resolvedReleaseDir,
    ...meta,
  });
}

export interface NegotiatedReleaseCliArgs {
  readonly args: readonly string[];
  readonly strippedFlags: readonly string[];
  readonly delegatedEnv: Readonly<Record<string, string>>;
  readonly supportsReplayMode: boolean;
  readonly supportsRuntimeSource: boolean;
  readonly supportsStateStreamReplay: boolean;
  readonly honorsDelegatedReplayMode: boolean;
  readonly productionReplaySemanticsProven: boolean;
  readonly unprovenProductionReasons: readonly string[];
}

/**
 * Inspects a target sealed release CLI source before spawning it so newly introduced
 * launcher/replay flags (`--runtime-source`, `--release-dir`, `--replay-mode`) are never
 * forwarded blindly to older releases (e.g. `ef3587cc`) whose `parseArgs` rejects unknown flags.
 * Fails closed if `--state-stream-replay-file` is requested against a release that lacks it,
 * OR if `failClosedOnUnprovenProduction: true` is set when `--replay-mode=production` cannot
 * be proven to be honored by the target legacy CLI.
 */
export function negotiateReleaseCliArgs(
  targetReplayCliPath: string,
  rawArgs: readonly string[],
  opts?: { readonly failClosedOnUnprovenProduction?: boolean },
): NegotiatedReleaseCliArgs {
  const cliText = existsSync(targetReplayCliPath) ? readFileSync(targetReplayCliPath, "utf8") : "";
  const supportsReplayMode = /["']replay-mode["']/.test(cliText);
  const supportsRuntimeSource = /["']runtime-source["']/.test(cliText);
  const supportsReleaseDir = /["']release-dir["']/.test(cliText);
  const supportsStateStreamReplay = /["']state-stream-replay-file["']/.test(cliText);
  const honorsDelegatedReplayMode = /SEARCHER_DELEGATED_REPLAY_MODE/.test(cliText);

  const args: string[] = [];
  const strippedFlags: string[] = [];
  const delegatedEnv: Record<string, string> = {};
  let requestedReplayMode: string | null = null;

  const shouldStripFlag = (flagName: string): boolean => {
    if (flagName === "--runtime-source") return !supportsRuntimeSource;
    if (flagName === "--release-dir") return !supportsReleaseDir;
    if (flagName === "--replay-mode") return !supportsReplayMode;
    return false;
  };

  for (let i = 0; i < rawArgs.length; i++) {
    const tok = rawArgs[i]!;
    if (tok === "--state-stream-replay-file" || tok.startsWith("--state-stream-replay-file=")) {
      if (!supportsStateStreamReplay) {
        throw new Error(
          `Target sealed release CLI (${targetReplayCliPath}) does not support --state-stream-replay-file`,
        );
      }
      args.push(tok);
      if (tok === "--state-stream-replay-file" && i + 1 < rawArgs.length) {
        args.push(rawArgs[++i]!);
      }
      continue;
    }

    const eqIdx = tok.indexOf("=");
    const flagName = eqIdx > 0 ? tok.slice(0, eqIdx) : tok;
    if (flagName === "--replay-mode") {
      requestedReplayMode = (eqIdx > 0 ? tok.slice(eqIdx + 1) : (rawArgs[i + 1] ?? "")).trim().toLowerCase();
    }
    if (shouldStripFlag(flagName)) {
      const value = eqIdx > 0 ? tok.slice(eqIdx + 1) : (rawArgs[++i] ?? "");
      strippedFlags.push(flagName);
      if (flagName === "--runtime-source") delegatedEnv.SEARCHER_DELEGATED_RUNTIME_SOURCE = value;
      if (flagName === "--release-dir") delegatedEnv.SEARCHER_DELEGATED_RELEASE_DIR = value;
      if (flagName === "--replay-mode") delegatedEnv.SEARCHER_DELEGATED_REPLAY_MODE = value;
      continue;
    }

    args.push(tok);
  }

  const unprovenProductionReasons: string[] = [];
  if (requestedReplayMode === "production" && !supportsReplayMode && !honorsDelegatedReplayMode) {
    unprovenProductionReasons.push(
      `target release CLI (${targetReplayCliPath}) neither accepts --replay-mode nor honors SEARCHER_DELEGATED_REPLAY_MODE`,
    );
  }
  const productionReplaySemanticsProven = unprovenProductionReasons.length === 0;
  if (opts?.failClosedOnUnprovenProduction && !productionReplaySemanticsProven) {
    throw new Error(
      `Refusing --replay-mode=production delegation to legacy release CLI: ${unprovenProductionReasons.join("; ")} (re-run with --replay-mode=diagnostic to allow legacy diagnostic execution)`,
    );
  }

  return Object.freeze({
    args: Object.freeze(args),
    strippedFlags: Object.freeze(strippedFlags),
    delegatedEnv: Object.freeze(delegatedEnv),
    supportsReplayMode,
    supportsRuntimeSource,
    supportsStateStreamReplay,
    honorsDelegatedReplayMode,
    productionReplaySemanticsProven,
    unprovenProductionReasons: Object.freeze(unprovenProductionReasons),
  });
}

export interface ReplayConstraintInput {
  readonly replayMode: ReplayExecutionMode;
  readonly profitMode?: string;
  readonly explicitBackrunEvalBudgetMs?: number;
  readonly backrunIgnoreBlockPrefix?: boolean;
  readonly maxHopsOverride?: number;
  readonly disabledSelectors?: readonly string[];
  readonly refreshSelectors?: ReadonlySet<string>;
  readonly codeOverrideExplicit?: boolean;
  readonly codeOverride?: "0" | "1";
  /** True ONLY when on-chain anchor bytecode has been verified identical to the override bytecode. */
  readonly codeOverrideMatchesDeployedChainCode?: boolean;
}

/**
 * Collects every non-production diagnostic override and enforces fail-closed constraints
 * when `replayMode === "production"` so production replay results can never be contaminated
 * by diagnostic relaxations (including implicit `codeOverride="1"` defaults).
 */
export function collectAndValidateReplayOverrides(input: ReplayConstraintInput): readonly string[] {
  const overrides: string[] = [];
  if (input.profitMode && input.profitMode !== "positive-ev") {
    overrides.push(`profitMode=${input.profitMode}`);
  }
  if (input.explicitBackrunEvalBudgetMs !== undefined) {
    overrides.push(`backrunEvalBudgetMs=${input.explicitBackrunEvalBudgetMs}`);
  }
  if (input.backrunIgnoreBlockPrefix === true) {
    overrides.push("backrunIgnoreBlockPrefix=true");
  }
  if (input.maxHopsOverride !== undefined) {
    overrides.push(`maxHops=${input.maxHopsOverride}`);
  }
  if (input.disabledSelectors && input.disabledSelectors.length > 0) {
    overrides.push(`disabledSelectors=${input.disabledSelectors.join(",")}`);
  }
  if (input.refreshSelectors && input.refreshSelectors.size > 0) {
    overrides.push(`refreshSelectors=${[...input.refreshSelectors].sort().join(",")}`);
  }
  if (input.codeOverride === "1" && input.codeOverrideMatchesDeployedChainCode !== true) {
    overrides.push(input.codeOverrideExplicit ? "botvmCodeOverride=1" : "botvmCodeOverride=1(implicit)");
  }

  if (input.replayMode === "production" && overrides.length > 0) {
    throw new Error(
      `--replay-mode=production forbids diagnostic overrides (${overrides.join(", ")}); use --replay-mode=diagnostic to record exploratory overrides explicitly`,
    );
  }
  return Object.freeze(overrides);
}

export interface CreateRuntimeEnvironmentInput {
  readonly hostKind: RuntimeHostKind;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly dryRun: boolean;
  readonly rpcUrl: string;
  readonly executor: string;
  readonly owner: string;
  readonly executorCode: string;
  readonly override?: BotVmRuntimeCode;
  readonly chainDiagnostics?: BotVmRuntimeCode;
  readonly clock?: RuntimeClock;
  readonly sourceMode?: RuntimeCodeSourceMode;
  readonly codeRoot?: string;
  readonly releaseDir?: string;
  readonly commit?: string;
  readonly replayMode?: ReplayExecutionMode;
  readonly diagnosticOverrides?: readonly string[];
  readonly readyDir?: string;
  readonly logsDir?: string;
  readonly stateDir?: string;
  readonly maxConcurrency?: number;
}

export function createRuntimeEnvironment(input: CreateRuntimeEnvironmentInput): RuntimeEnvironment {
  const diagnosticOverrides = Object.freeze([...(input.diagnosticOverrides ?? [])]);
  if ((input.hostKind === "live" || input.replayMode === "production") && diagnosticOverrides.length > 0) {
    throw new Error(
      `hostKind=${input.hostKind} replayMode=${input.replayMode ?? "none"} cannot carry diagnosticOverrides: ${diagnosticOverrides.join(", ")}`,
    );
  }
  const provenance: RuntimeProvenance = Object.freeze({
    hostKind: input.hostKind,
    sourceMode: input.sourceMode ?? "workspace",
    codeRoot: input.codeRoot ?? process.cwd(),
    ...(input.releaseDir ? { releaseDir: input.releaseDir } : {}),
    ...(input.commit ? { commit: input.commit } : {}),
    ...(input.replayMode ? { replayMode: input.replayMode } : {}),
    diagnosticOverrides,
  });
  return Object.freeze({
    hostKind: input.hostKind,
    provenance,
    env: Object.freeze({ ...input.env }),
    clock: input.clock ?? SYSTEM_RUNTIME_CLOCK,
    dryRun: input.dryRun,
    rpcUrl: input.rpcUrl,
    executor: input.executor,
    owner: input.owner,
    executorCode: input.executorCode,
    ...(input.override ? { override: input.override } : {}),
    ...(input.chainDiagnostics ? { chainDiagnostics: input.chainDiagnostics } : {}),
    ...(input.readyDir ? { readyDir: input.readyDir } : {}),
    ...(input.logsDir ? { logsDir: input.logsDir } : {}),
    ...(input.stateDir ? { stateDir: input.stateDir } : {}),
    ...(input.maxConcurrency !== undefined ? { maxConcurrency: input.maxConcurrency } : {}),
  });
}

export function createLiveRuntimeEnvironment(
  input: Omit<CreateRuntimeEnvironmentInput, "hostKind" | "replayMode" | "diagnosticOverrides">,
): RuntimeEnvironment {
  return createRuntimeEnvironment({
    ...input,
    hostKind: "live",
    diagnosticOverrides: [],
  });
}

export function createAcceptanceRuntimeEnvironment(
  input: Omit<CreateRuntimeEnvironmentInput, "hostKind" | "dryRun" | "replayMode">,
): RuntimeEnvironment {
  return createRuntimeEnvironment({
    ...input,
    hostKind: "acceptance",
    dryRun: true,
  });
}

export function createReplayRuntimeEnvironment(
  input: Omit<CreateRuntimeEnvironmentInput, "hostKind" | "dryRun"> & {
    readonly replayMode: ReplayExecutionMode;
  },
): RuntimeEnvironment {
  return createRuntimeEnvironment({
    ...input,
    hostKind: "replay",
    dryRun: true,
    replayMode: input.replayMode,
  });
}

export function createBenchmarkRuntimeEnvironment(
  input: Omit<CreateRuntimeEnvironmentInput, "hostKind" | "dryRun" | "replayMode">,
): RuntimeEnvironment {
  return createRuntimeEnvironment({
    ...input,
    hostKind: "benchmark",
    dryRun: true,
    replayMode: "benchmark",
  });
}
