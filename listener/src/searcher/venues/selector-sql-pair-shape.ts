import { FunctionFragment, Interface } from "ethers";
import { selectorProgramProjection } from "./selector-program-role.js";
import type { SelectorNativeExecutionDefinition, SelectorNativeProgram } from "./selector-native-definition.js";

type Row = Record<string, any>;

const ERC20_TRANSFER_SIGHASH = FunctionFragment.from("function transfer(address,uint256) returns (bool)").format("sighash");

function need(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function ref(x: any): string | undefined {
  if (typeof x === "string" && x.startsWith("$")) return x;
  if (x?.op === "get" && typeof x.args[1] === "string") {
    const p = ref(x.args[0]);
    return p && p + "." + x.args[1];
  }
  if (["lower", "address"].includes(x?.op) && x.args.length === 1) return ref(x.args[0]);
  return undefined;
}

function hasRef(x: any, path: string): boolean {
  return ref(x) === path || (!!x && typeof x === "object" && Object.values(x).some((v) => hasRef(v, path)));
}

function only(x: Row, ...keys: string[]): boolean {
  return x && typeof x === "object" && !Array.isArray(x) && Object.keys(x).every((k) => keys.includes(k));
}

function getterDecoder(expr: any, alias: string, signature: string, id: string) {
  const wrappers: string[] = [];
  while (["lower", "address", "number"].includes(expr?.op) && expr.args.length === 1) {
    wrappers.push(expr.op);
    expr = expr.args[0];
  }
  const a = expr?.args;
  need(
    expr?.op === "decode" &&
      a.length === 4 &&
      a[0] === alias &&
      a[1] === signature &&
      a[3] === 0 &&
      a[2]?.op === "get" &&
      a[2].args[1] === "data" &&
      a[2].args[0]?.op === "returned" &&
      a[2].args[0].args[0] === id,
    "unbound getter decoder",
  );
  return wrappers.reduceRight<unknown>((value, op) => ({ op, args: [value] }), "$decoded");
}

/** Validates and extracts the declarative SQL pair binding shape without runtime compilation. */
export function parseSqlPairBindingShape(def: SelectorNativeExecutionDefinition, p: SelectorNativeProgram) {
  const binding = selectorProgramProjection(p);
  const routes = p.routes;
  const exec = p.execution;
  need(
    def.domain === "swap" &&
      exec &&
      !p.parameters &&
      !p.runtimeEvidence &&
      !p.state &&
      !p.context &&
      !p.receiptChecks &&
      !p.ethCall &&
      !p.dependencies &&
      !p.payment,
    "requires signed, observed, stateful or non-direct execution evidence",
  );
  need(binding && only(binding, "facts", "descriptor", "flow", "nomination") && only(binding.facts as Row), "requires additional binding or identity evidence");
  need(
    routes && !routes.resources && only(routes.venue as Row, "kind", "pool") && (routes.venue as Row).kind === "address-pool",
    "not a single address-pool execution resource",
  );
  const venue = routes.venue as Row;
  const poolField = ref(routes.target);
  need(
    poolField &&
      /^\$descriptor\.\w+$/.test(poolField) &&
      ref(venue.pool) === poolField &&
      (!routes.resource || (only(routes.resource as Row, "target") && ref((routes.resource as Row).target) === poolField)),
    "unbound physical resource",
  );
  const dirs = routes.directions;
  need(
    Array.isArray(dirs) &&
      dirs.length === 2 &&
      dirs.every(
        (d) =>
          d.enabled === true &&
          !d.executionAssets &&
          d.tokenInId == null &&
          d.tokenOutId == null &&
          d.fields &&
          ![
            "tokenIn",
            "tokenOut",
            "tokenInId",
            "tokenOutId",
            "poolId",
            "poolNamespace",
            "executionAssets",
            "resource",
            "resources",
            "venue",
            "target",
            "routeKey",
            "direction",
            "adapterId",
          ].some((k) => Object.hasOwn(d.fields, k)) &&
          only(d, "id", "enabled", "tokenIn", "tokenOut", "taxonomy", "fields") &&
          d.taxonomy?.slotKind === "swap",
      ),
    "unproven directional or native asset semantics",
  );
  const f0 = ref(dirs[0].tokenIn);
  const f1 = ref(dirs[0].tokenOut);
  need(
    f0 && f1 && f0 !== f1 && [f0, f1].every((s) => /^\$descriptor\.\w+$/.test(s)) && ref(dirs[1].tokenIn) === f1 && ref(dirs[1].tokenOut) === f0,
    "pair not independently bound",
  );
  const descriptor = binding.descriptor as Row;
  const fields = descriptor?.op === "merge" && descriptor.args.length === 1 ? descriptor.args[0] : descriptor;
  need(ref(fields?.[poolField.split(".")[1]!]) === "$target", "descriptor does not bind the SQL pool");

  const fn = FunctionFragment.from(def.signature);
  const entry = (call: Row | undefined) =>
    call && ref(call.target) === poolField && !call.value && FunctionFragment.from(call.signature).format("sighash") === fn.format("sighash");
  const math = (s: Row) => only(s, "id", "when", "math") && s.math;
  const staticRead = (s: Row) =>
    only(s, "id", "when", "static", "call") &&
    s.static === true &&
    s.call &&
    !s.call.value &&
    [poolField, "$route.tokenIn", "$route.tokenOut"].includes(ref(s.call.target) ?? "") &&
    ["view", "pure"].includes(FunctionFragment.from(s.call.signature).stateMutability);
  const payment = (call: Row) =>
    ref(call.target) === "$route.tokenIn" &&
    !call.value &&
    FunctionFragment.from(call.signature).format("sighash") === ERC20_TRANSFER_SIGHASH &&
    call.args?.length === 2 &&
    ref(call.args[0]) === poolField &&
    only(call.args[1], "runtime") &&
    call.args[1].runtime === "amountIn";
  need(
    exec.version === 2 &&
      exec.requireCanonicalSource === true &&
      !exec.quoteOutput &&
      Array.isArray(exec.steps) &&
      exec.steps.length > 0 &&
      exec.steps.every(
        (s: Row) =>
          math(s) ||
          staticRead(s) ||
          (s.frame && only(s, "id", "when", "frame") && s.frame.callback && entry(s.frame.call)) ||
          (only(s, "id", "when", "call") && s.call && (entry(s.call) || payment(s.call))),
      ),
    "unsupported entry, funding, or callback target",
  );
  const entries: Row[] = exec.steps.filter((s: Row) => !s.static && entry(s.frame?.call ?? s.call));
  need(
    entries.length > 0 &&
      (!p.quoteOutput ||
        (p.quoteOutput.version === 1 && Array.isArray(p.quoteOutput.steps) && p.quoteOutput.steps.every((s: Row) => math(s) || staticRead(s)))),
    "missing entry or unsupported in-VM pricing recipe",
  );

  const flow = binding.flow;
  const steps = flow?.steps;
  need(
    flow && Array.isArray(steps) && [1, 2].includes(steps.length) && Array.isArray(steps[0].requests) && !steps[0].decode && steps[0].result && !steps[0].when,
    "needs other data than independent pool fields",
  );
  const step = steps[0];
  const getters = new Map<string, { abi: Interface; fn: FunctionFragment; project: unknown }>();
  for (const r of step.requests) {
    need(
      only(r, "id", "to", "kind", "data", "completion") && r.kind === "eth-call" && r.completion === "return-data" && ref(r.to) === "$target" && r.data?.op === "encode",
      "not a direct pool field read",
    );
    const [alias, signature, args] = r.data.args;
    const decl = p.values?.abi?.[alias];
    need(typeof signature === "string" && Array.isArray(args) && !args.length && Array.isArray(decl) && decl.length === 1, "not a declared argument-free getter");
    const getterFn = FunctionFragment.from(decl[0]);
    const name = getterFn.name;
    const out = getterFn.outputs[0]?.type;
    const path = "$descriptor." + name;
    need(
      getterFn.format("sighash") === signature &&
        getterFn.inputs.length === 0 &&
        ["view", "pure"].includes(getterFn.stateMutability) &&
        getterFn.outputs.length === 1 &&
        !getters.has(r.id) &&
        flow.result?.[step.id]?.[name] === "$steps." + step.id + "." + name &&
        fields[name] === "$binding." + step.id + "." + name,
      "unbound or non-scalar pool field",
    );
    need(
      out === "address"
        ? [f0, f1].includes(path)
        : !!out && /^u?int\d+$/.test(out) && hasRef(routes.checks, path) && dirs.every((d) => ref(d.fields[name]) === path),
      "additional getter is not a pair asset or required numeric route field",
    );
    getters.set(r.id, { abi: new Interface([getterFn]), fn: getterFn, project: getterDecoder(step.result[name], alias, signature, r.id) });
  }
  const names = new Set([...getters.values()].filter(({ fn: f }) => f.outputs[0]?.type === "address").map(({ fn: f }) => "$descriptor." + f.name));
  need(names.size === 2 && names.has(f0) && names.has(f1), "both directed assets must come from pool reads");
  need(
    Object.keys(step.result).length === getters.size &&
      only(flow.result, ...steps.map((s: Row) => s.id)) &&
      Object.keys(flow.result[step.id]).length === getters.size,
    "requires additional derived binding data",
  );

  const codeFields: { key: string; assetField: string }[] = [];
  const next = steps[1];
  if (next) {
    need(
      !next.decode &&
        !next.when &&
        Array.isArray(next.requests) &&
        next.requests.length === 2 &&
        next.result &&
        Object.keys(next.result).length === 2 &&
        Object.keys(flow.result[next.id] ?? {}).length === 2,
      "not a two-asset transfer-model code projection",
    );
    for (const [key, val] of Object.entries(next.result) as [string, Row][]) {
      const rr = next.requests.filter((r: Row) => r.id === val.args?.[0]);
      need(
        val.op === "code" &&
          val.args.length === 1 &&
          rr.length === 1 &&
          only(rr[0], "id", "kind", "address") &&
          rr[0].kind === "get-code" &&
          flow.result[next.id][key] === "$steps." + next.id + "." + key &&
          hasRef(fields, "$binding." + next.id + "." + key),
        "not a declared token code field",
      );
      const asset = [...names].map((s) => s.slice("$descriptor.".length)).find((a) => ref(rr[0].address) === "$steps." + step.id + "." + a);
      need(asset && !codeFields.some((f) => f.assetField === asset), "code target is not a unique directed pool asset");
      codeFields.push({ key, assetField: asset });
    }
  }

  return { flow, getters, codeFields, entries };
}

const sqlPairShapeCache = new WeakMap<SelectorNativeExecutionDefinition, WeakMap<SelectorNativeProgram, boolean>>();

/** Returns whether a swap program binds a two-asset address pool purely from on-chain getters. */
export function hasSqlPairBindingShape(def: SelectorNativeExecutionDefinition, p: SelectorNativeProgram): boolean {
  const frozen = Object.isFrozen(def) && Object.isFrozen(p);
  if (frozen) {
    const cached = sqlPairShapeCache.get(def)?.get(p);
    if (cached !== undefined) return cached;
  }
  let ok = false;
  try {
    parseSqlPairBindingShape(def, p);
    ok = true;
  } catch {
    ok = false;
  }
  if (frozen) {
    let byProgram = sqlPairShapeCache.get(def);
    if (!byProgram) {
      byProgram = new WeakMap();
      sqlPairShapeCache.set(def, byProgram);
    }
    byProgram.set(p, ok);
  }
  return ok;
}
