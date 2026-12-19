// Peapods Finance single-asset DecentralizedIndex debond(uint256 _amount, address[] _tokens, uint8[] _percentages).
// Emits Debond(address indexed wallet, uint256 amountDebond); underlying Transfer(target -> sender) occurs after Debond.
// Requires empty _tokens and _percentages arrays and exactly one non-pod ERC-20 transfer (single-asset pod).
const selector = '0xee9c79da';
const debondTopic = '0xe4bf69c2fff7ace5eed72842e9abf52af2218a3a78cb83d7824f999dbfd75e71';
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
  if (n.kind !== 'call' || n.selector !== selector || typeof n.input !== 'string') return;
  const bodyLen = n.input.length - 10;
  if (bodyLen < 5 * 64 || bodyLen % 64 !== 0) return;
  const sender = n.sender;
  const target = n.target;
  if (!sender || sender === zero || !target || target === zero || sender === target) return;

  const amtIn = uint(argWord(n.input, 0));
  const off1 = uint(argWord(n.input, 1));
  const off2 = uint(argWord(n.input, 2));
  if (!amtIn || off1 === undefined || off2 === undefined) return;
  if (off1 % 32n !== 0n || off2 % 32n !== 0n) return;
  const totalWords = BigInt(bodyLen / 64);
  const idx1 = off1 / 32n;
  const idx2 = off2 / 32n;
  if (idx1 < 3n || idx1 >= totalWords || idx2 < 3n || idx2 >= totalWords) return;
  if (uint(argWord(n.input, Number(idx1))) !== 0n || uint(argWord(n.input, Number(idx2))) !== 0n) return;

  const debonds = [];
  for (const l of ctx.byTopic.get(debondTopic) ?? []) {
    if (!inSubtree(ctx, n, l) || l.emitter !== target) continue;
    if (l.topics.length !== 2 || l.data?.length !== 66) continue;
    if (topicAddr(l.topics[1]) !== sender) continue;
    if (uint(word(l.data, 0)) !== amtIn) continue;
    debonds.push(l);
  }
  if (debonds.length !== 1) return;
  const debond = debonds[0];

  const ins = [];
  const otherTransfers = [];
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (!inSubtree(ctx, n, l) || l.topics.length !== 3 || l.data?.length !== 66) continue;
    const from = topicAddr(l.topics[1]);
    const to = topicAddr(l.topics[2]);
    const v = uint(word(l.data, 0));
    if (!from || !to || from === to || !v) continue;
    if (l.emitter === target) {
      if (from === sender && (to === target || to === zero) && v === amtIn) ins.push({ log: l, v });
    } else {
      otherTransfers.push({ log: l, token: l.emitter, from, to, v });
    }
  }
  if (ins.length !== 1 || otherTransfers.length !== 1) return;
  const out = otherTransfers[0];
  if (!out.token || out.token === zero || out.from !== target || out.to !== sender || out.v <= 0n) return;

  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: target,
    poolAddress: target,
    poolId: null,
    innerSwapPath: null,
    tokenIn: target,
    tokenOut: out.token,
    receiptIndices: [ins[0].log.idx, out.log.idx, debond.idx].join(','),
    receiptRoles: ['in', 'out', 'event'],
    evidence: 'peapods-debond',
    amountVenueInRaw: String(amtIn),
    amountPayerInRaw: String(amtIn),
    amountPoolOutRaw: String(out.v),
    amountReceivedOutRaw: String(out.v),
  };
}
