// Maker PSM sellGem: ordered child transferFrom (to pocket) + transfer + SellGem event.
function argWordHex(n, k, hex) {
  if (k === 'sender' && hex.ADDR_RE.test(n.sender)) return '0x' + '0'.repeat(24) + n.sender.slice(2);
  if (typeof k === 'string' && /^arg\d+$/.test(k)) {
    const w = hex.argWord(n.input, Number(k.slice(3)));
    return w ? '0x' + w : null;
  }
  return null;
}

function logFieldHex(l, k, hex) {
  if (/^topic\d+$/.test(k)) return l.topics[Number(k.slice(5))];
  if (/^data\d+$/.test(k)) {
    const w = hex.word(l.data, Number(k.slice(4)));
    return w ? '0x' + w : null;
  }
  return null;
}

function matchDescriptor(c, l, n, hex) {
  return (
    l.emitter === n.target &&
    l.topics[0] === c.eventTopic0 &&
    l.topics.length === c.topicCount &&
    l.data?.length === 2 + 64 * c.dataWords &&
    Object.entries(c.bind).every(([lf, cf]) => {
      const a = argWordHex(n, cf, hex);
      const b = logFieldHex(l, lf, hex);
      return !!a && a === b;
    })
  );
}

function orderedRecords(c, ctx, target) {
  const { hex } = ctx;
  const calls = ctx.nodes.filter(x => x.valid && x.kind === 'call' && x.target === target && x.selector === c.callSelector);
  const records = (ctx.byTopic.get(c.eventTopic0) ?? []).filter(l => l.emitter === target);
  if (calls.length !== records.length) return undefined;
  const ops = new Set(calls);
  const bindings = new Map();
  for (let i = 0; i < calls.length; i++) {
    const op = calls[i], l = records[i], owners = ctx.owners.get(l);
    for (let p = op.parent; p; p = p.parent) if (ops.has(p)) return undefined;
    if (!owners?.has(op) || !matchDescriptor(c, l, op, hex) || Array.from(owners).some(o => !ops.has(o))) return undefined;
    bindings.set(l, op);
  }
  if (ctx.model.canPlace(bindings)) return new Map(Array.from(bindings, ([l, op]) => [op, l]));
  return undefined;
}

function isFeeTransfer(c, x) {
  return x.selector === c.inputSelector || x.selector === c.outputSelector;
}

function matchTransfer(c, n, l, hex) {
  if (n.kind !== 'call' || !isFeeTransfer(c, n)) return undefined;
  const delegated = n.selector === c.inputSelector;
  const from = delegated ? hex.abiAddr(argWordHex(n, 'arg0', hex)) : n.sender;
  const to = hex.abiAddr(argWordHex(n, delegated ? 'arg1' : 'arg0', hex));
  const amount = argWordHex(n, delegated ? 'arg2' : 'arg1', hex);
  const amtVal = hex.uint(amount);
  return (
    !!from &&
    !!to &&
    from !== hex.ZERO_ADDRESS &&
    to !== hex.ZERO_ADDRESS &&
    from !== to &&
    amtVal !== undefined &&
    amtVal > 0n &&
    l.emitter === n.target &&
    l.topics.length === 3 &&
    l.topics[0] === c.transferTopic &&
    hex.topicAddr(l.topics[1]) === from &&
    hex.topicAddr(l.topics[2]) === to &&
    l.data === amount
  );
}

function tokenRecords(c, ctx, target) {
  const a = c.approval;
  if (!a) return undefined;
  const { hex } = ctx;
  const records = [...(ctx.byTopic.get(c.transferTopic) ?? []), ...(ctx.byTopic.get(a.eventTopic0) ?? [])]
    .filter(l => l.emitter === target)
    .sort((x, y) => x.idx - y.idx);
  const calls = ctx.nodes.filter(
    n => n.valid && n.kind === 'call' && n.target === target && (n.selector === a.callSelector || isFeeTransfer(c, n)),
  );
  if (records.length !== calls.length) return undefined;
  const known = new Set(calls);
  const bindings = new Map();
  for (let j = 0; j < calls.length; j++) {
    const n = calls[j], l = records[j], owners = ctx.owners.get(l);
    if (!owners?.has(n) || Array.from(owners).some(o => !known.has(o))) return undefined;
    for (let p = n.parent; p; p = p.parent) if (known.has(p)) return undefined;
    if (n.selector === a.callSelector ? !matchDescriptor(a, l, n, hex) : !matchTransfer(c, n, l, hex)) return undefined;
    bindings.set(l, n);
  }
  if (ctx.model.canPlace(bindings)) return new Map(Array.from(bindings, ([l, n]) => [n, l]));
  return undefined;
}

export function discover(n, c, ctx) {
  const { hex } = ctx;
  const cs = n.children.filter(x => x.kind === 'call' && isFeeTransfer(c, x));
  if (cs.length !== 2) return undefined;
  const [i, o] = cs;
  const recAddr = hex.abiAddr(argWordHex(n, c.recipient, hex));
  if (
    i.selector !== c.inputSelector ||
    o.selector !== c.outputSelector ||
    i.sender !== n.target ||
    o.sender !== n.target ||
    hex.abiAddr(argWordHex(i, 'arg0', hex)) !== n.sender ||
    argWordHex(i, 'arg2', hex) !== argWordHex(n, c.amountIn, hex) ||
    !recAddr ||
    recAddr === hex.ZERO_ADDRESS ||
    argWordHex(o, 'arg0', hex) !== argWordHex(n, c.recipient, hex)
  ) {
    return undefined;
  }
  const abiMatch = (oFrame, l) => (oFrame.kind === 'call' && oFrame.selector === n.selector ? matchDescriptor(c, l, oFrame, hex) : undefined);
  const proof = ctx.uniqueLog(n, c.eventTopic0, abiMatch) ?? orderedRecords({ ...c, callSelector: n.selector }, ctx, n.target)?.get(n);
  const pick = x => ctx.uniqueLog(x, c.transferTopic, (f, l) => matchTransfer(c, f, l, hex)) ?? tokenRecords(c, ctx, x.target)?.get(x);
  const src = pick(i);
  const dst = pick(o);
  if (!proof || !src || !dst || !(src.idx < dst.idx && dst.idx < proof.idx)) return undefined;
  if (!ctx.model.canPlace(new Map([[src, i], [dst, o], [proof, n]]))) return undefined;
  if (src.emitter === dst.emitter || src.emitter === hex.ZERO_ADDRESS || dst.emitter === hex.ZERO_ADDRESS) return undefined;
  const amountIn = String(BigInt(src.data));
  const amountOut = String(BigInt(dst.data));
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: null,
    tokenIn: src.emitter,
    tokenOut: dst.emitter,
    innerSwapPath: null,
    receiptIndices: [src.idx, dst.idx, proof.idx].join(','),
    receiptRoles: ['in', 'out', 'event'],
    evidence: 'family-ordered-child-transfers',
    amountVenueInRaw: amountIn,
    amountPayerInRaw: amountIn,
    amountPoolOutRaw: amountOut,
    amountReceivedOutRaw: amountOut,
  };
}
