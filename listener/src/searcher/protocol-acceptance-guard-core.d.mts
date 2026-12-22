export declare const DEFAULT_PROTOCOL_ACCEPTANCE_ROOT: "/opt/mev-cloud/protocol-acceptance";
export declare const ACCEPTANCE_REFRESH_INTERVAL_BLOCKS: 14400;
export declare const ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS: 15600;
export declare const ACCEPTANCE_RECEIPT_FILENAME: "protocol-acceptance-receipt.json";
export declare const PRICING_HASH_SCHEMA_VERSION: 2;
export declare const ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT: 85;
export declare const CLAIM_ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT: 75;
export declare const ACCEPTANCE_GATE2_MIN_QUOTED_PCT: 85;
export declare const CLAIM_ACCEPTANCE_SCHEMA_VERSION: 2;
export declare const ACCEPTANCE_CAPABILITY_MANIFEST_VERSION: 1;

export interface AcceptanceLayout {
  readonly root: string;
  readonly edgesDir: string;
  readonly allSelectorCensusFile: string;
  readonly pricesDir: string;
  readonly exclusionsCacheFile: string;
  readonly programBindingsDir: string;
  readonly programBindingsCacheFile: string;
  readonly claimBindingsFile: string;
  readonly touchBindingsDir: string;
  readonly touchBindingsFile: string;
  readonly claimTouchBindingsFile: string;
  readonly priceMetaFile: string;
  readonly effectiveSnapshotFile: string;
  readonly effectiveReplayFile: string;
  readonly familyDigestsFile: string;
  readonly backrunReplayCacheFile: string;
  readonly witnessSourcesDir: string;
  readonly receiptFile: string;
}

export interface AdaptedSelectorFamilyInfo {
  readonly selector: string;
  readonly domain?: "swap" | "protocol" | "credit" | "claim";
  readonly familyDir: string;
  readonly enabled: boolean;
  readonly defaultEnabled: boolean;
  readonly envKey: string | null;
  readonly discoveryHash: string;
  readonly pricingHash: string;
  readonly semanticDigest: string;
  readonly programIds: readonly string[];
  readonly programFiles: readonly string[];
}

export interface ProgramAcceptanceRecord {
  readonly programId: string;
  readonly programKey: string;
  readonly programHash?: string;
  readonly quotedEdges: number;
  readonly backrunReplayOk: boolean;
  readonly standbyZeroHit?: boolean;
  readonly witnessTxHash: string | null;
  readonly preStateExactMatch: boolean;
  readonly postVictimBackrunOk: boolean;
  readonly failureReason?: string;
}

export interface FamilyAcceptanceMetrics {
  readonly selectorTxCount: number;
  readonly physicalExcludedTxCount: number;
  readonly crossFamilyExcludedTxCount?: number;
  readonly creditUnwindExcludedTxCount?: number;
  readonly validSelectorTxCount: number;
  readonly coveredTxCount: number;
  readonly fullyCoveredTxCount?: number;
  readonly txDiscoveryPct: number | null;
  readonly fullTxDiscoveryPct?: number | null;
  readonly discoveredEdges: number;
  readonly objectiveExcludedEdges: number;
  readonly effectiveQuotableEdges: number;
  readonly quotedEdges: number;
  readonly effectiveQuotedPct: number | null;
  readonly allProgramsVerified: boolean;
  readonly claimVerified?: boolean;
  readonly claimAcceptanceSchemaVersion?: number;
  readonly refreshCompletenessOk?: boolean;
  readonly depletedNoViableDepth?: boolean;
  readonly dormantZeroTx?: boolean;
}

export interface FamilyAcceptanceRecord {
  readonly selector: string;
  readonly status: "PASS" | "FAIL";
  readonly semanticDigest: string;
  readonly discoveryHash?: string;
  readonly pricingHash?: string;
  readonly pricingHashVersion?: number;
  readonly verifiedAtMs: number;
  readonly anchorBlock: number;
  readonly metrics: FamilyAcceptanceMetrics;
  readonly programs: readonly ProgramAcceptanceRecord[];
  readonly uncoveredTargets?: readonly { readonly target: string; readonly count: number }[];
  readonly failureReasons: readonly string[];
}

export interface TouchBindingsReceiptEntry {
  readonly path: string;
  readonly sha256: string;
  readonly sourceEdgesSha256: string;
  readonly rowCount: number;
  readonly boundEdgeCount: number;
}

export interface ClaimBindingsReceiptEntry {
  readonly path: string;
  readonly sha256: string;
  readonly sourceClaimsSha256: string;
  readonly boundClaimCount: number;
}

export interface ClaimTouchBindingsReceiptEntry {
  readonly path: string;
  readonly sha256: string;
  readonly sourceClaimsSha256: string;
  readonly sourceClaimBindingsSha256: string;
  readonly boundClaimCount: number;
  readonly quarantinedClaimCount: number;
}

export interface CapabilityVerificationRecord {
  readonly verifiedAt: string;
  readonly overallSha256: string;
  readonly changedCapabilities: readonly AcceptanceCapabilityName[];
  readonly verifiedTargets: readonly string[];
  readonly fullAcceptanceReran: boolean;
  readonly runId?: string;
}

export interface GlobalTouchIntegrityRecord {
  readonly gate4Required: boolean;
  readonly reportPresent: boolean;
  readonly engineVerified: boolean;
  readonly globalSingletonViolations: readonly string[];
  readonly rule43Status: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_EXECUTED";
  readonly rule43MissingCount: number;
  readonly rule43DuplicateCount: number;
  readonly rule43UnexpectedCount: number;
}

export interface ProtocolAcceptanceReceipt {
  readonly schemaVersion: 1;
  readonly tableAnchorBlock: number;
  readonly tableAnchorBlockHash: string;
  readonly tableUpdatedAtMs: number;
  readonly refreshIntervalBlocks: number;
  readonly touchBindings?: TouchBindingsReceiptEntry;
  readonly claimBindings?: ClaimBindingsReceiptEntry;
  readonly claimTouchBindings?: ClaimTouchBindingsReceiptEntry;
  readonly extraTables?: Readonly<
    Record<string, { readonly path: string; readonly sha256: string; readonly schemaVersion?: number }>
  >;
  readonly capabilityFingerprints?: AcceptanceCapabilityFingerprints;
  readonly capabilityVerification?: CapabilityVerificationRecord;
  readonly globalTouchIntegrity?: GlobalTouchIntegrityRecord;
  readonly families: Readonly<Record<string, FamilyAcceptanceRecord>>;
}

export function resolveAcceptanceLayout(acceptanceRoot?: string): AcceptanceLayout;
export function computeFamilyBundleSha256(selector: string, venuesRoot: string): string;
export function computeFamilyBundleSha256FromDir(familyDir: string): string;
export function computeFamilyDiscoveryHash(familyDir: string): string;
export function computeFamilyPricingHash(familyDir: string): string;
export function computeFamilySemanticDigest(familyDir: string): string;
export function computeIndependentProgramHash(
  familyDir: string,
  programFile: string,
  compiledProgramKey: string,
): string;
export function discoverAdaptedSelectorFamilies(
  venuesRoot: string,
  environment?: Readonly<Record<string, string | undefined>>,
): readonly AdaptedSelectorFamilyInfo[];
export function readAcceptanceReceipt(receiptPath: string): ProtocolAcceptanceReceipt | null;
export function writeAcceptanceReceiptAtomic(receiptPath: string, receipt: ProtocolAcceptanceReceipt): void;
export function diffAcceptanceWork(input: {
  readonly venuesRoot: string;
  readonly receipt: ProtocolAcceptanceReceipt | null;
  readonly currentHead: number;
  readonly refreshIntervalBlocks?: number;
  readonly onlyActive?: boolean;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly listenerSrcRoot?: string;
}): {
  readonly tablesStale: boolean;
  readonly staleOrChangedSelectors: readonly string[];
  readonly discoveryChangedSelectors: readonly string[];
  readonly pricingChangedSelectors: readonly string[];
  readonly capabilityFingerprints?: AcceptanceCapabilityFingerprints;
  readonly capabilityInvalidation?: AcceptanceInvalidationScope;
};
export type AcceptanceSelectionMode = "explicit" | "auto";
export type AcceptanceGateMode = "strict" | "advisory";

export function resolveAcceptanceGateMode(
  explicitMode?: string | null,
  environment?: Readonly<Record<string, string | undefined>>,
): AcceptanceGateMode;

export interface AcceptanceReleaseAdmissionResult {
  readonly passed: boolean;
  readonly selectionMode: AcceptanceSelectionMode;
  readonly receiptMissing: boolean;
  readonly violations: readonly string[];
  readonly globalViolations: readonly string[];
  readonly familyViolations: readonly string[];
  readonly warnings: readonly string[];
  readonly allowedSelectors: readonly string[];
  readonly excludedBySelector: Readonly<Record<string, readonly string[]>>;
  readonly activeCount: number;
  readonly tableAnchorBlock: number | null;
  readonly ageBlocks: number | null;
  readonly capabilityFingerprintsChecked: boolean;
  readonly changedCapabilities: readonly AcceptanceCapabilityName[];
}

export function evaluateAcceptanceReleaseAdmission(input: {
  readonly venuesRoot: string;
  readonly receiptPath: string;
  readonly currentHead: number;
  readonly maxAgeBlocks?: number;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly listenerSrcRoot?: string;
  readonly requireCapabilityFingerprints?: boolean;
  readonly selectionMode?: AcceptanceSelectionMode;
  readonly explicitSelectors?: readonly string[];
  readonly disabledSelectors?: readonly string[];
  readonly allowCredit?: boolean;
  readonly advisoryStaleness?: boolean;
}): AcceptanceReleaseAdmissionResult;

export function assertProtocolAcceptanceLaunchReady(input: {
  readonly venuesRoot: string;
  readonly receiptPath: string;
  readonly currentHead: number;
  readonly maxAgeBlocks?: number;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** "advisory" (dry-run only) reports violations instead of throwing. */
  readonly enforcement?: AcceptanceEnforcement;
  readonly listenerSrcRoot?: string;
  readonly requireCapabilityFingerprints?: boolean;
  readonly selectionMode?: AcceptanceSelectionMode;
  readonly explicitSelectors?: readonly string[];
  readonly disabledSelectors?: readonly string[];
  readonly allowCredit?: boolean;
  readonly advisoryStaleness?: boolean;
}): {
  readonly passed: boolean;
  readonly enforcement: AcceptanceEnforcement;
  readonly selectionMode: AcceptanceSelectionMode;
  readonly violations: readonly string[];
  readonly globalViolations: readonly string[];
  readonly familyViolations: readonly string[];
  readonly warnings: readonly string[];
  readonly allowedSelectors: readonly string[];
  readonly excludedBySelector: Readonly<Record<string, readonly string[]>>;
  readonly activeCount: number;
  readonly tableAnchorBlock: number;
  readonly ageBlocks: number;
  readonly capabilityFingerprintsChecked: boolean;
  readonly changedCapabilities: readonly AcceptanceCapabilityName[];
};

export function stampReceiptCapabilityFingerprints(
  receiptPath: string,
  capabilityFingerprints: AcceptanceCapabilityFingerprints,
  verificationMeta?: {
    readonly verifiedAt?: string;
    readonly changedCapabilities?: readonly AcceptanceCapabilityName[];
    readonly verifiedTargets?: readonly string[];
    readonly fullAcceptanceReran?: boolean;
  },
): ProtocolAcceptanceReceipt;
export type AcceptanceEnforcement = "enforce" | "advisory";

export interface UnifiedAcceptanceRuntimeInputs {
  readonly layout: AcceptanceLayout;
  readonly receiptPath: string;
  readonly tableAnchorBlock: number;
  readonly tableAnchorBlockHash: string;
  readonly ageBlocks: number;
  readonly enforcement: AcceptanceEnforcement;
  readonly acceptanceViolations: readonly string[];
  readonly sqlInputPath: string;
  readonly sqlInputSha256: string;
  readonly programBindingsDir: string;
  readonly programBindingsCacheFile: string;
  readonly touchBindingsPath?: string;
  readonly touchBindingsSha256?: string;
  readonly claimBindingsPath?: string;
  readonly claimBindingsSha256?: string;
  readonly claimTouchBindingsPath?: string;
  readonly claimTouchBindingsSha256?: string;
  readonly familyEnv: Readonly<Record<string, "0" | "1">>;
  readonly activeSelectors: readonly string[];
  readonly creditSelectors: readonly string[];
  readonly claimSelectors: readonly string[];
  readonly disabledSelectors: readonly string[];
  readonly infraSelectors: readonly string[];
  readonly activeProgramsBySelector?: Readonly<Record<string, readonly string[]>>;
  readonly standbyProgramsBySelector?: Readonly<Record<string, readonly string[]>>;
}

export function resolveUnifiedAcceptanceRuntimeInputs(input: {
  readonly venuesRoot: string;
  readonly acceptanceRoot?: string;
  readonly currentHead?: number;
  readonly maxAgeBlocks?: number;
  /** "advisory" (dry-run only): every adapted conversion/credit family runs regardless of receipt. */
  readonly enforcement?: AcceptanceEnforcement;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}): UnifiedAcceptanceRuntimeInputs;

export type AcceptanceCapabilityName =
  | "compiler"
  | "optimizationPolicy"
  | "lowering"
  | "settlement"
  | "sizing"
  | "touch"
  | "pricing"
  | "evidence";

export type AcceptanceInvalidatedGate =
  | "gate2-pricing"
  | "gate3-execution"
  | "gate4-touch"
  | "execution-parity"
  | "lowering-parity"
  | "settlement-parity"
  | "sizing-parity"
  | "evidence-parity";

export interface AcceptanceCapabilityFingerprints {
  readonly schemaVersion: 1;
  readonly capabilities: Readonly<Record<AcceptanceCapabilityName, string>>;
  readonly fileCounts: Readonly<Record<AcceptanceCapabilityName, number>>;
  readonly trackedFiles: Readonly<Record<AcceptanceCapabilityName, readonly string[]>>;
  readonly overallSha256: string;
}

export interface AcceptanceInvalidationScope {
  readonly coldStart: boolean;
  readonly changedCapabilities: readonly AcceptanceCapabilityName[];
  readonly invalidatedGates: readonly AcceptanceInvalidatedGate[];
  readonly recommendedTestTargets: readonly string[];
  readonly requiresFullFamilyReacceptance: boolean;
}

export function computeAcceptanceCapabilityFingerprints(
  listenerSrcRoot?: string,
): AcceptanceCapabilityFingerprints;
export function mergeVerifiedCapabilityFingerprints(
  previousFingerprints: AcceptanceCapabilityFingerprints | null | undefined,
  currentFingerprints: AcceptanceCapabilityFingerprints,
  verifiedCapabilities: readonly AcceptanceCapabilityName[],
): AcceptanceCapabilityFingerprints;

export function classifyAcceptanceInvalidationScope(
  prevFingerprints: AcceptanceCapabilityFingerprints | null | undefined,
  nextFingerprints: AcceptanceCapabilityFingerprints,
): AcceptanceInvalidationScope;

export declare const REQUIRED_FOUNDATION_GATE_TEST_FILES: readonly string[];
export declare const REQUIRED_FOUNDATION_GATE_ANCHORS: readonly {
  readonly group: string;
  readonly pattern: RegExp;
}[];

export interface FoundationGateRunVerification {
  readonly ok: boolean;
  readonly totalTests: number;
  readonly passedTests: number;
  readonly failedTests: number;
  readonly skippedTests: number;
  readonly cancelledTests: number;
  readonly passingTitleCount: number;
  readonly errors: readonly string[];
}

export function verifyRequiredFoundationGateRun(input: {
  readonly foundationScriptCommand: string;
  readonly listenerDir?: string;
  readonly exitStatus: number | null;
  readonly stdout: string;
  readonly stderr?: string;
  readonly requiredFiles?: readonly string[];
  readonly requiredAnchors?: readonly { readonly group: string; readonly pattern: RegExp }[];
}): FoundationGateRunVerification;
