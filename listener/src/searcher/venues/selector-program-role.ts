import { hashCanonical } from './canonical-value.js';
import type { SelectorNativeExecutionDefinition, SelectorNativeProgram } from './selector-native-definition.js';

export const MAX_SELECTOR_EXECUTION_PROGRAMS = 16;

export interface SelectedExecutionProgram {
  readonly program: SelectorNativeProgram;
  readonly programKey: string;
}

const selectedProgramsCache = new WeakMap<
  SelectorNativeExecutionDefinition,
  { readonly list: readonly SelectedExecutionProgram[]; readonly byKey: ReadonlyMap<string, SelectedExecutionProgram> }
>();

/** Legacy untyped declarations keep their existing execution behavior. An
 * explicitly separate identity program is never an execution alternative. */
export function selectorExecutionPrograms(definition: SelectorNativeExecutionDefinition): readonly SelectorNativeProgram[] {
  return definition.programs.filter(p => p.type !== 'independentIdentity');
}

function resolveSelectedProgramIndex(definition: SelectorNativeExecutionDefinition): {
  readonly list: readonly SelectedExecutionProgram[];
  readonly byKey: ReadonlyMap<string, SelectedExecutionProgram>;
} {
  if (Object.isFrozen(definition)) {
    const cached = selectedProgramsCache.get(definition);
    if (cached !== undefined) return cached;
  }
  const programs = definition.programs.some(p => p.type !== undefined)
    ? definition.programs.filter(p => p.type === 'execution')
    : selectorExecutionPrograms(definition);
  if (programs.length < 1 || programs.length > MAX_SELECTOR_EXECUTION_PROGRAMS) {
    throw Error(`selector definition requires 1..${MAX_SELECTOR_EXECUTION_PROGRAMS} execution programs (found ${programs.length})`);
  }
  const byKey = new Map<string, SelectedExecutionProgram>();
  const list = Object.freeze(programs.map(program => {
    const programKey = `parameters:${hashCanonical(program as any)}`;
    if (byKey.has(programKey)) {
      throw Error(`duplicate selector execution program key: ${programKey}`);
    }
    const entry = Object.freeze({ program, programKey });
    byKey.set(programKey, entry);
    return entry;
  }));
  const indexed = { list, byKey };
  if (Object.isFrozen(definition)) selectedProgramsCache.set(definition, indexed);
  return indexed;
}

/** Source-compiled definitions declare 1..16 distinct execution templates. */
export function selectExecutionPrograms(definition: SelectorNativeExecutionDefinition): readonly SelectedExecutionProgram[] {
  return resolveSelectedProgramIndex(definition).list;
}

export function findExecutionProgram(
  definition: SelectorNativeExecutionDefinition,
  programKey: string,
): SelectedExecutionProgram | undefined {
  return resolveSelectedProgramIndex(definition).byKey.get(programKey);
}

/** Strict single-program selector accessor when caller explicitly requires exactly one template. */
export function selectSingleExecution(definition: SelectorNativeExecutionDefinition): SelectedExecutionProgram {
  const programs = selectExecutionPrograms(definition);
  if (programs.length !== 1) {
    throw Error(`selector definition requires exactly one execution program (found ${programs.length})`);
  }
  return programs[0]!;
}

/** Pure source projections and legacy read bindings expose the same data
 * coordinate contract, but source projections never contain read flows. */
export function selectorProgramProjection(program: SelectorNativeProgram): SelectorNativeProgram['binding'] {
  return program.projection ?? program.binding;
}
