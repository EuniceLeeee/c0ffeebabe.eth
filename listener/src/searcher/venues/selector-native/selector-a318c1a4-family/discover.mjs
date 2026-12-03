
// Fluid fToken withdraw(uint256 assets_, address receiver_, address owner_, uint256 maxSharesBurn_) -> shares_.
const selector = '0xa318c1a4';
const eventTopic0 = '0xfbde797d201c681b91056529119e0b02407c7bb96a4a2c75c01fc9667232c8db';
const zero = '0x0000000000000000000000000000000000000000';
const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const word = (d, i) => d?.slice(2 + i * 64, 2 + (i + 1) * 64);
const argWord = (d, i) => d?.slice(10 + i * 64, 10 + (i + 1) * 64);
const uint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt('0x' + w) : undefined);
const addr = w => (typeof w === 'string' && /^0{24}[a-f0-9]{40}$/.test(w) ? '0x' + w.slice(24) : null);
const topicAddr = t => (typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t) ? addr(t.slice(2)) : null);
const isUnder = (n, o) => o === n || (n.path === '' ? o.path !== '' : o.path.startsWith(n.path + ','));
const inSubtree = (ctx, n, l) => {
  if (!ctx.owners) return true;
  const os = ctx.owners.get(l);
  if (!os) return false;
  for (const o of os) if (isUnder(n, o)) return true;
  return false;
};
export function discover(n, _c, ctx) {
  if (n.kind !== 'call' || n.selector !== selector || typeof n.input !== 'string' || n.input.length < 10 + 4 * 64) return;
  const assetsArg = uint(argWord(n.input, 0));
  const receiverArg = addr(argWord(n.input, 1));
  const ownerArg = addr(argWord(n.input, 2));
  const maxBurnArg = uint(argWord(n.input, 3));
  if (!assetsArg || !receiverArg || receiverArg === zero || !ownerArg || ownerArg === zero || !maxBurnArg) return;
  const ev = ctx.uniqueLog(n, eventTopic0, (f, l) => f === n && l.emitter === n.target && l.topics.length === 4 && l.data?.length === 2 + 2 * 64);
  if (!ev) return;
  const evReceiver = topicAddr(ev.topics[2]), evOwner = topicAddr(ev.topics[3]);
  const assets = uint(word(ev.data, 0)), shares = uint(word(ev.data, 1));
  if (!assets || !shares || assets !== assetsArg || shares > maxBurnArg || evOwner !== ownerArg) return;
  const selfBurns = [], directOuts = [], recvOuts = [];
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (!inSubtree(ctx, n, l) || l.topics.length !== 3 || l.data?.length !== 66) continue;
    const from = topicAddr(l.topics[1]), to = topicAddr(l.topics[2]), v = uint(word(l.data, 0));
    if (!from || !to || from === to || !v) continue;
    if (l.emitter === n.target && from === ownerArg && to === zero && v === shares) {
      selfBurns.push({ log: l, token: n.target, amount: v });
    }
    if (l.emitter !== n.target && to !== zero && v === assets) {
      if (from === n.target && to === receiverArg) directOuts.push({ log: l, token: l.emitter, amount: v });
      else if (to === receiverArg && from !== ownerArg) recvOuts.push({ log: l, token: l.emitter, amount: v });
      else if (evReceiver && from === evReceiver && to === receiverArg) directOuts.push({ log: l, token: l.emitter, amount: v });
    }
  }
  if (selfBurns.length !== 1) return;
  const i = selfBurns[0];
  const filtDirect = directOuts.filter(x => x.token !== i.token);
  const filtRecv = recvOuts.filter(x => x.token !== i.token);
  const o = filtDirect.length === 1 ? filtDirect[0] : (filtDirect.length === 0 && filtRecv.length === 1 ? filtRecv[0] : null);
  if (!o) return;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: null,
    innerSwapPath: null,
    tokenIn: i.token,
    tokenOut: o.token,
    receiptIndices: [i.log.idx, o.log.idx, ev.idx].join(','),
    receiptRoles: ['in', 'out', 'event'],
    evidence: 'ftoken-withdraw-max-in',
    amountVenueInRaw: String(i.amount),
    amountPayerInRaw: String(i.amount),
    amountPoolOutRaw: String(o.amount),
    amountReceivedOutRaw: String(o.amount),
  };
}
