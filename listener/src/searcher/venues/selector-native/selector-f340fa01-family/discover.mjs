// Binance wBETH native ETH staking deposit(address referral) payable.
// Emits DepositEth(address indexed sender, address indexed referral, uint256 ethAmount, uint256 wbethAmount)
// and ERC-20 mint Transfer(0x0 -> sender, wbethAmount) on the wBETH proxy contract.
const selector = '0xf340fa01';
const depositEthTopic = '0xe32c4b34261b430739ef30d727d062f9fdd6410be2080e6fd875a6015f40de83';
const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const zero = '0x0000000000000000000000000000000000000000';
const word = (d, i) => d?.slice(2 + i * 64, 2 + (i + 1) * 64);
const argWord = (d, i) => d?.slice(10 + i * 64, 10 + (i + 1) * 64);
const uint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt('0x' + w) : undefined);
const addr = w => (typeof w === 'string' && /^0{24}[0-9a-f]{40}$/.test(w) ? '0x' + w.slice(24) : null);
const topicAddr = t => (typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t) ? addr(t.slice(2)) : null);
const parseVal = v => (typeof v === 'string' && /^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v) ? BigInt(v) : 0n);
const isSub = (p, c) => c === p || (p === '' ? c !== '' : c.startsWith(p + ','));
const inSubtree = (ctx, n, l) => {
  if (!ctx.owners) return true;
  const os = ctx.owners.get(l);
  if (!os) return false;
  for (const o of os) if (isSub(n.path, o.path)) return true;
  return false;
};

export function discover(n, _c, ctx) {
  if (n.kind !== 'call' || n.selector !== selector || typeof n.input !== 'string' || n.input.length !== 10 + 64) return;
  const val = parseVal(n.value);
  if (val <= 0n) return;
  const sender = n.sender;
  const target = n.target;
  const referral = addr(argWord(n.input, 0));
  if (!sender || sender === zero || !target || target === zero || sender === target || !referral) return;

  const deposits = [];
  for (const l of ctx.byTopic.get(depositEthTopic) ?? []) {
    if (!inSubtree(ctx, n, l) || l.emitter !== target) continue;
    if (l.topics.length !== 3 || l.data?.length !== 2 + 2 * 64) continue;
    if (topicAddr(l.topics[1]) !== sender || topicAddr(l.topics[2]) !== referral) continue;
    const ethAmount = uint(word(l.data, 0));
    const wbethAmount = uint(word(l.data, 1));
    if (ethAmount !== val || !wbethAmount) continue;
    deposits.push({ log: l, wbethAmount });
  }
  if (deposits.length !== 1) return;
  const dep = deposits[0];

  const mints = [];
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (!inSubtree(ctx, n, l) || l.topics.length !== 3 || l.data?.length !== 66) continue;
    if (l.emitter !== target) return;
    const from = topicAddr(l.topics[1]);
    const to = topicAddr(l.topics[2]);
    const v = uint(word(l.data, 0));
    if (from === zero && to === sender && v === dep.wbethAmount) mints.push(l);
    else return;
  }
  if (mints.length !== 1) return;

  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: target,
    poolAddress: target,
    poolId: null,
    innerSwapPath: null,
    tokenIn: zero,
    tokenOut: target,
    receiptIndices: [mints[0].idx, dep.log.idx].join(','),
    receiptRoles: ['out', 'event'],
    evidence: 'wbeth-deposit-eth',
    amountVenueInRaw: String(val),
    amountPayerInRaw: String(val),
    amountPoolOutRaw: String(dep.wbethAmount),
    amountReceivedOutRaw: String(dep.wbethAmount),
  };
}
