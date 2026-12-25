import {
  isDeclaredWrapperOrStatelessRouter,
  type FamilyCallFoldingPolicy,
} from "./selector-family-call-folding.js";

const WETH_ADDRESS = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const NATIVE_ETH_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const ERC20_TRANSFER_FROM_SELECTOR = "0x23b872dd";
const DUST_WEI = 10n;

const COMMON_TOKEN_NOISE_ADDRESSES = new Set<string>([
  WETH_ADDRESS,
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // USDC
  "0xdac17f958d2ee523a2206206994597c13d831ec7", // USDT
  "0x6b175474e89094c44da98b954eedeac495271d0f", // DAI
  "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", // WBTC
]);

const SKIPPED_UTILITY_SELECTORS = new Set<string>([
  "0xa9059cbb", // transfer(address,uint256)
  "0x23b872dd", // transferFrom(address,address,uint256)
  "0x095ea7b3", // approve(address,uint256)
  "0x70a08231", // balanceOf(address)
  "0xdd62ed3e", // allowance(address,address)
  "0x18160ddd", // totalSupply()
  "0x313ce567", // decimals()
  "0xd0e30db0", // deposit()
  "0x2e1a7d4d", // withdraw(uint256)
  "0xd505accf", // permit(...)
]);

const ADAPTED_LIVE_SELECTOR_STATUSES = new Set<string>([
  "LIVE_ACTIVE",
  "LIVE_ACTIVE_ZERO_EDGES",
  "ENABLED_NOT_IN_ACCEPTANCE",
  "CREDIT_LIVE",
]);

const HEX_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_SELECTOR_PREFIX_RE = /^0x[0-9a-fA-F]{8}/;
const HEX_202_CALLDATA_RE = /^0x[0-9a-fA-F]{200}$/;
const ZERO_PAD_24_RE = /^0{24}$/;

export interface CallTraceFrame {
  readonly type?: string;
  readonly from?: string;
  readonly to?: string;
  readonly value?: string;
  readonly input?: string;
  readonly error?: string;
  readonly calls?: readonly CallTraceFrame[];
}

export interface CatalogPoolStatusEntry {
  readonly address?: string;
  readonly quarantined: boolean;
  readonly selectors?: readonly string[];
  readonly protocol?: string;
}

export interface WinnerPoolClassification {
  readonly address: string;
  readonly status: "active" | "quarantined" | "uncovered";
  readonly catalogSelectors: readonly string[];
  readonly callSelectors: readonly string[];
  readonly protocol?: string;
  readonly foldedChildren?: readonly string[];
  readonly foldedWrappers?: ReadonlyArray<{ readonly address: string; readonly tag: string }>;
}

export interface OnChainDirectionalSwapLeg {
  readonly poolAddress: string;
  readonly selector?: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
}

export interface ResolveTransactionCallTreeFoldingInput {
  readonly callTrace?: CallTraceFrame | null;
  readonly isKnownPool?: (addrLower: string) => boolean;
  readonly knownCatalogAddresses?: ReadonlySet<string>;
  readonly catalogPoolStatus?: ReadonlyMap<string, CatalogPoolStatusEntry>;
  readonly foldingPolicy?: FamilyCallFoldingPolicy;
  readonly actors?: ReadonlySet<string>;
  readonly fallbackPoolAddresses?: readonly string[];
  /** Explicit verified static custody map (`subVault -> canonicalPool`), used ONLY when `callTrace` is absent. */
  readonly staticSubVaultToPool?: ReadonlyMap<string, string>;
  /** Optional per-address net asset deltas to verify zero-net-flow pass-through routers. */
  readonly netAssetDeltaByAddr?: ReadonlyMap<string, ReadonlyMap<string, bigint>>;
  /** Optional ERC-20 token contract addresses observed in receipt logs (never folded as sub-vaults). */
  readonly tokenAddresses?: ReadonlySet<string>;
  /** Optional block coinbase / miner address (never folded as a sub-vault). */
  readonly blockMiner?: string | null;
}

export interface TransactionCallTreeFolding {
  readonly foldedToCanonical: ReadonlyMap<string, string>;
  readonly childrenByCanonical: ReadonlyMap<string, ReadonlySet<string>>;
  /** Multi-pool zero-net-flow pass-through routers whose call-tree fans out to >=2 known pools (no fabricated single owner). */
  readonly passThroughRouters: ReadonlySet<string>;
  readonly foldAddress: (addr: string) => string;
  readonly foldPoolAddresses: (addrs: readonly string[]) => readonly string[];
}

function isEvmPrecompileAddress(addr: string): boolean {
  if (!HEX_ADDRESS_RE.test(addr)) return false;
  try {
    const n = BigInt(addr);
    return n >= 1n && n <= 0x100n;
  } catch {
    return false;
  }
}

function normalizeHexAddress(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || !HEX_ADDRESS_RE.test(raw)) return null;
  return raw.toLowerCase();
}

function normalizeLegToken(asset: string): string {
  const low = asset.toLowerCase();
  return low === "eth" || low === ZERO_ADDRESS || low === NATIVE_ETH_SENTINEL ? WETH_ADDRESS : low;
}

function hasZeroNetAssetFlow(
  addrLower: string,
  netAssetDeltaByAddr: ReadonlyMap<string, ReadonlyMap<string, bigint>> | undefined,
): boolean {
  if (!netAssetDeltaByAddr) return true;
  const assetMap = netAssetDeltaByAddr.get(addrLower);
  if (!assetMap || assetMap.size === 0) return true;
  for (const delta of assetMap.values()) {
    if (delta > DUST_WEI || delta < -DUST_WEI) return false;
  }
  return true;
}

function parseErc20TransferFromCustody(input: string | undefined): string | null {
  if (typeof input !== "string" || input.length !== 202 || !HEX_202_CALLDATA_RE.test(input)) return null;
  if (input.slice(0, 10).toLowerCase() !== ERC20_TRANSFER_FROM_SELECTOR) return null;
  const srcPad = input.slice(10, 34);
  const dstPad = input.slice(74, 98);
  if (!ZERO_PAD_24_RE.test(srcPad) || !ZERO_PAD_24_RE.test(dstPad)) return null;
  return `0x${input.slice(34, 74).toLowerCase()}`;
}

function addEvidence(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }
  set.add(value);
}

/**
 * Extracts non-reverted state-mutating 4-byte calldata selectors per non-token callee address
 * from a call tree. Ignores read-only `STATICCALL` subtrees, `DELEGATECALL` implementation
 * targets, EVM precompiles, and universal ERC-20 bookkeeping selectors.
 */
export function extractCallSelectorsByAddressFromTrace(
  frame: CallTraceFrame | null | undefined,
  out = new Map<string, Set<string>>(),
): Map<string, Set<string>> {
  if (!frame || frame.error) return out;
  const frameType = typeof frame.type === "string" ? frame.type.toUpperCase() : "CALL";
  if (frameType === "STATICCALL") return out;
  if (frameType !== "DELEGATECALL" && typeof frame.to === "string" && HEX_ADDRESS_RE.test(frame.to)) {
    const toLow = frame.to.toLowerCase();
    if (
      !COMMON_TOKEN_NOISE_ADDRESSES.has(toLow) &&
      !isEvmPrecompileAddress(toLow) &&
      toLow !== ZERO_ADDRESS &&
      typeof frame.input === "string" &&
      HEX_SELECTOR_PREFIX_RE.test(frame.input)
    ) {
      const sel = frame.input.slice(0, 10).toLowerCase();
      if (!SKIPPED_UTILITY_SELECTORS.has(sel)) {
        let set = out.get(toLow);
        if (!set) {
          set = new Set<string>();
          out.set(toLow, set);
        }
        set.add(sel);
      }
    }
  }
  if (Array.isArray(frame.calls)) {
    for (const ch of frame.calls) extractCallSelectorsByAddressFromTrace(ch, out);
  }
  return out;
}

/**
 * Single authoritative per-transaction call-tree folding resolver.
 *
 * Performs one deterministic DFS over `callTrace`:
 *  - Skips reverted (`error`) and read-only (`STATICCALL`) subtrees;
 *  - Traverses `DELEGATECALL` children transparently without recording impls as targets;
 *  - Resets `ancestorKnownPool = null` on actor callbacks and strict-ancestor callbacks;
 *  - Records transitive downstream helpers/sub-vaults and ERC-20 `transferFrom(custody, ...)`
 *    custody addresses under `ancestorKnownPool` ONLY when ownership uniquely converges;
 *  - Folds upstream declared `wrapperTargets` / `statelessRouters` (and generic zero-net-flow
 *    pass-through routers) ONLY when call-tree descendants converge on one unique known pool;
 *  - Records multi-pool zero-net-flow pass-through routers in `passThroughRouters` without
 *    fabricating a single owner;
 *  - Consumes optional `staticSubVaultToPool` ONLY when `callTrace` is absent (never overriding
 *    actual call-tree evidence, and never folding actors, known catalog pools, or cycles).
 */
export function resolveTransactionCallTreeFolding(
  input: ResolveTransactionCallTreeFoldingInput,
): TransactionCallTreeFolding {
  const actorsLower = new Set<string>();
  if (input.actors) {
    for (const a of input.actors) {
      const low = normalizeHexAddress(a);
      if (low) actorsLower.add(low);
    }
  }
  const tokenAddrsLower = new Set<string>();
  if (input.tokenAddresses) {
    for (const t of input.tokenAddresses) {
      const low = normalizeHexAddress(t);
      if (low) tokenAddrsLower.add(low);
    }
  }
  const blockMinerLower = normalizeHexAddress(input.blockMiner);
  const foldingPolicy = input.foldingPolicy;

  const isKnownPool = (addrLower: string): boolean => {
    if (COMMON_TOKEN_NOISE_ADDRESSES.has(addrLower)) return false;
    if (actorsLower.has(addrLower)) return false;
    if (addrLower === ZERO_ADDRESS || addrLower === NATIVE_ETH_SENTINEL || isEvmPrecompileAddress(addrLower)) {
      return false;
    }
    if (blockMinerLower !== null && addrLower === blockMinerLower) return false;
    if (input.isKnownPool?.(addrLower)) return true;
    if (input.catalogPoolStatus?.has(addrLower)) return true;
    if (input.knownCatalogAddresses?.has(addrLower)) return true;
    return false;
  };

  const isHardExcluded = (addrLower: string): boolean =>
    addrLower === ZERO_ADDRESS ||
    addrLower === NATIVE_ETH_SENTINEL ||
    isEvmPrecompileAddress(addrLower) ||
    COMMON_TOKEN_NOISE_ADDRESSES.has(addrLower) ||
    actorsLower.has(addrLower) ||
    (blockMinerLower !== null && addrLower === blockMinerLower);

  const isPureToken = (addrLower: string): boolean =>
    tokenAddrsLower.has(addrLower) && !isKnownPool(addrLower);

  const foldedToCanonical = new Map<string, string>();
  const passThroughRouters = new Set<string>();

  if (input.callTrace) {
    const downstreamOwnersByAddr = new Map<string, Set<string>>();
    const upstreamKnownByAddr = new Map<string, Set<string>>();
    const upstreamHasUnknownLeaf = new Set<string>();
    const unknownLeafCallAddrs = new Set<string>();
    const callStackDepthByAddr = new Map<string, number>();

    interface WalkResult {
      readonly descendantKnownPools: Set<string>;
      readonly hasUnknownLeafCallee: boolean;
    }

    const walk = (
      node: CallTraceFrame | null | undefined,
      ancestorKnownPool: string | null,
      ancestorKnownPoolDepth: number,
      depth: number,
    ): WalkResult => {
      const emptyResult: WalkResult = { descendantKnownPools: new Set<string>(), hasUnknownLeafCallee: false };
      if (!node || node.error) return emptyResult;
      const callType = (node.type ?? "CALL").toUpperCase();
      if (callType === "STATICCALL") return emptyResult;

      if (callType === "DELEGATECALL" || callType === "CALLCODE") {
        const descendantKnownPools = new Set<string>();
        let hasUnknownLeafCallee = false;
        if (Array.isArray(node.calls)) {
          for (const ch of node.calls) {
            const sub = walk(ch, ancestorKnownPool, ancestorKnownPoolDepth, depth + 1);
            for (const p of sub.descendantKnownPools) descendantKnownPools.add(p);
            if (sub.hasUnknownLeafCallee) hasUnknownLeafCallee = true;
          }
        }
        return { descendantKnownPools, hasUnknownLeafCallee };
      }

      const toLow = normalizeHexAddress(node.to);

      // Re-entry into bot/EOA actors starts a fresh top-level leg context.
      if (toLow !== null && actorsLower.has(toLow)) {
        const pushed = !callStackDepthByAddr.has(toLow);
        if (pushed) callStackDepthByAddr.set(toLow, depth);
        try {
          if (Array.isArray(node.calls)) {
            for (const ch of node.calls) walk(ch, null, -1, depth + 1);
          }
        } finally {
          if (pushed) callStackDepthByAddr.delete(toLow);
        }
        return emptyResult;
      }

      // ERC-20 transferFrom(custody, dst, amount) inside an active known pool subtree attributes custody -> pool.
      if (ancestorKnownPool !== null) {
        const custody = parseErc20TransferFromCustody(node.input);
        if (
          custody !== null &&
          custody !== toLow &&
          custody !== ancestorKnownPool &&
          !isHardExcluded(custody) &&
          !isKnownPool(custody) &&
          !tokenAddrsLower.has(custody)
        ) {
          addEvidence(downstreamOwnersByAddr, custody, ancestorKnownPool);
        }
      }

      // Callback from a known pool back into a strict upstream caller already active on the call stack
      // (e.g. aggregator executor implementing swap/unlock callback): never fold caller into the pool.
      if (toLow !== null && ancestorKnownPool !== null && toLow !== ancestorKnownPool) {
        const existingDepth = callStackDepthByAddr.get(toLow);
        if (existingDepth !== undefined && existingDepth < ancestorKnownPoolDepth) {
          if (Array.isArray(node.calls)) {
            for (const ch of node.calls) walk(ch, null, -1, depth + 1);
          }
          return emptyResult;
        }
      }

      const selfIsKnown = toLow !== null && isKnownPool(toLow);
      const selfIsExcluded = toLow === null || isHardExcluded(toLow) || (!selfIsKnown && isPureToken(toLow));

      if (selfIsKnown && toLow !== null) {
        const descendantKnownPools = new Set<string>([toLow]);
        const pushed = !callStackDepthByAddr.has(toLow);
        if (pushed) callStackDepthByAddr.set(toLow, depth);
        try {
          if (Array.isArray(node.calls)) {
            for (const ch of node.calls) {
              const sub = walk(ch, toLow, depth, depth + 1);
              for (const p of sub.descendantKnownPools) descendantKnownPools.add(p);
            }
          }
        } finally {
          if (pushed) callStackDepthByAddr.delete(toLow);
        }
        return { descendantKnownPools, hasUnknownLeafCallee: false };
      }

      if (selfIsExcluded) {
        const descendantKnownPools = new Set<string>();
        let hasUnknownLeafCallee = false;
        if (Array.isArray(node.calls)) {
          for (const ch of node.calls) {
            const sub = walk(ch, ancestorKnownPool, ancestorKnownPoolDepth, depth + 1);
            for (const p of sub.descendantKnownPools) descendantKnownPools.add(p);
            if (sub.hasUnknownLeafCallee) hasUnknownLeafCallee = true;
          }
        }
        return { descendantKnownPools, hasUnknownLeafCallee };
      }

      // Non-known, non-excluded contract target (`toLow !== null`).
      if (ancestorKnownPool !== null) {
        addEvidence(downstreamOwnersByAddr, toLow, ancestorKnownPool);
        const descendantKnownPools = new Set<string>();
        const pushed = !callStackDepthByAddr.has(toLow);
        if (pushed) callStackDepthByAddr.set(toLow, depth);
        try {
          if (Array.isArray(node.calls)) {
            for (const ch of node.calls) {
              const sub = walk(ch, ancestorKnownPool, ancestorKnownPoolDepth, depth + 1);
              for (const p of sub.descendantKnownPools) descendantKnownPools.add(p);
            }
          }
        } finally {
          if (pushed) callStackDepthByAddr.delete(toLow);
        }
        return { descendantKnownPools, hasUnknownLeafCallee: false };
      }

      // Outside any known pool (`ancestorKnownPool === null`): inspect subtree for upstream convergence.
      const isSelfCall = callStackDepthByAddr.has(toLow);
      if (!isSelfCall) callStackDepthByAddr.set(toLow, depth);
      const childKnown = new Set<string>();
      let childHasUnknownLeaf = false;
      try {
        if (Array.isArray(node.calls)) {
          for (const ch of node.calls) {
            const sub = walk(ch, null, -1, depth + 1);
            for (const p of sub.descendantKnownPools) childKnown.add(p);
            if (sub.hasUnknownLeafCallee) childHasUnknownLeaf = true;
          }
        }
      } finally {
        if (!isSelfCall) callStackDepthByAddr.delete(toLow);
      }

      if (isSelfCall) {
        return { descendantKnownPools: childKnown, hasUnknownLeafCallee: childHasUnknownLeaf };
      }

      if (childKnown.size === 0) {
        unknownLeafCallAddrs.add(toLow);
        return { descendantKnownPools: childKnown, hasUnknownLeafCallee: true };
      }

      for (const p of childKnown) addEvidence(upstreamKnownByAddr, toLow, p);
      if (childHasUnknownLeaf) upstreamHasUnknownLeaf.add(toLow);
      return { descendantKnownPools: childKnown, hasUnknownLeafCallee: childHasUnknownLeaf };
    };

    walk(input.callTrace, null, -1, 0);

    // Finalize unique ownership across downstream + upstream evidence (never order-dependent).
    const allCandidates = new Set<string>([
      ...downstreamOwnersByAddr.keys(),
      ...upstreamKnownByAddr.keys(),
    ]);

    for (const addr of allCandidates) {
      if (isHardExcluded(addr) || isKnownPool(addr) || isPureToken(addr)) continue;
      const down = downstreamOwnersByAddr.get(addr);
      const up = upstreamKnownByAddr.get(addr);
      const declaredWrapper = isDeclaredWrapperOrStatelessRouter(addr, foldingPolicy);

      const combinedOwners = new Set<string>();
      if (down) {
        for (const p of down) combinedOwners.add(p);
      }
      if (up) {
        for (const p of up) combinedOwners.add(p);
      }

      if (combinedOwners.size === 1) {
        const [soleOwner] = combinedOwners;
        if (!soleOwner || soleOwner === addr) continue;
        if (down && down.size === 1 && !unknownLeafCallAddrs.has(addr)) {
          foldedToCanonical.set(addr, soleOwner);
        } else if (up && up.size === 1) {
          if (declaredWrapper) {
            foldedToCanonical.set(addr, soleOwner);
          } else if (
            !upstreamHasUnknownLeaf.has(addr) &&
            !unknownLeafCallAddrs.has(addr) &&
            input.netAssetDeltaByAddr !== undefined &&
            hasZeroNetAssetFlow(addr, input.netAssetDeltaByAddr)
          ) {
            foldedToCanonical.set(addr, soleOwner);
          }
        }
      } else if (
        up &&
        up.size >= 2 &&
        (!down || down.size === 0) &&
        !upstreamHasUnknownLeaf.has(addr) &&
        !unknownLeafCallAddrs.has(addr) &&
        (declaredWrapper || hasZeroNetAssetFlow(addr, input.netAssetDeltaByAddr))
      ) {
        // Multi-pool zero-net-flow pass-through aggregator router: never fabricate a single owner!
        passThroughRouters.add(addr);
      }
    }
  } else if (input.staticSubVaultToPool && input.staticSubVaultToPool.size > 0) {
    // Trace absent: apply ONLY explicit, unambiguous, acyclic static custody bindings to known catalog pools.
    const normalizedTargets = new Map<string, Set<string>>();
    for (const [rawChild, rawParent] of input.staticSubVaultToPool.entries()) {
      const child = normalizeHexAddress(rawChild);
      const parent = normalizeHexAddress(rawParent);
      if (!child || !parent || child === parent) continue;
      addEvidence(normalizedTargets, child, parent);
    }

    const resolveStaticRoot = (start: string): string | null => {
      const seen = new Set<string>([start]);
      let curr = start;
      while (true) {
        const nextSet = normalizedTargets.get(curr);
        if (!nextSet || nextSet.size !== 1) return null;
        const [next] = nextSet;
        if (!next || seen.has(next)) return null;
        if (isHardExcluded(next)) return null;
        if (isKnownPool(next)) return next;
        seen.add(next);
        curr = next;
      }
    };

    for (const child of normalizedTargets.keys()) {
      if (isHardExcluded(child) || isKnownPool(child) || isPureToken(child)) continue;
      const root = resolveStaticRoot(child);
      if (root && root !== child) {
        foldedToCanonical.set(child, root);
      }
    }
  }

  // Build consistent reverse index `childrenByCanonical`.
  const childrenMutable = new Map<string, Set<string>>();
  for (const [child, parent] of foldedToCanonical.entries()) {
    let set = childrenMutable.get(parent);
    if (!set) {
      set = new Set<string>();
      childrenMutable.set(parent, set);
    }
    set.add(child);
  }
  const childrenByCanonical = new Map<string, ReadonlySet<string>>();
  for (const [parent, children] of childrenMutable.entries()) {
    childrenByCanonical.set(parent, children);
  }

  const foldAddress = (addr: string): string => {
    const low = addr.toLowerCase();
    return foldedToCanonical.get(low) ?? addr;
  };

  const foldPoolAddresses = (addrs: readonly string[]): readonly string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const addr of addrs) {
      const low = addr.toLowerCase();
      if (passThroughRouters.has(low)) continue;
      const folded = foldedToCanonical.get(low) ?? addr;
      const key = folded.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(folded);
    }
    return Object.freeze(out);
  };

  return Object.freeze({
    foldedToCanonical,
    childrenByCanonical,
    passThroughRouters,
    foldAddress,
    foldPoolAddresses,
  });
}

/**
 * Compatibility wrapper returning the `foldedToCanonical` map from the single folding owner.
 */
export function foldCallTreeWrappersAndSubcalls(input: {
  readonly callTrace: CallTraceFrame | null | undefined;
  readonly isKnownPool: (addrLower: string) => boolean;
  readonly foldingPolicy?: FamilyCallFoldingPolicy;
  readonly actors?: ReadonlySet<string>;
  readonly fallbackPoolAddresses?: readonly string[];
  readonly staticSubVaultToPool?: ReadonlyMap<string, string>;
  readonly netAssetDeltaByAddr?: ReadonlyMap<string, ReadonlyMap<string, bigint>>;
  readonly tokenAddresses?: ReadonlySet<string>;
  readonly blockMiner?: string | null;
}): Map<string, string> {
  const resolved = resolveTransactionCallTreeFolding(input);
  return new Map<string, string>(resolved.foldedToCanonical);
}

/**
 * Classifies all pool targets in a winning tx into `"active" | "quarantined" | "uncovered"`,
 * reusing a pre-resolved `TransactionCallTreeFolding` when supplied (zero duplicate resolution).
 */
export function classifyWinnerPools(input: {
  readonly poolAddresses: readonly string[];
  readonly callTrace?: CallTraceFrame | null;
  readonly callSelectorsByAddr?: ReadonlyMap<string, readonly string[]>;
  readonly knownCatalogAddresses?: ReadonlySet<string>;
  readonly catalogPoolStatus?: ReadonlyMap<string, CatalogPoolStatusEntry>;
  readonly foldingPolicy?: FamilyCallFoldingPolicy;
  readonly actors?: ReadonlySet<string>;
  readonly staticSubVaultToPool?: ReadonlyMap<string, string>;
  readonly folding?: TransactionCallTreeFolding;
}): WinnerPoolClassification[] {
  const isKnownPool = (addr: string): boolean =>
    Boolean(input.catalogPoolStatus?.has(addr) || input.knownCatalogAddresses?.has(addr));
  const lowered = input.poolAddresses.map((a) => a.toLowerCase());
  const folding =
    input.folding ??
    resolveTransactionCallTreeFolding({
      callTrace: input.callTrace,
      isKnownPool,
      knownCatalogAddresses: input.knownCatalogAddresses,
      catalogPoolStatus: input.catalogPoolStatus,
      foldingPolicy: input.foldingPolicy,
      actors: input.actors,
      fallbackPoolAddresses: lowered,
      staticSubVaultToPool: input.staticSubVaultToPool,
    });

  const foldedToParent = folding.foldedToCanonical;
  const passThroughRouters = folding.passThroughRouters;

  const derivedSelectors = input.callSelectorsByAddr
    ? null
    : input.callTrace
      ? extractCallSelectorsByAddressFromTrace(input.callTrace)
      : null;

  const foldedChildrenByParent = new Map<string, Set<string>>();
  const ordered = new Set<string>();
  const addOrFold = (addr: string): void => {
    if (passThroughRouters.has(addr)) return;
    const parent = foldedToParent.get(addr);
    if (parent && parent !== addr) {
      ordered.add(parent);
      let set = foldedChildrenByParent.get(parent);
      if (!set) {
        set = new Set<string>();
        foldedChildrenByParent.set(parent, set);
      }
      set.add(addr);
      return;
    }
    ordered.add(addr);
  };

  for (const a of lowered) addOrFold(a);
  if (input.callSelectorsByAddr) {
    for (const addr of input.callSelectorsByAddr.keys()) {
      if (passThroughRouters.has(addr)) continue;
      if (input.catalogPoolStatus?.has(addr)) ordered.add(addr);
      else if (foldedToParent.has(addr)) addOrFold(addr);
    }
  } else if (derivedSelectors) {
    for (const addr of derivedSelectors.keys()) {
      if (passThroughRouters.has(addr)) continue;
      if (input.catalogPoolStatus?.has(addr)) ordered.add(addr);
      else if (foldedToParent.has(addr)) addOrFold(addr);
    }
  }

  // Ensure canonical pools already folded upstream still expose their folded children metadata.
  for (const addr of ordered) {
    const resolvedChildren = folding.childrenByCanonical.get(addr);
    if (resolvedChildren && resolvedChildren.size > 0) {
      let set = foldedChildrenByParent.get(addr);
      if (!set) {
        set = new Set<string>();
        foldedChildrenByParent.set(addr, set);
      }
      for (const ch of resolvedChildren) set.add(ch);
    }
  }

  const out: WinnerPoolClassification[] = [];
  for (const addr of ordered) {
    const meta = input.catalogPoolStatus?.get(addr);
    const known = Boolean(meta || input.knownCatalogAddresses?.has(addr));
    const status: WinnerPoolClassification["status"] = meta
      ? meta.quarantined
        ? "quarantined"
        : "active"
      : known
        ? "active"
        : "uncovered";
    const folded = foldedChildrenByParent.get(addr);
    const sortedFolded = folded && folded.size > 0 ? [...folded].sort() : [];
    const callSelectors =
      input.callSelectorsByAddr?.get(addr) ??
      (derivedSelectors?.has(addr) ? [...derivedSelectors.get(addr)!].sort() : []);
    out.push(
      Object.freeze({
        address: addr,
        status,
        catalogSelectors: Object.freeze([...(meta?.selectors ?? [])]),
        callSelectors: Object.freeze([...callSelectors]),
        ...(meta?.protocol ? { protocol: meta.protocol } : {}),
        ...(sortedFolded.length > 0
          ? {
              foldedChildren: Object.freeze(sortedFolded),
              foldedWrappers: Object.freeze(
                sortedFolded.map((child) => Object.freeze({ address: child, tag: `wrapper_of:${addr}` })),
              ),
            }
          : {}),
      }),
    );
  }
  return out;
}

function normalizeTraceCallPath(path: string | readonly number[] | undefined): string {
  if (Array.isArray(path)) return path.join(",");
  return typeof path === "string" ? path : "";
}

export function isStrictDescendantCallPath(ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return false;
  return ancestor === "" ? descendant !== "" : descendant.startsWith(`${ancestor},`);
}

/**
 * Exclude inner protocol sub-legs already subsumed by an enclosing adapted composite edge
 * or declarative `internalSubSelectors` declared in family `touched.json`, while preserving
 * descendant callbacks that re-enter a bot actor contract.
 */
export function filterSubsumedNestedConversionEdges<
  E extends {
    readonly callPath: string;
    readonly source: string;
    readonly selectorLiveStatus: string;
    readonly selector?: string;
  },
>(
  edges: readonly E[],
  frames: readonly { readonly ok?: boolean; readonly path?: string | readonly number[]; readonly target?: string | null }[],
  actors: ReadonlySet<string>,
  foldingPolicy?: FamilyCallFoldingPolicy,
): E[] {
  const actorFramePaths = new Set<string>();
  for (const f of frames) {
    if ((f.ok ?? true) && typeof f.target === "string" && actors.has(f.target.toLowerCase())) {
      actorFramePaths.add(normalizeTraceCallPath(f.path));
    }
  }
  return edges.filter((inner) => {
    const innerPath = normalizeTraceCallPath(inner.callPath);
    const innerSel = typeof inner.selector === "string" ? inner.selector.toLowerCase() : "";
    const segs = innerPath === "" ? [] : innerPath.split(",");
    for (const outer of edges) {
      if (outer === inner) continue;
      const outerAdapted =
        outer.source === "live-family-discovery" &&
        ADAPTED_LIVE_SELECTOR_STATUSES.has(outer.selectorLiveStatus);
      const outerSel = typeof outer.selector === "string" ? outer.selector.toLowerCase() : "";
      const declaredSub =
        Boolean(innerSel) &&
        Boolean(outerSel && foldingPolicy?.internalSubSelectorsByFamily.get(outerSel)?.has(innerSel));
      if (!outerAdapted && !declaredSub) continue;
      const outerPath = normalizeTraceCallPath(outer.callPath);
      if (!isStrictDescendantCallPath(outerPath, innerPath)) continue;
      const outerDepth = outerPath === "" ? 0 : outerPath.split(",").length;
      let reenteredActor = false;
      for (let d = outerDepth + 1; d <= segs.length; d++) {
        if (actorFramePaths.has(segs.slice(0, d).join(","))) {
          reenteredActor = true;
          break;
        }
      }
      if (!reenteredActor) return false;
    }
    return true;
  });
}

/**
 * Two-stage canonical directional swap leg extraction consuming a single `TransactionCallTreeFolding`:
 *  - Stage 1 (per-entity complete pairs first): each individual pool / sub-vault that has both
 *    net positive (`tokenIn`) and net negative (`tokenOut`) deltas emits its own `(tokenIn -> tokenOut)`
 *    leg(s) attributed to `folding.foldAddress(entity)`. Sibling sub-vaults are NEVER summed together,
 *    preserving intermediate hops, opposite-direction pairs, and preventing Cartesian products.
 *  - Stage 2 (split-custody aggregation): remaining unconsumed single-sided entities (e.g. input sent
 *    to helper/router and output pulled from a separate custody sub-vault) are aggregated per
 *    `canonicalPool` strictly across entities proven by `folding` and backed by actual observed transfers.
 */
const normalizedAddressSetCache = new WeakMap<
  ReadonlySet<string>,
  { readonly size: number; readonly lower: ReadonlySet<string> }
>();

function getLowercaseAddressSet(raw: ReadonlySet<string> | undefined): ReadonlySet<string> | undefined {
  if (!raw || raw.size === 0) return undefined;
  if (raw.size <= 64) {
    const out = new Set<string>();
    for (const k of raw) {
      const low = normalizeHexAddress(k);
      if (low) out.add(low);
    }
    return out;
  }
  const cached = normalizedAddressSetCache.get(raw);
  if (cached && cached.size === raw.size) return cached.lower;
  const out = new Set<string>();
  for (const k of raw) {
    const low = normalizeHexAddress(k);
    if (low) out.add(low);
  }
  normalizedAddressSetCache.set(raw, { size: raw.size, lower: out });
  return out;
}

export function extractFoldedDirectionalSwapLegs(input: {
  readonly folding: TransactionCallTreeFolding;
  readonly netAssetDeltaByAddr: ReadonlyMap<string, ReadonlyMap<string, bigint>>;
  readonly rawPoolAddresses?: readonly string[];
  readonly callSelectorsByAddr?: ReadonlyMap<string, readonly string[]>;
  readonly actors?: ReadonlySet<string>;
  readonly knownCatalogAddresses?: ReadonlySet<string>;
  readonly tokenAddresses?: ReadonlySet<string>;
  readonly blockMiner?: string | null;
}): readonly OnChainDirectionalSwapLeg[] {
  const { folding, netAssetDeltaByAddr, callSelectorsByAddr } = input;
  const actorsLower = new Set<string>();
  if (input.actors) {
    for (const a of input.actors) {
      const low = normalizeHexAddress(a);
      if (low) actorsLower.add(low);
    }
  }
  const knownLower = getLowercaseAddressSet(input.knownCatalogAddresses);
  const tokenLower = new Set<string>();
  if (input.tokenAddresses) {
    for (const t of input.tokenAddresses) {
      const low = normalizeHexAddress(t);
      if (low) tokenLower.add(low);
    }
  }
  const blockMinerLower = normalizeHexAddress(input.blockMiner);

  const isExcludedEntity = (addrLower: string): boolean => {
    if (
      addrLower === ZERO_ADDRESS ||
      addrLower === NATIVE_ETH_SENTINEL ||
      isEvmPrecompileAddress(addrLower) ||
      COMMON_TOKEN_NOISE_ADDRESSES.has(addrLower) ||
      actorsLower.has(addrLower) ||
      (blockMinerLower !== null && addrLower === blockMinerLower) ||
      folding.passThroughRouters.has(addrLower)
    ) {
      return true;
    }
    if (tokenLower.has(addrLower) && !knownLower?.has(addrLower) && !folding.foldedToCanonical.has(addrLower)) {
      return true;
    }
    return false;
  };

  const entitySet = new Set<string>();
  if (input.rawPoolAddresses) {
    for (const raw of input.rawPoolAddresses) {
      const low = normalizeHexAddress(raw);
      if (low && !isExcludedEntity(low)) entitySet.add(low);
    }
  }
  for (const raw of netAssetDeltaByAddr.keys()) {
    const low = normalizeHexAddress(raw);
    if (low && !isExcludedEntity(low)) entitySet.add(low);
  }
  for (const child of folding.foldedToCanonical.keys()) {
    if (!isExcludedEntity(child)) entitySet.add(child);
  }

  const orderedEntities = [...entitySet].sort((a, b) => a.localeCompare(b));
  const directionalLegs: OnChainDirectionalSwapLeg[] = [];
  const seenLegKeys = new Set<string>();
  const emittedCountByCanonical = new Map<string, number>();

  const emitPairs = (canonicalPool: string, tokensIn: readonly string[], tokensOut: readonly string[]): void => {
    const primarySel = callSelectorsByAddr?.get(canonicalPool)?.[0];
    let emitted = emittedCountByCanonical.get(canonicalPool) ?? 0;
    for (const tIn of tokensIn) {
      for (const tOut of tokensOut) {
        if (tIn === tOut) continue;
        if (emitted >= 16) return;
        const key = `${canonicalPool}|${tIn}|${tOut}`;
        if (seenLegKeys.has(key)) continue;
        seenLegKeys.add(key);
        directionalLegs.push(
          Object.freeze({
            poolAddress: canonicalPool,
            ...(primarySel ? { selector: primarySel } : {}),
            tokenIn: tIn,
            tokenOut: tOut,
          }),
        );
        emitted++;
        emittedCountByCanonical.set(canonicalPool, emitted);
      }
    }
  };

  // Stage 1: Emit complete independent (tokenIn -> tokenOut) legs per individual entity.
  const consumedEntities = new Set<string>();
  const normalizedDeltaByEntity = new Map<string, Map<string, bigint>>();

  for (const entity of orderedEntities) {
    const rawDeltas = netAssetDeltaByAddr.get(entity);
    if (!rawDeltas || rawDeltas.size === 0) continue;
    const normDeltas = new Map<string, bigint>();
    for (const [asset, delta] of rawDeltas.entries()) {
      const normTok = normalizeLegToken(asset);
      normDeltas.set(normTok, (normDeltas.get(normTok) ?? 0n) + delta);
    }
    const tokensIn: string[] = [];
    const tokensOut: string[] = [];
    for (const [tok, delta] of normDeltas.entries()) {
      if (delta > DUST_WEI) tokensIn.push(tok);
      else if (delta < -DUST_WEI) tokensOut.push(tok);
    }
    if (tokensIn.length > 0 && tokensOut.length > 0) {
      tokensIn.sort();
      tokensOut.sort();
      const canonicalPool = folding.foldAddress(entity).toLowerCase();
      emitPairs(canonicalPool, tokensIn, tokensOut);
      consumedEntities.add(entity);
    } else if (tokensIn.length > 0 || tokensOut.length > 0) {
      normalizedDeltaByEntity.set(entity, normDeltas);
    }
  }

  // Stage 2: Aggregate remaining single-sided split-custody deltas per canonical pool.
  const remainingByCanonical = new Map<string, Map<string, bigint>>();
  for (const entity of orderedEntities) {
    if (consumedEntities.has(entity)) continue;
    const normDeltas = normalizedDeltaByEntity.get(entity);
    if (!normDeltas) continue;
    const canonicalPool = folding.foldAddress(entity).toLowerCase();
    // Only aggregate across entities when either entity is itself canonical or folded into canonicalPool.
    if (entity !== canonicalPool && folding.foldedToCanonical.get(entity) !== canonicalPool) continue;
    let agg = remainingByCanonical.get(canonicalPool);
    if (!agg) {
      agg = new Map<string, bigint>();
      remainingByCanonical.set(canonicalPool, agg);
    }
    for (const [tok, delta] of normDeltas.entries()) {
      agg.set(tok, (agg.get(tok) ?? 0n) + delta);
    }
  }

  const orderedCanonicals = [...remainingByCanonical.keys()].sort((a, b) => a.localeCompare(b));
  for (const canonicalPool of orderedCanonicals) {
    const agg = remainingByCanonical.get(canonicalPool)!;
    const tokensIn: string[] = [];
    const tokensOut: string[] = [];
    for (const [tok, delta] of agg.entries()) {
      if (delta > DUST_WEI) tokensIn.push(tok);
      else if (delta < -DUST_WEI) tokensOut.push(tok);
    }
    if (tokensIn.length === 0 || tokensOut.length === 0) continue;
    tokensIn.sort();
    tokensOut.sort();
    emitPairs(canonicalPool, tokensIn, tokensOut);
  }

  return Object.freeze(directionalLegs);
}
