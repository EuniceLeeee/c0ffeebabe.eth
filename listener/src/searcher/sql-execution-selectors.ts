import {selectorExecutionPrograms,selectorProgramProjection} from "./venues/selector-program-role.js";
import type { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "./generated/production-family-entries.generated.js";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";

type Registered = (typeof GENERATED_PRODUCTION_FAMILY_ENTRIES)[number]["module"]["selectorFamilyModule"];

export function isCapableSqlExecutionLeg(
  m: Registered,
): m is Registered & {definition: Exclude<Registered["definition"], {readonly domain: "funding"}>} {
  const d = m.definition;
  if (d.domain === "credit") return d.programs.length > 0;
  return (d.domain === "swap" || d.domain === "protocol") && selectorExecutionPrograms(d).length > 0;
}

/** An enabled conversion entry must own a validated execution program (including simple ABI legs).
 * This is selector capability, not a successful binding or price for any given pool. */
export function isEnabledSqlExecutionLeg(
  m: Registered,
): m is Registered & {definition: Exclude<Registered["definition"], {readonly domain: "funding"}>} {
  return m.activation.enabled && isCapableSqlExecutionLeg(m);
}
