import { ZeroAddress } from 'ethers';
import { ADDR } from '../../shared/constants/addresses.js';
import { fastLowerAddress } from './address-fast.js';
import { selectExecutionPrograms } from './selector-program-role.js';
import { selectorExecutionResourceKey } from './selector-execution-keys.js';
import type { AllowedTaxonomy } from './route-leg-adapter.js';
import type { SelectorNativeExecutionDefinition } from './selector-native-definition.js';
import type { SqlLiveEdgeCoordinates } from './selector-native-sql-live-binding.js';
import type { TokenEdge } from '../planner/token-graph.js';

interface CachedGraphNominationMeta {
  readonly taxonomy: AllowedTaxonomy;
  readonly hasLegacyExecutionAssets: boolean;
  readonly allowsNativeAssets: boolean;
}
const graphNominationMetaCache = new WeakMap<SelectorNativeExecutionDefinition, CachedGraphNominationMeta>();
const WETH_LOWER = ADDR.WETH.toLowerCase();

function graphNominationMeta(definition: SelectorNativeExecutionDefinition): CachedGraphNominationMeta {
  const frozen = Object.isFrozen(definition);
  if (frozen) {
    const cached = graphNominationMetaCache.get(definition);
    if (cached !== undefined) return cached;
  }
  const execEntries = selectExecutionPrograms(definition);
  const allDirections = execEntries.flatMap(({ program }) => program.routes?.directions ?? []);
  if (!allDirections.length || execEntries.some(({ program }) => !Array.isArray(program.routes?.directions) || !program.routes!.directions.length)) {
    throw Error('source graph lacks declared route taxonomy');
  }
  const taxonomies = allDirections.map((d: any) => d?.taxonomy);
  const taxonomy = taxonomies[0];
  if (!taxonomy || taxonomies.some(t => JSON.stringify(t) !== JSON.stringify(taxonomy))) {
    throw Error('source graph taxonomy cannot be projected without identity');
  }
  const hasLegacyExecutionAssets = allDirections.some((d: any) => d?.executionAssets !== undefined);
  const hasIdentityNative = definition.programs.some(
    p => p.type === 'independentIdentity' && (p.binding?.descriptor as any)?.allowNativeToken === true,
  );
  const hasProjectionNative = execEntries.some(({ program }) => (program.projection?.descriptor as any)?.allowNativeToken === true);
  const allowsNativeAssets = Boolean(definition.managerCustody) || hasLegacyExecutionAssets || hasIdentityNative || hasProjectionNative;
  const meta: CachedGraphNominationMeta = { taxonomy, hasLegacyExecutionAssets, allowsNativeAssets };
  if (frozen) graphNominationMetaCache.set(definition, meta);
  return meta;
}

/** Candidate topology only. This never reads a pool, creates a handle, or
 * treats SQL token coordinates as independent identity proof. */
export function selectorSourceGraphNomination(definition: SelectorNativeExecutionDefinition, edge: SqlLiveEdgeCoordinates) {
  const state = definition.directState;
  if (!state || edge.chainId !== 1 || edge.selector !== definition.selector ||
      edge.tokenInId != null || edge.tokenOutId != null ||
      (state.poolId ? (!edge.poolId || (edge.poolNamespace != null && edge.poolNamespace !== state.poolNamespace)) : (edge.poolId != null || edge.poolNamespace != null))) {
    selectExecutionPrograms(definition);
    throw Error('source graph physical pool scope differs');
  }
  const { taxonomy, hasLegacyExecutionAssets, allowsNativeAssets } = graphNominationMeta(definition);
  const asset = (value: string) => {
    const normalized = fastLowerAddress(value);
    if (normalized === ZeroAddress) {
      if (!allowsNativeAssets) throw Error('zero token address requires declared native execution support');
      return hasLegacyExecutionAssets ? WETH_LOWER : normalized;
    }
    return normalized;
  };
  const graph = {
    tokenIn: asset(edge.tokenIn),
    tokenOut: asset(edge.tokenOut),
    slotKind: taxonomy.slotKind,
    ...(taxonomy.protocolAction ? { protocolAction: taxonomy.protocolAction } : {}),
    stateResourceKey: selectorExecutionResourceKey({
      chainId: edge.chainId,
      target: edge.poolAddress,
      ...(state.poolId ? { poolId: edge.poolId!, poolNamespace: state.poolNamespace } : {}),
    }),
  };
  if (graph.tokenIn === graph.tokenOut) throw Error('source graph asset boundary collapses the direction');
  return graph;
}

export function assertSelectorSourceGraphMatches(expected: ReturnType<typeof selectorSourceGraphNomination>, actual: TokenEdge): void {
  for (const key of ['tokenIn', 'tokenOut', 'slotKind', 'protocolAction', 'stateResourceKey'] as const) {
    if (expected[key] !== (['tokenIn', 'tokenOut'].includes(key) ? actual[key]?.toLowerCase() : actual[key])) {
      throw Error('issued route differs from source graph nomination: ' + key);
    }
  }
}
