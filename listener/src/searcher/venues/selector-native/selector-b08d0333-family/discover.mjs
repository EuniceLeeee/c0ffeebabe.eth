// Peapods Finance single-asset DecentralizedIndex bond(address _token, uint256 _amount, uint256 _amountMintMin).
// Emits Bond(address indexed wallet, address indexed token, uint256 amountTokensBonded, uint256 amountTokensMinted)
// where amountTokensMinted is gross before bond fee; net shares minted to caller come from Transfer(0x0 -> sender).
// Underlying transferFrom(sender -> target) executes after Bond and may pull <= _amount (1-wei rounding dust on v2).
const selector = '0xb08d0333';
const bondTopic = '0xad49529616fd9fe4b34e00ac3f98d5cc3531e1232a95f249113b23fdf13c7e85';
const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const zero = '0x0000000000000000000000000000000000000000';
const word = (d, i) => d?.slice(2 + i * 64, 2 + (i + 1) * 64);
const argWord = (d, i) => d?.slice(10 + i * 64, 10 + (i + 1) * 64);
const uint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt('0x' + w) : undefined);
const addr = w => (typeof w === 'string' && /^0{24}[0-9a-f]{40}$/.test(w) ? '0x' + w.slice(24) : null);
const topicAddr = t => (typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t) ? addr(t.slice(2)) : null);
const isSub = (p, c) => c === p || (p === '' ? c !== '' : c.startsWith(p + ','));
const inSubtree = (ctx, n, l) => {
  if (!ctx.owners) return true;
  const os = ctx.owners.get(l);
  if (!os) return false;
  for (const o of os) if (isSub(n.path, o.path)) return true;
  return false;
};

export function discover(n, _c, ctx) {
  if (n.kind !== 'call' || n.selector !== selector || typeof n.input !== 'string' || n.input.length !== 10 + 3 * 64) return;
  const sender = n.sender;
  const target = n.target;
  if (!sender || sender === zero || !target || target === zero || sender === target) return;
  const tokIn = addr(argWord(n.input, 0));
  const amtIn = uint(argWord(n.input, 1));
  const minMint = uint(argWord(n.input, 2));
  if (!tokIn || tokIn === zero || tokIn === target || !amtIn || minMint === undefined) return;

  const bonds = [];
  for (const l of ctx.byTopic.get(bondTopic) ?? []) {
    if (!inSubtree(ctx, n, l) || l.emitter !== target) continue;
    if (l.topics.length !== 3 || l.data?.length !== 2 + 2 * 64) continue;
    if (topicAddr(l.topics[1]) !== sender || topicAddr(l.topics[2]) !== tokIn) continue;
    const bonded = uint(word(l.data, 0));
    const grossMint = uint(word(l.data, 1));
    if (bonded !== amtIn || !grossMint) continue;
    bonds.push({ log: l, grossMint });
  }
  if (bonds.length !== 1) return;
  const bond = bonds[0];

  const ins = [];
  const outs = [];
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (!inSubtree(ctx, n, l) || l.topics.length !== 3 || l.data?.length !== 66) continue;
    // Reject multi-asset pods or internal swap routes touching any third token.
    if (l.emitter !== tokIn && l.emitter !== target) return;
    const from = topicAddr(l.topics[1]);
    const to = topicAddr(l.topics[2]);
    const v = uint(word(l.data, 0));
    if (!from || !to || from === to || !v) continue;
    if (l.emitter === tokIn) {
      if (from === sender && to === target && v <= amtIn) ins.push({ log: l, v });
      else return;
    } else if (l.emitter === target && from === zero && to === sender && v <= bond.grossMint) {
      outs.push({ log: l, v });
    }
  }
  if (ins.length !== 1 || outs.length !== 1) return;

  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: target,
    poolAddress: target,
    poolId: null,
    innerSwapPath: null,
    tokenIn: tokIn,
    tokenOut: target,
    receiptIndices: [ins[0].log.idx, outs[0].log.idx, bond.log.idx].join(','),
    receiptRoles: ['in', 'out', 'event'],
    evidence: 'peapods-bond',
    amountVenueInRaw: String(ins[0].v),
    amountPayerInRaw: String(ins[0].v),
    amountPoolOutRaw: String(outs[0].v),
    amountReceivedOutRaw: String(outs[0].v),
  };
}
