import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FunctionFragment, ZeroAddress, getAddress } from "ethers";
import { isDeepStrictEqual } from "node:util";
import { hashCanonical } from "./venues/canonical-value.js";
import { assertModuleData } from "./venues/declarative-modules.js";
import {
  normalizeSelectorNativeExecutionDefinition,
  validateSelectorDirectState,
  validateSelectorOracleTouch,
  validateSelectorTouchedScopes,
  type DeclarativeLogScopeContract,
} from "./venues/selector-native-definition.js";

// Build-time only. Execution compiles 1..16 standalone execution templates per selector;
// identity compiles declarative direction/pool confirmation options only.
type Data = Record<string, any>;
const obj = (x: unknown): x is Data => !!x && typeof x === "object" && !Array.isArray(x);
function need(v: unknown, s: string): asserts v { if (!v) throw Error("selector simulation source: " + s); }
function keys(v: unknown, names: string[]): asserts v is Data {
  need(obj(v) && Object.keys(v).length === names.length && names.every(k => Object.hasOwn(v, k)),
    "unexpected or missing fields: " + names.join(","));
}
const op = (name: string, ...args: unknown[]) => ({ op: name, args });
const ref = (runtime: string) => ({ runtime });

function optionId(value: unknown): asserts value is string {
  need(typeof value === "string" && /^[a-z][a-z0-9-]{0,79}$/.test(value), "invalid stable option/template id");
}

function getter(s: unknown, type: string) {
  need(typeof s === "string", "invalid getter");
  const f = FunctionFragment.from(s);
  need(f.stateMutability === "view" && !f.inputs.length && f.outputs.length === 1 &&
    f.outputs[0]!.type === type && /^[a-zA-Z][a-zA-Z0-9]*$/.test(f.name) &&
    !["constructor", "prototype", "target", "direction", "tokenIn", "tokenOut"].includes(f.name),
    "expected a nullary, single-output identity getter");
  return f;
}

function directStateFromSource(sourceState: unknown, discoveryRuleHash: string): Data {
  need(obj(sourceState) && !Object.hasOwn(sourceState, "discoveryRuleHash"), "discovery fingerprint is generated, not authored");
  const state = { ...sourceState, discoveryRuleHash };
  validateSelectorDirectState(state);
  return state;
}

export function readSelectorProgramSourcesSync(familyDir: string | URL): Data[] {
  const dir = typeof familyDir === "string" ? familyDir : fileURLToPath(familyDir);
  const programsDir = join(dir, "programs");
  need(existsSync(programsDir), "missing programs/ directory in " + dir);
  const files = readdirSync(programsDir, { withFileTypes: true })
    .filter(d => d.isFile() || d.isSymbolicLink())
    .map(d => d.name)
    .sort((a, b) => a.localeCompare(b));
  need(files.length > 0 && files.length <= 16, "programs/ must contain 1..16 .program.json files");
  return files.map(name => {
    need(name.endsWith(".program.json"), "unexpected file in programs/: " + name);
    const parsed = JSON.parse(readFileSync(join(programsDir, name), "utf8"));
    assertModuleData(parsed);
    need(obj(parsed), "invalid program file: " + name);
    optionId(parsed.id);
    need(`${parsed.id}.program.json` === name, `program id ${parsed.id} differs from filename ${name}`);
    return parsed;
  });
}

export function readSelectorTouchedSourceSync(familyDir: string | URL): Data | undefined {
  const dir = typeof familyDir === "string" ? familyDir : fileURLToPath(familyDir);
  if (existsSync(join(dir, "oracle.json"))) {
    throw Error("retired oracle.json is forbidden; migrate to touched.json: " + dir);
  }
  const touchedPath = join(dir, "touched.json");
  if (!existsSync(touchedPath)) return undefined;
  const parsed = JSON.parse(readFileSync(touchedPath, "utf8"));
  assertModuleData(parsed);
  need(obj(parsed), "invalid touched.json in " + dir);
  return parsed;
}

const PROGRAM_V1_ALLOWED = new Set([
  "format", "id", "enabled",
  "allowNativeToken", "poolField", "sqlEdgeInput", "route",
  "directOutput", "protectedAddresses", "callerOnlyError", "contextChecks", "preflight", "rejectRuntimeEvidence",
  "steps", "effects", "creditReturn", "creditAccount", "debitEquals", "debitMaximum", "unchangedNative", "unchangedExternalTokens",
  "resourceValues", "projection", "routes", "execution",
  "refreshPolicy", "sourceRefreshPolicy",
  "surplus",
  "values", "parameters", "payment", "runtimeMath", "math", "quoteOutput",
  "observations", "receiptChecks", "context", "checks", "meta",
]);

function compileSurplusCallSpec(
  spec: unknown,
  reqId: string,
  alias: string,
  abi: Data,
  requests: Data[],
): { readonly expr: unknown; readonly decodeVar: string } {
  need(obj(spec) && typeof spec.call === "string", `claim surplus ${reqId} requires view call signature`);
  const allowed = new Set(["call", "to", "args", "output"]);
  need(Object.keys(spec).every((k) => allowed.has(k)), `unexpected fields on claim surplus ${reqId}`);
  const fn = FunctionFragment.from(spec.call);
  const rawArgs: unknown[] = spec.args ?? [];
  need(
    fn.stateMutability === "view" &&
      Array.isArray(rawArgs) &&
      fn.inputs.length === rawArgs.length &&
      fn.outputs.length >= 1,
    `invalid claim surplus view call for ${reqId}`,
  );
  const to = spec.to ?? "$target";
  const sig = fn.format("sighash");
  abi[alias] = [fn.format("full")];
  requests.push({
    id: reqId,
    kind: "eth-call",
    to,
    data: op("encode", alias, sig, rawArgs),
    completion: "return-data",
  });
  const output = spec.output ?? 0;
  if (typeof output === "number") {
    need(Number.isSafeInteger(output) && output >= 0 && output < fn.outputs.length, `invalid output index on ${reqId}`);
    return {
      decodeVar: reqId,
      expr: op("decodeCanonical", alias, sig, op("get", op("returned", reqId), "data"), output),
    };
  }
  need(typeof output === "string" && output.startsWith("$"), `claim surplus ${reqId} output must be integer or $expr`);
  return {
    decodeVar: reqId,
    expr: op("at", op("decodeCanonical", alias, sig, op("get", op("returned", reqId), "data")), output),
  };
}

function compileClaimSurplusSource(surplusSpec: unknown): { readonly surplusFlow: Data; readonly abi: Data } {
  need(obj(surplusSpec), "claim program requires surplus specification object");
  const abi: Data = {};
  const requests: Data[] = [];
  const decode: Data[] = [];

  if (Object.hasOwn(surplusSpec, "call")) {
    const direct = compileSurplusCallSpec(surplusSpec, "surplus", "claimSurplusRead", abi, requests);
    decode.push(
      { let: direct.decodeVar, value: direct.expr },
      { return: { surplus: `$${direct.decodeVar}` } },
    );
  } else if (Object.hasOwn(surplusSpec, "balance") && Object.hasOwn(surplusSpec, "subtract")) {
    keys(surplusSpec, ["balance", "subtract"]);
    const bal = compileSurplusCallSpec(surplusSpec.balance, "balance", "claimBalanceRead", abi, requests);
    const sub = compileSurplusCallSpec(surplusSpec.subtract, "reserve", "claimReserveRead", abi, requests);
    decode.push(
      { let: bal.decodeVar, value: bal.expr },
      { let: sub.decodeVar, value: sub.expr },
      {
        return: {
          surplus: op(
            "if",
            op("gt", `$${bal.decodeVar}`, `$${sub.decodeVar}`),
            op("sub", `$${bal.decodeVar}`, `$${sub.decodeVar}`),
            op("uint", "0"),
          ),
          deficit: op("lt", `$${bal.decodeVar}`, `$${sub.decodeVar}`),
        },
      },
    );
  } else {
    throw Error("selector simulation source: claim surplus must declare either { call } or { balance, subtract }");
  }

  return {
    abi,
    surplusFlow: {
      version: 1,
      steps: [
        {
          id: "state",
          requirements: { transports: ["eth-call"] },
          requests,
          decode,
        },
      ],
      result: "$steps.state",
    },
  };
}

function compileProgramSource(progSource: unknown, header: Data): Data | null {
  assertModuleData(progSource);
  need(obj(progSource) && progSource.format === "selector-program/v1",
    "standalone program requires format selector-program/v1");
  need(Object.keys(progSource).every(k => PROGRAM_V1_ALLOWED.has(k)),
    "unexpected fields on selector-program/v1: " + Object.keys(progSource).filter(k => !PROGRAM_V1_ALLOWED.has(k)).join(","));
  optionId(progSource.id);
  if (Object.hasOwn(progSource, "enabled")) {
    need(typeof progSource.enabled === "boolean", "program enabled must be boolean");
    if (!progSource.enabled) return null;
  }

  const hasExplicitExec = Object.hasOwn(progSource, "execution");
  const hasSteps = Object.hasOwn(progSource, "steps");
  need(hasExplicitExec !== hasSteps, "selector-program/v1 must declare either steps or execution (not both or neither)");
  const execShortcuts = ["effects", "directOutput", "protectedAddresses", "callerOnlyError", "contextChecks",
    "preflight", "rejectRuntimeEvidence", "creditReturn", "creditAccount", "debitEquals", "debitMaximum",
    "unchangedNative", "unchangedExternalTokens"];
  if (hasExplicitExec) {
    need(obj(progSource.execution) && !execShortcuts.some(k => Object.hasOwn(progSource, k)),
      "explicit execution cannot be combined with execution shortcut fields");
  } else {
    need(Array.isArray(progSource.steps) && progSource.steps.length > 0, "steps must be a non-empty array");
  }

  const isClaim = header.domain === "claim";
  if (isClaim) {
    need(Object.hasOwn(progSource, "surplus"), "domain='claim' program requires surplus declaration");
    need(progSource.debitEquals === undefined && String(progSource.debitMaximum ?? "") === "0",
      "domain='claim' program must declare debitMaximum: '0' (zero input)");
  } else {
    need(!Object.hasOwn(progSource, "surplus"), "surplus is only valid for domain='claim'");
  }

  let resourceValues: Data | undefined;
  if (Object.hasOwn(progSource, "sqlEdgeInput")) {
    need(typeof progSource.sqlEdgeInput === "boolean" && !Object.hasOwn(progSource, "resourceValues"),
      "sqlEdgeInput cannot be combined with resourceValues");
    resourceValues = progSource.sqlEdgeInput ? { inputs: ["sqlEdge"] } : undefined;
  } else if (Object.hasOwn(progSource, "resourceValues")) {
    need(progSource.resourceValues === null || obj(progSource.resourceValues), "invalid resourceValues");
    resourceValues = progSource.resourceValues ?? undefined;
  } else {
    resourceValues = isClaim ? undefined : { inputs: ["sqlEdge"] };
  }

  const slotKind = progSource.route?.slotKind ?? (header.domain === "swap" ? "swap" : "protocol");
  need(slotKind === "swap" || slotKind === "protocol", "invalid route slotKind");
  const defaultVenue = progSource.poolField === false ? "target" : progSource.poolField === true ? "address-pool"
    : (header.domain === "swap" ? "address-pool" : "target");
  const venue = progSource.route?.venue ?? defaultVenue;
  need(venue === "address-pool" || venue === "target", "invalid route venue");

  let projection: Data;
  if (Object.hasOwn(progSource, "projection")) {
    need(obj(progSource.projection) && !Object.hasOwn(progSource, "allowNativeToken") && !Object.hasOwn(progSource, "poolField"),
      "explicit projection cannot be combined with allowNativeToken/poolField shortcuts");
    projection = progSource.projection;
  } else if (isClaim) {
    projection = {
      descriptor: {
        ...(progSource.allowNativeToken ? { allowNativeToken: true } : {}),
        tokenIn: null,
        tokenOut: { op: "address", args: ["$tokenOut"] },
      },
    };
  } else {
    const hasPoolField = progSource.poolField ?? (venue === "address-pool");
    projection = {
      descriptor: {
        ...(progSource.allowNativeToken ? { allowNativeToken: true } : {}),
        ...(hasPoolField ? { pool: "$target" } : {}),
        tokenIn: { op: "address", args: ["$sqlEdge.tokenIn"] },
        tokenOut: { op: "address", args: ["$sqlEdge.tokenOut"] },
      },
    };
  }

  let routes: Data;
  if (Object.hasOwn(progSource, "routes")) {
    need(obj(progSource.routes) && !Object.hasOwn(progSource, "route"),
      "explicit routes cannot be combined with route shortcut");
    routes = progSource.routes;
  } else if (isClaim) {
    routes = {
      target: "$target",
      directions: [
        {
          id: progSource.id,
          enabled: true,
          tokenIn: null,
          tokenOut: "$descriptor.tokenOut",
          taxonomy: { slotKind: "protocol", protocolAction: "convert" },
        },
      ],
      resource: { target: "$target" },
    };
  } else {
    const route = progSource.route;
    if (route !== undefined) {
      const allowedRoute = new Set(["id", "venue", "slotKind", "protocolAction", "fields", "checks", "target"]);
      need(obj(route) && Object.keys(route).every(k => allowedRoute.has(k)), "invalid route shortcut");
    }
    const taxonomy = slotKind === "swap"
      ? { slotKind: "swap" }
      : { slotKind: "protocol", protocolAction: route?.protocolAction ?? "convert" };
    const dirId = route?.id ?? (slotKind === "swap" ? "swap" : taxonomy.protocolAction);
    const direction: Data = {
      id: dirId,
      enabled: true,
      tokenIn: "$descriptor.tokenIn",
      tokenOut: "$descriptor.tokenOut",
      taxonomy,
      ...(route?.fields !== undefined ? { fields: route.fields } : venue === "address-pool" ? { fields: { pool: "$descriptor.pool" } } : {}),
    };
    routes = venue === "address-pool"
      ? {
          target: route?.target ?? "$descriptor.pool",
          directions: [direction],
          venue: { kind: "address-pool", pool: op("lower", op("address", "$descriptor.pool")) },
          ...(route?.checks ? { checks: route.checks } : {}),
        }
      : {
          directions: [direction],
          resource: { target: "$descriptor.target" },
          ...(route?.checks ? { checks: route.checks } : {}),
        };
  }

  let execution: Data;
  if (hasExplicitExec) {
    execution = progSource.execution;
  } else {
    const directOutput = progSource.directOutput === undefined ? false
      : (need(typeof progSource.directOutput === "boolean", "directOutput must be boolean"), progSource.directOutput);
    const protectedAddresses =
      progSource.protectedAddresses ?? (isClaim ? ["$target", "$tokenOut"] : ["$target", "$route.tokenIn", "$route.tokenOut"]);
    need(!Object.hasOwn(progSource, "callerOnlyError") || !Object.hasOwn(progSource, "contextChecks"),
      "callerOnlyError cannot be combined with contextChecks");
    const contextChecks = progSource.callerOnlyError !== undefined
      ? [{ condition: op("not", "$externalRecipient"), error: String(progSource.callerOnlyError) }]
      : progSource.contextChecks;
    const debitToken = isClaim ? "$tokenOut" : "$route.tokenIn";
    const creditToken = isClaim ? "$tokenOut" : "$route.tokenOut";
    const debitEffect = progSource.debitMaximum !== undefined
      ? { kind: "debit", token: debitToken, account: "$executor", maximum: progSource.debitMaximum }
      : { kind: "debit", token: debitToken, account: "$executor", equals: progSource.debitEquals ?? ref("amountIn") };
    const creditAccount = progSource.creditAccount ?? (directOutput ? "$recipient" : "$executor");
    const creditEffect = {
      kind: "credit",
      token: creditToken,
      account: creditAccount,
      ...(progSource.creditReturn ? { equals: ref(String(progSource.creditReturn)) } : {}),
      minimum: isClaim ? "1" : "$minAmountOut",
    };
    const extraEffects: Data[] = [];
    if (progSource.unchangedExternalTokens) {
      if (isClaim) {
        extraEffects.push(
          { kind: "unchanged-token", token: "$tokenOut", account: "$executor", when: "$externalRecipient" },
        );
      } else {
        extraEffects.push(
          { kind: "unchanged-token", token: "$route.tokenOut", account: "$executor", when: "$externalRecipient" },
          { kind: "unchanged-token", token: "$route.tokenIn", account: "$recipient", when: "$externalRecipient" },
        );
      }
    }
    if (progSource.unchangedNative) extraEffects.push({ kind: "unchanged-native" });
    const effects = progSource.effects ?? [debitEffect, creditEffect, ...extraEffects];
    execution = {
      version: 2,
      requireCanonicalSource: true,
      ...(progSource.rejectRuntimeEvidence ? { rejectRuntimeEvidence: true } : {}),
      settlement: { directOutput },
      protectedAddresses,
      ...(progSource.preflight ? { preflight: progSource.preflight } : {}),
      ...(contextChecks ? { contextChecks } : {}),
      steps: progSource.steps,
      effects,
    };
  }

  const refreshPolicy = progSource.refreshPolicy ?? "on-touch";
  need(refreshPolicy === "on-touch" || refreshPolicy === "each-block", "execution template needs explicit refresh policy");
  const hasSourceRefresh = progSource.sourceRefreshPolicy !== null;
  const sourceRefreshPolicy = progSource.sourceRefreshPolicy === undefined ? "on-touch" : progSource.sourceRefreshPolicy;
  if (hasSourceRefresh) {
    need(sourceRefreshPolicy === "on-touch" || sourceRefreshPolicy === "each-block", "invalid sourceRefreshPolicy");
  }

  const compiledSurplus = isClaim ? compileClaimSurplusSource(progSource.surplus) : undefined;
  const mergedValues =
    compiledSurplus !== undefined
      ? {
          abi: { ...(progSource.values?.abi ?? {}), ...compiledSurplus.abi },
          constants: progSource.values?.constants ?? {},
          expressions: progSource.values?.expressions ?? {},
          ...(progSource.values?.inputs ? { inputs: progSource.values.inputs } : {}),
          ...(progSource.values?.programs ? { programs: progSource.values.programs } : {}),
        }
      : progSource.values;

  return {
    id: progSource.id,
    ...(resourceValues !== undefined ? { resourceValues } : {}),
    projection,
    routes,
    execution,
    ...(mergedValues !== undefined ? { values: mergedValues } : {}),
    ...(compiledSurplus !== undefined ? { surplusFlow: compiledSurplus.surplusFlow } : {}),
    ...(progSource.parameters !== undefined ? { parameters: progSource.parameters } : {}),
    ...(progSource.payment !== undefined ? { payment: progSource.payment } : {}),
    ...(progSource.runtimeMath !== undefined ? { runtimeMath: progSource.runtimeMath } : {}),
    ...(progSource.math !== undefined ? { math: progSource.math } : {}),
    ...(progSource.quoteOutput !== undefined ? { quoteOutput: progSource.quoteOutput } : {}),
    refreshPolicy,
    ...(hasSourceRefresh ? { sourceRefreshPolicy } : {}),
    ...(progSource.observations !== undefined ? { observations: progSource.observations } : {}),
    ...(progSource.receiptChecks !== undefined ? { receiptChecks: progSource.receiptChecks } : {}),
    ...(progSource.context !== undefined ? { context: progSource.context } : {}),
    ...(progSource.checks !== undefined ? { checks: progSource.checks } : {}),
    ...(progSource.meta !== undefined ? { meta: progSource.meta } : {}),
  };
}

export function compileExecutionSource(
  source: unknown,
  discoveryRuleHash: string,
  programSources?: readonly unknown[],
  touchedSource?: unknown,
): Data {
  assertModuleData(source);
  if (obj(source) && (source.format === "simulated-execution-recipes/v1" || source.format === "selector-execution-template/v1")) {
    return compileTemplateSource(source, discoveryRuleHash, programSources, touchedSource);
  }
  throw Error("selector simulation source: unsupported simulation template (expected selector-execution-template/v1)");
}

function compileTemplateSource(
  source: Data,
  discoveryRuleHash: string,
  programSources?: readonly unknown[],
  touchedSource?: unknown,
): Data {
  const isSingle = source.format === "selector-execution-template/v1";
  const optional = ["managerCustody", "physicalPoolActivity", "directionSupport", "targetSource", "meta"].filter(k => Object.hasOwn(source, k));
  let list: unknown[];
  if (programSources !== undefined) {
    need(isSingle, "standalone program sources require format selector-execution-template/v1 header");
    keys(source, ["format", "selector", "signature", "domain", "activation", "state", ...optional]);
    need(Array.isArray(programSources) && programSources.length >= 1 && programSources.length <= 16,
      "standalone program sources must declare 1..16 programs");
    const compiledList: Data[] = [];
    const seenIds = new Set<string>();
    for (const ps of programSources) {
      const compiled = compileProgramSource(ps, source);
      if (!compiled) continue;
      need(!seenIds.has(compiled.id), "duplicate standalone program id: " + compiled.id);
      seenIds.add(compiled.id);
      compiledList.push(compiled);
    }
    need(compiledList.length >= 1, "at least one enabled execution program is required");
    list = compiledList;
  } else {
    const inlineKey = isSingle ? (Object.hasOwn(source, "template") ? "template" : "missing-template") : "recipes";
    need(inlineKey !== "missing-template", "header-only execution.source.json requires standalone programSources from programs/");
    keys(source, ["format", "selector", "signature", "domain", "activation", "state", inlineKey, ...optional]);
    list = isSingle ? [source.template] : source.recipes;
    need(Array.isArray(list) && list.length === 1, "selector execution source must declare exactly one execution template");
  }
  const state = directStateFromSource(source.state, discoveryRuleHash);
  const declaresOracle = Array.isArray(state.on) && state.on.includes("oracle");
  const compiledTouched =
    touchedSource === undefined ? undefined : compileTouchedSource(touchedSource, { selector: source.selector });
  const oracleTouch = compiledTouched?.oracleTouch;
  const touchedScopes = compiledTouched?.touchedScopes;
  need(declaresOracle === (oracleTouch !== undefined),
    "execution.source.json state.on 'oracle' and touched.json probes must be declared together");
  const fn = FunctionFragment.from(source.signature);
  need(fn.selector === source.selector, "entry selector differs from ABI");
  const allowed = new Set([
    "id", "projection", "routes", "execution", "refreshPolicy", "sourceRefreshPolicy", "values", "resourceValues",
    "parameters", "payment", "runtimeMath", "math", "quoteOutput", "observations", "receiptChecks", "context", "checks", "meta",
    "surplusFlow",
  ]);
  const seenKeys = new Set<string>();
  const programs = list.map(recipe => {
    need(obj(recipe) && Object.keys(recipe).every(k => allowed.has(k)) && obj(recipe.projection) && obj(recipe.routes) && obj(recipe.execution),
      "execution template requires pure projection, routes and execution; read/binding flows and authored program roles are not source templates");
    need(recipe.refreshPolicy === "on-touch" || recipe.refreshPolicy === "each-block", "execution template needs explicit refresh policy");
    if (Object.hasOwn(recipe, "id")) optionId(recipe.id);
    const { id: _id, projection, ...program } = recipe;
    keys(projection, ["descriptor", ...["facts", "stateBinding"].filter(k => Object.hasOwn(projection, k))]);
    const stateBinding = projection.stateBinding;
    if (stateBinding !== undefined) {
      keys(stateBinding, ["poolNamespace", ...["candidate", "poolIdTuple"].filter(k => obj(stateBinding) && Object.hasOwn(stateBinding, k))]);
    }
    const execProgram = { type: "execution", ...program, projection };
    const progKey = hashCanonical(execProgram as any);
    need(!seenKeys.has(progKey), "duplicate compiled execution program");
    seenKeys.add(progKey);
    return execProgram;
  });
  const raw = {
    format: "selector-family/v2",
    selector: source.selector,
    signature: source.signature,
    domain: source.domain,
    activation: source.activation,
    ...(Object.hasOwn(source, "meta") ? { meta: source.meta } : {}),
    ...(Object.hasOwn(source, "targetSource") ? { targetSource: source.targetSource } : {}),
    directState: state,
    ...(oracleTouch === undefined ? {} : { oracleTouch }),
    ...(touchedScopes === undefined ? {} : { touchedScopes }),
    programs,
    ...Object.fromEntries(optional.filter(k => k !== "targetSource" && k !== "meta").map(k => [k, source[k]])),
  };
  normalizeSelectorNativeExecutionDefinition(raw);
  return raw;
}

export function compileIdentitySource(identitySource: unknown, expected?: { readonly selector?: unknown; readonly signature?: unknown; readonly activation?: unknown; readonly domain?: unknown }): Data[] {
  assertModuleData(identitySource);
  need(obj(identitySource), "invalid identity source");
  need(identitySource.format === "identity-options/v1", "identity source requires format identity-options/v1");
  const optional = ["activation", "poolKeyTarget", "allowNativeToken"].filter(k => Object.hasOwn(identitySource, k));
  keys(identitySource, ["format", "selector", "signature", "options", ...optional]);
  if (expected) {
    need(identitySource.selector === expected.selector &&
      FunctionFragment.from(identitySource.signature).format("full") === FunctionFragment.from(expected.signature).format("full") &&
      (identitySource.activation === undefined || isDeepStrictEqual(identitySource.activation, expected.activation)),
      "identity/execution source metadata differs");
  }
  const poolKeyTarget = identitySource.poolKeyTarget === undefined ? undefined : getAddress(String(identitySource.poolKeyTarget)).toLowerCase();
  need(poolKeyTarget === undefined || poolKeyTarget !== ZeroAddress, "invalid poolKeyTarget address");
  const allowNativeToken = identitySource.allowNativeToken;
  need(allowNativeToken === undefined || typeof allowNativeToken === "boolean", "invalid allowNativeToken flag");
  need(Array.isArray(identitySource.options) && identitySource.options.length <= 32, "invalid identity options collection");
  const seenIds = new Set<string>();
  return identitySource.options.map((option: unknown) => {
    need(obj(option), "invalid identity option");
    optionId(option.id);
    need(!seenIds.has(option.id), "duplicate identity option id: " + option.id);
    seenIds.add(option.id);
    if (Object.hasOwn(option, "poolKey")) {
      return compilePoolKeyIdentityOption(option, { poolKeyTarget, allowNativeToken: allowNativeToken === true });
    }
    need(!poolKeyTarget, "poolKeyTarget requires poolKey identity options");
    const allowNative = allowNativeToken === true;
    if (Object.hasOwn(option, "tokenList")) {
      return compileTokenListIdentityOption(option, { allowNativeToken: allowNative });
    }
    if (Object.hasOwn(option, "pairList")) {
      return compilePairListIdentityOption(option, { allowNativeToken: allowNative });
    }
    if (option.tokenIn === null) {
      need(expected?.domain === undefined || expected.domain === "claim", "tokenIn: null identity option is only valid for domain='claim'");
      return compileEndpointIdentityOption(option, { allowNativeToken: allowNative, zeroInputClaim: true });
    }
    if (!allowNative && !Object.hasOwn(option, "checks") &&
        typeof option.tokenIn === "string" && typeof option.tokenOut === "string" &&
        !option.tokenIn.startsWith("$") && !option.tokenOut.startsWith("$") &&
        !/^0x[0-9a-fA-F]{40}$/.test(option.tokenIn) && !/^0x[0-9a-fA-F]{40}$/.test(option.tokenOut) &&
        /^function\s+[a-zA-Z][a-zA-Z0-9]*\s*\(/.test(option.tokenIn) &&
        /^function\s+[a-zA-Z][a-zA-Z0-9]*\s*\(/.test(option.tokenOut)) {
      return compileGetterIdentityOption(option);
    }
    return compileEndpointIdentityOption(option, { allowNativeToken: allowNative });
  });
}

function validateIdentityCallArg(arg: unknown): void {
  need(typeof arg === "number" && Number.isSafeInteger(arg) ||
    typeof arg === "string" && (arg === "$scope.tokenIn" || arg === "$scope.tokenOut" || arg === "$scope.poolId" || /^-?\d+$/.test(arg)),
    "unsupported identity call argument");
}

function compileEndpointIdentityOption(option: Data, config: { allowNativeToken: boolean; zeroInputClaim?: boolean }): Data {
  const hasChecks = Object.hasOwn(option, "checks");
  const hasMetadata = Object.hasOwn(option, "metadata");
  need(!hasMetadata || config.zeroInputClaim === true, "identity option metadata is only valid for domain='claim'");
  keys(option, [
    "id",
    "tokenIn",
    "tokenOut",
    ...(hasChecks ? ["checks"] : []),
    ...(hasMetadata ? ["metadata"] : []),
  ]);
  const abi: Data = {}, decoded: Data = {}, requests: Data[] = [], checkAssertions: Data[] = [];
  const transports = new Set<string>();
  let callCount = 0, storageCount = 0;
  const resolveEndpoint = (spec: unknown, side: "in" | "out"): unknown => {
    if (spec === "$target" || spec === "$scope.tokenIn" || spec === "$scope.tokenOut") {
      return op("lower", op("address", spec));
    }
    if (spec === "$native") {
      need(config.allowNativeToken, "$native identity endpoint requires allowNativeToken");
      return ZeroAddress;
    }
    if (typeof spec === "string" && /^0x[0-9a-fA-F]{40}$/.test(spec)) {
      const fixed = getAddress(spec).toLowerCase();
      need(fixed !== ZeroAddress || config.allowNativeToken, "zero literal endpoint requires allowNativeToken");
      return fixed;
    }
    if (obj(spec) && Object.hasOwn(spec, "storageSlot")) {
      keys(spec, ["storageSlot"]);
      need(typeof spec.storageSlot === "string" && /^0x[0-9a-fA-F]{64}$/.test(spec.storageSlot), `invalid ${side} storageSlot`);
      const idx = storageCount++;
      const reqId = `identity:slot${idx}`, field = `slot${idx}`;
      transports.add("get-storage");
      requests.push({ id: reqId, kind: "get-storage", address: "$target", slot: spec.storageSlot.toLowerCase() });
      decoded[field] = op("lower", op("address", op("bytes", op("get", op("returned", reqId), "data"), 12, 20)));
      return `$r.${field}`;
    }
    const isStr = typeof spec === "string";
    need(isStr || obj(spec), `invalid ${side} identity endpoint`);
    const sigStr = isStr ? spec : spec.call;
    const rawArgs: unknown[] = isStr ? [] : (spec.args ?? []);
    const outIdx: number = isStr ? 0 : (spec.output ?? 0);
    const tupleField: number | undefined = !isStr && spec.tupleField !== undefined ? spec.tupleField : undefined;
    const nativeSentinel: string | undefined = !isStr && spec.nativeSentinel !== undefined
      ? getAddress(String(spec.nativeSentinel)).toLowerCase()
      : undefined;
    if (!isStr) {
      const allowed = new Set(["call", "args", "output", "tupleField", "nativeSentinel"]);
      need(Object.keys(spec).every(k => allowed.has(k)), `unexpected fields on ${side} identity call`);
    }
    need(typeof sigStr === "string" && Array.isArray(rawArgs) && Number.isSafeInteger(outIdx) && outIdx >= 0,
      `invalid ${side} identity call specification`);
    if (nativeSentinel !== undefined) need(config.allowNativeToken && nativeSentinel !== ZeroAddress, "nativeSentinel requires allowNativeToken");
    const fn = FunctionFragment.from(sigStr);
    need(fn.stateMutability === "view" && fn.inputs.length === rawArgs.length &&
      outIdx < fn.outputs.length && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(fn.name),
      `invalid ${side} view function`);
    if (tupleField !== undefined) {
      need(Number.isSafeInteger(tupleField) && tupleField >= 0 &&
        fn.outputs[outIdx]!.baseType === "tuple" &&
        tupleField < (fn.outputs[outIdx]!.components?.length ?? 0) &&
        fn.outputs[outIdx]!.components![tupleField]!.type === "address",
        `expected view tuple field ${tupleField} returning address`);
    } else {
      need(fn.outputs[outIdx]!.type === "address", `expected view function returning address at output ${outIdx}`);
    }
    for (const arg of rawArgs) validateIdentityCallArg(arg);
    const idx = callCount++;
    const alias = `endpointRead${idx}`, reqId = `identity:ep${idx}`, signature = fn.format("sighash");
    abi[alias] = [fn.format("full")];
    transports.add("eth-call");
    requests.push({ id: reqId, kind: "eth-call", to: "$target", data: op("encode", alias, signature, rawArgs), completion: "return-data" });
    const field = `ep${idx}`;
    const rawDecoded = op("decodeCanonical", alias, signature, op("get", op("returned", reqId), "data"), outIdx);
    const addrExpr = op("lower", op("address", tupleField === undefined ? rawDecoded : op("at", rawDecoded, tupleField)));
    decoded[field] = nativeSentinel === undefined
      ? addrExpr
      : op("if", op("sameAddress", addrExpr, nativeSentinel), ZeroAddress, addrExpr);
    return `$r.${field}`;
  };
  const exprIn = config.zeroInputClaim ? null : resolveEndpoint(option.tokenIn, "in");
  const exprOut = resolveEndpoint(option.tokenOut, "out");
  if (hasChecks) {
    need(Array.isArray(option.checks) && option.checks.length > 0 && option.checks.length <= 8, "invalid identity option checks");
    for (const chk of option.checks) {
      need(obj(chk), "invalid identity check");
      const allowed = new Set(["call", "args", "output", "equals", "min"]);
      need(Object.keys(chk).every(k => allowed.has(k)) && typeof chk.call === "string", "invalid identity check fields");
      const hasEq = Object.hasOwn(chk, "equals"), hasMin = Object.hasOwn(chk, "min");
      need(hasEq !== hasMin, "identity check must declare exactly one of equals or min");
      const rawArgs: unknown[] = chk.args ?? [];
      const outIdx: number = chk.output ?? 0;
      need(Array.isArray(rawArgs) && Number.isSafeInteger(outIdx) && outIdx >= 0, "invalid identity check call args");
      for (const arg of rawArgs) validateIdentityCallArg(arg);
      const fn = FunctionFragment.from(chk.call);
      need(fn.stateMutability === "view" && fn.inputs.length === rawArgs.length && outIdx < fn.outputs.length &&
        /^[a-zA-Z][a-zA-Z0-9_]*$/.test(fn.name), "invalid identity check view ABI");
      const outType = fn.outputs[outIdx]!.type;
      const idx = callCount++;
      const alias = `endpointRead${idx}`, reqId = `identity:ep${idx}`, signature = fn.format("sighash"), field = `ep${idx}`;
      abi[alias] = [fn.format("full")];
      transports.add("eth-call");
      requests.push({ id: reqId, kind: "eth-call", to: "$target", data: op("encode", alias, signature, rawArgs), completion: "return-data" });
      decoded[field] = op("decodeCanonical", alias, signature, op("get", op("returned", reqId), "data"), outIdx);
      if (hasEq) {
        if (outType === "bool") {
          need(typeof chk.equals === "boolean", "expected boolean equals");
          checkAssertions.push({ assert: op("eq", `$r.${field}`, chk.equals), error: "identity check failed: " + fn.name });
        } else if (outType === "address") {
          need(typeof chk.equals === "string", "expected address equals");
          checkAssertions.push({ assert: op("sameAddress", `$r.${field}`, chk.equals), error: "identity check failed: " + fn.name });
        } else if (outType === "string") {
          need(typeof chk.equals === "string", "expected string equals");
          checkAssertions.push({ assert: op("eq", `$r.${field}`, chk.equals), error: "identity check failed: " + fn.name });
        } else {
          need(/^uint\d*$/.test(outType) && (typeof chk.equals === "number" || typeof chk.equals === "string"), "expected uint equals");
          checkAssertions.push({ assert: op("eq", `$r.${field}`, op("uint", String(chk.equals))), error: "identity check failed: " + fn.name });
        }
      } else {
        need(/^uint\d*$/.test(outType) && (typeof chk.min === "number" || typeof chk.min === "string"), "expected uint min");
        checkAssertions.push({ assert: op("gte", `$r.${field}`, op("uint", String(chk.min))), error: "identity min check failed: " + fn.name });
      }
    }
  }
  need(requests.length > 0, "identity option must perform at least one contract read");
  if (!config.zeroInputClaim) {
    need(JSON.stringify(option.tokenIn) !== JSON.stringify(option.tokenOut), "identity endpoints must be distinct");
  }
  const transportList = [...transports];
  if (config.zeroInputClaim) {
    const claimDescriptor: Data = {
      direction: option.id,
      tokenIn: null,
      tokenOut: op("address", "$binding.tokenOut"),
      ...(hasMetadata ? { metadata: option.metadata } : {}),
      ...(config.allowNativeToken ? { allowNativeToken: true } : {}),
    };
    return {
      type: "independentIdentity",
      ...(Object.keys(abi).length ? { values: { abi } } : {}),
      binding: {
        flow: {
          version: 1,
          steps: [{
            id: "identity",
            requirements: { transports: transportList },
            requests,
            decode: [
              { let: "r", value: decoded },
              ...checkAssertions,
              {
                return: {
                  direction: option.id,
                  tokenOut: exprOut,
                  ...(hasMetadata ? { metadata: option.metadata } : {}),
                },
              },
            ],
          }],
          result: "$steps.identity",
        },
        descriptor: claimDescriptor,
      },
    };
  }
  return {
    type: "independentIdentity",
    ...(Object.keys(abi).length ? { values: { abi } } : {}),
    binding: {
      flow: {
        version: 1,
        steps: [{
          id: "identity",
          requirements: { transports: transportList },
          requests,
          decode: [
            { let: "r", value: decoded },
            ...checkAssertions,
            { return: { direction: option.id, tokenIn: exprIn, tokenOut: exprOut } },
          ],
        }],
        result: "$steps.identity",
      },
      descriptor: {
        direction: option.id,
        tokenIn: op("address", "$binding.tokenIn"),
        tokenOut: op("address", "$binding.tokenOut"),
        ...(config.allowNativeToken ? { allowNativeToken: true } : {}),
      },
    },
    checks: [
      { assert: op("sameAddress", "$descriptor.tokenIn", "$scope.tokenIn"), error: "identity input differs from edge" },
      { assert: op("sameAddress", "$descriptor.tokenOut", "$scope.tokenOut"), error: "identity output differs from edge" },
    ],
  };
}

function compileTokenListIdentityOption(option: Data, config: { allowNativeToken: boolean }): Data {
  keys(option, ["id", "tokenList"]);
  const isStr = typeof option.tokenList === "string";
  need(isStr || obj(option.tokenList), "invalid tokenList getter");
  const sigStr = isStr ? option.tokenList : option.tokenList.call;
  const rawArgs: unknown[] = isStr ? [] : (option.tokenList.args ?? []);
  const outIdx: number = isStr ? 0 : (option.tokenList.output ?? 0);
  if (!isStr) {
    const allowed = new Set(["call", "args", "output"]);
    need(Object.keys(option.tokenList).every(k => allowed.has(k)), "unexpected fields on tokenList specification");
  }
  need(typeof sigStr === "string" && Array.isArray(rawArgs) && Number.isSafeInteger(outIdx) && outIdx >= 0,
    "invalid tokenList specification");
  for (const arg of rawArgs) validateIdentityCallArg(arg);
  const fn = FunctionFragment.from(sigStr);
  need(fn.stateMutability === "view" && fn.inputs.length === rawArgs.length && outIdx < fn.outputs.length &&
    fn.outputs[outIdx]!.type === "address[]", "tokenList getter must be a view returning address[]");
  const alias = "tokenListRead", reqId = "identity:tokenList", signature = fn.format("sighash");
  return {
    type: "independentIdentity",
    values: { abi: { [alias]: [fn.format("full")] } },
    binding: {
      flow: {
        version: 1,
        steps: [{
          id: "identity",
          requirements: { transports: ["eth-call"] },
          requests: [{ id: reqId, kind: "eth-call", to: "$target", data: op("encode", alias, signature, rawArgs), completion: "return-data" }],
          decode: [
            { let: "rawTokens", value: op("decodeCanonical", alias, signature, op("get", op("returned", reqId), "data"), outIdx) },
            { let: "tokens", value: op("map", "$rawTokens", "tok", op("lower", op("address", "$tok"))) },
            { assert: op("some", "$tokens", "tok", op("sameAddress", "$tok", "$scope.tokenIn")), error: "tokenIn not in pool tokenList" },
            { assert: op("some", "$tokens", "tok", op("sameAddress", "$tok", "$scope.tokenOut")), error: "tokenOut not in pool tokenList" },
            { return: { direction: option.id, tokenIn: op("lower", op("address", "$scope.tokenIn")), tokenOut: op("lower", op("address", "$scope.tokenOut")) } },
          ],
        }],
        result: "$steps.identity",
      },
      descriptor: {
        direction: option.id,
        tokenIn: op("address", "$binding.tokenIn"),
        tokenOut: op("address", "$binding.tokenOut"),
        ...(config.allowNativeToken ? { allowNativeToken: true } : {}),
      },
    },
    checks: [
      { assert: op("sameAddress", "$descriptor.tokenIn", "$scope.tokenIn"), error: "identity input differs from edge" },
      { assert: op("sameAddress", "$descriptor.tokenOut", "$scope.tokenOut"), error: "identity output differs from edge" },
    ],
  };
}

function compilePairListIdentityOption(option: Data, config: { allowNativeToken: boolean }): Data {
  keys(option, ["id", "pairList"]);
  const isStr = typeof option.pairList === "string";
  need(isStr || obj(option.pairList), "invalid pairList getter");
  const sigStr = isStr ? option.pairList : option.pairList.call;
  const rawArgs: unknown[] = isStr ? [] : (option.pairList.args ?? []);
  const outIdx: number = isStr ? 0 : (option.pairList.output ?? 0);
  if (!isStr) {
    const allowed = new Set(["call", "args", "output"]);
    need(Object.keys(option.pairList).every(k => allowed.has(k)), "unexpected fields on pairList specification");
  }
  need(typeof sigStr === "string" && Array.isArray(rawArgs) && Number.isSafeInteger(outIdx) && outIdx >= 0,
    "invalid pairList specification");
  for (const arg of rawArgs) validateIdentityCallArg(arg);
  const fn = FunctionFragment.from(sigStr);
  const outParam = fn.outputs[outIdx];
  need(
    fn.stateMutability === "view" &&
      fn.inputs.length === rawArgs.length &&
      outIdx < fn.outputs.length &&
      outParam?.baseType === "array" &&
      outParam.arrayChildren?.baseType === "tuple" &&
      outParam.arrayChildren.components?.length === 2 &&
      outParam.arrayChildren.components[0]?.type === "address" &&
      outParam.arrayChildren.components[1]?.type === "address",
    "pairList getter must be a view returning (address,address)[]",
  );
  const alias = "pairListRead", reqId = "identity:pairList", signature = fn.format("sighash");
  return {
    type: "independentIdentity",
    values: { abi: { [alias]: [fn.format("full")] } },
    binding: {
      flow: {
        version: 1,
        steps: [{
          id: "identity",
          requirements: { transports: ["eth-call"] },
          requests: [{ id: reqId, kind: "eth-call", to: "$target", data: op("encode", alias, signature, rawArgs), completion: "return-data" }],
          decode: [
            { let: "pairs", value: op("decodeCanonical", alias, signature, op("get", op("returned", reqId), "data"), outIdx) },
            {
              assert: op(
                "some",
                "$pairs",
                "pair",
                op(
                  "or",
                  op(
                    "and",
                    op("sameAddress", op("at", "$pair", 0), "$scope.tokenIn"),
                    op("sameAddress", op("at", "$pair", 1), "$scope.tokenOut"),
                  ),
                  op(
                    "and",
                    op("sameAddress", op("at", "$pair", 0), "$scope.tokenOut"),
                    op("sameAddress", op("at", "$pair", 1), "$scope.tokenIn"),
                  ),
                ),
              ),
              error: "token pair not in pool pairList",
            },
            { return: { direction: option.id, tokenIn: op("lower", op("address", "$scope.tokenIn")), tokenOut: op("lower", op("address", "$scope.tokenOut")) } },
          ],
        }],
        result: "$steps.identity",
      },
      descriptor: {
        direction: option.id,
        tokenIn: op("address", "$binding.tokenIn"),
        tokenOut: op("address", "$binding.tokenOut"),
        ...(config.allowNativeToken ? { allowNativeToken: true } : {}),
      },
    },
    checks: [
      { assert: op("sameAddress", "$descriptor.tokenIn", "$scope.tokenIn"), error: "identity input differs from edge" },
      { assert: op("sameAddress", "$descriptor.tokenOut", "$scope.tokenOut"), error: "identity output differs from edge" },
    ],
  };
}

function compileGetterIdentityOption(option: Data): Data {
  keys(option, ["id", "tokenIn", "tokenOut"]);
  const fnIn = getter(option.tokenIn, "address");
  const fnOut = getter(option.tokenOut, "address");
  need(fnIn.selector !== fnOut.selector && fnIn.name !== fnOut.name, "overlapping identity getter");
  const ordered = [fnIn, fnOut].sort((a, b) => a.name.localeCompare(b.name));
  const abi: Data = {}, decoded: Data = {}, descriptor: Data = { direction: option.id };
  const requests = ordered.map(f => {
    const alias = f.name + "Read", id = "identity:" + f.name, signature = f.format("sighash");
    abi[alias] = [f.format("full")];
    decoded[f.name] = op("lower", op("address", op("decodeCanonical", alias, signature, op("get", op("returned", id), "data"), 0)));
    descriptor[f.name] = op("address", "$binding." + f.name);
    return { id, kind: "eth-call", to: "$target", data: op("encode", alias, signature, []), completion: "return-data" };
  });
  const result = {
    direction: option.id,
    ...Object.fromEntries(ordered.map(f => [f.name, "$r." + f.name])),
    tokenIn: "$r." + fnIn.name,
    tokenOut: "$r." + fnOut.name,
  };
  descriptor.tokenIn = op("address", "$binding.tokenIn");
  descriptor.tokenOut = op("address", "$binding.tokenOut");
  return {
    type: "independentIdentity",
    values: { abi },
    binding: {
      flow: {
        version: 1,
        steps: [{
          id: "identity",
          requirements: { transports: ["eth-call"] },
          requests,
          decode: [{ let: "r", value: decoded }, { return: result }],
        }],
        result: "$steps.identity",
      },
      descriptor,
    },
    checks: [
      { assert: op("sameAddress", "$descriptor.tokenIn", "$scope.tokenIn"), error: "identity input differs from edge" },
      { assert: op("sameAddress", "$descriptor.tokenOut", "$scope.tokenOut"), error: "identity output differs from edge" },
    ],
  };
}

function compilePoolKeyIdentityOption(option: Data, config: { poolKeyTarget?: string; allowNativeToken: boolean }): Data {
  const usesTokenInOut = Object.hasOwn(option, "tokenIn") || Object.hasOwn(option, "tokenOut");
  keys(option, ["id", "poolId", "poolKey", ...(usesTokenInOut ? ["tokenIn", "tokenOut"] : ["token0", "token1"])]);
  need(option.poolId === "$scope.poolId", "poolKey option must bind poolId from $scope.poolId");
  need(typeof option.poolKey === "string", "invalid poolKey ABI signature");
  const fn = FunctionFragment.from(option.poolKey);
  need(fn.stateMutability === "view" && fn.inputs.length === 1 && ["bytes25", "bytes32"].includes(fn.inputs[0]!.type) &&
    fn.outputs.length >= 2 && fn.outputs.every(p => !!p.name && /^[a-zA-Z][a-zA-Z0-9]*$/.test(p.name) &&
      !["__proto__", "constructor", "prototype"].includes(p.name)),
    "poolKey signature must be a view function taking bytes25/bytes32 and returning named tuple fields");
  const inField = String(usesTokenInOut ? option.tokenIn : option.token0);
  const outField = String(usesTokenInOut ? option.tokenOut : option.token1);
  const inIndex = fn.outputs.findIndex(p => p.name === inField && p.type === "address");
  const outIndex = fn.outputs.findIndex(p => p.name === outField && p.type === "address");
  need(inIndex >= 0 && outIndex >= 0 && inIndex !== outIndex, "poolKey option token fields must reference distinct address outputs");

  const alias = "poolKeyRead", signature = fn.format("sighash");
  const abi: Data = { [alias]: [fn.format("full")] };
  const arg = fn.inputs[0]!.type === "bytes25" ? op("bytes", "$scope.poolId", 0, 25) : "$scope.poolId";
  const to = config.poolKeyTarget ?? "$target";
  const tupleFields: Data = {};
  for (const [idx, param] of fn.outputs.entries()) {
    const rawItem = op("at", "$w", idx);
    tupleFields[param.name!] = param.type === "address"
      ? op("lower", op("address", rawItem))
      : /^(?:u?int)(?:8|16|24|32)$/.test(param.type)
        ? op("number", rawItem)
        : rawItem;
  }
  const decodeSteps: Data[] = [
    { let: "w", value: op("decodeCanonical", alias, signature, op("get", op("returned", "identity:poolKey"), "data")) },
    {
      assert: op("eq",
        op("lower", op("codeHash", op("abiEncode", fn.outputs.map(o => o.type), "$w"))),
        op("lower", "$scope.poolId")),
      error: "full pool id commitment mismatch",
    },
    {
      return: {
        direction: option.id,
        words: "$w",
        poolKey: tupleFields,
        tokenIn: op("lower", op("address", op("at", "$w", inIndex))),
        tokenOut: op("lower", op("address", op("at", "$w", outIndex))),
      },
    },
  ];
  const descriptor: Data = {
    direction: option.id,
    poolId: "$scope.poolId",
    poolKey: "$binding.poolKey",
    tokenIn: "$binding.tokenIn",
    tokenOut: "$binding.tokenOut",
    ...(config.allowNativeToken ? { allowNativeToken: true } : {}),
  };
  return {
    type: "independentIdentity",
    values: { abi },
    binding: {
      flow: {
        version: 1,
        steps: [{
          id: "key",
          requirements: { transports: ["eth-call"] },
          requests: [{ id: "identity:poolKey", kind: "eth-call", to, data: op("encode", alias, signature, [arg]), completion: "return-data" }],
          decode: decodeSteps,
        }],
        result: "$steps.key",
      },
      descriptor,
    },
    checks: [
      { assert: op("sameAddress", "$descriptor.tokenIn", "$scope.tokenIn"), error: "identity input differs from edge" },
      { assert: op("sameAddress", "$descriptor.tokenOut", "$scope.tokenOut"), error: "identity output differs from edge" },
    ],
  };
}

function normalizeDeclarativeLogScopes(raw: unknown): readonly DeclarativeLogScopeContract[] {
  need(Array.isArray(raw), "touched.json logScopes must be an array");
  return raw.map((item: unknown) => {
    need(obj(item), "invalid logScopes entry");
    const normIgnoreSels =
      Array.isArray(item.ignorePoolIdCalldataSelectors)
        ? item.ignorePoolIdCalldataSelectors.map((s: unknown) => String(s).toLowerCase())
        : undefined;
    const normBindingCheck =
      obj(item.bindingCheck) && typeof item.bindingCheck.lookupSelector === "string"
        ? { lookupSelector: item.bindingCheck.lookupSelector.toLowerCase() }
        : item.bindingCheck;
    return {
      ...item,
      address: getAddress(String(item.address)).toLowerCase(),
      ...(normIgnoreSels !== undefined ? { ignorePoolIdCalldataSelectors: normIgnoreSels } : {}),
      ...(normBindingCheck !== undefined ? { bindingCheck: normBindingCheck } : {}),
    } as DeclarativeLogScopeContract;
  });
}

function normalizeExternalCallFilters(raw: unknown): Data {
  need(obj(raw), "touched.json externalCallFilters must be an object");
  const out: Data = { ...raw };
  for (const field of [
    "sameBlockInvariantReadSelectors",
    "ignoreTransitiveStaticCallsFromSelectors",
    "rateConservingVaultSelectors",
    "witnessGatedRateConservingSelectors",
  ] as const) {
    if (Array.isArray(raw[field])) {
      out[field] = raw[field].map((s: unknown) => String(s).toLowerCase());
    }
  }
  if (Array.isArray(raw.anchoredInvariantReadBundles)) {
    out.anchoredInvariantReadBundles = raw.anchoredInvariantReadBundles.map((b: unknown) => {
      need(obj(b), "invalid anchoredInvariantReadBundle");
      return {
        ...b,
        anchorSelector: String(b.anchorSelector).toLowerCase(),
        allowedSelectors: Array.isArray(b.allowedSelectors)
          ? b.allowedSelectors.map((s: unknown) => String(s).toLowerCase())
          : b.allowedSelectors,
      };
    });
  }
  return out;
}

function normalizePrecursorFixtures(raw: unknown): readonly Data[] {
  need(Array.isArray(raw), "touched.json precursorFixtures must be an array");
  return raw.map((item: unknown) => {
    need(obj(item), "invalid precursorFixture");
    return {
      ...item,
      victimTxHash: String(item.victimTxHash).toLowerCase(),
      ...(item.backrunTxHash !== undefined ? { backrunTxHash: String(item.backrunTxHash).toLowerCase() } : {}),
      target: getAddress(String(item.target)).toLowerCase(),
      tokenOut: getAddress(String(item.tokenOut)).toLowerCase(),
      ...(Array.isArray(item.otherTokens)
        ? { otherTokens: item.otherTokens.map((a: unknown) => getAddress(String(a)).toLowerCase()) }
        : {}),
      externalTouches: Array.isArray(item.externalTouches)
        ? item.externalTouches.map((et: unknown) => {
            need(obj(et), "invalid precursorFixture externalTouch");
            return {
              ...et,
              poolAddress: getAddress(String(et.poolAddress)).toLowerCase(),
              ...(Array.isArray(et.assets)
                ? { assets: et.assets.map((a: unknown) => getAddress(String(a)).toLowerCase()) }
                : {}),
              ...(typeof et.poolId === "string" ? { poolId: et.poolId.toLowerCase() } : {}),
            };
          })
        : item.externalTouches,
      logs: Array.isArray(item.logs)
        ? item.logs.map((l: unknown) => {
            need(obj(l), "invalid precursorFixture log");
            return {
              ...l,
              address: getAddress(String(l.address)).toLowerCase(),
              topics: Array.isArray(l.topics) ? l.topics.map((t: unknown) => String(t).toLowerCase()) : l.topics,
              data: String(l.data).toLowerCase(),
              ...(l.transactionHash !== undefined ? { transactionHash: String(l.transactionHash).toLowerCase() } : {}),
            };
          })
        : item.logs,
    };
  });
}

function normalizeTraceProbeAddrOrRef(v: unknown): unknown {
  if (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v)) {
    return getAddress(v).toLowerCase();
  }
  return v;
}

function normalizeTraceProbes(raw: unknown): readonly Data[] {
  need(Array.isArray(raw), "touched.json traceProbes must be an array");
  return raw.map((item: unknown) => {
    need(obj(item), "invalid traceProbe entry");
    const when = obj(item.when)
      ? {
          ...item.when,
          ...(item.when.poolAddressEquals !== undefined
            ? { poolAddressEquals: getAddress(String(item.when.poolAddressEquals)).toLowerCase() }
            : {}),
          ...(obj(item.when.addressBitmask)
            ? {
                addressBitmask: {
                  ...item.when.addressBitmask,
                  expr: normalizeTraceProbeAddrOrRef(item.when.addressBitmask.expr),
                  mask: String(item.when.addressBitmask.mask).toLowerCase(),
                },
              }
            : {}),
          ...(obj(item.when.maxEdgesPerKey)
            ? {
                maxEdgesPerKey: {
                  ...item.when.maxEdgesPerKey,
                  expr: normalizeTraceProbeAddrOrRef(item.when.maxEdgesPerKey.expr),
                },
              }
            : {}),
        }
      : item.when;
    return {
      ...item,
      ...(when !== undefined ? { when } : {}),
      to: normalizeTraceProbeAddrOrRef(item.to),
      ...(item.from !== undefined ? { from: normalizeTraceProbeAddrOrRef(item.from) } : {}),
      ...(typeof item.gas === "string" ? { gas: item.gas.toLowerCase() } : {}),
      ...(Array.isArray(item.stateOverrides)
        ? {
            stateOverrides: item.stateOverrides.map((ov: unknown) => {
              need(obj(ov), "invalid traceProbe stateOverride");
              return {
                ...ov,
                address: normalizeTraceProbeAddrOrRef(ov.address),
                ...(typeof ov.code === "string" ? { code: ov.code.toLowerCase() } : {}),
                ...(typeof ov.balance === "string" ? { balance: ov.balance.toLowerCase() } : {}),
              };
            }),
          }
        : {}),
      ...(Array.isArray(item.excludeAddresses)
        ? { excludeAddresses: item.excludeAddresses.map((a: unknown) => normalizeTraceProbeAddrOrRef(a)) }
        : {}),
    };
  });
}

export function compileTouchedSource(
  touchedSource: unknown,
  expected?: { readonly selector?: unknown },
): { readonly oracleTouch?: Data; readonly touchedScopes?: Data } {
  assertModuleData(touchedSource);
  need(obj(touchedSource), "invalid touched.json source");
  const optional = [
    "probes",
    "statelessRouters",
    "wrapperTargets",
    "internalSubSelectors",
    "logScopes",
    "assetEventRules",
    "directActivity",
    "innerSubtreeMatch",
    "externalCallFilters",
    "precursorFixtures",
    "traceProbes",
  ].filter(k => Object.hasOwn(touchedSource, k));
  keys(touchedSource, ["format", "selector", ...optional]);
  need(touchedSource.format === "selector-touched/v1", "touched.json requires format selector-touched/v1");
  if (expected?.selector !== undefined) {
    need(typeof touchedSource.selector === "string" && touchedSource.selector.toLowerCase() === String(expected.selector).toLowerCase(),
      "touched.json selector differs from execution source");
  }
  const hasProbes = touchedSource.probes !== undefined;
  const hasLogScopes = touchedSource.logScopes !== undefined;
  const hasStatelessRouters = touchedSource.statelessRouters !== undefined;
  const hasWrapperTargets = touchedSource.wrapperTargets !== undefined;
  const hasInternalSubSelectors = touchedSource.internalSubSelectors !== undefined;
  const hasAssetEventRules = touchedSource.assetEventRules !== undefined;
  const hasDirectActivity = touchedSource.directActivity !== undefined;
  const hasInnerSubtreeMatch = touchedSource.innerSubtreeMatch !== undefined;
  const hasExternalCallFilters = touchedSource.externalCallFilters !== undefined;
  const hasPrecursorFixtures = touchedSource.precursorFixtures !== undefined;
  const hasTraceProbes = touchedSource.traceProbes !== undefined;
  need(
    hasProbes ||
      hasLogScopes ||
      hasStatelessRouters ||
      hasWrapperTargets ||
      hasInternalSubSelectors ||
      hasAssetEventRules ||
      hasDirectActivity ||
      hasInnerSubtreeMatch ||
      hasExternalCallFilters ||
      hasPrecursorFixtures ||
      hasTraceProbes,
    "touched.json must declare at least one touch field (probes, logScopes, statelessRouters, wrapperTargets, internalSubSelectors, assetEventRules, directActivity, innerSubtreeMatch, externalCallFilters, precursorFixtures, or traceProbes)",
  );
  const normRouters = hasStatelessRouters
    ? (touchedSource.statelessRouters as string[]).map(a => getAddress(a).toLowerCase())
    : undefined;
  const normWrapperTargets = hasWrapperTargets
    ? (
        need(Array.isArray(touchedSource.wrapperTargets), "touched.json wrapperTargets must be an array"),
        (touchedSource.wrapperTargets as unknown[]).map((a) => {
          need(typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a), "touched.json wrapperTarget must be a 20-byte hex address");
          return getAddress(a).toLowerCase();
        })
      )
    : undefined;
  const normInternalSubSelectors = hasInternalSubSelectors
    ? (
        need(Array.isArray(touchedSource.internalSubSelectors), "touched.json internalSubSelectors must be an array"),
        (touchedSource.internalSubSelectors as unknown[]).map((s) => {
          need(typeof s === "string" && /^0x[0-9a-fA-F]{8}$/.test(s), "touched.json internalSubSelector must be a 4-byte hex selector");
          return s.toLowerCase();
        })
      )
    : undefined;

  let oracleTouch: Data | undefined;
  if (hasProbes) {
    oracleTouch = {
      format: "selector-touched/v1",
      ...(normRouters !== undefined ? { statelessRouters: normRouters } : {}),
      probes: touchedSource.probes,
    };
    validateSelectorOracleTouch(oracleTouch);
  }

  let touchedScopes: Data | undefined;
  const hasScopeFields =
    hasLogScopes ||
    hasWrapperTargets ||
    hasInternalSubSelectors ||
    hasAssetEventRules ||
    hasDirectActivity ||
    hasInnerSubtreeMatch ||
    hasExternalCallFilters ||
    hasPrecursorFixtures ||
    hasTraceProbes ||
    (!hasProbes && hasStatelessRouters);
  if (hasScopeFields) {
    touchedScopes = {
      format: "selector-touched/v1",
      ...(normRouters !== undefined && !hasProbes ? { statelessRouters: normRouters } : {}),
      ...(normWrapperTargets !== undefined ? { wrapperTargets: normWrapperTargets } : {}),
      ...(normInternalSubSelectors !== undefined ? { internalSubSelectors: normInternalSubSelectors } : {}),
      ...(hasLogScopes ? { logScopes: normalizeDeclarativeLogScopes(touchedSource.logScopes) } : {}),
      ...(hasAssetEventRules ? { assetEventRules: touchedSource.assetEventRules } : {}),
      ...(hasDirectActivity ? { directActivity: touchedSource.directActivity } : {}),
      ...(hasInnerSubtreeMatch
        ? {
            innerSubtreeMatch: {
              ...touchedSource.innerSubtreeMatch,
              innerSelector: String(touchedSource.innerSubtreeMatch.innerSelector).toLowerCase(),
            },
          }
        : {}),
      ...(hasExternalCallFilters ? { externalCallFilters: normalizeExternalCallFilters(touchedSource.externalCallFilters) } : {}),
      ...(hasPrecursorFixtures ? { precursorFixtures: normalizePrecursorFixtures(touchedSource.precursorFixtures) } : {}),
      ...(hasTraceProbes ? { traceProbes: normalizeTraceProbes(touchedSource.traceProbes) } : {}),
    };
    validateSelectorTouchedScopes(touchedScopes);
  }

  return {
    ...(oracleTouch !== undefined ? { oracleTouch } : {}),
    ...(touchedScopes !== undefined ? { touchedScopes } : {}),
  };
}

export function compileSelectorExecutionSource(
  source: unknown,
  discoveryRuleHash: string,
  identitySource?: unknown,
  programSources?: readonly unknown[],
  touchedSource?: unknown | null,
): Data {
  let resolvedTouchedSource: unknown = touchedSource === null ? undefined : touchedSource;
  if (
    touchedSource === undefined &&
    obj(source) &&
    typeof source.selector === "string" &&
    /^0x[0-9a-fA-F]{8}$/.test(source.selector)
  ) {
    resolvedTouchedSource = readSelectorTouchedSourceSync(
      new URL(`./venues/selector-native/selector-${source.selector.slice(2).toLowerCase()}-family/`, import.meta.url),
    );
  }
  const raw = compileExecutionSource(source, discoveryRuleHash, programSources, resolvedTouchedSource);
  if (identitySource === undefined) return raw;
  const identities = compileIdentitySource(identitySource, raw);
  const merged = { ...raw, programs: [...identities, ...raw.programs] };
  normalizeSelectorNativeExecutionDefinition(merged);
  return merged;
}

/**
 * Single canonical directory loader for authored `selector-<hex>-family/` bundles
 * (`execution.source.json` + optional `identity.source.json` + `programs/*.program.json` + optional `touched.json`).
 * Rejects retired `oracle.json`. Used by build/test harnesses so no caller independently parses `touched.json`.
 */
export function compileSelectorFamilyDirectorySync(
  familyDir: string | URL,
  discoveryRuleHash: string,
): Data {
  const dir = typeof familyDir === "string" ? familyDir : fileURLToPath(familyDir);
  const execSrcPath = join(dir, "execution.source.json");
  const execSrc = JSON.parse(readFileSync(execSrcPath, "utf8"));
  const identitySrcPath = join(dir, "identity.source.json");
  const identitySrc = existsSync(identitySrcPath)
    ? JSON.parse(readFileSync(identitySrcPath, "utf8"))
    : undefined;
  const touchedSrc = readSelectorTouchedSourceSync(dir) ?? null;
  const programSources = readSelectorProgramSourcesSync(dir);
  return compileSelectorExecutionSource(execSrc, discoveryRuleHash, identitySrc, programSources, touchedSrc);
}
