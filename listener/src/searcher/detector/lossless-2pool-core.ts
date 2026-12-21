import { stateResourceSetsOverlap } from "../venues/route-state-resources.js";

export interface TwoPoolCoreEdgeLike {
  readonly id: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly resources: readonly string[];
}

export interface TwoPoolCoreOptions {
  readonly allowRepeatedPools?: boolean;
}

export interface TwoPoolCoreReductionResult {
  readonly keptEdgeIds: ReadonlySet<string>;
  readonly keptTokens: ReadonlySet<string>;
  readonly edgesBefore: number;
  readonly edgesAfter: number;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly iterations: number;
  readonly elapsedMs: number;
}

/**
 * Exact mathematical fixed-point 2-pool-core peeling over directed conversion edges.
 *
 * - When `allowRepeatedPools === true`, iteratively peels any token lacking both an
 *   active incoming edge and an active outgoing edge (`inDegree >= 1 && outDegree >= 1`).
 * - When `allowRepeatedPools !== true` (default `false`), a token `v` survives iff
 *   among active edges it has at least one compatible `(eIn, eOut)` pair whose physical/conflict
 *   state resource sets are disjoint (`!stateResourceSetsOverlap(eIn.resources, eOut.resources)`).
 *   1-hop self-loops (`tokenIn === tokenOut`) do not artificially satisfy `v`'s in/out degree
 *   unless at least two resource-disjoint self-loops exist on `v`.
 *
 * 100% lossless for every cycle of length >= 2 under `allowRepeatedPools === false`,
 * including `allowProtocolRepeats` protocol re-entry cycles and multi-coin LP `#lp-mint`/`#lp-burn` splits.
 */
export function computeLossless2PoolCore(
  edges: readonly TwoPoolCoreEdgeLike[],
  options?: TwoPoolCoreOptions,
): TwoPoolCoreReductionResult {
  const t0 = performance.now();
  const m = edges.length;
  if (m === 0) {
    return {
      keptEdgeIds: new Set<string>(),
      keptTokens: new Set<string>(),
      edgesBefore: 0,
      edgesAfter: 0,
      tokensBefore: 0,
      tokensAfter: 0,
      iterations: 0,
      elapsedMs: performance.now() - t0,
    };
  }

  const allowRepeatedPools = options?.allowRepeatedPools === true;

  const tokenIndexByName = new Map<string, number>();
  const tokenNames: string[] = [];
  const inEdgesByToken: number[][] = [];
  const outEdgesByToken: number[][] = [];
  const selfEdgesByToken: number[][] = [];

  const getTokenId = (raw: string): number => {
    const norm = raw.toLowerCase();
    const existing = tokenIndexByName.get(norm);
    if (existing !== undefined) return existing;
    const id = tokenNames.length;
    tokenIndexByName.set(norm, id);
    tokenNames.push(norm);
    inEdgesByToken.push([]);
    outEdgesByToken.push([]);
    selfEdgesByToken.push([]);
    return id;
  };

  const fromTok = new Int32Array(m);
  const toTok = new Int32Array(m);
  // >= 0: single-resource ID (fast O(deg) check); -1: multi-resource or empty resource list.
  const singleResId = new Int32Array(m);
  const resourceIndexByName = new Map<string, number>();

  for (let i = 0; i < m; i++) {
    const edge = edges[i]!;
    const u = getTokenId(edge.tokenIn);
    const v = getTokenId(edge.tokenOut);
    fromTok[i] = u;
    toTok[i] = v;
    if (u === v) {
      selfEdgesByToken[u]!.push(i);
    } else {
      outEdgesByToken[u]!.push(i);
      inEdgesByToken[v]!.push(i);
    }

    if (!allowRepeatedPools) {
      const res = edge.resources;
      if (res.length === 1) {
        const rk = res[0]!;
        let rid = resourceIndexByName.get(rk);
        if (rid === undefined) {
          rid = resourceIndexByName.size;
          resourceIndexByName.set(rk, rid);
        }
        singleResId[i] = rid;
      } else {
        singleResId[i] = -1;
      }
    }
  }

  const numTokens = tokenNames.length;
  const tokenAlive = new Uint8Array(numTokens);
  tokenAlive.fill(1);
  const edgeAlive = new Uint8Array(m);
  edgeAlive.fill(1);

  const edgesOverlap = (aIdx: number, bIdx: number): boolean => {
    const ra = singleResId[aIdx]!;
    const rb = singleResId[bIdx]!;
    if (ra >= 0 && rb >= 0) return ra === rb;
    return stateResourceSetsOverlap(edges[aIdx]!.resources, edges[bIdx]!.resources);
  };

  // Active witness pair (wa, wb) per token:
  // - When `allowRepeatedPools === true`: either `wa === wb` (an active self-loop) or `(wa=in, wb=out)`.
  // - When `allowRepeatedPools === false`: an active resource-disjoint `(s1, s2)` self-loop pair
  //   or `(eIn, eOut)` incoming/outgoing pair. Since edge endpoints and resource sets are immutable,
  //   if both `edgeAlive[wa]` and `edgeAlive[wb]` remain 1, `v` survives in O(1) without scanning hubs.
  const witnessA = new Int32Array(numTokens).fill(-1);
  const witnessB = new Int32Array(numTokens).fill(-1);

  const tokenSurvives = (v: number): boolean => {
    const wa = witnessA[v]!;
    const wb = witnessB[v]!;
    if (wa >= 0 && wb >= 0 && edgeAlive[wa] && edgeAlive[wb]) {
      return true;
    }

    const selfs = selfEdgesByToken[v]!;
    if (allowRepeatedPools) {
      for (let i = 0; i < selfs.length; i++) {
        const s = selfs[i]!;
        if (edgeAlive[s]) {
          witnessA[v] = s;
          witnessB[v] = s;
          return true;
        }
      }
      let activeIn = -1;
      const ins = inEdgesByToken[v]!;
      for (let i = 0; i < ins.length; i++) {
        const eIn = ins[i]!;
        if (edgeAlive[eIn]) {
          activeIn = eIn;
          break;
        }
      }
      if (activeIn < 0) return false;
      const outs = outEdgesByToken[v]!;
      for (let i = 0; i < outs.length; i++) {
        const eOut = outs[i]!;
        if (edgeAlive[eOut]) {
          witnessA[v] = activeIn;
          witnessB[v] = eOut;
          return true;
        }
      }
      return false;
    }

    if (selfs.length >= 2) {
      for (let i = 0; i < selfs.length; i++) {
        const s1 = selfs[i]!;
        if (!edgeAlive[s1]) continue;
        for (let j = i + 1; j < selfs.length; j++) {
          const s2 = selfs[j]!;
          if (!edgeAlive[s2]) continue;
          if (!edgesOverlap(s1, s2)) {
            witnessA[v] = s1;
            witnessB[v] = s2;
            return true;
          }
        }
      }
    }

    const ins = inEdgesByToken[v]!;
    const outs = outEdgesByToken[v]!;
    if (ins.length === 0 || outs.length === 0) return false;

    // Fast early-exit scan: find up to two distinct single-resource incoming edges (or note multi-resource).
    let singleIn1 = -1;
    let singleIn1Res = -2;
    let singleIn2 = -1;
    let firstAliveIn = -1;
    let hasNonSingleIn = false;

    for (let i = 0; i < ins.length; i++) {
      const eIdx = ins[i]!;
      if (!edgeAlive[eIdx]) continue;
      if (firstAliveIn < 0) firstAliveIn = eIdx;
      const r = singleResId[eIdx]!;
      if (r < 0) {
        hasNonSingleIn = true;
      } else if (singleIn1 < 0) {
        singleIn1 = eIdx;
        singleIn1Res = r;
      } else if (r !== singleIn1Res) {
        singleIn2 = eIdx;
        break;
      }
    }
    if (firstAliveIn < 0) return false;

    // If we already found two distinct single-resource incoming edges, ANY single-resource outgoing
    // edge cannot collide with both `singleIn1` and `singleIn2`!
    if (singleIn2 >= 0) {
      for (let j = 0; j < outs.length; j++) {
        const eOut = outs[j]!;
        if (!edgeAlive[eOut]) continue;
        if (!edgesOverlap(singleIn1, eOut)) {
          witnessA[v] = singleIn1;
          witnessB[v] = eOut;
          return true;
        }
        if (!edgesOverlap(singleIn2, eOut)) {
          witnessA[v] = singleIn2;
          witnessB[v] = eOut;
          return true;
        }
      }
    }

    let singleOut1 = -1;
    let singleOut1Res = -2;
    let singleOut2 = -1;
    let firstAliveOut = -1;
    let hasNonSingleOut = false;

    for (let j = 0; j < outs.length; j++) {
      const eOut = outs[j]!;
      if (!edgeAlive[eOut]) continue;
      if (firstAliveOut < 0) firstAliveOut = eOut;
      const r = singleResId[eOut]!;
      if (r < 0) {
        hasNonSingleOut = true;
      } else {
        if (singleIn1 >= 0 && r !== singleIn1Res) {
          witnessA[v] = singleIn1;
          witnessB[v] = eOut;
          return true;
        }
        if (singleOut1 < 0) {
          singleOut1 = eOut;
          singleOut1Res = r;
        } else if (r !== singleOut1Res) {
          singleOut2 = eOut;
          break;
        }
      }
    }
    if (firstAliveOut < 0) return false;

    if (!hasNonSingleIn && !hasNonSingleOut) {
      return false;
    }

    if (singleOut2 >= 0) {
      for (let i = 0; i < ins.length; i++) {
        const eIn = ins[i]!;
        if (!edgeAlive[eIn]) continue;
        if (!edgesOverlap(eIn, singleOut1)) {
          witnessA[v] = eIn;
          witnessB[v] = singleOut1;
          return true;
        }
        if (!edgesOverlap(eIn, singleOut2)) {
          witnessA[v] = eIn;
          witnessB[v] = singleOut2;
          return true;
        }
      }
    }

    for (let i = 0; i < ins.length; i++) {
      const eIn = ins[i]!;
      if (!edgeAlive[eIn]) continue;
      const inRes = edges[eIn]!.resources;
      for (let j = 0; j < outs.length; j++) {
        const eOut = outs[j]!;
        if (!edgeAlive[eOut]) continue;
        if (!stateResourceSetsOverlap(inRes, edges[eOut]!.resources)) {
          witnessA[v] = eIn;
          witnessB[v] = eOut;
          return true;
        }
      }
    }
    return false;
  };

  const inQueue = new Uint8Array(numTokens);
  const dirtyMark = new Uint8Array(numTokens);
  const dirtyList: number[] = [];
  let frontier: number[] = [];
  for (let v = 0; v < numTokens; v++) {
    if (!tokenSurvives(v)) {
      inQueue[v] = 1;
      frontier.push(v);
    }
  }

  let iterations = 0;
  while (frontier.length > 0) {
    iterations++;
    dirtyList.length = 0;
    for (let k = 0; k < frontier.length; k++) {
      const v = frontier[k]!;
      tokenAlive[v] = 0;

      const selfs = selfEdgesByToken[v]!;
      for (let i = 0; i < selfs.length; i++) {
        edgeAlive[selfs[i]!] = 0;
      }

      const ins = inEdgesByToken[v]!;
      for (let i = 0; i < ins.length; i++) {
        const eIdx = ins[i]!;
        if (!edgeAlive[eIdx]) continue;
        edgeAlive[eIdx] = 0;
        const u = fromTok[eIdx]!;
        if (tokenAlive[u] && !inQueue[u] && !dirtyMark[u]) {
          dirtyMark[u] = 1;
          dirtyList.push(u);
        }
      }

      const outs = outEdgesByToken[v]!;
      for (let i = 0; i < outs.length; i++) {
        const eIdx = outs[i]!;
        if (!edgeAlive[eIdx]) continue;
        edgeAlive[eIdx] = 0;
        const w = toTok[eIdx]!;
        if (tokenAlive[w] && !inQueue[w] && !dirtyMark[w]) {
          dirtyMark[w] = 1;
          dirtyList.push(w);
        }
      }
    }

    const nextFrontier: number[] = [];
    for (let i = 0; i < dirtyList.length; i++) {
      const u = dirtyList[i]!;
      dirtyMark[u] = 0;
      if (tokenAlive[u] && !inQueue[u] && !tokenSurvives(u)) {
        inQueue[u] = 1;
        nextFrontier.push(u);
      }
    }
    frontier = nextFrontier;
  }

  // Prune any remaining self-loop on a surviving token that lacks both a non-overlapping
  // active incoming/self predecessor and a non-overlapping active outgoing/self successor.
  if (!allowRepeatedPools) {
    for (let v = 0; v < numTokens; v++) {
      if (!tokenAlive[v]) continue;
      const selfs = selfEdgesByToken[v]!;
      if (selfs.length === 0) continue;
      const ins = inEdgesByToken[v]!;
      const outs = outEdgesByToken[v]!;
      for (let i = 0; i < selfs.length; i++) {
        const s = selfs[i]!;
        if (!edgeAlive[s]) continue;
        let hasPred = false;
        for (let j = 0; j < ins.length && !hasPred; j++) {
          const eIn = ins[j]!;
          if (edgeAlive[eIn] && !edgesOverlap(eIn, s)) hasPred = true;
        }
        for (let j = 0; j < selfs.length && !hasPred; j++) {
          const s2 = selfs[j]!;
          if (s2 !== s && edgeAlive[s2] && !edgesOverlap(s2, s)) hasPred = true;
        }
        if (!hasPred) {
          edgeAlive[s] = 0;
          continue;
        }
        let hasSucc = false;
        for (let j = 0; j < outs.length && !hasSucc; j++) {
          const eOut = outs[j]!;
          if (edgeAlive[eOut] && !edgesOverlap(s, eOut)) hasSucc = true;
        }
        for (let j = 0; j < selfs.length && !hasSucc; j++) {
          const s2 = selfs[j]!;
          if (s2 !== s && edgeAlive[s2] && !edgesOverlap(s, s2)) hasSucc = true;
        }
        if (!hasSucc) {
          edgeAlive[s] = 0;
        }
      }
    }
  }

  const keptEdgeIds = new Set<string>();
  const keptTokens = new Set<string>();
  let edgesAfter = 0;
  for (let i = 0; i < m; i++) {
    if (!edgeAlive[i]) continue;
    edgesAfter++;
    keptEdgeIds.add(edges[i]!.id);
    keptTokens.add(tokenNames[fromTok[i]!]!);
    keptTokens.add(tokenNames[toTok[i]!]!);
  }

  return {
    keptEdgeIds,
    keptTokens,
    edgesBefore: m,
    edgesAfter,
    tokensBefore: numTokens,
    tokensAfter: keptTokens.size,
    iterations,
    elapsedMs: performance.now() - t0,
  };
}
