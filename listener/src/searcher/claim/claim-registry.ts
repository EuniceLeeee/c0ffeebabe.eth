import { getAddress, Interface, ZeroAddress } from "ethers";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import type { PoolLegRefreshIndex } from "../pool-leg-refresh.js";
import type { BlockTouchedObservation } from "../blockscan-touched-state.js";
import type { ObservedLogLike } from "../backrun/victim-touch.js";
import type {
  ClaimBindingEntry,
  ClaimBindingStoreDocument,
  ClaimInstanceRow,
  ClaimTouchBindingRow,
  LoadedClaimBindingStore,
  LoadedClaimTouchBindingsTable,
} from "../sql-claim-tables.js";
import type { FamilyId } from "../venues/adapter-family-identifiers.js";
import type { ClaimFamilyPlugin } from "../venues/adapter-family-plugin.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { CanonicalValue } from "../venues/canonical-value.js";
import {
  buildClaimRefreshIndicesFromTables,
  evaluateClaimRefreshObservations,
} from "./claim-touch-bindings.js";

const ZERO_ADDR = ZeroAddress.toLowerCase();
const TRANSFER_TOPIC0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export interface RegisteredClaimFamily {
  readonly familyId: FamilyId;
  readonly selector: string;
  readonly actionAdapterId: string;
  readonly claim: ClaimFamilyPlugin["claim"];
}

export interface ClaimTargetCandidate {
  readonly targetKey: string;
  readonly actionGroupKey: string;
  readonly familyId: FamilyId;
  readonly selector: string;
  readonly target: string;
  readonly candidateTokens: readonly string[];
  readonly claimInstanceKeys: readonly string[];
}

export interface ClaimInstance {
  readonly instanceId: string;
  readonly claimInstanceKey: string;
  readonly actionGroupKey: string;
  readonly familyId: FamilyId;
  readonly selector: string;
  readonly actionAdapterId: string;
  readonly target: string;
  readonly sideKey: string;
  readonly tokenOut: string;
  readonly otherTokens: readonly string[];
  readonly programId: string;
  readonly programKey: string;
  readonly metadata: CanonicalValue;
  readonly claim: ClaimFamilyPlugin["claim"];
}

export interface BuildClaimRegistryOptions {
  /** Independent Claim SQL instances (`claim-instances.ndjson.gz`). */
  readonly claimInstances: readonly ClaimInstanceRow[];
  /** Verified Gate 2+3+4 Claim bindings (`claim-bindings.json`). */
  readonly claimBindings?:
    | LoadedClaimBindingStore
    | ClaimBindingStoreDocument
    | Readonly<Record<string, ClaimBindingEntry>>;
  /** Verified Gate 4 independent Claim touch bindings (`claim-touch-bindings.ndjson.gz`). */
  readonly claimTouchBindings?: LoadedClaimTouchBindingsTable | ReadonlyMap<string, ClaimTouchBindingRow>;
  /** Optional environment map overriding per-selector `SEARCHER_FAMILY_SELECTOR_*_ENABLED` flags. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly claimFamilies?: readonly RegisteredClaimFamily[];
}

function normAddr(addr: string): string | null {
  try {
    const out = getAddress(addr).toLowerCase();
    return out === ZERO_ADDR ? null : out;
  } catch {
    return null;
  }
}

export function loadRegisteredClaimFamiliesFromCatalog(
  env?: Readonly<Record<string, string | undefined>>,
): readonly RegisteredClaimFamily[] {
  const out: RegisteredClaimFamily[] = [];
  for (const entry of GENERATED_PRODUCTION_FAMILY_ENTRIES) {
    const mod = entry.module.selectorFamilyModule;
    if (mod.definition.domain !== "claim" || mod.plugin.manifest.domain !== "claim") continue;
    const envVal = env && mod.activation.envKey ? env[mod.activation.envKey] : undefined;
    const enabled =
      envVal !== undefined ? envVal === "1" : mod.activation.enabled;
    if (!enabled) continue;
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

/**
 * Zero-Identity-RPC Claim Registry loaded strictly from the 3 independent verified Claim tables:
 *   1. `claim-instances.ndjson.gz`
 *   2. `acceptance/claim-bindings.json`
 *   3. `acceptance/tables/touch-bindings/claim-touch-bindings.ndjson.gz`
 *
 * Never reads Swap `candidate-instances`, never copies Swap `extraPoolTouches`,
 * and issues 0 `token0()/token1()` identity RPCs at startup or on the hot path.
 */
export class ClaimRegistry {
  readonly families: readonly RegisteredClaimFamily[];
  readonly targets: readonly ClaimTargetCandidate[];
  private readonly instances: readonly ClaimInstance[];
  private readonly instancesByGroup: ReadonlyMap<string, readonly ClaimInstance[]>;
  private readonly instancesByToken: ReadonlyMap<string, readonly ClaimInstance[]>;
  private readonly refreshIndices: {
    readonly pairAndDependencyIndex: PoolLegRefreshIndex;
    readonly tokenContractIndex: PoolLegRefreshIndex;
    readonly knownTargets: ReadonlySet<string>;
  };

  private constructor(input: {
    readonly families: readonly RegisteredClaimFamily[];
    readonly targets: readonly ClaimTargetCandidate[];
    readonly instances: readonly ClaimInstance[];
    readonly instancesByGroup: ReadonlyMap<string, readonly ClaimInstance[]>;
    readonly instancesByToken: ReadonlyMap<string, readonly ClaimInstance[]>;
    readonly refreshIndices: {
      readonly pairAndDependencyIndex: PoolLegRefreshIndex;
      readonly tokenContractIndex: PoolLegRefreshIndex;
      readonly knownTargets: ReadonlySet<string>;
    };
  }) {
    this.families = input.families;
    this.targets = input.targets;
    this.instances = input.instances;
    this.instancesByGroup = input.instancesByGroup;
    this.instancesByToken = input.instancesByToken;
    this.refreshIndices = input.refreshIndices;
  }

  static async build(options: BuildClaimRegistryOptions): Promise<ClaimRegistry> {
    return ClaimRegistry.buildSync(options);
  }

  static buildSync(options: BuildClaimRegistryOptions): ClaimRegistry {
    const families = options.claimFamilies ?? loadRegisteredClaimFamiliesFromCatalog(options.env);
    const familyBySelector = new Map(families.map((f) => [f.selector.toLowerCase(), f]));

    const rawBindings: Readonly<Record<string, ClaimBindingEntry>> =
      options.claimBindings &&
      typeof options.claimBindings === "object" &&
      "doc" in options.claimBindings &&
      (options.claimBindings as LoadedClaimBindingStore).doc?.format === "claim-bindings/v1"
        ? (options.claimBindings as LoadedClaimBindingStore).doc.entries
        : options.claimBindings &&
            typeof options.claimBindings === "object" &&
            "format" in options.claimBindings &&
            (options.claimBindings as ClaimBindingStoreDocument).format === "claim-bindings/v1"
          ? (options.claimBindings as ClaimBindingStoreDocument).entries
          : ((options.claimBindings as Readonly<Record<string, ClaimBindingEntry>> | undefined) ?? {});

    const touchMap: ReadonlyMap<string, ClaimTouchBindingRow> =
      options.claimTouchBindings instanceof Map
        ? options.claimTouchBindings
        : options.claimTouchBindings && "rowsByKey" in options.claimTouchBindings
          ? (options.claimTouchBindings as LoadedClaimTouchBindingsTable).rowsByKey
          : new Map<string, ClaimTouchBindingRow>();

    const activeInstances: ClaimInstance[] = [];
    const activeRowsForIndex: ClaimInstanceRow[] = [];
    const byGroup = new Map<string, ClaimInstance[]>();
    const byToken = new Map<string, ClaimInstance[]>();
    const groupTargetMeta = new Map<
      string,
      {
        readonly familyId: FamilyId;
        readonly selector: string;
        readonly target: string;
        readonly tokens: Set<string>;
        readonly keys: Set<string>;
      }
    >();

    for (const row of options.claimInstances) {
      const sel = row.selector.toLowerCase();
      const family = familyBySelector.get(sel);
      if (!family) continue;
      const binding = rawBindings[row.claimInstanceKey];
      if (!binding) continue;
      const touchRow = touchMap.get(row.claimInstanceKey);
      if (touchRow?.quarantined) continue;

      const targetLow = row.target.toLowerCase();
      const tokenOutLow = row.tokenOut.toLowerCase();
      const groupKey = binding.actionGroupKey;
      const mergedMetadata: Record<string, unknown> = {
        ...binding.metadata,
        programId: binding.programId,
      };

      const inst: ClaimInstance = Object.freeze({
        instanceId: row.claimInstanceKey,
        claimInstanceKey: row.claimInstanceKey,
        actionGroupKey: groupKey,
        familyId: family.familyId,
        selector: sel,
        actionAdapterId: family.actionAdapterId,
        target: targetLow,
        sideKey: binding.sideKey,
        tokenOut: tokenOutLow,
        otherTokens: Object.freeze(binding.otherTokens.map((t) => t.toLowerCase())),
        programId: binding.programId,
        programKey: binding.programKey,
        metadata: Object.freeze(mergedMetadata) as CanonicalValue,
        claim: family.claim,
      });

      activeInstances.push(inst);
      activeRowsForIndex.push(row);

      let gList = byGroup.get(groupKey);
      if (!gList) {
        gList = [];
        byGroup.set(groupKey, gList);
      }
      gList.push(inst);

      let tList = byToken.get(tokenOutLow);
      if (!tList) {
        tList = [];
        byToken.set(tokenOutLow, tList);
      }
      tList.push(inst);

      let gMeta = groupTargetMeta.get(groupKey);
      if (!gMeta) {
        gMeta = {
          familyId: family.familyId,
          selector: sel,
          target: targetLow,
          tokens: new Set(),
          keys: new Set(),
        };
        groupTargetMeta.set(groupKey, gMeta);
      }
      if (tokenOutLow !== ZERO_ADDR) gMeta.tokens.add(tokenOutLow);
      for (const o of inst.otherTokens) {
        if (o !== ZERO_ADDR) gMeta.tokens.add(o);
      }
      gMeta.keys.add(row.claimInstanceKey);
    }

    const targets: ClaimTargetCandidate[] = [];
    for (const [groupKey, meta] of groupTargetMeta.entries()) {
      targets.push(
        Object.freeze({
          targetKey: groupKey,
          actionGroupKey: groupKey,
          familyId: meta.familyId,
          selector: meta.selector,
          target: meta.target,
          candidateTokens: Object.freeze([...meta.tokens].sort()),
          claimInstanceKeys: Object.freeze([...meta.keys].sort()),
        }),
      );
    }
    targets.sort((a, b) => a.actionGroupKey.localeCompare(b.actionGroupKey));

    const frozenByGroup = new Map<string, readonly ClaimInstance[]>();
    for (const [k, list] of byGroup.entries()) {
      list.sort((a, b) => a.claimInstanceKey.localeCompare(b.claimInstanceKey));
      frozenByGroup.set(k, Object.freeze(list));
    }
    const frozenByToken = new Map<string, readonly ClaimInstance[]>();
    for (const [k, list] of byToken.entries()) {
      list.sort((a, b) => a.claimInstanceKey.localeCompare(b.claimInstanceKey));
      frozenByToken.set(k, Object.freeze(list));
    }
    activeInstances.sort((a, b) => a.claimInstanceKey.localeCompare(b.claimInstanceKey));

    const refreshIndices = buildClaimRefreshIndicesFromTables({
      instances: activeRowsForIndex,
      bindings: rawBindings,
      touchBindingsByKey: touchMap,
    });

    return new ClaimRegistry({
      families,
      targets: Object.freeze(targets),
      instances: Object.freeze(activeInstances),
      instancesByGroup: frozenByGroup,
      instancesByToken: frozenByToken,
      refreshIndices,
    });
  }

  getVerifiedInstances(): readonly ClaimInstance[] {
    return this.instances;
  }

  getInstancesForActionGroup(actionGroupKey: string): readonly ClaimInstance[] {
    return this.instancesByGroup.get(actionGroupKey) ?? [];
  }

  /** All physical claim target and external touch-dependency addresses tracked by this registry. */
  dependencyAddresses(): readonly string[] {
    return Object.freeze([...this.refreshIndices.pairAndDependencyIndex.addresses]);
  }

  getInstancesForToken(token: string): readonly ClaimInstance[] {
    const low = normAddr(token);
    if (!low) return [];
    return this.instancesByToken.get(low) ?? [];
  }

  /**
   * Resolves dirty `actionGroupKey`s from block/victim observations via the exact same
   * `PoolLegRefreshIndex` audited by Gate 4.
   */
  findDirtyTargetKeysFromObservations(
    observations: readonly BlockTouchedObservation[],
  ): readonly string[] {
    const hits = evaluateClaimRefreshObservations(this.refreshIndices, observations);
    return Object.freeze([...hits].sort());
  }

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
      observations.push({ kind: "call", target: addr, data: "0x" });
    }
    return this.findDirtyTargetKeysFromObservations(observations);
  }

  /**
   * Zero-RPC hot-path resolution: returns ALL verified `ClaimInstance`s belonging to every
   * dirty `actionGroupKey` (so multi-side groups read both sides together for deficit checking).
   */
  async resolveDirtyInstances(input: {
    readonly observations?: readonly BlockTouchedObservation[];
    readonly logs?: readonly ObservedLogLike[];
    readonly calledAddresses?: readonly string[];
    readonly touchedAddresses?: readonly string[];
    readonly targetKeys?: readonly string[];
    readonly source?: CanonicalSource;
  }): Promise<readonly ClaimInstance[]> {
    const groupKeys =
      input.targetKeys ??
      (input.observations
        ? this.findDirtyTargetKeysFromObservations(input.observations)
        : this.findDirtyTargetKeys({
            logs: input.logs,
            calledAddresses: input.calledAddresses,
            touchedAddresses: input.touchedAddresses,
          }));
    if (groupKeys.length === 0) return [];
    const out: ClaimInstance[] = [];
    const seen = new Set<string>();
    for (const gk of groupKeys) {
      if (seen.has(gk)) continue;
      seen.add(gk);
      const rows = this.instancesByGroup.get(gk);
      if (rows) out.push(...rows);
    }
    return Object.freeze(out);
  }
}

export const claimRegistryTokenHelpers = {
  normAddr,
  erc20TransferTopic0: TRANSFER_TOPIC0,
  erc20BalanceInterface: new Interface(["function balanceOf(address) view returns (uint256)"]),
};
