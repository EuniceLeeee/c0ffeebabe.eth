// Aave V3 / Prime / Spark same-tx 1-to-1 supply(0x617ba037) + borrow(0xa415bcad) on (pool, onBehalfOf).
const supplySelector = '0x617ba037';
const borrowSelector = '0xa415bcad';
const supplyTopic = '0x2b627736bca15cd5381dcf80b0bf11fd197d01a037c52b927a881a10fb73ba61';
const borrowTopic = '0xb3d084820fb1a9decffb176436bd02558d15fac9b0ddfed8c465bc7359d7dce0';
const zero = '0x0000000000000000000000000000000000000000';
const word = (d, i) => d?.slice(2 + i * 64, 2 + (i + 1) * 64);
const argWord = (d, i) => d?.slice(10 + i * 64, 10 + (i + 1) * 64);
const uint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt('0x' + w) : undefined);
const addr = w => (typeof w === 'string' && /^0{24}[a-f0-9]{40}$/.test(w) ? '0x' + w.slice(24) : null);
const topicAddr = t => (typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t) ? addr(t.slice(2)) : null);

export function discover(n, _c, ctx) {
  if (n.kind !== 'call' || n.selector !== borrowSelector || typeof n.input !== 'string' || n.input.length < 10 + 5 * 64) return;
  const debtAsset = addr(argWord(n.input, 0));
  const debtAmount = uint(argWord(n.input, 1));
  const rateMode = uint(argWord(n.input, 2));
  const behalf = addr(argWord(n.input, 4));
  if (!debtAsset || debtAsset === zero || debtAsset === n.target || !debtAmount || rateMode !== 2n || !behalf || behalf === zero) return;
  const bLog = ctx.uniqueLog(n, borrowTopic, (f, l) =>
    f === n && l.emitter === n.target && l.topics.length === 4 && l.data?.length === 2 + 4 * 64 &&
    topicAddr(l.topics[1]) === debtAsset && topicAddr(l.topics[2]) === behalf &&
    uint(word(l.data, 1)) === debtAmount && uint(word(l.data, 2)) === 2n
  );
  if (!bLog) return;
  const nIndex = ctx.nodes.indexOf(n);
  const supplies = [];
  for (let i = 0; i < nIndex; i++) {
    const s = ctx.nodes[i];
    if (!s.valid || s.kind !== 'call' || s.target !== n.target || s.selector !== supplySelector ||
        typeof s.input !== 'string' || s.input.length < 10 + 4 * 64) continue;
    const colAsset = addr(argWord(s.input, 0));
    const colAmount = uint(argWord(s.input, 1));
    const sBehalf = addr(argWord(s.input, 2));
    if (!colAsset || colAsset === zero || colAsset === n.target || !colAmount || sBehalf !== behalf) continue;
    const sLog = ctx.uniqueLog(s, supplyTopic, (f, l) =>
      f === s && l.emitter === n.target && l.topics.length === 4 && l.data?.length === 2 + 2 * 64 &&
      topicAddr(l.topics[1]) === colAsset && topicAddr(l.topics[2]) === behalf && uint(word(l.data, 1)) === colAmount
    );
    if (!sLog || sLog.idx >= bLog.idx) continue;
    supplies.push({ s, sLog, colAsset, colAmount });
  }
  if (supplies.length !== 1) return;
  const match = supplies[0];
  if (match.colAsset === debtAsset) return;
  if (!ctx.model.canPlace(new Map([[match.sLog, match.s], [bLog, n]]))) return;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: null,
    innerSwapPath: null,
    tokenIn: match.colAsset,
    tokenOut: debtAsset,
    receiptIndices: String(bLog.idx),
    receiptRoles: ['event'],
    evidence: 'family-aave-v3-same-tx-supply-borrow',
    amountVenueInRaw: String(match.colAmount),
    amountPayerInRaw: String(match.colAmount),
    amountPoolOutRaw: String(debtAmount),
    amountReceivedOutRaw: String(debtAmount),
  };
}
