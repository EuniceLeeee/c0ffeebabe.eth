import { AbiCoder, FunctionFragment, Interface } from "ethers";
import { ADDR } from "../shared/constants/addresses.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import { touchedPoolKey } from "./pool-leg-refresh.js";
import type { SqlExtraPoolTouch } from "./strict-production-runtime-session.js";
import type {
  SelectorOracleGetterCallSpec,
  SelectorOracleTouchDeclaration,
  SelectorOracleTouchProbe,
} from "./venues/selector-native-definition.js";

const abi = AbiCoder.defaultAbiCoder();
const ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const NATIVE_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const WETH_LOWER = ADDR.WETH.toLowerCase();
const DECIMALS_SEL = "0x313ce567";

const UNIV3_EXACT_INPUT_02_IFACE = new Interface([
  "function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum))",
]);
const UNIV3_EXACT_INPUT_V1_IFACE = new Interface([
  "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum))",
]);
const BALANCER_SWAP_IFACE = new Interface([
  "function swap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData), (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance), uint256 limit, uint256 deadline)",
]);
const BALANCER_BATCH_SWAP_IFACE = new Interface([
  "function batchSwap(uint8 kind, (bytes32 poolId, uint256 assetInIndex, uint256 assetOutIndex, uint256 amount, bytes userData)[] swaps, address[] assets, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds, int256[] limits, uint256 deadline)",
]);
const UNIV2_SWAP_IFACE = new Interface([
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
]);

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

function collectTraceStatefulTargets(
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

function encodeCallSpec(spec: SelectorOracleGetterCallSpec, vars: EdgeVars): string {
  if (spec.selector !== undefined) {
    const sel = spec.selector.toLowerCase();
    if (!spec.args?.length) return sel;
    const values = spec.args.map(a => resolveArgValue(a, vars));
    const types = values.map(v => (typeof v === "bigint" ? "uint256" : "address"));
    return sel + abi.encode(types, values).slice(2);
  }
  const fn = FunctionFragment.from(spec.call!);
  const values = (spec.args ?? []).map(a => resolveArgValue(a, vars));
  const iface = new Interface([fn]);
  return iface.encodeFunctionData(fn.name, values);
}

function encodeSignatureCall(sig: string, values: readonly unknown[]): string {
  const fn = FunctionFragment.from(sig);
  const iface = new Interface([fn]);
  return iface.encodeFunctionData(fn.name, values);
}

/** Unified runtime resolver for any SQL selector declaring `oracle.json`
 * (`SelectorOracleTouchDeclaration`). Evaluates declarative getter trees,
 * sub-oracle registries, swap-route descriptors, and optional anchored
 * `callTracer` probes to bind external oracle & underlying pool `touched` keys. */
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
          if (input.signal?.aborted) throw err;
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
        if (input.signal?.aborted) throw err;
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
      const subFrag = FunctionFragment.from(probe.subOracleCall);
      const subIface = new Interface([subFrag]);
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
      const hasSel = (list: readonly string[] | undefined) => list?.some(s => s.toLowerCase() === sel) === true;

      if (hasSel(probe.delegateSelectors) && payload.length >= 128) {
        const delIn = decodePaddedWordAddress(payload.slice(0, 64));
        const delOut = decodePaddedWordAddress(payload.slice(64, 128));
        if (!stateless.has(router)) add({ poolAddress: router });
        if (delIn && delOut) {
          const delDecl = input.declarationsBySelector.get(sel) ?? decl;
          await resolveEdgeWithDeclaration(delDecl, { pool: router, tokenIn: delIn, tokenOut: delOut }, visitedPairs, add);
        }
        return;
      }

      if (hasSel(probe.uniV3ExactInputSelectors) && probe.factoryCall && probe.v3GetPoolCall) {
        let pathHex: string | undefined;
        try {
          const [params] = (sel === "0xb858183f" ? UNIV3_EXACT_INPUT_02_IFACE : UNIV3_EXACT_INPUT_V1_IFACE)
            .decodeFunctionData("exactInput", data) as unknown as [{ path: string }];
          pathHex = params.path;
        } catch { /* ignore */ }
        if (pathHex) {
          const clean = pathHex.startsWith("0x") ? pathHex.slice(2) : pathHex;
          const factory = decodeReturnAddress(await safeCall(router, encodeSignatureCall(probe.factoryCall, [])));
          if (factory && clean.length >= 86) {
            for (let offset = 0; offset + 86 <= clean.length; offset += 46) {
              const tokenA = validAddr("0x" + clean.slice(offset, offset + 40));
              const fee = Number.parseInt(clean.slice(offset + 40, offset + 46), 16);
              const tokenB = validAddr("0x" + clean.slice(offset + 46, offset + 86));
              if (!tokenA || !tokenB || !Number.isFinite(fee)) break;
              const v3Pool = decodeReturnAddress(await safeCall(factory, encodeSignatureCall(probe.v3GetPoolCall, [tokenA, tokenB, fee])));
              if (v3Pool) add({ poolAddress: v3Pool });
            }
            return;
          }
        }
      }

      if (hasSel(probe.curveRouteSelectors) && payload.length >= 11 * 64) {
        for (let idx = 1; idx < 11; idx += 2) {
          const routePool = decodePaddedWordAddress(payload.slice(idx * 64, (idx + 1) * 64));
          if (routePool) add({ poolAddress: routePool }, true);
        }
        if (payload.length >= 43 * 64) {
          for (let idx = 38; idx < 43; idx++) {
            const extraPool = decodePaddedWordAddress(payload.slice(idx * 64, (idx + 1) * 64));
            if (extraPool) add({ poolAddress: extraPool }, true);
          }
        }
        return;
      }

      if (hasSel(probe.balancerVaultSwapSelectors)) {
        try {
          const poolIds: string[] = [];
          if (sel === "0x945bcec9") {
            const [, swaps] = BALANCER_BATCH_SWAP_IFACE.decodeFunctionData("batchSwap", data) as unknown as [
              number,
              readonly { poolId: string }[],
            ];
            for (const s of swaps) poolIds.push(s.poolId.toLowerCase());
          } else {
            const [singleSwap] = BALANCER_SWAP_IFACE.decodeFunctionData("swap", data) as unknown as [{ poolId: string }];
            poolIds.push(singleSwap.poolId.toLowerCase());
          }
          for (const poolId of poolIds) {
            add({ poolAddress: router, poolId, activity: { on: ["pool-id-event"], assets: [] } });
            const poolAddr = validAddr(poolId.slice(0, 42));
            if (poolAddr) add({ poolAddress: poolAddr }, true);
          }
          if (poolIds.length > 0) return;
        } catch { /* fall through */ }
      }

      if (hasSel(probe.pendleSwapSelectors) && payload.length >= 128) {
        const pendleMarket = decodePaddedWordAddress(payload.slice(64, 128));
        if (pendleMarket) add({ poolAddress: pendleMarket }, true);
        if (!stateless.has(router)) add({ poolAddress: router });
        return;
      }

      if (hasSel(probe.uniV2PathSelectors)) {
        let path: string[] | null = null;
        if (sel === "0x38ed1739") {
          try {
            const decoded = UNIV2_SWAP_IFACE.decodeFunctionData("swapExactTokensForTokens", data) as unknown as [bigint, bigint, string[]];
            path = decoded[2];
          } catch { /* ignore */ }
        } else {
          path = decodeLeadingAddressArray(payload);
        }
        let resolvedPairs = false;
        if (path && probe.factoryCall && probe.v2GetPairCall) {
          const factory = decodeReturnAddress(await safeCall(router, encodeSignatureCall(probe.factoryCall, [])));
          if (factory) {
            for (let i = 0; i + 1 < path.length; i++) {
              const a = validAddr(path[i]);
              const b = validAddr(path[i + 1]);
              if (!a || !b) continue;
              const pair = decodeReturnAddress(await safeCall(factory, encodeSignatureCall(probe.v2GetPairCall, [a, b])));
              if (pair) {
                add({ poolAddress: pair });
                resolvedPairs = true;
              }
            }
          }
        }
        if (!stateless.has(router)) add({ poolAddress: router });
        else if (!resolvedPairs && path) {
          for (const p of path) {
            const addr = validAddr(p);
            if (addr && addr !== vars.tokenIn && addr !== vars.tokenOut && addr !== WETH_LOWER) add({ poolAddress: addr });
          }
        }
        return;
      }

      if (hasSel(probe.firstWordPoolSelectors) && payload.length >= 64) {
        const firstWordAddr = decodePaddedWordAddress(payload.slice(0, 64));
        if (firstWordAddr && firstWordAddr !== vars.tokenIn && firstWordAddr !== vars.tokenOut && firstWordAddr !== vars.pool) {
          add({ poolAddress: firstWordAddr }, true);
        }
        if (!stateless.has(router)) add({ poolAddress: router }, true);
        return;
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

const UNISWAP_V4_POOL_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90";
const UNISWAP_V4_BEFORE_SWAP_RETURNS_DELTA_BIT = 0x0008;
const UNISWAP_V4_STUB_CODE = "0x60406000f3";
const UNISWAP_V4_HOOK_TRACE_BALANCE = "0xde0b6b3a7640000";
const UNISWAP_V4_HOOK_TRACE_GAS = "0x100000";
const UNISWAP_V4_PROBE_SENDER = "0x1111111111111111111111111111111111111111";
const UNISWAP_V4_MIN_SQRT_PRICE_LIMIT = 4295128740n;
const UNISWAP_V4_MAX_SQRT_PRICE_LIMIT = 1461446703485210103287273052203988822378723970341n;
const UNISWAP_V4_BEFORE_SWAP_IFACE = new Interface([
  "function beforeSwap(address sender, (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, (bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96) params, bytes hookData)",
]);

interface V4HookPoolKeyObserved {
  readonly currency0: string;
  readonly currency1: string;
  readonly fee: number;
  readonly tickSpacing: number;
  readonly hooks: string;
}

function readObservedV4PoolKey(
  edge: Pick<SqlPriceEdge, "selector" | "poolAddress" | "executionParamEvidence">,
): V4HookPoolKeyObserved | null {
  if (edge.selector.toLowerCase() !== "0x48c89491") return null;
  if (edge.poolAddress.toLowerCase() !== UNISWAP_V4_POOL_MANAGER) return null;
  const ev = edge.executionParamEvidence;
  if (!ev || ev.consensus !== "uniform" || !Array.isArray(ev.recipes)) return null;
  let currency0: string | undefined;
  let currency1: string | undefined;
  let feeStr: string | undefined;
  let tickSpacingStr: string | undefined;
  let hooks: string | undefined;
  for (const recipe of ev.recipes) {
    for (const obs of recipe.observed) {
      if (typeof obs.value !== "string") continue;
      if (obs.key === "descriptor.poolKey.currency0") currency0 = obs.value.toLowerCase();
      else if (obs.key === "descriptor.poolKey.currency1") currency1 = obs.value.toLowerCase();
      else if (obs.key === "descriptor.poolKey.fee") feeStr = obs.value;
      else if (obs.key === "descriptor.poolKey.tickSpacing") tickSpacingStr = obs.value;
      else if (obs.key === "descriptor.poolKey.hooks") hooks = obs.value.toLowerCase();
    }
  }
  if (!currency0 || !currency1 || !hooks || feeStr === undefined || tickSpacingStr === undefined) return null;
  if (!ADDRESS_RE.test(currency0) || !ADDRESS_RE.test(currency1) || !ADDRESS_RE.test(hooks)) return null;
  if (hooks === ZERO_ADDRESS) return null;
  const fee = Number(feeStr);
  const tickSpacing = Number(tickSpacingStr);
  if (!Number.isSafeInteger(fee) || !Number.isSafeInteger(tickSpacing)) return null;
  return { currency0, currency1, fee, tickSpacing, hooks };
}

/**
 * Startup-only event-driven dependency discovery for dedicated Uniswap V4
 * custom-curve / aggregator hooks (`BEFORE_SWAP_RETURNS_DELTA`, `fee == 0`,
 * `tickSpacing == 1`, low fan-out `<= maxEdgesPerHook`).
 *
 * Traces `beforeSwap` once per unique dedicated hook with a stubbed
 * `PoolManager` so V4-to-V3 liquidity routing hooks reveal the underlying V3/AMM
 * pools they quote and swap against. Binds those pools via `sqlExtraPoolTouches`
 * (`on: ["call-target", "log-emitter"]`), keeping refresh 100% event-driven
 * (never `each-block`) while strictly guarding against high-fanout singleton hooks.
 */
export async function resolveUniswapV4CustomHookTouchDependencies(input: {
  readonly edges: readonly Pick<
    SqlPriceEdge,
    "candidateInstanceKey" | "selector" | "poolAddress" | "tokenIn" | "tokenOut" | "hookData" | "executionParamEvidence"
  >[];
  readonly traceCall: (
    to: string,
    data: string,
    from: string,
    options?: { readonly gas?: string; readonly stateOverrides?: Record<string, unknown> },
  ) => Promise<unknown>;
  readonly signal?: AbortSignal;
  readonly concurrency?: number;
  readonly maxEdgesPerHook?: number;
  readonly maxUnderlyingTargetsPerHook?: number;
}): Promise<ReadonlyMap<string, readonly SqlExtraPoolTouch[]>> {
  const maxEdgesPerHook = input.maxEdgesPerHook ?? 16;
  const maxTargets = input.maxUnderlyingTargetsPerHook ?? 16;

  // Count ALL V4 edges per non-zero hook address first to enforce the fan-out guard.
  const hookEdgeCounts = new Map<string, number>();
  const parsedByEdge = new Map<
    string,
    {
      readonly edge: (typeof input.edges)[number];
      readonly key: V4HookPoolKeyObserved;
    }
  >();
  for (const edge of input.edges) {
    const key = readObservedV4PoolKey(edge);
    if (!key) continue;
    hookEdgeCounts.set(key.hooks, (hookEdgeCounts.get(key.hooks) ?? 0) + 1);
    parsedByEdge.set(edge.candidateInstanceKey, { edge, key });
  }
  if (parsedByEdge.size === 0) return new Map();

  // Select only dedicated custom-curve hooks (`BEFORE_SWAP_RETURNS_DELTA`, fee=0, tickSpacing=1, low fan-out).
  type ProbeGroup = {
    readonly probeKey: string;
    readonly poolKey: V4HookPoolKeyObserved;
    readonly hookData: string;
    readonly edgeIds: string[];
  };
  const groups = new Map<string, ProbeGroup>();
  for (const [edgeId, { edge, key }] of parsedByEdge) {
    const count = hookEdgeCounts.get(key.hooks) ?? 0;
    if (count > maxEdgesPerHook) continue;
    const low14 = Number.parseInt(key.hooks.slice(-4), 16) & 0x3fff;
    if ((low14 & UNISWAP_V4_BEFORE_SWAP_RETURNS_DELTA_BIT) === 0) continue;
    if (key.fee !== 0 || key.tickSpacing !== 1) continue;
    const hookData = typeof edge.hookData === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(edge.hookData)
      ? edge.hookData.toLowerCase()
      : "0x";
    const probeKey = `${key.hooks}:${key.currency0}:${key.currency1}:${key.fee}:${key.tickSpacing}:${hookData}`;
    let group = groups.get(probeKey);
    if (!group) {
      group = { probeKey, poolKey: key, hookData, edgeIds: [] };
      groups.set(probeKey, group);
    }
    group.edgeIds.push(edgeId);
  }
  if (groups.size === 0) return new Map();

  const groupList = [...groups.values()];
  const results = new Map<string, readonly SqlExtraPoolTouch[]>();
  const workerCount = Math.max(1, Math.min(input.concurrency ?? 16, groupList.length));
  let cursor = 0;

  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      input.signal?.throwIfAborted();
      const idx = cursor++;
      if (idx >= groupList.length) return;
      const group = groupList[idx]!;
      const { poolKey, hookData } = group;
      const excluded = new Set<string>([
        UNISWAP_V4_POOL_MANAGER,
        poolKey.hooks,
        poolKey.currency0,
        poolKey.currency1,
        WETH_LOWER,
        ZERO_ADDRESS,
        NATIVE_SENTINEL,
      ]);
      const stateless = new Set<string>();
      const discoveredTargets = new Set<string>();

      const stateOverrides: Record<string, unknown> = {
        [UNISWAP_V4_POOL_MANAGER]: { code: UNISWAP_V4_STUB_CODE },
        [poolKey.hooks]: { balance: UNISWAP_V4_HOOK_TRACE_BALANCE },
      };

      const runDirection = async (zeroForOne: boolean): Promise<void> => {
        input.signal?.throwIfAborted();
        const data = UNISWAP_V4_BEFORE_SWAP_IFACE.encodeFunctionData("beforeSwap", [
          UNISWAP_V4_PROBE_SENDER,
          [poolKey.currency0, poolKey.currency1, poolKey.fee, poolKey.tickSpacing, poolKey.hooks],
          [
            zeroForOne,
            -10_000_000_000_000_000n,
            zeroForOne ? UNISWAP_V4_MIN_SQRT_PRICE_LIMIT : UNISWAP_V4_MAX_SQRT_PRICE_LIMIT,
          ],
          hookData,
        ]);
        let trace: unknown;
        try {
          trace = await input.traceCall(poolKey.hooks, data, UNISWAP_V4_POOL_MANAGER, {
            gas: UNISWAP_V4_HOOK_TRACE_GAS,
            stateOverrides,
          });
        } catch (err) {
          if (input.signal?.aborted) throw err;
          return;
        }
        if (!trace) return;
        collectTraceStatefulTargets(trace, excluded, stateless, (touch) => {
          if (discoveredTargets.size < maxTargets) {
            discoveredTargets.add(touch.poolAddress.toLowerCase());
          }
        });
      };

      await runDirection(true);
      if (discoveredTargets.size === 0) {
        await runDirection(false);
      }

      const touchActivity = Object.freeze({
        on: Object.freeze(["call-target", "log-emitter"] as const),
        assets: Object.freeze([] as const),
      });
      const touches: SqlExtraPoolTouch[] = [
        Object.freeze({ poolAddress: poolKey.hooks, poolId: null, activity: touchActivity }),
      ];
      for (const addr of [...discoveredTargets].sort()) {
        touches.push(Object.freeze({ poolAddress: addr, poolId: null, activity: touchActivity }));
      }
      const frozenTouches = Object.freeze(touches);
      for (const edgeId of group.edgeIds) {
        results.set(edgeId, frozenTouches);
      }
    }
  });

  await Promise.all(workers);
  return results;
}
