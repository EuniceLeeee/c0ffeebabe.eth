// Euler V2 EVault same-tx collateralVault.(deposit|skim|mint) + debtVault.borrow(0x4b3fd148) via EVC.
const depositSelector = '0x6e553f65';
const skimSelector = '0x8d56c639';
const mintSelector = '0x94bf804d';
const borrowSelector = '0x4b3fd148';
const depositSelectors = new Set([depositSelector, skimSelector, mintSelector]);
const borrowSelectors = new Set([borrowSelector]);
const evcStatusCheckSelectors = new Set(['0x4b3d1223', '0xb168c58f']);

const depositTopic = '0xdcbc1c05240f31ff3ad067ef1ee35ce4997762752e3a095284754544f4c709d7';
const borrowTopic = '0xcbc04eca7e9da35cb1393a6135a199ca52e450d5e9251cbd99f7847d33a36750';
const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const zero = '0x0000000000000000000000000000000000000000';
const maxUint256 = (1n << 256n) - 1n;

const word = (d, i) => d?.slice(2 + i * 64, 2 + (i + 1) * 64);
const argWord = (d, i) => d?.slice(10 + i * 64, 10 + (i + 1) * 64);
const uint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt('0x' + w) : undefined);
const addr = w => (typeof w === 'string' && /^0{24}[a-f0-9]{40}$/.test(w) ? '0x' + w.slice(24) : null);
const topicAddr = t => (typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t) ? addr(t.slice(2)) : null);

export function discover(n, _c, ctx) {
  if (n.kind !== 'call' || n.selector !== borrowSelector || typeof n.input !== 'string' || n.input.length < 10 + 2 * 64) return;
  if (!ctx.isInnermostSameCall(n)) return;

  const reqAmount = uint(argWord(n.input, 0));
  const receiverArg = addr(argWord(n.input, 1));
  if (!reqAmount || !receiverArg) return;

  const bLog = ctx.uniqueInnermostLog(
    n,
    borrowTopic,
    borrowSelectors,
    evcStatusCheckSelectors,
    (f, l) => {
      if (typeof f.input !== 'string' || f.input.length < 10 + 2 * 64) return false;
      const fReq = uint(argWord(f.input, 0));
      const lAmt = l.topics.length === 2 && l.data?.length === 66 ? uint(word(l.data, 0)) : undefined;
      return !!fReq && !!lAmt && (fReq === maxUint256 || fReq === lAmt);
    },
  );
  if (!bLog) return;

  const debtAmount = uint(word(bLog.data, 0));
  const account = topicAddr(bLog.topics[1]);
  if (!debtAmount || !account || account === zero) return;

  // Exclude same-tx flash-loan / repay round-trips on the same debtVault.
  if ((ctx.byTopic.get(depositTopic) ?? []).some(l => l.emitter === n.target)) return;

  // Use central order-independent ctx.subtreeLogs (Euler V2 emits Borrow BEFORE ERC20.Transfer).
  const debtOuts = ctx.subtreeLogs(n, transferTopic, l => {
    if (l.topics.length !== 3 || l.data?.length !== 66) return false;
    const from = topicAddr(l.topics[1]);
    const to = topicAddr(l.topics[2]);
    const amt = uint(word(l.data, 0));
    if (from !== n.target || !to || to === zero || to === n.target || amt !== debtAmount) return false;
    if (receiverArg !== zero && to !== receiverArg) return false;
    return l.emitter !== zero && l.emitter !== n.target;
  });
  if (debtOuts.length !== 1) return;
  const debtAsset = debtOuts[0].emitter;

  // EVC defers checkAccountStatus until end of batch, so collateral deposit/skim/mint
  // on account can occur either before or after borrow within the same transaction.
  const deposits = [];
  for (const s of ctx.nodes) {
    if (!s.valid || s.kind !== 'call' || !depositSelectors.has(s.selector) || s.target === n.target ||
        typeof s.input !== 'string' || s.input.length < 10 + 2 * 64) continue;
    if (!ctx.isInnermostSameCall(s)) continue;
    const owner = addr(argWord(s.input, 1));
    if (owner !== account) continue;

    const dLog = ctx.uniqueInnermostLog(
      s,
      depositTopic,
      depositSelectors,
      evcStatusCheckSelectors,
      (f, l) => {
        if (typeof f.input !== 'string' || f.input.length < 10 + 2 * 64) return false;
        const fArg0 = uint(argWord(f.input, 0));
        const fOwner = addr(argWord(f.input, 1));
        if (!fArg0 || !fOwner || l.topics.length !== 3 || l.data?.length !== 2 + 2 * 64) return false;
        if (topicAddr(l.topics[2]) !== fOwner) return false;
        const assets = uint(word(l.data, 0));
        const shares = uint(word(l.data, 1));
        if (!assets || !shares) return false;
        return f.selector === mintSelector
          ? (fArg0 === maxUint256 || shares === fArg0)
          : (fArg0 === maxUint256 || assets === fArg0);
      },
    );
    if (!dLog) continue;

    const colAmount = uint(word(dLog.data, 0));
    let colAsset = null;
    const subColIns = ctx.subtreeLogs(s, transferTopic, l =>
      l.topics.length === 3 && l.data?.length === 66 &&
      topicAddr(l.topics[2]) === s.target && uint(word(l.data, 0)) === colAmount &&
      l.emitter !== zero && l.emitter !== s.target
    );
    if (subColIns.length === 1) {
      colAsset = subColIns[0].emitter;
    } else if (s.selector === skimSelector) {
      const priorSkimIns = (ctx.byTopic.get(transferTopic) ?? []).filter(l =>
        l.idx < dLog.idx && l.topics.length === 3 && l.data?.length === 66 &&
        topicAddr(l.topics[2]) === s.target && uint(word(l.data, 0)) === colAmount &&
        l.emitter !== zero && l.emitter !== s.target
      );
      if (priorSkimIns.length === 1) colAsset = priorSkimIns[0].emitter;
    }
    if (!colAsset) continue;
    deposits.push({ s, dLog, colVault: s.target, colAsset, colAmount });
  }

  if (deposits.length === 0) return;
  const colVaults = new Set(deposits.map(d => d.colVault));
  const colAssets = new Set(deposits.map(d => d.colAsset));
  if (colVaults.size !== 1 || colAssets.size !== 1) return;

  const colVault = deposits[0].colVault;
  const colAsset = deposits[0].colAsset;
  if (colAsset === debtAsset) return;

  const placement = new Map([[bLog, n]]);
  for (const d of deposits) placement.set(d.dLog, d.s);
  if (!ctx.model.canPlace(placement)) return;

  const totalColAmount = deposits.reduce((acc, d) => acc + d.colAmount, 0n);
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: '0x000000000000000000000000' + colVault.slice(2),
    innerSwapPath: null,
    tokenIn: colAsset,
    tokenOut: debtAsset,
    receiptIndices: String(bLog.idx),
    receiptRoles: ['event'],
    evidence: 'family-euler-v2-same-tx-deposit-borrow',
    amountVenueInRaw: String(totalColAmount),
    amountPayerInRaw: String(totalColAmount),
    amountPoolOutRaw: String(debtAmount),
    amountReceivedOutRaw: String(debtAmount),
  };
}
