/**
 * Canonical Live conversion physics & bidirectional 1-in-1-out gate.
 * Lives in Live (`src/searcher/`) as a pure zero-dependency ESM module so Live SQL/Parquet
 * discovery, remote Colab workers, and acceptance tests all import one identical source of truth:
 *  1. Forward gate (`verifyDiscoveredEdgePhysical1In1Out` / `filterPhysicallyValidDiscoveredEdges`):
 *     rejects any fabricated or non-1-in-1-out edge before it can enter Live tables.
 *  2. Reverse gate (`classifyPhysicalNonConversionFrame`):
 *     proves whether an uncovered frame is genuinely non-conversion, vetoing `one-sided-*`
 *     whenever a real single-frame or coupled split-leg 1-in-1-out conversion occurred.
 */

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
export const ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const ERC20_APPROVAL_TOPIC = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
export const WETH_DEPOSIT_TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
export const WETH_WITHDRAWAL_TOPIC = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
export const V4_INNER_SWAP_SELECTOR = "0xf3cd914c";
export const RELEVANT_PHYSICAL_TOPICS = new Set([
  ERC20_TRANSFER_TOPIC,
  WETH_DEPOSIT_TOPIC,
  WETH_WITHDRAWAL_TOPIC,
]);
const NON_PROTOCOL_EVENT_TOPICS = new Set([
  ERC20_TRANSFER_TOPIC,
  ERC20_APPROVAL_TOPIC,
  WETH_DEPOSIT_TOPIC,
  WETH_WITHDRAWAL_TOPIC,
]);
export const DEFAULT_PROTECTED_CHILD_SWAP_SELECTORS = new Set([V4_INNER_SWAP_SELECTOR]);

const ADDR_RE = /^0x[0-9a-f]{40}$/;
const SELECTOR_RE = /^0x[0-9a-f]{8}$/;
const POS_DEC_RE = /^[1-9]\d*$/;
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
    const okSubtree = f.ok === true && (!parent || parent.okSubtree);
    const valid = okSubtree && kind !== "staticcall";
    const sender = typeof f.sender === "string" ? f.sender.toLowerCase() : "";
    const target = typeof f.target === "string" ? f.target.toLowerCase() : "";
    const inputLow = typeof f.input === "string" ? f.input.toLowerCase() : "";
    const selector = inputLow.length >= 10 ? inputLow.slice(0, 10) : "";
    const node = {
      path: f.path,
      ok: f.ok === true,
      okSubtree,
      kind,
      sender,
      target,
      value: String(f.value ?? "0"),
      selector,
      order: all.length,
      subEnd: all.length,
      prevMaxCallSubEndToTarget: -1,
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
  for (let i = all.length - 1; i >= 0; i--) {
    const nd = all[i];
    if (nd.parent && nd.subEnd > nd.parent.subEnd) {
      nd.parent.subEnd = nd.subEnd;
    }
  }
  return all;
}

function lowerBoundNums(arr, target) {
  let left = 0;
  let right = arr.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (arr[mid] < target) left = mid + 1;
    else right = mid;
  }
  return left;
}

function lowerBoundByNodeOrder(arr, targetOrder) {
  let left = 0;
  let right = arr.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (arr[mid].node.order < targetOrder) left = mid + 1;
    else right = mid;
  }
  return left;
}

function lowerBoundSingleOwner(arr, targetOrder) {
  let left = 0;
  let right = arr.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (arr[mid].singleOwnerOrder < targetOrder) left = mid + 1;
    else right = mid;
  }
  return left;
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
  const hasNativeCallValue = frames.some((f) => parsePositiveCallValue(f.value) > 0n);
  const hasAnyNativeOrAssetLogs = parsedLogs.length > 0 || hasNativeCallValue;
  const txDistinctAssets = new Set();
  if (hasNativeCallValue) txDistinctAssets.add(ZERO_ADDRESS);
  for (let i = 0; i < parsedLogs.length; i++) {
    txDistinctAssets.add(parsedLogs[i].asset);
    if (!parsedLogs[i].isTransfer) txDistinctAssets.add(ZERO_ADDRESS);
  }

  const nodes = buildTraceNodes(frames);
  if (!nodes) {
    return {
      validTree: false,
      hasAnyNativeOrAssetLogs,
      txDistinctAssets,
      nodes: [],
      byPath: new Map(),
      validTargetCallsByTarget: new Map(),
      nativeCalls: [],
      sortedLogs,
      parsedLogs,
      logOwners: undefined,
      _splitLegSummary: null,
    };
  }

  const byPath = new Map();
  const validTargetCallsByTarget = new Map();
  const nativeCalls = [];
  const defaultProtectedOrders = [];

  for (const node of nodes) {
    byPath.set(node.path, node);
    if (node.valid && node.kind === "call") {
      if (DEFAULT_PROTECTED_CHILD_SWAP_SELECTORS.has(node.selector)) {
        defaultProtectedOrders.push(node.order);
      }
      if (ADDR_RE.test(node.target)) {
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
  }

  for (const list of validTargetCallsByTarget.values()) {
    let maxSub = -1;
    for (let i = 0; i < list.length; i++) {
      const callNode = list[i];
      callNode.prevMaxCallSubEndToTarget = maxSub;
      if (callNode.subEnd > maxSub) maxSub = callNode.subEnd;
    }
  }

  const logOwners =
    parsedLogs.length > 0 ? computeRelevantLogOwners(nodes, sortedLogs, RELEVANT_PHYSICAL_TOPICS) : new Map();

  const singleOwnerLogs = [];
  const prepaidSingleByTo = new Map();
  const multiOwnerLogs = [];
  const prepaidMultiByTo = new Map();
  const multiOwnerOrderSet = new Set();

  if (logOwners) {
    for (let i = 0; i < parsedLogs.length; i++) {
      const pl = parsedLogs[i];
      const owners = logOwners.get(pl.log);
      if (!owners || owners.size === 0) continue;
      const isPrepaidEligible = pl.isTransfer && pl.from !== ZERO_ADDRESS && pl.from !== pl.to;
      if (owners.size === 1) {
        let onlyOwner;
        for (const o of owners) onlyOwner = o;
        const entry = {
          asset: pl.asset,
          from: pl.from,
          to: pl.to,
          amount: pl.amount,
          isTransfer: pl.isTransfer,
          singleOwnerOrder: onlyOwner.order,
          seq: i,
        };
        singleOwnerLogs.push(entry);
        if (isPrepaidEligible) {
          let pList = prepaidSingleByTo.get(pl.to);
          if (!pList) {
            pList = [];
            prepaidSingleByTo.set(pl.to, pList);
          }
          pList.push(entry);
        }
      } else {
        const ownerOrders = [];
        for (const o of owners) {
          ownerOrders.push(o.order);
          multiOwnerOrderSet.add(o.order);
        }
        ownerOrders.sort((a, b) => a - b);
        const entry = {
          asset: pl.asset,
          from: pl.from,
          to: pl.to,
          amount: pl.amount,
          isTransfer: pl.isTransfer,
          ownerOrders,
        };
        multiOwnerLogs.push(entry);
        if (isPrepaidEligible) {
          let pList = prepaidMultiByTo.get(pl.to);
          if (!pList) {
            pList = [];
            prepaidMultiByTo.set(pl.to, pList);
          }
          pList.push(entry);
        }
      }
    }
    singleOwnerLogs.sort((a, b) => a.singleOwnerOrder - b.singleOwnerOrder || a.seq - b.seq);
    for (const pList of prepaidSingleByTo.values()) {
      pList.sort((a, b) => a.singleOwnerOrder - b.singleOwnerOrder || a.seq - b.seq);
    }
  }
  const allMultiOwnerOrders =
    multiOwnerOrderSet.size > 0 ? [...multiOwnerOrderSet].sort((a, b) => a - b) : [];

  return {
    validTree: true,
    hasAnyNativeOrAssetLogs,
    txDistinctAssets,
    nodes,
    byPath,
    validTargetCallsByTarget,
    nativeCalls,
    defaultProtectedOrders,
    sortedLogs,
    parsedLogs,
    logOwners,
    singleOwnerLogs,
    prepaidSingleByTo,
    multiOwnerLogs,
    prepaidMultiByTo,
    allMultiOwnerOrders,
    _splitLegSummary: null,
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

function getSplitLegSummary(ctx) {
  if (ctx._splitLegSummary !== null) return ctx._splitLegSummary;
  const activeTargets = new Set();
  for (const target of ctx.validTargetCallsByTarget.keys()) {
    activeTargets.add(target);
  }
  const grossOutByTarget = new Map();
  const netByTarget = new Map();
  const mintedAssets = new Set();
  const protocolEventTargets = new Set();

  const addRealDelta = (target, asset, delta) => {
    let m = netByTarget.get(target);
    if (!m) {
      m = new Map();
      netByTarget.set(target, m);
    }
    addDelta(m, asset, delta);
    if (m.size === 0) netByTarget.delete(target);
  };
  const markGrossOut = (target, asset) => {
    let s = grossOutByTarget.get(target);
    if (!s) {
      s = new Set();
      grossOutByTarget.set(target, s);
    }
    s.add(asset);
  };

  for (let i = 0; i < ctx.nativeCalls.length; i++) {
    const nc = ctx.nativeCalls[i];
    if (activeTargets.has(nc.to)) addRealDelta(nc.to, ZERO_ADDRESS, nc.amount);
    if (activeTargets.has(nc.from)) {
      markGrossOut(nc.from, ZERO_ADDRESS);
      addRealDelta(nc.from, ZERO_ADDRESS, -nc.amount);
    }
  }

  for (let i = 0; i < ctx.parsedLogs.length; i++) {
    const pl = ctx.parsedLogs[i];
    if (!pl.isTransfer) continue;
    if (pl.from === ZERO_ADDRESS) {
      if (activeTargets.has(pl.asset)) mintedAssets.add(pl.asset);
      continue;
    }
    if (pl.to === ZERO_ADDRESS) continue;
    if (activeTargets.has(pl.to) && pl.to !== pl.asset) {
      addRealDelta(pl.to, pl.asset, pl.amount);
    }
    if (activeTargets.has(pl.from) && pl.from !== pl.asset) {
      markGrossOut(pl.from, pl.asset);
      addRealDelta(pl.from, pl.asset, -pl.amount);
    }
  }

  if (ctx.sortedLogs) {
    for (let i = 0; i < ctx.sortedLogs.length; i++) {
      const l = ctx.sortedLogs[i];
      if (!activeTargets.has(l.emitter)) continue;
      const isProto =
        l.topics.length === 0 || !NON_PROTOCOL_EVENT_TOPICS.has(l.topics[0]);
      if (isProto) protocolEventTargets.add(l.emitter);
    }
  }

  const summary = {
    activeTargets,
    grossOutByTarget,
    netByTarget,
    mintedAssets,
    protocolEventTargets,
    coupledByTarget: new Map(),
  };
  ctx._splitLegSummary = summary;
  return summary;
}

function getCoupledTargets(ctx, summary, rootTarget) {
  let coupled = summary.coupledByTarget.get(rootTarget);
  if (coupled) return coupled;
  coupled = new Set();
  let maxEnd = -1;
  for (let i = 0; i < ctx.nodes.length; i++) {
    const nd = ctx.nodes[i];
    if (!nd.okSubtree) continue;
    if (nd.target === rootTarget && nd.subEnd > maxEnd) {
      maxEnd = nd.subEnd;
    } else if (nd.order <= maxEnd && summary.activeTargets.has(nd.target)) {
      coupled.add(nd.target);
    }
  }
  summary.coupledByTarget.set(rootTarget, coupled);
  return coupled;
}

function hasDisjointDifferentSelectorCall(ctx, target, n) {
  const calls = ctx.validTargetCallsByTarget.get(target);
  if (!calls) return false;
  for (let i = 0; i < calls.length; i++) {
    const s = calls[i];
    if ((s.subEnd < n.order || s.order > n.subEnd) && s.selector !== n.selector) {
      return true;
    }
  }
  return false;
}

/**
 * Veto `one-sided-outflow-only` when `n` pushes real pre-existing underlying `outAsset`
 * from a protocol reserve `rOut` AND pairs in the same transaction with a distinct-selector
 * protocol inflow sink of a different underlying `inAsset !== outAsset` (either on the same
 * singleton contract `n.target` or on a protocol-coupled reserve queried by `n.target`).
 */
function shouldVetoSplitLegOutflow(n, subTargets, hasRealReserveOut, ctx) {
  if (!hasRealReserveOut) return false;
  const summary = getSplitLegSummary(ctx);

  let hasProtoSignal = false;
  for (const t of subTargets) {
    if (summary.protocolEventTargets.has(t) || summary.mintedAssets.has(t)) {
      hasProtoSignal = true;
      break;
    }
  }
  if (!hasProtoSignal) return false;

  // Case 1: Singleton reserve (Morpho, Comet, Silo) or single-call prepaid pool with strict 1-in-1-out net real delta
  const selfNet = summary.netByTarget.get(n.target);
  if (selfNet && classifyAssetDeltaMap(selfNet) === "strict-1in1out") {
    const selfCalls = ctx.validTargetCallsByTarget.get(n.target);
    if ((selfCalls && selfCalls.length === 1) || hasDisjointDifferentSelectorCall(ctx, n.target, n)) {
      return true;
    }
  }

  // Case 2: Dual-reserve coupled vaults (e.g. Euler V2 colVault + debtVault via checkAccountStatus, Aave Pool + aTokens)
  const outReserves = [];
  for (const r of subTargets) {
    const net = summary.netByTarget.get(r);
    if (!net) continue;
    let negAsset = null;
    let negCount = 0;
    let posCount = 0;
    for (const [asset, v] of net.entries()) {
      if (v > 0n) posCount++;
      else if (v < 0n) {
        negAsset = asset;
        negCount++;
      }
    }
    if (posCount === 0 && negCount === 1 && negAsset !== null) {
      outReserves.push({ rOut: r, outAsset: negAsset });
    }
  }
  if (outReserves.length === 0) return false;

  const coupled = getCoupledTargets(ctx, summary, n.target);
  if (coupled.size === 0) return false;

  const ancestorsOfN = new Set();
  for (let p = n.parent; p; p = p.parent) {
    if (p.target) ancestorsOfN.add(p.target);
  }
  const hasDisjointOnSelf = hasDisjointDifferentSelectorCall(ctx, n.target, n);

  for (const rIn of coupled) {
    if (subTargets.has(rIn) || ancestorsOfN.has(rIn)) continue;
    if (summary.grossOutByTarget.has(rIn)) continue;
    const inMap = summary.netByTarget.get(rIn);
    if (!inMap || inMap.size !== 1) continue;
    let inAsset = null;
    let inVal = 0n;
    for (const [a, v] of inMap.entries()) {
      inAsset = a;
      inVal = v;
    }
    if (inVal <= 0n || inAsset === null || inAsset === rIn) continue;
    if (!summary.protocolEventTargets.has(rIn) && !summary.mintedAssets.has(rIn)) continue;
    if (!hasDisjointOnSelf && !hasDisjointDifferentSelectorCall(ctx, rIn, n)) continue;
    for (let i = 0; i < outReserves.length; i++) {
      if (outReserves[i].rOut !== rIn && outReserves[i].outAsset !== inAsset) {
        return true;
      }
    }
  }
  return false;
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
  if (protectedSelectors === DEFAULT_PROTECTED_CHILD_SWAP_SELECTORS) {
    const pIdx = lowerBoundNums(ctx.defaultProtectedOrders, n.order + 1);
    if (pIdx < ctx.defaultProtectedOrders.length && ctx.defaultProtectedOrders[pIdx] <= n.subEnd) {
      return null;
    }
  } else {
    for (let ord = n.order + 1; ord <= n.subEnd; ord++) {
      const c = ctx.nodes[ord];
      if (c && c.valid && c.kind === "call" && protectedSelectors.has(c.selector)) {
        return null;
      }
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
  for (
    let i = lowerBoundByNodeOrder(ctx.nativeCalls, n.order);
    i < ctx.nativeCalls.length && ctx.nativeCalls[i].node.order <= n.subEnd;
    i++
  ) {
    const nc = ctx.nativeCalls[i];
    movements.push({ asset: ZERO_ADDRESS, from: nc.from, to: nc.to, amount: nc.amount });
  }

  // 1. Single-owner logs in n's subtree: [n.order, n.subEnd]
  const singleLogs = ctx.singleOwnerLogs;
  for (
    let i = lowerBoundSingleOwner(singleLogs, n.order);
    i < singleLogs.length && singleLogs[i].singleOwnerOrder <= n.subEnd;
    i++
  ) {
    const sl = singleLogs[i];
    movements.push({ asset: sl.asset, from: sl.from, to: sl.to, amount: sl.amount });
  }

  // 2. Single-owner prepaid transfers to T: [max(n.parent.order, prevMaxSubEnd + 1), n.order - 1]
  let subtreeHasNonTransferLog = null;
  const touchedTargetsInSubtree = new Set();
  for (let ord = n.order + 1; ord <= n.subEnd; ord++) {
    const c = ctx.nodes[ord];
    if (c && c.valid && ADDR_RE.test(c.target)) touchedTargetsInSubtree.add(c.target);
  }
  const subtreeTouchesPrepaidAsset = (asset) => {
    if (asset === ZERO_ADDRESS || asset === T || touchedTargetsInSubtree.has(asset)) return true;
    if (subtreeHasNonTransferLog === null) {
      subtreeHasNonTransferLog = false;
      for (
        let k = lowerBoundSingleOwner(singleLogs, n.order);
        k < singleLogs.length && singleLogs[k].singleOwnerOrder <= n.subEnd;
        k++
      ) {
        if (!singleLogs[k].isTransfer) {
          subtreeHasNonTransferLog = true;
          break;
        }
      }
      if (!subtreeHasNonTransferLog && ctx.multiOwnerLogs.length > 0) {
        for (let k = 0; k < ctx.multiOwnerLogs.length; k++) {
          const ml = ctx.multiOwnerLogs[k];
          if (ml.isTransfer) continue;
          const idx = lowerBoundNums(ml.ownerOrders, n.order);
          if (idx < ml.ownerOrders.length && ml.ownerOrders[idx] <= n.subEnd) {
            subtreeHasNonTransferLog = true;
            break;
          }
        }
      }
    }
    if (subtreeHasNonTransferLog) return true;
    for (
      let k = lowerBoundSingleOwner(singleLogs, n.order);
      k < singleLogs.length && singleLogs[k].singleOwnerOrder <= n.subEnd;
      k++
    ) {
      if (singleLogs[k].asset === asset) return true;
    }
    return false;
  };
  const prepaidMinOrder = n.parent
    ? Math.max(n.parent.order, n.prevMaxCallSubEndToTarget + 1)
    : n.order;
  if (prepaidMinOrder < n.order) {
    const prepaidSingle = ctx.prepaidSingleByTo.get(T);
    if (prepaidSingle) {
      for (
        let i = lowerBoundSingleOwner(prepaidSingle, prepaidMinOrder);
        i < prepaidSingle.length && prepaidSingle[i].singleOwnerOrder < n.order;
        i++
      ) {
        const sl = prepaidSingle[i];
        if (!subtreeTouchesPrepaidAsset(sl.asset)) continue;
        movements.push({ asset: sl.asset, from: sl.from, to: sl.to, amount: sl.amount });
      }
    }
  }

  // 3. Multi-owner logs (rare: owners.size > 1)
  if (ctx.multiOwnerLogs.length > 0) {
    const mOrdIdx = lowerBoundNums(ctx.allMultiOwnerOrders, n.order);
    const hasMultiInSub =
      mOrdIdx < ctx.allMultiOwnerOrders.length && ctx.allMultiOwnerOrders[mOrdIdx] <= n.subEnd;
    if (hasMultiInSub) {
      const visitedMulti = prepaidMinOrder < n.order ? new Set() : null;
      for (let i = 0; i < ctx.multiOwnerLogs.length; i++) {
        const ml = ctx.multiOwnerLogs[i];
        const idx = lowerBoundNums(ml.ownerOrders, n.order);
        if (idx < ml.ownerOrders.length && ml.ownerOrders[idx] <= n.subEnd) {
          movements.push({ asset: ml.asset, from: ml.from, to: ml.to, amount: ml.amount });
          if (visitedMulti) visitedMulti.add(ml);
        }
      }
      if (prepaidMinOrder < n.order) {
        const prepaidMulti = ctx.prepaidMultiByTo.get(T);
        if (prepaidMulti) {
          for (let i = 0; i < prepaidMulti.length; i++) {
            const ml = prepaidMulti[i];
            if (visitedMulti && visitedMulti.has(ml)) continue;
            const pIdx = lowerBoundNums(ml.ownerOrders, prepaidMinOrder);
            if (pIdx < ml.ownerOrders.length && ml.ownerOrders[pIdx] < n.order && subtreeTouchesPrepaidAsset(ml.asset)) {
              movements.push({ asset: ml.asset, from: ml.from, to: ml.to, amount: ml.amount });
            }
          }
        }
      }
    } else if (prepaidMinOrder < n.order) {
      const prepaidMulti = ctx.prepaidMultiByTo.get(T);
      if (prepaidMulti) {
        for (let i = 0; i < prepaidMulti.length; i++) {
          const ml = prepaidMulti[i];
          const pIdx = lowerBoundNums(ml.ownerOrders, prepaidMinOrder);
          if (pIdx < ml.ownerOrders.length && ml.ownerOrders[pIdx] < n.order && subtreeTouchesPrepaidAsset(ml.asset)) {
            movements.push({ asset: ml.asset, from: ml.from, to: ml.to, amount: ml.amount });
          }
        }
      }
    }
  }

  if (movements.length === 0) {
    return "zero-value-movement";
  }

  const subTargets = new Set([T]);
  for (const t of touchedTargetsInSubtree) subTargets.add(t);

  const deltaP = new Map();
  const deltaByAcct = new Map();
  const distinctAssets = new Set();
  let hasRealReserveOut = false;

  for (const m of movements) {
    distinctAssets.add(m.asset);
    const fromInP = m.from === T || m.from === ZERO_ADDRESS;
    const toInP = m.to === T || (m.to === ZERO_ADDRESS && (m.from === T || m.from === n.sender));
    if (toInP && !fromInP) addDelta(deltaP, m.asset, m.amount);
    else if (fromInP && !toInP) addDelta(deltaP, m.asset, -m.amount);

    if (
      !hasRealReserveOut &&
      m.from !== ZERO_ADDRESS &&
      m.to !== ZERO_ADDRESS &&
      subTargets.has(m.from) &&
      !subTargets.has(m.to) &&
      m.asset !== m.from
    ) {
      hasRealReserveOut = true;
    }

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
  if (!pHasPos && pHasNeg) {
    if (shouldVetoSplitLegOutflow(n, subTargets, hasRealReserveOut, ctx)) {
      return null;
    }
    return "one-sided-outflow-only";
  }
  if (distinctAssets.size === 1) return "same-asset-passthrough";

  const allZero =
    deltaP.size === 0 &&
    [...deltaByAcct.values()].every((m) => m.size === 0);
  if (allZero) return "zero-value-movement";
  if (hasRealReserveOut && shouldVetoSplitLegOutflow(n, subTargets, hasRealReserveOut, ctx)) {
    return null;
  }
  return "one-sided-inflow-only";
}

/** Single-call classifier implementing `ClassifiedNonSwapExcludeFn`. */
export function classifyPhysicalNonConversion(frame, tx, options) {
  const ctx = createPhysicalTxContext(tx.frames, tx.logs);
  return classifyPhysicalNonConversionFrame(frame, ctx, options);
}

function isValidOptionalPositiveRaw(v) {
  if (v === undefined || v === null) return true;
  return typeof v === "string" && POS_DEC_RE.test(v);
}

/**
 * Live forward 1-in-1-out soundness gate: verifies that a discovered candidate edge
 * corresponds to a valid non-reverted call frame, distinct two-asset conversion coordinates,
 * positive raw amounts, and non-trivial transaction asset movement (preventing a buggy or
 * gaming `discover.mjs` from fabricating edges on 0-value, passthrough, or 1-sided calls).
 */
export function verifyDiscoveredEdgePhysical1In1Out(edge, ctx) {
  if (!edge || typeof edge !== "object") return false;
  const sel = typeof edge.selector === "string" ? edge.selector.toLowerCase() : "";
  if (!SELECTOR_RE.test(sel)) return false;
  const pool = typeof (edge.poolAddress ?? edge.selectorTarget) === "string"
    ? String(edge.poolAddress ?? edge.selectorTarget).toLowerCase()
    : "";
  if (!ADDR_RE.test(pool) || pool === ZERO_ADDRESS) return false;
  const tIn = typeof edge.tokenIn === "string" ? edge.tokenIn.toLowerCase() : "";
  const tOut = typeof edge.tokenOut === "string" ? edge.tokenOut.toLowerCase() : "";
  if (!ADDR_RE.test(tIn) || !ADDR_RE.test(tOut)) return false;
  const hasTokenIds = edge.tokenInId != null || edge.tokenOutId != null;
  if (!hasTokenIds && tIn === tOut) return false;
  if (hasTokenIds && tIn === tOut && String(edge.tokenInId ?? "") === String(edge.tokenOutId ?? "")) {
    return false;
  }
  if (
    !isValidOptionalPositiveRaw(edge.amountVenueInRaw) ||
    !isValidOptionalPositiveRaw(edge.amountPayerInRaw) ||
    !isValidOptionalPositiveRaw(edge.amountPoolOutRaw) ||
    !isValidOptionalPositiveRaw(edge.amountReceivedOutRaw)
  ) {
    return false;
  }
  if (!ctx) return true;
  if (!ctx.hasAnyNativeOrAssetLogs) return false;
  if (ctx.validTree) {
    const callPath = typeof edge.callPath === "string" ? edge.callPath : "";
    const n = ctx.byPath.get(callPath);
    if (!n || !n.valid || n.kind !== "call" || n.selector !== sel) return false;
    if (!hasTokenIds && ctx.parsedLogs.length > 0) {
      const reason = classifyPhysicalNonConversionFrame({ path: callPath }, ctx);
      if (
        reason === "zero-value-movement" ||
        reason === "same-asset-passthrough" ||
        reason === "one-sided-inflow-only" ||
        reason === "one-sided-outflow-only"
      ) {
        if (!ctx.txDistinctAssets.has(tIn) || !ctx.txDistinctAssets.has(tOut)) {
          return false;
        }
      }
    }
  }
  return true;
}

/** Filter an array of discovered edges through Live's physical 1-in-1-out soundness gate. */
export function filterPhysicallyValidDiscoveredEdges(edges, frames, logs, existingCtx) {
  if (!Array.isArray(edges) || edges.length === 0) return edges;
  const ctx = existingCtx ?? createPhysicalTxContext(frames, logs);
  return edges.filter((e) => verifyDiscoveredEdgePhysical1In1Out(e, ctx));
}
