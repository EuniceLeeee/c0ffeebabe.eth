import { classifyRpcError, isRethEvmHaltError } from "../shared/rpc/execution-error-classifier.js";
import { prepareGzipJsonRpcFetchInit } from "../shared/rpc/gzip-json-rpc-provider.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AbiCoder, FunctionFragment, Interface } from "ethers";
import { ADDR } from "../shared/constants/addresses.js";
import {
  ACCEPTANCE_BATCH_HARNESS_ADDRESS,
  batchMulticall3Aggregate3,
  isEmbeddableBatchTraceCallbackStub,
  runRevertIsolatedBatchTrace,
  type BatchTraceItem,
} from "./simulator/acceptance-batch-rpc.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import { touchedPoolKey } from "./pool-leg-refresh.js";
import type { SqlExtraPoolTouch } from "./strict-production-runtime-session.js";
import { computeTouchedEngineFingerprint } from "./venues/production-pool-log-scopes.js";
import type {
  SelectorNativeExecutionDefinition,
  SelectorOracleGetterCallSpec,
  SelectorOracleTouchDeclaration,
  SelectorOracleTouchProbe,
  SelectorRouteCalldataDecoder,
  SelectorTraceTouchProbe,
} from "./venues/selector-native-definition.js";

export interface TraceProbeExternalCall {
  readonly target: string;
  readonly kind: "call" | "staticcall";
  readonly sel: string;
  readonly inputHead: string;
  readonly sender: string;
  readonly fromProbe: true;
}

const PRECOMPILE_MAX = 0x1fn;
export function isEvmPrecompileAddress(raw: string | null | undefined): boolean {
  if (!raw || !/^0x0{38}[0-9a-f]{2}$/i.test(raw)) return false;
  const val = BigInt(raw);
  return val >= 1n && val <= PRECOMPILE_MAX;
}

const abi = AbiCoder.defaultAbiCoder();
const ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const NATIVE_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const WETH_LOWER = ADDR.WETH.toLowerCase();
const DECIMALS_SEL = FunctionFragment.from("function decimals() view returns (uint8)").selector.toLowerCase();

/**
 * Classifies whether an RPC error represents a deterministic EVM execution revert
 * (e.g. calling an optional getter that does not exist on a contract) as opposed to
 * a transient RPC / HTTP / 429 / timeout / network / node error.
 *
 * Non-revert RPC errors MUST fail closed and NEVER be swallowed into `null` or cached.
 */
export function isEvmExecutionRevertError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as Record<string, unknown>;
  const code = e.code;
  const rpcCode =
    typeof e.rpcCode === "number"
      ? e.rpcCode
      : typeof (e.error as Record<string, unknown> | undefined)?.code === "number"
        ? ((e.error as Record<string, unknown>).code as number)
        : typeof code === "number"
          ? code
          : undefined;
  const msg = String(
    e.shortMessage ??
      e.reason ??
      (e.error as Record<string, unknown> | undefined)?.message ??
      e.message ??
      "",
  ).toLowerCase();
  const isTransportFailure =
    msg.includes("429") ||
    msg.includes("rate limit") ||
    msg.includes("rate-limit") ||
    msg.includes("too many requests") ||
    msg.includes("compute units per second") ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("etimedout") ||
    msg.includes("enotfound") ||
    msg.includes("socket hang up") ||
    msg.includes("fetch failed") ||
    msg.includes("network error") ||
    msg.includes("http 5") ||
    msg.includes("http 4") ||
    msg.includes("bad gateway") ||
    msg.includes("service unavailable") ||
    msg.includes("header not found") ||
    msg.includes("missing trie node") ||
    msg.includes("internal error") ||
    rpcCode === -32603 ||
    rpcCode === -32005 ||
    rpcCode === -32002;
  if (isTransportFailure) return false;
  if (e.evmRevert === true) return true;
  if (code === "CALL_EXCEPTION") return true;
  if (rpcCode === 3) return true;
  if (isRethEvmHaltError({ code: rpcCode, message: msg })) return true;
  return (
    msg.includes("execution reverted") ||
    msg.includes("vm execution error") ||
    msg.includes("invalid opcode") ||
    msg.includes("invalidfeopcode") ||
    msg.includes("out of gas") ||
    msg.includes("stack underflow") ||
    msg.includes("stack overflow") ||
    msg.includes("invalid jump") ||
    msg.includes("revert")
  );
}

function validAddr(raw: string | null | undefined): string | null {
  if (!raw || !ADDRESS_RE.test(raw)) return null;
  const lower = raw.toLowerCase();
  if (lower === ZERO_ADDRESS || lower === NATIVE_SENTINEL || isEvmPrecompileAddress(lower)) return null;
  return lower;
}

function validEndpointAddr(raw: string | null | undefined): string | null {
  if (!raw || !ADDRESS_RE.test(raw)) return null;
  return raw.toLowerCase();
}

function decodePaddedWordAddress(wordHexNoPrefix: string): string | null {
  if (wordHexNoPrefix.length !== 64) return null;
  if (!/^0{24}[0-9a-f]{40}$/i.test(wordHexNoPrefix)) return null;
  return validAddr("0x" + wordHexNoPrefix.slice(24));
}

function decodeReturnAddress(hex: string | null): string | null {
  if (!hex || !hex.startsWith("0x") || hex.length < 66) return null;
  return decodePaddedWordAddress(hex.slice(2, 66));
}

/** Decode `(address router, bytes data, ...)` regardless of trailing scalar fields. */
function decodeSwapInfo(rawHex: string | null): { router: string; data: string } | null {
  if (!rawHex || !rawHex.startsWith("0x") || rawHex.length < 2 + 192) return null;
  const body = rawHex.slice(2);
  const router = decodePaddedWordAddress(body.slice(0, 64));
  if (!router) return null;
  const offsetBytes = Number(BigInt("0x" + body.slice(64, 128)));
  if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 64 || (offsetBytes + 32) * 2 > body.length) return null;
  const lenStart = offsetBytes * 2;
  const byteLen = Number(BigInt("0x" + body.slice(lenStart, lenStart + 64)));
  if (!Number.isSafeInteger(byteLen) || byteLen < 0 || lenStart + 64 + byteLen * 2 > body.length) return null;
  return { router, data: "0x" + body.slice(lenStart + 64, lenStart + 64 + byteLen * 2).toLowerCase() };
}

function decodeLeadingAddressArray(payloadHexNoSelector: string): string[] | null {
  if (payloadHexNoSelector.length < 192) return null;
  try {
    const off = Number(BigInt("0x" + payloadHexNoSelector.slice(0, 64)));
    if (!Number.isSafeInteger(off) || off < 32 || (off + 32) * 2 > payloadHexNoSelector.length) return null;
    const lenPos = off * 2;
    const count = Number(BigInt("0x" + payloadHexNoSelector.slice(lenPos, lenPos + 64)));
    if (!Number.isSafeInteger(count) || count < 2 || count > 16 || lenPos + 64 + count * 64 > payloadHexNoSelector.length) {
      return null;
    }
    const addrs: string[] = [];
    for (let i = 0; i < count; i++) {
      const a = decodePaddedWordAddress(payloadHexNoSelector.slice(lenPos + 64 + i * 64, lenPos + 128 + i * 64));
      if (!a) return null;
      addrs.push(a);
    }
    return addrs;
  } catch {
    return null;
  }
}

export function collectTraceStatefulTargets(
  frame: unknown,
  excluded: ReadonlySet<string>,
  statelessRouters: ReadonlySet<string>,
  sink: (touch: SqlExtraPoolTouch) => void,
  seenFrames = new Set<object>(),
): void {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return;
  if (seenFrames.has(frame)) return;
  seenFrames.add(frame);
  const rec = frame as Record<string, unknown>;
  const type = typeof rec.type === "string" ? rec.type.toUpperCase() : "";
  const input = typeof rec.input === "string" ? rec.input.toLowerCase() : "";
  const to = typeof rec.to === "string" ? validAddr(rec.to) : null;
  if (to && type !== "DELEGATECALL" && type !== "CALLCODE" && !input.startsWith(DECIMALS_SEL) && !excluded.has(to) && !statelessRouters.has(to)) {
    sink({ poolAddress: to });
  }
  if (Array.isArray(rec.calls)) {
    for (const child of rec.calls) collectTraceStatefulTargets(child, excluded, statelessRouters, sink, seenFrames);
  }
}

export function collectTraceExternalCalls(
  frame: unknown,
  excluded: ReadonlySet<string>,
  statelessRouters: ReadonlySet<string>,
  sink: (call: TraceProbeExternalCall) => void,
  options?: { readonly skipRoot?: boolean; readonly parentFrom?: string },
  seenFrames = new Set<object>(),
): void {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return;
  if (seenFrames.has(frame)) return;
  seenFrames.add(frame);
  const rec = frame as Record<string, unknown>;
  const type = typeof rec.type === "string" ? rec.type.toUpperCase() : "";
  const input = typeof rec.input === "string" && rec.input.startsWith("0x") ? rec.input.toLowerCase() : "0x";
  const to = typeof rec.to === "string" ? validAddr(rec.to) : null;
  const from =
    (typeof rec.from === "string" ? validAddr(rec.from) : null) ??
    options?.parentFrom ??
    undefined;
  if (
    options?.skipRoot !== true &&
    to &&
    (type === "CALL" || type === "STATICCALL") &&
    !input.startsWith(DECIMALS_SEL) &&
    !excluded.has(to) &&
    !statelessRouters.has(to)
  ) {
    sink({
      target: to,
      kind: type === "STATICCALL" ? "staticcall" : "call",
      sel: input.length >= 10 ? input.slice(0, 10) : "0x",
      inputHead: input.slice(0, 522),
      sender: from ?? to,
      fromProbe: true,
    });
  }
  if (Array.isArray(rec.calls)) {
    const nextParentFrom = to ?? from;
    for (const child of rec.calls) {
      collectTraceExternalCalls(
        child,
        excluded,
        statelessRouters,
        sink,
        { skipRoot: false, parentFrom: nextParentFrom },
        seenFrames,
      );
    }
  }
}

interface EdgeVars {
  readonly pool: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
}

function resolveArgValue(expr: string, vars: EdgeVars): string | bigint {
  if (expr === "$pool") return vars.pool;
  if (expr === "$tokenIn") return vars.tokenIn;
  if (expr === "$tokenOut") return vars.tokenOut;
  if (/^[0-9]+$/.test(expr)) return BigInt(expr);
  return expr;
}

function resolveCallTarget(to: string | undefined, vars: EdgeVars, defaultTarget: string): string | null {
  const raw =
    to === undefined
      ? defaultTarget
      : to === "$pool"
        ? vars.pool
        : to === "$tokenIn"
          ? vars.tokenIn
          : to === "$tokenOut"
            ? vars.tokenOut
            : to.toLowerCase();
  return validAddr(raw);
}

const fragmentCache = new Map<string, { readonly fn: FunctionFragment; readonly iface: Interface; readonly selector: string }>();

function compiledFunction(sig: string): { readonly fn: FunctionFragment; readonly iface: Interface; readonly selector: string } {
  let hit = fragmentCache.get(sig);
  if (!hit) {
    const fn = FunctionFragment.from(sig);
    hit = { fn, iface: new Interface([fn]), selector: fn.selector.toLowerCase() };
    fragmentCache.set(sig, hit);
  }
  return hit;
}

function encodeCallSpec(spec: SelectorOracleGetterCallSpec, vars: EdgeVars): string {
  if (spec.selector !== undefined) {
    const sel = spec.selector.toLowerCase();
    if (!spec.args?.length) return sel;
    const values = spec.args.map(a => resolveArgValue(a, vars));
    const types = values.map(v => (typeof v === "bigint" ? "uint256" : "address"));
    return sel + abi.encode(types, values).slice(2);
  }
  const { fn, iface } = compiledFunction(spec.call!);
  const values = (spec.args ?? []).map(a => resolveArgValue(a, vars));
  return iface.encodeFunctionData(fn.name, values);
}

function encodeSignatureCall(sig: string, values: readonly unknown[]): string {
  const { fn, iface } = compiledFunction(sig);
  return iface.encodeFunctionData(fn.name, values);
}

function walkDecodedPath(root: unknown, segments: readonly (number | string)[]): unknown {
  let cur: unknown = root;
  for (const seg of segments) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[seg];
  }
  return cur;
}

function decoderMatchesSelector(dec: SelectorRouteCalldataDecoder, sel: string): boolean {
  switch (dec.kind) {
    case "delegate-pair":
    case "fixed-word-addresses":
    case "word-address":
      return dec.selectors.some((s) => s.toLowerCase() === sel);
    case "packed-bytes-hop-lookup":
    case "abi-bytes32-pool-ids":
      return compiledFunction(dec.signature).selector === sel;
    case "abi-address-path-lookup":
      if (dec.signature !== undefined) return compiledFunction(dec.signature).selector === sel;
      return dec.selectors?.some((s) => s.toLowerCase() === sel) === true;
  }
}

/** Unified 100% protocol-agnostic runtime resolver for any SQL selector declaring
 * `touched.json` probes (`SelectorOracleTouchDeclaration`). Evaluates declarative getter
 * trees, sub-oracle registries, generic `routeDecoders`, and optional anchored `callTracer`
 * probes. Distinguishes EVM execution reverts (graceful `null`) from transient RPC/HTTP/429
 * errors (fail-closed rethrow with zero cache poisoning). */
export async function resolveSqlOracleTouchDependencies(input: {
  readonly edges: readonly Pick<SqlPriceEdge, "candidateInstanceKey" | "selector" | "poolAddress" | "tokenIn" | "tokenOut">[];
  readonly declarationsBySelector: ReadonlyMap<string, SelectorOracleTouchDeclaration>;
  readonly call: (to: string, data: string) => Promise<string>;
  readonly traceCall?: (to: string, data: string, from?: string) => Promise<unknown>;
  readonly signal?: AbortSignal;
  readonly concurrency?: number;
}): Promise<ReadonlyMap<string, readonly SqlExtraPoolTouch[]>> {
  const targets = input.edges.filter(e => input.declarationsBySelector.has(e.selector.toLowerCase()));
  if (targets.length === 0) return new Map();

  const callMemo = new Map<string, Promise<string | null>>();
  const traceMemo = new Map<string, Promise<unknown | null>>();
  const statelessCache = new WeakMap<SelectorOracleTouchDeclaration, ReadonlySet<string>>();

  const statelessFor = (decl: SelectorOracleTouchDeclaration): ReadonlySet<string> => {
    let cached = statelessCache.get(decl);
    if (!cached) {
      cached = new Set((decl.statelessRouters ?? []).map(r => r.toLowerCase()));
      statelessCache.set(decl, cached);
    }
    return cached;
  };

  const safeCall = (to: string, data: string): Promise<string | null> => {
    input.signal?.throwIfAborted();
    const key = `${to.toLowerCase()}:${data.toLowerCase()}`;
    let pending = callMemo.get(key);
    if (!pending) {
      pending = input.call(to, data).then(
        res => (typeof res === "string" ? res.toLowerCase() : null),
        err => {
          if (input.signal?.aborted || !isEvmExecutionRevertError(err)) {
            callMemo.delete(key);
            throw err;
          }
          return null;
        },
      );
      callMemo.set(key, pending);
    }
    return pending;
  };

  const safeTrace = (to: string, data: string, from?: string): Promise<unknown | null> => {
    if (!input.traceCall) return Promise.resolve(null);
    input.signal?.throwIfAborted();
    const key = `${(from ?? "").toLowerCase()}:${to.toLowerCase()}:${data.toLowerCase()}`;
    let pending = traceMemo.get(key);
    if (!pending) {
      pending = input.traceCall(to, data, from).catch(err => {
        if (input.signal?.aborted || !isEvmExecutionRevertError(err)) {
          traceMemo.delete(key);
          throw err;
        }
        return null;
      });
      traceMemo.set(key, pending);
    }
    return pending;
  };

  const runProbe = async (
    decl: SelectorOracleTouchDeclaration,
    probe: SelectorOracleTouchProbe,
    vars: EdgeVars,
    visitedPairs: Set<string>,
    add: (t: SqlExtraPoolTouch, allowTradedAsset?: boolean) => void,
  ): Promise<void> => {
    const stateless = statelessFor(decl);

    if (probe.kind === "oracle-getters") {
      const frontier = new Set<string>();
      const seenTargets = new Set<string>();
      const expandedParents = new Set<string>();
      const expandChildCalls = async (seeds: readonly string[]): Promise<void> => {
        if (!probe.childCalls?.length || seeds.length === 0) return;
        let current = seeds.filter((a) => !expandedParents.has(a));
        for (let depth = 0; depth < 3 && current.length > 0; depth++) {
          const next: string[] = [];
          for (const parent of current) {
            if (expandedParents.has(parent)) continue;
            expandedParents.add(parent);
            for (const cc of probe.childCalls) {
              const target = resolveCallTarget(cc.to, vars, parent);
              if (!target) continue;
              const addr = decodeReturnAddress(await safeCall(target, encodeCallSpec(cc, vars)));
              if (addr && !stateless.has(addr)) {
                add({ poolAddress: addr });
                if (!seenTargets.has(addr)) {
                  seenTargets.add(addr);
                  next.push(addr);
                }
              }
            }
          }
          current = next;
        }
      };
      for (const rc of probe.rootCalls) {
        const target = resolveCallTarget(rc.to, vars, vars.pool);
        if (!target) continue;
        const addr = decodeReturnAddress(await safeCall(target, encodeCallSpec(rc, vars)));
        if (addr && !stateless.has(addr)) {
          add({ poolAddress: addr });
          frontier.add(addr);
          seenTargets.add(addr);
        }
      }
      await expandChildCalls([...frontier]);
      const traceDiscovered: string[] = [];
      const addFromTrace = (t: SqlExtraPoolTouch, allowTradedAsset?: boolean): void => {
        add(t, allowTradedAsset);
        const addr = validAddr(t.poolAddress);
        if (addr && !stateless.has(addr) && !seenTargets.has(addr)) {
          seenTargets.add(addr);
          traceDiscovered.push(addr);
        }
      };
      for (const tc of probe.traceCalls ?? []) {
        const target = resolveCallTarget(tc.to, vars, vars.pool);
        if (!target) continue;
        const trace = await safeTrace(target, encodeCallSpec(tc, vars));
        if (trace) {
          collectTraceStatefulTargets(trace, new Set([vars.pool, vars.tokenIn, vars.tokenOut, WETH_LOWER]), stateless, addFromTrace);
        }
      }
      if (traceDiscovered.length > 0) {
        await expandChildCalls(traceDiscovered);
      }
      return;
    }

    if (probe.kind === "sub-oracle") {
      const oracleAddr = decodeReturnAddress(await safeCall(vars.pool, encodeSignatureCall(probe.oracleCall, [])));
      if (!oracleAddr) return;
      if (!stateless.has(oracleAddr)) add({ poolAddress: oracleAddr });
      const { fn: subFrag, iface: subIface } = compiledFunction(probe.subOracleCall);
      const aggCalldata = probe.aggregatorCall ? encodeSignatureCall(probe.aggregatorCall, []) : null;
      const visitedTokens = new Set<string>();
      const excludedTokens = new Set<string>([vars.tokenIn, vars.tokenOut, WETH_LOWER]);

      const resolveTokenSubOracle = async (rawToken: string): Promise<void> => {
        const tok = validAddr(rawToken);
        if (!tok || visitedTokens.has(tok)) return;
        visitedTokens.add(tok);
        excludedTokens.add(tok);

        const statelessImpls = new Set<string>();
        const subRaw = await safeCall(oracleAddr, subIface.encodeFunctionData(subFrag.name, [tok]));
        if (subRaw && subRaw.length >= 66) {
          try {
            const [rawImpl, rawPayload] = subIface.decodeFunctionResult(subFrag.name, subRaw) as unknown as [string, string];
            const impl = validAddr(rawImpl);
            if (impl) statelessImpls.add(impl);
            const payloadHex = typeof rawPayload === "string" ? rawPayload.toLowerCase() : "0x";
            const payloadBytes = (payloadHex.length - 2) / 2;
            if (payloadBytes === 32) {
              const feedProxy = decodePaddedWordAddress(payloadHex.slice(2, 66));
              if (feedProxy) {
                add({ poolAddress: feedProxy });
                if (aggCalldata) {
                  const agg = decodeReturnAddress(await safeCall(feedProxy, aggCalldata));
                  if (agg) add({ poolAddress: agg });
                }
              }
            } else if (payloadBytes >= 96) {
              try {
                const [tokens, pools] = abi.decode(["address[]", "address[]", "uint32[]"], payloadHex) as unknown as [string[], string[], bigint[]];
                for (const p of pools) {
                  const poolAddr = validAddr(p);
                  if (poolAddr) add({ poolAddress: poolAddr });
                }
                for (const subTok of tokens) {
                  await resolveTokenSubOracle(subTok);
                }
              } catch { /* fall through to optional trace */ }
            }
          } catch { /* ignore malformed subOracle return */ }
        }

        if (probe.freshPriceTraceCall) {
          const freshData = encodeSignatureCall(probe.freshPriceTraceCall, [tok]);
          const trace = await safeTrace(oracleAddr, freshData, vars.pool);
          if (trace) {
            const excluded = new Set<string>([...excludedTokens, WETH_LOWER, vars.pool, ...statelessImpls]);
            collectTraceStatefulTargets(trace, excluded, stateless, add);
          }
        }
      };

      for (const tokenExpr of probe.tokens) {
        const tok = tokenExpr === "$tokenIn" ? vars.tokenIn : vars.tokenOut;
        await resolveTokenSubOracle(tok);
      }
      return;
    }

    if (probe.kind === "swap-route-info") {
      const callArgs = probe.args.map(a => resolveArgValue(a, vars));
      const swapInfoRaw = await safeCall(vars.pool, encodeSignatureCall(probe.call, callArgs));
      const swapInfo = decodeSwapInfo(swapInfoRaw);
      if (!swapInfo || swapInfo.data.length < 10) return;

      const { router, data } = swapInfo;
      const sel = data.slice(0, 10);
      const payload = data.slice(10);

      for (const dec of probe.routeDecoders) {
        if (!decoderMatchesSelector(dec, sel)) continue;

        if (dec.kind === "delegate-pair") {
          if (payload.length < 128) return;
          const delIn = decodePaddedWordAddress(payload.slice(0, 64));
          const delOut = decodePaddedWordAddress(payload.slice(64, 128));
          if (!stateless.has(router)) add({ poolAddress: router });
          if (delIn && delOut) {
            const delDecl = input.declarationsBySelector.get(sel) ?? decl;
            await resolveEdgeWithDeclaration(delDecl, { pool: router, tokenIn: delIn, tokenOut: delOut }, visitedPairs, add);
          }
          return;
        }

        if (dec.kind === "packed-bytes-hop-lookup") {
          let pathHex: string | undefined;
          try {
            const { fn, iface } = compiledFunction(dec.signature);
            const decoded = iface.decodeFunctionData(fn, data);
            const rawVal = walkDecodedPath(decoded, dec.argPath);
            if (typeof rawVal === "string") pathHex = rawVal;
          } catch { /* ignore */ }
          if (pathHex) {
            const clean = pathHex.startsWith("0x") ? pathHex.slice(2) : pathHex;
            const factory = decodeReturnAddress(await safeCall(router, encodeSignatureCall(dec.factoryCall, [])));
            const strideHex = dec.strideBytes * 2;
            const hopHex = (dec.strideBytes + 20) * 2;
            const feeStartHex = dec.feeOffsetBytes * 2;
            const feeEndHex = (dec.feeOffsetBytes + dec.feeWidthBytes) * 2;
            if (factory && clean.length >= hopHex) {
              for (let offset = 0; offset + hopHex <= clean.length; offset += strideHex) {
                const tokenA = validAddr("0x" + clean.slice(offset, offset + 40));
                const fee = Number.parseInt(clean.slice(offset + feeStartHex, offset + feeEndHex), 16);
                const tokenB = validAddr("0x" + clean.slice(offset + strideHex, offset + strideHex + 40));
                if (!tokenA || !tokenB || !Number.isFinite(fee)) break;
                const pool = decodeReturnAddress(await safeCall(factory, encodeSignatureCall(dec.poolLookupCall, [tokenA, tokenB, fee])));
                if (pool) add({ poolAddress: pool });
              }
              return;
            }
          }
          continue;
        }

        if (dec.kind === "fixed-word-addresses") {
          const maxReq = Math.max(...dec.wordIndices);
          if (payload.length < (maxReq + 1) * 64) continue;
          for (const idx of dec.wordIndices) {
            const routePool = decodePaddedWordAddress(payload.slice(idx * 64, (idx + 1) * 64));
            if (routePool) add({ poolAddress: routePool }, true);
          }
          if (dec.optionalWordIndices?.length) {
            const maxOpt = Math.max(...dec.optionalWordIndices);
            if (payload.length >= (maxOpt + 1) * 64) {
              for (const idx of dec.optionalWordIndices) {
                const extraPool = decodePaddedWordAddress(payload.slice(idx * 64, (idx + 1) * 64));
                if (extraPool) add({ poolAddress: extraPool }, true);
              }
            }
          }
          return;
        }

        if (dec.kind === "abi-bytes32-pool-ids") {
          try {
            const { fn, iface } = compiledFunction(dec.signature);
            const decoded = iface.decodeFunctionData(fn, data);
            const poolIds: string[] = [];
            if (dec.fieldPath) {
              const v = walkDecodedPath(decoded, dec.fieldPath);
              if (typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v)) poolIds.push(v.toLowerCase());
            } else if (dec.arrayPath && dec.itemField) {
              const arr = walkDecodedPath(decoded, dec.arrayPath);
              if (Array.isArray(arr)) {
                for (const item of arr) {
                  const v = item && typeof item === "object" ? (item as Record<string, unknown>)[dec.itemField] : undefined;
                  if (typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v)) poolIds.push(v.toLowerCase());
                }
              }
            }
            for (const poolId of poolIds) {
              if (dec.bindRouterPoolId !== false) {
                add({ poolAddress: router, poolId, activity: { on: ["pool-id-event"], assets: [] } });
              }
              if (dec.extractLeadingAddress) {
                const poolAddr = validAddr(poolId.slice(0, 42));
                if (poolAddr) add({ poolAddress: poolAddr }, true);
              }
            }
            if (poolIds.length > 0) return;
          } catch { /* fall through */ }
          continue;
        }

        if (dec.kind === "abi-address-path-lookup") {
          let pathAddrs: string[] | null = null;
          if (dec.signature !== undefined && dec.pathArgIndex !== undefined) {
            try {
              const { fn, iface } = compiledFunction(dec.signature);
              const decoded = iface.decodeFunctionData(fn, data);
              const arr = decoded[dec.pathArgIndex];
              if (Array.isArray(arr)) pathAddrs = arr.map((x) => String(x));
            } catch { /* ignore */ }
          } else if (dec.leadingAddressArray) {
            pathAddrs = decodeLeadingAddressArray(payload);
          }
          let resolvedPairs = false;
          if (pathAddrs && dec.factoryCall && dec.pairLookupCall) {
            const factory = decodeReturnAddress(await safeCall(router, encodeSignatureCall(dec.factoryCall, [])));
            if (factory) {
              for (let i = 0; i + 1 < pathAddrs.length; i++) {
                const a = validAddr(pathAddrs[i]);
                const b = validAddr(pathAddrs[i + 1]);
                if (!a || !b) continue;
                const pair = decodeReturnAddress(await safeCall(factory, encodeSignatureCall(dec.pairLookupCall, [a, b])));
                if (pair) {
                  add({ poolAddress: pair });
                  resolvedPairs = true;
                }
              }
            }
          }
          if (!stateless.has(router)) add({ poolAddress: router });
          else if (!resolvedPairs && pathAddrs) {
            for (const p of pathAddrs) {
              const addr = validAddr(p);
              if (addr && addr !== vars.tokenIn && addr !== vars.tokenOut && addr !== WETH_LOWER) add({ poolAddress: addr });
            }
          }
          return;
        }

        if (dec.kind === "word-address") {
          if (payload.length < (dec.wordIndex + 1) * 64) continue;
          const wordAddr = decodePaddedWordAddress(payload.slice(dec.wordIndex * 64, (dec.wordIndex + 1) * 64));
          if (wordAddr) {
            const skip =
              dec.excludeEdgeAddresses === true &&
              (wordAddr === vars.tokenIn || wordAddr === vars.tokenOut || wordAddr === vars.pool);
            if (!skip) add({ poolAddress: wordAddr }, true);
          }
          if (!stateless.has(router)) add({ poolAddress: router }, dec.excludeEdgeAddresses === true);
          return;
        }
      }

      if (!stateless.has(router)) {
        add({ poolAddress: router }, true);
      }
    }
  };

  const resolveEdgeWithDeclaration = async (
    decl: SelectorOracleTouchDeclaration,
    vars: EdgeVars,
    visitedPairs: Set<string>,
    add: (t: SqlExtraPoolTouch, allowTradedAsset?: boolean) => void,
  ): Promise<void> => {
    const pairKey = `${vars.pool}:${vars.tokenIn}:${vars.tokenOut}`;
    if (visitedPairs.has(pairKey)) return;
    visitedPairs.add(pairKey);
    for (const probe of decl.probes) {
      await runProbe(decl, probe, vars, visitedPairs, add);
    }
  };

  const results = new Map<string, readonly SqlExtraPoolTouch[]>();
  const workerCount = Math.max(1, Math.min(input.concurrency ?? 32, targets.length));
  let cursor = 0;

  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      input.signal?.throwIfAborted();
      const idx = cursor++;
      if (idx >= targets.length) return;
      const edge = targets[idx]!;
      const decl = input.declarationsBySelector.get(edge.selector.toLowerCase());
      if (!decl) continue;
      const primaryPool = validAddr(edge.poolAddress);
      const tIn = validEndpointAddr(edge.tokenIn);
      const tOut = validEndpointAddr(edge.tokenOut);
      if (!primaryPool || !tIn || !tOut || tIn === tOut) continue;

      const primaryKey = touchedPoolKey(primaryPool, null);
      const seenKeys = new Set<string>([primaryKey]);
      const collected: SqlExtraPoolTouch[] = [];

      const add = (touch: SqlExtraPoolTouch, allowTradedAsset = false) => {
        const addr = validAddr(touch.poolAddress);
        if (!addr) return;
        if (!allowTradedAsset && touch.poolId == null && (addr === tIn || addr === tOut || addr === WETH_LOWER)) {
          return;
        }
        const key = touchedPoolKey(addr, touch.poolId ?? null);
        if (seenKeys.has(key)) return;
        seenKeys.add(key);
        collected.push(Object.freeze({
          poolAddress: addr,
          ...(touch.poolId != null ? { poolId: touch.poolId } : {}),
          ...(touch.poolNamespace != null ? { poolNamespace: touch.poolNamespace } : {}),
          ...(touch.activity ? { activity: touch.activity } : {}),
        }));
      };

      await resolveEdgeWithDeclaration(decl, { pool: primaryPool, tokenIn: tIn, tokenOut: tOut }, new Set(), add);
      if (collected.length > 0) {
        results.set(edge.candidateInstanceKey, Object.freeze(collected));
      }
    }
  });

  await Promise.all(workers);
  return results;
}

function createPinnedOfflineTouchRpcClient(input: {
  readonly rpcUrl: string;
  readonly maxRpcAttempts?: number;
  readonly retryBaseDelayMs?: number;
  readonly timeoutMs?: number;
  readonly initialSpacingMs?: number;
  readonly maxSpacingMs?: number;
  readonly errorLabel?: string;
}): {
  readonly rpcSingle: (method: string, params: unknown[]) => Promise<unknown>;
  readonly currentSpacingMs: () => number;
} {
  const maxRpcAttempts = Math.max(1, input.maxRpcAttempts ?? 8);
  const retryBaseDelayMs = Math.max(1, input.retryBaseDelayMs ?? 400);
  const timeoutMs = Math.max(1_000, input.timeoutMs ?? 20_000);
  const maxSpacingMs = Math.max(0, input.maxSpacingMs ?? 800);
  let adaptiveSpacingMs = Math.max(0, Math.min(maxSpacingMs, input.initialSpacingMs ?? 0));
  let consecutiveOk = 0;
  let nextDispatchAtMs = 0;
  let rpcCounter = 1;
  let throttleUntilMs = 0;

  const sleepMs = (ms: number): Promise<void> =>
    ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));

  // Reserve a monotonically spaced dispatch slot so concurrent workers never thundering-herd on 429 recovery.
  const reserveDispatchSlot = async (): Promise<void> => {
    const now = Date.now();
    const slotAt = Math.max(now, throttleUntilMs, nextDispatchAtMs);
    nextDispatchAtMs = slotAt + adaptiveSpacingMs;
    const waitMs = slotAt - now;
    if (waitMs > 0) await sleepMs(waitMs);
  };

  const parseRetryAfterMs = (headerVal: string | null): number | null => {
    if (!headerVal) return null;
    const secs = Number(headerVal);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(15_000, Math.ceil(secs * 1000));
    const dateMs = Date.parse(headerVal);
    if (Number.isFinite(dateMs)) return Math.min(15_000, Math.max(0, dateMs - Date.now()));
    return null;
  };

  const isTransientRpcTransportError = (err: unknown): boolean => {
    if (!err || typeof err !== "object") return false;
    const rec = err as {
      evmRevert?: boolean;
      status?: number;
      rpcCode?: number;
      name?: string;
      message?: string;
    };
    if (rec.evmRevert === true) return false;
    if (rec.status === 429 || rec.status === 408 || rec.status === 500 || rec.status === 502 || rec.status === 503 || rec.status === 504) {
      return true;
    }
    if (rec.rpcCode === 429 || rec.rpcCode === -32005 || rec.rpcCode === -32002 || rec.rpcCode === -32016) {
      return true;
    }
    if (rec.name === "AbortError" || rec.name === "TimeoutError" || rec.name === "TypeError") {
      return true;
    }
    const msg = typeof rec.message === "string" ? rec.message.toLowerCase() : "";
    return (
      msg.includes("429") ||
      msg.includes("rate limit") ||
      msg.includes("rate-limit") ||
      msg.includes("too many requests") ||
      msg.includes("compute units per second") ||
      (msg.includes("exceeded") && msg.includes("capacity")) ||
      msg.includes("throttl") ||
      msg.includes("timeout") ||
      msg.includes("timed out") ||
      msg.includes("econnreset") ||
      msg.includes("etimedout") ||
      msg.includes("socket hang up") ||
      msg.includes("fetch failed") ||
      msg.includes("temporarily unavailable")
    );
  };

  const rpcSingleUncached = async (method: string, params: unknown[]): Promise<unknown> => {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxRpcAttempts; attempt++) {
      await reserveDispatchSlot();
      let retryAfterHeaderMs: number | null = null;
      try {
        const prepared = prepareGzipJsonRpcFetchInit(
          input.rpcUrl,
          JSON.stringify({ jsonrpc: "2.0", id: rpcCounter++, method, params }),
        );
        const res = await fetch(input.rpcUrl, {
          method: "POST",
          headers: prepared.headers,
          body: prepared.body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          retryAfterHeaderMs = parseRetryAfterMs(res.headers?.get?.("retry-after") ?? null);
          const httpErr = new Error(`${input.errorLabel ?? "oracle fact RPC"} HTTP ${res.status}`) as Error & { status?: number };
          httpErr.status = res.status;
          throw httpErr;
        }
        const body = (await res.json()) as {
          result?: unknown;
          error?: { code?: number; message?: string; data?: unknown } | string | null;
        };
        if (body.error != null) {
          const errObj = typeof body.error === "object" ? body.error : { message: String(body.error) };
          const errMsg = typeof errObj.message === "string" ? errObj.message : String(body.error);
          const rpcErr = new Error(errMsg) as Error & { rpcCode?: number; data?: unknown; evmRevert?: boolean };
          if (typeof errObj.code === "number") rpcErr.rpcCode = errObj.code;
          if (errObj.data !== undefined) rpcErr.data = errObj.data;
          if (isEvmExecutionRevertError(rpcErr)) {
            rpcErr.evmRevert = true;
          }
          throw rpcErr;
        }
        consecutiveOk++;
        if (adaptiveSpacingMs > (input.initialSpacingMs ?? 0) && consecutiveOk >= 25) {
          consecutiveOk = 0;
          adaptiveSpacingMs = Math.max(input.initialSpacingMs ?? 0, Math.floor(adaptiveSpacingMs * 0.9));
        }
        return body.result;
      } catch (err) {
        lastErr = err;
        if (attempt >= maxRpcAttempts || !isTransientRpcTransportError(err)) {
          throw err;
        }
        consecutiveOk = 0;
        if (maxSpacingMs > 0) {
          adaptiveSpacingMs = Math.min(maxSpacingMs, Math.max(220, Math.ceil(adaptiveSpacingMs * 1.35)));
        }
        const expDelay = Math.min(10_000, retryBaseDelayMs * 2 ** (attempt - 1));
        const jitter = Math.floor(Math.random() * Math.min(300, retryBaseDelayMs));
        const delayMs = Math.max(retryAfterHeaderMs ?? 0, expDelay + jitter);
        throttleUntilMs = Math.max(throttleUntilMs, Date.now() + delayMs);
        await sleepMs(delayMs);
      }
    }
    throw lastErr;
  };

  // Deduplicate identical (method, params) probes across sibling edges at the same anchor block.
  // Never caches failures after retries are exhausted (strict fail-closed).
  const rpcMemo = new Map<string, Promise<unknown>>();
  const rpcSingle = (method: string, params: unknown[]): Promise<unknown> => {
    const key = `${method}:${JSON.stringify(params)}`;
    const existing = rpcMemo.get(key);
    if (existing) return existing;
    const pending = rpcSingleUncached(method, params).catch((err) => {
      rpcMemo.delete(key);
      throw err;
    });
    rpcMemo.set(key, pending);
    return pending;
  };

  return { rpcSingle, currentSpacingMs: () => adaptiveSpacingMs };
}

/**
 * Shared offline per-edge Oracle touch proof resolver used by both Unified Acceptance
 * (`protocol-acceptance-test.ts`) and Ready 7200 companion table materialization
 * (`runtime/sql-ready-builder.ts`) so both hosts produce identical per-edge Oracle proofs.
 */
export async function resolveVerifiedOfflineOracleTouchFacts(input: {
  readonly rpcUrl: string;
  readonly anchorBlock: number;
  readonly anchorBlockHash: string;
  readonly cacheDir: string;
  readonly edges: readonly Pick<SqlPriceEdge, "candidateInstanceKey" | "selector" | "poolAddress" | "tokenIn" | "tokenOut">[];
  readonly definitions: ReadonlyMap<string, Pick<SelectorNativeExecutionDefinition, "oracleTouch">>;
  readonly concurrency?: number;
  readonly maxRpcAttempts?: number;
  readonly retryBaseDelayMs?: number;
}): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const declarationsBySelector = new Map<string, NonNullable<SelectorNativeExecutionDefinition["oracleTouch"]>>();
  const declPayload: Array<[string, unknown]> = [];
  for (const [sel, def] of [...input.definitions.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (def.oracleTouch) {
      declarationsBySelector.set(sel.toLowerCase(), def.oracleTouch);
      declPayload.push([sel.toLowerCase(), def.oracleTouch]);
    }
  }
  if (declarationsBySelector.size === 0) return new Map();

  const oracleEdges = input.edges.filter((e) => declarationsBySelector.has(e.selector.toLowerCase()));
  if (oracleEdges.length === 0) return new Map();

  const engineFingerprint = computeTouchedEngineFingerprint();
  const declHashBySelector = new Map<string, string>();
  for (const [sel, decl] of declarationsBySelector.entries()) {
    declHashBySelector.set(sel, createHash("sha256").update(JSON.stringify(decl)).digest("hex"));
  }
  const cacheFingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        v: 2,
        engineFingerprint,
        anchorBlock: input.anchorBlock,
        anchorBlockHash: input.anchorBlockHash.toLowerCase(),
        decls: declPayload,
        edgeKeys: oracleEdges.map((e) => e.candidateInstanceKey).sort(),
      }),
    )
    .digest("hex");
  const cachePath = join(input.cacheDir, "verified-oracle-touch-facts.json");
  const cachedByEdge = new Map<string, { readonly declHash: string; readonly targets: readonly string[] }>();
  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as {
        format?: string;
        engineFingerprint?: string;
        anchorBlock?: number;
        anchorBlockHash?: string;
        fingerprint?: string;
        targetsByEdge?: Record<string, string[]>;
        byEdge?: Record<string, { declHash?: string; targets?: string[] }>;
      };
      if (
        (parsed.format === "verified-oracle-touch-facts/v2" || parsed.format === "verified-oracle-touch-facts/v3") &&
        parsed.fingerprint === cacheFingerprint &&
        parsed.targetsByEdge &&
        typeof parsed.targetsByEdge === "object"
      ) {
        const restored = new Map<string, ReadonlySet<string>>();
        for (const [ek, addrs] of Object.entries(parsed.targetsByEdge)) {
          if (Array.isArray(addrs) && addrs.length > 0) {
            restored.set(ek, new Set(addrs.map((a) => String(a).toLowerCase())));
          }
        }
        return restored;
      }
      if (
        parsed.format === "verified-oracle-touch-facts/v3" &&
        parsed.engineFingerprint === engineFingerprint &&
        parsed.anchorBlock === input.anchorBlock &&
        parsed.anchorBlockHash?.toLowerCase() === input.anchorBlockHash.toLowerCase() &&
        parsed.byEdge &&
        typeof parsed.byEdge === "object"
      ) {
        for (const [ek, entry] of Object.entries(parsed.byEdge)) {
          if (entry && typeof entry.declHash === "string" && Array.isArray(entry.targets)) {
            cachedByEdge.set(ek, {
              declHash: entry.declHash,
              targets: entry.targets.map((a) => String(a).toLowerCase()),
            });
          }
        }
      }
    } catch {
      // Recompute cleanly on corrupt cache.
    }
  }

  const out = new Map<string, ReadonlySet<string>>();
  const uncachedEdges: typeof oracleEdges = [];
  for (const edge of oracleEdges) {
    const expectedDeclHash = declHashBySelector.get(edge.selector.toLowerCase());
    const hit = cachedByEdge.get(edge.candidateInstanceKey);
    if (hit && expectedDeclHash && hit.declHash === expectedDeclHash) {
      if (hit.targets.length > 0) out.set(edge.candidateInstanceKey, new Set(hit.targets));
    } else {
      uncachedEdges.push(edge);
    }
  }

  if (uncachedEdges.length > 0) {
    const blockTag = input.anchorBlockHash;
    const effectiveConcurrency = Math.max(1, Math.min(32, input.concurrency ?? 16));
    const { rpcSingle } = createPinnedOfflineTouchRpcClient({
      rpcUrl: input.rpcUrl,
      maxRpcAttempts: input.maxRpcAttempts ?? 8,
      retryBaseDelayMs: input.retryBaseDelayMs ?? 400,
    });

    // Deduplicate identical (to, data) eth_call reads and micro-coalesce via Multicall3.aggregate3 (26 CU per 100 calls).
    const callMemo = new Map<string, Promise<string>>();
    type PendingCall = { to: string; data: string; resolve: (v: string) => void; reject: (e: unknown) => void };
    let pendingCalls: PendingCall[] = [];
    let callFlushScheduled = false;
    const flushPendingCalls = () => {
      callFlushScheduled = false;
      const batch = pendingCalls;
      pendingCalls = [];
      if (batch.length === 0) return;
      if (batch.length === 1) {
        const one = batch[0]!;
        void rpcSingle("eth_call", [{ to: one.to, data: one.data }, blockTag]).then(
          (r) => one.resolve(typeof r === "string" ? r : "0x"),
          (e) => one.reject(e),
        );
        return;
      }
      void (async () => {
        try {
          const mcRes = await batchMulticall3Aggregate3({
            rpc: (m, p) => rpcSingle(m, [...p]),
            calls: batch.map((b) => ({ target: b.to, callData: b.data, allowFailure: true })),
            blockTag,
            chunkSize: 100,
            concurrency: 4,
          });
          for (let i = 0; i < batch.length; i++) {
            const r = mcRes[i]!;
            if (r.success) {
              batch[i]!.resolve(r.returnData);
            } else {
              const revErr = new Error("execution reverted") as Error & { evmRevert?: boolean; rpcCode?: number };
              revErr.evmRevert = true;
              revErr.rpcCode = 3;
              batch[i]!.reject(revErr);
            }
          }
        } catch {
          await Promise.all(
            batch.map(async (b) => {
              try {
                const r = await rpcSingle("eth_call", [{ to: b.to, data: b.data }, blockTag]);
                b.resolve(typeof r === "string" ? r : "0x");
              } catch (e) {
                b.reject(e);
              }
            }),
          );
        }
      })();
    };

    // Deduplicate identical (from, to, data) debug_traceCall probes and micro-coalesce via revert-isolated BatchTrace.
    const traceMemo = new Map<string, Promise<unknown>>();
    type PendingTrace = { to: string; data: string; from?: string; resolve: (v: unknown) => void; reject: (e: unknown) => void };
    let pendingTraces: PendingTrace[] = [];
    let traceFlushScheduled = false;
    const runStandaloneTrace = (t: PendingTrace) =>
      rpcSingle("debug_traceCall", [{ ...(t.from ? { from: t.from } : {}), to: t.to, data: t.data }, blockTag, { tracer: "callTracer" }]);
    const flushPendingTraces = () => {
      traceFlushScheduled = false;
      const batch = pendingTraces;
      pendingTraces = [];
      if (batch.length === 0) return;
      const byFrom = new Map<string, PendingTrace[]>();
      const standalone: PendingTrace[] = [];
      for (const item of batch) {
        const effFrom = item.from ? item.from.toLowerCase() : ACCEPTANCE_BATCH_HARNESS_ADDRESS;
        if (isEvmPrecompileAddress(effFrom)) {
          standalone.push(item);
        } else {
          const arr = byFrom.get(effFrom) ?? [];
          arr.push(item);
          byFrom.set(effFrom, arr);
        }
      }
      for (const item of standalone) {
        void runStandaloneTrace(item).then(item.resolve, item.reject);
      }
      for (const [effFrom, group] of byFrom.entries()) {
        if (group.length === 1) {
          const one = group[0]!;
          void runStandaloneTrace(one).then(one.resolve, one.reject);
          continue;
        }
        const CHUNK = 16;
        for (let start = 0; start < group.length; start += CHUNK) {
          const slice = group.slice(start, start + CHUNK);
          void (async () => {
            try {
              const trees = await runRevertIsolatedBatchTrace({
                rpc: (m, p) => rpcSingle(m, [...p]),
                blockTag,
                from: effFrom,
                items: slice.map((s) => ({ to: s.to, data: s.data, gasCap: 1_500_000n })),
              });
              await Promise.all(
                slice.map(async (s, i) => {
                  const tree = trees[i];
                  if (tree) {
                    s.resolve(tree);
                    return;
                  }
                  try {
                    s.resolve(await runStandaloneTrace(s));
                  } catch (e) {
                    s.reject(e);
                  }
                }),
              );
            } catch {
              await Promise.all(
                slice.map(async (s) => {
                  try {
                    s.resolve(await runStandaloneTrace(s));
                  } catch (e) {
                    s.reject(e);
                  }
                }),
              );
            }
          })();
        }
      }
    };

    const resolvedTouches = await resolveSqlOracleTouchDependencies({
      edges: uncachedEdges,
      declarationsBySelector,
      concurrency: effectiveConcurrency,
      call: (to, data) => {
        const k = `${to.toLowerCase()}:${data.toLowerCase()}`;
        let p = callMemo.get(k);
        if (!p) {
          p = new Promise<string>((resolve, reject) => {
            pendingCalls.push({ to: to.toLowerCase(), data: data.toLowerCase(), resolve, reject });
            if (pendingCalls.length >= 100) {
              flushPendingCalls();
            } else if (!callFlushScheduled) {
              callFlushScheduled = true;
              setTimeout(flushPendingCalls, 10);
            }
          });
          callMemo.set(k, p);
          void p.catch(() => {
            if (callMemo.get(k) === p) callMemo.delete(k);
          });
        }
        return p;
      },
      traceCall: (to, data, from) => {
        const k = `${(from ?? "").toLowerCase()}:${to.toLowerCase()}:${data.toLowerCase()}`;
        let p = traceMemo.get(k);
        if (!p) {
          p = new Promise<unknown>((resolve, reject) => {
            pendingTraces.push({ to: to.toLowerCase(), data: data.toLowerCase(), ...(from ? { from: from.toLowerCase() } : {}), resolve, reject });
            if (pendingTraces.length >= 16) {
              flushPendingTraces();
            } else if (!traceFlushScheduled) {
              traceFlushScheduled = true;
              setTimeout(flushPendingTraces, 10);
            }
          });
          traceMemo.set(k, p);
          void p.catch(() => {
            if (traceMemo.get(k) === p) traceMemo.delete(k);
          });
        }
        return p;
      },
    });

    for (const edge of uncachedEdges) {
      const touches = resolvedTouches.get(edge.candidateInstanceKey) ?? [];
      const set = new Set<string>();
      for (const t of touches) {
        if (t.poolAddress) set.add(t.poolAddress.toLowerCase());
      }
      const sorted = [...set].sort();
      const declHash = declHashBySelector.get(edge.selector.toLowerCase()) ?? "";
      cachedByEdge.set(edge.candidateInstanceKey, { declHash, targets: sorted });
      if (sorted.length > 0) out.set(edge.candidateInstanceKey, new Set(sorted));
    }
  }

  const targetsByEdgeObj: Record<string, string[]> = {};
  for (const [ek, set] of [...out.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    targetsByEdgeObj[ek] = [...set].sort();
  }
  const byEdgeObj: Record<string, { declHash: string; targets: readonly string[] }> = {};
  for (const [ek, entry] of [...cachedByEdge.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    byEdgeObj[ek] = { declHash: entry.declHash, targets: entry.targets };
  }

  try {
    mkdirSync(input.cacheDir, { recursive: true });
    const tmp = `${cachePath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(
      tmp,
      JSON.stringify(
        {
          format: "verified-oracle-touch-facts/v3",
          engineFingerprint,
          anchorBlock: input.anchorBlock,
          anchorBlockHash: input.anchorBlockHash.toLowerCase(),
          fingerprint: cacheFingerprint,
          targetsByEdge: targetsByEdgeObj,
          byEdge: byEdgeObj,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    renameSync(tmp, cachePath);
  } catch {
    // Non-fatal on read-only test fixtures.
  }

  return out;
}

export type TraceProbeEdgeInput = Pick<
  SqlPriceEdge,
  "candidateInstanceKey" | "selector" | "poolAddress" | "tokenIn" | "tokenOut" | "hookData" | "executionParamEvidence"
>;

interface CompiledTraceProbeGroup {
  readonly groupKey: string;
  readonly selector: string;
  readonly probeId: string;
  readonly to: string;
  readonly from: string | undefined;
  readonly defaultSender: string;
  readonly gas: string | undefined;
  readonly stateOverrides: Record<string, Record<string, string>> | undefined;
  readonly encodedCalls: readonly string[];
  readonly stopOnFirstHit: boolean;
  readonly maxDiscoveredTargets: number;
  readonly includeTargetInTouches: boolean;
  readonly excludedAddresses: ReadonlySet<string>;
  readonly statelessRouters: ReadonlySet<string>;
  readonly edgeIds: string[];
}

function readEdgeObservedDescriptorMap(
  edge: Pick<SqlPriceEdge, "executionParamEvidence">,
): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  const ev = edge.executionParamEvidence;
  if (!ev || ev.consensus !== "uniform" || !Array.isArray(ev.recipes)) return out;
  for (const recipe of ev.recipes) {
    if (!recipe || !Array.isArray(recipe.observed)) continue;
    for (const obs of recipe.observed) {
      if (obs && typeof obs.key === "string" && typeof obs.value === "string") {
        out.set(obs.key, obs.value);
      }
    }
  }
  return out;
}

function resolveTraceProbeValue(
  expr: unknown,
  ctx: {
    readonly edge: TraceProbeEdgeInput;
    readonly desc: ReadonlyMap<string, string>;
    readonly to?: string;
  },
): { readonly ok: boolean; readonly value: unknown } {
  if (typeof expr === "boolean" || typeof expr === "number") {
    return { ok: true, value: expr };
  }
  if (Array.isArray(expr)) {
    const out: unknown[] = [];
    for (const item of expr) {
      const r = resolveTraceProbeValue(item, ctx);
      if (!r.ok) return { ok: false, value: undefined };
      out.push(r.value);
    }
    return { ok: true, value: out };
  }
  if (typeof expr === "string") {
    if (expr === "$pool") return { ok: true, value: ctx.edge.poolAddress.toLowerCase() };
    if (expr === "$tokenIn") return { ok: true, value: ctx.edge.tokenIn.toLowerCase() };
    if (expr === "$tokenOut") return { ok: true, value: ctx.edge.tokenOut.toLowerCase() };
    if (expr === "$weth") return { ok: true, value: WETH_LOWER };
    if (expr === "$to") return ctx.to ? { ok: true, value: ctx.to } : { ok: false, value: undefined };
    if (expr === "$hookData") {
      const hd =
        typeof ctx.edge.hookData === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(ctx.edge.hookData)
          ? ctx.edge.hookData.toLowerCase()
          : "0x";
      return { ok: true, value: hd };
    }
    if (expr.startsWith("$descriptor.")) {
      const key = expr.slice(1); // "descriptor.xxx"
      const v = ctx.desc.get(key);
      if (v === undefined) return { ok: false, value: undefined };
      return { ok: true, value: v };
    }
    return { ok: true, value: expr };
  }
  return { ok: false, value: undefined };
}

function resolveTraceProbeAddress(
  expr: string,
  ctx: {
    readonly edge: TraceProbeEdgeInput;
    readonly desc: ReadonlyMap<string, string>;
    readonly to?: string;
  },
): string | null {
  const r = resolveTraceProbeValue(expr, ctx);
  if (!r.ok || typeof r.value !== "string") return null;
  return validAddr(r.value);
}

function buildDeclarativeTraceProbePlan(input: {
  readonly edges: readonly TraceProbeEdgeInput[];
  readonly definitions: ReadonlyMap<string, Pick<SelectorNativeExecutionDefinition, "touchedScopes" | "oracleTouch">>;
}): {
  readonly groups: readonly CompiledTraceProbeGroup[];
  readonly matchedEdgeKeys: ReadonlySet<string>;
  readonly declPayload: readonly [string, unknown][];
} {
  const probesBySelector = new Map<
    string,
    { readonly probes: readonly SelectorTraceTouchProbe[]; readonly stateless: ReadonlySet<string> }
  >();
  const declPayload: Array<[string, unknown]> = [];
  for (const [sel, def] of [...input.definitions.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const tp = def.touchedScopes?.traceProbes;
    if (!tp || tp.length === 0) continue;
    const lowSel = sel.toLowerCase();
    const stateless = new Set<string>([
      ...(def.touchedScopes?.statelessRouters ?? []).map((a) => a.toLowerCase()),
      ...(def.oracleTouch?.statelessRouters ?? []).map((a) => a.toLowerCase()),
    ]);
    probesBySelector.set(lowSel, { probes: tp, stateless });
    declPayload.push([lowSel, { traceProbes: tp, stateless: [...stateless].sort() }]);
  }
  if (probesBySelector.size === 0) {
    return { groups: [], matchedEdgeKeys: new Set(), declPayload };
  }

  const edgesBySelector = new Map<string, TraceProbeEdgeInput[]>();
  for (const edge of input.edges) {
    const lowSel = edge.selector.toLowerCase();
    if (!probesBySelector.has(lowSel)) continue;
    let list = edgesBySelector.get(lowSel);
    if (!list) {
      list = [];
      edgesBySelector.set(lowSel, list);
    }
    list.push(edge);
  }

  const groupMap = new Map<string, CompiledTraceProbeGroup>();
  const matchedEdgeKeys = new Set<string>();

  for (const [sel, { probes, stateless }] of probesBySelector.entries()) {
    const famEdges = edgesBySelector.get(sel);
    if (!famEdges || famEdges.length === 0) continue;
    const descByEdge = new Map<TraceProbeEdgeInput, ReadonlyMap<string, string>>();
    for (const e of famEdges) descByEdge.set(e, readEdgeObservedDescriptorMap(e));

    for (const probe of probes) {
      // First pass: count maxEdgesPerKey across edges that satisfy poolAddressEquals + non-zero key.
      const keyCounts = new Map<string, number>();
      const preMatched: Array<{
        readonly edge: TraceProbeEdgeInput;
        readonly desc: ReadonlyMap<string, string>;
        readonly countKey: string | null;
      }> = [];
      for (const edge of famEdges) {
        if (probe.when?.poolAddressEquals && edge.poolAddress.toLowerCase() !== probe.when.poolAddressEquals.toLowerCase()) {
          continue;
        }
        const desc = descByEdge.get(edge)!;
        let countKey: string | null = null;
        if (probe.when?.maxEdgesPerKey) {
          const r = resolveTraceProbeValue(probe.when.maxEdgesPerKey.expr, { edge, desc });
          if (!r.ok || typeof r.value !== "string") continue;
          const normKey = ADDRESS_RE.test(r.value) ? validAddr(r.value) : r.value.toLowerCase();
          if (!normKey) continue;
          countKey = normKey;
          keyCounts.set(countKey, (keyCounts.get(countKey) ?? 0) + 1);
        }
        preMatched.push({ edge, desc, countKey });
      }

      for (const { edge, desc, countKey } of preMatched) {
        if (probe.when?.maxEdgesPerKey && countKey !== null) {
          if ((keyCounts.get(countKey) ?? 0) > probe.when.maxEdgesPerKey.max) continue;
        }
        if (probe.when?.addressBitmask) {
          const bitAddr = resolveTraceProbeAddress(probe.when.addressBitmask.expr, { edge, desc });
          if (!bitAddr) continue;
          const lowMask = (1n << BigInt(probe.when.addressBitmask.lowBits)) - 1n;
          const maskVal = BigInt(probe.when.addressBitmask.mask);
          if (((BigInt(bitAddr) & lowMask) & maskVal) === 0n) continue;
        }
        const to = resolveTraceProbeAddress(probe.to, { edge, desc });
        if (!to) continue;
        const from = probe.from !== undefined ? (resolveTraceProbeAddress(probe.from, { edge, desc, to }) ?? undefined) : undefined;
        if (probe.from !== undefined && !from) continue;

        const encodedCalls: string[] = [];
        let encodeOk = true;
        for (const callSpec of probe.calls) {
          const resolvedArgs = resolveTraceProbeValue(callSpec.args, { edge, desc, to });
          if (!resolvedArgs.ok || !Array.isArray(resolvedArgs.value)) {
            encodeOk = false;
            break;
          }
          try {
            encodedCalls.push(encodeSignatureCall(callSpec.call, resolvedArgs.value).toLowerCase());
          } catch {
            encodeOk = false;
            break;
          }
        }
        if (!encodeOk || encodedCalls.length === 0) continue;

        let stateOverrides: Record<string, Record<string, string>> | undefined;
        if (probe.stateOverrides && probe.stateOverrides.length > 0) {
          stateOverrides = {};
          let ovOk = true;
          for (const ov of probe.stateOverrides) {
            const ovAddr = resolveTraceProbeAddress(ov.address, { edge, desc, to });
            if (!ovAddr) {
              ovOk = false;
              break;
            }
            const entry: Record<string, string> = {};
            if (ov.code !== undefined) entry.code = ov.code.toLowerCase();
            if (ov.balance !== undefined) entry.balance = ov.balance.toLowerCase();
            stateOverrides[ovAddr] = entry;
          }
          if (!ovOk) continue;
        }

        const excludedAddresses = new Set<string>([ZERO_ADDRESS, NATIVE_SENTINEL]);
        for (const ex of probe.excludeAddresses ?? []) {
          const exAddr = resolveTraceProbeAddress(ex, { edge, desc, to });
          if (exAddr) excludedAddresses.add(exAddr);
        }

        const stopOnFirstHit = probe.stopOnFirstHit === true;
        const maxDiscoveredTargets = probe.maxDiscoveredTargets ?? 16;
        const includeTargetInTouches = probe.includeTargetInTouches !== false;
        const groupKey = createHash("sha256")
          .update(
            JSON.stringify({
              sel,
              probeId: probe.id,
              to,
              from: from ?? null,
              gas: probe.gas?.toLowerCase() ?? null,
              stateOverrides: stateOverrides
                ? Object.entries(stateOverrides).sort(([a], [b]) => a.localeCompare(b))
                : null,
              encodedCalls,
              stopOnFirstHit,
              maxDiscoveredTargets,
              includeTargetInTouches,
              excluded: [...excludedAddresses].sort(),
            }),
          )
          .digest("hex");

        let group = groupMap.get(groupKey);
        if (!group) {
          group = {
            groupKey,
            selector: sel,
            probeId: probe.id,
            to,
            from,
            defaultSender: from ?? edge.poolAddress.toLowerCase(),
            gas: probe.gas?.toLowerCase(),
            stateOverrides,
            encodedCalls,
            stopOnFirstHit,
            maxDiscoveredTargets,
            includeTargetInTouches,
            excludedAddresses,
            statelessRouters: stateless,
            edgeIds: [],
          };
          groupMap.set(groupKey, group);
        }
        group.edgeIds.push(edge.candidateInstanceKey);
        matchedEdgeKeys.add(edge.candidateInstanceKey);
      }
    }
  }

  const groups = [...groupMap.values()].sort((a, b) => a.groupKey.localeCompare(b.groupKey));
  for (const g of groups) g.edgeIds.sort();
  return { groups, matchedEdgeKeys, declPayload };
}

/**
 * Pure protocol-agnostic declarative `traceProbes` executor (reads `touchedScopes.traceProbes`
 * from selector family definitions). Preserves full `CALL`/`STATICCALL` metadata (`sender`,
 * `target`, `sel`, `inputHead`) so discovered targets pass through the exact same Parquet fact
 * & scoped-singleton pipeline as witness traces.
 */
export async function resolveDeclarativeTraceProbeCalls(input: {
  readonly edges: readonly TraceProbeEdgeInput[];
  readonly definitions: ReadonlyMap<string, Pick<SelectorNativeExecutionDefinition, "touchedScopes" | "oracleTouch">>;
  readonly traceCall: (
    to: string,
    data: string,
    from?: string,
    options?: { readonly gas?: string; readonly stateOverrides?: Record<string, unknown> },
  ) => Promise<unknown>;
  readonly signal?: AbortSignal;
  readonly concurrency?: number;
  readonly onUnverified?: (edgeIds: readonly string[], reason: string) => void;
  readonly onGroupDone?: () => void;
}): Promise<{
  readonly tracedCallsByEdge: ReadonlyMap<string, readonly TraceProbeExternalCall[]>;
  readonly unverifiedEdgeKeys: ReadonlySet<string>;
  readonly matchedEdgeCount: number;
}> {
  const plan = buildDeclarativeTraceProbePlan({
    edges: input.edges,
    definitions: input.definitions,
  });
  if (plan.groups.length === 0) {
    return { tracedCallsByEdge: new Map(), unverifiedEdgeKeys: new Set(), matchedEdgeCount: 0 };
  }

  const byEdgeMutable = new Map<string, TraceProbeExternalCall[]>();
  const unverifiedEdgeKeys = new Set<string>();
  const workerCount = Math.max(1, Math.min(input.concurrency ?? 12, plan.groups.length));
  let cursor = 0;

  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      input.signal?.throwIfAborted();
      const idx = cursor++;
      if (idx >= plan.groups.length) return;
      const group = plan.groups[idx]!;
      const discoveredTargets = new Set<string>();
      const seenCallKeys = new Set<string>();
      const collected: TraceProbeExternalCall[] = [];
      let infraFailure: string | undefined;

      for (const data of group.encodedCalls) {
        input.signal?.throwIfAborted();
        let trace: unknown;
        try {
          trace = await input.traceCall(group.to, data, group.from, {
            ...(group.gas ? { gas: group.gas } : {}),
            ...(group.stateOverrides ? { stateOverrides: group.stateOverrides } : {}),
          });
        } catch (err) {
          if (input.signal?.aborted) throw err;
          const category = classifyRpcError(err);
          if (
            category === "quota" ||
            category === "transient" ||
            category === "deadline" ||
            category === "malformed" ||
            !isEvmExecutionRevertError(err)
          ) {
            infraFailure ??= category;
          }
          continue;
        }
        if (!trace) continue;
        let hitInThisCall = 0;
        collectTraceExternalCalls(
          trace,
          group.excludedAddresses,
          group.statelessRouters,
          (extCall) => {
            if (!discoveredTargets.has(extCall.target) && discoveredTargets.size >= group.maxDiscoveredTargets) {
              return;
            }
            discoveredTargets.add(extCall.target);
            hitInThisCall++;
            const ck = `${extCall.target}|${extCall.kind}|${extCall.sel}|${extCall.sender}|${extCall.inputHead}`;
            if (!seenCallKeys.has(ck)) {
              seenCallKeys.add(ck);
              collected.push(Object.freeze(extCall));
            }
          },
          { skipRoot: true, parentFrom: group.to },
        );
        if (group.stopOnFirstHit && hitInThisCall > 0) {
          break;
        }
      }

      if (infraFailure !== undefined) {
        for (const eid of group.edgeIds) unverifiedEdgeKeys.add(eid);
        input.onUnverified?.(
          group.edgeIds,
          `traceProbe ${group.selector}:${group.probeId} (${group.to}) failed on infrastructure (${infraFailure})`,
        );
        input.onGroupDone?.();
        continue;
      }

      const finalCalls: TraceProbeExternalCall[] = [];
      if (group.includeTargetInTouches) {
        const firstData = group.encodedCalls[0] ?? "0x";
        finalCalls.push(
          Object.freeze({
            target: group.to,
            kind: "call",
            sel: firstData.length >= 10 ? firstData.slice(0, 10) : "0x",
            inputHead: firstData.slice(0, 522),
            sender: group.defaultSender,
            fromProbe: true,
          }),
        );
      }
      collected.sort(
        (a, b) =>
          a.target.localeCompare(b.target) ||
          a.kind.localeCompare(b.kind) ||
          a.sel.localeCompare(b.sel) ||
          a.inputHead.localeCompare(b.inputHead),
      );
      for (const c of collected) finalCalls.push(c);

      for (const eid of group.edgeIds) {
        let arr = byEdgeMutable.get(eid);
        if (!arr) {
          arr = [];
          byEdgeMutable.set(eid, arr);
        }
        arr.push(...finalCalls);
      }
      input.onGroupDone?.();
    }
  });

  await Promise.all(workers);

  const tracedCallsByEdge = new Map<string, readonly TraceProbeExternalCall[]>();
  for (const [eid, list] of byEdgeMutable.entries()) {
    if (unverifiedEdgeKeys.has(eid)) continue;
    tracedCallsByEdge.set(eid, Object.freeze(list));
  }
  return {
    tracedCallsByEdge,
    unverifiedEdgeKeys,
    matchedEdgeCount: plan.matchedEdgeKeys.size,
  };
}

/**
 * Shared anchor-pinned, cached offline `traceProbes` resolver called by the unified Touch
 * production pipeline (used by both Unified Acceptance and Ready 7200).
 * Cache key binds engineFingerprint + anchorBlockHash + traceProbes declarations + every matched
 * probe group's inputs (descriptors, hookData, calls). Never writes cache when any edge is
 * unverified due to infrastructure failure (fail-closed, clean retry on recovery).
 */
export async function resolveVerifiedOfflineTraceProbeCalls(input: {
  readonly rpcUrl?: string;
  readonly anchorBlock: number;
  readonly anchorBlockHash: string;
  readonly cacheDir: string;
  readonly edges: readonly TraceProbeEdgeInput[];
  readonly definitions: ReadonlyMap<string, Pick<SelectorNativeExecutionDefinition, "touchedScopes" | "oracleTouch">>;
  readonly concurrency?: number;
  readonly maxRpcAttempts?: number;
  readonly retryBaseDelayMs?: number;
  readonly log?: (msg: string) => void;
}): Promise<{
  readonly tracedCallsByEdge: ReadonlyMap<string, readonly TraceProbeExternalCall[]>;
  readonly unverifiedEdgeKeys: ReadonlySet<string>;
  readonly matchedEdgeCount: number;
  readonly fromCache: boolean;
}> {
  const plan = buildDeclarativeTraceProbePlan({
    edges: input.edges,
    definitions: input.definitions,
  });
  if (plan.groups.length === 0) {
    return {
      tracedCallsByEdge: new Map(),
      unverifiedEdgeKeys: new Set(),
      matchedEdgeCount: 0,
      fromCache: false,
    };
  }

  const engineFingerprint = computeTouchedEngineFingerprint();
  const cacheFingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        v: 1,
        engineFingerprint,
        anchorBlock: input.anchorBlock,
        anchorBlockHash: input.anchorBlockHash.toLowerCase(),
        decls: plan.declPayload,
        groups: plan.groups.map((g) => [g.groupKey, g.edgeIds]),
      }),
    )
    .digest("hex");

  const cachePath = join(input.cacheDir, "verified-trace-probe-facts.json");
  const normalizeCalls = (calls: readonly TraceProbeExternalCall[]): readonly TraceProbeExternalCall[] =>
    Object.freeze(
      calls.map((c) =>
        Object.freeze({
          target: String(c.target).toLowerCase(),
          kind: c.kind === "staticcall" ? "staticcall" : "call",
          sel: String(c.sel).toLowerCase(),
          inputHead: String(c.inputHead).toLowerCase(),
          sender: String(c.sender).toLowerCase(),
          fromProbe: true as const,
        }),
      ),
    );
  const cachedByGroupKey = new Map<string, readonly TraceProbeExternalCall[]>();
  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as {
        format?: string;
        engineFingerprint?: string;
        anchorBlock?: number;
        anchorBlockHash?: string;
        fingerprint?: string;
        callsByEdge?: Record<string, TraceProbeExternalCall[]>;
        byGroup?: Record<string, TraceProbeExternalCall[]>;
      };
      if (
        (parsed.format === "verified-trace-probe-facts/v1" || parsed.format === "verified-trace-probe-facts/v2") &&
        parsed.fingerprint === cacheFingerprint &&
        parsed.callsByEdge &&
        typeof parsed.callsByEdge === "object"
      ) {
        const restored = new Map<string, readonly TraceProbeExternalCall[]>();
        for (const [ek, calls] of Object.entries(parsed.callsByEdge)) {
          if (Array.isArray(calls) && calls.length > 0) {
            restored.set(ek, normalizeCalls(calls));
          }
        }
        input.log?.(
          `[trace-probes] Loaded warm verified cache (${restored.size}/${plan.matchedEdgeKeys.size} edges) from ${cachePath}`,
        );
        return {
          tracedCallsByEdge: restored,
          unverifiedEdgeKeys: new Set(),
          matchedEdgeCount: plan.matchedEdgeKeys.size,
          fromCache: true,
        };
      }
      if (
        parsed.format === "verified-trace-probe-facts/v2" &&
        parsed.engineFingerprint === engineFingerprint &&
        parsed.anchorBlock === input.anchorBlock &&
        parsed.anchorBlockHash?.toLowerCase() === input.anchorBlockHash.toLowerCase() &&
        parsed.byGroup &&
        typeof parsed.byGroup === "object"
      ) {
        for (const [gk, calls] of Object.entries(parsed.byGroup)) {
          if (Array.isArray(calls)) {
            cachedByGroupKey.set(gk, normalizeCalls(calls));
          }
        }
      }
    } catch {
      // Recompute cleanly on corrupt cache.
    }
  }

  const uncachedGroups = plan.groups.filter((g) => !cachedByGroupKey.has(g.groupKey));
  if (uncachedGroups.length === 0) {
    const restored = new Map<string, TraceProbeExternalCall[]>();
    for (const g of plan.groups) {
      const calls = cachedByGroupKey.get(g.groupKey) ?? [];
      if (calls.length === 0) continue;
      for (const eid of g.edgeIds) {
        const arr = restored.get(eid) ?? [];
        arr.push(...calls);
        restored.set(eid, arr);
      }
    }
    const frozenOut = new Map<string, readonly TraceProbeExternalCall[]>();
    for (const [ek, arr] of restored.entries()) frozenOut.set(ek, Object.freeze(arr));
    input.log?.(
      `[trace-probes] Loaded incremental per-group verified cache (${plan.groups.length}/${plan.groups.length} groups, 0 RPCs) from ${cachePath}`,
    );
    return {
      tracedCallsByEdge: frozenOut,
      unverifiedEdgeKeys: new Set(),
      matchedEdgeCount: plan.matchedEdgeKeys.size,
      fromCache: true,
    };
  }

  const rpcUrl = input.rpcUrl?.trim() ?? "";
  if (!rpcUrl) {
    throw new Error(
      `Touch traceProbes resolution requires rpcUrl or warm verified cache for ${plan.matchedEdgeKeys.size} matched edges`,
    );
  }

  const blockTag = input.anchorBlockHash;
  let isLoopbackRpc = false;
  try {
    const h = new URL(rpcUrl).hostname.toLowerCase();
    isLoopbackRpc = h === "127.0.0.1" || h === "localhost" || h === "::1";
  } catch {
    isLoopbackRpc = false;
  }
  const effectiveConcurrency = Math.max(1, Math.min(16, input.concurrency ?? (isLoopbackRpc ? 4 : 3)));
  const { rpcSingle, currentSpacingMs } = createPinnedOfflineTouchRpcClient({
    rpcUrl,
    maxRpcAttempts: input.maxRpcAttempts ?? (isLoopbackRpc ? 4 : 10),
    retryBaseDelayMs: input.retryBaseDelayMs ?? (isLoopbackRpc ? 120 : 400),
    initialSpacingMs: isLoopbackRpc ? 0 : 120,
    maxSpacingMs: isLoopbackRpc ? 0 : 900,
    errorLabel: "trace probe RPC",
  });

  if (uncachedGroups.length >= 20) {
    input.log?.(
      `[trace-probes] Probing ${uncachedGroups.length} uncached group(s) (${plan.groups.length - uncachedGroups.length} cached) across ${plan.matchedEdgeKeys.size} edge(s) via revert-isolated BatchTrace (concurrency=${effectiveConcurrency})...`,
    );
  }

  const standaloneTraceCall = (
    to: string,
    data: string,
    from?: string,
    opts?: { readonly gas?: string; readonly stateOverrides?: Record<string, unknown> },
  ) => {
    const txObj: Record<string, unknown> = { to, data };
    if (from) txObj.from = from;
    if (opts?.gas) txObj.gas = opts.gas;
    const tracerCfg: Record<string, unknown> = { tracer: "callTracer" };
    if (opts?.stateOverrides) tracerCfg.stateOverrides = opts.stateOverrides;
    return rpcSingle("debug_traceCall", [txObj, blockTag, tracerCfg]);
  };

  // Pre-execute homogeneous batchable groups via revert-isolated BatchTrace (up to 16 calls per 40-CU debug_traceCall!).
  // Any item returning null (gas cap / cross-item stateOverride collision / batch error) falls back cleanly to standalone.
  const preTracedResults = new Map<string, unknown>();
  const traceItemKey = (groupKey: string, callIdx: number) => `${groupKey}:${callIdx}`;
  type BatchEntry = {
    readonly groupKey: string;
    readonly callIdx: number;
    readonly item: BatchTraceItem;
    readonly from: string;
    readonly callbackStubCode?: string;
  };
  const batchBuckets = new Map<string, BatchEntry[]>();
  for (const g of uncachedGroups) {
    if (!g.from || g.stopOnFirstHit || isEvmPrecompileAddress(g.from)) continue;
    const fromLow = g.from.toLowerCase();
    const fromOv = g.stateOverrides?.[fromLow];
    if (fromOv && Object.keys(fromOv).some((k) => k !== "code")) continue;
    const callbackStubCode = typeof fromOv?.code === "string" ? fromOv.code.toLowerCase() : undefined;
    if (!isEmbeddableBatchTraceCallbackStub(callbackStubCode)) continue;
    const gasCap = g.gas && /^0x[0-9a-f]+$/i.test(g.gas) ? BigInt(g.gas) : 2_000_000n;
    const nonFromOverrides: Record<string, Record<string, unknown>> = {};
    if (g.stateOverrides) {
      for (const [addr, ov] of Object.entries(g.stateOverrides)) {
        if (addr.toLowerCase() !== fromLow) nonFromOverrides[addr.toLowerCase()] = { ...ov };
      }
    }
    const bucketKey = `${fromLow}|${callbackStubCode ?? ""}`;
    let bucket = batchBuckets.get(bucketKey);
    if (!bucket) {
      bucket = [];
      batchBuckets.set(bucketKey, bucket);
    }
    for (let cIdx = 0; cIdx < g.encodedCalls.length; cIdx++) {
      bucket.push({
        groupKey: g.groupKey,
        callIdx: cIdx,
        from: fromLow,
        ...(callbackStubCode ? { callbackStubCode } : {}),
        item: {
          to: g.to,
          data: g.encodedCalls[cIdx]!,
          gasCap,
          ...(Object.keys(nonFromOverrides).length > 0 ? { stateOverrides: nonFromOverrides } : {}),
        },
      });
    }
  }

  const batchJobs: Array<{ from: string; callbackStubCode?: string; entries: BatchEntry[] }> = [];
  for (const entries of batchBuckets.values()) {
    if (entries.length < 3) continue;
    let current: BatchEntry[] = [];
    let currentGasSum = 500_000n;
    let currentOvMap = new Map<string, string>();
    const flushCurrent = () => {
      if (current.length >= 2) {
        batchJobs.push({
          from: current[0]!.from,
          ...(current[0]!.callbackStubCode ? { callbackStubCode: current[0]!.callbackStubCode } : {}),
          entries: current,
        });
      }
      current = [];
      currentGasSum = 500_000n;
      currentOvMap = new Map<string, string>();
    };
    for (const entry of entries) {
      let conflict = false;
      if (entry.item.stateOverrides) {
        for (const [addr, patch] of Object.entries(entry.item.stateOverrides)) {
          const serialized = JSON.stringify(patch);
          const existing = currentOvMap.get(addr);
          if (existing !== undefined && existing !== serialized) {
            conflict = true;
            break;
          }
        }
      }
      const entryGas = entry.item.gasCap + 150_000n;
      if (conflict || current.length >= 28 || (current.length > 0 && currentGasSum + entryGas > 34_000_000n)) {
        flushCurrent();
      }
      current.push(entry);
      currentGasSum += entryGas;
      if (entry.item.stateOverrides) {
        for (const [addr, patch] of Object.entries(entry.item.stateOverrides)) {
          currentOvMap.set(addr, JSON.stringify(patch));
        }
      }
    }
    flushCurrent();
  }

  if (batchJobs.length > 0) {
    let jobCursor = 0;
    let batchesDone = 0;
    let batchHits = 0;
    const batchWorkers = Array.from({ length: Math.min(effectiveConcurrency, batchJobs.length) }, async () => {
      for (;;) {
        const jIdx = jobCursor++;
        if (jIdx >= batchJobs.length) return;
        const job = batchJobs[jIdx]!;
        try {
          const trees = await runRevertIsolatedBatchTrace({
            rpc: (m, p) => rpcSingle(m, [...p]),
            blockTag,
            from: job.from,
            ...(job.callbackStubCode ? { callbackStubCode: job.callbackStubCode } : {}),
            items: job.entries.map((e) => e.item),
          });
          for (let i = 0; i < job.entries.length; i++) {
            const tree = trees[i];
            if (tree) {
              preTracedResults.set(traceItemKey(job.entries[i]!.groupKey, job.entries[i]!.callIdx), tree);
              batchHits++;
            }
          }
        } catch {
          // Any batch-level failure falls back cleanly to standalone resolution & fail-closed infra tracking below.
        }
        batchesDone++;
        if (batchJobs.length >= 20 && (batchesDone % 50 === 0 || batchesDone === batchJobs.length)) {
          input.log?.(
            `[trace-probes] batch-progress=${batchesDone}/${batchJobs.length} hits=${batchHits} spacingMs=${currentSpacingMs()}`,
          );
        }
      }
    });
    await Promise.all(batchWorkers);
  }

  const byEdgeMutable = new Map<string, TraceProbeExternalCall[]>();
  const unverifiedEdgeKeys = new Set<string>();
  const newlyVerifiedByGroup = new Map<string, readonly TraceProbeExternalCall[]>();

  // Restore already-cached groups immediately (0 RPCs).
  for (const g of plan.groups) {
    const cached = cachedByGroupKey.get(g.groupKey);
    if (!cached) continue;
    if (cached.length > 0) {
      for (const eid of g.edgeIds) {
        let arr = byEdgeMutable.get(eid);
        if (!arr) {
          arr = [];
          byEdgeMutable.set(eid, arr);
        }
        arr.push(...cached);
      }
    }
  }

  let completedGroups = plan.groups.length - uncachedGroups.length;
  let failedGroups = 0;
  let groupCursor = 0;
  const finalizeWorkers = Array.from({ length: Math.min(effectiveConcurrency, uncachedGroups.length) }, async () => {
    for (;;) {
      const idx = groupCursor++;
      if (idx >= uncachedGroups.length) return;
      const group = uncachedGroups[idx]!;
      const discoveredTargets = new Set<string>();
      const seenCallKeys = new Set<string>();
      const collected: TraceProbeExternalCall[] = [];
      let infraFailure: string | undefined;

      for (let cIdx = 0; cIdx < group.encodedCalls.length; cIdx++) {
        const data = group.encodedCalls[cIdx]!;
        let trace: unknown = preTracedResults.get(traceItemKey(group.groupKey, cIdx));
        if (trace === undefined) {
          try {
            trace = await standaloneTraceCall(group.to, data, group.from, {
              ...(group.gas ? { gas: group.gas } : {}),
              ...(group.stateOverrides ? { stateOverrides: group.stateOverrides } : {}),
            });
          } catch (err) {
            const category = classifyRpcError(err);
            if (
              category === "quota" ||
              category === "transient" ||
              category === "deadline" ||
              category === "malformed" ||
              !isEvmExecutionRevertError(err)
            ) {
              infraFailure ??= category;
            }
            continue;
          }
        }
        if (!trace) continue;
        let hitInThisCall = 0;
        collectTraceExternalCalls(
          trace,
          group.excludedAddresses,
          group.statelessRouters,
          (extCall) => {
            if (!discoveredTargets.has(extCall.target) && discoveredTargets.size >= group.maxDiscoveredTargets) {
              return;
            }
            discoveredTargets.add(extCall.target);
            hitInThisCall++;
            const ck = `${extCall.target}|${extCall.kind}|${extCall.sel}|${extCall.sender}|${extCall.inputHead}`;
            if (!seenCallKeys.has(ck)) {
              seenCallKeys.add(ck);
              collected.push(Object.freeze(extCall));
            }
          },
          { skipRoot: true, parentFrom: group.to },
        );
        if (group.stopOnFirstHit && hitInThisCall > 0) {
          break;
        }
      }

      if (infraFailure !== undefined) {
        failedGroups++;
        for (const eid of group.edgeIds) unverifiedEdgeKeys.add(eid);
        input.log?.(
          `[trace-probes] unverified (${group.edgeIds.length} edges): traceProbe ${group.selector}:${group.probeId} (${group.to}) failed on infrastructure (${infraFailure})`,
        );
        completedGroups++;
        continue;
      }

      const finalCalls: TraceProbeExternalCall[] = [];
      if (group.includeTargetInTouches) {
        const firstData = group.encodedCalls[0] ?? "0x";
        finalCalls.push(
          Object.freeze({
            target: group.to,
            kind: "call",
            sel: firstData.length >= 10 ? firstData.slice(0, 10) : "0x",
            inputHead: firstData.slice(0, 522),
            sender: group.defaultSender,
            fromProbe: true,
          }),
        );
      }
      collected.sort(
        (a, b) =>
          a.target.localeCompare(b.target) ||
          a.kind.localeCompare(b.kind) ||
          a.sel.localeCompare(b.sel) ||
          a.inputHead.localeCompare(b.inputHead),
      );
      for (const c of collected) finalCalls.push(c);

      const frozenFinal = Object.freeze(finalCalls);
      newlyVerifiedByGroup.set(group.groupKey, frozenFinal);
      if (frozenFinal.length > 0) {
        for (const eid of group.edgeIds) {
          let arr = byEdgeMutable.get(eid);
          if (!arr) {
            arr = [];
            byEdgeMutable.set(eid, arr);
          }
          arr.push(...frozenFinal);
        }
      }
      completedGroups++;
      if (plan.groups.length >= 50 && (completedGroups % 250 === 0 || completedGroups === plan.groups.length)) {
        input.log?.(
          `[trace-probes] progress=${completedGroups}/${plan.groups.length} failedGroups=${failedGroups} spacingMs=${currentSpacingMs()}`,
        );
      }
    }
  });
  await Promise.all(finalizeWorkers);

  const tracedCallsByEdge = new Map<string, readonly TraceProbeExternalCall[]>();
  for (const [eid, list] of byEdgeMutable.entries()) {
    if (unverifiedEdgeKeys.has(eid)) continue;
    tracedCallsByEdge.set(eid, Object.freeze(list));
  }
  const resolved = {
    tracedCallsByEdge,
    unverifiedEdgeKeys,
    matchedEdgeCount: plan.matchedEdgeKeys.size,
  };

  if (resolved.unverifiedEdgeKeys.size === 0) {
    const callsByEdgeObj: Record<string, readonly TraceProbeExternalCall[]> = {};
    for (const [ek, calls] of [...resolved.tracedCallsByEdge.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (calls.length > 0) callsByEdgeObj[ek] = calls;
    }
    const byGroupObj: Record<string, readonly TraceProbeExternalCall[]> = {};
    for (const [gk, calls] of cachedByGroupKey.entries()) byGroupObj[gk] = calls;
    for (const [gk, calls] of newlyVerifiedByGroup.entries()) byGroupObj[gk] = calls;
    try {
      mkdirSync(input.cacheDir, { recursive: true });
      const tmp = `${cachePath}.tmp.${process.pid}.${randomUUID()}`;
      writeFileSync(
        tmp,
        JSON.stringify(
          {
            format: "verified-trace-probe-facts/v2",
            engineFingerprint,
            anchorBlock: input.anchorBlock,
            anchorBlockHash: input.anchorBlockHash.toLowerCase(),
            fingerprint: cacheFingerprint,
            callsByEdge: callsByEdgeObj,
            byGroup: byGroupObj,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      renameSync(tmp, cachePath);
    } catch {
      // Non-fatal on read-only test fixtures.
    }
  } else {
    input.log?.(
      `[trace-probes] Skipped cache write because ${resolved.unverifiedEdgeKeys.size} edges failed verification on infrastructure`,
    );
  }

  return { ...resolved, fromCache: false };
}
