// Morpho Blue same-tx 1-to-1 supplyCollateral(0x238d6579) + borrow(0x50d8cd4b) on (morpho, marketId, onBehalf).
const supplyColSelector = '0x238d6579';
const borrowSelector = '0x50d8cd4b';
const supplyColTopic = '0xa3b9472a1399e17e123f3c2e6586c23e504184d504de59cdaa2b375e880c6184';
const borrowTopic = '0x570954540bed6b1304a87dfe815a5eda4a648f7097a16240dcd85c9b5fd42a43';
const zero = '0x0000000000000000000000000000000000000000';
const word = (d, i) => d?.slice(2 + i * 64, 2 + (i + 1) * 64);
const argWord = (d, i) => d?.slice(10 + i * 64, 10 + (i + 1) * 64);
const uint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt('0x' + w) : undefined);
const addr = w => (typeof w === 'string' && /^0{24}[a-f0-9]{40}$/.test(w) ? '0x' + w.slice(24) : null);
const topicAddr = t => (typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t) ? addr(t.slice(2)) : null);
const marketPrefix = d => d?.slice(10, 10 + 5 * 64);

export function discover(n, _c, ctx) {
  if (n.kind !== 'call' || n.selector !== borrowSelector || typeof n.input !== 'string' || n.input.length < 10 + 9 * 64) return;
  const loanToken = addr(argWord(n.input, 0));
  const colToken = addr(argWord(n.input, 1));
  const onBehalf = addr(argWord(n.input, 7));
  const receiver = addr(argWord(n.input, 8));
  if (!loanToken || !colToken || loanToken === zero || colToken === zero || loanToken === colToken || !onBehalf || onBehalf === zero || !receiver || receiver === zero) return;
  const bLog = ctx.uniqueLog(n, borrowTopic, (f, l) =>
    f === n && l.emitter === n.target && l.topics.length === 4 && l.data?.length === 2 + 3 * 64 &&
    topicAddr(l.topics[2]) === onBehalf && topicAddr(l.topics[3]) === receiver &&
    (uint(word(l.data, 1)) ?? 0n) > 0n
  );
  if (!bLog) return;
  const marketId = bLog.topics[1];
  const borrowedAssets = uint(word(bLog.data, 1));
  if (!/^0x[0-9a-f]{64}$/.test(marketId) || /^0x0{64}$/.test(marketId) || !borrowedAssets) return;
  const nIndex = ctx.nodes.indexOf(n);
  const mp = marketPrefix(n.input);
  const supplies = [];
  for (let i = 0; i < nIndex; i++) {
    const s = ctx.nodes[i];
    if (!s.valid || s.kind !== 'call' || s.target !== n.target || s.selector !== supplyColSelector ||
        typeof s.input !== 'string' || s.input.length < 10 + 8 * 64) continue;
    if (marketPrefix(s.input) !== mp) continue;
    const sAssets = uint(argWord(s.input, 5));
    const sBehalf = addr(argWord(s.input, 6));
    if (!sAssets || sBehalf !== onBehalf) continue;
    const sLog = ctx.uniqueLog(s, supplyColTopic, (f, l) =>
      f === s && l.emitter === n.target && l.topics.length === 4 && l.data?.length === 66 &&
      l.topics[1] === marketId && topicAddr(l.topics[3]) === onBehalf && uint(word(l.data, 0)) === sAssets
    );
    if (!sLog || sLog.idx >= bLog.idx) continue;
    supplies.push({ s, sLog, sAssets });
  }
  if (supplies.length !== 1) return;
  const match = supplies[0];
  if (!ctx.model.canPlace(new Map([[match.sLog, match.s], [bLog, n]]))) return;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: marketId,
    innerSwapPath: null,
    tokenIn: colToken,
    tokenOut: loanToken,
    receiptIndices: String(bLog.idx),
    receiptRoles: ['event'],
    evidence: 'family-morpho-same-tx-supply-borrow',
    amountVenueInRaw: String(match.sAssets),
    amountPayerInRaw: String(match.sAssets),
    amountPoolOutRaw: String(borrowedAssets),
    amountReceivedOutRaw: String(borrowedAssets),
  };
}
