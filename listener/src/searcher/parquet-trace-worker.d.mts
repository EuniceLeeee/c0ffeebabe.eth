export declare const GCS_SECRET_PLACEHOLDER: string;
export declare const WITNESS_TX_TABLE_PLACEHOLDER: string;
export declare const EXT_ADDR_TABLE_PLACEHOLDER: string;

export declare function injectGcsSecretIntoSql(sql: string, bearerToken?: string): string;

export declare function streamDuckDbJsonLines(
  bin: string,
  sql: string,
  onRow: (row: Record<string, any>) => void,
): Promise<void>;

export declare function runEdgesAndCensusTask(
  task: Record<string, any>,
  workerInit?: Record<string, any>,
): Promise<{ edges: any[]; census: Record<string, any> }>;

export declare function runFundingTask(
  task: Record<string, any>,
  workerInit?: Record<string, any>,
): Promise<{ rows: any[] }>;

export declare function runSqlRowsTask(
  task: Record<string, any>,
  workerInit?: Record<string, any>,
): Promise<{ rows: any[] }>;

export declare function runCustomJsMapTask(
  task: Record<string, any>,
  workerInit?: Record<string, any>,
): Promise<{ batchResult: any }>;

export declare function processClaimTraceRow(
  row: Record<string, any>,
  state: Record<string, any>,
): void;

export declare function runClaimInstancesAndCensusTask(
  task: Record<string, any>,
  workerInit?: Record<string, any>,
): Promise<{ observations: any[]; census: Record<string, any> }>;
