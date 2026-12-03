// Compound V3 Comet same-tx 1-to-1 supply[col](0xf2b9fdb8|0x4232cd63) + withdraw[base](0xf3fef3a3) on (comet, account).
const supplySelector = '0xf2b9fdb8';
const supplyToSelector = '0x4232cd63';
const withdrawSelector = '0xf3fef3a3';
const supplyColTopic = '0xfa56f7b24f17183d81894d3ac2ee654e3c26388d17a28dbd9549b8114304e1f4';
const withdrawTopic = '0x9b1bfa7fa9ee420a16e124f794c35ac9f90472acc99140eb2f6447c714cad8eb';
const zero = '0x0000000000000000000000000000000000000000';
const word = (d, i) => d?.slice(2 + i * 64, 2 + (i + 1) * 64);
const argWord = (d, i) => d?.slice(10 + i * 64, 10 + (i + 1) * 64);
const uint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt('0x' + w) : undefined);
const addr = w => (typeof w === 'string' && /^0{24}[a-f0-9]{40}$/.test(w) ? '0x' + w.slice(24) : null);
const topicAddr = t => (typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t) ? addr(t.slice(2)) : null);

export function discover(n, _c, ctx) {
  if (n.kind !== 'call' || n.selector !== withdrawSelector || typeof n.input !== 'string' || n.input.length < 10 + 2 * 64) return;
  const debtAsset = addr(argWord(n.input, 0));
  const debtAmount = uint(argWord(n.input, 1));
  const account = n.sender;
  if (!debtAsset || debtAsset === zero || debtAsset === n.target || !debtAmount || !account || account === zero) return;
  const wLog = ctx.uniqueLog(n, withdrawTopic, (f, l) =>
    f === n && l.emitter === n.target && l.topics.length === 3 && l.data?.length === 66 &&
    topicAddr(l.topics[1]) === account && topicAddr(l.topics[2]) === account && uint(word(l.data, 0)) === debtAmount
  );
  if (!wLog) return;
  const nIndex = ctx.nodes.indexOf(n);
  const supplies = [];
  for (let i = 0; i < nIndex; i++) {
    const s = ctx.nodes[i];
    if (!s.valid || s.kind !== 'call' || s.target !== n.target || typeof s.input !== 'string') continue;
    let colAsset = null, colAmount = null, dst = null;
    if (s.selector === supplySelector && s.input.length >= 10 + 2 * 64) {
      dst = s.sender;
      colAsset = addr(argWord(s.input, 0));
      colAmount = uint(argWord(s.input, 1));
    } else if (s.selector === supplyToSelector && s.input.length >= 10 + 3 * 64) {
      dst = addr(argWord(s.input, 0));
      colAsset = addr(argWord(s.input, 1));
      colAmount = uint(argWord(s.input, 2));
    } else continue;
    if (!colAsset || colAsset === zero || colAsset === n.target || !colAmount || dst !== account) continue;
    const sLog = ctx.uniqueLog(s, supplyColTopic, (f, l) =>
      f === s && l.emitter === n.target && l.topics.length === 4 && l.data?.length === 66 &&
      topicAddr(l.topics[2]) === account && topicAddr(l.topics[3]) === colAsset && uint(word(l.data, 0)) === colAmount
    );
    if (!sLog || sLog.idx >= wLog.idx) continue;
    supplies.push({ s, sLog, colAsset, colAmount });
  }
  if (supplies.length !== 1) return;
  const match = supplies[0];
  if (match.colAsset === debtAsset) return;
  if (!ctx.model.canPlace(new Map([[match.sLog, match.s], [wLog, n]]))) return;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: '0x000000000000000000000000' + match.colAsset.slice(2),
    innerSwapPath: null,
    tokenIn: match.colAsset,
    tokenOut: debtAsset,
    receiptIndices: String(wLog.idx),
    receiptRoles: ['event'],
    evidence: 'family-comet-same-tx-supply-withdraw',
    amountVenueInRaw: String(match.colAmount),
    amountPayerInRaw: String(match.colAmount),
    amountPoolOutRaw: String(debtAmount),
    amountReceivedOutRaw: String(debtAmount),
  };
}
