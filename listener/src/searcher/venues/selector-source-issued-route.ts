import { assertVerifiedSelectorSourceCall, type VerifiedSelectorSourceCall } from './selector-source-call-witness.js';
import { issueSqlFamilyAlternatives } from './selector-native-sql-live-materializer.js';
import { compileSqlTrialLegs } from './selector-native-sql-trial.js';
import {
  readSelectorSourceIdentity,
  issueDirectSelectorSourceIdentity,
  reissueSelectorSourceIdentityAtSource,
  createSelectorIdentityRequestReader,
  type SelectorSourceIdentity,
  type VerifiedV4PoolKeyTuple,
} from './selector-source-identity.js';
import { selectExecutionPrograms, findExecutionProgram } from './selector-program-role.js';
import { hashCanonical } from './canonical-value.js';
import { buildFamilyRouteGraphView } from '../adapter-family-graph-runtime.js';
import { prepareCreditFamilyRoutes, projectCreditRouteGraph } from '../adapter-credit-runtime.js';
import { selectorSourceGraphNomination, assertSelectorSourceGraphMatches } from './selector-source-graph.js';
import type { LiveCandidateExecutionOptimization } from './declarative-immutable-topology.js';

export class SelectorSourceRouteUnavailable extends Error {}

const definitionHashes = new WeakMap<object, string>();
const edgeHashes = new WeakMap<object, string>();
function memoCanonicalHash(cache: WeakMap<object, string>, value: object): string {
  const hit = cache.get(value);
  if (hit !== undefined) return hit;
  const digest = hashCanonical(value as any);
  if (Object.isFrozen(value)) cache.set(value, digest);
  return digest;
}

/** Cache only routes already issued by the normal current-source lifecycle.
 * No SQL row can populate this cache; a different pin drops all old entries. */
export function createSelectorCurrentSourceRouteCache() {
  let pin = '', pending = new Map<string, Promise<Awaited<ReturnType<typeof issueSelectorCurrentSourceRoutes>>>>();
  // Pool identity metadata (token0, token1, fee, coins, poolKey) is immutable
  // on-chain across blocks, so once verified it can be re-stamped to the current
  // source without repeating immutable identity eth_calls.
  const verifiedIdentities = new Map<string, SelectorSourceIdentity>();
  return (input: Parameters<typeof issueSelectorCurrentSourceRoutes>[0]) => {
    input.signal?.throwIfAborted();
    const at = `${input.source.number}:${input.source.hash.toLowerCase()}:${input.source.generation}`;
    if (at !== pin) { pin = at; pending = new Map(); }
    const owned = pending;
    const defHash = memoCanonicalHash(definitionHashes, input.definition);
    const edgeHash = memoCanonicalHash(edgeHashes, input.edge);
    const identityCacheKey = `${defHash}:${edgeHash}:${input.catalog.catalogHash}`;
    const tupleVal = input.directExecution ? input.verifiedPoolKeyTuple : undefined;
    const tupleKey = tupleVal === undefined
      ? ''
      : (tupleVal && typeof tupleVal === 'object'
          ? JSON.stringify([
              tupleVal.currency0,
              tupleVal.currency1,
              `${typeof tupleVal.fee}:${String(tupleVal.fee)}`,
              `${typeof tupleVal.tickSpacing}:${String(tupleVal.tickSpacing)}`,
              tupleVal.hooks,
            ])
          : String(tupleVal));
    const optKey = input.liveOptimization
      ? `opt:${input.liveOptimization.streamlineExactClearApproval ? 1 : 0}:${input.liveOptimization.persistentEnsureAllowance ? 1 : 0}:${input.liveOptimization.elideEnclosingFlowBoundaryChecks ? 1 : 0}:${
          input.liveOptimization.foldedStaticCallResults
            ? [...input.liveOptimization.foldedStaticCallResults.entries()]
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([k, v]) => `${k}=${v}`)
                .join(",")
            : ""
        }`
      : 'std';
    const key = `${identityCacheKey}:` +
      `${input.executor.toLowerCase()}:${input.transactionOrigin.toLowerCase()}:${input.directExecution ? 'direct' : 'identity'}:${input.programKey ?? ''}:${optKey}:${tupleKey}`;
    let result = owned.get(key);
    if (!result) {
      const canReuseIdentity = !input.directExecution && input.readIdentityRequests === undefined &&
        input.cachedSourceIdentity === undefined;
      const cachedIdentity = canReuseIdentity ? verifiedIdentities.get(identityCacheKey) : undefined;
      result = issueSelectorCurrentSourceRoutes({
        ...input,
        ...(cachedIdentity ? { cachedSourceIdentity: cachedIdentity } : {}),
        ...(canReuseIdentity && !cachedIdentity ? {
          onVerifiedIdentity: (verified: SelectorSourceIdentity) => {
            if (!verifiedIdentities.has(identityCacheKey)) verifiedIdentities.set(identityCacheKey, verified);
          },
        } : {}),
      });
      owned.set(key, result);
      void result.catch(() => { if (owned.get(key) === result) owned.delete(key); });
    }
    return result.then(value => { input.signal?.throwIfAborted(); return value; });
  };
}

/** Current independent identity confirms pool ownership and direction only;
 * execution is uniquely determined by the selector's single execution template. */
export async function issueSelectorCurrentSourceRoutes(input: Parameters<typeof issueSqlFamilyAlternatives>[0] & {
  readonly readIdentityRequests?: ReturnType<typeof createSelectorIdentityRequestReader>;
  readonly directExecution?: boolean;
  readonly verifiedPoolKeyTuple?: VerifiedV4PoolKeyTuple;
  readonly cachedSourceIdentity?: SelectorSourceIdentity;
  readonly onVerifiedIdentity?: (identity: SelectorSourceIdentity) => void;
  readonly liveOptimization?: LiveCandidateExecutionOptimization;
}) {
  selectExecutionPrograms(input.definition);
  if (input.programKey !== undefined && !findExecutionProgram(input.definition, input.programKey)) {
    throw Error('unknown selector execution program: ' + input.programKey);
  }
  const hasIdentity = input.definition.programs.some(p => p.type === 'independentIdentity');
  let result: Awaited<ReturnType<typeof issueSqlFamilyAlternatives>>;
  const issues: string[] = [];
  if (input.directExecution) {
    const identity = issueDirectSelectorSourceIdentity({
      definition: input.definition,
      edge: input.edge,
      source: input.source,
      ...(input.programKey === undefined ? {} : { programKey: input.programKey }),
      ...(input.verifiedPoolKeyTuple === undefined ? {} : { verifiedPoolKeyTuple: input.verifiedPoolKeyTuple }),
    });
    issues.push(...identity.issues);
    if (identity.matches.length !== 1) {
      return {
        alternatives: [] as Awaited<ReturnType<typeof issueSqlFamilyAlternatives>>['alternatives'],
        issues: issues.length ? issues : ['edge did not match direct execution binding'],
      };
    }
    result = await issueSqlFamilyAlternatives({
      ...input,
      sourceIdentity: identity.matches[0],
      sourceWitness: undefined,
      matchPriceTrial: false,
      liveOptimization: input.liveOptimization,
    });
    issues.push(...result.issues);
  } else if (!hasIdentity) {
    result = await issueSqlFamilyAlternatives({
      ...input,
      ...(input.definition.directState ? { directSourceEdge: true } : {}),
      sourceIdentity: undefined,
      sourceWitness: undefined,
      matchPriceTrial: false,
      liveOptimization: input.liveOptimization,
    });
    issues.push(...result.issues);
  } else {
    let sourceIdentity = input.cachedSourceIdentity
      ? reissueSelectorSourceIdentityAtSource(input.cachedSourceIdentity, input.source)
      : undefined;
    if (!sourceIdentity) {
      const identity = await readSelectorSourceIdentity({
        definition: input.definition,
        edge: input.edge,
        source: input.source,
        signal: input.signal,
        readRequests: input.readIdentityRequests ?? createSelectorIdentityRequestReader(input),
      });
      issues.push(...identity.issues);
      if (identity.matches.length !== 1) {
        return {
          alternatives: [] as Awaited<ReturnType<typeof issueSqlFamilyAlternatives>>['alternatives'],
          issues: issues.length ? issues : ['edge did not match selector identity'],
        };
      }
      sourceIdentity = identity.matches[0]!;
      input.onVerifiedIdentity?.(sourceIdentity);
    }
    result = await issueSqlFamilyAlternatives({
      ...input,
      sourceIdentity,
      sourceWitness: undefined,
      matchPriceTrial: false,
      liveOptimization: input.liveOptimization,
    });
    issues.push(...result.issues);
  }
  const alternatives: Awaited<ReturnType<typeof issueSqlFamilyAlternatives>>['alternatives'] = [];
  const seenKeys = new Set<string>();
  for (const route of result.alternatives) {
    if (!findExecutionProgram(input.definition, route.programKey) || seenKeys.has(route.programKey)) {
      throw Error('source issuer returned unknown or duplicate execution template');
    }
    if (input.programKey !== undefined && route.programKey !== input.programKey) {
      throw Error('source issuer returned non-requested execution template');
    }
    seenKeys.add(route.programKey);
    const strictFamily = input.catalog.forStrictFamily(route.instance.familyId);
    const graph = strictFamily.plugin.manifest.domain === 'credit'
      ? buildFamilyRouteGraphView({
          routes: [],
          creditRoutes: prepareCreditFamilyRoutes({
            family: strictFamily,
            instance: route.instance,
            source: input.source,
            generation: input.source.generation,
          }).routes.map(r => projectCreditRouteGraph({ family: strictFamily, route: r })),
        }).edges
      : (() => {
          const family = input.catalog.forFamily(route.instance.familyId);
          return buildFamilyRouteGraphView({
            routes: route.instance.routes.map((r, i) => ({
              family, descriptor: route.instance.descriptor, route: r, handle: route.instance.routeHandles[i]!,
            })),
          }).edges;
        })();
    if (graph.length !== 1) throw new SelectorSourceRouteUnavailable('source execution did not produce one direction');
    if (input.definition.directState) {
      try { assertSelectorSourceGraphMatches(selectorSourceGraphNomination(input.definition, input.edge), graph[0]!); }
      catch (error) { throw new SelectorSourceRouteUnavailable(String(error)); }
    }
    alternatives.push(route);
  }
  return { alternatives, issues };
}

/** Source-declared execution authenticated by an independent mined action. */
export async function issueSelectorSourceRoutes(input: Parameters<typeof issueSqlFamilyAlternatives>[0] & {
  readonly sourceWitness: VerifiedSelectorSourceCall;
}) {
  if (!input.definition.directState) throw Error('source execution is not declared');
  selectExecutionPrograms(input.definition);
  assertVerifiedSelectorSourceCall(input.sourceWitness, {
    edge: input.edge,
    source: input.source,
    discoveryRuleHash: input.definition.directState.discoveryRuleHash,
  });
  const locator = input.edge.executionParamEvidence;
  if (locator?.consensus !== 'uniform' || locator.txHash !== input.sourceWitness.txHash || locator.callPath !== input.sourceWitness.callPath) {
    throw Error('source execution locator differs from independently verified action');
  }
  const trial = compileSqlTrialLegs(input);
  if (trial.legs.length < 1) {
    throw new SelectorSourceRouteUnavailable('source execution has no encodable price variant: ' + trial.issues.join('; '));
  }
  const result = await issueSqlFamilyAlternatives({
    ...input,
    matchPriceTrial: true,
    read: async () => { throw Error('source execution must not read legacy binding getters'); },
  });
  for (const issued of result.alternatives) {
    const expected = trial.legs.find(leg => leg.programKey === issued.programKey);
    if (!expected || issued.program !== expected.leg.program) {
      throw Error('source-issued execution differs from the startup-price program');
    }
  }
  return result;
}
