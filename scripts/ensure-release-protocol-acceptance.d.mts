import type {
  AcceptanceCapabilityFingerprints,
  AcceptanceCapabilityName,
  AcceptanceInvalidatedGate,
  AcceptanceInvalidationScope,
  AcceptanceSelectionMode,
} from "../listener/src/searcher/protocol-acceptance-guard-core.mjs";

export interface ReleaseAcceptanceWorkSummary {
  readonly tablesStale: boolean;
  readonly staleOrChangedSelectors: readonly string[];
  readonly discoveryChangedSelectors: readonly string[];
  readonly pricingChangedSelectors: readonly string[];
  readonly capabilityFingerprints?: AcceptanceCapabilityFingerprints;
  readonly capabilityInvalidation?: AcceptanceInvalidationScope;
}

export interface ReleaseProtocolAcceptanceResult {
  readonly reran: boolean;
  readonly capabilityVerified: boolean;
  readonly verifiedCapabilityTargets: readonly string[];
  readonly work: ReleaseAcceptanceWorkSummary;
  readonly readiness: {
    readonly passed: boolean;
    readonly selectionMode: AcceptanceSelectionMode;
    readonly violations: readonly string[];
    readonly globalViolations: readonly string[];
    readonly familyViolations: readonly string[];
    readonly allowedSelectors: readonly string[];
    readonly excludedBySelector: Readonly<Record<string, readonly string[]>>;
    readonly activeCount: number;
    readonly tableAnchorBlock: number;
    readonly ageBlocks: number;
    readonly capabilityFingerprintsChecked: boolean;
    readonly changedCapabilities: readonly AcceptanceCapabilityName[];
  };
}

export function ensureReleaseProtocolAcceptance(input: {
  readonly venuesRoot?: string;
  readonly listenerSrcRoot?: string;
  readonly acceptanceRoot?: string;
  readonly currentHead: number;
  readonly refreshIntervalBlocks?: number;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly rpcUrl?: string;
  readonly rpcFile?: string;
  readonly seedExportDir?: string;
  readonly seedContinuationDir?: string;
  readonly requireCapabilityFingerprints?: boolean;
  readonly selectionMode?: AcceptanceSelectionMode;
  readonly explicitSelectors?: readonly string[];
  readonly disabledSelectors?: readonly string[];
  readonly allowCredit?: boolean;
  readonly runAcceptance?: (args: {
    readonly venuesRoot: string;
    readonly acceptanceRoot: string;
    readonly currentHead: number;
    readonly forceRefreshTables: boolean;
    readonly rpcUrl?: string;
    readonly rpcFile?: string;
    readonly seedExportDir?: string;
    readonly seedContinuationDir?: string;
    readonly environment: Readonly<Record<string, string | undefined>>;
    readonly work: ReleaseAcceptanceWorkSummary;
    readonly acceptanceRunId?: string;
  }) => Promise<unknown>;
  readonly runCapabilityChecks?: (args: {
    readonly changedCapabilities: readonly AcceptanceCapabilityName[];
    readonly invalidatedGates: readonly AcceptanceInvalidatedGate[];
    readonly recommendedTestTargets: readonly string[];
    readonly work: ReleaseAcceptanceWorkSummary;
    readonly environment: Readonly<Record<string, string | undefined>>;
  }) => Promise<unknown>;
}): Promise<ReleaseProtocolAcceptanceResult>;
