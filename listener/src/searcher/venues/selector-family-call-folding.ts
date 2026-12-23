import type { LoadedDefinedFamilyPluginModule } from "./production-families/loader.js";
import type { SelectorFamilyDefinition } from "./selector-family-definition.js";

/**
 * Pure declarative call-tree folding policy derived strictly from already-loaded
 * compiled protocol family definitions (`selector-<hex>.json`).
 *
 * Single source of truth: NEVER reads `touched.json` from disk (respects
 * `[touched-single-loader]`) and NEVER hardcodes protocol addresses or selectors.
 */
export interface FamilyCallFoldingPolicy {
  /** Full 20-byte lowercase thin-wrapper / feeder contract addresses declared by protocol families. */
  readonly wrapperTargets: ReadonlySet<string>;
  /** Full 20-byte lowercase stateless router addresses declared by protocol families. */
  readonly statelessRouters: ReadonlySet<string>;
  /** Family entry selector (lowercase 4-byte) -> internal downstream sub-selectors declared by that family. */
  readonly internalSubSelectorsByFamily: ReadonlyMap<string, ReadonlySet<string>>;
  /** Union of all internal downstream sub-selectors declared across all loaded families. */
  readonly allInternalSubSelectors: ReadonlySet<string>;
  /** Wrapper target address (lowercase 20-byte) -> family entry selector(s) that declared it. */
  readonly wrapperTargetsByAddress: ReadonlyMap<string, ReadonlySet<string>>;
}

export const EMPTY_FAMILY_CALL_FOLDING_POLICY: FamilyCallFoldingPolicy = Object.freeze({
  wrapperTargets: new Set<string>(),
  statelessRouters: new Set<string>(),
  internalSubSelectorsByFamily: new Map<string, ReadonlySet<string>>(),
  allInternalSubSelectors: new Set<string>(),
  wrapperTargetsByAddress: new Map<string, ReadonlySet<string>>(),
});

function hasTouchedFields(
  def: SelectorFamilyDefinition | undefined,
): def is Extract<SelectorFamilyDefinition, { readonly touchedScopes?: unknown; readonly oracleTouch?: unknown }> {
  return Boolean(def && def.domain !== "funding");
}

/**
 * Builds a `FamilyCallFoldingPolicy` from already-loaded production family plugin modules.
 */
export function buildFamilyCallFoldingPolicy(
  plugins: readonly Pick<LoadedDefinedFamilyPluginModule, "definition">[],
): FamilyCallFoldingPolicy {
  const wrapperTargets = new Set<string>();
  const statelessRouters = new Set<string>();
  const internalSubSelectorsByFamily = new Map<string, Set<string>>();
  const allInternalSubSelectors = new Set<string>();
  const wrapperTargetsByAddress = new Map<string, Set<string>>();

  for (const entry of plugins) {
    const def = entry.definition;
    if (!hasTouchedFields(def)) continue;
    const familySel = typeof def.selector === "string" ? def.selector.toLowerCase() : "";
    const ts = def.touchedScopes;
    const ot = def.oracleTouch;

    if (ts?.statelessRouters) {
      for (const r of ts.statelessRouters) {
        if (typeof r === "string" && /^0x[0-9a-fA-F]{40}$/.test(r)) {
          statelessRouters.add(r.toLowerCase());
        }
      }
    }
    if (ot?.statelessRouters) {
      for (const r of ot.statelessRouters) {
        if (typeof r === "string" && /^0x[0-9a-fA-F]{40}$/.test(r)) {
          statelessRouters.add(r.toLowerCase());
        }
      }
    }
    if (ts?.wrapperTargets) {
      for (const w of ts.wrapperTargets) {
        if (typeof w === "string" && /^0x[0-9a-fA-F]{40}$/.test(w)) {
          const low = w.toLowerCase();
          wrapperTargets.add(low);
          if (familySel) {
            let fams = wrapperTargetsByAddress.get(low);
            if (!fams) {
              fams = new Set<string>();
              wrapperTargetsByAddress.set(low, fams);
            }
            fams.add(familySel);
          }
        }
      }
    }
    if (ts?.internalSubSelectors) {
      for (const sub of ts.internalSubSelectors) {
        if (typeof sub === "string" && /^0x[0-9a-fA-F]{8}$/.test(sub)) {
          const lowSub = sub.toLowerCase();
          allInternalSubSelectors.add(lowSub);
          if (familySel) {
            let subs = internalSubSelectorsByFamily.get(familySel);
            if (!subs) {
              subs = new Set<string>();
              internalSubSelectorsByFamily.set(familySel, subs);
            }
            subs.add(lowSub);
          }
        }
      }
    }
  }

  return Object.freeze({
    wrapperTargets,
    statelessRouters,
    internalSubSelectorsByFamily,
    allInternalSubSelectors,
    wrapperTargetsByAddress,
  });
}

let cachedProductionPolicyPromise: Promise<FamilyCallFoldingPolicy> | null = null;

/**
 * Loads the canonical `FamilyCallFoldingPolicy` across all compiled production families
 * (both enabled and disabled) via the single strict production loader.
 *
 * Uses lazy dynamic import so importing this module (or `live-run-gap-report.ts`) NEVER
 * prematurely freezes `PRODUCTION_FAMILY_ACTIVATIONS` before replay env isolation completes.
 */
export function loadProductionFamilyCallFoldingPolicy(): Promise<FamilyCallFoldingPolicy> {
  if (!cachedProductionPolicyPromise) {
    cachedProductionPolicyPromise = Promise.all([
      import("./production-families/loader.js"),
      import("./production-infra-actions.js"),
    ]).then(async ([loaderMod, infraMod]) => {
      const loaded = await loaderMod.loadStrictProductionFamilyPlugins({
        sharedInfraActionAdapterIds: infraMod.PRODUCTION_INFRA_ACTION_ADAPTER_IDS,
      });
      loaderMod.assertCompleteProductionFamilyLoad(loaded);
      return buildFamilyCallFoldingPolicy([...loaded.plugins, ...loaded.disabledPlugins]);
    });
  }
  return cachedProductionPolicyPromise;
}

export function isDeclaredWrapperOrStatelessRouter(
  addressLower: string,
  policy?: FamilyCallFoldingPolicy,
): boolean {
  if (!policy) return false;
  return policy.wrapperTargets.has(addressLower) || policy.statelessRouters.has(addressLower);
}
