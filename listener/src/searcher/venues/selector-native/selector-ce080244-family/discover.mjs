// Ekubo Router swapAllowPartialFill((address,address,bytes32),bytes32,address):
// tuple poolId hash + packed bytes32 params ([sqrtRatioLimit:96][int128 amount:128][isToken1:1][skipAhead:31])
// + packed int128 delta verification + ERC20/native settlement.
const selector = '0xce080244';
const routerToCore = new Map([
  ['0xd26f20001a72a18c002b00e6710000d68700ce00', '0x00000000000014aa86c5d3c41765bb24e11bd701'],
]);
const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const zero = '0x0000000000000000000000000000000000000000';
const word = (d, i) => d?.slice(2 + i * 64, 2 + (i + 1) * 64);
const argWord = (d, i) => d?.slice(10 + i * 64, 10 + (i + 1) * 64);
const uint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt('0x' + w) : undefined);
const sint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt.asIntN(256, BigInt('0x' + w)) : undefined);
const addr = w => (typeof w === 'string' && /^0{24}[0-9a-f]{40}$/.test(w) ? '0x' + w.slice(24) : null);
const topicAddr = t => (typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t) ? addr(t.slice(2)) : null);
const parseVal = v => (typeof v === 'string' && /^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v) ? BigInt(v) : 0n);
const isSub = (p, c) => c === p || (p === '' ? c !== '' : c.startsWith(p + ','));
export function discover(n, _c, ctx) {
  if (n.kind !== 'call' || n.selector !== selector || typeof n.input !== 'string' || n.input.length !== 10 + 5 * 64) return;
  const router = n.target;
  const core = routerToCore.get(router);
  if (!core) return;
  const t0 = addr(argWord(n.input, 0));
  const t1 = addr(argWord(n.input, 1));
  const cfg = argWord(n.input, 2);
  const packedParams = uint(argWord(n.input, 3));
  const rec = addr(argWord(n.input, 4));
  if (!t0 || !t1 || !cfg || !/^[0-9a-f]{64}$/.test(cfg) || BigInt(t0) >= BigInt(t1) || packedParams === undefined) return;
  const isToken1 = ((packedParams >> 31n) & 1n) === 1n;
  const amt = BigInt.asIntN(128, (packedParams >> 32n) & ((1n << 128n) - 1n));
  if (amt === 0n) return;
  if (!n.output || (n.output.length !== 66 && n.output.length !== 130)) return;
  let delta0, delta1;
  if (n.output.length === 66) {
    const packed = uint(word(n.output, 0));
    if (packed === undefined) return;
    delta0 = BigInt.asIntN(128, packed >> 128n);
    delta1 = BigInt.asIntN(128, packed & ((1n << 128n) - 1n));
  } else {
    const w0 = sint(word(n.output, 0));
    const w1 = sint(word(n.output, 1));
    if (w0 === undefined || w1 === undefined || BigInt.asIntN(128, w0) !== w0 || BigInt.asIntN(128, w1) !== w1) return;
    delta0 = w0;
    delta1 = w1;
  }
  let amountIn, amountOut, tokenIn, tokenOut;
  if (amt > 0n) {
    if (isToken1 ? (delta1 <= 0n || delta1 > amt || delta0 >= 0n) : (delta0 <= 0n || delta0 > amt || delta1 >= 0n)) return;
    amountIn = isToken1 ? delta1 : delta0;
    amountOut = -(isToken1 ? delta0 : delta1);
    tokenIn = isToken1 ? t1 : t0;
    tokenOut = isToken1 ? t0 : t1;
  } else {
    if (isToken1 ? (delta1 >= 0n || delta1 < amt || delta0 <= 0n) : (delta0 >= 0n || delta0 < amt || delta1 <= 0n)) return;
    amountOut = -(isToken1 ? delta1 : delta0);
    amountIn = isToken1 ? delta0 : delta1;
    tokenIn = isToken1 ? t0 : t1;
    tokenOut = isToken1 ? t1 : t0;
  }
  if (tokenIn === tokenOut || amountIn <= 0n || amountOut <= 0n) return;
  const poolId = ctx.hex.keccakHex(n.input.slice(10, 10 + 3 * 64).toLowerCase());
  const inSubtree = l => {
    const os = ctx.owners?.get(l);
    if (!os) return false;
    for (const o of os) if (isSub(n.path, o.path)) return true;
    return false;
  };
  const ins = [];
  const outs = [];
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (!inSubtree(l) || l.topics.length !== 3 || l.data?.length !== 66) continue;
    const from = topicAddr(l.topics[1]);
    const to = topicAddr(l.topics[2]);
    const v = uint(word(l.data, 0));
    if (!from || !to || from === to || !v) continue;
    if (l.emitter === tokenIn && to === core && v === amountIn) ins.push({ log: l });
    if (l.emitter === tokenOut && from === core && v === amountOut && (!rec || rec === zero || to === rec)) outs.push({ log: l });
  }
  const ids = [];
  const roles = [];
  if (tokenIn === zero) {
    if (ins.length !== 0) return;
    const nativeInOk = parseVal(n.value) >= amountIn || ctx.nodes.some(x => x.valid && x.kind === 'call' && isSub(n.path, x.path) && x.target === core && parseVal(x.value) >= amountIn);
    if (!nativeInOk) return;
  } else {
    if (ins.length !== 1) return;
    ids.push(ins[0].log.idx);
    roles.push('in');
  }
  if (tokenOut === zero) {
    if (outs.length !== 0) return;
    const nativeOk = ctx.nodes.some(x => x.valid && x.kind === 'call' && isSub(n.path, x.path) && (x.sender === core || x.sender === router) && x.target !== core && x.target !== router && parseVal(x.value) >= amountOut);
    if (!nativeOk) return;
  } else {
    if (outs.length !== 1) return;
    ids.push(outs[0].log.idx);
    roles.push('out');
  }
  if (!ids.length) return;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId,
    innerSwapPath: null,
    tokenIn,
    tokenOut,
    receiptIndices: ids.join(','),
    receiptRoles: roles,
    evidence: 'ekubo-router-swap-allow-partial-fill',
    amountVenueInRaw: String(amountIn),
    amountPayerInRaw: String(amountIn),
    amountPoolOutRaw: String(amountOut),
    amountReceivedOutRaw: String(amountOut),
  };
}
