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
export const NATIVE_ETH_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
export const NATIVE_ETH_SENTINELS = new Set([
  ZERO_ADDRESS,
  NATIVE_ETH_SENTINEL,
]);
export const DEFAULT_CREDIT_SELECTORS = new Set([
  "0x032d2276",
  "0x10259f26",
  "0x4b3fd148",
  "0x4b8a3529",
  "0x50d8cd4b",
  "0xa415bcad",
  "0xf3fef3a3",
]);

export function normalizePhysicalAsset(addr) {
  if (typeof addr !== "string") return "";
  const low = addr.toLowerCase();
  return NATIVE_ETH_SENTINELS.has(low) ? ZERO_ADDRESS : low;
}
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
    const inputRaw =
      typeof f.discoveryInput === "string" && f.discoveryInput.length >= 10
        ? f.discoveryInput
        : typeof f.input === "string"
          ? f.input
          : "";
    const inputLow = inputRaw.toLowerCase();
    const selector = inputLow.length >= 10 ? inputLow.slice(0, 10) : "";
    let erc20Transfer = null;
    if (valid && kind === "call") {
      if (selector === "0x23b872dd" && inputLow.length >= 10 + 192) {
        const fromA = topicAddr("0x" + inputLow.slice(10, 74));
        const toA = topicAddr("0x" + inputLow.slice(74, 138));
        const amtA = parsePositiveWordUint("0x" + inputLow.slice(138, 202));
        if (fromA && toA && amtA !== null) {
          erc20Transfer = { from: fromA, to: toA, amount: amtA };
        }
      } else if (selector === "0xa9059cbb" && inputLow.length >= 10 + 128 && ADDR_RE.test(sender)) {
        const toA = topicAddr("0x" + inputLow.slice(10, 74));
        const amtA = parsePositiveWordUint("0x" + inputLow.slice(74, 138));
        if (toA && amtA !== null) {
          erc20Transfer = { from: sender, to: toA, amount: amtA };
        }
      }
    }
    const node = {
      path: f.path,
      ok: f.ok === true,
      okSubtree,
      kind,
      sender,
      target,
      value: String(f.value ?? "0"),
      selector,
      erc20Transfer,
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

function collapseDisjointRootOwners(owners) {
  const sorted = [...owners].sort((a, b) => a.order - b.order);
  const roots = [];
  for (let i = 0; i < sorted.length; i++) {
    const node = sorted[i];
    if (roots.length > 0 && node.order <= roots[roots.length - 1].subEnd) continue;
    if (!node.valid || node.kind !== "call" || !ADDR_RE.test(node.target)) return null;
    roots.push(node);
  }
  return roots.length >= 2 && roots.length <= 8 ? roots : null;
}

function addMovementToDeltas(m, T, sender, deltaP, deltaByAcct) {
  const fromInP = m.from === T || m.from === ZERO_ADDRESS;
  const toInP = m.to === T || (m.to === ZERO_ADDRESS && (m.from === T || m.from === sender));
  if (toInP && !fromInP) addDelta(deltaP, m.asset, m.amount);
  else if (fromInP && !toInP) addDelta(deltaP, m.asset, -m.amount);
  addAcctDelta(deltaByAcct, m.to, m.asset, m.amount);
  addAcctDelta(deltaByAcct, m.from, m.asset, -m.amount);
}

function isStrict1In1OutDelta(deltaP, deltaByAcct) {
  const pKind = classifyAssetDeltaMap(deltaP);
  if (pKind === "strict-1in1out") return true;
  if (pKind === "multi-asset") return false;
  for (const acctMap of deltaByAcct.values()) {
    if (classifyAssetDeltaMap(acctMap) === "strict-1in1out") return true;
  }
  return false;
}

function cloneDeltaMap(m) {
  return new Map(m);
}

function cloneAcctDeltaMap(byAcct) {
  const out = new Map();
  for (const [acct, m] of byAcct.entries()) out.set(acct, new Map(m));
  return out;
}

/**
 * Resolve sequential same-target multi-owner asset logs (e.g. self-LP mint in call 1 followed by
 * self-LP burn in call 2 on the same pool) when there is a unique monotonic assignment making
 * multiple active roots strict 1-in-1-out without canceling logs within a single root.
 */
function disambiguateMultiOwnerClusters(pendingMulti, nodes, nativeCalls, singleOwnerLogs, prepaidSingleByTo) {
  const resolved = new Map();
  if (pendingMulti.length < 2) return resolved;

  const clusters = new Map();
  for (let i = 0; i < pendingMulti.length; i++) {
    const item = pendingMulti[i];
    const roots = collapseDisjointRootOwners(item.rawOwners);
    if (!roots) continue;
    const key = roots.map((r) => r.order).join(",");
    let cluster = clusters.get(key);
    if (!cluster) {
      cluster = { roots, items: [] };
      clusters.set(key, cluster);
    }
    cluster.items.push(item);
  }

  for (const cluster of clusters.values()) {
    const { roots, items } = cluster;
    if (items.length < 2 || items.length > 8) continue;
    items.sort((a, b) => a.seq - b.seq);

    const rootStates = roots.map((r) => {
      const T = r.target;
      const movements = [];
      for (
        let i = lowerBoundByNodeOrder(nativeCalls, r.order);
        i < nativeCalls.length && nativeCalls[i].node.order <= r.subEnd;
        i++
      ) {
        const nc = nativeCalls[i];
        movements.push({ asset: ZERO_ADDRESS, from: nc.from, to: nc.to, amount: nc.amount });
      }
      for (
        let i = lowerBoundSingleOwner(singleOwnerLogs, r.order);
        i < singleOwnerLogs.length && singleOwnerLogs[i].singleOwnerOrder <= r.subEnd;
        i++
      ) {
        const sl = singleOwnerLogs[i];
        movements.push({ asset: sl.asset, from: sl.from, to: sl.to, amount: sl.amount });
      }
      const prepaidMinOrder = r.parent
        ? Math.max(r.parent.order, r.prevMaxCallSubEndToTarget + 1)
        : r.order;
      if (prepaidMinOrder < r.order) {
        const prepaidSingle = prepaidSingleByTo.get(T);
        if (prepaidSingle) {
          const touched = new Set();
          for (let ord = r.order + 1; ord <= r.subEnd; ord++) {
            const c = nodes[ord];
            if (c && c.valid && ADDR_RE.test(c.target)) touched.add(c.target);
          }
          const touchesAsset = (asset) => {
            if (asset === ZERO_ADDRESS || asset === T || touched.has(asset)) return true;
            for (
              let k = lowerBoundSingleOwner(singleOwnerLogs, r.order);
              k < singleOwnerLogs.length && singleOwnerLogs[k].singleOwnerOrder <= r.subEnd;
              k++
            ) {
              if (!singleOwnerLogs[k].isTransfer || singleOwnerLogs[k].from === T || singleOwnerLogs[k].asset === asset) {
                return true;
              }
            }
            return false;
          };
          for (
            let i = lowerBoundSingleOwner(prepaidSingle, prepaidMinOrder);
            i < prepaidSingle.length && prepaidSingle[i].singleOwnerOrder < r.order;
            i++
          ) {
            const sl = prepaidSingle[i];
            if (touchesAsset(sl.asset)) {
              movements.push({ asset: sl.asset, from: sl.from, to: sl.to, amount: sl.amount });
            }
          }
        }
      }

      const deltaP = new Map();
      const deltaByAcct = new Map();
      for (let i = 0; i < movements.length; i++) {
        addMovementToDeltas(movements[i], T, r.sender, deltaP, deltaByAcct);
      }
      return {
        root: r,
        hasBaseMovement: movements.length > 0,
        deltaP,
        deltaByAcct,
      };
    });

    const curAssign = new Array(items.length).fill(0);
    let bestScore = -1;
    let bestCount = 0;
    let bestAssign = null;

    const evaluate = () => {
      const assignedByRoot = roots.map(() => []);
      for (let q = 0; q < items.length; q++) {
        assignedByRoot[curAssign[q]].push(items[q].pl);
      }
      let strictCount = 0;
      for (let j = 0; j < roots.length; j++) {
        const st = rootStates[j];
        const logsForRoot = assignedByRoot[j];
        if (logsForRoot.length > 0 && !st.hasBaseMovement) return;
        const deltaP = cloneDeltaMap(st.deltaP);
        const deltaByAcct = cloneAcctDeltaMap(st.deltaByAcct);
        const signByAsset = new Map();
        const rootTarget = st.root.target;
        const rootSender = st.root.sender;
        for (let k = 0; k < logsForRoot.length; k++) {
          const pl = logsForRoot[k];
          const fromInP = pl.from === rootTarget || pl.from === ZERO_ADDRESS;
          const toInP =
            pl.to === rootTarget ||
            (pl.to === ZERO_ADDRESS && (pl.from === rootTarget || pl.from === rootSender));
          const stepSign =
            pl.from === ZERO_ADDRESS
              ? -1
              : pl.to === ZERO_ADDRESS
                ? 1
                : toInP && !fromInP
                  ? 1
                  : fromInP && !toInP
                    ? -1
                    : 0;
          if (stepSign === 0) return;
          const prevSign = signByAsset.get(pl.asset);
          if (prevSign !== undefined && prevSign !== stepSign) return;
          signByAsset.set(pl.asset, stepSign);
          addMovementToDeltas(pl, rootTarget, rootSender, deltaP, deltaByAcct);
        }
        const strict = isStrict1In1OutDelta(deltaP, deltaByAcct);
        if (logsForRoot.length > 0 && !strict) return;
        if (strict) strictCount++;
      }
      if (strictCount < 2) return;
      if (strictCount > bestScore) {
        bestScore = strictCount;
        bestCount = 1;
        bestAssign = curAssign.slice();
      } else if (strictCount === bestScore) {
        bestCount++;
      }
    };

    const dfs = (q, minRootIdx) => {
      if (q === items.length) {
        evaluate();
        return;
      }
      for (let rIdx = minRootIdx; rIdx < roots.length; rIdx++) {
        curAssign[q] = rIdx;
        dfs(q + 1, rIdx);
      }
    };
    dfs(0, 0);

    if (bestCount === 1 && bestAssign !== null) {
      for (let q = 0; q < items.length; q++) {
        resolved.set(items[q].seq, roots[bestAssign[q]]);
      }
    }
  }
  return resolved;
}

function refineWrappedNativeAndMonotonicLogOwners(parsedLogs, logOwners, nativeCalls) {
  if (!logOwners || parsedLogs.length === 0) return;
  let narrowed = false;
  if (nativeCalls.length > 0) {
    for (let i = 0; i < parsedLogs.length; i++) {
      const pl = parsedLogs[i];
      if (pl.isTransfer) continue;
      const owners = logOwners.get(pl.log);
      if (!owners || owners.size <= 1) continue;
      const isWrap = pl.from === ZERO_ADDRESS && pl.to !== ZERO_ADDRESS;
      const isUnwrap = pl.to === ZERO_ADDRESS && pl.from !== ZERO_ADDRESS;
      if (!isWrap && !isUnwrap) continue;
      const matched = [];
      for (const o of owners) {
        let hasMatchingNative = false;
        for (
          let k = lowerBoundByNodeOrder(nativeCalls, o.order);
          k < nativeCalls.length && nativeCalls[k].node.order <= o.subEnd;
          k++
        ) {
          const nc = nativeCalls[k];
          if (nc.amount === pl.amount && (isWrap ? nc.to === pl.asset : nc.from === pl.asset)) {
            hasMatchingNative = true;
            break;
          }
        }
        if (hasMatchingNative) matched.push(o);
      }
      if (matched.length >= 1 && matched.length < owners.size) {
        logOwners.set(pl.log, new Set(matched));
        narrowed = true;
      }
    }
  }

  // Exact ERC-20 transfer/transferFrom calldata disambiguation for nested LP/vault tokens:
  // when a vault token is minted/burned in call 1 and immediately transferred via transfer/transferFrom
  // in call 2, bind the matching Transfer log to its exact ERC-20 call frame and exclude that pure
  // transfer frame from unrelated mint/burn Transfer logs emitted by the same token contract.
  const matchedErc20TransferOwners = new Set();
  for (let i = 0; i < parsedLogs.length; i++) {
    const pl = parsedLogs[i];
    if (!pl.isTransfer || pl.from === ZERO_ADDRESS || pl.to === ZERO_ADDRESS) continue;
    const owners = logOwners.get(pl.log);
    if (!owners || owners.size <= 1) continue;
    const matched = [];
    for (const o of owners) {
      const tr = o.erc20Transfer;
      if (tr && tr.from === pl.from && tr.to === pl.to && tr.amount === pl.amount) {
        matched.push(o);
      }
    }
    if (matched.length >= 1 && matched.length < owners.size) {
      logOwners.set(pl.log, new Set(matched));
      for (const o of matched) matchedErc20TransferOwners.add(o);
      narrowed = true;
    }
  }
  if (matchedErc20TransferOwners.size > 0) {
    for (let i = 0; i < parsedLogs.length; i++) {
      const pl = parsedLogs[i];
      if (!pl.isTransfer || (pl.from !== ZERO_ADDRESS && pl.to !== ZERO_ADDRESS)) continue;
      const owners = logOwners.get(pl.log);
      if (!owners || owners.size <= 1) continue;
      const kept = [];
      for (const o of owners) {
        if (!matchedErc20TransferOwners.has(o)) kept.push(o);
      }
      if (kept.length >= 1 && kept.length < owners.size) {
        logOwners.set(pl.log, new Set(kept));
        narrowed = true;
      }
    }
  }
  if (!narrowed) return;

  const minOrderByEmitter = new Map();
  for (let i = 0; i < parsedLogs.length; i++) {
    const pl = parsedLogs[i];
    let owners = logOwners.get(pl.log);
    if (!owners || owners.size === 0) continue;
    const em = pl.log.emitter;
    const prevMin = minOrderByEmitter.get(em);
    if (prevMin !== undefined && owners.size > 1) {
      const kept = [];
      for (const o of owners) {
        if (o.subEnd >= prevMin) kept.push(o);
      }
      if (kept.length >= 1 && kept.length < owners.size) {
        owners = new Set(kept);
        logOwners.set(pl.log, owners);
      }
    }
    let curMin = Infinity;
    for (const o of owners) {
      if (o.order < curMin) curMin = o.order;
    }
    minOrderByEmitter.set(em, prevMin !== undefined && prevMin > curMin ? prevMin : curMin);
  }

  const maxEndByEmitter = new Map();
  for (let i = parsedLogs.length - 1; i >= 0; i--) {
    const pl = parsedLogs[i];
    let owners = logOwners.get(pl.log);
    if (!owners || owners.size === 0) continue;
    const em = pl.log.emitter;
    const nextMax = maxEndByEmitter.get(em);
    if (nextMax !== undefined && owners.size > 1) {
      const kept = [];
      for (const o of owners) {
        if (o.order <= nextMax) kept.push(o);
      }
      if (kept.length >= 1 && kept.length < owners.size) {
        owners = new Set(kept);
        logOwners.set(pl.log, owners);
      }
    }
    let curMax = -1;
    for (const o of owners) {
      if (o.subEnd > curMax) curMax = o.subEnd;
    }
    maxEndByEmitter.set(em, nextMax !== undefined && nextMax < curMax ? nextMax : curMax);
  }
}

/** Precompute call tree, log owner bounds, and parsed asset logs once per tx. */
export function createPhysicalTxContext(frames, logs) {
  const { sortedLogs, parsedLogs } = normalizeAndSortLogs(logs);
  const emittedTargets = new Set();
  for (let i = 0; i < sortedLogs.length; i++) {
    if (sortedLogs[i].emitter) emittedTargets.add(sortedLogs[i].emitter);
  }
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
      emittedTargets,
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
  refineWrappedNativeAndMonotonicLogOwners(parsedLogs, logOwners, nativeCalls);

  const singleOwnerLogs = [];
  const prepaidSingleByTo = new Map();
  const pendingMulti = [];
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
        pendingMulti.push({ pl, seq: i, rawOwners: owners, isPrepaidEligible });
      }
    }

    const resolvedOwners = disambiguateMultiOwnerClusters(
      pendingMulti,
      nodes,
      nativeCalls,
      singleOwnerLogs,
      prepaidSingleByTo,
    );

    for (let i = 0; i < pendingMulti.length; i++) {
      const item = pendingMulti[i];
      const { pl, seq, rawOwners, isPrepaidEligible } = item;
      const resolvedOwner = resolvedOwners.get(seq);
      if (resolvedOwner) {
        const entry = {
          asset: pl.asset,
          from: pl.from,
          to: pl.to,
          amount: pl.amount,
          isTransfer: pl.isTransfer,
          singleOwnerOrder: resolvedOwner.order,
          seq,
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
        for (const o of rawOwners) {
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
    emittedTargets,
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

function buildCallerSideAndVenueTargets(n, touchedTargetsInSubtree, venueSubtreeTargets, movements, ctx) {
  const T = n.target;
  const subTargets = new Set([T]);
  for (const t of touchedTargetsInSubtree) subTargets.add(t);

  const callerSide = new Set();
  if (n.sender && n.sender !== T) callerSide.add(n.sender);
  for (let p = n.parent; p; p = p.parent) {
    if (p.target && p.target !== T) callerSide.add(p.target);
    if (p.sender && p.sender !== T) callerSide.add(p.sender);
  }
  const venueTargets = new Set([T]);
  for (const t of venueSubtreeTargets) {
    if (!callerSide.has(t)) venueTargets.add(t);
  }
  // Recognize uncalled custody reserves/pockets from which an active venue contract pulls ERC-20 payouts.
  for (let ord = n.order + 1; ord <= n.subEnd; ord++) {
    const c = ctx.nodes[ord];
    if (
      c &&
      c.valid &&
      c.kind === "call" &&
      c.selector === "0x23b872dd" &&
      c.erc20Transfer !== null &&
      venueTargets.has(c.sender) &&
      c.erc20Transfer.from !== ZERO_ADDRESS &&
      !callerSide.has(c.erc20Transfer.from) &&
      !venueTargets.has(c.erc20Transfer.to)
    ) {
      venueTargets.add(c.erc20Transfer.from);
      subTargets.add(c.erc20Transfer.from);
    }
  }
  const externalInAssetsToT = new Set();
  for (const m of movements) {
    if (m.to === T && m.from !== ZERO_ADDRESS && !venueTargets.has(m.from)) {
      externalInAssetsToT.add(m.asset);
    }
  }
  return { subTargets, callerSide, venueTargets, externalInAssetsToT };
}

function extractForwardedCustodyPair(n, callerDebits, venueCredits, deltaVenue, deltaByAcct) {
  const singleCallerIn = extractSinglePositiveAsset(callerDebits);
  const frameOnlyNegAsset = extractSingleNegativeAsset(deltaVenue);
  if (!singleCallerIn || !frameOnlyNegAsset || singleCallerIn === frameOnlyNegAsset) return null;
  if (!venueCredits.has(frameOnlyNegAsset)) return null;
  const senderInDelta = deltaByAcct.get(n.sender)?.get(singleCallerIn) ?? 0n;
  if (senderInDelta >= 0n) return null;
  const maxDebited = callerDebits.get(singleCallerIn) ?? 0n;
  for (const [credAsset, credAmt] of venueCredits.entries()) {
    if (credAsset === frameOnlyNegAsset) continue;
    if (credAsset !== singleCallerIn || credAmt > maxDebited) return null;
  }
  return [singleCallerIn, frameOnlyNegAsset];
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
        let k = lowerBoundByNodeOrder(ctx.nativeCalls, n.order);
        k < ctx.nativeCalls.length && ctx.nativeCalls[k].node.order <= n.subEnd;
        k++
      ) {
        if (ctx.nativeCalls[k].from === T) {
          subtreeHasNonTransferLog = true;
          break;
        }
      }
      if (!subtreeHasNonTransferLog) {
        for (
          let k = lowerBoundSingleOwner(singleLogs, n.order);
          k < singleLogs.length && singleLogs[k].singleOwnerOrder <= n.subEnd;
          k++
        ) {
          if (!singleLogs[k].isTransfer || singleLogs[k].from === T) {
            subtreeHasNonTransferLog = true;
            break;
          }
        }
      }
      if (!subtreeHasNonTransferLog && ctx.multiOwnerLogs.length > 0) {
        for (let k = 0; k < ctx.multiOwnerLogs.length; k++) {
          const ml = ctx.multiOwnerLogs[k];
          if (ml.isTransfer && ml.from !== T) continue;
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

  const { subTargets, callerSide, venueTargets, externalInAssetsToT } = buildCallerSideAndVenueTargets(
    n,
    touchedTargetsInSubtree,
    touchedTargetsInSubtree,
    movements,
    ctx,
  );

  const deltaP = new Map();
  const deltaVenue = new Map();
  const deltaByAcct = new Map();
  const callerDebits = new Map();
  const venueCredits = new Map();
  const distinctAssets = new Set();
  let hasRealReserveOut = false;

  for (const m of movements) {
    distinctAssets.add(m.asset);
    const fromInP = m.from === T || m.from === ZERO_ADDRESS;
    const toInP =
      m.to === T ||
      (m.to === ZERO_ADDRESS && (m.from === n.sender || (m.from === T && externalInAssetsToT.has(m.asset))));
    if (toInP && !fromInP) addDelta(deltaP, m.asset, m.amount);
    else if (fromInP && !toInP) addDelta(deltaP, m.asset, -m.amount);

    const fromInV = venueTargets.has(m.from) || m.from === ZERO_ADDRESS;
    const toInV =
      venueTargets.has(m.to) ||
      (m.to === ZERO_ADDRESS && (m.from === n.sender || venueTargets.has(m.from)));
    if (toInV && !fromInV) addDelta(deltaVenue, m.asset, m.amount);
    else if (fromInV && !toInV) addDelta(deltaVenue, m.asset, -m.amount);

    if (callerSide.has(m.from) && !callerSide.has(m.to)) {
      addDelta(callerDebits, m.asset, m.amount);
    }
    if (fromInV && !toInV && m.to !== ZERO_ADDRESS) {
      addDelta(venueCredits, m.asset, m.amount);
    }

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
  const vKind = classifyAssetDeltaMap(deltaVenue);
  if (vKind === "strict-1in1out") {
    return null;
  }
  if (extractForwardedCustodyPair(n, callerDebits, venueCredits, deltaVenue, deltaByAcct) !== null) {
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

/**
 * Extract coupled split-leg underlying `inAsset|outAsset` pairs for a one-sided outflow frame `n`.
 * Uses `summary.netByTarget` which already skips 0x0 ERC-20 mints and burns (real reserve assets only).
 */
function collectSplitLegConversionPairs(
  n,
  subTargets,
  hasRealReserveOut,
  ctx,
  frameOnlyNegAsset,
  explicitSplitColAddr = null,
) {
  const pairs = new Set();
  if (!hasRealReserveOut) return pairs;
  const summary = getSplitLegSummary(ctx);

  let hasProtoSignal = false;
  for (const t of subTargets) {
    if (summary.protocolEventTargets.has(t) || summary.mintedAssets.has(t)) {
      hasProtoSignal = true;
      break;
    }
  }
  if (!hasProtoSignal) return pairs;

  // Case 1: Singleton reserve (Morpho, Comet, Silo)
  const selfNet = summary.netByTarget.get(n.target);
  if (selfNet) {
    const selfCalls = ctx.validTargetCallsByTarget.get(n.target);
    const hasDisjointSelf = hasDisjointDifferentSelectorCall(ctx, n.target, n);
    if (classifyAssetDeltaMap(selfNet) === "strict-1in1out") {
      if ((selfCalls && selfCalls.length === 1) || hasDisjointSelf) {
        let inAsset = null;
        let outAsset = null;
        for (const [asset, v] of selfNet.entries()) {
          if (v > 0n) inAsset = normalizePhysicalAsset(asset);
          else if (v < 0n) outAsset = normalizePhysicalAsset(asset);
        }
        if (inAsset && outAsset && inAsset !== outAsset) {
          pairs.add(inAsset + "|" + outAsset);
        }
      }
    } else if (hasDisjointSelf && frameOnlyNegAsset) {
      for (const [asset, v] of selfNet.entries()) {
        if (v > 0n) {
          const inAsset = normalizePhysicalAsset(asset);
          if (inAsset && inAsset !== frameOnlyNegAsset) {
            pairs.add(inAsset + "|" + frameOnlyNegAsset);
          }
        }
      }
    }
  }

  // Case 2: Dual-reserve coupled vaults (Euler V2 colVault + debtVault, Aave Pool + aTokens)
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
        negAsset = normalizePhysicalAsset(asset);
        negCount++;
      }
    }
    if (posCount === 0 && negCount === 1 && negAsset !== null) {
      outReserves.push({ rOut: r, outAsset: negAsset });
    }
  }
  if (outReserves.length === 0) return pairs;

  const candidateInReserves = new Set(getCoupledTargets(ctx, summary, n.target));
  if (explicitSplitColAddr && n.parent && summary.activeTargets.has(explicitSplitColAddr)) {
    const colCalls = ctx.validTargetCallsByTarget.get(explicitSplitColAddr);
    if (colCalls) {
      for (let i = 0; i < colCalls.length; i++) {
        const cc = colCalls[i];
        if (cc.parent === n.parent && cc.selector !== n.selector && (cc.subEnd < n.order || cc.order > n.subEnd)) {
          candidateInReserves.add(explicitSplitColAddr);
          break;
        }
      }
    }
  }
  if (candidateInReserves.size === 0) return pairs;

  const ancestorsOfN = new Set();
  for (let p = n.parent; p; p = p.parent) {
    if (p.target) ancestorsOfN.add(p.target);
  }
  const hasDisjointOnSelf = hasDisjointDifferentSelectorCall(ctx, n.target, n);

  for (const rIn of candidateInReserves) {
    if (subTargets.has(rIn) || ancestorsOfN.has(rIn)) continue;
    if (summary.grossOutByTarget.has(rIn)) continue;
    const inMap = summary.netByTarget.get(rIn);
    if (!inMap || inMap.size !== 1) continue;
    let rawInAsset = null;
    let inVal = 0n;
    for (const [a, v] of inMap.entries()) {
      rawInAsset = a;
      inVal = v;
    }
    if (inVal <= 0n || rawInAsset === null || rawInAsset === rIn) continue;
    if (!summary.protocolEventTargets.has(rIn) && !summary.mintedAssets.has(rIn)) continue;
    if (!hasDisjointOnSelf && !hasDisjointDifferentSelectorCall(ctx, rIn, n)) continue;
    const inAsset = normalizePhysicalAsset(rawInAsset);
    for (let i = 0; i < outReserves.length; i++) {
      if (outReserves[i].rOut !== rIn && outReserves[i].outAsset !== inAsset) {
        pairs.add(inAsset + "|" + outReserves[i].outAsset);
      }
    }
  }
  return pairs;
}

function extractStrictPairFromDelta(deltaMap, positiveIsIn) {
  let posAsset = null;
  let posCount = 0;
  let negAsset = null;
  let negCount = 0;
  for (const [asset, v] of deltaMap.entries()) {
    if (v > 0n) {
      posAsset = normalizePhysicalAsset(asset);
      posCount++;
    } else if (v < 0n) {
      negAsset = normalizePhysicalAsset(asset);
      negCount++;
    }
  }
  if (posCount === 1 && negCount === 1 && posAsset && negAsset && posAsset !== negAsset) {
    return positiveIsIn ? [posAsset, negAsset] : [negAsset, posAsset];
  }
  return null;
}

function extractSinglePositiveAsset(deltaMap) {
  let only = null;
  let count = 0;
  for (const [asset, v] of deltaMap.entries()) {
    if (v > 0n) {
      only = normalizePhysicalAsset(asset);
      count++;
    } else if (v < 0n) {
      return null;
    }
  }
  return count === 1 ? only : null;
}

function extractSingleNegativeAsset(deltaMap) {
  let only = null;
  let count = 0;
  for (const [asset, v] of deltaMap.entries()) {
    if (v < 0n) {
      only = normalizePhysicalAsset(asset);
      count++;
    } else if (v > 0n) {
      return null;
    }
  }
  return count === 1 ? only : null;
}

/**
 * Extract all physically proven `inAsset|outAsset` conversion pairs for `frame`.
 * When `realReserveOnly === true` (`credit` domain), ERC-20 `0x0` mint/burn and self-token share
 * transfers are excluded so receipt/debt tokens cannot pass as supplied or borrowed reserve assets.
 */
export function extractPhysicalFrameConversionPairs(frame, ctx, options = {}) {
  const empty = { pairs: new Set(), hasProtectedChildSwap: false };
  if (!ctx || !ctx.validTree) return empty;
  const n = ctx.byPath.get(frame.path);
  if (!n || !n.valid || n.kind !== "call" || !ADDR_RE.test(n.target)) return empty;

  const realReserveOnly = Boolean(options.realReserveOnly);
  const protectedSelectors = options.protectedChildSwapSelectors ?? DEFAULT_PROTECTED_CHILD_SWAP_SELECTORS;
  let hasProtectedChildSwap = false;
  if (!realReserveOnly) {
    if (protectedSelectors === DEFAULT_PROTECTED_CHILD_SWAP_SELECTORS) {
      const pIdx = lowerBoundNums(ctx.defaultProtectedOrders, n.order + 1);
      if (pIdx < ctx.defaultProtectedOrders.length && ctx.defaultProtectedOrders[pIdx] <= n.subEnd) {
        hasProtectedChildSwap = true;
      }
    } else {
      for (let ord = n.order + 1; ord <= n.subEnd; ord++) {
        const c = ctx.nodes[ord];
        if (c && c.valid && c.kind === "call" && protectedSelectors.has(c.selector)) {
          hasProtectedChildSwap = true;
          break;
        }
      }
    }
  }

  if (!ctx.hasAnyNativeOrAssetLogs || (ctx.parsedLogs.length > 0 && !ctx.logOwners)) {
    return { pairs: new Set(), hasProtectedChildSwap };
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

  const singleLogs = ctx.singleOwnerLogs;
  for (
    let i = lowerBoundSingleOwner(singleLogs, n.order);
    i < singleLogs.length && singleLogs[i].singleOwnerOrder <= n.subEnd;
    i++
  ) {
    const sl = singleLogs[i];
    movements.push({ asset: sl.asset, from: sl.from, to: sl.to, amount: sl.amount });
  }

  let subtreeHasNonTransferLog = null;
  const touchedTargetsInSubtree = new Set();
  const venueSubtreeTargets = new Set();
  for (let ord = n.order + 1; ord <= n.subEnd; ord++) {
    const c = ctx.nodes[ord];
    if (c && c.valid && ADDR_RE.test(c.target)) {
      touchedTargetsInSubtree.add(c.target);
      const isPassiveEthLeaf =
        c.kind === "call" &&
        c.order === c.subEnd &&
        c.selector === "" &&
        parsePositiveCallValue(c.value) > 0n &&
        (!ctx.emittedTargets || !ctx.emittedTargets.has(c.target));
      if (!isPassiveEthLeaf) venueSubtreeTargets.add(c.target);
    }
  }
  const subtreeTouchesPrepaidAsset = (asset) => {
    if (asset === ZERO_ADDRESS || asset === T || touchedTargetsInSubtree.has(asset)) return true;
    if (subtreeHasNonTransferLog === null) {
      subtreeHasNonTransferLog = false;
      for (
        let k = lowerBoundByNodeOrder(ctx.nativeCalls, n.order);
        k < ctx.nativeCalls.length && ctx.nativeCalls[k].node.order <= n.subEnd;
        k++
      ) {
        if (ctx.nativeCalls[k].from === T) {
          subtreeHasNonTransferLog = true;
          break;
        }
      }
      if (!subtreeHasNonTransferLog) {
        for (
          let k = lowerBoundSingleOwner(singleLogs, n.order);
          k < singleLogs.length && singleLogs[k].singleOwnerOrder <= n.subEnd;
          k++
        ) {
          if (!singleLogs[k].isTransfer || singleLogs[k].from === T) {
            subtreeHasNonTransferLog = true;
            break;
          }
        }
      }
      if (!subtreeHasNonTransferLog && ctx.multiOwnerLogs.length > 0) {
        for (let k = 0; k < ctx.multiOwnerLogs.length; k++) {
          const ml = ctx.multiOwnerLogs[k];
          if (ml.isTransfer && ml.from !== T) continue;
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

  const { subTargets, callerSide, venueTargets, externalInAssetsToT } = buildCallerSideAndVenueTargets(
    n,
    touchedTargetsInSubtree,
    venueSubtreeTargets,
    movements,
    ctx,
  );

  const deltaP = new Map();
  const deltaVenue = new Map();
  const deltaByAcct = new Map();
  const callerDebits = new Map();
  const venueCredits = new Map();
  let hasRealReserveOut = false;

  for (const m of movements) {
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

    if (realReserveOnly) {
      if (m.asset !== ZERO_ADDRESS) {
        if (m.from === ZERO_ADDRESS || m.to === ZERO_ADDRESS) continue;
        if (m.from === m.asset || m.to === m.asset) continue;
      } else if (m.from === ZERO_ADDRESS || m.to === ZERO_ADDRESS) {
        continue;
      }
    }

    const fromInP = m.from === T || (!realReserveOnly && m.from === ZERO_ADDRESS);
    const toInP =
      m.to === T ||
      (!realReserveOnly && m.to === ZERO_ADDRESS && (m.from === n.sender || (m.from === T && externalInAssetsToT.has(m.asset))));
    if (toInP && !fromInP) addDelta(deltaP, m.asset, m.amount);
    else if (fromInP && !toInP) addDelta(deltaP, m.asset, -m.amount);

    const fromInV = venueTargets.has(m.from) || (!realReserveOnly && m.from === ZERO_ADDRESS);
    const toInV =
      venueTargets.has(m.to) ||
      (!realReserveOnly &&
        m.to === ZERO_ADDRESS &&
        (m.from === n.sender || venueTargets.has(m.from)));
    if (toInV && !fromInV) addDelta(deltaVenue, m.asset, m.amount);
    else if (fromInV && !toInV) addDelta(deltaVenue, m.asset, -m.amount);

    if (callerSide.has(m.from) && !callerSide.has(m.to)) {
      addDelta(callerDebits, m.asset, m.amount);
    }
    if (fromInV && !toInV && m.to !== ZERO_ADDRESS) {
      addDelta(venueCredits, m.asset, m.amount);
    }

    addAcctDelta(deltaByAcct, m.to, m.asset, m.amount);
    addAcctDelta(deltaByAcct, m.from, m.asset, -m.amount);
  }

  const pairs = new Set();
  const pPair = extractStrictPairFromDelta(deltaP, true);
  if (pPair) pairs.add(pPair[0] + "|" + pPair[1]);

  const vPair = extractStrictPairFromDelta(deltaVenue, true);
  if (vPair) pairs.add(vPair[0] + "|" + vPair[1]);

  const singleCallerIn = extractSinglePositiveAsset(callerDebits);
  const singleVenueOut = extractSinglePositiveAsset(venueCredits);
  if (singleCallerIn && singleVenueOut && singleCallerIn !== singleVenueOut) {
    pairs.add(singleCallerIn + "|" + singleVenueOut);
  }
  const forwardedPair = extractForwardedCustodyPair(n, callerDebits, venueCredits, deltaVenue, deltaByAcct);
  if (forwardedPair) {
    pairs.add(forwardedPair[0] + "|" + forwardedPair[1]);
  }

  for (const [acct, acctMap] of deltaByAcct.entries()) {
    const isVenueSide = venueTargets.has(acct);
    const aPair = extractStrictPairFromDelta(acctMap, isVenueSide);
    if (aPair) pairs.add(aPair[0] + "|" + aPair[1]);
  }

  const frameOnlyNegAsset = extractSingleNegativeAsset(deltaVenue);
  const explicitSplitColAddr =
    typeof options.splitColAddr === "string" ? options.splitColAddr.toLowerCase() : null;
  for (const sp of collectSplitLegConversionPairs(
    n,
    subTargets,
    hasRealReserveOut,
    ctx,
    frameOnlyNegAsset,
    explicitSplitColAddr,
  )) {
    pairs.add(sp);
  }

  return { pairs, hasProtectedChildSwap };
}

/**
 * Read-only frame-level asset flow inspection for Claim selectors (`0-in-1-out` net of
 * unconsumed intra-transaction prepaid inflows to `target`).
 * Never alters Swap/Protocol/Credit classification semantics.
 */
export function inspectPhysicalClaimFrame(frame, ctx) {
  if (!ctx || !ctx.validTree) {
    return { status: "ambiguous", reason: "invalid-call-tree", claims: [], totalPrepaidIn: 0n };
  }
  const n = ctx.byPath.get(frame.path);
  if (!n || !n.valid || n.kind !== "call" || !ADDR_RE.test(n.target)) {
    return { status: "ambiguous", reason: "invalid-call-frame", claims: [], totalPrepaidIn: 0n };
  }
  if (parsePositiveCallValue(n.value) > 0n) {
    return { status: "excluded", reason: "msg-value-nonzero", claims: [], totalPrepaidIn: 0n };
  }
  if (!ctx.hasAnyNativeOrAssetLogs) {
    return { status: "excluded", reason: "zero-value-movement", claims: [], totalPrepaidIn: 0n };
  }
  if (ctx.parsedLogs.length > 0 && !ctx.logOwners) {
    return { status: "ambiguous", reason: "unattributable-logs", claims: [], totalPrepaidIn: 0n };
  }

  const T = n.target;
  // Find the latest completed committed call to T strictly before n.order (ignoring ancestor calls).
  let lastSettledSubEnd = -1;
  const targetCalls = ctx.validTargetCallsByTarget.get(T);
  if (targetCalls) {
    for (let i = 0; i < targetCalls.length; i++) {
      const c = targetCalls[i];
      if (c.order >= n.order) break;
      if (c.subEnd < n.order && c.subEnd > lastSettledSubEnd) {
        lastSettledSubEnd = c.subEnd;
      }
    }
  }

  // Compute global intra-tx unconsumed prepaid inflows to T in (lastSettledSubEnd, n.order).
  const prepaidInByAsset = new Map();
  const ambiguousPrepaidAssets = new Set();
  const prepaidSingle = ctx.prepaidSingleByTo.get(T);
  if (prepaidSingle) {
    for (
      let i = lowerBoundSingleOwner(prepaidSingle, lastSettledSubEnd + 1);
      i < prepaidSingle.length && prepaidSingle[i].singleOwnerOrder < n.order;
      i++
    ) {
      const sl = prepaidSingle[i];
      addDelta(prepaidInByAsset, sl.asset, sl.amount);
    }
  }
  const prepaidMulti = ctx.prepaidMultiByTo.get(T);
  if (prepaidMulti) {
    for (let i = 0; i < prepaidMulti.length; i++) {
      const ml = prepaidMulti[i];
      const firstIn = lowerBoundNums(ml.ownerOrders, lastSettledSubEnd + 1);
      const hasInWindow = firstIn < ml.ownerOrders.length && ml.ownerOrders[firstIn] < n.order;
      if (!hasInWindow) continue;
      const allInWindow =
        ml.ownerOrders[0] > lastSettledSubEnd && ml.ownerOrders[ml.ownerOrders.length - 1] < n.order;
      if (allInWindow) {
        addDelta(prepaidInByAsset, ml.asset, ml.amount);
      } else {
        ambiguousPrepaidAssets.add(ml.asset);
      }
    }
  }
  for (
    let i = lowerBoundByNodeOrder(ctx.nativeCalls, lastSettledSubEnd + 1);
    i < ctx.nativeCalls.length && ctx.nativeCalls[i].node.order < n.order;
    i++
  ) {
    const nc = ctx.nativeCalls[i];
    if (nc.to === T) addDelta(prepaidInByAsset, ZERO_ADDRESS, nc.amount);
  }

  // Collect movements strictly inside n's call subtree [n.order, n.subEnd].
  const movements = [];
  for (
    let i = lowerBoundByNodeOrder(ctx.nativeCalls, n.order);
    i < ctx.nativeCalls.length && ctx.nativeCalls[i].node.order <= n.subEnd;
    i++
  ) {
    const nc = ctx.nativeCalls[i];
    movements.push({ asset: ZERO_ADDRESS, from: nc.from, to: nc.to, amount: nc.amount });
  }
  const singleLogs = ctx.singleOwnerLogs;
  for (
    let i = lowerBoundSingleOwner(singleLogs, n.order);
    i < singleLogs.length && singleLogs[i].singleOwnerOrder <= n.subEnd;
    i++
  ) {
    const sl = singleLogs[i];
    movements.push({ asset: sl.asset, from: sl.from, to: sl.to, amount: sl.amount });
  }
  let hasAmbiguousSubtreeLog = false;
  if (ctx.multiOwnerLogs.length > 0) {
    const mOrdIdx = lowerBoundNums(ctx.allMultiOwnerOrders, n.order);
    if (mOrdIdx < ctx.allMultiOwnerOrders.length && ctx.allMultiOwnerOrders[mOrdIdx] <= n.subEnd) {
      for (let i = 0; i < ctx.multiOwnerLogs.length; i++) {
        const ml = ctx.multiOwnerLogs[i];
        const idx = lowerBoundNums(ml.ownerOrders, n.order);
        if (idx < ml.ownerOrders.length && ml.ownerOrders[idx] <= n.subEnd) {
          const allInside =
            ml.ownerOrders[0] >= n.order && ml.ownerOrders[ml.ownerOrders.length - 1] <= n.subEnd;
          if (allInside) {
            movements.push({ asset: ml.asset, from: ml.from, to: ml.to, amount: ml.amount });
          } else {
            hasAmbiguousSubtreeLog = true;
          }
        }
      }
    }
  }
  if (hasAmbiguousSubtreeLog) {
    return { status: "ambiguous", reason: "ambiguous-subtree-log-ownership", claims: [], totalPrepaidIn: 0n };
  }
  if (movements.length === 0) {
    return { status: "excluded", reason: "zero-value-movement", claims: [], totalPrepaidIn: 0n };
  }

  const touchedTargetsInSubtree = new Set();
  for (let ord = n.order + 1; ord <= n.subEnd; ord++) {
    const c = ctx.nodes[ord];
    if (c && c.valid && ADDR_RE.test(c.target)) touchedTargetsInSubtree.add(c.target);
  }
  const { callerSide, venueTargets, externalInAssetsToT } = buildCallerSideAndVenueTargets(
    n,
    touchedTargetsInSubtree,
    touchedTargetsInSubtree,
    movements,
    ctx,
  );

  const deltaP = new Map();
  const deltaVenue = new Map();
  const callerDebits = new Map();
  for (const m of movements) {
    const fromInP = m.from === T || m.from === ZERO_ADDRESS;
    const toInP =
      m.to === T ||
      (m.to === ZERO_ADDRESS && (m.from === n.sender || (m.from === T && externalInAssetsToT.has(m.asset))));
    if (toInP && !fromInP) addDelta(deltaP, m.asset, m.amount);
    else if (fromInP && !toInP) addDelta(deltaP, m.asset, -m.amount);

    const fromInV = venueTargets.has(m.from) || m.from === ZERO_ADDRESS;
    const toInV =
      venueTargets.has(m.to) ||
      (m.to === ZERO_ADDRESS && (m.from === n.sender || venueTargets.has(m.from)));
    if (toInV && !fromInV) addDelta(deltaVenue, m.asset, m.amount);
    else if (fromInV && !toInV) addDelta(deltaVenue, m.asset, -m.amount);

    if (callerSide.has(m.from) && !callerSide.has(m.to)) {
      addDelta(callerDebits, m.asset, m.amount);
    }
  }

  if (callerDebits.size > 0) {
    return { status: "excluded", reason: "has-caller-debit", claims: [], totalPrepaidIn: 0n };
  }

  const effectiveDelta = deltaP.size > 0 ? deltaP : deltaVenue;
  let pHasPos = false;
  let pHasNeg = false;
  for (const v of effectiveDelta.values()) {
    if (v > 0n) pHasPos = true;
    else if (v < 0n) pHasNeg = true;
  }
  if (pHasPos && !pHasNeg) {
    return { status: "excluded", reason: "one-sided-inflow-only", claims: [], totalPrepaidIn: 0n };
  }
  if (pHasPos && pHasNeg) {
    return { status: "excluded", reason: "two-sided-conversion-in-frame", claims: [], totalPrepaidIn: 0n };
  }
  if (!pHasPos && !pHasNeg) {
    return { status: "excluded", reason: "zero-value-movement", claims: [], totalPrepaidIn: 0n };
  }

  const claims = [];
  let totalPrepaidIn = 0n;
  for (const [asset, v] of effectiveDelta.entries()) {
    if (v >= 0n) continue;
    if (ambiguousPrepaidAssets.has(asset)) {
      return { status: "ambiguous", reason: "ambiguous-prepaid-self-inflow", claims: [], totalPrepaidIn: 0n };
    }
    const outflow = -v;
    const prepaidIn = prepaidInByAsset.get(asset) ?? 0n;
    totalPrepaidIn += prepaidIn;
    const netClaim = outflow > prepaidIn ? outflow - prepaidIn : 0n;
    if (netClaim > 0n) {
      claims.push({ tokenOut: asset, outflow, prepaidIn, netClaim });
    }
  }
  if (claims.length === 0) {
    return { status: "excluded", reason: "prepaid-self-inflow", claims: [], totalPrepaidIn };
  }
  claims.sort((a, b) => (a.tokenOut < b.tokenOut ? -1 : a.tokenOut > b.tokenOut ? 1 : 0));
  return { status: "claim", claims, totalPrepaidIn };
}

/**
 * Forward `0-in-1-out` physical gate for Claim selectors (returning detailed `prepaidIn` / `netClaim`).
 */
export function verifyDiscoveredClaimPhysical0In1OutWithDetail(edge, ctxOrIndex) {
  const reject = (error) => ({ error, outflow: 0n, prepaidIn: 0n, netClaim: 0n });
  if (!edge || typeof edge !== "object") return reject("invalid-claim-coordinates");
  const sel = typeof edge.selector === "string" ? edge.selector.toLowerCase() : "";
  if (!SELECTOR_RE.test(sel)) return reject("invalid-claim-coordinates");
  const pool = typeof (edge.poolAddress ?? edge.selectorTarget ?? edge.target) === "string"
    ? String(edge.poolAddress ?? edge.selectorTarget ?? edge.target).toLowerCase()
    : "";
  if (!ADDR_RE.test(pool) || pool === ZERO_ADDRESS) return reject("invalid-claim-coordinates");
  if (edge.tokenIn !== undefined && edge.tokenIn !== null && edge.tokenIn !== "") {
    return reject("claim-forbids-token-in");
  }
  const rawOut = typeof edge.tokenOut === "string" ? edge.tokenOut.toLowerCase() : "";
  if (!ADDR_RE.test(rawOut)) return reject("invalid-claim-coordinates");
  const tOut = normalizePhysicalAsset(rawOut);
  if (
    !isValidOptionalPositiveRaw(edge.amountPoolOutRaw) ||
    !isValidOptionalPositiveRaw(edge.amountReceivedOutRaw)
  ) {
    return reject("invalid-raw-amount");
  }
  if (!ctxOrIndex) return { error: null, outflow: 0n, prepaidIn: 0n, netClaim: 0n };
  const fullCtx = ctxOrIndex.__isLightweightFlowIndex === true ? ctxOrIndex.getFullCtx() : ctxOrIndex;
  const callPath = typeof edge.callPath === "string" ? edge.callPath : "";
  const n = fullCtx.byPath?.get(callPath);
  if (!n || !n.valid || n.kind !== "call" || n.selector !== sel) {
    return reject("invalid-call-frame");
  }
  const inspected = inspectPhysicalClaimFrame({ path: callPath }, fullCtx);
  if (inspected.status !== "claim") {
    return reject(inspected.reason || "non-claim-frame");
  }
  const match = inspected.claims.find((c) => c.tokenOut === tOut || normalizePhysicalAsset(c.tokenOut) === tOut);
  if (!match || match.netClaim <= 0n) {
    return reject("unobserved-or-prepaid-claim-outflow");
  }
  return { error: null, outflow: match.outflow, prepaidIn: match.prepaidIn, netClaim: match.netClaim };
}

/** Live forward 0-in-1-out soundness gate for Claim observations (`null` = valid). */
export function verifyDiscoveredClaimPhysical0In1Out(edge, ctxOrIndex) {
  return verifyDiscoveredClaimPhysical0In1OutWithDetail(edge, ctxOrIndex).error;
}

/**
 * Classify `frame` and, when `reason === null` with a unique 1-in-1-out flow,
 * also return normalized `{ assetIn, assetOut }` for Gate 1 unwind bucket accounting.
 * For selectors in `options.claimSelectors`, runs `inspectPhysicalClaimFrame` instead
 * (returning objective non-claim exclusion reasons only; ambiguous/valid claims stay `null`).
 */
export function classifyPhysicalNonConversionFrameWithFlow(frame, ctx, options = {}) {
  const claimSelectors = options.claimSelectors;
  if (claimSelectors && claimSelectors.size > 0) {
    const n = ctx?.byPath?.get(frame.path);
    const frameSel = typeof frame.selector === "string" ? frame.selector.toLowerCase() : n?.selector ?? "";
    if (frameSel && claimSelectors.has(frameSel)) {
      const inspected = inspectPhysicalClaimFrame(frame, ctx);
      if (inspected.status === "excluded") {
        return { reason: inspected.reason, flow: null };
      }
      return { reason: null, flow: null };
    }
  }
  const reason = classifyPhysicalNonConversionFrame(frame, ctx, options);
  if (reason !== null) return { reason, flow: null };
  const { pairs } = extractPhysicalFrameConversionPairs(frame, ctx, options);
  if (pairs.size === 1) {
    let only;
    for (const p of pairs) only = p;
    const sep = only.indexOf("|");
    return {
      reason: null,
      flow: { assetIn: only.slice(0, sep), assetOut: only.slice(sep + 1) },
    };
  }
  return { reason: null, flow: null };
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

function extractAddressPaddedPoolId(poolId, poolAddr) {
  if (typeof poolId !== "string") return null;
  const low = poolId.toLowerCase();
  if (!WORD_HEX_RE.test(low) || !low.startsWith("0x000000000000000000000000")) return null;
  const addr = "0x" + low.slice(-40);
  if (addr === ZERO_ADDRESS || addr === poolAddr) return null;
  return addr;
}

/**
 * O(frames + logs) fast-path flow index for instant pre-checks before directed frame-level
 * 1-in-1-out conversion pair verification (`verifyAgainstFullCtx`).
 */
export function createLightweightTxFlowIndex(frames, logs, existingFullCtx = null) {
  const validCallSelByPath = new Map();
  const touchedOrEmitted = new Set();
  const movedAssets = new Set();
  const inflowByTarget = new Map();
  let hasAnyProtocolActivity = false;

  const badPrefixes = [];
  let treeConsistent = Array.isArray(frames) && frames.length > 0;
  if (Array.isArray(frames)) {
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      const p = typeof f.path === "string" ? f.path : null;
      if (p === null || !PATH_RE.test(p) || validCallSelByPath.has(p)) {
        treeConsistent = false;
        continue;
      }
      const kind = String(f.kind ?? "").toLowerCase();
      const ok = f.ok === true;
      let badAncestor = false;
      if (p !== "") {
        for (let j = 0; j < badPrefixes.length; j++) {
          if (p.startsWith(badPrefixes[j])) {
            badAncestor = true;
            break;
          }
        }
      }
      if (!ok || kind === "staticcall" || badAncestor) {
        if (p !== "") badPrefixes.push(p + ",");
        continue;
      }
      const tgt = typeof f.target === "string" ? f.target.toLowerCase() : "";
      if (ADDR_RE.test(tgt)) touchedOrEmitted.add(tgt);
      if (parsePositiveCallValue(f.value) > 0n) {
        movedAssets.add(ZERO_ADDRESS);
        hasAnyProtocolActivity = true;
      }
      if (kind === "call") {
        const inp = typeof f.input === "string" ? f.input.toLowerCase() : "";
        validCallSelByPath.set(p, inp.length >= 10 ? inp.slice(0, 10) : "");
      }
    }
  }

  if (Array.isArray(logs)) {
    for (let i = 0; i < logs.length; i++) {
      const l = logs[i];
      const em = typeof l.emitter === "string" ? l.emitter.toLowerCase() : "";
      if (!ADDR_RE.test(em) || em === ZERO_ADDRESS) continue;
      touchedOrEmitted.add(em);
      const topics = l.topics;
      const t0 = Array.isArray(topics) && typeof topics[0] === "string" ? topics[0].toLowerCase() : "";
      if (t0 === ERC20_TRANSFER_TOPIC) {
        if (topics.length === 3) {
          const from = topicAddr(topics[1]);
          const to = topicAddr(topics[2]);
          const amt = parsePositiveWordUint(l.data);
          if (from && to && from !== to && amt !== null) {
            movedAssets.add(em);
            hasAnyProtocolActivity = true;
            if (to !== ZERO_ADDRESS) {
              let s = inflowByTarget.get(to);
              if (!s) {
                s = new Set();
                inflowByTarget.set(to, s);
              }
              s.add(em);
            }
          }
        }
      } else if (t0 === WETH_DEPOSIT_TOPIC || t0 === WETH_WITHDRAWAL_TOPIC) {
        if (parsePositiveWordUint(l.data) !== null) {
          movedAssets.add(em);
          movedAssets.add(ZERO_ADDRESS);
          hasAnyProtocolActivity = true;
        }
      } else if (t0 !== ERC20_APPROVAL_TOPIC) {
        hasAnyProtocolActivity = true;
      }
    }
  }

  let lazyFullCtx = existingFullCtx;
  return {
    __isLightweightFlowIndex: true,
    treeConsistent,
    hasAnyProtocolActivity,
    validCallSelByPath,
    touchedOrEmitted,
    movedAssets,
    inflowByTarget,
    getFullCtx() {
      if (!lazyFullCtx) lazyFullCtx = createPhysicalTxContext(frames ?? [], logs ?? []);
      return lazyFullCtx;
    },
  };
}

/**
 * Live forward 1-in-1-out soundness gate: returns `null` when physically valid,
 * or a diagnostic rejection reason string when invalid.
 */
export function verifyDiscoveredEdgePhysical1In1Out(edge, ctxOrIndex, options = {}) {
  if (!edge || typeof edge !== "object") return "invalid-edge-coordinates";
  const sel = typeof edge.selector === "string" ? edge.selector.toLowerCase() : "";
  if (!SELECTOR_RE.test(sel)) return "invalid-edge-coordinates";
  if (options.claimSelectors && options.claimSelectors.has(sel)) {
    return verifyDiscoveredClaimPhysical0In1Out(edge, ctxOrIndex);
  }
  const pool = typeof (edge.poolAddress ?? edge.selectorTarget) === "string"
    ? String(edge.poolAddress ?? edge.selectorTarget).toLowerCase()
    : "";
  if (!ADDR_RE.test(pool) || pool === ZERO_ADDRESS) return "invalid-edge-coordinates";
  const rawIn = typeof edge.tokenIn === "string" ? edge.tokenIn.toLowerCase() : "";
  const rawOut = typeof edge.tokenOut === "string" ? edge.tokenOut.toLowerCase() : "";
  if (!ADDR_RE.test(rawIn) || !ADDR_RE.test(rawOut)) return "invalid-edge-coordinates";
  const tIn = normalizePhysicalAsset(rawIn);
  const tOut = normalizePhysicalAsset(rawOut);
  const hasTokenIds = edge.tokenInId != null || edge.tokenOutId != null;
  if (!hasTokenIds && tIn === tOut) return "degenerate-same-asset";
  if (hasTokenIds && tIn === tOut && String(edge.tokenInId ?? "") === String(edge.tokenOutId ?? "")) {
    return "degenerate-same-asset";
  }
  if (
    !isValidOptionalPositiveRaw(edge.amountVenueInRaw) ||
    !isValidOptionalPositiveRaw(edge.amountPayerInRaw) ||
    !isValidOptionalPositiveRaw(edge.amountPoolOutRaw) ||
    !isValidOptionalPositiveRaw(edge.amountReceivedOutRaw)
  ) {
    return "invalid-raw-amount";
  }
  if (!ctxOrIndex) return null;

  const callPath = typeof edge.callPath === "string" ? edge.callPath : "";
  const rawPoolId = typeof edge.poolId === "string" ? edge.poolId.toLowerCase() : null;
  const splitColAddr = extractAddressPaddedPoolId(rawPoolId, pool);
  const isBytes32SingletonPoolId =
    rawPoolId !== null && WORD_HEX_RE.test(rawPoolId) && splitColAddr === null;
  const creditSelectors = options.creditSelectors ?? DEFAULT_CREDIT_SELECTORS;
  const isCredit = creditSelectors.has(sel);

  // Strict directed frame-level (inAsset -> outAsset) pair enforcement across all domains,
  // with `realReserveOnly: true` for credit families to strip 0x0 receipt/debt token mint/burns.
  const verifyAgainstFullCtx = (fullCtx) => {
    if (!fullCtx.hasAnyNativeOrAssetLogs) return "zero-value-movement";
    if (!fullCtx.validTree) return null;
    const n = fullCtx.byPath.get(callPath);
    if (!n || !n.valid || n.kind !== "call" || n.selector !== sel) return "invalid-call-frame";
    if (hasTokenIds) return null;
    if (fullCtx.parsedLogs.length > 0 && !fullCtx.logOwners) return null;

    const { pairs, hasProtectedChildSwap } = extractPhysicalFrameConversionPairs(
      { path: callPath },
      fullCtx,
      {
        protectedChildSwapSelectors: options.protectedChildSwapSelectors,
        realReserveOnly: isCredit,
        splitColAddr,
      },
    );
    if (!isCredit && (hasProtectedChildSwap || edge.innerSwapPath != null)) {
      return null;
    }
    if (pairs.has(tIn + "|" + tOut)) return null;

    const reason = classifyPhysicalNonConversionFrame({ path: callPath }, fullCtx, options);
    if (reason === "zero-value-movement") return "zero-value-movement";
    if ((isCredit || splitColAddr !== null) && reason === "one-sided-outflow-only") {
      return "split-leg-missing-collateral-inflow";
    }
    if (!fullCtx.txDistinctAssets.has(tIn)) return "unobserved-token-in-flow";
    if (!fullCtx.txDistinctAssets.has(tOut)) return "unobserved-token-out-flow";
    return "mismatched-conversion-flow";
  };

  if (ctxOrIndex.__isLightweightFlowIndex === true) {
    if (!ctxOrIndex.hasAnyProtocolActivity) return "zero-value-movement";
    if (ctxOrIndex.treeConsistent) {
      const actualSel = ctxOrIndex.validCallSelByPath.get(callPath);
      if (actualSel !== sel) return "invalid-call-frame";
    }
    if (hasTokenIds) return null;

    if (!isCredit && !isBytes32SingletonPoolId) {
      if (tIn !== ZERO_ADDRESS && !ctxOrIndex.touchedOrEmitted.has(tIn)) {
        return "unobserved-token-in-flow";
      }
      if (tOut !== ZERO_ADDRESS && !ctxOrIndex.touchedOrEmitted.has(tOut)) {
        return "unobserved-token-out-flow";
      }
    }

    return verifyAgainstFullCtx(ctxOrIndex.getFullCtx());
  }

  return verifyAgainstFullCtx(ctxOrIndex);
}

/** Filter an array of discovered edges through Live's physical 1-in-1-out soundness gate. */
export function filterPhysicallyValidDiscoveredEdges(edges, frames, logs, existingCtx, options) {
  if (!Array.isArray(edges) || edges.length === 0) return edges;
  const flowIdx =
    existingCtx && existingCtx.__isLightweightFlowIndex === true
      ? existingCtx
      : createLightweightTxFlowIndex(frames, logs, existingCtx ?? null);
  let out = null;
  for (let i = 0; i < edges.length; i++) {
    const ok = verifyDiscoveredEdgePhysical1In1Out(edges[i], flowIdx, options) === null;
    if (!ok) {
      if (out === null) out = edges.slice(0, i);
    } else if (out !== null) {
      out.push(edges[i]);
    }
  }
  return out === null ? edges : out;
}
