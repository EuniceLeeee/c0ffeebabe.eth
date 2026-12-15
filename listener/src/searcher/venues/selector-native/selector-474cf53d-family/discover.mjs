// Aave V3 / Spark WrappedTokenGatewayV3 depositETH(address, address onBehalfOf, uint16 referralCode).
const selector = '0x474cf53d';
const supplyTopicV3 = '0x2b627736bca15cd5381dcf80b0bf11fd197d01a037c52b927a881a10fb73ba61';
const depositTopicV2 = '0xde6857219544bb5b7746f48ed30be6386fefc61b2f864cacf559893bf50fd951';
const mintTopicV3 = '0x458f5fa412d0f69b08dd84872b0215675cc67bc1d5b6fd93300a1c3878b86196';
const mintTopicV2 = '0x4c209b5fc8ad50758f13e2e1088ba56a560dff690a1c6fef26394f4c03821c4f';
const zero = '0x0000000000000000000000000000000000000000';
const weth = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const word = (d, i) => d?.slice(2 + i * 64, 2 + (i + 1) * 64);
const argWord = (d, i) => d?.slice(10 + i * 64, 10 + (i + 1) * 64);
const uint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt('0x' + w) : undefined);
const addr = w => (typeof w === 'string' && /^0{24}[a-f0-9]{40}$/.test(w) ? '0x' + w.slice(24) : null);
const topicAddr = t => (typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t) ? addr(t.slice(2)) : null);
const parseVal = v => (typeof v === 'string' && /^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v) ? BigInt(v) : 0n);
const isUnder = (n, o) => o === n || (n.path === '' ? o.path !== '' : o.path.startsWith(n.path + ','));
const inSubtree = (ctx, n, l) => {
  if (!ctx.owners) return true;
  const os = ctx.owners.get(l);
  if (!os) return false;
  for (const o of os) if (isUnder(n, o)) return true;
  return false;
};

export function discover(n, _c, ctx) {
  if (n.kind !== 'call' || n.selector !== selector || typeof n.input !== 'string' || n.input.length !== 10 + 3 * 64) return;
  const val = parseVal(n.value);
  if (val <= 0n) return;
  const behalfArg = addr(argWord(n.input, 1));
  if (!behalfArg || behalfArg === zero || behalfArg === n.target) return;

  const v3Hits = [];
  for (const l of ctx.byTopic.get(supplyTopicV3) ?? []) {
    if (!inSubtree(ctx, n, l) || l.topics.length !== 4 || l.data?.length !== 2 + 2 * 64) continue;
    if (topicAddr(l.topics[1]) !== weth || topicAddr(l.topics[2]) !== behalfArg) continue;
    if (uint(word(l.data, 1)) !== val) continue;
    v3Hits.push(l);
  }
  let ev = null;
  let isV3 = false;
  if (v3Hits.length === 1) {
    ev = v3Hits[0];
    isV3 = true;
  } else if (v3Hits.length === 0) {
    const v2Hits = [];
    for (const l of ctx.byTopic.get(depositTopicV2) ?? []) {
      if (!inSubtree(ctx, n, l) || l.topics.length !== 4 || l.data?.length !== 2 + 2 * 64) continue;
      if (topicAddr(l.topics[1]) !== weth || topicAddr(l.topics[2]) !== behalfArg) continue;
      if (uint(word(l.data, 1)) !== val) continue;
      v2Hits.push(l);
    }
    if (v2Hits.length === 1) ev = v2Hits[0];
  }
  if (!ev) return;

  const mints = [];
  if (isV3) {
    for (const l of ctx.byTopic.get(mintTopicV3) ?? []) {
      if (!inSubtree(ctx, n, l) || l.idx >= ev.idx || l.topics.length !== 3 || l.data?.length !== 2 + 3 * 64) continue;
      if (l.emitter === zero || l.emitter === weth || l.emitter === n.target) continue;
      if (topicAddr(l.topics[2]) !== behalfArg) continue;
      const mv = uint(word(l.data, 0)), inc = uint(word(l.data, 1));
      if (mv === undefined || inc === undefined || mv <= inc) continue;
      const netMint = mv - inc;
      const diff = netMint > val ? netMint - val : val - netMint;
      if (diff <= 2n) mints.push({ log: l, aToken: l.emitter, netMint });
    }
  } else {
    for (const l of ctx.byTopic.get(mintTopicV2) ?? []) {
      if (!inSubtree(ctx, n, l) || l.idx >= ev.idx || l.topics.length !== 2 || l.data?.length !== 2 + 2 * 64) continue;
      if (l.emitter === zero || l.emitter === weth || l.emitter === n.target) continue;
      if (topicAddr(l.topics[1]) !== behalfArg) continue;
      const mv = uint(word(l.data, 0));
      if (!mv) continue;
      const diff = mv > val ? mv - val : val - mv;
      if (diff <= 2n) mints.push({ log: l, aToken: l.emitter, netMint: mv });
    }
  }
  if (mints.length !== 1) return;
  const m = mints[0];
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: null,
    innerSwapPath: null,
    tokenIn: zero,
    tokenOut: m.aToken,
    receiptIndices: [m.log.idx, ev.idx].join(','),
    receiptRoles: ['out', 'event'],
    evidence: isV3 ? 'aave-v3-deposit-eth' : 'aave-v2-deposit-eth',
    amountVenueInRaw: String(val),
    amountPayerInRaw: String(val),
    amountPoolOutRaw: String(m.netMint),
    amountReceivedOutRaw: String(m.netMint),
  };
}
