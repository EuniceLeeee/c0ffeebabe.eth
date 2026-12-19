import type { BlockTouchedStateKeyResolver } from "../blockscan-touched-state.js";

/** A victim-simulation log, as returned by `eth_simulateV1`. */
export interface ObservedLogLike {
  readonly address: string;
  readonly topics?: readonly string[];
  readonly data?: string;
  readonly transactionHash?: string;
}

/** Edges whose pricing state the victim transaction may have changed. */
export interface VictimLogImpact {
  /** All impacted routable edges, direct physical hits first. */
  readonly triggeredEdgeIds: readonly string[];
  /** Edges whose own pool emitted (or was the endpoint of) a log. */
  readonly directPhysicalEdgeIds: readonly string[];
  /** Edges reached only through a declared dependency (oracle, shared state). */
  readonly dependencyEdgeIds: readonly string[];
  /** Verified top-level call dependencies, including cold strict legs eligible for preparation. */
  readonly callTargetEdgeIds?: readonly string[];
  /** Unfiltered physical + dependency edge hits (including standby/unquoted edges) for cache invalidation. */
  readonly rawTouchedEdgeIds?: readonly string[];
  /** Unfiltered physical pool keys touched by the victim logs. */
  readonly rawTouchedPoolKeys?: readonly string[];
  /** Unfiltered lowercase contract addresses that emitted logs during victim simulation. */
  readonly rawTouchedAddresses?: readonly string[];
  /**
   * Edges whose dynamic bindings were invalidated by a simulated `invalidate-bindings` log
   * in this victim transaction. Scoped strictly to this single evaluation overlay — never
   * committed to Live global state until the transaction is mined in a canonical block.
   */
  readonly invalidatedEdgeIds?: readonly string[];
}

/**
 * Classify victim-simulation logs with the BlockScan runtime's own touch resolver
 * (`StrictProductionRuntimeRoot.resolveBlockTouchedStateKeys`). Block advance and
 * victim triggering therefore share one log-to-edge interpretation; only the
 * consumer differs (the base table vs. a read-only overlay).
 */
export function classifyVictimLogs(input: {
  readonly resolver: BlockTouchedStateKeyResolver;
  /** Pre-victim source block the overlay is applied on. */
  readonly source: { readonly number: number; readonly hash: string };
  readonly logs: readonly ObservedLogLike[];
  /** True for edges the overlay graph can route and probe. */
  readonly isRoutable: (edgeId: string) => boolean;
  /** Optional predicate for strictly 1:1 constant-price contracts (e.g. canonical WETH9). */
  readonly isNonPriceImpactEdge?: (edgeId: string) => boolean;
  /** Optional top-level victim `tx.to` for verified 0-log `call-target` oracle/PropAMM feeders. */
  readonly victimCallTarget?: string | null;
  /** Optional top-level victim `tx.from`. */
  readonly victimSender?: string | null;
  /** Exact per-edge lookup for verified 0-log `call-target` oracle/PropAMM feeders (never router fan-out). */
  readonly resolveCallTargetEdges?: (targetAddress: string, senderAddress?: string | null) => readonly string[];
  /** True for dormant/standby conversion edges eligible to wake up in Round 2 when hit by a verified `call-target`. */
  readonly isWakeableViaCallTarget?: (edgeId: string) => boolean;
}): VictimLogImpact {
  const direct = new Set<string>();
  const dependency = new Set<string>();
  const callTargets = new Set<string>();
  const rawEdges = new Set<string>();
  const rawPools = new Set<string>();
  const rawAddresses = new Set<string>();
  const invalidatedEdges = new Set<string>();
  const block = { number: input.source.number, hash: input.source.hash.toLowerCase() };
  for (const raw of input.logs) {
    if (typeof raw.address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(raw.address)) continue;
    const addrLower = raw.address.toLowerCase();
    rawAddresses.add(addrLower);
    const topics = Array.isArray(raw.topics) ? raw.topics.map((t) => String(t).toLowerCase()) : [];
    const observation = {
      kind: "log" as const,
      address: addrLower,
      topics,
      data: typeof raw.data === "string" ? raw.data.toLowerCase() : "0x",
      ...(typeof raw.transactionHash === "string" ? { transactionHash: raw.transactionHash.toLowerCase() } : {}),
    };
    let fallbackOnly: Set<string> | undefined;
    const physical: string[] = [];
    const keys = input.resolver(
      observation,
      block,
      (poolObs) => {
        if (poolObs.invalidatedLegIds && poolObs.invalidatedLegIds.length > 0) {
          for (const invId of poolObs.invalidatedLegIds) invalidatedEdges.add(invId);
        }
        if (poolObs.fallbackLegIds.length > 0) {
          const directSet = new Set(poolObs.directLegIds);
          for (const fid of poolObs.fallbackLegIds) {
            if (!directSet.has(fid)) {
              (fallbackOnly ??= new Set()).add(fid);
            }
          }
        }
      },
      (ids, poolKeys) => {
        for (const id of ids) {
          physical.push(id);
          rawEdges.add(id);
        }
        if (poolKeys) {
          for (const pk of poolKeys) rawPools.add(pk);
        }
      },
    );
    for (const id of keys) rawEdges.add(id);
    const physicalSet = new Set(physical);
    for (const id of physical) {
      if (fallbackOnly?.has(id) || input.isNonPriceImpactEdge?.(id)) continue;
      if (input.isRoutable(id)) direct.add(id);
    }
    for (const id of keys) {
      if (
        physicalSet.has(id) ||
        direct.has(id) ||
        fallbackOnly?.has(id) ||
        input.isNonPriceImpactEdge?.(id) ||
        !input.isRoutable(id)
      ) {
        continue;
      }
      dependency.add(id);
    }
  }
  if (
    typeof input.victimCallTarget === "string" &&
    /^0x[0-9a-fA-F]{40}$/.test(input.victimCallTarget) &&
    !/^0x0{40}$/i.test(input.victimCallTarget) &&
    input.resolveCallTargetEdges
  ) {
    const callTargetLower = input.victimCallTarget.toLowerCase();
    const senderLower =
      typeof input.victimSender === "string" && /^0x[0-9a-fA-F]{40}$/.test(input.victimSender)
        ? input.victimSender.toLowerCase()
        : null;
    const callTargetEdges = input.resolveCallTargetEdges(callTargetLower, senderLower);
    if (callTargetEdges.length > 0) {
      rawAddresses.add(callTargetLower);
      for (const id of callTargetEdges) {
        rawEdges.add(id);
        if (direct.has(id) || input.isNonPriceImpactEdge?.(id)) continue;
        if (input.isRoutable(id) || input.isWakeableViaCallTarget?.(id)) {
          callTargets.add(id);
          dependency.add(id);
        }
      }
    }
  }
  for (const id of invalidatedEdges) {
    direct.delete(id);
    dependency.delete(id);
    callTargets.delete(id);
  }
  for (const id of direct) dependency.delete(id);
  const directPhysicalEdgeIds = [...direct];
  const dependencyEdgeIds = [...dependency];
  return {
    triggeredEdgeIds: [...directPhysicalEdgeIds, ...dependencyEdgeIds],
    directPhysicalEdgeIds,
    dependencyEdgeIds,
    ...(callTargets.size ? { callTargetEdgeIds: [...callTargets] } : {}),
    ...(invalidatedEdges.size ? { invalidatedEdgeIds: [...invalidatedEdges] } : {}),
    rawTouchedEdgeIds: [...rawEdges],
    rawTouchedPoolKeys: [...rawPools],
    rawTouchedAddresses: [...rawAddresses],
  };
}
