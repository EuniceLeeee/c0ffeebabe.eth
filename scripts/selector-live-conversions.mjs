import {existsSync} from 'node:fs';
import {GENERATED_PRODUCTION_FAMILY_ENTRIES} from '../listener/src/searcher/generated/production-family-entries.generated.ts';

import {isEnabledSqlExecutionLeg} from '../listener/src/searcher/sql-execution-selectors.ts';

const LEGACY_NON_ACTION_HELPER_SELECTORS = new Set([
  '0xa9059cbb',
  '0x23b872dd',
  '0x095ea7b3',
  '0x70a08231',
]);

export function enabledConversionDefinitions() {
  return GENERATED_PRODUCTION_FAMILY_ENTRIES
    .map(entry => entry.module.selectorFamilyModule)
    .filter(isEnabledSqlExecutionLeg)
    .map(({definition}) => definition);
}

// SQL observations include credit; the live trading registry above does not.
export function enabledDiscoveryDefinitions() {
  return GENERATED_PRODUCTION_FAMILY_ENTRIES.map(e=>e.module.selectorFamilyModule)
    .filter(m=>isEnabledSqlExecutionLeg(m)||(m.activation.enabled && m.definition.domain==='credit'))
    .map(m=>m.definition);
}

// Independent Claim discovery catalog (separate execution batch from swaps/credit).
export function enabledClaimDefinitions() {
  return GENERATED_PRODUCTION_FAMILY_ENTRIES.map(e=>e.module.selectorFamilyModule)
    .filter(m=>m.activation.enabled && m.definition.domain==='claim')
    .map(m=>m.definition);
}

// Pure edge-discovery scans (independent-trace-edges & sql-ready-builder) skip
// hardcoded ERC-20 transfer/approval helper selectors that traceCallFlows never
// registers as actions, unless the family owns an explicit edge-discovery.json recipe.
export function enabledEdgeDiscoveryDefinitions() {
  return enabledDiscoveryDefinitions().filter(d => {
    const sel = d.selector.toLowerCase();
    if (!LEGACY_NON_ACTION_HELPER_SELECTORS.has(sel)) return true;
    return existsSync(
      new URL(
        '../listener/src/searcher/venues/selector-native/selector-' + sel.slice(2) + '-family/edge-discovery.json',
        import.meta.url,
      ),
    );
  });
}
