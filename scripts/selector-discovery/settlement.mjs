import {
  ZERO_ADDRESS,
  WETH_ADDRESS,
  TRANSFER_TOPIC,
  word,
  argWord,
  uint,
  parseVal,
  abiAddr,
  topicAddr,
  isSubPath,
  close,
} from './hex.mjs';

function hasSubOwner(ctx, parentNode, log) {
  const os = log && ctx.owners?.get(log);
  if (!os) return false;
  for (const o of os) {
    if (isSubPath(parentNode.path, o.path)) return true;
  }
  return false;
}

function scopeSameSelector(ctx, node, log) {
  const os = log && ctx.owners?.get(log);
  if (!os || !os.size) return null;
  const sub = [];
  let exclusive = true;
  let otherSame = true;
  for (const o of os) {
    if (isSubPath(node.path, o.path)) {
      sub.push(o);
    } else {
      exclusive = false;
      if (o.selector !== node.selector || o.target !== node.target) otherSame = false;
    }
  }
  return sub.length ? { log, sub, exclusive, otherSame } : null;
}

function pickSameSelectorScoped(xs) {
  if (xs.length === 1) return xs[0];
  const ex = xs.filter(x => x.exclusive);
  return ex.length === 1 && xs.every(x => x.exclusive || x.otherSame) ? ex[0] : undefined;
}

function matchParty(val, rule) {
  if (rule === undefined) return true;
  if (Array.isArray(rule)) return rule.includes(val);
  return val === rule;
}

function matchNotParty(val, rule) {
  if (rule === undefined) return true;
  if (Array.isArray(rule)) return !rule.includes(val);
  return val !== rule;
}

function matchTier(tier, rec, node, otherToken) {
  if (tier.token !== undefined && rec.token !== tier.token) return false;
  if (tier.notTokens && tier.notTokens.includes(rec.token)) return false;
  if (tier.notOtherToken && otherToken && rec.token === otherToken) return false;
  if (tier.selfEmitOrMint) {
    if (!(rec.from === ZERO_ADDRESS || (rec.from === node.target && rec.token === node.target))) return false;
  }
  if (!matchParty(rec.from, tier.from)) return false;
  if (!matchNotParty(rec.from, tier.notFrom)) return false;
  if (!matchParty(rec.to, tier.to)) return false;
  if (!matchNotParty(rec.to, tier.notTo)) return false;
  if (tier.amount !== undefined && !close(rec.amount, tier.amount, tier.tolerance ?? 0n)) return false;
  if (tier.maxAmount !== undefined && rec.amount > tier.maxAmount) return false;
  if (tier.minAmount !== undefined && rec.amount < tier.minAmount) return false;
  return true;
}

function parseTransferCall(frame) {
  if (!frame.valid || frame.kind !== 'call' || typeof frame.input !== 'string') return null;
  if (frame.selector === '0xa9059cbb' && frame.input.length === 10 + 2 * 64) {
    const to = abiAddr(argWord(frame.input, 0));
    const amount = uint(argWord(frame.input, 1));
    if (!to || amount === undefined) return null;
    return { from: frame.sender, to, amount };
  }
  if (frame.selector === '0x23b872dd' && frame.input.length === 10 + 3 * 64) {
    const from = abiAddr(argWord(frame.input, 0));
    const to = abiAddr(argWord(frame.input, 1));
    const amount = uint(argWord(frame.input, 2));
    if (!from || !to || amount === undefined) return null;
    return { from, to, amount };
  }
  return null;
}

function checkNativeEthOut(node, outSpec, inToken, ctx) {
  const amt = outSpec.amount;
  const tol = outSpec.tolerance ?? 0n;
  const mode = outSpec.ethOutMode ?? 'uniqueChildExact';
  if (mode === 'implicit') return true;
  if (mode === 'childToSenderExact') {
    const hits = (node.children ?? []).filter(
      ch => ch.valid && ch.kind === 'call' && ch.sender === node.target && ch.target === node.sender && parseVal(ch.value) === amt,
    );
    return hits.length === 1;
  }
  if (mode === 'uniqueChildExact') {
    const hits = (node.children ?? []).filter(
      ch =>
        ch.valid &&
        ch.kind === 'call' &&
        ch.sender === node.target &&
        ch.target !== node.target &&
        ch.target !== ZERO_ADDRESS &&
        (!outSpec.ethExcludeWeth || ch.target !== WETH_ADDRESS) &&
        parseVal(ch.value) === amt,
    );
    return hits.length === 1;
  }
  if (mode === 'descendantExact') {
    return ctx.nodes.some(
      ch =>
        ch.valid &&
        ch.kind === 'call' &&
        isSubPath(node.path, ch.path) &&
        ch.sender === node.target &&
        ch.target !== node.target &&
        ch.target !== ZERO_ADDRESS &&
        (!outSpec.ethExcludeWeth || ch.target !== WETH_ADDRESS) &&
        parseVal(ch.value) === amt,
    );
  }
  if (mode === 'descendantGte') {
    if (parseVal(node.value) !== 0n && inToken !== ZERO_ADDRESS) return false;
    return ctx.nodes.some(
      ch =>
        ch.valid &&
        ch.kind === 'call' &&
        isSubPath(node.path, ch.path) &&
        ch.sender === node.target &&
        ch.target !== node.target &&
        parseVal(ch.value) + tol >= amt,
    );
  }
  return false;
}

function matchFeeOnTransferOut(node, outSpec, allParsed, ev, prevEvIdx, maxIdx, ctx) {
  const outAmount = outSpec.amount;
  if (!outAmount || outAmount <= 0n) return null;
  const outCalls = (node.children ?? []).filter(ch => {
    if (!ch.valid || ch.kind !== 'call' || ch.selector !== '0xa9059cbb' || ch.sender !== node.target) return false;
    if (outSpec.token && ch.target !== outSpec.token) return false;
    if (outSpec.notTokens && outSpec.notTokens.includes(ch.target)) return false;
    const p = parseTransferCall(ch);
    return !!p && p.to !== ZERO_ADDRESS && p.to !== node.target && p.amount === outAmount;
  });
  const matches = [];
  for (const outCall of outCalls) {
    const p = parseTransferCall(outCall);
    const recipient = p.to;
    const group = [];
    let ambiguousOwner = false;
    for (const rec of allParsed) {
      if (rec.token !== outCall.target || rec.from !== node.target || rec.to === node.target) continue;
      if (outSpec.afterPrevEvent && rec.log.idx <= prevEvIdx) continue;
      if (outSpec.beforeEvent && ev && rec.log.idx >= ev.idx) continue;
      if (maxIdx !== undefined && rec.log.idx >= maxIdx) continue;
      const os = ctx.owners?.get(rec.log);
      if (!os) continue;
      const subOwners = [];
      for (const o of os) {
        if (isSubPath(outCall.path, o.path)) subOwners.push(o);
      }
      if (subOwners.length === 0) continue;
      for (const o of os) {
        if (
          !isSubPath(outCall.path, o.path) &&
          o.valid &&
          o.kind === 'call' &&
          o.selector === '0xa9059cbb' &&
          o.sender === node.target &&
          o.target === outCall.target
        ) {
          ambiguousOwner = true;
          break;
        }
      }
      if (ambiguousOwner) break;
      const preferredOwner = os.has(outCall) ? outCall : subOwners[0];
      group.push({ ...rec, owner: preferredOwner });
    }
    if (ambiguousOwner || group.length < 2) continue;
    const sum = group.reduce((acc, g) => acc + g.amount, 0n);
    if (sum !== outAmount) continue;
    const recLegs = group.filter(g => g.to === recipient && g.to !== ZERO_ADDRESS);
    if (recLegs.length === 0) continue;
    const received = recLegs.reduce((acc, g) => acc + g.amount, 0n);
    if (received <= 0n || received >= outAmount) continue;
    const claims = new Map(group.map(g => [g.log, g.owner]));
    if (ev) claims.set(ev, node);
    if (!ctx.model.canPlace(claims)) continue;
    matches.push({
      token: outCall.target,
      logs: group.map(g => g.log),
      poolOut: outAmount,
      receivedOut: received,
      from: node.target,
      to: recipient,
    });
  }
  return matches.length === 1 ? matches[0] : null;
}

function refineFeeOnTransferPayerIn(node, inHit, allParsed, ev, ctx) {
  const os = ctx.owners?.get(inHit.log);
  if (!os) return inHit.amount;
  const inCalls = [];
  for (const o of os) {
    if (o.target !== inHit.token) continue;
    const p = parseTransferCall(o);
    if (p && p.from === inHit.from && p.to === node.target && p.amount >= inHit.amount) {
      inCalls.push({ frame: o, gross: p.amount });
    }
  }
  if (inCalls.length !== 1 || inCalls[0].gross === inHit.amount) return inHit.amount;
  const { frame: inCall, gross } = inCalls[0];
  const group = [];
  for (const rec of allParsed) {
    if (rec.token !== inHit.token || rec.from !== inHit.from) continue;
    if (ev && rec.log.idx >= ev.idx) continue;
    const recOwners = ctx.owners?.get(rec.log);
    if (!recOwners) continue;
    const subOwners = [];
    for (const o of recOwners) {
      if (isSubPath(inCall.path, o.path)) subOwners.push(o);
    }
    if (subOwners.length === 0) continue;
    group.push({ ...rec, owner: recOwners.has(inCall) ? inCall : subOwners[0] });
  }
  if (group.length < 2) return inHit.amount;
  const sum = group.reduce((acc, g) => acc + g.amount, 0n);
  if (sum !== gross) return inHit.amount;
  const claims = new Map(group.map(g => [g.log, g.owner]));
  if (ev) claims.set(ev, node);
  if (!ctx.model.canPlace(claims)) return inHit.amount;
  return gross;
}

function matchFeeOnTransferSubtreeIn(node, inSpec, allParsed, ev, prevEvIdx, maxIdx, ctx) {
  const grossIn = inSpec.amount;
  if (!grossIn || grossIn <= 0n) return null;
  const poolIns = [];
  const otherSub = [];
  for (const rec of allParsed) {
    if (!hasSubOwner(ctx, node, rec.log)) continue;
    if (inSpec.afterPrevEvent && rec.log.idx <= prevEvIdx) continue;
    if (inSpec.beforeEvent && ev && rec.log.idx >= ev.idx) continue;
    if (maxIdx !== undefined && rec.log.idx >= maxIdx) continue;
    if (inSpec.token && rec.token !== inSpec.token) continue;
    if (inSpec.notTokens && inSpec.notTokens.includes(rec.token)) continue;
    if (rec.to === node.target) {
      if (!matchParty(rec.from, inSpec.from) || !matchNotParty(rec.from, inSpec.notFrom)) continue;
      if (rec.amount < grossIn) poolIns.push(rec);
    } else {
      otherSub.push(rec);
    }
  }
  if (poolIns.length !== 1) return null;
  const p = poolIns[0];
  const rem = grossIn - p.amount;
  const fees = otherSub.filter(t => t.token === p.token && t.from === p.from);
  if (fees.length === 0) return null;
  const feeSum = fees.reduce((acc, f) => acc + f.amount, 0n);
  if (feeSum !== rem) return null;
  return {
    token: p.token,
    logs: [p.log],
    venueIn: p.amount,
    payerIn: grossIn,
    from: p.from,
    to: p.to,
  };
}

function resolveLeg(isInput, legSpec, node, allParsed, ev, prevEvIdx, boundIdx, otherToken, ctx) {
  const val = parseVal(node.value);
  if (isInput && legSpec.mode === 'nativeOnly') {
    if (val !== legSpec.amount) return null;
    return { token: ZERO_ADDRESS, logs: [], venueIn: val, payerIn: val, from: node.sender, to: node.target };
  }
  if (!isInput && legSpec.mode === 'nativeOnly') {
    if (!checkNativeEthOut(node, legSpec, otherToken, ctx)) return null;
    const outAmt = legSpec.ethImplicitAmount ?? legSpec.amount;
    return { token: ZERO_ADDRESS, logs: [], poolOut: outAmt, receivedOut: outAmt, from: node.target, to: node.sender };
  }
  if (legSpec.token === ZERO_ADDRESS) {
    if (isInput) {
      if (val !== legSpec.amount) return null;
      return { token: ZERO_ADDRESS, logs: [], venueIn: val, payerIn: val, from: node.sender, to: node.target };
    }
    if (!checkNativeEthOut(node, legSpec, otherToken, ctx)) return null;
    const outAmt = legSpec.ethImplicitAmount ?? legSpec.amount;
    return { token: ZERO_ADDRESS, logs: [], poolOut: outAmt, receivedOut: outAmt, from: node.target, to: node.sender };
  }

  const scope = legSpec.scope ?? 'subtree';
  const tiers = legSpec.tiers ?? [legSpec];
  const ignoreWethOnNativeIn = isInput && legSpec.allowWethWrap && legSpec.amount !== undefined && val === legSpec.amount;
  const ignoreWethMintToTarget = !isInput && legSpec.allowWethWrap && legSpec.nativeInAmount !== undefined && val === legSpec.nativeInAmount;

  let chosen = null;
  let matchedTierCount = 0;
  for (const tier of tiers) {
    const tierScope = tier.scope ?? scope;
    const candidates = [];
    for (const rec of allParsed) {
      if (tier.forbidZeroEmitter !== false && rec.token === ZERO_ADDRESS) continue;
      if (ignoreWethOnNativeIn && rec.token === WETH_ADDRESS) continue;
      if (ignoreWethMintToTarget && rec.token === WETH_ADDRESS && rec.to === node.target) continue;
      if (legSpec.afterPrevEvent && rec.log.idx <= prevEvIdx) continue;
      if (legSpec.beforeEvent && ev && rec.log.idx >= ev.idx) continue;
      if (legSpec.afterEvent && ev && rec.log.idx <= ev.idx) continue;
      if (boundIdx !== undefined && rec.log.idx >= boundIdx) continue;

      let scoped = null;
      if (tierScope === 'subtree') {
        if (!hasSubOwner(ctx, node, rec.log)) continue;
      } else if (tierScope === 'sameSelectorExclusive') {
        scoped = scopeSameSelector(ctx, node, rec.log);
        if (!scoped) continue;
      }
      if (!matchTier(tier, rec, node, otherToken)) continue;
      candidates.push(scoped ? { ...rec, scoped } : rec);
    }
    if (candidates.length === 0) continue;
    matchedTierCount++;
    if (legSpec.exclusiveTiers && matchedTierCount > 1) return null;
    if (chosen) continue;
    if (tierScope === 'sameSelectorExclusive') {
      const picked = pickSameSelectorScoped(candidates.map(c => ({ ...c.scoped, rec: c })));
      if (!picked) return null;
      chosen = { ...picked.rec, subOwners: picked.sub };
      if (!legSpec.exclusiveTiers) break;
      continue;
    }
    const pickMode = tier.pick ?? legSpec.pick ?? 'unique';
    if (pickMode === 'first') {
      chosen = candidates[0];
    } else if (pickMode === 'last') {
      chosen = candidates[candidates.length - 1];
    } else if (pickMode === 'subtreeElseLast') {
      const subHits = candidates.filter(c => hasSubOwner(ctx, node, c.log));
      chosen = subHits.length === 1 ? subHits[0] : candidates[candidates.length - 1];
    } else if (pickMode === 'narrowExactMax') {
      if (candidates.length === 1) {
        chosen = candidates[0];
      } else if (tier.maxAmount !== undefined) {
        const exact = candidates.filter(c => c.amount === tier.maxAmount);
        if (exact.length === 1) chosen = exact[0];
        else return null;
      } else {
        return null;
      }
    } else {
      if (candidates.length !== 1) return null;
      chosen = candidates[0];
    }
    if (!legSpec.exclusiveTiers) break;
  }

  if (isInput) {
    if (legSpec.allowNativeEth) {
      if (val > 0n) {
        if (chosen || val !== legSpec.amount || legSpec.nativeFlagOk === false) return null;
        return { token: ZERO_ADDRESS, logs: [], venueIn: val, payerIn: val, from: node.sender, to: node.target };
      }
    }
    if (!chosen && legSpec.allowFeeOnTransferSum) {
      return matchFeeOnTransferSubtreeIn(node, legSpec, allParsed, ev, prevEvIdx, boundIdx, ctx);
    }
    if (!chosen) return null;
    const payerIn = legSpec.allowFeeOnTransferSum
      ? refineFeeOnTransferPayerIn(node, chosen, allParsed, ev, ctx)
      : chosen.amount;
    return {
      token: chosen.token,
      logs: [chosen.log],
      venueIn: chosen.amount,
      payerIn,
      from: chosen.from,
      to: chosen.to,
      subOwners: chosen.subOwners,
    };
  }

  if (!chosen && legSpec.allowFeeOnTransferSum) {
    const fotOut = matchFeeOnTransferOut(node, legSpec, allParsed, ev, prevEvIdx, boundIdx, ctx);
    if (fotOut) return fotOut;
  }
  if (!chosen && legSpec.allowNativeEth && otherToken !== ZERO_ADDRESS) {
    if (!checkNativeEthOut(node, legSpec, otherToken, ctx)) return null;
    const outAmt = legSpec.ethImplicitAmount ?? legSpec.amount;
    return { token: ZERO_ADDRESS, logs: [], poolOut: outAmt, receivedOut: outAmt, from: node.target, to: node.sender };
  }
  if (!chosen) return null;
  return {
    token: chosen.token,
    logs: [chosen.log],
    poolOut: chosen.amount,
    receivedOut: chosen.amount,
    from: chosen.from,
    to: chosen.to,
    subOwners: chosen.subOwners,
  };
}

export function matchSettlement(node, spec, ctx) {
  const transferTopic = spec.transferTopic ?? TRANSFER_TOPIC;
  const ev = spec.event ?? null;
  let prevEvIdx = -1;
  if (spec.afterPrevEvent && ev) {
    for (const l of ctx.byTopic.get(ev.topics[0]) ?? []) {
      if (l.emitter !== node.target || l.idx >= ev.idx) continue;
      if (spec.prevEventTopicCount !== undefined && l.topics.length !== spec.prevEventTopicCount) continue;
      if (spec.prevEventDataLength !== undefined && l.data?.length !== spec.prevEventDataLength) continue;
      if (l.idx > prevEvIdx) prevEvIdx = l.idx;
    }
  }

  const allParsed = [];
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (l.topics.length !== 3 || l.data?.length !== 66) continue;
    const from = topicAddr(l.topics[1]);
    const to = topicAddr(l.topics[2]);
    const amount = uint(word(l.data, 0));
    if (!from || !to || from === to || !amount) continue;
    allParsed.push({ log: l, token: l.emitter, from, to, amount });
  }

  let inRes;
  let outRes;
  if (spec.resolveOrder === 'outFirst') {
    outRes = resolveLeg(false, spec.out, node, allParsed, ev, prevEvIdx, undefined, undefined, ctx);
    if (!outRes) return null;
    const outFirstIdx = outRes.logs.length > 0 ? outRes.logs[0].idx : undefined;
    const inBound = spec.in.beforeOut ? outFirstIdx : undefined;
    inRes = resolveLeg(true, spec.in, node, allParsed, ev, prevEvIdx, inBound, outRes.token, ctx);
    if (!inRes) return null;
  } else {
    inRes = resolveLeg(true, spec.in, node, allParsed, ev, prevEvIdx, undefined, undefined, ctx);
    if (!inRes) return null;
    outRes = resolveLeg(false, spec.out, node, allParsed, ev, prevEvIdx, undefined, inRes.token, ctx);
    if (!outRes) return null;
  }

  if (inRes.token === outRes.token) return null;
  if (
    spec.forbidEthWethPair &&
    ((inRes.token === ZERO_ADDRESS && outRes.token === WETH_ADDRESS) ||
      (outRes.token === ZERO_ADDRESS && inRes.token === WETH_ADDRESS))
  ) {
    return null;
  }

  const inLast = inRes.logs.length > 0 ? inRes.logs[inRes.logs.length - 1].idx : undefined;
  const outFirst = outRes.logs.length > 0 ? outRes.logs[0].idx : undefined;
  const outLast = outRes.logs.length > 0 ? outRes.logs[outRes.logs.length - 1].idx : undefined;

  if (inLast !== undefined && outFirst !== undefined) {
    const outIdxSet = new Set(outRes.logs.map(l => l.idx));
    if (inRes.logs.some(l => outIdxSet.has(l.idx))) return null;
  }
  if (spec.order === 'inBeforeOutBeforeEvent') {
    if (inLast !== undefined && outFirst !== undefined && inLast >= outFirst) return null;
    if (ev && inLast !== undefined && inLast >= ev.idx) return null;
    if (ev && outLast !== undefined && outLast >= ev.idx) return null;
  } else if (spec.order === 'transfersBeforeEvent') {
    if (ev && inLast !== undefined && inLast >= ev.idx) return null;
    if (ev && outLast !== undefined && outLast >= ev.idx) return null;
  } else if (spec.order === 'inBeforeOut') {
    if (inLast !== undefined && outFirst !== undefined && inLast >= outFirst) return null;
  } else if (spec.order === 'outBeforeInBeforeEvent') {
    const inFirst = inRes.logs.length > 0 ? inRes.logs[0].idx : undefined;
    if (outLast !== undefined && inFirst !== undefined && outLast >= inFirst) return null;
    if (ev && inLast !== undefined && inLast >= ev.idx) return null;
    if (ev && outLast !== undefined && outLast >= ev.idx) return null;
  }

  if (inRes.subOwners && outRes.subOwners) {
    let placed = false;
    for (const io of inRes.subOwners) {
      for (const oo of outRes.subOwners) {
        if (ctx.model.canPlace(new Map([[inRes.logs[0], io], [outRes.logs[0], oo]]))) {
          placed = true;
          break;
        }
      }
      if (placed) break;
    }
    if (!placed) return null;
  } else if (spec.in.placeOnTokenOwner || spec.in.placeOnNode || spec.out.placeOnTokenOwner || spec.out.placeOnNode) {
    const inLog = inRes.logs[0];
    const outLog = outRes.logs[0];
    const inOwners = spec.in.placeOnTokenOwner
      ? [...(ctx.owners?.get(inLog) ?? [])].filter(o => o.target === inRes.token && isSubPath(node.path, o.path))
      : spec.in.placeOnNode
        ? [node]
        : [null];
    const outOwners = spec.out.placeOnTokenOwner
      ? [...(ctx.owners?.get(outLog) ?? [])].filter(o => o.target === outRes.token && isSubPath(node.path, o.path))
      : spec.out.placeOnNode
        ? [node]
        : [null];
    if (inOwners.length === 0 || outOwners.length === 0) return null;
    let ok = false;
    for (const io of inOwners) {
      for (const oo of outOwners) {
        const claims = new Map();
        if (io && inLog) claims.set(inLog, io);
        if (oo && outLog) claims.set(outLog, oo);
        if (ev) claims.set(ev, node);
        if (ctx.model.canPlace(claims)) {
          ok = true;
          break;
        }
      }
      if (ok) break;
    }
    if (!ok) return null;
  }

  const ids = [];
  const roles = [];
  for (const l of inRes.logs) {
    ids.push(l.idx);
    roles.push('in');
  }
  const omitDelegatedOut =
    spec.omitOutReceiptWhenNotFromTargetOrZero &&
    outRes.logs.length === 1 &&
    outRes.from !== node.target &&
    outRes.from !== ZERO_ADDRESS;
  if (!omitDelegatedOut) {
    for (const l of outRes.logs) {
      ids.push(l.idx);
      roles.push('out');
    }
  }
  if (ev) {
    ids.push(ev.idx);
    roles.push('event');
  }

  return {
    tokenIn: inRes.token,
    tokenOut: outRes.token,
    receiptIndices: ids.join(','),
    receiptRoles: roles,
    amountVenueInRaw: String(inRes.venueIn),
    amountPayerInRaw: String(inRes.payerIn),
    amountPoolOutRaw: String(outRes.poolOut),
    amountReceivedOutRaw: String(outRes.receivedOut),
  };
}
