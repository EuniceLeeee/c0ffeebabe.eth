import { Interface, getAddress } from "ethers";
import type { RuntimeAmountLeg } from "../../adapters/runtime-amount-program.js";
import type { AdapterWorkControl, CentralCallerAuthority } from "../adapter-work-intent.js";
import {
  buildCreditExecutionFragment,
  buildCreditRuntimeAmountLeg,
  executeCreditRiskQuote,
  issueCreditExecutionHandle,
  prepareCreditFamilyRoutes,
} from "../adapter-credit-runtime.js";
import {
  NodeInputFunding,
  type NodeFundingCache,
} from "../simulator/node-input-funding.js";
import { checkedEthSimulateV1Block, checkedEthSimulateV1Call } from "../simulator/eth-simulate-v1.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import { sqlSelectorModules } from "../sql-edge-live-producer.js";
import {
  createStrictCentralAdapterRuntime,
  type StrictSimulationTransport,
} from "../strict-central-adapter-runtime.js";
import type { AdapterRequest, CanonicalSource } from "../venues/adapter-request-program.js";
import type { CanonicalValue } from "../venues/canonical-value.js";
import { executeAdapterFamilyLifecycleBatch } from "../venues/adapter-family-runtime.js";
import { CREDIT_FIXED_DEBT_BPS_VALUE } from "../venues/declarative-credit-domain.js";
import { isSelfContainedBatchProbeCreditPlugin } from "../venues/declarative-execution.js";
import { attachLiveCandidateExecutionOptimization } from "../venues/declarative-immutable-topology.js";
import { asPricedFamily } from "../venues/family-capability-catalog.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG } from "../venues/production-family-composition.js";
import { sqlExecutionDefinitionForModule } from "../venues/selector-native-credit-definition.js";
import { selectorNativeStateCandidate } from "../venues/selector-native-discovery.js";
import {
  selectorNativeFamilyId,
  type SelectorNativeExecutionDefinition,
} from "../venues/selector-native-definition.js";
import {
  compileSqlTrialLegs,
  type SqlQuoteTrialLeg,
  type SqlQuoteTrialResult,
} from "../venues/selector-native-sql-trial.js";
import { defaultProgramBindingStore, sqlEdgeBindingKey, type SelectorProgramBindingStore } from "../venues/selector-program-bindings.js";
import { selectExecutionPrograms } from "../venues/selector-program-role.js";
import {
  createSelectorIdentityRequestReader,
  issueDirectSelectorSourceIdentity,
  readSelectorSourceIdentity,
  type SelectorSourceIdentity,
} from "../venues/selector-source-identity.js";
import {
  assertExecutionLegPurpose,
  resolveExecutionLegOptimization,
  type ExecutionLegPurpose,
} from "./execution-leg-policy.js";

const ERC20_BAL_IFACE = new Interface(["function balanceOf(address) view returns (uint256)"]);

export class ProductionCompilerWiringError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProductionCompilerWiringError";
  }
}

export interface ProductionCompiledCandidateLeg {
  readonly programKey: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly leg: RuntimeAmountLeg;
  readonly expectedOut?: bigint;
  readonly expectedLowerTolerance?: bigint;
}

export type PrefixCreditQuoteOutcome =
  | { readonly kind: "quoted"; readonly amountOut: bigint }
  | { readonly kind: "revert" }
  | { readonly kind: "unprobeable" };

export interface ProductionCandidateLegCompilationResult {
  readonly complete: boolean;
  readonly domain: "swap" | "protocol" | "credit";
  readonly isBatchProbeCredit: boolean;
  readonly legs: readonly ProductionCompiledCandidateLeg[];
  readonly issues: readonly string[];
  /** Present only for exact-quote Credit plugins (non-BatchProbe `$creditQuote` such as Comet). */
  readonly quoteExactCreditAtPrefixState?: (input: {
    readonly prefixCalls: readonly Record<string, unknown>[];
    readonly lockedBlockOverrides: Readonly<Record<string, unknown>>;
    readonly parentBlockHash: string;
    readonly fundingCache: NodeFundingCache;
    readonly rpcSend: (method: string, params: readonly unknown[]) => Promise<unknown>;
    readonly resolveDonorTransfer?: (token: string, amount: bigint) => Promise<{
      readonly from: string;
      readonly to: string;
      readonly data: string;
    } | null>;
  }) => Promise<PrefixCreditQuoteOutcome>;
}

function normalizeContractRevertError(error: unknown): Error | null {
  const e = error as { code?: unknown; message?: unknown; data?: unknown };
  if (!e || typeof e !== "object") return null;
  if (
    (e.code === 3 ||
      e.code === "CALL_EXCEPTION" ||
      (e.code === -32000 && /^execution reverted\b/i.test(String(e.message ?? "")))) &&
    (e.data === undefined || (typeof e.data === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(e.data)))
  ) {
    const wrapped = error instanceof Error ? error : new Error(String(e.message ?? "execution reverted"));
    (wrapped as { code?: unknown }).code = "CALL_EXCEPTION";
    (wrapped as { data?: unknown }).data = typeof e.data === "string" ? e.data.toLowerCase() : "0x";
    return wrapped;
  }
  return null;
}

function normalizeEthSimulateRevertError(data: string | undefined): Error {
  const err = new Error("execution reverted");
  (err as { code?: unknown }).code = "CALL_EXCEPTION";
  (err as { data?: unknown }).data = typeof data === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(data)
    ? data.toLowerCase()
    : "0x";
  return err;
}

function resolveCallerFromAuthority(
  caller: { readonly kind: string; readonly evidenceId?: string } | undefined,
  authority: CentralCallerAuthority,
): string | undefined {
  if (!caller) return undefined;
  if (caller.kind === "executor") return authority.executor;
  if (caller.kind === "transaction-origin") return authority.transactionOrigin;
  if (caller.kind === "observed-sender") return authority.observedSender;
  if (caller.kind === "verified-actor" && caller.evidenceId) return authority.verifiedActors?.[caller.evidenceId];
  return undefined;
}

function createPrefixOverlayCreditQuoteHelpers(input: {
  readonly source: CanonicalSource;
  readonly parentBlockHash: string;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly prefixCalls: readonly Record<string, unknown>[];
  readonly lockedBlockOverrides: Readonly<Record<string, unknown>>;
  readonly fundingCache: NodeFundingCache;
  readonly rpcSend: (method: string, params: readonly unknown[]) => Promise<unknown>;
  readonly resolveDonorTransfer?: (token: string, amount: bigint) => Promise<{
    readonly from: string;
    readonly to: string;
    readonly data: string;
  } | null>;
}) {
  const callCache = new Map<string, Promise<string>>();
  const codeCache = new Map<string, Promise<string>>();
  const storageCache = new Map<string, Promise<string>>();
  const parentBlockRef = { blockHash: input.parentBlockHash.toLowerCase(), requireCanonical: true };

  const simBlockOverrides = {
    number: String(input.lockedBlockOverrides.number ?? "0x0"),
    time: String(input.lockedBlockOverrides.time ?? "0x0"),
    gasLimit: String(input.lockedBlockOverrides.gasLimit ?? "0x1000000"),
    baseFeePerGas: String(input.lockedBlockOverrides.baseFeePerGas ?? "0x0"),
  };

  const simSingleCall = async (tx: { readonly to: string; readonly data: string; readonly from?: string }): Promise<string> => {
    const key = `${(tx.from ?? "").toLowerCase()}:${tx.to.toLowerCase()}:${tx.data.toLowerCase()}`;
    let pending = callCache.get(key);
    if (!pending) {
      pending = (async () => {
        const callObj = {
          ...(tx.from ? { from: tx.from.toLowerCase() } : {}),
          to: tx.to.toLowerCase(),
          data: tx.data.toLowerCase(),
          gas: "0x1000000",
        };
        const raw = await input.rpcSend("eth_simulateV1", [
          {
            blockStateCalls: [
              {
                blockOverrides: input.lockedBlockOverrides,
                stateOverrides: {},
                calls: [...input.prefixCalls, callObj],
              },
            ],
            validation: false,
          },
          parentBlockRef,
        ]);
        const block = checkedEthSimulateV1Block(
          raw,
          input.parentBlockHash.toLowerCase(),
          simBlockOverrides,
          input.prefixCalls.length + 1,
        );
        const target = checkedEthSimulateV1Call(block.calls[input.prefixCalls.length], 0x1000000n);
        if (target.status !== "0x1") {
          const revertData = typeof (target.error as { data?: unknown } | undefined)?.data === "string"
            ? String((target.error as { data: string }).data)
            : typeof target.returnData === "string"
              ? target.returnData
              : "0x";
          throw normalizeEthSimulateRevertError(revertData);
        }
        return String(target.returnData ?? "0x").toLowerCase();
      })();
      callCache.set(key, pending);
      void pending.catch(() => {
        if (callCache.get(key) === pending) callCache.delete(key);
      });
    }
    return pending;
  };

  const getCode = async (addr: string): Promise<string> => {
    const low = addr.toLowerCase();
    let pending = codeCache.get(low);
    if (!pending) {
      pending = input.rpcSend("eth_getCode", [low, parentBlockRef]).then((r) => String(r ?? "0x").toLowerCase());
      codeCache.set(low, pending);
      void pending.catch(() => {
        if (codeCache.get(low) === pending) codeCache.delete(low);
      });
    }
    return pending;
  };

  const getStorage = async (addr: string, slot: string): Promise<string> => {
    const k = `${addr.toLowerCase()}:${slot.toLowerCase()}`;
    let pending = storageCache.get(k);
    if (!pending) {
      pending = input.rpcSend("eth_getStorageAt", [addr.toLowerCase(), slot.toLowerCase(), parentBlockRef]).then((r) =>
        String(r ?? "0x").toLowerCase(),
      );
      storageCache.set(k, pending);
      void pending.catch(() => {
        if (storageCache.get(k) === pending) storageCache.delete(k);
      });
    }
    return pending;
  };

  const fundingClient = new NodeInputFunding(
    (m, p) => input.rpcSend(m, [...p]),
    parentBlockRef,
    input.fundingCache,
  );

  const simulator: StrictSimulationTransport = {
    async simulate({ request, callerAuthority }) {
      const dealAccount = (
        resolveCallerFromAuthority(request.overrideIntent.caller, callerAuthority) ?? input.executor
      ).toLowerCase();
      const deals = (request.overrideIntent.tokenBalances ?? []).map((b) => ({
        token: b.token.toLowerCase(),
        to: dealAccount,
        amount: b.amount.toString(),
      }));
      const stateOverrides: Record<string, Record<string, unknown>> = {};
      const donorCalls: Array<{ readonly from: string; readonly to: string; readonly data: string; readonly gas: string }> = [];
      for (const deal of deals) {
        try {
          const funded = await fundingClient.prepare([deal]);
          for (const [k, v] of Object.entries(funded.overrides)) {
            const lk = k.toLowerCase();
            stateOverrides[lk] = { ...(stateOverrides[lk] ?? {}), ...(v as Record<string, unknown>) };
          }
        } catch (fundErr) {
          const donor = input.resolveDonorTransfer
            ? await input.resolveDonorTransfer(deal.token, BigInt(deal.amount))
            : null;
          if (!donor) throw fundErr;
          donorCalls.push({ ...donor, gas: "0x100000" });
        }
      }

      const obsItems = (request.observeTokenBalances ?? []).map((o) => {
        const acct =
          typeof o.account === "string"
            ? o.account.toLowerCase()
            : (resolveCallerFromAuthority(o.account, callerAuthority) ?? input.executor).toLowerCase();
        return {
          token: o.token.toLowerCase(),
          account: acct,
          call: {
            to: o.token.toLowerCase(),
            data: ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [getAddress(acct)]).toLowerCase(),
            gas: "0x100000",
          },
        };
      });

      const simFrom = (resolveCallerFromAuthority(request.call.caller, callerAuthority) ?? input.executor).toLowerCase();
      const preSimCalls = (request.preCalls ?? []).map((c) => ({
        from: (resolveCallerFromAuthority(c.caller, callerAuthority) ?? simFrom).toLowerCase(),
        to: c.to.toLowerCase(),
        data: c.data.toLowerCase(),
        gas: "0x400000",
      }));
      const mainCall = {
        from: simFrom,
        to: request.call.to.toLowerCase(),
        data: request.call.data.toLowerCase(),
        gas: "0x800000",
      };

      const calls = [
        ...input.prefixCalls,
        ...donorCalls,
        ...obsItems.map((o) => o.call),
        ...preSimCalls,
        mainCall,
        ...obsItems.map((o) => o.call),
      ];
      const raw = await input.rpcSend("eth_simulateV1", [
        {
          blockStateCalls: [
            {
              blockOverrides: input.lockedBlockOverrides,
              stateOverrides,
              calls,
            },
          ],
          validation: false,
        },
        parentBlockRef,
      ]);
      const block = checkedEthSimulateV1Block(
        raw,
        input.parentBlockHash.toLowerCase(),
        simBlockOverrides,
        calls.length,
      );
      const checked = block.calls.map((c, idx) => checkedEthSimulateV1Call(c, BigInt(String((calls[idx] as { gas?: string }).gas ?? "0x1000000"))));
      let cursor = input.prefixCalls.length + donorCalls.length;
      const beforeBals = obsItems.map((_, idx) => BigInt(String(checked[cursor + idx]!.returnData)));
      cursor += obsItems.length;
      for (let i = 0; i < preSimCalls.length; i++) {
        const c = checked[cursor + i]!;
        if (c.status !== "0x1") {
          const rev = typeof (c.error as { data?: unknown } | undefined)?.data === "string"
            ? String((c.error as { data: string }).data)
            : String(c.returnData ?? "0x");
          throw normalizeEthSimulateRevertError(rev);
        }
      }
      cursor += preSimCalls.length;
      const mainRes = checked[cursor]!;
      if (mainRes.status !== "0x1") {
        const rev = typeof (mainRes.error as { data?: unknown } | undefined)?.data === "string"
          ? String((mainRes.error as { data: string }).data)
          : String(mainRes.returnData ?? "0x");
        throw normalizeEthSimulateRevertError(rev);
      }
      cursor += 1;
      const tokenDeltas = obsItems.map((o, idx) => {
        const afterBal = BigInt(String(checked[cursor + idx]!.returnData));
        return {
          token: o.token,
          account: o.account,
          delta: afterBal - beforeBals[idx]!,
        };
      });
      return {
        data: String(mainRes.returnData ?? "0x").toLowerCase(),
        effects: { tokenDeltas },
      };
    },
  };

  return {
    provider: { call: simSingleCall, getCode, getStorage },
    simulator,
  };
}

/**
 * Synchronous 0-RPC compiler entry for direct `swap`/`protocol` candidate legs (`quote-probe`).
 * Used by synchronous prefix paths (e.g. Gate 2 `compilePrefixLegs`) while keeping
 * direct `compileSqlTrialLegs` encapsulated inside the compiler module.
 */
export function compileProductionDirectCandidateLegsSync(input: {
  readonly purpose: ExecutionLegPurpose;
  readonly edge: SqlPriceEdge;
  readonly source: CanonicalSource;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly programKey?: string;
  readonly sourceIdentity?: SelectorSourceIdentity;
  readonly bindingStore?: SelectorProgramBindingStore;
  readonly ignoreBindingCache?: boolean;
  readonly selectorDefinitions?: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
}): SqlQuoteTrialResult {
  const validPurpose = assertExecutionLegPurpose(input.purpose);
  const sel = input.edge.selector.toLowerCase();
  const mod = sqlSelectorModules.get(sel);
  if (mod) {
    if (mod.definition.domain === "funding" || mod.definition.domain === "claim") {
      throw new ProductionCompilerWiringError(`unsupported direct compilation domain "${mod.definition.domain}" for selector ${sel}`);
    }
    if (mod.definition.domain === "credit") {
      const def = sqlExecutionDefinitionForModule(mod.definition);
      return compileSqlTrialLegs({
        definition: def,
        edge: input.edge,
        source: input.source,
        executor: input.executor,
        transactionOrigin: input.transactionOrigin,
        purpose: validPurpose,
        ...(input.programKey ? { programKey: input.programKey } : {}),
        ...(input.bindingStore ? { bindingStore: input.bindingStore } : {}),
        ...(input.ignoreBindingCache ? { ignoreBindingCache: input.ignoreBindingCache } : {}),
      });
    }
    const def = mod.definition as SelectorNativeExecutionDefinition;
    return compileSqlTrialLegs({
      definition: def,
      edge: input.edge,
      source: input.source,
      executor: input.executor,
      transactionOrigin: input.transactionOrigin,
      purpose: validPurpose,
      ...(input.programKey ? { programKey: input.programKey } : {}),
      ...(input.sourceIdentity ? { sourceIdentity: input.sourceIdentity } : {}),
      ...(input.bindingStore ? { bindingStore: input.bindingStore } : {}),
      ...(input.ignoreBindingCache ? { ignoreBindingCache: input.ignoreBindingCache } : {}),
    });
  }
  const fallbackDef = input.selectorDefinitions?.get(sel);
  if (!fallbackDef || !fallbackDef.directState) {
    throw new ProductionCompilerWiringError(`missing registered family definition for selector ${sel}`);
  }
  return compileSqlTrialLegs({
    definition: fallbackDef,
    edge: input.edge,
    source: input.source,
    executor: input.executor,
    transactionOrigin: input.transactionOrigin,
    purpose: validPurpose,
    ...(input.programKey ? { programKey: input.programKey } : {}),
    ...(input.sourceIdentity ? { sourceIdentity: input.sourceIdentity } : {}),
    ...(input.bindingStore ? { bindingStore: input.bindingStore } : {}),
    ...(input.ignoreBindingCache ? { ignoreBindingCache: input.ignoreBindingCache } : {}),
  });
}

/**
 * Unified production candidate-leg compiler shared by Gate 2, Gate 3, Gate 4.3, and Startup.
 * Resolves the true registered Family domain (Swap, Protocol, or Credit), enforces centralized
 * purpose policy (`quote-probe` vs `acceptance-program-verify`), and fails fast with
 * `ProductionCompilerWiringError` when a selector has no valid registered Family capability.
 */
export async function compileProductionCandidateLegs(input: {
  readonly purpose: ExecutionLegPurpose;
  readonly edge: SqlPriceEdge;
  readonly source: CanonicalSource;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly amountIn?: bigint;
  readonly programKey?: string;
  readonly sourceIdentity?: SelectorSourceIdentity;
  readonly bindingStore?: SelectorProgramBindingStore;
  readonly ignoreBindingCache?: boolean;
  readonly selectorDefinitions?: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  readonly pinnedBlockHash?: string;
  readonly resolveIdentity?: (
    def: SelectorNativeExecutionDefinition,
    edge: SqlPriceEdge,
    source: CanonicalSource,
    pinnedBlockHash?: string,
  ) => Promise<SelectorSourceIdentity | undefined>;
  readonly readCall?: (to: string, data: string) => Promise<string>;
  readonly readCode?: (address: string) => Promise<string>;
  readonly readStorage?: (address: string, slot: string) => Promise<string>;
  readonly simulationTransport?: StrictSimulationTransport;
  readonly workControl?: AdapterWorkControl;
  readonly includeCreditRiskQuote?: boolean;
}): Promise<ProductionCandidateLegCompilationResult> {
  const validPurpose = assertExecutionLegPurpose(input.purpose);
  const sel = input.edge.selector.toLowerCase();
  const mod = sqlSelectorModules.get(sel);

  if (mod && (mod.definition.domain === "funding" || mod.definition.domain === "claim")) {
    throw new ProductionCompilerWiringError(`unsupported compilation domain "${mod.definition.domain}" for selector ${sel}`);
  }

  if (mod?.definition.domain === "credit") {
    const familyId = selectorNativeFamilyId(mod.definition);
    const strictFamily = PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG.forStrictFamily(familyId);
    const execDef = sqlExecutionDefinitionForModule(mod.definition);
    const liveOptimization = resolveExecutionLegOptimization({ purpose: validPurpose, isCredit: true });
    const execEntries = selectExecutionPrograms(execDef);
    const cachedKey =
      !input.programKey && !input.ignoreBindingCache && execEntries.length > 1
        ? (input.bindingStore ?? defaultProgramBindingStore).getValidProgramKey(execDef, sqlEdgeBindingKey(input.edge))
        : undefined;
    const targetKeys = input.programKey
      ? [input.programKey]
      : cachedKey
        ? [cachedKey]
        : execEntries.map((e) => e.programKey);

    if (!input.readCall || !input.readCode) {
      throw new ProductionCompilerWiringError(`credit compilation requires pinned readCall and readCode for ${sel}`);
    }
    const readCall = input.readCall;
    const readCode = input.readCode;
    const readStorage =
      input.readStorage ??
      (async () => {
        throw new Error("storage read unavailable for credit compilation");
      });

    const noTransport = async (): Promise<never> => {
      throw new Error("no declared transport for credit capture nomination");
    };
    const provider = {
      call: async (tx: { readonly to: string; readonly data: string; readonly from?: string }) => {
        try {
          return (await readCall(tx.to.toLowerCase(), tx.data.toLowerCase())).toLowerCase();
        } catch (err) {
          const norm = normalizeContractRevertError(err);
          if (norm) throw norm;
          throw err;
        }
      },
      getCode: async (addr: string) => (await readCode(addr.toLowerCase())).toLowerCase(),
      getStorage: async (addr: string, slot: string) =>
        (await readStorage(addr.toLowerCase(), slot.toLowerCase())).toLowerCase(),
      getLogs: noTransport,
      getTransactionReceipt: noTransport,
    };

    const revBinding = strictFamily.plugin.discovery.reverseBinding;
    if (!revBinding || revBinding.kind !== "implementation") {
      throw new ProductionCompilerWiringError(`credit family ${sel} lacks implementation reverseBinding`);
    }

    const runtime = createStrictCentralAdapterRuntime({
      executor: input.executor,
      transactionOrigin: input.transactionOrigin,
      provider,
      ...(input.simulationTransport ? { simulator: input.simulationTransport } : {}),
      generationFence: { assertCurrent() {} },
    });

    const control: AdapterWorkControl = input.workControl ?? {
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 45_000,
    };

    const compiledLegs: ProductionCompiledCandidateLeg[] = [];
    const issues: string[] = [];
    let quoteExactCreditAtPrefixState: ProductionCandidateLegCompilationResult["quoteExactCreditAtPrefixState"];
    const isBatchProbe = isSelfContainedBatchProbeCreditPlugin(strictFamily.plugin);
    const collateralAmount = input.amountIn && input.amountIn > 0n ? input.amountIn : 10n ** 18n;

    for (const pKey of targetKeys) {
      const candidate = selectorNativeStateCandidate(
        execDef,
        {
          chainId: input.edge.chainId,
          target: input.edge.poolAddress.toLowerCase(),
          poolId: input.edge.poolId,
          poolNamespace: input.edge.poolNamespace,
          tokenIn: input.edge.tokenIn.toLowerCase(),
          tokenOut: input.edge.tokenOut.toLowerCase(),
        },
        pKey,
      );
      if (!candidate) {
        issues.push(`${pKey}: selectorNativeStateCandidate returned null`);
        continue;
      }

      const [bound] = await revBinding.reverseBinding({
        source: input.source,
        provider,
        nominations: [{ address: candidate.target, opaque: candidate as unknown as CanonicalValue }],
      });
      if (bound?.status !== "verified") {
        issues.push(`${pKey}: reverseBinding ${String(bound?.reason ?? "unverified")}`);
        continue;
      }

      const matches = PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG
        .matches(bound.observation)
        .filter((row) => row.familyId === familyId)
        .map((row) => ({ matchedPatternId: row.patternId, observation: bound.observation }));
      if (matches.length !== 1) {
        issues.push(`${pKey}: expected 1 pattern match, got ${matches.length}`);
        continue;
      }

      const batch = await executeAdapterFamilyLifecycleBatch({
        family: asPricedFamily(strictFamily),
        source: input.source,
        generation: input.source.generation,
        runtime,
        matches,
        publisher: { publish() {} },
        limits: { maxIdentityStepsPerVariant: 8 },
      });
      const instance = batch.publication?.instances?.[0];
      if (!instance) {
        const summary = batch.outcomes
          .filter((o) => o.status === "failed" || o.status === "unresolved" || o.status === "rejected")
          .map((o) => `${o.stage}:${o.reasonCode ?? o.status}`)
          .join("; ");
        issues.push(`${pKey}: credit lifecycle unpublished (${summary || "no instance"})`);
        continue;
      }

      const candidateRef = (instance.descriptor as { candidate?: unknown } | undefined)?.candidate;
      if (liveOptimization && candidateRef && typeof candidateRef === "object") {
        attachLiveCandidateExecutionOptimization(candidateRef, liveOptimization);
      }

      const prepared = prepareCreditFamilyRoutes({
        family: strictFamily,
        instance,
        source: input.source,
        generation: input.source.generation,
      });
      const route = prepared.routes[0];
      if (!route) {
        issues.push(`${pKey}: credit route missing`);
        continue;
      }

      if (isBatchProbe) {
        let expectedOut: bigint | undefined;
        let expectedLowerTolerance: bigint | undefined;
        if (input.includeCreditRiskQuote) {
          const risk = await executeCreditRiskQuote({
            family: strictFamily,
            route,
            collateralAmount,
            debtBps: CREDIT_FIXED_DEBT_BPS_VALUE,
            executor: input.executor,
            runtimeEvidence: [],
            source: input.source,
            generation: input.source.generation,
            runtime,
            control,
          });
          if (risk.status !== "resolved") {
            issues.push(`${pKey}: credit risk quote ${risk.reasonCode}`);
            continue;
          }
          expectedOut = risk.amountOut;
          const tickTol = (risk.amountOut * 16n) / 10_000n;
          expectedLowerTolerance = tickTol > 2n ? tickTol : 2n;
        }
        const leg = buildCreditRuntimeAmountLeg({
          family: strictFamily,
          route,
          source: input.source,
          runtime,
          executor: input.executor,
          runtimeEvidence: [],
          actionOwnership: PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG,
        });
        if (!leg) {
          issues.push(`${pKey}: self-contained credit runtime leg build failed`);
          continue;
        }
        compiledLegs.push({
          programKey: pKey,
          tokenIn: input.edge.tokenIn.toLowerCase(),
          tokenOut: input.edge.tokenOut.toLowerCase(),
          leg,
          ...(expectedOut !== undefined ? { expectedOut, expectedLowerTolerance } : {}),
        });
      } else {
        const risk = await executeCreditRiskQuote({
          family: strictFamily,
          route,
          collateralAmount,
          debtBps: CREDIT_FIXED_DEBT_BPS_VALUE,
          executor: input.executor,
          runtimeEvidence: [],
          source: input.source,
          generation: input.source.generation,
          runtime,
          control,
        });
        if (risk.status !== "resolved") {
          issues.push(`${pKey}: credit risk quote ${risk.reasonCode}`);
          continue;
        }
        const handle = issueCreditExecutionHandle({
          family: strictFamily,
          route,
          risk,
          minAmountOut: risk.amountOut,
          executor: input.executor,
          runtimeEvidence: [],
          source: input.source,
          generation: input.source.generation,
        });
        const frag = buildCreditExecutionFragment({
          family: strictFamily,
          actionOwnership: PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG,
          handle,
        });
        if (frag.status !== "resolved") {
          issues.push(`${pKey}: credit fragment build failed`);
          continue;
        }
        const programHex = String(frag.fragment.nodes[0]!.params.runtimeAmountProgram);
        compiledLegs.push({
          programKey: pKey,
          tokenIn: input.edge.tokenIn.toLowerCase(),
          tokenOut: input.edge.tokenOut.toLowerCase(),
          leg: {
            actionAdapterId: frag.fragment.nodes[0]!.adapterId,
            program: programHex,
          },
          expectedOut: risk.amountOut,
          expectedLowerTolerance: 2n,
        });

        quoteExactCreditAtPrefixState = async (prefixInput) => {
          try {
            const helpers = createPrefixOverlayCreditQuoteHelpers({
              source: input.source,
              parentBlockHash: prefixInput.parentBlockHash,
              executor: input.executor,
              transactionOrigin: input.transactionOrigin,
              prefixCalls: prefixInput.prefixCalls,
              lockedBlockOverrides: prefixInput.lockedBlockOverrides,
              fundingCache: prefixInput.fundingCache,
              rpcSend: prefixInput.rpcSend,
              resolveDonorTransfer: prefixInput.resolveDonorTransfer,
            });
            const stateRuntime = createStrictCentralAdapterRuntime({
              executor: input.executor,
              transactionOrigin: input.transactionOrigin,
              provider: helpers.provider,
              simulator: helpers.simulator,
              generationFence: { assertCurrent() {} },
            });
            const prefixRisk = await executeCreditRiskQuote({
              family: strictFamily,
              route,
              collateralAmount,
              debtBps: CREDIT_FIXED_DEBT_BPS_VALUE,
              executor: input.executor,
              runtimeEvidence: [],
              source: input.source,
              generation: input.source.generation,
              runtime: stateRuntime,
              control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 45_000 },
            });
            if (prefixRisk.status === "resolved") {
              return { kind: "quoted", amountOut: prefixRisk.amountOut };
            }
            if (prefixRisk.reasonCode.includes("risk-work:decode:") || prefixRisk.reasonCode.includes("reverted")) {
              return { kind: "revert" };
            }
            return { kind: "unprobeable" };
          } catch {
            return { kind: "unprobeable" };
          }
        };
      }
    }

    return {
      complete: compiledLegs.length > 0 && issues.length === 0,
      domain: "credit",
      isBatchProbeCredit: isBatchProbe,
      legs: compiledLegs,
      issues,
      ...(quoteExactCreditAtPrefixState ? { quoteExactCreditAtPrefixState } : {}),
    };
  }

  // Non-credit Swap / Protocol path: recover from authoritative `sqlSelectorModules` first,
  // falling back to caller-provided `selectorDefinitions` ONLY for unregistered/synthetic definitions.
  const authDef =
    mod?.definition && "programs" in mod.definition
      ? (mod.definition as SelectorNativeExecutionDefinition)
      : undefined;
  const def = authDef ?? input.selectorDefinitions?.get(sel);
  if (!def || !def.directState || (def.domain !== "swap" && def.domain !== "protocol")) {
    throw new ProductionCompilerWiringError(`missing registered family definition or unsupported domain for selector ${sel}`);
  }

  let sourceIdentity = input.sourceIdentity;
  if (!sourceIdentity) {
    if (input.resolveIdentity) {
      sourceIdentity = await input.resolveIdentity(def, input.edge, input.source, input.pinnedBlockHash);
    } else if (def.programs.some((p) => p.type === "independentIdentity") && input.readCall && input.readCode) {
      const reader = createSelectorIdentityRequestReader({
        source: input.source,
        read: input.readCall,
        readCode: input.readCode,
        ...(input.readStorage ? { readStorage: input.readStorage } : {}),
      });
      const res = await readSelectorSourceIdentity({
        definition: def,
        edge: input.edge,
        source: input.source,
        readRequests: reader,
      });
      sourceIdentity = res.matches[0];
    }
    if (!sourceIdentity) {
      const direct = issueDirectSelectorSourceIdentity({
        definition: def,
        edge: input.edge,
        source: input.source,
        ...(input.programKey ? { programKey: input.programKey } : {}),
      });
      sourceIdentity = direct.matches[0];
    }
  }

  const trial = compileSqlTrialLegs({
    definition: def,
    edge: input.edge,
    source: input.source,
    executor: input.executor,
    transactionOrigin: input.transactionOrigin,
    purpose: validPurpose,
    ...(input.programKey ? { programKey: input.programKey } : {}),
    ...(sourceIdentity ? { sourceIdentity } : {}),
    ...(input.bindingStore ? { bindingStore: input.bindingStore } : {}),
    ...(input.ignoreBindingCache ? { ignoreBindingCache: true } : {}),
  });

  return {
    complete: trial.complete,
    domain: def.domain,
    isBatchProbeCredit: false,
    legs: trial.legs.map((l: SqlQuoteTrialLeg) => ({
      programKey: l.programKey,
      tokenIn: l.tokenIn,
      tokenOut: l.tokenOut,
      leg: l.leg,
    })),
    issues: trial.issues,
  };
}
