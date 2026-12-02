/**
 * Shared physical non-conversion classifier for Ethereum tx traces + receipt logs.
 * Pure ESM JavaScript so both local TypeScript tools and standalone Node workers
 * (including remote Colab A100 workers without TypeScript loaders) can share
 * bit-exact exclusion semantics.
 */

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
export const ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const WETH_DEPOSIT_TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
export const WETH_WITHDRAWAL_TOPIC = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
export const V4_INNER_SWAP_SELECTOR = "0xf3cd914c";
export const RELEVANT_PHYSICAL_TOPICS = new Set([
  ERC20_TRANSFER_TOPIC,
  WETH_DEPOSIT_TOPIC,
  WETH_WITHDRAWAL_TOPIC,
]);
export const DEFAULT_PROTECTED_CHILD_SWAP_SELECTORS = new Set([V4_INNER_SWAP_SELECTOR]);

const ADDR_RE = /^0x[0-9a-f]{40}$/;
const WORD_HEX_RE = /^0x[0-9a-f]{64}$/;
const PATH_RE = /^(?:|(?:0|[1-9]\d*)(?:,(?:0|[1-9]\d*))*)$/;

function topicAddr(topic) {
  if (typeof topic !== "string") return null;
  const low = topic.toLowerCase();
  if (!WORD_HEX_RE.test(low) || !/^0x0{24}/.test(low)) return null;
  return "0x" + low.slice(-40);
}

function parsePositiveWordUint(data) {
  if (typeof data !== "string") return null;
  const low = data.toLowerCase();
  if (!WORD_HEX_RE.test(low)) return null;
  const v = BigInt(low);
  return v > 0n ? v : null;
}

function parsePositiveCallValue(val) {
  if (typeof val !== "string" || val === "" || val === "0") return 0n;
  if (/^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(val)) {
    const v = BigInt(val);
    return v > 0n ? v : 0n;
  }
  return 0n;
}

function isDescendantOrSelf(childPath, ancestorPath) {
  if (ancestorPath === "") return true;
  return childPath === ancestorPath || childPath.startsWith(ancestorPath + ",");
}

function buildTraceNodes(frames) {
  const all = [];
  const byPath = new Map();
  const stack = [];
  for (const f of frames) {
    if (typeof f.path !== "string" || !PATH_RE.test(f.path) || byPath.has(f.path)) return undefined;
    const commaIdx = f.path.lastIndexOf(",");
    const parent = f.path === "" ? undefined : byPath.get(commaIdx < 0 ? "" : f.path.slice(0, commaIdx));
    if (f.path === "" ? all.length !== 0 : !parent) return undefined;
    while (stack.length > 0 && stack[stack.length - 1] !== parent) stack.pop();
    if (parent && stack[stack.length - 1] !== parent) return undefined;
    if (parent) {
      const ordinal = Number(f.path.slice(commaIdx + 1));
      if (ordinal !== parent.childCount++) return undefined;
    }
    const kind = String(f.kind ?? "").toLowerCase();
    const valid = f.ok === true && (!parent || parent.valid) && kind !== "staticcall";
    const sender = typeof f.sender === "string" ? f.sender.toLowerCase() : "";
    const target = typeof f.target === "string" ? f.target.toLowerCase() : "";
    const inputLow = typeof f.input === "string" ? f.input.toLowerCase() : "";
    const selector = inputLow.length >= 10 ? inputLow.slice(0, 10) : "";
    const node = {
      path: f.path,
      ok: f.ok === true,
      kind,
      sender,
      target,
      value: String(f.value ?? "0"),
      selector,
      order: all.length,
      parent,
      valid,
      own: undefined,
      childCount: 0,
      children: [],
    };
    if (valid) {
      if (kind === "call" || kind === "create" || kind === "create2") {
        node.own = node;
        parent?.own?.children.push(node);
      } else if (kind === "delegatecall" || kind === "callcode") {
        node.own = parent?.own;
      }
    }
    all.push(node);
    byPath.set(node.path, node);
    stack.push(node);
  }
  return all;
}

function lowerBoundSlots(slots, position) {
  let left = 0;
  let right = slots.length;
  while (left < right) {
    const mid = left + Math.floor((right - left) / 2);
    if (slots[mid].position < position) left = mid + 1;
    else right = mid;
  }
  return left;
}

function computeRelevantLogOwners(nodes, sortedLogs, relevantTopics) {
  const slotsByAddress = new Map();
  const stack = [];
  let position = 0;
  let lastOwner;

  function resume(owner) {
    if (!owner || owner === lastOwner) return;
    lastOwner = owner;
    if (!ADDR_RE.test(owner.target)) return;
    let slots = slotsByAddress.get(owner.target);
    if (!slots) {
      slots = [];
      slotsByAddress.set(owner.target, slots);
    }
    slots.push({ position: position++, owner });
  }

  for (const frame of nodes) {
    while (stack.length > 0 && stack[stack.length - 1].frame !== frame.parent) {
      stack.pop();
      resume(stack[stack.length - 1]?.owner);
    }
    let owner;
    if (frame.valid) {
      if (frame.kind === "call" || frame.kind === "create" || frame.kind === "create2") owner = frame;
      else if (frame.kind === "delegatecall" || frame.kind === "callcode") owner = stack[stack.length - 1]?.owner;
    }
    stack.push({ frame, owner });
    resume(owner);
  }
  while (stack.length > 0) {
    stack.pop();
    resume(stack[stack.length - 1]?.owner);
  }

  const first = new Array(sortedLogs.length);
  let lower = 0;
  for (let i = 0; i < sortedLogs.length; i++) {
    const log = sortedLogs[i];
    if (i > 0 && log.idx <= sortedLogs[i - 1].idx) return undefined;
    const slots = slotsByAddress.get(log.emitter);
    if (!slots) return undefined;
    const index = lowerBoundSlots(slots, lower);
    if (index === slots.length) return undefined;
    lower = slots[index].position;
    first[i] = index;
  }

  let upper = position;
  const out = new Map();
  for (let i = sortedLogs.length - 1; i >= 0; i--) {
    const log = sortedLogs[i];
    const slots = slotsByAddress.get(log.emitter);
    const last = lowerBoundSlots(slots, upper + 1) - 1;
    if (last < first[i]) return undefined;
    upper = slots[last].position;
    const t0 = log.topics[0];
    if (t0 !== undefined && relevantTopics.has(t0)) {
      const owners = new Set();
      for (let k = first[i]; k <= last; k++) owners.add(slots[k].owner);
      out.set(log, owners);
    }
  }
  return out;
}

function normalizeAndSortLogs(rawLogs) {
  const sortedLogs = rawLogs.map((l) => ({
    idx: l.idx,
    emitter: typeof l.emitter === "string" ? l.emitter.toLowerCase() : "",
    topics: Array.isArray(l.topics) ? l.topics.map((t) => String(t).toLowerCase()) : [],
    data: typeof l.data === "string" ? l.data.toLowerCase() : null,
  }));
  let needSort = false;
  for (let i = 1; i < sortedLogs.length; i++) {
    if (sortedLogs[i].idx < sortedLogs[i - 1].idx) {
      needSort = true;
      break;
    }
  }
  if (needSort) sortedLogs.sort((a, b) => a.idx - b.idx);

  const parsedLogs = [];
  for (const log of sortedLogs) {
    if (!ADDR_RE.test(log.emitter) || log.emitter === ZERO_ADDRESS) continue;
    const t0 = log.topics[0];
    if (t0 === ERC20_TRANSFER_TOPIC) {
      if (log.topics.length !== 3) continue;
      const from = topicAddr(log.topics[1]);
      const to = topicAddr(log.topics[2]);
      const amount = parsePositiveWordUint(log.data);
      if (!from || !to || from === to || amount === null) continue;
      parsedLogs.push({ log, asset: log.emitter, from, to, amount, isTransfer: true });
    } else if (t0 === WETH_DEPOSIT_TOPIC) {
      if (log.topics.length !== 2) continue;
      const dst = topicAddr(log.topics[1]);
      const amount = parsePositiveWordUint(log.data);
      if (!dst || dst === ZERO_ADDRESS || amount === null) continue;
      parsedLogs.push({ log, asset: log.emitter, from: ZERO_ADDRESS, to: dst, amount, isTransfer: false });
    } else if (t0 === WETH_WITHDRAWAL_TOPIC) {
      if (log.topics.length !== 2) continue;
      const src = topicAddr(log.topics[1]);
      const amount = parsePositiveWordUint(log.data);
      if (!src || src === ZERO_ADDRESS || amount === null) continue;
      parsedLogs.push({ log, asset: log.emitter, from: src, to: ZERO_ADDRESS, amount, isTransfer: false });
    }
  }
  return { sortedLogs, parsedLogs };
}

/** Precompute call tree, log owner bounds, and parsed asset logs once per tx. */
export function createPhysicalTxContext(frames, logs) {
  const { sortedLogs, parsedLogs } = normalizeAndSortLogs(logs);
  const hasAnyNativeOrAssetLogs =
    parsedLogs.length > 0 || frames.some((f) => parsePositiveCallValue(f.value) > 0n);

  const nodes = buildTraceNodes(frames);
  if (!nodes) {
    return {
      validTree: false,
      hasAnyNativeOrAssetLogs,
      nodes: [],
      byPath: new Map(),
      validTargetCallsByTarget: new Map(),
      nativeCalls: [],
      parsedLogs,
      logOwners: undefined,
    };
  }

  const byPath = new Map();
  const validTargetCallsByTarget = new Map();
  const nativeCalls = [];

  for (const node of nodes) {
    byPath.set(node.path, node);
    if (node.valid && node.kind === "call" && ADDR_RE.test(node.target)) {
      let list = validTargetCallsByTarget.get(node.target);
      if (!list) {
        list = [];
        validTargetCallsByTarget.set(node.target, list);
      }
      list.push(node);
      if (ADDR_RE.test(node.sender) && node.sender !== node.target) {
        const amount = parsePositiveCallValue(node.value);
        if (amount > 0n) {
          nativeCalls.push({ node, from: node.sender, to: node.target, amount });
        }
      }
    }
  }

  const logOwners =
    parsedLogs.length > 0 ? computeRelevantLogOwners(nodes, sortedLogs, RELEVANT_PHYSICAL_TOPICS) : new Map();

  return {
    validTree: true,
    hasAnyNativeOrAssetLogs,
    nodes,
    byPath,
    validTargetCallsByTarget,
    nativeCalls,
    parsedLogs,
    logOwners,
  };
}

function addDelta(map, asset, delta) {
  if (delta === 0n) return;
  const next = (map.get(asset) ?? 0n) + delta;
  if (next === 0n) map.delete(asset);
  else map.set(asset, next);
}

function addAcctDelta(byAcct, acct, asset, delta) {
  if (acct === ZERO_ADDRESS || delta === 0n) return;
  let m = byAcct.get(acct);
  if (!m) {
    m = new Map();
    byAcct.set(acct, m);
  }
  addDelta(m, asset, delta);
}

function classifyAssetDeltaMap(deltaMap) {
  let firstPos = null;
  let posCount = 0;
  let firstNeg = null;
  let negCount = 0;
  for (const [asset, v] of deltaMap.entries()) {
    if (v > 0n) {
      if (firstPos === null) firstPos = asset;
      posCount++;
    } else if (v < 0n) {
      if (firstNeg === null) firstNeg = asset;
      negCount++;
    }
  }
  if (posCount === 0 || negCount === 0) return "none";
  if (posCount === 1 && negCount === 1 && firstPos !== firstNeg) return "strict-1in1out";
  if (posCount > 1 || negCount > 1) return "multi-asset";
  return "same-asset";
}

/** Classify an uncovered valid selector call frame against physical two-asset conversion invariants.
 * Returns a non-null reason ONLY when proven non-conversion (never excludes opposite distinct-asset flows). */
export function classifyPhysicalNonConversionFrame(frame, ctx, options = {}) {
  if (!ctx.validTree) {
    return ctx.hasAnyNativeOrAssetLogs ? null : "zero-value-movement";
  }

  const n = ctx.byPath.get(frame.path);
  if (!n || !n.valid || n.kind !== "call" || !ADDR_RE.test(n.target)) {
    return null;
  }

  const protectedSelectors = options.protectedChildSwapSelectors ?? DEFAULT_PROTECTED_CHILD_SWAP_SELECTORS;
  for (const c of ctx.nodes) {
    if (
      c !== n &&
      c.valid &&
      c.kind === "call" &&
      isDescendantOrSelf(c.path, n.path) &&
      protectedSelectors.has(c.selector)
    ) {
      return null;
    }
  }

  if (!ctx.hasAnyNativeOrAssetLogs) {
    return "zero-value-movement";
  }

  if (ctx.parsedLogs.length > 0 && !ctx.logOwners) {
    return null;
  }

  const T = n.target;
  const movements = [];
  for (const nc of ctx.nativeCalls) {
    if (isDescendantOrSelf(nc.node.path, n.path)) {
      movements.push({ asset: ZERO_ADDRESS, from: nc.from, to: nc.to, amount: nc.amount });
    }
  }

  const priorCallsToT = ctx.validTargetCallsByTarget.get(T) ?? [];

  for (const pl of ctx.parsedLogs) {
    const owners = ctx.logOwners.get(pl.log);
    if (!owners || owners.size === 0) continue;

    let inSub = false;
    for (const o of owners) {
      if (isDescendantOrSelf(o.path, n.path)) {
        inSub = true;
        break;
      }
    }
    if (inSub) {
      movements.push({ asset: pl.asset, from: pl.from, to: pl.to, amount: pl.amount });
      continue;
    }

    if (
      n.parent &&
      pl.isTransfer &&
      pl.to === T &&
      pl.from !== ZERO_ADDRESS &&
      pl.from !== T
    ) {
      let qualifiesPrepaid = false;
      for (const o of owners) {
        if (!isDescendantOrSelf(o.path, n.parent.path) || isDescendantOrSelf(o.path, n.path) || o.order >= n.order) {
          continue;
        }
        let consumedOrStale = false;
        for (const m of priorCallsToT) {
          if (m !== n && m.order < n.order && (isDescendantOrSelf(o.path, m.path) || m.order > o.order)) {
            consumedOrStale = true;
            break;
          }
        }
        if (!consumedOrStale) {
          qualifiesPrepaid = true;
          break;
        }
      }
      if (qualifiesPrepaid) {
        movements.push({ asset: pl.asset, from: pl.from, to: pl.to, amount: pl.amount });
      }
    }
  }

  if (movements.length === 0) {
    return "zero-value-movement";
  }

  const deltaP = new Map();
  const deltaByAcct = new Map();
  const distinctAssets = new Set();

  for (const m of movements) {
    distinctAssets.add(m.asset);
    const fromInP = m.from === T || m.from === ZERO_ADDRESS;
    const toInP = m.to === T || m.to === ZERO_ADDRESS;
    if (toInP && !fromInP) addDelta(deltaP, m.asset, m.amount);
    else if (fromInP && !toInP) addDelta(deltaP, m.asset, -m.amount);

    addAcctDelta(deltaByAcct, m.to, m.asset, m.amount);
    addAcctDelta(deltaByAcct, m.from, m.asset, -m.amount);
  }

  const pKind = classifyAssetDeltaMap(deltaP);
  if (pKind === "strict-1in1out") {
    return null;
  }
  let sawMultiAsset = pKind === "multi-asset";
  for (const acctMap of deltaByAcct.values()) {
    const aKind = classifyAssetDeltaMap(acctMap);
    if (aKind === "strict-1in1out") {
      return null;
    }
    if (aKind === "multi-asset") {
      sawMultiAsset = true;
    }
  }
  if (sawMultiAsset) {
    return "multi-asset-non-1in1out";
  }

  let pHasPos = false;
  let pHasNeg = false;
  for (const v of deltaP.values()) {
    if (v > 0n) pHasPos = true;
    else if (v < 0n) pHasNeg = true;
  }

  if (pHasPos && !pHasNeg) return "one-sided-inflow-only";
  if (!pHasPos && pHasNeg) return "one-sided-outflow-only";
  if (distinctAssets.size === 1) return "same-asset-passthrough";

  const allZero =
    deltaP.size === 0 &&
    [...deltaByAcct.values()].every((m) => m.size === 0);
  if (allZero) return "zero-value-movement";
  return "one-sided-inflow-only";
}

/** Single-call classifier implementing `ClassifiedNonSwapExcludeFn`. */
export function classifyPhysicalNonConversion(frame, tx, options) {
  const ctx = createPhysicalTxContext(tx.frames, tx.logs);
  return classifyPhysicalNonConversionFrame(frame, ctx, options);
}
