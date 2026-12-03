// Compound V3 Comet base supply(address asset, uint256 amount) receipt conversion: baseToken -> Comet cToken.
const selector = '0xf2b9fdb8';
const supplyTopic = '0xd1cf3d156d5f8f0d50f6c122ed609cec09d35c9b9fb3fff6ea0959134dae424e';
const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const zero = '0x0000000000000000000000000000000000000000';
const word = (d, i) => d?.slice(2 + i * 64, 2 + (i + 1) * 64);
const argWord = (d, i) => d?.slice(10 + i * 64, 10 + (i + 1) * 64);
const uint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt('0x' + w) : undefined);
const addr = w => (typeof w === 'string' && /^0{24}[a-f0-9]{40}$/.test(w) ? '0x' + w.slice(24) : null);
const topicAddr = t => (typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t) ? addr(t.slice(2)) : null);
const isUnder = (n, o) => o === n || (n.path === '' ? o.path !== '' : o.path.startsWith(n.path + ','));
const inSubtree = (ctx, n, l) => {
  const os = l && ctx.owners?.get(l);
  if (!os) return false;
  for (const o of os) if (isUnder(n, o)) return true;
  return false;
};

export function discover(n, _c, ctx) {
  if (n.kind !== 'call' || n.selector !== selector || typeof n.input !== 'string' || n.input.length < 10 + 2 * 64) return;
  const asset = addr(argWord(n.input, 0));
  const amt = uint(argWord(n.input, 1));
  if (!asset || asset === zero || asset === n.target || !amt) return;
  const ev = ctx.uniqueLog(n, supplyTopic, (f, l) =>
    f === n && l.emitter === n.target && l.topics.length === 3 && l.data?.length === 66 &&
    topicAddr(l.topics[2]) === n.sender && uint(word(l.data, 0)) === amt
  );
  if (!ev) return;
  const ins = [], mints = [];
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (!inSubtree(ctx, n, l) || l.topics.length !== 3 || l.data?.length !== 66) continue;
    const from = topicAddr(l.topics[1]), to = topicAddr(l.topics[2]), v = uint(word(l.data, 0));
    if (!from || !to || from === to || !v) continue;
    if (l.idx < ev.idx && l.emitter === asset && to === n.target && v === amt) ins.push(l);
    if (l.idx > ev.idx && l.emitter === n.target && from === zero && to === n.sender && (v > amt ? v - amt : amt - v) <= 2n) mints.push({ l, v });
  }
  if (ins.length !== 1 || mints.length !== 1) return;
  const inOk = [...(ctx.owners?.get(ins[0]) ?? [])].some(o =>
    o.target === asset && isUnder(n, o) && ctx.model.canPlace(new Map([[ins[0], o], [mints[0].l, n], [ev, n]]))
  );
  if (!inOk) return;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: null,
    innerSwapPath: null,
    tokenIn: asset,
    tokenOut: n.target,
    receiptIndices: [ins[0].idx, mints[0].l.idx, ev.idx].join(','),
    receiptRoles: ['in', 'out', 'event'],
    evidence: 'comet-base-supply',
    amountVenueInRaw: String(amt),
    amountPayerInRaw: String(amt),
    amountPoolOutRaw: String(mints[0].v),
    amountReceivedOutRaw: String(mints[0].v),
  };
}
