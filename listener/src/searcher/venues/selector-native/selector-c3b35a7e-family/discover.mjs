// Compound V3 Comet base withdrawTo(address to, address asset, uint256 amount) receipt conversion: cToken -> baseToken.
const selector = '0xc3b35a7e';
const withdrawTopic = '0x9b1bfa7fa9ee420a16e124f794c35ac9f90472acc99140eb2f6447c714cad8eb';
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
  if (n.kind !== 'call' || n.selector !== selector || typeof n.input !== 'string' || n.input.length < 10 + 3 * 64) return;
  const to = addr(argWord(n.input, 0));
  const asset = addr(argWord(n.input, 1));
  const amt = uint(argWord(n.input, 2));
  if (!to || to === zero || !asset || asset === zero || asset === n.target || !amt) return;
  const ev = ctx.uniqueLog(n, withdrawTopic, (f, l) =>
    f === n && l.emitter === n.target && l.topics.length === 3 && l.data?.length === 66 &&
    topicAddr(l.topics[1]) === n.sender && topicAddr(l.topics[2]) === to && uint(word(l.data, 0)) === amt
  );
  if (!ev) return;
  const burns = [], outs = [];
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (!inSubtree(ctx, n, l) || l.topics.length !== 3 || l.data?.length !== 66) continue;
    const src = topicAddr(l.topics[1]), dst = topicAddr(l.topics[2]), v = uint(word(l.data, 0));
    if (!src || !dst || src === dst || !v) continue;
    if (l.idx < ev.idx && l.emitter === asset && src === n.target && dst === to && v === amt) outs.push(l);
    if (l.idx > ev.idx && l.emitter === n.target && src === n.sender && dst === zero && (v > amt ? v - amt : amt - v) <= 2n) burns.push({ l, v });
  }
  if (burns.length !== 1 || outs.length !== 1) return;
  const outOk = [...(ctx.owners?.get(outs[0]) ?? [])].some(o =>
    o.target === asset && isUnder(n, o) && ctx.model.canPlace(new Map([[burns[0].l, n], [outs[0], o], [ev, n]]))
  );
  if (!outOk) return;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: null,
    innerSwapPath: null,
    tokenIn: n.target,
    tokenOut: asset,
    receiptIndices: [burns[0].l.idx, outs[0].idx, ev.idx].join(','),
    receiptRoles: ['in', 'out', 'event'],
    evidence: 'comet-base-withdraw',
    amountVenueInRaw: String(burns[0].v),
    amountPayerInRaw: String(burns[0].v),
    amountPoolOutRaw: String(amt),
    amountReceivedOutRaw: String(amt),
  };
}
