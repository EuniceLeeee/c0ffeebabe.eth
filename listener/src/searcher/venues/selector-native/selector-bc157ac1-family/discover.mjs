
// Fluid fToken deposit(uint256 assets_, address receiver_, uint256 minAmountOut_) -> shares_.
const selector = '0xbc157ac1';
const eventTopic0 = '0xdcbc1c05240f31ff3ad067ef1ee35ce4997762752e3a095284754544f4c709d7';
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
  if (n.kind !== 'call' || n.selector !== selector || typeof n.input !== 'string' || n.input.length < 10 + 3 * 64) return;
  const assetsArg = uint(argWord(n.input, 0));
  const receiverArg = addr(argWord(n.input, 1));
  const minOutArg = uint(argWord(n.input, 2));
  if (!assetsArg || !receiverArg || receiverArg === zero || minOutArg === undefined) return;
  const ev = ctx.uniqueLog(n, eventTopic0, (f, l) => f === n && l.emitter === n.target && l.topics.length === 3 && l.data?.length === 2 + 2 * 64);
  if (!ev) return;
  const caller = topicAddr(ev.topics[1]), owner = topicAddr(ev.topics[2]);
  const assets = uint(word(ev.data, 0)), shares = uint(word(ev.data, 1));
  if (!assets || !shares || assets !== assetsArg || owner !== receiverArg) return;
  let directCallerIn, directTargetIn, externalCallerIn, selfMintOut;
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (l.topics.length !== 3 || !l.data || l.data.length !== 66 || !inSubtree(ctx, n, l)) continue;
    const from = topicAddr(l.topics[1]), to = topicAddr(l.topics[2]), v = uint(word(l.data, 0));
    if (!from || !to || from === to || !v) continue;
    if (l.emitter !== n.target && from !== zero && v === assets) {
      if (caller && from === caller && to === n.target) directCallerIn = { log: l, token: l.emitter, amount: v };
      else if (to === n.target && !directTargetIn) directTargetIn = { log: l, token: l.emitter, amount: v };
      else if (caller && from === caller && to !== zero && !externalCallerIn) externalCallerIn = { log: l, token: l.emitter, amount: v };
    }
    if (from === zero && to === receiverArg && l.emitter === n.target && v === shares) {
      selfMintOut = { log: l, token: n.target, amount: v };
    }
  }
  const input = directCallerIn ?? directTargetIn ?? externalCallerIn;
  if (!input || !selfMintOut || input.token === selfMintOut.token) return;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: null,
    innerSwapPath: null,
    tokenIn: input.token,
    tokenOut: selfMintOut.token,
    receiptIndices: [input.log.idx, selfMintOut.log.idx, ev.idx].join(','),
    receiptRoles: ['in', 'out', 'event'],
    evidence: 'ftoken-deposit-min-out',
    amountVenueInRaw: String(input.amount),
    amountPayerInRaw: String(input.amount),
    amountPoolOutRaw: String(selfMintOut.amount),
    amountReceivedOutRaw: String(selfMintOut.amount),
  };
}
