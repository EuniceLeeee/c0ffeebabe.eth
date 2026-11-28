import { hashCanonical } from './canonical-value.js';
import type { SelectorNativeExecutionDefinition, SelectorNativeProgram } from './selector-native-definition.js';

export const MAX_SELECTOR_EXECUTION_PROGRAMS = 16;

export interface SelectedExecutionProgram {
  readonly program: SelectorNativeProgram;
  readonly programKey: string;
}

/** Legacy untyped declarations keep their existing execution behavior. An
 * explicitly separate identity program is never an execution alternative. */
export function selectorExecutionPrograms(definition: SelectorNativeExecutionDefinition): readonly SelectorNativeProgram[] {
  return definition.programs.filter(p => p.type !== 'independentIdentity');
}

/** Source-compiled definitions declare 1..16 distinct execution templates. */
export function selectExecutionPrograms(definition: SelectorNativeExecutionDefinition): readonly SelectedExecutionProgram[] {
  const programs = definition.programs.some(p => p.type !== undefined)
    ? definition.programs.filter(p => p.type === 'execution')
    : selectorExecutionPrograms(definition);
  if (programs.length < 1 || programs.length > MAX_SELECTOR_EXECUTION_PROGRAMS) {
    throw Error(`selector definition requires 1..${MAX_SELECTOR_EXECUTION_PROGRAMS} execution programs (found ${programs.length})`);
  }
  const seen = new Set<string>();
  return programs.map(program => {
    const programKey = `parameters:${hashCanonical(program as any)}`;
    if (seen.has(programKey)) {
      throw Error(`duplicate selector execution program key: ${programKey}`);
    }
    seen.add(programKey);
    return Object.freeze({ program, programKey });
  });
}

export function findExecutionProgram(
  definition: SelectorNativeExecutionDefinition,
  programKey: string,
): SelectedExecutionProgram | undefined {
  return selectExecutionPrograms(definition).find(entry => entry.programKey === programKey);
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
