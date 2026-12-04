// Standalone PSM edge finder.
//
// Input:  the raw SQL transaction-row JSON array.
// Output: psm-edges.json / psm-edge-summary.json
//
// No import from the live searcher. The small amount of live logic needed for
// PSM is rewritten here:
//   - build the call tree from traces
//   - infer receipt-log ownership from emitter + execution order
//   - match a PSM call to transferFrom / transfer children + SellGem event
//
// It is intentionally PSM-only.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PSM_SELECTOR = "0x95991276";
const PSM_EVENT_TOPIC = "0xef75f5a47cc9a929968796ceb84f19e7541617b4577f2c228ea95200e1572081";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const TRANSFER_FROM_SELECTOR = "0x23b872dd";
const TRANSFER_SELECTOR = "0xa9059cbb";
const ZERO = "0x0000000000000000000000000000000000000000";

const [inputPath, outputDir] = process.argv.slice(2);
if (!inputPath || !outputDir) {
  throw new Error("usage: node psm-edge.mjs <rows.json> <output-dir>");
}

const addr = (x) =>
  typeof x === "string" && /^0x[0-9a-f]{40}$/.test(x) ? x : null;
const word = (data, i) =>
  typeof data === "string" ? data.slice(2 + i * 64, 2 + (i + 1) * 64) : null;
const wordAddr = (w) => {
  if (typeof w !== "string") return null;
  const clean = w.startsWith("0x") ? w.slice(2) : w;
  return /^0{24}[0-9a-f]{40}$/.test(clean) ? "0x" + clean.slice(24) : null;
};
const topicAddr = (t) =>
  typeof t === "string" && /^0x[0-9a-f]{64}$/.test(t) ? wordAddr(t.slice(2)) : null;
const selectorOf = (input) =>
  typeof input === "string" ? input.slice(0, 10) : null;
const isDescendant = (parent, child) =>
  child.path !== parent.path && child.path.startsWith(parent.path + ",");

function arg(node, index) {
  const data = node.input?.slice(10);
  if (!data) return null;
  const w = data.slice(index * 64, (index + 1) * 64);
  return w.length === 64 ? "0x" + w : null;
}

function buildTree(frames) {
  const nodes = [];
  const byPath = new Map();
  const stack = [];

  for (const frame of frames) {
    if (typeof frame.path !== "string") return null;
    if (frame.path !== "" && !/^(0|[1-9]\d*)(,(0|[1-9]\d*))*$/.test(frame.path)) return null;
    if (byPath.has(frame.path)) return null;

    const parent =
      frame.path === ""
        ? undefined
        : byPath.get(frame.path.split(",").slice(0, -1).join(","));
    if (frame.path !== "" && !parent) return null;

    while (stack.length && stack[stack.length - 1] !== parent) stack.pop();
    if (parent && stack[stack.length - 1] !== parent) return null;
    if (parent) {
      const ordinal = Number(frame.path.slice(frame.path.lastIndexOf(",") + 1));
      if (ordinal !== parent.childCount++) return null;
    }

    const node = {
      ...frame,
      parent,
      selector: selectorOf(frame.input),
      childCount: 0,
      children: [],
      valid:
        frame.ok === true &&
        (!parent || parent.valid) &&
        frame.kind !== "staticcall",
    };

    if (node.valid && node.kind === "call") parent?.children.push(node);
    nodes.push(node);
    byPath.set(frame.path, node);
    stack.push(node);
  }
  return nodes;
}

function possibleReceiptOwners({ slots, first, last }) {
  const owners = new Set();
  for (let i = first; i <= last; i++) owners.add(slots[i].owner);
  return owners;
}

// Same ownership model as the live kernel:
// each call gets execution slots; a log can belong to any call in its
// emitter's prefix/suffix range.
function receiptCallOwners(nodes, logs) {
  const slotsByAddress = new Map();
  const stack = [];
  let position = 0;
  let lastOwner;

  function resume(owner) {
    if (!owner || owner === lastOwner) return;
    lastOwner = owner;
    let slots = slotsByAddress.get(owner.target);
    if (!slots) slotsByAddress.set(owner.target, (slots = []));
    slots.push({ position: position++, owner });
  }

  for (const frame of nodes) {
    while (stack.length && stack[stack.length - 1].frame !== frame.parent) {
      stack.pop();
      resume(stack[stack.length - 1]?.owner);
    }
    let owner;
    if (frame.valid) {
      if (frame.kind === "call" || frame.kind === "create" || frame.kind === "create2") owner = frame;
      else if (frame.kind === "delegatecall" || frame.kind === "callcode")
        owner = stack[stack.length - 1]?.owner;
    }
    stack.push({ frame, owner });
    resume(owner);
  }
  while (stack.length) {
    stack.pop();
    resume(stack[stack.length - 1]?.owner);
  }

  function locate(bindings, checkOnly = false) {
    const first = checkOnly ? undefined : new Array(logs.length);
    let lower = 0;
    for (let i = 0; i < logs.length; i++) {
      const log = logs[i];
      const slots = slotsByAddress.get(log.emitter);
      const owner = bindings?.get(log);
      if (!slots || (i && log.idx <= logs[i - 1].idx)) return;
      let index = lowerBound(slots, lower);
      if (owner) while (index < slots.length && slots[index].owner !== owner) index++;
      if (index === slots.length) return;
      lower = slots[index].position;
      if (first) first[i] = index;
    }
    if (checkOnly) return true;

    let upper = position;
    const result = new Map();
    for (let i = logs.length - 1; i >= 0; i--) {
      const log = logs[i];
      const slots = slotsByAddress.get(log.emitter);
      const owner = bindings?.get(log);
      let last = lowerBound(slots, upper + 1) - 1;
      if (owner) while (last >= first[i] && slots[last].owner !== owner) last--;
      if (last < first[i]) return;
      upper = slots[last].position;
      result.set(log, { slots, first: first[i], last });
    }
    return result;
  }

  const placements = locate();
  if (!placements) return;
  return { placements, canPlace: (bindings) => locate(bindings, true) === true };
}

function lowerBound(slots, position) {
  let left = 0;
  let right = slots.length;
  while (left < right) {
    const mid = left + Math.floor((right - left) / 2);
    if (slots[mid].position < position) left = mid + 1;
    else right = mid;
  }
  return left;
}

function ownerOf(owners, log) {
  return owners.get(log);
}

function transferMatches(child, log, owners) {
  if (!child?.valid || child.kind !== "call" || log.emitter !== child.target) return false;
  if (!owners.get(log)?.has(child)) return false;
  if (log.topics.length !== 3 || log.topics[0] !== TRANSFER_TOPIC) return false;
  if (!log.data || log.data.length !== 66) return false;

  const delegated = child.selector === TRANSFER_FROM_SELECTOR;
  const amount = arg(child, delegated ? 2 : 1);
  const to = wordAddr(arg(child, delegated ? 1 : 0));
  const from = delegated ? wordAddr(arg(child, 0)) : child.sender;

  return (
    !!from &&
    !!to &&
    from !== to &&
    amount !== null &&
    BigInt(amount) > 0n &&
    wordAddr(log.topics[1]) === from &&
    wordAddr(log.topics[2]) === to &&
    log.data === amount
  );
}

function eventMatches(psm, log, owners) {
  if (!psm.valid || psm.kind !== "call" || log.emitter !== psm.target) return false;
  if (!owners.get(log)?.has(psm)) return false;
  if (log.topics.length !== 2 || log.topics[0] !== PSM_EVENT_TOPIC) return false;
  if (!log.data || log.data.length !== 2 + 2 * 64) return false;

  const recipient = wordAddr(log.topics[1]);
  const amount = arg(psm, 1);
  return (
    recipient !== null &&
    amount !== null &&
    log.data === amount + "0".repeat(64)
  );
}

function psmEdgesForTransaction(row) {
  const frames = row.traces.map((t) => ({
    path: t.trace_address,
    ok: String(t.status) === "1",
    kind: t.trace_type === "call" ? t.call_type || "call" : t.trace_type,
    sender: t.from_address,
    target: t.to_address,
    input: t.input,
    output: t.output,
    value: t.value,
  }));

  const logs = row.logs
    .map((l) => ({
      idx: Number(l.log_index),
      emitter: l.log_address,
      topics: l.topics,
      data: l.data,
    }))
    .sort((a, b) => a.idx - b.idx);

  const nodes = buildTree(frames);
  if (!nodes) return [];

  const model = receiptCallOwners(nodes, logs);
  if (!model) return [];

  const owners = new Map();
  for (const [log, range] of model.placements) {
    owners.set(log, possibleReceiptOwners(range));
  }

  const byTopic = new Map();
  for (const log of logs) {
    if (!log.topics.length) continue;
    if (!byTopic.has(log.topics[0])) byTopic.set(log.topics[0], []);
    byTopic.get(log.topics[0]).push(log);
  }

  const edges = [];

  for (const psm of nodes) {
    if (!psm.valid || psm.kind !== "call" || psm.selector !== PSM_SELECTOR) continue;

    const inputChild = psm.children.find(
      (c) => c.valid && c.kind === "call" && c.selector === TRANSFER_FROM_SELECTOR,
    );
    const outputChild = psm.children.find(
      (c) => c.valid && c.kind === "call" && c.selector === TRANSFER_SELECTOR,
    );
    if (!inputChild || !outputChild) continue;

    const srcs = (byTopic.get(TRANSFER_TOPIC) ?? []).filter((l) =>
      transferMatches(inputChild, l, owners),
    );
    const dsts = (byTopic.get(TRANSFER_TOPIC) ?? []).filter((l) =>
      transferMatches(outputChild, l, owners),
    );
    const events = (byTopic.get(PSM_EVENT_TOPIC) ?? []).filter((l) =>
      eventMatches(psm, l, owners),
    );

    if (srcs.length !== 1 || dsts.length !== 1 || events.length !== 1) continue;
    const [src] = srcs;
    const [dst] = dsts;
    const [event] = events;

    if (!(src.idx < dst.idx && dst.idx < event.idx)) continue;

    const edge = {
      selector: PSM_SELECTOR,
      callPath: psm.path,
      selectorTarget: psm.target,
      poolAddress: psm.target,
      poolId: null,
      innerSwapPath: null,
      tokenIn: src.emitter,
      tokenOut: dst.emitter,
      receiptIndices: [src.idx, dst.idx, event.idx].join(","),
      evidence: "family-ordered-child-transfers",
      amountVenueInRaw: String(BigInt(src.data)),
      amountPayerInRaw: String(BigInt(src.data)),
      amountPoolOutRaw: String(BigInt(dst.data)),
      amountReceivedOutRaw: String(BigInt(dst.data)),
      txHash: row.tx_hash,
      blockNumber: row.block_number,
    };
    edges.push(edge);
  }

  return edges;
}

const rows = JSON.parse(readFileSync(inputPath, "utf8"));
if (!Array.isArray(rows)) throw new Error("input must be a JSON array");

const edges = rows.flatMap(psmEdgesForTransaction);

writeFileSync(join(outputDir, "psm-edges.json"), JSON.stringify(edges, null, 2) + "\n");
writeFileSync(
  join(outputDir, "psm-edge-summary.json"),
  JSON.stringify(
    {
      selector: PSM_SELECTOR,
      edges: edges.length,
      transactions: [...new Set(edges.map((edge) => edge.txHash))],
    },
    null,
    2,
  ) + "\n",
);

console.log(JSON.stringify({ selector: PSM_SELECTOR, edges: edges.length }, null, 2));
