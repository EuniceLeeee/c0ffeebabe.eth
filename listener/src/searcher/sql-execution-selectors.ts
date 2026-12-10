import {selectExecutionPrograms,selectorExecutionPrograms,selectorProgramProjection} from "./venues/selector-program-role.js";
import type { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "./generated/production-family-entries.generated.js";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";

type Registered = (typeof GENERATED_PRODUCTION_FAMILY_ENTRIES)[number]["module"]["selectorFamilyModule"];

export function isCapableSqlExecutionLeg(
  m: Registered,
): m is Registered & {definition: Exclude<Registered["definition"], {readonly domain: "funding" | "claim"}>} {
  const d = m.definition;
  if (d.domain === "credit") return d.programs.length > 0;
  return (d.domain === "swap" || d.domain === "protocol") && selectorExecutionPrograms(d).length > 0;
}

/** Candidate SQL intake check for Live source-lazy-on-quote pricing (95 adapted families with authored templates). */
export function isCapableSqlSourceTemplateLeg(
  m: Registered,
): m is Registered & {definition: Exclude<Registered["definition"], {readonly domain: "funding" | "claim"}>} {
  if (!isCapableSqlExecutionLeg(m)) return false;
  const d = m.definition;
  if (d.domain === "credit") return d.programs.length > 0;
  const execEntries = selectExecutionPrograms(d);
  return Boolean(d.directState) && execEntries.length > 0 && execEntries.every(e => e.program.type === "execution");
}

/** An enabled conversion entry must own a validated execution program (including simple ABI legs).
 * This is selector capability, not a successful binding or price for any given pool. */
export function isEnabledSqlExecutionLeg(
  m: Registered,
): m is Registered & {definition: Exclude<Registered["definition"], {readonly domain: "funding" | "claim"}>} {
  return m.activation.enabled && isCapableSqlExecutionLeg(m);
}
