export interface ReleaseProtocolAcceptanceResult {
  readonly reran: boolean;
  readonly work: {
    readonly tablesStale: boolean;
    readonly staleOrChangedSelectors: readonly string[];
  };
  readonly readiness: {
    readonly passed: boolean;
    readonly activeCount: number;
    readonly tableAnchorBlock: number;
    readonly ageBlocks: number;
  };
}

export function ensureReleaseProtocolAcceptance(input: {
  readonly venuesRoot?: string;
  readonly acceptanceRoot?: string;
  readonly currentHead: number;
  readonly refreshIntervalBlocks?: number;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly rpcUrl?: string;
  readonly rpcFile?: string;
  readonly seedExportDir?: string;
  readonly seedContinuationDir?: string;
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
    readonly work: {
      readonly tablesStale: boolean;
      readonly staleOrChangedSelectors: readonly string[];
    };
  }) => Promise<unknown>;
}): Promise<ReleaseProtocolAcceptanceResult>;
