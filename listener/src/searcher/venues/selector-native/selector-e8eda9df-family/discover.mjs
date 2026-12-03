
// Aave V2 / V3 / Spark deposit(address asset, uint256 amount, address onBehalfOf, uint16 referralCode).
const selector = '0xe8eda9df';
const supplyTopicV3 = '0x2b627736bca15cd5381dcf80b0bf11fd197d01a037c52b927a881a10fb73ba61';
const depositTopicV2 = '0xde6857219544bb5b7746f48ed30be6386fefc61b2f864cacf559893bf50fd951';
const mintTopicV3 = '0x458f5fa412d0f69b08dd84872b0215675cc67bc1d5b6fd93300a1c3878b86196';
const mintTopicV2 = '0x4c209b5fc8ad50758f13e2e1088ba56a560dff690a1c6fef26394f4c03821c4f';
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
  const assetArg = addr(argWord(n.input, 0));
  const amtArg = uint(argWord(n.input, 1));
  const behalfArg = addr(argWord(n.input, 2));
  if (!assetArg || assetArg === zero || assetArg === n.target || !amtArg || !behalfArg || behalfArg === zero) return;

  const evV3 = ctx.uniqueLog(n, supplyTopicV3, (f, l) =>
    f === n && l.emitter === n.target && l.topics.length === 4 && l.data?.length === 2 + 2 * 64 &&
    topicAddr(l.topics[1]) === assetArg && topicAddr(l.topics[2]) === behalfArg
  );
  const evV2 = evV3 ? null : ctx.uniqueLog(n, depositTopicV2, (f, l) =>
    f === n && l.emitter === n.target && l.topics.length === 4 && l.data?.length === 2 + 2 * 64 &&
    topicAddr(l.topics[1]) === assetArg && topicAddr(l.topics[2]) === behalfArg
  );
  const ev = evV3 ?? evV2;
  if (!ev) return;
  const amount = uint(word(ev.data, 1));
  if (!amount || amount !== amtArg) return;

  const mints = [];
  if (evV3) {
    for (const l of ctx.byTopic.get(mintTopicV3) ?? []) {
      if (!inSubtree(ctx, n, l) || l.idx >= ev.idx || l.topics.length !== 3 || l.data?.length !== 2 + 3 * 64 || l.emitter === zero || l.emitter === assetArg || l.emitter === n.target) continue;
      if (topicAddr(l.topics[2]) !== behalfArg) continue;
      const val = uint(word(l.data, 0)), inc = uint(word(l.data, 1));
      if (val === undefined || inc === undefined || val <= inc) continue;
      const netMint = val - inc;
      const diff = netMint > amount ? netMint - amount : amount - netMint;
      if (diff <= 2n) mints.push({ log: l, aToken: l.emitter, netMint });
    }
  } else {
    for (const l of ctx.byTopic.get(mintTopicV2) ?? []) {
      if (!inSubtree(ctx, n, l) || l.idx >= ev.idx || l.topics.length !== 2 || l.data?.length !== 2 + 2 * 64 || l.emitter === zero || l.emitter === assetArg || l.emitter === n.target) continue;
      if (topicAddr(l.topics[1]) !== behalfArg) continue;
      const val = uint(word(l.data, 0));
      if (!val) continue;
      const diff = val > amount ? val - amount : amount - val;
      if (diff <= 2n) mints.push({ log: l, aToken: l.emitter, netMint: val });
    }
  }
  if (mints.length !== 1) return;
  const m = mints[0];
  const ins = [];
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (!inSubtree(ctx, n, l) || l.idx >= ev.idx || l.topics.length !== 3 || l.data?.length !== 66) continue;
    const from = topicAddr(l.topics[1]), to = topicAddr(l.topics[2]), v = uint(word(l.data, 0));
    if (!from || !to || from === to || !v) continue;
    if (l.emitter === assetArg && to === m.aToken && v === amount) ins.push(l);
  }
  if (ins.length !== 1) return;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: null,
    innerSwapPath: null,
    tokenIn: assetArg,
    tokenOut: m.aToken,
    receiptIndices: [ins[0].idx, m.log.idx, ev.idx].join(','),
    receiptRoles: ['in', 'out', 'event'],
    evidence: evV3 ? 'aave-v3-deposit' : 'aave-v2-deposit',
    amountVenueInRaw: String(amount),
    amountPayerInRaw: String(amount),
    amountPoolOutRaw: String(m.netMint),
    amountReceivedOutRaw: String(m.netMint),
  };
}
