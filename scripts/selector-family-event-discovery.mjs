import {receiptCallOwners,possibleReceiptOwners} from './selector-direct-f3/receipt-call-owners.mjs';
import * as hex from './selector-discovery/hex.mjs';
import {matchSettlement} from './selector-discovery/settlement.mjs';
import {runEventSwap,runVaultMintBurn,runSameTxCreditPair,runZeroInOutClaim} from './selector-discovery/engines.mjs';

const addr = hex.ADDR_RE;
const entry = (rules, method) => (Object.hasOwn(rules, method) ? rules[method] : undefined);
const sub = (n, p) => p && ((p.path === '' && n.path !== '') || n.path.startsWith(p.path + ','));

function isStrictAncestorPath(anc, desc) {
  if (typeof anc !== 'string' || typeof desc !== 'string' || anc === desc) return false;
  return anc === '' || desc.startsWith(anc + ',');
}

function areDisjointPaths(a, b) {
  return a !== b && !isStrictAncestorPath(a, b) && !isStrictAncestorPath(b, a);
}

function pathDepth(p) {
  return p === '' ? 0 : p.split(',').length;
}

// Nested same-role receipt sharing is valid only across a strict ancestor-descendant
// chain of distinct pools converting distinct asset pairs (e.g. wrapper USDS->USDC
// delegating output delivery to inner pool DAI->USDC).
function isValidNestedRoleChain(group) {
  if (group.length <= 1) return true;
  const sorted = [...group].sort((a, b) => pathDepth(a.callPath) - pathDepth(b.callPath));
  for (let i = 0; i + 1 < sorted.length; i++) {
    if (!isStrictAncestorPath(sorted[i].callPath, sorted[i + 1].callPath)) return false;
  }
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      if (sorted[i].poolAddress === sorted[j].poolAddress) return false;
      if (sorted[i].tokenIn === sorted[j].tokenIn && sorted[i].tokenOut === sorted[j].tokenOut) return false;
    }
  }
  return true;
}

function isValidReceiptClaimSet(claims) {
  if (!claims || claims.length === 0) return false;
  if (claims.length === 1) return true;
  const inClaims = [];
  const outClaims = [];
  const eventClaims = [];
  for (const c of claims) {
    if (c.role === 'in') inClaims.push(c);
    else if (c.role === 'out') outClaims.push(c);
    else eventClaims.push(c);
  }
  if (eventClaims.length > 0) {
    return inClaims.length === 0 && outClaims.length === 0 && isValidNestedRoleChain(eventClaims);
  }
  if (!isValidNestedRoleChain(inClaims) || !isValidNestedRoleChain(outClaims)) return false;
  for (const ic of inClaims) {
    for (const oc of outClaims) {
      if (!areDisjointPaths(ic.callPath, oc.callPath)) return false;
    }
  }
  return true;
}

// 'own' is a logical CALL context, including implementation delegate frames.
// Thus a proxy emits at its proxy address, but does not count twice; a nested
// router/callback CALL is not transparent and cannot donate a sibling's legs.
function tree(frames) {
  const all = [], byPath = new Map(), stack = [];
  for (const f of frames) {
    if (typeof f.path !== 'string' || !(f.path === '' || /^(0|[1-9]\d*)(,(0|[1-9]\d*))*$/.test(f.path)) || byPath.has(f.path)) return;
    const parent = f.path === '' ? undefined : byPath.get(f.path.split(',').slice(0, -1).join(','));
    if (f.path === '' ? all.length !== 0 : !parent) return;
    while (stack.length && stack.at(-1) !== parent) stack.pop();
    if (parent && stack.at(-1) !== parent) return;
    if (parent) {
      const ordinal = Number(f.path.slice(f.path.lastIndexOf(',') + 1));
      if (ordinal !== parent.childCount++) return;
    }
    const n = {
      ...f,
      parent,
      valid: f.ok === true && (!parent || parent.valid) && f.kind !== 'staticcall',
      selector: f.input?.slice(0, 10),
      childCount: 0,
      children: [],
    };
    if (n.valid) {
      if (n.kind === 'call' || n.kind === 'create' || n.kind === 'create2') {
        n.own = n;
        parent?.own?.children.push(n);
      } else if (n.kind === 'delegatecall' || n.kind === 'callcode') {
        n.own = parent?.own;
      }
    }
    all.push(n);
    byPath.set(n.path, n);
    stack.push(n);
  }
  return all;
}

// Return a log only when every plausible emitter invocation is excluded but
// this one. "unknown" cannot be excluded just because its selector differs.
function uniqueLog(context, n, topic, match) {
  const hits = [];
  for (const l of context.byTopic.get(topic) ?? []) {
    if (l.emitter !== n.target || match(n, l) !== true) continue;
    const owners = context.owners.get(l);
    if (!owners?.has(n)) continue;
    for (const o of owners) if (o !== n && match(o, l) !== false) return;
    hits.push(l);
  }
  return hits.length === 1 ? hits[0] : undefined;
}

function subtreeLogs(ctx, n, topic, pred) {
  const out = [];
  for (const l of ctx.byTopic.get(topic) ?? []) {
    const os = ctx.owners.get(l);
    if (!os) continue;
    let within = false;
    for (const o of os) {
      if (o === n || sub(o, n)) {
        within = true;
        break;
      }
    }
    if (within && (!pred || pred(l) === true)) out.push(l);
  }
  return out;
}

function isInnermostSameCall(ctx, n) {
  return !ctx.nodes.some(c => c.valid && c.kind === 'call' && c.target === n.target && c.selector === n.selector && sub(c, n));
}

function uniqueInnermostLog(ctx, n, topic, allowedSelectors, ignoredSelectors, checkCallAndLog) {
  if (!isInnermostSameCall(ctx, n)) return undefined;
  return uniqueLog(ctx, n, topic, (f, l) => {
    if (f === n) return checkCallAndLog(f, l) === true;
    if (f.kind !== 'call') return undefined;
    if (ignoredSelectors?.has(f.selector)) return false;
    if (f.target === n.target && f.selector === n.selector && sub(n, f)) return false;
    if (allowedSelectors?.has(f.selector)) return checkCallAndLog(f, l) === true;
    return undefined;
  });
}

function collectRuleTopics(s, topics) {
  if (s.allowance !== undefined) throw Error('allowance smuggling forbidden');
  if (s.eventTopic0) topics.add(s.eventTopic0);
  for (const t of s.eventTopics ?? []) topics.add(t);
  if (s.event?.topic0) topics.add(s.event.topic0);
  for (const v of s.eventVariants ?? []) if (v.topic0) topics.add(v.topic0);
  for (const t of s.pairEventTopics ?? []) topics.add(t);
  if (s.debt?.event?.topic0) topics.add(s.debt.event.topic0);
  for (const cv of s.collateral?.variants ?? []) if (cv.event?.topic0) topics.add(cv.event.topic0);
  if (s.transferTopic) topics.add(s.transferTopic);
}

export function discoverFamilyEventEdges(frames, logs, rules, modules = {}) {
  if (!frames.some(f => f.kind === 'call' && f.ok === true && entry(rules, f.input?.slice(0, 10)))) return [];
  const nodes = tree(frames);
  if (!nodes) return [];
  const topics = new Set(), byTopic = new Map();
  for (const rule of Object.values(rules)) collectRuleTopics(rule.source, topics);
  if (logs.some(l => !Number.isSafeInteger(l.idx) || l.idx < 0 || !addr.test(l.emitter) || !Array.isArray(l.topics))) return [];
  for (const l of logs) {
    const t = l.topics[0];
    if (!topics.has(t)) continue;
    if (!byTopic.has(t)) byTopic.set(t, []);
    byTopic.get(t).push(l);
  }
  const model = receiptCallOwners(nodes, logs, topics);
  if (!model) return [];
  const owners = new Map();
  for (const [l, range] of model.placements) owners.set(l, possibleReceiptOwners(range));
  const ctx = { byTopic, owners, nodes, model, hex };
  ctx.uniqueLog = (n, t, match) => uniqueLog(ctx, n, t, match);
  ctx.subtreeLogs = (n, t, pred) => subtreeLogs(ctx, n, t, pred);
  ctx.isInnermostSameCall = n => isInnermostSameCall(ctx, n);
  ctx.uniqueInnermostLog = (n, t, allowed, ignored, check) => uniqueInnermostLog(ctx, n, t, allowed, ignored, check);
  ctx.matchSettlement = (n, spec) => matchSettlement(n, spec, ctx);

  const rows = [], seen = new Map();
  for (const n of nodes) {
    if (!n.valid || n.kind !== 'call' || !addr.test(n.target)) continue;
    const rule = entry(rules, n.selector);
    if (!rule) continue;
    const c = rule.source;
    let method;
    if (rule.type === 'eventSwap') method = runEventSwap;
    else if (rule.type === 'vaultMintBurn') method = runVaultMintBurn;
    else if (rule.type === 'sameTxCreditPair') method = runSameTxCreditPair;
    else if (rule.type === 'zeroInOutClaim') method = runZeroInOutClaim;
    else if (rule.type === 'familyModule') method = entry(modules, n.selector);
    else throw Error('invalid Family discovery type');
    if (!method) throw Error('missing Family discovery handler');
    const out = method(n, c, ctx);
    if (!out) continue;
    const list = Array.isArray(out) ? out : [out];
    for (const row of list) {
      if (!row) continue;
      const ids = row.receiptIndices ? row.receiptIndices.split(',') : [];
      // A transfer straight from venue A to venue B may be A's output and
      // B's prepaid input; neither two inputs nor two outputs may own it.
      const { receiptRoles, ...clean } = row;
      const roles = receiptRoles ?? ids.map(() => 'event');
      if (
        roles.length !== ids.length ||
        !roles.every(r => ['in', 'out', 'event'].includes(r)) ||
        new Set(ids).size !== ids.length
      ) {
        throw Error('invalid Family receipt roles');
      }
      ids.forEach((id, j) => {
        if (!seen.has(id)) seen.set(id, []);
        seen.get(id).push({
          role: roles[j],
          callPath: clean.callPath,
          poolAddress: clean.poolAddress,
          tokenIn: clean.tokenIn,
          tokenOut: clean.tokenOut,
        });
      });
      rows.push(clean);
    }
  }
  return rows.filter(row => !row.receiptIndices || row.receiptIndices.split(',').every(i => isValidReceiptClaimSet(seen.get(i))));
}
