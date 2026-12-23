import type {
  AcceptanceLayout,
  ProtocolAcceptanceReceipt,
  UnifiedAcceptanceRuntimeInputs,
} from "./protocol-acceptance-guard-core.mjs";

export declare const PRODUCTION_CHAIN_ID: 1;
export declare const PRODUCTION_BOTVM_OWNER: "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
export declare const PRODUCTION_BOTVM_ADDRESS: "0xC02FC3e648d963F146f60bcEb3C5A5488EB333e9";
export declare const PRODUCTION_BOTVM_CODE_HASH: "0x1a62607778fe3c1c1af0a32626e39ed53d7141cc3cae1554f0fe6a835003c914";
export declare const PRODUCTION_BOTVM_DEPLOY_TX_HASH: "0x4a0e5972f8fad3003475f98bf2823822914bb3122d21a716936a10b188d4ae8f";
export declare const PRODUCTION_BOTVM_DEPLOY_BLOCK: 26684579;
export declare const PRODUCTION_BOTVM_RUNTIME_BYTES: 24042;
export declare const PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX: "424f54564d563210";
export declare const PRODUCTION_BOTVM_V3_FAST_OPCODES_MAGIC_HEX: "424f54564d563312";

export declare const PRODUCTION_MAX_WALLET_ETH: "0.2";
export declare const PRODUCTION_MAX_BLOCKS: 3000;
export declare const PRODUCTION_LIVE_CONTINUATION_DIR: "/opt/mev-cloud/manual-live/price-continuation";
export declare const PRODUCTION_DEFAULT_PROFIT_MODE: "positive-ev";
export declare const PRODUCTION_DEFAULT_WETH_INPUT: "0.02";
export declare const PRODUCTION_REFERENCE_WETH_INPUT_WEI: "20000000000000000";
export declare const PRODUCTION_STARTUP_PREWARM_BUDGET_MS: number;
export declare const PRODUCTION_WALL_CLOCK_BUDGET_MS: number;
export declare const PRODUCTION_FORMAL_RUNTIME_BUDGET_MS: number;
export declare const PRODUCTION_IDLE_PROGRESS_BUDGET_MS: number;
export declare const PRODUCTION_SQL_RUNTIME_INPUT_FILES: readonly string[];
export declare const PRODUCTION_SQL_CLAIM_RUNTIME_INPUT_FILES: readonly string[];
export interface ReleaseCompanionArtifactSpec {
  readonly id: "edgeTouchBindings" | "claimTouchBindings" | "claimBindings" | "acceptanceReceipt";
  readonly readyFileName: string;
  readonly releaseRelPath: string;
  readonly acceptanceRelPath: string;
  readonly receiptField: "touchBindings" | "claimTouchBindings" | "claimBindings" | null;
  readonly requiredWhenDeclaredInReceipt: boolean;
}
export declare const PRODUCTION_RELEASE_ARTIFACT_SPECS: Readonly<{
  readonly runtimeInputDirRel: "runtime-input";
  readonly acceptanceDirRel: "acceptance";
  readonly touchBindingsFileName: "edge-touch-bindings.ndjson.gz";
  readonly claimTouchBindingsFileName: "claim-touch-bindings.ndjson.gz";
  readonly claimBindingsFileName: "claim-bindings.json";
  readonly acceptanceReceiptFileName: "protocol-acceptance-receipt.json";
  readonly companionArtifacts: readonly ReleaseCompanionArtifactSpec[];
}>;
export declare const PRODUCTION_READY_ARTIFACTS_MANIFEST_FILE: "ready-artifacts-manifest.json";
export interface ReadyTableRegistrySpec {
  readonly id: string;
  readonly readyFileName: string;
  readonly releaseRelPath: string;
  readonly acceptanceRelPath: string;
  readonly receiptField: string;
  readonly envPathKey: string | null;
  readonly envSha256Key: string | null;
  readonly schemaVersion: number;
  readonly appliesToReadyFormats: readonly string[];
  readonly requiresClaim: boolean;
  readonly required: boolean;
  readonly generate?: (ctx: {
    readonly readyDir: string;
    readonly fromBlock: number;
    readonly toBlock: number;
    readonly anchorBlockHash: string;
    readonly sourceEdgesSha256: string;
    readonly readyFormat: string;
  }) => Buffer | Uint8Array | string | Promise<Buffer | Uint8Array | string>;
  readonly validate?: (
    bytes: Buffer,
    ctx: {
      readonly spec: ReadyTableRegistrySpec;
      readonly filePath: string;
      readonly actualSha256: string;
      readonly expectedSha256: string | null;
      readonly sourceEdgesSha256: string | null;
      readonly anchorBlockHash: string | null;
    },
  ) => void;
}
export declare const PRODUCTION_READY_TABLE_REGISTRY: readonly ReadyTableRegistrySpec[];
export function withScopedReadyTableExtensions<T>(
  extraSpecs: readonly Partial<ReadyTableRegistrySpec>[],
  fn: () => T,
): T;
export function getEffectiveReadyTableRegistry(
  extraTableSpecs?: readonly Partial<ReadyTableRegistrySpec>[],
): readonly ReadyTableRegistrySpec[];
export function resolveRequiredReadyTables(input?: {
  readonly readyFormat?: string;
  readonly hasClaimSelectors?: boolean;
  readonly includeOptional?: boolean;
  readonly hostKind?: string;
  readonly extraTableSpecs?: readonly Partial<ReadyTableRegistrySpec>[];
}): readonly ReadyTableRegistrySpec[];
export function computeReadyTableRegistryDigest(
  extraTableSpecs?: readonly Partial<ReadyTableRegistrySpec>[],
): string;
export interface ReleaseStagingSpec {
  readonly stagedName: string;
  readonly releaseRelPath: string;
  readonly required: boolean;
}
export function listReleaseStagingSpecs(
  extraTableSpecs?: readonly Partial<ReadyTableRegistrySpec>[],
): readonly ReleaseStagingSpec[];
export interface ResolvedExtraReadyTableArtifact {
  readonly id: string;
  readonly readyFileName: string;
  readonly path: string | null;
  readonly expectedSha256: string | null;
  readonly manifestSha256: string | null;
  readonly declaredInReceipt: boolean;
  readonly declaredInManifest: boolean;
  readonly expectedButMissing: boolean;
}
export interface ResolvedReadyCompanionArtifacts {
  readonly receiptPath: string | null;
  readonly readyManifestPath: string | null;
  readonly readyManifestRegistryDigest: string | null;
  readonly readyManifestAnchorBlockHash: string | null;
  readonly tableAnchorBlock: number | null;
  readonly tableAnchorBlockHash: string | null;
  readonly edgeTouchBindingsPath: string | null;
  readonly claimTouchBindingsPath: string | null;
  readonly claimBindingsPath: string | null;
  readonly expectedTouchBindingsSha256: string | null;
  readonly expectedClaimTouchBindingsSha256: string | null;
  readonly expectedClaimBindingsSha256: string | null;
  readonly manifestTouchBindingsSha256: string | null;
  readonly manifestClaimTouchBindingsSha256: string | null;
  readonly manifestClaimBindingsSha256: string | null;
  readonly receiptDeclaresTouchBindings: boolean;
  readonly receiptDeclaresClaimTouchBindings: boolean;
  readonly touchBindingsExpectedButMissing: boolean;
  readonly claimTouchBindingsExpectedButMissing: boolean;
  readonly extraTables: Readonly<Record<string, ResolvedExtraReadyTableArtifact>>;
}
export function resolveReadyCompanionArtifacts(input: {
  readonly readyDir?: string | null;
  readonly releaseDir?: string | null;
  readonly acceptanceDir?: string | null;
  readonly receiptPath?: string | null;
  readonly extraTableSpecs?: readonly Partial<ReadyTableRegistrySpec>[];
}): ResolvedReadyCompanionArtifacts;
export interface ValidatedReadyTableEntry {
  readonly id: string;
  readonly readyFileName: string;
  readonly path: string | null;
  readonly expectedSha256: string | null;
  readonly actualSha256: string | null;
  readonly declaredInReceipt: boolean;
  readonly declaredInManifest: boolean;
}
export interface ReadyCompanionContractValidationResult {
  readonly ok: boolean;
  readonly registryDigest: string;
  readonly requiredTableIds: readonly string[];
  readonly missingTables: readonly string[];
  readonly missingDigestDeclarations: readonly string[];
  readonly digestMismatches: readonly string[];
  readonly validationErrors: readonly string[];
  readonly unavailableReason: string | null;
  readonly resolvedTables: Readonly<Record<string, ValidatedReadyTableEntry>>;
  readonly artifacts: ResolvedReadyCompanionArtifacts;
}
export function validateReadyCompanionArtifactsContract(input?: {
  readonly readyDir?: string | null;
  readonly releaseDir?: string | null;
  readonly acceptanceDir?: string | null;
  readonly receiptPath?: string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly readyFormat?: string;
  readonly hasClaimSelectors?: boolean;
  readonly hostKind?: string;
  readonly strict?: boolean;
  readonly allowReadyManifestDigest?: boolean;
  readonly sourceEdgesSha256?: string | null;
  readonly anchorBlockHash?: string | null;
  readonly extraTableSpecs?: readonly Partial<ReadyTableRegistrySpec>[];
}): ReadyCompanionContractValidationResult;
export interface CopiedReleaseAcceptanceTable {
  readonly id: string;
  readonly srcPath: string;
  readonly destPath: string;
  readonly releaseRelPath: string;
}
export function copyRequiredAcceptanceTablesForRelease(input: {
  readonly acceptanceRoot: string;
  readonly stagingRelease: string;
  readonly readyFormat?: string;
  readonly hasClaimSelectors?: boolean;
  readonly extraTableSpecs?: readonly Partial<ReadyTableRegistrySpec>[];
}): readonly CopiedReleaseAcceptanceTable[];
export interface SealedReleaseActivationDocument {
  readonly activationPath: string;
  readonly activeSelectors: readonly string[];
  readonly familyEnv: Readonly<Record<string, "0" | "1">>;
  readonly discoveryToBlock: number | null;
  readonly discoveryHash: string | null;
  readonly acceptanceGateMode: "strict" | "advisory";
}
export function readSealedReleaseActivation(
  releaseDir?: string | null,
): SealedReleaseActivationDocument | null;
export declare const PRODUCTION_LIVE_STRATEGIES: readonly [
  "blockscan",
  "backrun",
  "public-mempool",
  "backrun-all",
  "state-stream",
  "backrun-pamm",
];
export declare const PRODUCTION_PAMM_OVERLAY_MODES: readonly ["off", "shadow", "live"];
export declare const PRODUCTION_LIVE_STRATEGY_MATRIX: Readonly<
  Record<
    (typeof PRODUCTION_LIVE_STRATEGIES)[number],
    {
      readonly permitMode: "standalone" | "backrun";
      readonly backrunTrigger: string;
      readonly requiresMevBlockerKey: boolean;
      readonly independentStateStream: boolean;
      readonly allowsPublicPammOverlay: boolean;
      readonly defaultPammOverlayMode?: "off" | "shadow" | "live";
    }
  >
>;
export interface OrderflowSourceCompanionShadowSpec {
  readonly envKey: string;
  readonly file: string;
  readonly victimReplayChannel: string;
}

export interface OrderflowSourceSpec {
  readonly id: string;
  readonly triggerToken: string;
  readonly credentialEnvKey: string | null;
  readonly receivedProp: string | null;
  readonly credentialLabel: string | null;
  readonly allowOptionalHexPrefix: boolean;
  readonly credentialPattern: RegExp | null;
  readonly redactionToken: string | null;
  readonly enableEnvKey: string | null;
  readonly shadowLogEnvKey: string | null;
  readonly shadowLogFile: string | null;
  readonly victimReplayChannel: string | null;
  readonly companionShadowLogs: readonly OrderflowSourceCompanionShadowSpec[];
  readonly requiredForStrategies: readonly string[];
  readonly optionalForStrategies: readonly string[];
  readonly adapter?: {
    readonly submitEvaluatedWave: (...args: any[]) => Promise<unknown>;
  } | null;
}

export declare const PRODUCTION_ORDERFLOW_SOURCE_REGISTRY: Readonly<
  Record<"mev-blocker" | "public-mempool" | "builder-state-stream" | "servo" | "mev-share", OrderflowSourceSpec>
>;
export function getEffectiveOrderflowSourceRegistry(): Readonly<Record<string, OrderflowSourceSpec>>;
export function withScopedOrderflowSourceExtensions<T>(
  extraSpecs: readonly (Partial<OrderflowSourceSpec> & { readonly id: string })[],
  fn: () => T,
): T;
export function parseExplicitOrderflowSources(raw: string): readonly string[];
export function resolveDefaultOptionalOrderflowSources(
  strategy?: string,
  options?: {
    readonly includeServo?: boolean;
    readonly includeMevShare?: boolean;
  },
): readonly string[];
export function resolveSelectedOptionalOrderflowSources(
  strategy?: string,
  options?: {
    readonly orderflowSources?: string | readonly string[];
    readonly enableServo?: boolean;
    readonly enableMevShare?: boolean;
  },
): readonly string[];
export function normalizeOwnerPrivateKey(value: unknown): string;
export function normalizeOrderflowCredentialValue(
  spec: OrderflowSourceSpec,
  value: unknown,
): string;
export function normalizeMevBlockerKey(value: unknown): string;
export function buildClientCredentialPayload(
  strategy?: string,
  secrets?: Readonly<Record<string, string | undefined>>,
  options?: {
    readonly confirmation?: string;
    readonly selectedOptionalSources?: readonly string[];
  },
): Record<string, string>;
export function validateReceivedLiveCredentials(
  value: unknown,
): { readonly owner: string } & Record<string, string>;
export function resolveEnabledOrderflowSourcesFromReceivedCredentials(
  strategy?: string,
  received?: Readonly<Record<string, unknown>>,
  options?: { readonly requestedOptionalSources?: readonly string[] },
): {
  readonly credentialFileRecord: Readonly<Record<string, string>>;
  readonly enabledOptionalSources: readonly string[];
};
export function resolveSupervisorOrderflowCredentials(
  strategy?: string,
  credentialValue?: Readonly<Record<string, unknown>>,
  enabledOptionalSources?: readonly string[],
): {
  readonly owner: string;
  readonly mevBlockerKey?: string;
  readonly credentialEnv: Readonly<Record<string, string>>;
};
export function redactOrderflowCredentials(
  line: string,
  options?: {
    readonly secret?: string;
    readonly endpoint?: string;
    readonly mevBlockerKey?: string;
    readonly credentialEnv?: Readonly<Record<string, string | undefined>>;
  },
): string;
export function resolveStrategyOrderflowSources(
  strategy?: string,
  options?: { readonly enabledOptionalSources?: readonly string[] },
): readonly string[];
export function resolveVictimShadowLogSpecs(): ReadonlyArray<{
  readonly file: string;
  readonly channel: string;
}>;
export function resolveAllowedRunShadowLogFiles(): readonly string[];

export function permitModeForLiveStrategy(strategy?: string): "standalone" | "backrun";
export function strategyRequiresMevBlockerKey(strategy?: string): boolean;
export function resolveStrategyPammOverlayMode(
  strategy?: string,
  requestedMode?: string,
): "off" | "shadow" | "live";
export function stripInheritedBackrunLiveAuthEnv(
  record: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined>;
export function buildStrategyLiveBackrunEnv(
  strategy: string,
  runDir: string,
  options?: {
    readonly pammOverlayMode?: string;
    readonly includeOffTrigger?: boolean;
    readonly enabledOptionalSources?: readonly string[];
    readonly disabledOrderflowSources?: readonly string[];
  },
): Record<string, string>;

export declare const PRODUCTION_EXECUTION_SETTINGS: Readonly<Record<string, string>>;
export declare const PRODUCTION_STARTUP_REVERT_FILTER: "0" | "1";
export declare const STARTUP_REVERT_FILTER_PURPOSE_EXEMPTIONS: Readonly<
  Record<"replay" | "single-block-diagnostic", Readonly<{ value: "0" | "1"; rationale: string }>>
>;
export declare function readSealedReleaseStartupRevertFilter(releaseDir: string): "0" | "1";
export declare function resolveStartupRevertFilterDefault(
  purpose: "live" | "acceptance" | "replay" | "single-block-diagnostic",
): "0" | "1";
export declare const PRODUCTION_STARTUP_PIPELINE_SETTINGS: Readonly<
  Record<string, string> & {
    readonly SEARCHER_STATE_STREAM_R2_LOCAL: "on";
    readonly SEARCHER_STATE_STREAM_R3A_LOCAL: "on";
    readonly SEARCHER_HOT_ENGINE_MODE: "phase1-bin";
    readonly SEARCHER_STATE_STREAM_OBSERVE_TITAN_STATS: "1";
    readonly SEARCHER_STATE_STREAM_ALLOW_ETHGAS: "0";
    readonly SEARCHER_BACKRUN_MAX_CYCLES: "10";
    readonly SEARCHER_STATE_STREAM_MAX_CYCLES: "5";
    readonly SEARCHER_MULTI_CYCLE_PACKING: "on";
  }
>;

export function buildSealedLiveSettings(
  overrides?: Readonly<Record<string, string>>,
): Readonly<Record<string, string>>;

export function buildSealedLiveRunConfig(input: {
  readonly releaseDir: string;
  readonly runDir: string;
  readonly wallet: string;
  readonly executor: string;
  readonly discoveryToBlock: number | string;
  readonly sqlInputPath: string;
  readonly sqlInputSha256: string;
  readonly familyEnv: Readonly<Record<string, string>>;
  readonly baseSettings?: Readonly<Record<string, string>>;
  readonly resumePrices?: string;
  readonly continuationDir?: string;
  readonly solverInputsPath?: string;
  readonly strategy?: string;
  readonly pammOverlayMode?: string;
  readonly enabledOptionalSources?: readonly string[];
  readonly disabledOrderflowSources?: readonly string[];
  readonly acceptanceGateMode?: "strict" | "advisory";
}): Record<string, string>;

export function buildKeylessDryRunBaseSettings(options?: {
  readonly botvmAddress?: string;
  readonly botvmOwner?: string;
  readonly codeOverride?: "0" | "1" | string;
  readonly profitMode?: "positive-ev" | "positive-gross-profit" | string;
  readonly wethInput?: string;
  readonly resumePrices?: "0" | "1" | string;
  readonly overrides?: Readonly<Record<string, string>>;
}): Readonly<Record<string, string>>;

export type HostSelectorAdmissionMode =
  | "sealed-live-pass"
  | "acceptance-all-adapted"
  | "replay-pinned-release"
  | "replay-explicit";

export interface HostSelectorScopeDescriptor {
  readonly hostKind: "live" | "dry-run" | "acceptance" | "replay" | "benchmark";
  readonly mode: HostSelectorAdmissionMode;
  readonly admitCandidateSelectors: boolean;
  readonly selectors: readonly string[];
  readonly scopeDigest: string;
}

export function resolveHostSelectorScope(input: {
  readonly hostKind: "live" | "dry-run" | "acceptance" | "replay" | "benchmark";
  readonly admitCandidateSelectors?: boolean;
  readonly activeSelectors: Iterable<string>;
  readonly pinnedReleaseSelectors?: Iterable<string> | null;
  readonly exactReproduction?: boolean;
}): HostSelectorScopeDescriptor;

export function parseDisabledSelectors(
  raw?: string | Iterable<string> | null,
): readonly string[];

export function resolveDisabledSelectorEnvOverrides(
  venuesRoot: string,
  disabledSelectors?: string | Iterable<string> | null,
): Readonly<Record<string, "0">>;

export interface PriorAcceptanceSourceDescriptor {
  readonly kind: "sealed-release" | "acceptance-root";
  readonly rootDir: string;
  readonly edgesDir: string;
  readonly receiptPath: string;
  readonly programBindingsDir: string;
  readonly tablesRoot: string;
  readonly tableAnchorBlock: number;
  readonly eligibleCount: number;
}

export function resolveBestPriorAcceptanceSource(input: {
  readonly venuesRoot: string;
  readonly acceptanceRoot?: string;
  readonly reuseAcceptanceFrom?: string;
  readonly manualLiveCurrent?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly disabledSelectors?: string | Iterable<string> | null;
  readonly allowCredit?: boolean;
}): PriorAcceptanceSourceDescriptor;

export interface SealedPackageFamilyActivationResult {
  readonly activeSelectors: readonly string[];
  readonly familyEnv: Readonly<Record<string, "0" | "1">>;
  readonly discoveryToBlock: number | null;
  readonly discoveryHash: string | null;
  readonly receipt: ProtocolAcceptanceReceipt | null;
  readonly readiness: {
    readonly passed: boolean;
    readonly enforcement: "enforce" | "advisory";
    readonly violations: readonly string[];
    readonly globalViolations: readonly string[];
    readonly familyViolations: readonly string[];
    readonly warnings: readonly string[];
    readonly allowedSelectors: readonly string[];
    readonly excludedBySelector: Readonly<Record<string, readonly string[]>>;
    readonly activeCount: number;
    readonly tableAnchorBlock: number;
    readonly ageBlocks: number;
  } | null;
  readonly excludedBySelector: Readonly<Record<string, readonly string[]>>;
  readonly acceptanceGateMode: "strict" | "advisory";
  readonly acceptanceWarnings: readonly string[];
}

export function resolveSealedPackageFamilyActivation(input: {
  readonly venuesRoot: string;
  readonly acceptanceRoot?: string;
  readonly receiptPath?: string;
  readonly currentHead?: number;
  readonly enforceLaunchReady?: boolean;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly disabledSelectors?: string | Iterable<string> | null;
  readonly allowCredit?: boolean;
  readonly listenerSrcRoot?: string;
  readonly requireCapabilityFingerprints?: boolean;
  readonly selectionMode?: "explicit" | "auto";
  readonly explicitSelectors?: readonly string[];
  readonly advisoryFullAcceptance?: boolean;
}): SealedPackageFamilyActivationResult;

export function verifySealedPackageAcceptedFamilies(input: {
  readonly releaseDir: string;
  readonly activationDoc: {
    readonly activeSelectors: readonly string[];
    readonly familyEnv: Readonly<Record<string, "0" | "1">>;
    readonly acceptanceGateMode?: "strict" | "advisory";
  };
  readonly currentHead: number;
  readonly listenerSrcRoot?: string;
  readonly requireCapabilityFingerprints?: boolean;
  readonly advisoryFullAcceptance?: boolean;
}): {
  readonly passed: boolean;
  readonly enforcement: "enforce" | "advisory";
  readonly violations: readonly string[];
  readonly globalViolations: readonly string[];
  readonly familyViolations: readonly string[];
  readonly warnings: readonly string[];
  readonly allowedSelectors: readonly string[];
  readonly excludedBySelector: Readonly<Record<string, readonly string[]>>;
  readonly activeCount: number;
  readonly tableAnchorBlock: number;
  readonly ageBlocks: number;
};

export function applyReplayStartupEnvFromPackage(input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly botvmAddress?: string;
  readonly botvmOwner?: string;
  readonly codeOverride?: string;
  readonly profitMode?: string;
  readonly wethInput?: string;
  readonly isPrefixReplay?: boolean;
  readonly maxHops?: number;
  readonly venuesRoot: string;
  readonly acceptanceRoot?: string;
  readonly releaseDir?: string | null;
  readonly exactReproduction?: boolean;
  readonly disabledSelectors?: string | Iterable<string> | null;
  readonly packageFamilyEnv?: Readonly<Record<string, string>>;
  readonly startupRevertFilter?: "0" | "1" | string;
}): SealedPackageFamilyActivationResult & { readonly pinnedFromReleaseActivation?: boolean };

export interface PreferredStartupPackageBinding {
  readonly tier: 1 | 2;
  readonly kind: "recent-dryrun" | "recent-live" | "acceptance-package";
  readonly label: string;
  readonly edgesDir: string;
  readonly continuationDir: string;
  readonly bindingsCacheFile: string | null;
  readonly topologyCacheFile: string | null;
  readonly familyEnv: Readonly<Record<string, "0" | "1">>;
  readonly activeFamilyCount: number;
  readonly startupRevertFilter: string;
  readonly discoveryToBlock: number | null;
  readonly baselineBlock: number;
  readonly headBlock: number;
}

export function resolvePreferredStartupPackageBinding(input: {
  readonly repoRoot?: string;
  readonly venuesRoot: string;
  readonly acceptanceRoot?: string;
  readonly anchorBlock: number;
  readonly strictCutoff?: boolean;
  readonly maxAgeBlocks?: number;
  readonly dryRunRunsRoot?: string | null;
  readonly liveRunsRoot?: string | null;
  readonly liveContinuationDir?: string | null;
}): PreferredStartupPackageBinding | null;

export function decodeContinuationEnvelope(filePath: string, verifyChecksum?: boolean): any;
export interface ContinuationJournalInspection {
  readonly status: "ready" | "needs-seed";
  readonly tip: {
    readonly number: number;
    readonly hash: string;
    readonly generation: number;
    readonly identity?: string;
  };
  readonly headSequence: number;
}
export function inspectLiveContinuationJournal(
  continuationDir: string,
  handoffTable?: {
    readonly raw: { readonly number: number; readonly hash: string };
    readonly price: { readonly number: number; readonly hash: string; readonly generation: number; readonly identity: string };
  } | null,
): ContinuationJournalInspection;
export function resolveContinuationPinnedDiscoveryToBlock(continuationDir: string): number | null;
export function seedBindingsCacheFromContinuation(
  continuationDir: string,
  destBindingsCache: string,
): void;
export function seedBindingsCacheFromPriorRunCaches(
  runsDir: string,
  destBindingsCache: string,
  runDirPrefix?: string,
): void;

export function seedStartupPackageBindingsAndCaches(input: {
  readonly acceptanceRoot?: string;
  readonly acceptanceInputs?: Partial<UnifiedAcceptanceRuntimeInputs> & {
    readonly layout?: AcceptanceLayout;
  };
  readonly targetStaticBindingsDir?: string;
  readonly destBindingsCache?: string;
  readonly destTopologyCache?: string;
  readonly continuationDir?: string;
  readonly priorRunsDir?: string;
  readonly extraBindingsCacheFile?: string | null;
  readonly extraTopologyCacheFile?: string | null;
}): { readonly destBindingsCache: string | null };
