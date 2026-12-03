// Silo Finance V1 same-tx 1-to-1 deposit(0x3edd1128, false) + borrow(0x4b8a3529) on (silo, user).
const depositSelector = '0x3edd1128';
const borrowSelector = '0x4b8a3529';
const depositTopic = '0xdd160bb401ec5b5e5ca443d41e8e7182f3fe72d70a04b9c0ba844483d212bcb5';
const borrowTopic = '0x312a5e5e1079f5dda4e95dbbd0b908b291fd5b992ef22073643ab691572c5b52';
const zero = '0x0000000000000000000000000000000000000000';
const word = (d, i) => d?.slice(2 + i * 64, 2 + (i + 1) * 64);
const argWord = (d, i) => d?.slice(10 + i * 64, 10 + (i + 1) * 64);
const uint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt('0x' + w) : undefined);
const addr = w => (typeof w === 'string' && /^0{24}[a-f0-9]{40}$/.test(w) ? '0x' + w.slice(24) : null);
const topicAddr = t => (typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t) ? addr(t.slice(2)) : null);

export function discover(n, _c, ctx) {
  if (n.kind !== 'call' || n.selector !== borrowSelector || typeof n.input !== 'string' || n.input.length < 10 + 2 * 64) return;
  const debtAsset = addr(argWord(n.input, 0));
  const debtAmount = uint(argWord(n.input, 1));
  const user = n.sender;
  if (!debtAsset || debtAsset === zero || debtAsset === n.target || !debtAmount || !user || user === zero) return;
  const bLog = ctx.uniqueLog(n, borrowTopic, (f, l) =>
    f === n && l.emitter === n.target && l.topics.length === 3 && l.data?.length === 66 &&
    topicAddr(l.topics[1]) === debtAsset && topicAddr(l.topics[2]) === user && uint(word(l.data, 0)) === debtAmount
  );
  if (!bLog) return;
  const nIndex = ctx.nodes.indexOf(n);
  const deposits = [];
  for (let i = 0; i < nIndex; i++) {
    const s = ctx.nodes[i];
    if (!s.valid || s.kind !== 'call' || s.target !== n.target || s.selector !== depositSelector ||
        typeof s.input !== 'string' || s.input.length < 10 + 3 * 64) continue;
    const colAsset = addr(argWord(s.input, 0));
    const colAmount = uint(argWord(s.input, 1));
    const colOnly = uint(argWord(s.input, 2));
    if (!colAsset || colAsset === zero || colAsset === n.target || !colAmount || colOnly !== 0n || s.sender !== user) continue;
    const dLog = ctx.uniqueLog(s, depositTopic, (f, l) =>
      f === s && l.emitter === n.target && l.topics.length === 3 && l.data?.length === 2 + 2 * 64 &&
      topicAddr(l.topics[1]) === colAsset && topicAddr(l.topics[2]) === user &&
      uint(word(l.data, 0)) === colAmount && uint(word(l.data, 1)) === 0n
    );
    if (!dLog || dLog.idx >= bLog.idx) continue;
    deposits.push({ s, dLog, colAsset, colAmount });
  }
  if (deposits.length !== 1) return;
  const match = deposits[0];
  if (match.colAsset === debtAsset) return;
  if (!ctx.model.canPlace(new Map([[match.dLog, match.s], [bLog, n]]))) return;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: '0x000000000000000000000000' + match.colAsset.slice(2),
    innerSwapPath: null,
    tokenIn: match.colAsset,
    tokenOut: debtAsset,
    receiptIndices: String(bLog.idx),
    receiptRoles: ['event'],
    evidence: 'family-silo-v1-same-tx-deposit-borrow',
    amountVenueInRaw: String(match.colAmount),
    amountPayerInRaw: String(match.colAmount),
    amountPoolOutRaw: String(debtAmount),
    amountReceivedOutRaw: String(debtAmount),
  };
}
