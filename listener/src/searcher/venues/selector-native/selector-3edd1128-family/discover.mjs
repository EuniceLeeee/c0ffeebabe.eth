
// Silo V1 deposit(address _asset, uint256 _amount, bool _collateralOnly): asset -> sToken (collateralToken or collateralOnlyToken).
const selector = '0x3edd1128';
const depositTopic = '0xdd160bb401ec5b5e5ca443d41e8e7182f3fe72d70a04b9c0ba844483d212bcb5';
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
  if (n.kind !== 'call' || n.selector !== selector || typeof n.input !== 'string' || n.input.length < 10 + 3 * 64) return;
  const assetArg = addr(argWord(n.input, 0));
  const amtArg = uint(argWord(n.input, 1));
  const colOnlyArg = uint(argWord(n.input, 2));
  if (!assetArg || assetArg === zero || assetArg === n.target || !amtArg || (colOnlyArg !== 0n && colOnlyArg !== 1n)) return;
  const depositor = n.sender;
  if (!depositor || depositor === zero) return;
  const ev = ctx.uniqueLog(n, depositTopic, (f, l) =>
    f === n && l.emitter === n.target && l.topics.length === 3 && l.data?.length === 2 + 2 * 64 &&
    topicAddr(l.topics[1]) === assetArg && topicAddr(l.topics[2]) === depositor &&
    uint(word(l.data, 0)) === amtArg && uint(word(l.data, 1)) === colOnlyArg
  );
  if (!ev) return;
  const ins = [], mints = [];
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (!inSubtree(ctx, n, l) || l.idx >= ev.idx || l.topics.length !== 3 || l.data?.length !== 66) continue;
    const from = topicAddr(l.topics[1]), to = topicAddr(l.topics[2]), v = uint(word(l.data, 0));
    if (!from || !to || from === to || !v) continue;
    if (l.emitter === assetArg && to === n.target && v === amtArg) ins.push(l);
    if (l.emitter !== assetArg && l.emitter !== n.target && from === zero && to === depositor) mints.push({ l, v });
  }
  if (ins.length !== 1 || mints.length !== 1) return;
  const inOk = [...(ctx.owners?.get(ins[0]) ?? [])].some(o =>
    o.target === assetArg && isUnder(n, o) && ctx.model.canPlace(new Map([[ins[0], o], [ev, n]]))
  );
  if (!inOk) return;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: null,
    innerSwapPath: null,
    tokenIn: assetArg,
    tokenOut: mints[0].l.emitter,
    receiptIndices: [ins[0].idx, mints[0].l.idx, ev.idx].join(','),
    receiptRoles: ['in', 'out', 'event'],
    evidence: colOnlyArg === 1n ? 'silo-v1-deposit-collateral-only' : 'silo-v1-deposit-collateral',
    amountVenueInRaw: String(amtArg),
    amountPayerInRaw: String(amtArg),
    amountPoolOutRaw: String(mints[0].v),
    amountReceivedOutRaw: String(mints[0].v),
  };
}
