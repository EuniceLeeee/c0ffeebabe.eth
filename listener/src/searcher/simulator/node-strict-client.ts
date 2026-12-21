import { buildNodeProgramQuote, isCanonicalNodeRuntimeCall, type NodeObservation } from "./node-program-quote.js";
import { keccak256, randomBytes } from "ethers";
import { postJsonRpc, StateCallAbortedError } from "../../shared/state/state-backend.js";
import { RevmFatalError, RevmStrictError, type DaemonResponse, type RevmRequestControl,
  type StrictSimulateRequest, type ExecutorRuntimeCode } from "../revm-sim-client.js";
import { RethTransportScheduler, type RethTransportLoad, type RethTransportAttempt,
  type RethTransportRetryState } from "../reth-transport-scheduler.js";
import { isRpcThrottleError, isRpcQuotaExhaustedError } from "../rpc-throttle-guard.js";
import { assertCallTrace, successfulTraceLogs, traceNodeTopLevel, nodeNestedHalt } from "./node-trace-simulation.js";
import { NodeInputFunding, createNodeFundingCache, type NodeFundingCache, type NodeFundingProof, type NodeTracePolicy } from "./node-input-funding.js";
import { createNodeSimulateV1Rpc, nodeSimulateV1Environment, simulateNodeProgramV1, simulateNodeTopLevelV1, simulateNodeTopLevelV1Batch } from "./node-simulate-v1.js";
import { CREDIT_BATCH_MAX_ITEMS, partitionCreditBatchItems } from "./credit-batch-probe.js";

const hex = (n: bigint | number) => `0x${n.toString(16)}`;
const hash = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v);
const addr = (v: string) => { if (!/^0x[0-9a-f]{40}$/i.test(v)) throw new RevmStrictError("validation", "invalid node address"); return v.toLowerCase(); };
const delay = async (ms: number, signal: AbortSignal) => {
  const { setTimeout } = await import("node:timers/promises");
  await setTimeout(Math.max(0, ms), undefined, { signal });
};
interface SourceRead {
  readonly controller: AbortController;
  readonly promise: Promise<unknown>;
  waiters: number;
}
type TopLevelV1Receipt = {
  before: bigint[];
  after: bigint[];
  output: string;
  gasUsed: bigint;
  logs: { address: string; topics: string[]; data: string }[];
  failure?: { index: number; nestedHalt: string | null };
};
interface PendingTopLevelV1Item {
  readonly rpcUrl: string;
  readonly blockHex: string;
  readonly header: any;
  readonly from: string;
  readonly origin: string;
  readonly calls: readonly { readonly to: string; readonly data: string }[];
  readonly observations: readonly NodeObservation[];
  readonly overrides: Record<string, any>;
  readonly expectedBefore?: readonly { readonly index: number; readonly balance: bigint }[];
  readonly standaloneInput: Parameters<typeof simulateNodeTopLevelV1>[0];
  readonly signal: AbortSignal;
  settled: boolean;
  resolve: (receipt: TopLevelV1Receipt) => void;
  reject: (error: unknown) => void;
  detachAbort: () => void;
}

/**
 * Opt-in process-wide cache for immutable source-pinned metadata shared across
 * live `NodeStrictClient` instances (`chainId` per RPC URL, verified block header
 * keyed by `rpcUrl + blockHash`, and EIP-7702-safe contract bytecode keyed by
 * `rpcUrl + blockHash + address`).
 */
export class NodeStrictSharedCache {
  private readonly chainIds = new Map<string, Promise<bigint>>();
  private readonly headers = new Map<string, Promise<any>>();
  private readonly codes = new Map<string, Promise<string>>();
  private readonly maxHeaders: number;
  private readonly maxCodes: number;

  constructor(options?: { readonly maxHeaders?: number; readonly maxCodes?: number }) {
    this.maxHeaders = options?.maxHeaders ?? 64;
    this.maxCodes = options?.maxCodes ?? 16_384;
  }

  seedHeader(
    rpcUrl: string,
    header: {
      readonly number: number | bigint | string;
      readonly hash: string;
      readonly parentHash: string;
      readonly stateRoot: string;
      readonly timestamp: number | bigint | string;
      readonly gasLimit: number | bigint | string;
      readonly baseFeePerGas?: number | bigint | string | null;
      readonly chainId?: number | bigint;
    },
  ): void {
    if (!hash(header.hash) || !hash(header.parentHash) || !hash(header.stateRoot)) return;
    const toHex = (value: number | bigint | string): string =>
      typeof value === "string" ? value : hex(typeof value === "bigint" ? value : BigInt(value));
    const normalized = {
      number: toHex(header.number),
      hash: header.hash.toLowerCase(),
      parentHash: header.parentHash.toLowerCase(),
      stateRoot: header.stateRoot.toLowerCase(),
      timestamp: toHex(header.timestamp),
      gasLimit: toHex(header.gasLimit),
      ...(header.baseFeePerGas !== undefined
        ? { baseFeePerGas: header.baseFeePerGas === null ? null : toHex(header.baseFeePerGas) }
        : {}),
    };
    const key = `${rpcUrl}|${normalized.hash}`;
    this.setBounded(this.headers, key, Promise.resolve(normalized), this.maxHeaders);
    if (header.chainId !== undefined && !this.chainIds.has(rpcUrl)) {
      this.chainIds.set(rpcUrl, Promise.resolve(BigInt(header.chainId)));
    }
  }

  getOrLoadChainId(rpcUrl: string, load: () => Promise<bigint>): Promise<bigint> {
    const existing = this.chainIds.get(rpcUrl);
    if (existing) return existing;
    const pending = load().catch((err) => {
      if (this.chainIds.get(rpcUrl) === pending) this.chainIds.delete(rpcUrl);
      throw err;
    });
    this.chainIds.set(rpcUrl, pending);
    return pending;
  }

  getOrLoadHeader(rpcUrl: string, blockHash: string, load: () => Promise<any>): Promise<any> {
    const key = `${rpcUrl}|${blockHash.toLowerCase()}`;
    const existing = this.headers.get(key);
    if (existing) return existing;
    const pending = load().catch((err) => {
      if (this.headers.get(key) === pending) this.headers.delete(key);
      throw err;
    });
    this.setBounded(this.headers, key, pending, this.maxHeaders);
    return pending;
  }

  getOrLoadCode(rpcUrl: string, blockHash: string, address: string, load: () => Promise<string>): Promise<string> {
    const key = `${rpcUrl}|${blockHash.toLowerCase()}|${address.toLowerCase()}`;
    const existing = this.codes.get(key);
    if (existing) return existing;
    const pending = load().catch((err) => {
      if (this.codes.get(key) === pending) this.codes.delete(key);
      throw err;
    });
    this.setBounded(this.codes, key, pending, this.maxCodes);
    return pending;
  }

  private setBounded<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
    map.delete(key);
    map.set(key, value);
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
}

/** Compatibility at the existing strict request/receipt boundary. This class
 * never starts a process or calls a local EVM. All work, including input funding,
 * executes on the configured node and carries the exact source block hash.
 */
export class NodeStrictClient {
  private readonly abort = new AbortController();
  private readonly pending = new Set<Promise<DaemonResponse>>();
  private readonly sourceReads = new Map<string, SourceRead>();
  private readonly pendingReads = new Set<Promise<unknown>>();
  private binding?: string;
  private header?: any;
  private readonly fundingCache: NodeFundingCache;
  private readonly scheduler: Pick<RethTransportScheduler, "run">;
  private readonly code = new Map<string, string>();
  private readonly fundingProofs = new Map<string, NodeFundingProof>();
  private readonly tracePolicy: NodeTracePolicy;
  private verifiedExecutorCode?: ExecutorRuntimeCode;
  private accessListZeroGasPriceRejected = false;
  private canonicalCheckEpoch = 0;
  private readonly defaultRecorder = `0x${keccak256(randomBytes(32)).slice(-40)}`;
  private readonly defaultObserver = `0x${keccak256(randomBytes(32)).slice(-40)}`;
  private readonly defaultSender = `0x${keccak256(randomBytes(32)).slice(-40)}`;
  private readonly pendingTopLevelV1: PendingTopLevelV1Item[] = [];
  private topLevelV1FlushTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly options: {
    timeoutMs: number;
    scheduler?: Pick<RethTransportScheduler, "run">;
    lane?: "exact" | "discovery";
    fundingCache?: NodeFundingCache;
    /** Explicit production executor only; arbitrary contract actors aren't
     * replaced by an impersonation trampoline. */
    executor?: string;
    executorRuntimeCode?: ExecutorRuntimeCode;
    allowExecutorCodeOverride?: boolean;
    simulationMethod?: "debug_traceCall" | "eth_simulateV1";
    /** Forbid physical trace RPCs, including funding and failure fallbacks.
     * Unsupported observations remain incomplete; they are never reverts. */
    tracePolicy?: NodeTracePolicy;
    /** When true, coalesce concurrent direct top-level V1 probes into isolated CreditBatchProbe eth_simulateV1 calls. */
    batchTopLevelV1?: boolean;
    /** Optional process-wide immutable cache shared across live block passes. */
    sharedCache?: NodeStrictSharedCache;
    /** Optional in-process JSON-RPC transport (used by Rule 4.3 & offline fixtures). */
    rpcSend?: (method: string, params: readonly unknown[], signal?: AbortSignal) => Promise<unknown>;
    /** Skip redundant per-call eth_getBlockByNumber canonical fences on immutable finalized blocks (offline Acceptance). */
    skipCanonicalFence?: boolean;
  }) {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) throw new Error("invalid node simulation timeout");
    if (options.simulationMethod !== undefined && !["debug_traceCall", "eth_simulateV1"].includes(options.simulationMethod))
      throw new Error("invalid node simulation method");
    this.tracePolicy = options.tracePolicy ?? "allow";
    if (this.tracePolicy !== "allow" && this.tracePolicy !== "forbid") throw new Error("invalid node trace policy");
    this.scheduler = options.scheduler ?? new RethTransportScheduler({ capacity: 1, producerReserved: 1 });
    this.fundingCache = options.fundingCache ?? createNodeFundingCache();
  }
  get isTerminal() { return this.abort.signal.aborted; }
  async closeAndDrain() {
    this.abort.abort(new Error("node simulation closed"));
    if (this.topLevelV1FlushTimer !== null) {
      clearTimeout(this.topLevelV1FlushTimer);
      this.topLevelV1FlushTimer = null;
    }
    const queued = this.pendingTopLevelV1.splice(0, this.pendingTopLevelV1.length);
    for (const item of queued) {
      if (!item.settled) {
        item.settled = true;
        item.detachAbort();
        item.reject(this.abort.signal.reason);
      }
    }
    await Promise.allSettled([...this.pending, ...this.pendingReads]);
  }
  strictSimulate(input: StrictSimulateRequest, control?: RevmRequestControl): Promise<DaemonResponse> {
    const request = JSON.parse(JSON.stringify(input)) as StrictSimulateRequest;
    const task = this.execute(request, control); this.pending.add(task);
    void task.finally(() => this.pending.delete(task)).catch(() => {}); return task;
  }
  private async execute(req: StrictSimulateRequest, control?: RevmRequestControl): Promise<DaemonResponse> {
    const started = performance.now(), pin = req.sourcePin;
    if (!pin || !hash(pin.blockHash) || !Number.isSafeInteger(pin.chainId) || !req.rpcUrl ||
        !Number.isSafeInteger(req.blockNumber)) throw new RevmStrictError("validation", "node simulation requires pinned source");
    const binding = JSON.stringify([req.rpcUrl, req.blockNumber, pin]);
    if (this.binding && this.binding !== binding) throw new RevmFatalError({ kind: "source-fault" });
    this.binding = binding;
    const remaining = Math.min(this.options.timeoutMs, (control?.deadlineAtMs ?? Infinity) - Date.now());
    if (remaining <= 0) throw new StateCallAbortedError("node simulation deadline", "deadline");
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new StateCallAbortedError("node simulation deadline", "deadline")), remaining);
    const signal = AbortSignal.any([this.abort.signal, deadline.signal, ...(control?.signal ? [control.signal] : [])]);
    const block = { blockHash: pin.blockHash, requireCanonical: true };
    const blockHex = hex(req.blockNumber);
    const skipCanonicalFence =
      this.options.skipCanonicalFence ?? process.env.SEARCHER_ACCEPTANCE_SKIP_CANONICAL_FENCE === "1";
    const canonicalBlockRpc = (callerSignal: AbortSignal) => (method: string, params: readonly unknown[]) => {
      if (method === "eth_getBlockByNumber" && params.length === 2 && params[0] === blockHex && params[1] === false) {
        if (skipCanonicalFence && this.header) {
          return Promise.resolve(this.header);
        }
        const epoch = this.canonicalCheckEpoch;
        return this.sourceRead(`canonical:${epoch}`, callerSignal, async (sharedSignal) => {
          try {
            return await this.rpc(req.rpcUrl!, method, params, sharedSignal);
          } finally {
            if (this.canonicalCheckEpoch === epoch) this.canonicalCheckEpoch++;
          }
        });
      }
      return this.rpc(req.rpcUrl!, method, params, callerSignal);
    };
    const rawRpc = canonicalBlockRpc(signal);
    try {
      signal.throwIfAborted();
      const sharedCache = this.options.sharedCache;
      let h = this.header;
      if (!h) {
        h = await this.sourceRead("header", signal, async readSignal => {
          const loadHeader = () => this.rpc(req.rpcUrl!, "eth_getBlockByHash", [pin.blockHash, false], readSignal);
          const loadChain = async () => BigInt(await this.rpc(req.rpcUrl!, "eth_chainId", [], readSignal));
          const results = await Promise.allSettled([
            sharedCache ? sharedCache.getOrLoadHeader(req.rpcUrl!, pin.blockHash, loadHeader) : loadHeader(),
            sharedCache ? sharedCache.getOrLoadChainId(req.rpcUrl!, loadChain) : loadChain(),
          ]);
          const failure = results.find(result => result.status === "rejected");
          if (failure?.status === "rejected") throw failure.reason;
          const [loaded, chain] = results.map(result => (result as PromiseFulfilledResult<any>).value);
          if (!loaded || loaded.hash?.toLowerCase() !== pin.blockHash.toLowerCase() || Number(BigInt(loaded.number)) !== req.blockNumber ||
              Number(chain) !== pin.chainId || !hash(loaded.stateRoot) || !hash(loaded.parentHash) ||
              pin.stateRoot && loaded.stateRoot.toLowerCase() !== pin.stateRoot.toLowerCase()) throw new RevmFatalError({ kind: "source-fault" });
          readSignal.throwIfAborted();
          return this.header = loaded;
        });
      }
      const sourceAttestation = { kind: "node-attested" as const, blockNumber: req.blockNumber,
        chainId: pin.chainId, blockHash: h.hash.toLowerCase(), parentHash: h.parentHash.toLowerCase(), stateRoot: h.stateRoot.toLowerCase() };
      const v1 = this.options.simulationMethod === "eth_simulateV1";
      const rpc = v1 ? createNodeSimulateV1Rpc(rawRpc, h, this.tracePolicy) : rawRpc;
      const executionObservation = v1 ? { executionObservation: nodeSimulateV1Environment(h) } : {};
      const codeAt = async (a: string, reuse = true): Promise<string> => {
        const cached = reuse ? this.code.get(a) : undefined;
        if (cached !== undefined) return cached;
        const read = async (readSignal: AbortSignal): Promise<string> => {
          const loadCode = async (): Promise<string> => {
            const v = await this.rpc(req.rpcUrl!, "eth_getCode", [a, block], readSignal);
            if (typeof v !== "string" || !/^0x(?:[a-f0-9]{2})*$/i.test(v)) throw new Error("invalid node code");
            return v;
          };
          const v = sharedCache && reuse
            ? await sharedCache.getOrLoadCode(req.rpcUrl!, pin.blockHash, a, loadCode)
            : await loadCode();
          readSignal.throwIfAborted();
          if (reuse) this.code.set(a, v);
          return v;
        };
        return reuse ? this.sourceRead(`code:${a}`, signal, read) : read(signal);
      };
      const requestedCode = req.trialPrefix?.executorRuntimeCode ?? req.executorRuntimeCode;
      const configuredCode = this.options.executorRuntimeCode ?? requestedCode;
      // Snapshot primitive values: callers may reuse or mutate their option
      // object, but a cache hit must bind the exact code AND its expected hash.
      const executorCode = configuredCode && { code: configuredCode.code, keccak256: configuredCode.keccak256 };
      const executor = addr(this.options.executor ?? req.trialPrefix?.executor ?? req.to);
      if (requestedCode && (requestedCode.keccak256 !== executorCode?.keccak256 ||
          addr(req.trialPrefix?.executor ?? req.to) !== executor)) throw new RevmStrictError("validation", "node executor capability mismatch");
      const proofCode = requestedCode ?? (this.options.allowExecutorCodeOverride && req.callerMode === "impersonated-call-frame" ? executorCode : undefined);
      const proof = proofCode ? { counterfactualExecutorCode: { address: executor, keccak256: proofCode.keccak256 } } : {};
      if (executorCode && (executorCode.code !== this.verifiedExecutorCode?.code ||
          executorCode.keccak256 !== this.verifiedExecutorCode?.keccak256)) {
        if (keccak256(executorCode.code) !== executorCode.keccak256) throw new RevmStrictError("validation", "node executor hash mismatch");
        this.verifiedExecutorCode = executorCode;
      }
      // Code capability is verified at this exact state before funding or any
      // execution. A startup/latest code snapshot never substitutes history.
      const codeOverrides: Record<string, { code: string }> = {};
      if (executorCode && (req.callerMode === "impersonated-call-frame" || requestedCode)) {
        const onChain = await codeAt(executor);
        if (onChain.toLowerCase() !== executorCode.code.toLowerCase()) {
          if (!this.options.allowExecutorCodeOverride) throw new RevmStrictError("validation", "node executor code differs at source");
          codeOverrides[executor] = { code: executorCode.code };
        }
      }
      const empty = { tokenDeltas: [], nativeDeltas: [], totalSupplyDeltas: [], logs: [] };
      const deals = req.trialPrefix ? [{ token: req.trialPrefix.inputToken, to: req.trialPrefix.executor, amount: req.trialPrefix.inputAmount }] : req.tokenDeals ?? [];
      if (!v1 && this.tracePolicy === "forbid" && !req.inputStateOnly &&
          (req.observeLogs || req.callerMode !== "impersonated-call-frame" ||
           addr(req.from) !== addr(req.to) || !isCanonicalNodeRuntimeCall(req.data)))
        throw new RevmStrictError("observation", "node trace-free eth_call requires a canonical executor program without logs");
      for (let attempt = 0; ; attempt++) {
        const funder = new NodeInputFunding(rpc, block, this.fundingCache, this.fundingProofs,
          (key, prove) => this.sourceRead(`funding:${key}`, signal, async readSignal => {
            const raw = canonicalBlockRpc(readSignal);
            // N access-list/storage observations only nominate slots. All proof
            // reads and isolated writes run through the same V1 N+1 environment
            // as the execution; its mapper never relabels N access data as proof.
            const result = await prove(v1 ? createNodeSimulateV1Rpc(raw, h, this.tracePolicy) : raw, raw);
            readSignal.throwIfAborted();
            this.fundingProofs.set(key, result);
            return result;
          }), this.tracePolicy, rawRpc);
        const prepared = await funder.prepare(deals);
        signal.throwIfAborted();
        if (req.inputStateOnly) return { ok: true, latencyMs: performance.now() - started, sourceAttestation, ...executionObservation,
          strict: { ...proof, ...empty, executionGasUsed: "0", outcome: { kind: "InputPrepared", stateOverrides: prepared.overrides } } };
        if (req.stateRead) throw new RevmStrictError("validation", "node prefix storage/code observation unavailable");
        const from = addr(req.from), to = addr(req.to), origin = addr(req.callerMode === "impersonated-call-frame" ? req.transactionOrigin! : req.from);
        const originCode = await codeAt(origin);
        if (originCode !== "0x" && !/^0xef0100[0-9a-f]{40}$/i.test(originCode)) throw new RevmStrictError("validation", "node origin must be EOA or EIP-7702 authority");
        const calls = [...(req.trialPrefix ? [{ from: req.trialPrefix.executor, to: req.trialPrefix.executor, calldata: req.trialPrefix.calldata }] : []), ...(req.preCalls ?? [])];
        if (calls.some(c => addr(c.from) !== from)) throw new RevmStrictError("validation", "node prefix caller differs from observed frame");
        const plan = [...calls.map(c => ({ to: addr(c.to), data: c.calldata })), { to, data: req.data }];
        const observations: NodeObservation[] = [
          ...(req.observeTokenBalances ?? []).map(x => ({ kind: "token" as const, token: addr(x.token), account: addr(x.account) })),
          ...(req.observeNativeBalances ?? []).map(account => ({ kind: "native" as const, account: addr(account) })),
          ...(req.observeTotalSupply ?? []).map(token => ({ kind: "supply" as const, token: addr(token) })),
        ];
        for (const funded of prepared.expected) if (!observations.some(o => o.kind === "token" && o.token === funded.token && o.account === funded.account))
          observations.push({ kind: "token", token: funded.token, account: funded.account });
        const expectedBefore = req.trialPrefix ? undefined : prepared.expected.map(funded => ({
          index: observations.findIndex(o => o.kind === "token" && o.token === funded.token && o.account === funded.account),
          balance: funded.balance,
        }));
        const gas = req.executionGasLimit ?? req.gasLimit ?? 0x1000000;
        const overrides: Record<string, any> = { ...prepared.overrides, ...codeOverrides };
        if (req.nativeBalanceWei !== undefined) overrides[from] = { ...overrides[from], balance: hex(BigInt(req.nativeBalanceWei)) };
        const invalidateReusedBindings = (): boolean => {
          if (attempt > 0) return false;
          const reused = prepared.expected.filter(f => f.reusedBinding);
          if (reused.length === 0) return false;
          for (const funded of reused) {
            const key = `${funded.token}:${funded.account}`;
            if (funded.reusedBinding && this.fundingCache.bindings?.get(key) === funded.reusedBinding) {
              this.fundingCache.bindings?.delete(key);
            }
            if (this.fundingCache.slots.get(key) === funded.slot) {
              this.fundingCache.slots.delete(key);
            }
            const curProof = this.fundingProofs.get(key);
            if (funded.reusedBinding && curProof?.reusedBinding === funded.reusedBinding) {
              this.fundingProofs.delete(key);
            }
          }
          return true;
        };
        const verifyReusedBalancesUnderOverrides = async (): Promise<void> => {
          const reused = prepared.expected.filter(f => f.reusedBinding);
          if (attempt > 0 || reused.length === 0) return;
          for (const funded of reused) {
            const data = "0x70a08231" + funded.account.slice(2).padStart(64, "0");
            const call = { to: funded.token, data, gas: "0x30d40", ...(this.tracePolicy === "forbid" ? { gasPrice: "0x0" } : {}) };
            let rawBal: unknown;
            try {
              rawBal = await rpc("eth_call", [call, block, prepared.overrides]);
            } catch (callErr) {
              if (callErr instanceof Error && "code" in callErr && callErr.code === 3) {
                throw new RevmStrictError("observation", "node funded balance differs for execution caller");
              }
              throw callErr;
            }
            if (typeof rawBal !== "string" || !/^0x[0-9a-f]{64}$/i.test(rawBal) || BigInt(rawBal) !== funded.balance) {
              throw new RevmStrictError("observation", "node funded balance differs for execution caller");
            }
          }
        };
        let receipt: { before: bigint[]; after: bigint[]; output: string; gasUsed: bigint;
          logs: { address: string; topics: string[]; data: string }[]; failure?: { index: number; nestedHalt: string | null } };
        try {
          if (v1) {
            if (req.callerMode === "impersonated-call-frame") {
              if (!this.options.executor || !executorCode || from !== addr(this.options.executor) || origin === from ||
                  (await codeAt(from)) === "0x" && !codeOverrides[from]) throw new RevmStrictError("validation", "node frame requires configured deployed executor and distinct origin");
            } else if (req.trialPrefix) throw new RevmStrictError("validation", "node prefix requires executor frame");
            const input = { rpc: rawRpc, header: h, from, origin, calls: plan, observations, overrides, gas,
              baselineAfterPrefix: !!req.trialPrefix, codeAt, tracePolicy: this.tracePolicy,
              preferredRecorder: this.defaultRecorder,
              preferredObserver: this.defaultObserver,
              preferredSender: this.defaultSender,
              ...(expectedBefore && expectedBefore.length > 0 ? { expectedBefore } : {}) };
            const useTopLevelForDirectV1 = req.callerMode === "impersonated-call-frame" &&
              this.tracePolicy === "forbid" &&
              !req.trialPrefix &&
              !(plan.at(-1)?.to.toLowerCase() === from && isCanonicalNodeRuntimeCall(plan.at(-1)!.data));
            const useProgramV1 = req.callerMode === "impersonated-call-frame" && !useTopLevelForDirectV1;
            const canBatchTopLevelV1 = !useProgramV1 &&
              this.options.batchTopLevelV1 === true &&
              this.tracePolicy === "forbid" &&
              !req.observeLogs &&
              observations.length <= 16 &&
              !plan.some(c => c.to === from);
            try {
              receipt = await (useProgramV1
                ? simulateNodeProgramV1(input)
                : canBatchTopLevelV1
                  ? this.enqueueTopLevelV1Batch({
                      rpcUrl: req.rpcUrl!,
                      blockHex,
                      header: h,
                      from,
                      origin,
                      calls: plan,
                      observations,
                      overrides,
                      expectedBefore: expectedBefore && expectedBefore.length > 0 ? expectedBefore : undefined,
                      standaloneInput: input,
                      signal,
                    })
                  : simulateNodeTopLevelV1(input));
            } catch (simErr) {
              if (attempt === 0 && prepared.expected.some(f => f.reusedBinding)) {
                const isProgramRevert = useProgramV1 &&
                  simErr instanceof RevmStrictError && simErr.kind === "observation" &&
                  simErr.message === "trace-free simulateV1 completed main revert and nested halt are unproven";
                const isProbeRevert = !useProgramV1 &&
                  simErr instanceof Error && simErr.message === "simulateV1 balance probe unavailable";
                if (isProgramRevert || isProbeRevert) {
                  await verifyReusedBalancesUnderOverrides();
                }
              }
              throw simErr;
            }
            if (useProgramV1 && receipt.failure && attempt === 0 && prepared.expected.some(f => f.reusedBinding)) {
              await verifyReusedBalancesUnderOverrides();
            }
          } else if (req.callerMode !== "impersonated-call-frame") {
            if (req.trialPrefix) throw new RevmStrictError("validation", "node prefix requires executor frame");
            receipt = await traceNodeTopLevel({ rpc, block, from, calls: plan, observations, overrides, gas });
          } else {
            if (!this.options.executor || !executorCode || from !== addr(this.options.executor) || origin === from ||
                (await codeAt(from)) === "0x" && !codeOverrides[from]) throw new RevmStrictError("validation", "node frame requires configured deployed executor and distinct origin");
            const fast = !req.observeLogs && from === to && isCanonicalNodeRuntimeCall(req.data) &&
              (this.tracePolicy === "forbid" || !req.trialPrefix && !calls.length);
            const quote = buildNodeProgramQuote({ executor: from, calls: plan, observations, baselineAfterPrefix: !!req.trialPrefix, terminalRevert: fast });
            const used = new Set([from, origin, ...plan.map(c => c.to), ...observations.flatMap(o => o.kind === "supply" ? [o.token] : o.kind === "native" ? [o.account] : [o.token, o.account])]);
            if (used.has(quote.recorder) || await codeAt(quote.recorder, false) !== "0x") throw new RevmStrictError("validation", "node recorder address already occupied");
            overrides[quote.recorder] = { code: quote.code };
            overrides[from] = { ...overrides[from], stateDiff: { ...overrides[from]?.stateDiff, [quote.diagnosticSlot]: quote.key } };
            const tx = { from: origin, to: from, data: quote.data, gas: hex(gas), gasPrice: "0x0" };
            if (fast) {
              let bytes: string | undefined;
              try { await rpc("eth_call", [tx, block, overrides]); }
              catch (error) { if (error instanceof NodeCallRevert) bytes = error.data; else throw error; }
              if (!bytes) throw new RevmStrictError("observation", "node quote missing terminal receipt");
              try { receipt = { ...quote.decode(bytes), output: "0x", gasUsed: 0n, logs: [] }; }
              catch (error) {
                if (this.tracePolicy === "forbid") throw new RevmStrictError("observation",
                  "node trace-free execution lacks an authenticated success receipt; completed revert is unproven");
                // A real protocol revert is different from a transport/observation
                // failure. Only a completed traced main revert may become evidence.
                const trace = await rpc("debug_traceCall", [tx, block, { tracer: "callTracer", stateOverrides: overrides }]);
                assertCallTrace(trace, tx);
                const at = observations.reduce((n, o) => n + (o.kind === "native" ? 1 : 2), 0);
                const failed = trace.calls?.[at]; assertCallTrace(failed, { from, ...plan[0]! });
                if (!failed.error || !trace.error) throw error;
                receipt = { before: [], after: [], output: failed.output ?? "0x", gasUsed: BigInt(trace.gasUsed), logs: [],
                  failure: { index: 0, nestedHalt: nodeNestedHalt(failed) } };
              }
            } else {
              const trace = await rpc("debug_traceCall", [tx, block, { tracer: "callTracer", tracerConfig: { withLog: true }, stateOverrides: overrides }]);
              assertCallTrace(trace, tx);
              // Runtime VM calls are direct children. Snapshot programs use internal
              // register frames, not new EVM calls. Match by position AND call data.
              const probeCount = observations.reduce((n, o) => n + (o.kind === "native" ? 1 : 2), 0);
              let offset = req.trialPrefix ? 0 : probeCount;
              const mainTraces = [];
              for (let i = 0; i < plan.length; i++) {
                const child = trace.calls?.[offset++];
                const expected = { from, ...plan[i]! };
                assertCallTrace(child, expected);
                mainTraces.push(child);
                if (child.error) break;
                if (i === 0 && req.trialPrefix) offset += probeCount;
              }
              const failedIndex = mainTraces.findIndex(c => !!c.error);
              if (failedIndex >= 0) {
                const failed = mainTraces[failedIndex]!;
                receipt = { before: [], after: [], output: failed.output ?? "0x", gasUsed: BigInt(trace.gasUsed), logs: [],
                  failure: { index: failedIndex, nestedHalt: nodeNestedHalt(failed) } };
              } else {
                const terminal = trace.calls?.[offset + probeCount];
                if (trace.error || trace.calls?.length !== offset + probeCount + 1 || terminal?.from?.toLowerCase() !== from ||
                    terminal?.to?.toLowerCase() !== quote.recorder || terminal.input !== "0x00000002" || terminal.error)
                  throw new RevmStrictError("observation", "node program terminal receipt missing");
                receipt = { ...quote.read(terminal.output), output: mainTraces.at(-1)?.output ?? "0x", gasUsed: BigInt(trace.gasUsed),
                  logs: mainTraces.slice(req.trialPrefix ? 1 : 0).flatMap(successfulTraceLogs) };
              }
            }
          }
          if (!receipt.failure && !req.trialPrefix) for (const funded of prepared.expected) {
            const i = observations.findIndex(o => o.kind === "token" && o.token === funded.token && o.account === funded.account);
            if (receipt.before[i] !== funded.balance) throw new RevmStrictError("observation", "node funded balance differs for execution caller");
          }
        } catch (error) {
          if (error instanceof RevmStrictError && error.kind === "observation" &&
              error.message === "node funded balance differs for execution caller" && invalidateReusedBindings()) {
            continue;
          }
          throw error;
        }
        if (receipt.failure) return { ok: true, success: false, sourceAttestation, ...executionObservation, output: receipt.output,
          revertReason: receipt.output, gasUsed: receipt.gasUsed.toString(), latencyMs: performance.now() - started,
          strict: { ...empty, ...proof, executionGasUsed: receipt.gasUsed.toString(), outcome: {
            kind: "Revert", ...(receipt.failure.index < plan.length - 1 ? { phase: "preCall" as const, preCallIndex: receipt.failure.index } : { phase: "main" as const }),
            output: receipt.output, nestedHalt: receipt.failure.nestedHalt } } };
        const delta = (i: number) => (receipt.after[i]! - receipt.before[i]!).toString();
        let at = 0;
        const tokenDeltas = (req.observeTokenBalances ?? []).map(x => ({ ...x, delta: delta(at++) }));
        const nativeDeltas = (req.observeNativeBalances ?? []).map(account => { const i = at++; return {
          account, before: receipt.before[i]!.toString(), after: receipt.after[i]!.toString(), delta: delta(i) }; });
        const totalSupplyDeltas = (req.observeTotalSupply ?? []).map(token => ({ token, delta: delta(at++) }));
        return { ok: true, success: true, sourceAttestation, ...executionObservation, output: receipt.output, gasUsed: receipt.gasUsed.toString(), latencyMs: performance.now() - started,
          strict: { ...proof, executionGasUsed: receipt.gasUsed.toString(), tokenDeltas, nativeDeltas, totalSupplyDeltas,
            logs: req.observeLogs ? receipt.logs : [], outcome: { kind: "Success", phase: "main", output: receipt.output } } };
      }
    } finally { clearTimeout(timer); }
  }
  private enqueueTopLevelV1Batch(item: Omit<PendingTopLevelV1Item, "settled" | "resolve" | "reject" | "detachAbort">): Promise<TopLevelV1Receipt> {
    item.signal.throwIfAborted();
    this.abort.signal.throwIfAborted();
    return new Promise<TopLevelV1Receipt>((resolve, reject) => {
      const entry: PendingTopLevelV1Item = {
        ...item,
        settled: false,
        resolve,
        reject,
        detachAbort: () => {},
      };
      const onAbort = () => {
        if (entry.settled) return;
        entry.settled = true;
        entry.detachAbort();
        const idx = this.pendingTopLevelV1.indexOf(entry);
        if (idx >= 0) this.pendingTopLevelV1.splice(idx, 1);
        reject(item.signal.reason);
      };
      item.signal.addEventListener("abort", onAbort, { once: true });
      entry.detachAbort = () => item.signal.removeEventListener("abort", onAbort);
      if (item.signal.aborted) {
        onAbort();
        return;
      }
      this.pendingTopLevelV1.push(entry);
      if (this.pendingTopLevelV1.length >= CREDIT_BATCH_MAX_ITEMS) {
        if (this.topLevelV1FlushTimer !== null) {
          clearTimeout(this.topLevelV1FlushTimer);
          this.topLevelV1FlushTimer = null;
        }
        this.flushTopLevelV1Batch();
      } else if (this.topLevelV1FlushTimer === null) {
        this.topLevelV1FlushTimer = setTimeout(() => {
          this.topLevelV1FlushTimer = null;
          this.flushTopLevelV1Batch();
        }, 2);
      }
    });
  }
  private flushTopLevelV1Batch(): void {
    const alive = this.pendingTopLevelV1.splice(0, this.pendingTopLevelV1.length).filter(i => !i.settled);
    if (alive.length === 0) return;
    const batches = partitionCreditBatchItems(alive, CREDIT_BATCH_MAX_ITEMS);
    for (const batch of batches) {
      const task = this.runTopLevelV1Partition(batch.items, batch.mergedOverrides);
      this.pendingReads.add(task);
      void task.finally(() => this.pendingReads.delete(task)).catch(() => {});
    }
  }
  private async runTopLevelV1Partition(items: PendingTopLevelV1Item[], mergedOverrides: Record<string, any>): Promise<void> {
    const settleStandalone = async (item: PendingTopLevelV1Item) => {
      if (item.settled) return;
      try {
        const res = await simulateNodeTopLevelV1(item.standaloneInput);
        if (!item.settled) {
          item.settled = true;
          item.detachAbort();
          item.resolve(res);
        }
      } catch (err) {
        if (!item.settled) {
          item.settled = true;
          item.detachAbort();
          item.reject(err);
        }
      }
    };
    if (items.length === 1) {
      await settleStandalone(items[0]!);
      return;
    }
    const head = items[0]!;
    const batchController = new AbortController();
    const checkAllAborted = () => {
      if (!batchController.signal.aborted && items.every(i => i.settled || i.signal.aborted)) {
        batchController.abort(new Error("credit batch has no remaining waiters"));
      }
    };
    const listeners = items.map(i => {
      const fn = () => checkAllAborted();
      i.signal.addEventListener("abort", fn, { once: true });
      return () => i.signal.removeEventListener("abort", fn);
    });
    const batchSignal = AbortSignal.any([this.abort.signal, batchController.signal]);
    const skipCanonicalFence =
      this.options.skipCanonicalFence ?? process.env.SEARCHER_ACCEPTANCE_SKIP_CANONICAL_FENCE === "1";
    const canonicalRpc = (method: string, params: readonly unknown[]) => {
      if (method === "eth_getBlockByNumber" && params.length === 2 && params[0] === head.blockHex && params[1] === false) {
        if (skipCanonicalFence && head.header) {
          return Promise.resolve(head.header);
        }
        const epoch = this.canonicalCheckEpoch;
        return this.sourceRead(`canonical:${epoch}`, batchSignal, async (sharedSignal) => {
          try {
            return await this.rpc(head.rpcUrl, method, params, sharedSignal);
          } finally {
            if (this.canonicalCheckEpoch === epoch) this.canonicalCheckEpoch++;
          }
        });
      }
      return this.rpc(head.rpcUrl, method, params, batchSignal);
    };
    let outcomes;
    try {
      checkAllAborted();
      if (batchSignal.aborted) return;
      outcomes = await simulateNodeTopLevelV1Batch({
        rpc: canonicalRpc,
        header: head.header,
        from: head.from,
        origin: head.origin,
        mergedOverrides,
        tracePolicy: this.tracePolicy,
        items,
      });
    } catch (error) {
      for (const item of items) {
        if (!item.settled) {
          item.settled = true;
          item.detachAbort();
          item.reject(error);
        }
      }
      return;
    } finally {
      for (const detach of listeners) detach();
    }
    const fallbacks: PendingTopLevelV1Item[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      if (item.settled) continue;
      const outcome = outcomes[i]!;
      if (outcome.kind === "receipt") {
        item.settled = true;
        item.detachAbort();
        item.resolve(outcome.receipt);
      } else if (outcome.kind === "error") {
        item.settled = true;
        item.detachAbort();
        item.reject(outcome.error);
      } else {
        fallbacks.push(item);
      }
    }
    if (fallbacks.length > 0) {
      await Promise.allSettled(fallbacks.map(settleStandalone));
    }
  }
  /** Coalesce immutable reads only within this client's pinned source. A
   * request's cancellation detaches its waiter; it must not cancel another
   * quote's proof. The last waiter cancels unused work, and failed reads retry.
   */
  private sourceRead<T>(key: string, signal: AbortSignal, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    this.abort.signal.throwIfAborted();
    let entry = this.sourceReads.get(key);
    if (!entry) {
      const controller = new AbortController();
      const readSignal = AbortSignal.any([this.abort.signal, controller.signal]);
      // Every waiter already has execute()'s own timeout. A shared timer
      // starting with the first waiter would shorten a later quote's budget.
      const promise = Promise.resolve().then(() => {
        readSignal.throwIfAborted();
        return read(readSignal);
      }).finally(() => {
        if (this.sourceReads.get(key) === created) this.sourceReads.delete(key);
        this.pendingReads.delete(promise);
      });
      const created: SourceRead = { controller, promise, waiters: 0 };
      this.sourceReads.set(key, created);
      this.pendingReads.add(promise);
      entry = created;
    }
    const shared = entry;
    shared.waiters++;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = () => {
        if (settled) return false;
        settled = true;
        signal.removeEventListener("abort", cancel);
        if (--shared.waiters === 0 && this.sourceReads.get(key) === shared) {
          this.sourceReads.delete(key);
          shared.controller.abort(new Error("node source read has no waiters"));
        }
        return true;
      };
      const cancel = () => { if (finish()) reject(signal.reason); };
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      void shared.promise.then(value => { if (finish()) resolve(value as T); }, error => { if (finish()) reject(error); });
    });
  }
  private async rpc(url: string, method: string, params: readonly unknown[], signal: AbortSignal): Promise<any> {
    if (this.tracePolicy === "forbid" && (method.startsWith("debug_") || method.startsWith("trace_")))
      throw new RevmStrictError("observation", "node trace policy forbids " + method);
    const retry: RethTransportRetryState = {};
    for (;;) {
      signal.throwIfAborted();
      let load: RethTransportLoad | undefined, attempt: RethTransportAttempt | undefined;
      try {
        return await this.scheduler.run(this.options.lane ?? "exact", signal, async lease => {
          load = lease.load; attempt = load?.limits(1, 1, [retry]);
          const stripZeroGasPrice = () => {
            const first = params[0] as Record<string, unknown> | undefined;
            if (!first || typeof first !== "object" || first.gasPrice !== "0x0") return null;
            const { gasPrice: _omit, ...rest } = first;
            return [rest, ...params.slice(1)];
          };
          const initialParams = method === "eth_createAccessList" && this.accessListZeroGasPriceRejected
            ? (stripZeroGasPrice() ?? [...params])
            : [...params];
          if (this.options.rpcSend) {
            const callCustom = async (callParams: readonly unknown[]): Promise<any> => {
              try {
                return await this.options.rpcSend!(method, callParams, signal);
              } catch (err) {
                const e = err as { code?: unknown; message?: unknown; data?: unknown };
                if (
                  method === "eth_call" &&
                  (e?.code === 3 || (e?.code === -32000 && /^execution reverted/i.test(String(e?.message ?? "")))) &&
                  typeof e?.data === "string" &&
                  /^0x(?:[a-f0-9]{2})*$/i.test(e.data)
                ) {
                  throw new NodeCallRevert(e.data);
                }
                throw err;
              }
            };
            try {
              return await callCustom(initialParams);
            } catch (err) {
              const e = err as { code?: unknown; message?: unknown };
              if (
                method === "eth_createAccessList" &&
                e?.code === -32000 &&
                /gasPrice must be non-zero/i.test(String(e?.message ?? ""))
              ) {
                const stripped = stripZeroGasPrice();
                if (stripped) {
                  this.accessListZeroGasPriceRejected = true;
                  return await callCustom(stripped);
                }
              }
              throw err;
            }
          }
          let response = await postJsonRpc(url, { jsonrpc: "2.0", id: 1, method, params: initialParams } as never, signal);
          signal.throwIfAborted();
          let b: any = response.body;
          if (
            method === "eth_createAccessList" &&
            response.statusCode === 200 &&
            b?.error?.code === -32000 &&
            /gasPrice must be non-zero/i.test(String(b?.error?.message ?? ""))
          ) {
            const stripped = stripZeroGasPrice();
            if (stripped) {
              this.accessListZeroGasPriceRejected = true;
              response = await postJsonRpc(url, { jsonrpc: "2.0", id: 1, method, params: stripped } as never, signal);
              signal.throwIfAborted();
              b = response.body;
            }
          }
          if (response.statusCode === 200 && method === "eth_call" && b?.jsonrpc === "2.0" && b.id === 1 &&
              (b.error?.code === 3 || b.error?.code === -32000 && /^execution reverted/i.test(b.error?.message ?? "")) &&
              typeof b.error.data === "string" && /^0x(?:[a-f0-9]{2})*$/i.test(b.error.data))
            throw new NodeCallRevert(b.error.data);
          if (response.statusCode !== 200 || b?.error) {
            const throttle = isRpcThrottleError({ ...b?.error, statusCode: response.statusCode });
            const exhausted = isRpcQuotaExhaustedError({ ...b?.error, statusCode: response.statusCode });
            throw Object.assign(new Error(exhausted ? "node simulation quota exhausted" : throttle ? "node simulation RPC 429" : "node simulation RPC failed"), {
              statusCode: response.statusCode, code: typeof b?.error?.code === "number" ? b.error.code : undefined });
          }
          if (b?.jsonrpc !== "2.0" || b.id !== 1 || !Object.hasOwn(b, "result")) throw new Error("invalid node RPC response");
          return b.result;
        });
      } catch (error) {
        signal.throwIfAborted();
        if (!load || !attempt || !load.retry(error, [retry], attempt)) throw error;
        await delay(load.retryDelayMs([retry]), signal);
      }
    }
  }
}

class NodeCallRevert extends Error { readonly code = 3; constructor(readonly data: string) { super("node call reverted"); } }
