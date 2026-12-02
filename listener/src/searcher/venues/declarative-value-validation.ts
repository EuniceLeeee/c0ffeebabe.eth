export type DeclarativeValue = any;
type Value = DeclarativeValue;
export type DeclarativeEnvironment = Record<string, Value>;

export interface DeclarativeValuesDocument {
  readonly inputs?: readonly string[];
  readonly abi: Record<string, readonly string[]>;
  readonly constants: Record<string, Value>;
  readonly expressions: Record<string, Value>;
  readonly programs?: Record<string, readonly Value[]>;
}

const ops = new Set([
  "decodeEventCanonical",
  "chunks",
  "sumUint",
  "shrUint",
  "andUint",
  "signedWord",
  "packedHash",
  "abiEncode",
  "create2Address",
  "decodeErrorCanonical",
  "bytecodeGetter",
  "simulationActor",
  "programReceipt",
  "mul",
  "max",
  "program",
  "number",
  "lower",
  "unique",
  "decodeAll",
  "decodeCanonical",
  "pow",
  "successful",
  "word",
  "bool",
  "objectEntries",
  "objectFromEntries",
  "uint",
  "address",
  "sameAddress",
  "hash",
  "codeHash",
  "get",
  "defined",
  "not",
  "and",
  "or",
  "eq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "add",
  "sub",
  "div",
  "min",
  "coalesce",
  "if",
  "merge",
  "omit",
  "concat",
  "map",
  "flatMap",
  "filter",
  "some",
  "every",
  "at",
  "length",
  "string",
  "join",
  "sortId",
  "result",
  "returned",
  "code",
  "decode",
  "encode",
  "shape",
  "wordSurface",
  "source",
  "assertSource",
  "effects",
  "tokenDelta",
  "supplyDelta",
  "event",
  "addressWord",
  "bytes",
  "maskHash",
  "matches",
  "expression",
  "math",
  "model",
  "requestFailure",
]);

const arity: Record<string, [number, number]> = Object.fromEntries([
  ["packedSlices", [4, 4]],
  ["chunks", [2, 2]],
  ["sumUint", [1, 1]],
  ...["shrUint", "andUint", "signedWord", "packedHash"].map((k) => [k, [2, 2]]),
  ["abiEncode", [2, 2]],
  ["create2Address", [3, 3]],
  ["decodeErrorCanonical", [3, 3]],
  ["decodeEventCanonical", [3, 3]],
  ["simulationActor", [1, 1]],
  ["programReceipt", [1, 1]],
  ["mul", [2, 2]],
  ["max", [2, 2]],
  ...["number", "lower", "unique", "successful", "word", "bool", "objectEntries", "objectFromEntries"].map((k) => [
    k,
    [1, 1],
  ]),
  ["program", [2, 2]],
  ["pow", [2, 2]],
  ["bytecodeGetter", [2, 2]],
  ["decodeAll", [3, 3]],
  ["decodeCanonical", [3, 4]],
  ...[
    "uint",
    "address",
    "hash",
    "codeHash",
    "defined",
    "not",
    "length",
    "string",
    "sortId",
    "result",
    "returned",
    "code",
    "shape",
    "wordSurface",
    "source",
    "effects",
    "tokenDelta",
    "supplyDelta",
    "event",
    "requestFailure",
  ].map((k) => [k, [1, 1]]),
  ...[
    "get",
    "sameAddress",
    "eq",
    "ne",
    "gt",
    "gte",
    "lt",
    "lte",
    "add",
    "sub",
    "div",
    "min",
    "coalesce",
    "omit",
    "at",
    "join",
    "assertSource",
    "maskHash",
    "matches",
    "expression",
    "math",
    "model",
  ].map((k) => [k, [2, 2]]),
  ...["if", "map", "flatMap", "filter", "some", "every", "encode", "bytes"].map((k) => [k, [3, 3]]),
  ["decode", [4, 4]],
  ["addressWord", [1, 2]],
  ...["and", "or", "merge", "concat"].map((k) => [k, [1, 10000]]),
]) as Record<string, [number, number]>;
ops.add("packedSlices");

const reserved = new Set(["constants", "missing", "index"]);

export const forbidden = new Set(["__proto__", "prototype", "constructor"]);

/** Validates a declarative variable or parameter identifier. */
export function binding(name: string): void {
  if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(name) || reserved.has(name) || forbidden.has(name)) {
    throw new Error("invalid declarative binding");
  }
}

/** Validates that a JSON value uses only closed declarative expression forms. */
export function validateDeclarativeValue(x: Value, path = "document"): void {
  if (typeof x === "function" || typeof x === "bigint" || x === undefined) {
    throw new Error(`non-JSON definition: ${path}`);
  }
  if (typeof x === "number" && !Number.isSafeInteger(x)) {
    throw new Error(`unsafe JSON number: ${path}`);
  }
  if (!x || typeof x !== "object") return;
  if (Array.isArray(x)) {
    x.forEach((v, i) => validateDeclarativeValue(v, `${path}.${i}`));
    return;
  }
  for (const k of Object.keys(x)) {
    if (forbidden.has(k)) throw new Error(`forbidden definition key: ${k}`);
  }
  if (
    "op" in x &&
    (!ops.has(x.op) || !Array.isArray(x.args) || Object.keys(x).some((k) => k !== "op" && k !== "args"))
  ) {
    throw new Error(`unknown expression: ${path}`);
  }
  if ("op" in x && (x.args.length < arity[x.op][0] || x.args.length > arity[x.op][1])) {
    throw new Error("invalid operation arity");
  }
  Object.entries(x).forEach(([k, v]) => validateDeclarativeValue(v, `${path}.${k}`));
}

/** Validates statement sequence shapes inside declarative helper programs. */
export function validateDeclarativeStatements(items: readonly Value[]): void {
  if (!Array.isArray(items)) throw new Error("expected declarative statements");
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid declarative statement");
    const actions = ["let", "assert", "evaluate", "return", "try", "attempt"].filter((key) => key in item);
    if (actions.length !== 1) throw new Error("invalid declarative statement");
    const action = actions[0];
    const allowed = new Set([
      action,
      "when",
      ...(action === "let" ? ["value"] : []),
      ...(action === "assert" ? ["error"] : []),
      ...(action === "try" ? ["recoverWhen"] : []),
      ...(action === "attempt" ? ["catch"] : []),
    ]);
    if (Object.keys(item).some((key) => !allowed.has(key))) throw new Error("unknown declaration statement field");
    if (action === "let") binding(item.let);
    if (action === "try") validateDeclarativeStatements(item.try);
    if (action === "attempt") {
      validateDeclarativeStatements(item.attempt);
      validateDeclarativeStatements(item.catch);
    }
  }
}
