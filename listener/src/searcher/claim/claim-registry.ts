import { getAddress, Interface, ZeroAddress } from "ethers";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import type { TokenEdge } from "../planner/token-graph.js";
import {
  PoolLegRefreshIndex,
  observePoolLegRefresh,
  type PoolActivityRule,
  type PoolLegBinding,
} from "../pool-leg-refresh.js";
import type { BlockTouchedObservation } from "../blockscan-touched-state.js";
import type { ObservedLogLike } from "../backrun/victim-touch.js";
import type { LoadedTouchBindingsTable } from "../parquet-edge-touch-bindings.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import type { SqlExtraPoolTouch } from "../strict-production-runtime-session.js";
import { postEthSimulateV1 } from "../venues/declarative-claim-proof.js";
import type { FamilyId } from "../venues/adapter-family-identifiers.js";
import type { ClaimFamilyPlugin, ClaimIdentitySide } from "../venues/adapter-family-plugin.js";
import type {
  AdapterRequest,
  AdapterRequestResult,
  CanonicalSource,
} from "../venues/adapter-request-program.js";
import type { CanonicalValue } from "../venues/canonical-value.js";

const ZERO_ADDR = ZeroAddress.toLowerCase();
const TRANSFER_TOPIC0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const APPROVAL_TOPIC0 = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const WETH_DEPOSIT_TOPIC0 = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WETH_WITHDRAWAL_TOPIC0 = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
const ORDINARY_ERC20_TOPIC0S = new Set([
  TRANSFER_TOPIC0,
  APPROVAL_TOPIC0,
  WETH_DEPOSIT_TOPIC0,
  WETH_WITHDRAWAL_TOPIC0,
]);
const EAGER_VERIFY_DEFAULT_THRESHOLD = 256;
const DEFAULT_IDENTITY_BATCH_SIZE = 128;

export interface RegisteredClaimFamily {
  readonly familyId: FamilyId;
  readonly selector: string;
  readonly actionAdapterId: string;
  readonly claim: ClaimFamilyPlugin["claim"];
}

export interface ClaimReadyEdgeLike {
  readonly candidateInstanceKey?: string;
  readonly canonicalEdgeId?: string;
  readonly adapterId?: string;
  readonly selector?: string;
  readonly poolAddress?: string;
  readonly target?: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
}

export interface ClaimTargetCandidate {
  readonly targetKey: string;
  readonly familyId: FamilyId;
  readonly target: string;
  readonly candidateTokens: readonly string[];
  readonly sourceEdgeKeys: readonly string[];
}

export interface ClaimInstance {
  readonly instanceId: string;
  readonly familyId: FamilyId;
  readonly selector: string;
  readonly actionAdapterId: string;
  readonly target: string;
  readonly sideKey: string;
  readonly tokenOut: string;
  readonly otherTokens: readonly string[];
  readonly metadata?: CanonicalValue;
  readonly sourceEdgeKeys: readonly string[];
  readonly claim: ClaimFamilyPlugin["claim"];
}

export type ClaimEthCallBatchTransport = (input: {
  readonly calls: readonly { readonly id: string; readonly to: string; readonly data: string }[];
  readonly source: CanonicalSource;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}) => Promise<readonly AdapterRequestResult[]>;

export interface BuildClaimRegistryOptions {
  readonly edges: readonly (TokenEdge | SqlPriceEdge | ClaimReadyEdgeLike)[];
  readonly claimFamilies?: readonly RegisteredClaimFamily[];
  readonly selectorByAdapterId?: ReadonlyMap<string, string>;
  readonly selectorByEdgeKey?: ReadonlyMap<string, string>;
  readonly touchBindings?: Pick<LoadedTouchBindingsTable, "sqlExtraPoolTouches">;
  readonly extraPoolTouches?: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  /** Optional pre-declared external token balance dependencies (token -> dependency entries). */
  readonly tokenDependencies?: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  readonly source?: CanonicalSource;
  readonly rpcUrl?: string;
  readonly ethCallBatch?: ClaimEthCallBatchTransport;
  /** Eagerly verifies all targets at build time when true, skips until dirty when false,
   * or auto (eager <= 256 targets, lazy-on-dirty for larger Ready sets). */
  readonly verifyEagerly?: boolean | "auto";
  readonly signal?: AbortSignal;
}

function normAddr(addr: string): string | null {
  try {
    const out = getAddress(addr).toLowerCase();
    return out === ZERO_ADDR ? null : out;
  } catch {
    return null;
  }
}

export function loadRegisteredClaimFamiliesFromCatalog(): readonly RegisteredClaimFamily[] {
  const out: RegisteredClaimFamily[] = [];
  for (const entry of GENERATED_PRODUCTION_FAMILY_ENTRIES) {
    const mod = entry.module.selectorFamilyModule;
    if (!mod.activation.enabled) continue;
    if (mod.definition.domain !== "claim" || mod.plugin.manifest.domain !== "claim") continue;
    if (!("claim" in mod.plugin) || mod.plugin.claim === undefined) continue;
    const actionAdapterId = mod.plugin.manifest.ownedActionAdapterIds[0];
    if (!actionAdapterId) continue;
    out.push(
      Object.freeze({
        familyId: mod.plugin.manifest.familyId,
        selector: mod.definition.selector.toLowerCase(),
        actionAdapterId,
        claim: mod.plugin.claim,
      }),
    );
  }
  return Object.freeze(out);
}

export function buildCatalogSelectorByAdapterId(): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const entry of GENERATED_PRODUCTION_FAMILY_ENTRIES) {
    const mod = entry.module.selectorFamilyModule;
    const sel = mod.definition.selector.toLowerCase();
    for (const adapterId of mod.plugin.manifest.ownedActionAdapterIds) {
      map.set(adapterId, sel);
    }
  }
  return map;
}

export function createJsonRpcClaimBatchTransport(rpcUrl: string): ClaimEthCallBatchTransport {
  return async ({ calls, source, signal, timeoutMs }) => {
    const dedupCalls: { key: string; to: string; data: string }[] = [];
    const byKey = new Map<string, number>();
    const requestIndices: number[] = [];
    for (const call of calls) {
      const k = `${call.to.toLowerCase()}:${call.data.toLowerCase()}`;
      let idx = byKey.get(k);
      if (idx === undefined) {
        idx = dedupCalls.length;
        byKey.set(k, idx);
        dedupCalls.push({ key: k, to: call.to, data: call.data });
      }
      requestIndices.push(idx);
    }

    const dedupResults: Array<{ ok: boolean; data: string }> = new Array(dedupCalls.length);
    for (let start = 0; start < dedupCalls.length; start += DEFAULT_IDENTITY_BATCH_SIZE) {
      const slice = dedupCalls.slice(start, start + DEFAULT_IDENTITY_BATCH_SIZE);
      const simCalls = await postEthSimulateV1({
        rpcUrl,
        blockStateCalls: [
          {
            calls: slice.map((c) => ({
              from: "0x0000000000000000000000000000000000000001",
              to: c.to,
              data: c.data,
              value: "0x0",
              gas: "0x493e0",
              gasPrice: "0x0",
            })),
          },
        ],
        sourceHash: source.hash,
        signal,
        timeoutMs: timeoutMs ?? 10_000,
      });
      if (simCalls.length !== slice.length) {
        throw new Error("claim identity batch eth_simulateV1 result length mismatch");
      }
      for (let i = 0; i < slice.length; i++) {
        const res = simCalls[i]!;
        dedupResults[start + i] = {
          ok: res.status === "0x1",
          data: typeof res.returnData === "string" ? res.returnData.toLowerCase() : "0x",
        };
      }
    }

    const provenance = Object.freeze({
      kind: "revm-strict",
      fingerprint: `claim-identity:${source.hash.toLowerCase()}`,
    });
    return calls.map((call, idx) => {
      const res = dedupResults[requestIndices[idx]!]!;
      if (!res.ok) {
        return Object.freeze({
          id: call.id,
          ok: false as const,
          source,
          failure: "rpc" as const,
        });
      }
      return Object.freeze({
        id: call.id,
        ok: true as const,
        completion: "returned" as const,
        source,
        provenance,
        data: res.data,
      });
    });
  };
}

function isOrdinaryNonPairTokenLog(
  obs: BlockTouchedObservation,
  knownPairSet: ReadonlySet<string>,
): boolean {
  if (obs.kind !== "log") return false;
  const topic0 = obs.topics[0]?.toLowerCase();
  if (!topic0 || !ORDINARY_ERC20_TOPIC0S.has(topic0)) return false;
  // WETH Deposit/Withdrawal only affect one holder (topics[1]).
  if (topic0 === WETH_DEPOSIT_TOPIC0 || topic0 === WETH_WITHDRAWAL_TOPIC0) {
    const holderTopic = obs.topics[1];
    if (typeof holderTopic === "string" && holderTopic.length === 66) {
      const holder = `0x${holderTopic.slice(-40)}`.toLowerCase();
      return !knownPairSet.has(holder);
    }
    return false;
  }
  // Standard Transfer/Approval between two non-pair addresses never changes any pair's balance
  // and pairs themselves are already tracked via `asset-transfer-endpoint`.
  return true;
}

/**
 * Registry of claim target candidates and verified ClaimInstances derived from
 * the Ready edge table + enabled `domain: "claim"` families.
 *
 * Dirtiness rule (documented):
 *   A claim instance `(target P, tokenOut T)` is marked dirty when a block or victim log/call
 *   touches:
 *     1. `P` directly (`call-target`, `log-emitter`, `asset-transfer-endpoint` for `T`, plus
 *        any `extraPoolTouches` attached to `P`'s own Ready edges), OR
 *     2. any declared external state dependency of `T` derived from `touchBindings` /
 *        `extraPoolTouches` of Ready edges touching `T` whose touch set references `T`
 *        (e.g. eETH edges referencing both `eETH` and EtherFi `LiquidityPool`), OR
 *     3. token `T`'s contract itself via a direct call or non-ordinary ERC20 Transfer/Approval log
 *        (fallback when no touch-binding external dependency entry exists).
 */
export class ClaimRegistry {
  readonly families: readonly RegisteredClaimFamily[];
  readonly targets: readonly ClaimTargetCandidate[];
  private readonly targetByKey: ReadonlyMap<string, ClaimTargetCandidate>;
  private readonly familyById: ReadonlyMap<FamilyId, RegisteredClaimFamily>;
  private readonly targetKeysByToken: ReadonlyMap<string, readonly string[]>;
  private readonly knownPairAddresses: ReadonlySet<string>;
  private readonly pairAndDependencyIndex: PoolLegRefreshIndex;
  private readonly tokenContractIndex: PoolLegRefreshIndex;
  private readonly verifiedByTargetKey = new Map<string, readonly ClaimInstance[]>();
  private readonly rejectedTargetKeys = new Set<string>();
  private readonly ethCallBatch?: ClaimEthCallBatchTransport;

  private constructor(input: {
    readonly families: readonly RegisteredClaimFamily[];
    readonly targets: readonly ClaimTargetCandidate[];
    readonly targetByKey: ReadonlyMap<string, ClaimTargetCandidate>;
    readonly familyById: ReadonlyMap<FamilyId, RegisteredClaimFamily>;
    readonly targetKeysByToken: ReadonlyMap<string, readonly string[]>;
    readonly knownPairAddresses: ReadonlySet<string>;
    readonly pairAndDependencyIndex: PoolLegRefreshIndex;
    readonly tokenContractIndex: PoolLegRefreshIndex;
    readonly ethCallBatch?: ClaimEthCallBatchTransport;
  }) {
    this.families = input.families;
    this.targets = input.targets;
    this.targetByKey = input.targetByKey;
    this.familyById = input.familyById;
    this.targetKeysByToken = input.targetKeysByToken;
    this.knownPairAddresses = input.knownPairAddresses;
    this.pairAndDependencyIndex = input.pairAndDependencyIndex;
    this.tokenContractIndex = input.tokenContractIndex;
    this.ethCallBatch = input.ethCallBatch;
  }

  static async build(options: BuildClaimRegistryOptions): Promise<ClaimRegistry> {
    const families = options.claimFamilies ?? loadRegisteredClaimFamiliesFromCatalog();
    const selectorByAdapterId = options.selectorByAdapterId ?? buildCatalogSelectorByAdapterId();
    const familyById = new Map(families.map((f) => [f.familyId, f]));

    const resolveSelector = (edge: TokenEdge | SqlPriceEdge | ClaimReadyEdgeLike): string | null => {
      const explicitKey =
        (edge as ClaimReadyEdgeLike).canonicalEdgeId ??
        (edge as ClaimReadyEdgeLike).candidateInstanceKey;
      if (explicitKey && options.selectorByEdgeKey?.has(explicitKey)) {
        return options.selectorByEdgeKey.get(explicitKey)!.toLowerCase();
      }
      if (typeof (edge as SqlPriceEdge).selector === "string") {
        return (edge as SqlPriceEdge).selector.toLowerCase();
      }
      if (typeof (edge as TokenEdge).adapterId === "string") {
        return selectorByAdapterId.get((edge as TokenEdge).adapterId) ?? null;
      }
      return null;
    };

    const resolveTarget = (edge: TokenEdge | SqlPriceEdge | ClaimReadyEdgeLike): string | null => {
      const raw = (edge as SqlPriceEdge).poolAddress ?? (edge as TokenEdge).target;
      return typeof raw === "string" ? normAddr(raw) : null;
    };

    const resolveEdgeKey = (
      edge: TokenEdge | SqlPriceEdge | ClaimReadyEdgeLike,
      selector: string | null,
      target: string | null,
    ): string => {
      return (
        (edge as ClaimReadyEdgeLike).canonicalEdgeId ??
        (edge as ClaimReadyEdgeLike).candidateInstanceKey ??
        `${selector ?? "edge"}:${target ?? "0x"}:${edge.tokenIn.toLowerCase()}:${edge.tokenOut.toLowerCase()}`
      );
    };

    // Derive external token dependencies purely from data (touchBindings + extraPoolTouches + explicit map).
    const externalDepsByToken = new Map<string, Map<string, SqlExtraPoolTouch>>();
    const addTokenDep = (token: string, touch: SqlExtraPoolTouch): void => {
      const tokLow = normAddr(token);
      const depAddr = normAddr(touch.poolAddress);
      if (!tokLow || !depAddr || depAddr === tokLow) return;
      let byKey = externalDepsByToken.get(tokLow);
      if (!byKey) {
        byKey = new Map();
        externalDepsByToken.set(tokLow, byKey);
      }
      const depKey = `${depAddr}:${touch.poolId ?? ""}:${touch.poolNamespace ?? ""}`;
      if (!byKey.has(depKey)) {
        byKey.set(depKey, {
          poolAddress: depAddr,
          ...(touch.poolId !== undefined ? { poolId: touch.poolId } : {}),
          ...(touch.poolNamespace !== undefined ? { poolNamespace: touch.poolNamespace } : {}),
          ...(touch.activity !== undefined ? { activity: touch.activity } : {}),
        });
      }
    };

    if (options.tokenDependencies) {
      for (const [token, touches] of options.tokenDependencies) {
        for (const t of touches) addTokenDep(token, t);
      }
    }

    const extraTouchesByEdge = (edgeKey: string): readonly SqlExtraPoolTouch[] => {
      const fromTb = options.touchBindings?.sqlExtraPoolTouches.get(edgeKey);
      const fromOpt = options.extraPoolTouches?.get(edgeKey);
      if (!fromTb?.length) return fromOpt ?? [];
      if (!fromOpt?.length) return fromTb;
      return [...fromTb, ...fromOpt];
    };

    // Pass 1: collect co-occurring token external dependencies & claim targets from Ready edges.
    type MutableTarget = {
      readonly familyId: FamilyId;
      readonly target: string;
      readonly tokens: Set<string>;
      readonly edgeKeys: Set<string>;
    };
    const mutableTargets = new Map<string, MutableTarget>();

    const familiesBySelector = new Map<string, RegisteredClaimFamily[]>();
    for (const family of families) {
      if (family.claim.targetSource.kind !== "ready-edge-pools") continue;
      for (const sel of family.claim.targetSource.selectors) {
        const low = sel.toLowerCase();
        const arr = familiesBySelector.get(low);
        if (arr) arr.push(family);
        else familiesBySelector.set(low, [family]);
      }
    }

    for (const edge of options.edges) {
      const sel = resolveSelector(edge);
      const target = resolveTarget(edge);
      const tIn = normAddr(edge.tokenIn);
      const tOut = normAddr(edge.tokenOut);
      const edgeKey = resolveEdgeKey(edge, sel, target);
      const extras = extraTouchesByEdge(edgeKey);

      if (extras.length > 0 && (tIn || tOut)) {
        const extraAddrs = new Set(extras.map((x) => normAddr(x.poolAddress)).filter(Boolean));
        for (const tok of [tIn, tOut]) {
          if (!tok) continue;
          // Record token co-dependencies whenever the touch set includes the token itself
          // (direct evidence from execution trace that token state crosses external contracts).
          if (extraAddrs.has(tok)) {
            for (const touch of extras) addTokenDep(tok, touch);
          }
        }
      }

      if (!sel || !target) continue;
      const matchingFamilies = familiesBySelector.get(sel);
      if (!matchingFamilies) continue;
      for (const family of matchingFamilies) {
        const targetKey = `${family.familyId}\0${target}`;
        let acc = mutableTargets.get(targetKey);
        if (!acc) {
          acc = {
            familyId: family.familyId,
            target,
            tokens: new Set(),
            edgeKeys: new Set(),
          };
          mutableTargets.set(targetKey, acc);
        }
        if (tIn) acc.tokens.add(tIn);
        if (tOut) acc.tokens.add(tOut);
        acc.edgeKeys.add(edgeKey);
      }
    }

    const targets: ClaimTargetCandidate[] = [];
    const targetByKey = new Map<string, ClaimTargetCandidate>();
    const targetKeysByToken = new Map<string, Set<string>>();
    const knownPairAddresses = new Set<string>();
    const pairAndDepBindings: PoolLegBinding[] = [];
    const tokenBindings: PoolLegBinding[] = [];

    for (const [targetKey, acc] of mutableTargets) {
      const candidateTokens = Object.freeze([...acc.tokens].sort());
      const sourceEdgeKeys = Object.freeze([...acc.edgeKeys].sort());
      const rec: ClaimTargetCandidate = Object.freeze({
        targetKey,
        familyId: acc.familyId,
        target: acc.target,
        candidateTokens,
        sourceEdgeKeys,
      });
      targets.push(rec);
      targetByKey.set(targetKey, rec);
      knownPairAddresses.add(acc.target);

      // 1. Direct target P binding (with asset-transfer-endpoint for its candidate tokens)
      pairAndDepBindings.push({
        legId: targetKey,
        stateKey: targetKey,
        poolAddress: acc.target,
        activity: {
          on: ["call-target", "log-emitter", "asset-transfer-endpoint"],
          assets: candidateTokens,
        },
      });

      // 1b. Extra touches explicitly owned by target P's Ready edges
      const targetExtrasSeen = new Set<string>();
      for (const edgeKey of sourceEdgeKeys) {
        for (const extra of extraTouchesByEdge(edgeKey)) {
          const depAddr = normAddr(extra.poolAddress);
          if (!depAddr || depAddr === acc.target) continue;
          const k = `${depAddr}:${extra.poolId ?? ""}`;
          if (targetExtrasSeen.has(k)) continue;
          targetExtrasSeen.add(k);
          pairAndDepBindings.push({
            legId: targetKey,
            stateKey: targetKey,
            poolAddress: depAddr,
            poolId: extra.poolId ?? null,
            poolNamespace: extra.poolNamespace ?? null,
            activity: extra.activity ?? {
              on: extra.poolId != null ? ["pool-id-event"] : ["call-target", "log-emitter"],
              assets: [],
            },
          });
        }
      }

      // 2. External state dependencies derived from token T touch bindings + 3. Token T fallback
      for (const tok of candidateTokens) {
        let tkSet = targetKeysByToken.get(tok);
        if (!tkSet) {
          tkSet = new Set();
          targetKeysByToken.set(tok, tkSet);
        }
        tkSet.add(targetKey);

        tokenBindings.push({
          legId: targetKey,
          stateKey: targetKey,
          poolAddress: tok,
          activity: {
            on: ["call-target", "log-emitter"],
            assets: [],
          },
        });

        const deps = externalDepsByToken.get(tok);
        if (deps) {
          for (const dep of deps.values()) {
            const depAddr = normAddr(dep.poolAddress);
            if (!depAddr || depAddr === acc.target || depAddr === tok) continue;
            pairAndDepBindings.push({
              legId: targetKey,
              stateKey: targetKey,
              poolAddress: depAddr,
              poolId: dep.poolId ?? null,
              poolNamespace: dep.poolNamespace ?? null,
              activity: dep.activity ?? {
                on: dep.poolId != null ? ["pool-id-event"] : ["call-target", "log-emitter"],
                assets: [],
              },
            });
          }
        }
      }
    }

    targets.sort((a, b) => a.targetKey.localeCompare(b.targetKey));
    const frozenTokenMap = new Map(
      [...targetKeysByToken].map(([tok, set]) => [tok, Object.freeze([...set].sort())]),
    );

    const ethCallBatch =
      options.ethCallBatch ??
      (options.rpcUrl ? createJsonRpcClaimBatchTransport(options.rpcUrl) : undefined);

    const registry = new ClaimRegistry({
      families,
      targets: Object.freeze(targets),
      targetByKey,
      familyById,
      targetKeysByToken: frozenTokenMap,
      knownPairAddresses,
      pairAndDependencyIndex: new PoolLegRefreshIndex(pairAndDepBindings),
      tokenContractIndex: new PoolLegRefreshIndex(tokenBindings),
      ethCallBatch,
    });

    const shouldEagerVerify =
      options.verifyEagerly === true ||
      (options.verifyEagerly !== false &&
        targets.length > 0 &&
        targets.length <= EAGER_VERIFY_DEFAULT_THRESHOLD &&
        ethCallBatch !== undefined &&
        options.source !== undefined);

    if (shouldEagerVerify && options.source) {
      await registry.verifyTargets(
        targets.map((t) => t.targetKey),
        options.source,
        { signal: options.signal },
      );
    }

    return registry;
  }

  getVerifiedInstances(): readonly ClaimInstance[] {
    const out: ClaimInstance[] = [];
    for (const rows of this.verifiedByTargetKey.values()) {
      out.push(...rows);
    }
    return Object.freeze(out);
  }

  /** All physical claim target and external touch-dependency addresses tracked by this registry. */
  dependencyAddresses(): readonly string[] {
    return Object.freeze([...this.pairAndDependencyIndex.addresses]);
  }

  getInstancesForToken(token: string): readonly ClaimInstance[] {
    const low = normAddr(token);
    if (!low) return [];
    const keys = this.targetKeysByToken.get(low);
    if (!keys) return [];
    const out: ClaimInstance[] = [];
    for (const key of keys) {
      const verified = this.verifiedByTargetKey.get(key);
      if (!verified) continue;
      for (const inst of verified) {
        if (inst.tokenOut === low) out.push(inst);
      }
    }
    return out;
  }

  /** Registers pre-verified instances directly (primarily for unit tests). */
  seedVerifiedTarget(targetKey: string, sides: readonly ClaimIdentitySide[]): readonly ClaimInstance[] {
    const candidate = this.targetByKey.get(targetKey);
    const family = candidate ? this.familyById.get(candidate.familyId) : undefined;
    if (!candidate || !family) throw new Error(`unknown claim target key ${targetKey}`);
    return this.commitVerifiedSides(candidate, family, sides);
  }

  private commitVerifiedSides(
    candidate: ClaimTargetCandidate,
    family: RegisteredClaimFamily,
    sides: readonly ClaimIdentitySide[],
  ): readonly ClaimInstance[] {
    const allSideTokens = sides.map((s) => s.tokenOut.toLowerCase());
    const allKnownTokens = [...new Set([...allSideTokens, ...candidate.candidateTokens])];
    const instances = Object.freeze(
      sides.map((side) => {
        const tokenOut = side.tokenOut.toLowerCase();
        const otherTokens = Object.freeze(allKnownTokens.filter((t) => t !== tokenOut));
        return Object.freeze({
          instanceId: `${candidate.familyId}:${candidate.target}:${side.sideKey}`,
          familyId: candidate.familyId,
          selector: family.selector,
          actionAdapterId: family.actionAdapterId,
          target: candidate.target,
          sideKey: side.sideKey,
          tokenOut,
          otherTokens,
          ...(side.metadata === undefined ? {} : { metadata: side.metadata }),
          sourceEdgeKeys: candidate.sourceEdgeKeys,
          claim: family.claim,
        });
      }),
    );
    this.verifiedByTargetKey.set(candidate.targetKey, instances);
    return instances;
  }

  /**
   * Verifies identity (`claim.identity`) at most once per `(familyId, target)` for
   * the specified targetKeys and returns all verified `ClaimInstance`s.
   */
  async verifyTargets(
    targetKeys: readonly string[],
    source: CanonicalSource,
    options?: {
      readonly ethCallBatch?: ClaimEthCallBatchTransport;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    },
  ): Promise<readonly ClaimInstance[]> {
    const pending: {
      candidate: ClaimTargetCandidate;
      family: RegisteredClaimFamily;
      requests: readonly AdapterRequest[];
    }[] = [];

    const seenKeys = new Set<string>();
    for (const targetKey of targetKeys) {
      if (seenKeys.has(targetKey)) continue;
      seenKeys.add(targetKey);
      if (this.verifiedByTargetKey.has(targetKey) || this.rejectedTargetKeys.has(targetKey)) {
        continue;
      }
      const candidate = this.targetByKey.get(targetKey);
      const family = candidate ? this.familyById.get(candidate.familyId) : undefined;
      if (!candidate || !family) continue;
      const requests = family.claim.identity.buildRequests({
        target: candidate.target,
        source,
      });
      pending.push({ candidate, family, requests });
    }

    if (pending.length > 0) {
      const batch = options?.ethCallBatch ?? this.ethCallBatch;
      if (!batch) {
        throw new Error("claim registry requires ethCallBatch or rpcUrl to verify claim identities");
      }
      const flatCalls: { id: string; to: string; data: string }[] = [];
      const sliceByItem: { start: number; count: number }[] = [];
      for (const item of pending) {
        const start = flatCalls.length;
        for (const req of item.requests) {
          if (req.kind !== "eth-call") {
            throw new Error(`unsupported claim identity request kind ${req.kind}`);
          }
          flatCalls.push({
            id: `${item.candidate.targetKey}:${req.id}`,
            to: req.to,
            data: req.data,
          });
        }
        sliceByItem.push({ start, count: item.requests.length });
      }
      const results = await batch({
        calls: flatCalls,
        source,
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      });
      for (let i = 0; i < pending.length; i++) {
        const { candidate, family, requests } = pending[i]!;
        const { start, count } = sliceByItem[i]!;
        const slice = results.slice(start, start + count);
        const mapped: AdapterRequestResult[] = slice.map((r, j) => {
          const origId = requests[j]!.id;
          return r.ok
            ? Object.freeze({ ...r, id: origId })
            : Object.freeze({ ...r, id: origId });
        });
        try {
          const sides = family.claim.identity.decode({
            target: candidate.target,
            source,
            results: mapped,
          });
          this.commitVerifiedSides(candidate, family, sides);
        } catch {
          // Cache invalid non-conforming target permanently only if calls were not transient RPC failures.
          const transientFailure = mapped.some((r) => !r.ok && r.failure === "rpc");
          if (!transientFailure) {
            this.rejectedTargetKeys.add(candidate.targetKey);
          }
        }
      }
    }

    const verified: ClaimInstance[] = [];
    for (const key of seenKeys) {
      const rows = this.verifiedByTargetKey.get(key);
      if (rows) verified.push(...rows);
    }
    return Object.freeze(verified);
  }

  /**
   * Resolves dirty targetKeys from arbitrary block/victim observations via `PoolLegRefreshIndex` +
   * `observePoolLegRefresh` cleanly without triggering on ordinary unrelated token transfers.
   */
  findDirtyTargetKeysFromObservations(
    observations: readonly BlockTouchedObservation[],
  ): readonly string[] {
    const dirty = new Set<string>();
    for (const obs of observations) {
      const pairHits = observePoolLegRefresh(this.pairAndDependencyIndex, obs);
      for (const id of pairHits.legIds) dirty.add(id);

      if (obs.kind === "call" || !isOrdinaryNonPairTokenLog(obs, this.knownPairAddresses)) {
        const tokenHits = observePoolLegRefresh(this.tokenContractIndex, obs);
        for (const id of tokenHits.legIds) dirty.add(id);
      }
    }
    return Object.freeze([...dirty].sort());
  }

  /** Convenience helper for BlockScan raw touched addresses + logs or Backrun victim logs. */
  findDirtyTargetKeys(input: {
    readonly logs?: readonly ObservedLogLike[];
    readonly calledAddresses?: readonly string[];
    readonly touchedAddresses?: readonly string[];
  }): readonly string[] {
    const observations: BlockTouchedObservation[] = [];
    for (const log of input.logs ?? []) {
      const addr = normAddr(log.address);
      if (!addr) continue;
      observations.push({
        kind: "log",
        address: addr,
        topics: Array.isArray(log.topics) ? log.topics.map((t) => String(t).toLowerCase()) : [],
        data: typeof log.data === "string" ? log.data.toLowerCase() : "0x",
        ...(typeof log.transactionHash === "string"
          ? { transactionHash: log.transactionHash.toLowerCase() }
          : {}),
      });
    }
    for (const rawAddr of input.calledAddresses ?? []) {
      const addr = normAddr(rawAddr);
      if (!addr) continue;
      observations.push({ kind: "call", target: addr, data: "0x" });
    }
    for (const rawAddr of input.touchedAddresses ?? []) {
      const addr = normAddr(rawAddr);
      if (!addr) continue;
      // Touched non-call/passive state or BlockScan touched address set entry: check calls + target keys.
      observations.push({ kind: "call", target: addr, data: "0x" });
    }
    return this.findDirtyTargetKeysFromObservations(observations);
  }

  /**
   * Resolves dirty targetKeys -> verifies any unverified identities once -> returns verified
   * `ClaimInstance[]` ready for `readClaimSurplus`.
   */
  async resolveDirtyInstances(input: {
    readonly observations?: readonly BlockTouchedObservation[];
    readonly logs?: readonly ObservedLogLike[];
    readonly calledAddresses?: readonly string[];
    readonly touchedAddresses?: readonly string[];
    readonly targetKeys?: readonly string[];
    readonly source: CanonicalSource;
    readonly ethCallBatch?: ClaimEthCallBatchTransport;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  }): Promise<readonly ClaimInstance[]> {
    const keys =
      input.targetKeys ??
      (input.observations
        ? this.findDirtyTargetKeysFromObservations(input.observations)
        : this.findDirtyTargetKeys({
            logs: input.logs,
            calledAddresses: input.calledAddresses,
            touchedAddresses: input.touchedAddresses,
          }));
    if (keys.length === 0) return [];
    return this.verifyTargets(keys, input.source, {
      ethCallBatch: input.ethCallBatch,
      signal: input.signal,
      timeoutMs: input.timeoutMs,
    });
  }
}

export const claimRegistryTokenHelpers = {
  normAddr,
  erc20TransferTopic0: TRANSFER_TOPIC0,
  erc20BalanceInterface: new Interface(["function balanceOf(address) view returns (uint256)"]),
};
