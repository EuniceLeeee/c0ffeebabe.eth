// Fluid Smart Vault (T2) operate(uint256,int256,int256,int256,int256,address):
// same-frame single-sided collateral deposit (newCol0 > 0 ^ newCol1 > 0) + borrow (newDebt > 0).
const selector = '0x10259f26';
const logOperateTopic = '0x4d93b232a24e82b284ced7461bf4deacffe66759d5c24513e6f29e571ad78d15';
const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const fluidLiquidity = '0x52aa899454998be5b000ad077a46bbe360f4e497';
const zero = '0x0000000000000000000000000000000000000000';
const word = (d, i) => d?.slice(2 + i * 64, 2 + (i + 1) * 64);
const argWord = (d, i) => d?.slice(10 + i * 64, 10 + (i + 1) * 64);
const int256 = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt.asIntN(256, BigInt('0x' + w)) : undefined);
const uint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt('0x' + w) : undefined);
const addr = w => (typeof w === 'string' && /^0{24}[a-f0-9]{40}$/.test(w) ? '0x' + w.slice(24) : null);
const topicAddr = t => (typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t) ? addr(t.slice(2)) : null);
const isUnder = (n, o) => o === n || (n.path === '' ? o.path !== '' : o.path.startsWith(n.path + ','));
const inSubtree = (ctx, n, l) => {
  const os = l && ctx.owners?.get(l);
  if (!os) return false;
  for (const o of os) if (isUnder(n, o)) return true;
  return false;
};

export function discover(n, _c, ctx) {
  if (n.kind !== 'call' || n.selector !== selector || typeof n.input !== 'string' || n.input.length < 10 + 6 * 64) return;
  const col0 = int256(argWord(n.input, 1));
  const col1 = int256(argWord(n.input, 2));
  const arg4 = int256(argWord(n.input, 4));
  const to = addr(argWord(n.input, 5));
  if (col0 === undefined || col1 === undefined || arg4 === undefined || !to || to === zero) return;
  if (!((col0 > 0n && col1 === 0n) || (col0 === 0n && col1 > 0n)) || arg4 <= 0n) return;
  const colAmount = col0 > 0n ? col0 : col1;
  const debtAmount = arg4;
  const opLogs = (ctx.byTopic.get(logOperateTopic) ?? []).filter(l =>
    l.emitter === fluidLiquidity && l.topics.length >= 3 && topicAddr(l.topics[1]) === n.target && inSubtree(ctx, n, l)
  );
  if (!opLogs.length) return;
  const primaryOp = opLogs[0];
  const primaryOk = [...(ctx.owners?.get(primaryOp) ?? [])].some(o =>
    o.target === fluidLiquidity && isUnder(n, o) && ctx.model.canPlace(new Map([[primaryOp, o]]))
  );
  if (!primaryOk) return;
  let inLog = null, outLog = null;
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (!inSubtree(ctx, n, l) || l.topics.length !== 3 || l.data?.length !== 66) continue;
    const from = topicAddr(l.topics[1]), dst = topicAddr(l.topics[2]), amt = uint(word(l.data, 0));
    if (!from || !dst || from === dst || !amt) continue;
    if (amt === colAmount && (from === n.sender || from === to) && l.emitter !== zero) {
      if (inLog && inLog.emitter !== l.emitter) return;
      inLog = l;
    }
    if (amt === debtAmount && dst === to && l.emitter !== zero) {
      if (outLog && outLog.emitter !== l.emitter) return;
      outLog = l;
    }
  }
  if (!inLog || !outLog || inLog.emitter === outLog.emitter) return;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId: null,
    innerSwapPath: null,
    tokenIn: inLog.emitter,
    tokenOut: outLog.emitter,
    receiptIndices: String(primaryOp.idx),
    receiptRoles: ['event'],
    evidence: 'family-fluid-smart-t2-operate',
    amountVenueInRaw: String(colAmount),
    amountPayerInRaw: String(colAmount),
    amountPoolOutRaw: String(debtAmount),
    amountReceivedOutRaw: String(debtAmount),
  };
}
