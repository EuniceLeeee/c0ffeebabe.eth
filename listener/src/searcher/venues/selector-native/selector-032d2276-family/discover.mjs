// Fluid Vault T1 operate: ordered child accounting pair on Fluid Liquidity proxy.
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

export function discover(n, c, ctx) {
  const { hex } = ctx;
  const cs = n.children.filter(x => x.kind === 'call' && x.selector === c.callSelector);
  if (cs.length !== 2 || cs[0].target !== cs[1].target || cs.some(x => x.sender !== n.target)) return undefined;
  const abiMatch = (o, l) => (o.kind === 'call' && o.selector === c.callSelector ? matchDescriptor(c, l, o, hex) : undefined);
  const logs = cs.map(x => ctx.uniqueLog(x, c.eventTopic0, abiMatch) ?? orderedRecords(c, ctx, x.target)?.get(x));
  if (!logs[0] || !logs[1] || logs[0].idx >= logs[1].idx) return undefined;
  if (!ctx.model.canPlace(new Map(logs.map((l, i) => [l, cs[i]])))) return undefined;
  for (let i = 0; i < 2; i++) {
    const l = logs[i], r = c.roles[i], v = logFieldHex(l, r.amount, hex), z = logFieldHex(l, r.zero, hex);
    const signedV = hex.sint(v);
    const zeroVal = hex.uint(z);
    if (signedV === undefined || signedV <= 0n || zeroVal !== 0n || v !== argWordHex(n, r.agreesWith, hex)) return undefined;
    if (r.recipient) {
      const recField = logFieldHex(l, r.recipient, hex);
      const recAddr = hex.abiAddr(recField);
      if (!recAddr || recAddr === hex.ZERO_ADDRESS || recField !== argWordHex(n, r.recipientArg, hex)) return undefined;
    }
  }
  const tokIn = hex.abiAddr(logFieldHex(logs[0], c.assetField, hex));
  const tokOut = hex.abiAddr(logFieldHex(logs[1], c.assetField, hex));
  if (!tokIn || !tokOut || tokIn === tokOut || tokIn === hex.ZERO_ADDRESS || tokOut === hex.ZERO_ADDRESS) return undefined;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: null,
    tokenIn: tokIn,
    tokenOut: tokOut,
    innerSwapPath: null,
    receiptIndices: [logs[0].idx, logs[1].idx].join(','),
    receiptRoles: ['event', 'event'],
    evidence: 'family-ordered-child-accounting',
  };
}
