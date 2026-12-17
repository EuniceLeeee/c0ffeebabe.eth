import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AbiCoder, FunctionFragment, Interface } from "ethers";
import { ADDR } from "../shared/constants/addresses.js";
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
} from "./venues/selector-native-definition.js";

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
    msg.includes("too many requests") ||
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
  return (
    msg.includes("execution reverted") ||
    msg.includes("vm execution error") ||
    msg.includes("invalid opcode") ||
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
  if (lower === ZERO_ADDRESS || lower === NATIVE_SENTINEL) return null;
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
      if (probe.childCalls?.length) {
        let current = [...frontier];
        for (let depth = 0; depth < 3 && current.length > 0; depth++) {
          const next: string[] = [];
          for (const parent of current) {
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
      }
      for (const tc of probe.traceCalls ?? []) {
        const target = resolveCallTarget(tc.to, vars, vars.pool);
        if (!target) continue;
        const trace = await safeTrace(target, encodeCallSpec(tc, vars));
        if (trace) {
          collectTraceStatefulTargets(trace, new Set([vars.pool, vars.tokenIn, vars.tokenOut, WETH_LOWER]), stateless, add);
        }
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
  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as {
        format?: string;
        fingerprint?: string;
        targetsByEdge?: Record<string, string[]>;
      };
      if (
        parsed.format === "verified-oracle-touch-facts/v2" &&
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
    } catch {
      // Recompute cleanly on corrupt cache.
    }
  }

  const blockTag = input.anchorBlockHash;
  const maxRpcAttempts = Math.max(1, input.maxRpcAttempts ?? 8);
  const retryBaseDelayMs = Math.max(1, input.retryBaseDelayMs ?? 400);
  const effectiveConcurrency = Math.max(1, Math.min(16, input.concurrency ?? 6));
  let rpcCounter = 1;
  let throttleUntilMs = 0;

  const sleepMs = (ms: number): Promise<void> =>
    ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));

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
      msg.includes("exceeded") && msg.includes("capacity") ||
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
      const waitGateMs = throttleUntilMs - Date.now();
      if (waitGateMs > 0) await sleepMs(waitGateMs);
      let retryAfterHeaderMs: number | null = null;
      try {
        const res = await fetch(input.rpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: rpcCounter++, method, params }),
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) {
          retryAfterHeaderMs = parseRetryAfterMs(res.headers?.get?.("retry-after") ?? null);
          const httpErr = new Error(`oracle fact RPC HTTP ${res.status}`) as Error & { status?: number };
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
          const lower = errMsg.toLowerCase();
          const isNonRevertNodeErr =
            lower.includes("429") ||
            lower.includes("rate limit") ||
            lower.includes("rate-limit") ||
            lower.includes("too many requests") ||
            lower.includes("compute units per second") ||
            lower.includes("timeout") ||
            lower.includes("header not found") ||
            lower.includes("missing trie node") ||
            lower.includes("internal error") ||
            errObj.code === -32603 ||
            errObj.code === -32005 ||
            errObj.code === -32002;
          if (
            !isNonRevertNodeErr &&
            (errObj.code === 3 ||
              lower.includes("execution reverted") ||
              lower.includes("vm execution error") ||
              lower.includes("invalid opcode") ||
              lower.includes("out of gas") ||
              lower.includes("revert"))
          ) {
            rpcErr.evmRevert = true;
          }
          throw rpcErr;
        }
        return body.result;
      } catch (err) {
        lastErr = err;
        if (attempt >= maxRpcAttempts || !isTransientRpcTransportError(err)) {
          throw err;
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

  const resolvedTouches = await resolveSqlOracleTouchDependencies({
    edges: oracleEdges,
    declarationsBySelector,
    concurrency: effectiveConcurrency,
    call: async (to, data) => {
      const out = await rpcSingle("eth_call", [{ to, data }, blockTag]);
      return typeof out === "string" ? out : "0x";
    },
    traceCall: async (to, data, from) => {
      return rpcSingle("debug_traceCall", [
        { ...(from ? { from } : {}), to, data },
        blockTag,
        { tracer: "callTracer" },
      ]);
    },
  });

  const targetsByEdgeObj: Record<string, string[]> = {};
  const out = new Map<string, ReadonlySet<string>>();
  for (const [edgeKey, touches] of resolvedTouches.entries()) {
    const set = new Set<string>();
    for (const t of touches) {
      if (t.poolAddress) set.add(t.poolAddress.toLowerCase());
    }
    if (set.size > 0) {
      const sorted = [...set].sort();
      targetsByEdgeObj[edgeKey] = sorted;
      out.set(edgeKey, new Set(sorted));
    }
  }

  try {
    mkdirSync(input.cacheDir, { recursive: true });
    const tmp = `${cachePath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(
      tmp,
      JSON.stringify(
        {
          format: "verified-oracle-touch-facts/v2",
          engineFingerprint,
          anchorBlock: input.anchorBlock,
          anchorBlockHash: input.anchorBlockHash.toLowerCase(),
          fingerprint: cacheFingerprint,
          targetsByEdge: targetsByEdgeObj,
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
