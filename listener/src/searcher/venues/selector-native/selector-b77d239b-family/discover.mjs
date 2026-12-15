// Bancor V2 BancorNetwork convertByPath(address[] _path, uint256 _amount, uint256 _minReturn, address _beneficiary, address _affiliateAccount, uint256 _affiliateFee).
const selector = '0xb77d239b';
const conversionTopic = '0x7154b38b5dd31bb3122436a96d4e09aba5b323ae1fd580025fab55074334c095';
const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const canonicalNetwork = '0x2f9ec37d6ccfff1cab21733bdadede11c823ccb0';
const zero = '0x0000000000000000000000000000000000000000';
const ethSentinel = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const word = (d, i) => d?.slice(i * 64, (i + 1) * 64);
const uint = w => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? BigInt('0x' + w) : undefined);
const addr = w => (typeof w === 'string' && /^0{24}[0-9a-f]{40}$/.test(w) ? '0x' + w.slice(24) : null);
const topicAddr = t => (typeof t === 'string' && /^0x[0-9a-f]{64}$/i.test(t) ? addr(t.slice(2).toLowerCase()) : null);
const parseVal = v => (typeof v === 'string' && /^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v) ? BigInt(v) : 0n);
const isSub = (p, c) => c === p || (p === '' ? c !== '' : c.startsWith(p + ','));
const normTok = a => (a === ethSentinel ? zero : a);

export function discover(n, _c, ctx) {
  if (n.kind !== 'call' || n.selector !== selector || n.target !== canonicalNetwork) return;
  if (typeof n.input !== 'string' || n.input.length < 10 + 10 * 64 || !/^0x[0-9a-f]+$/i.test(n.input)) return;
  const body = n.input.slice(10).toLowerCase();

  const pathOffset = uint(word(body, 0));
  const amountIn = uint(word(body, 1));
  const minReturn = uint(word(body, 2));
  const rawBeneficiary = addr(word(body, 3));
  if (pathOffset !== 192n || !amountIn || minReturn === undefined || !rawBeneficiary) return;
  const beneficiary = rawBeneficiary === zero ? n.sender : rawBeneficiary;
  if (!beneficiary || beneficiary === zero || beneficiary === n.target) return;

  const pathLenBig = uint(word(body, 6));
  if (pathLenBig !== 3n && pathLenBig !== 5n) return;
  const pathLen = Number(pathLenBig);
  if (n.input.length !== 10 + (7 + pathLen) * 64) return;

  const path = new Array(pathLen);
  for (let i = 0; i < pathLen; i++) {
    const a = addr(word(body, 7 + i));
    if (!a || a === zero) return;
    path[i] = a;
  }

  const tokenIn = normTok(path[0]);
  const tokenOut = normTok(path[pathLen - 1]);
  if (tokenIn === tokenOut) return;

  if (!n.output || n.output.length !== 66 || !/^0x[0-9a-f]+$/i.test(n.output)) return;
  const outAmt = uint(n.output.slice(2).toLowerCase());
  if (!outAmt || outAmt < minReturn) return;

  const ownedConversions = (ctx.byTopic.get(conversionTopic) ?? []).filter(l => {
    if (l.emitter !== n.target || l.topics.length !== 4 || l.data?.length !== 2 + 3 * 64) return false;
    const os = ctx.owners?.get(l);
    return os ? os.has(n) : true;
  });

  let evLogs = null;
  if (pathLen === 3) {
    const hits = ownedConversions.filter(l => {
      if (topicAddr(l.topics[1]) !== path[1] || topicAddr(l.topics[2]) !== path[0] || topicAddr(l.topics[3]) !== path[2]) return false;
      const d = l.data.slice(2).toLowerCase();
      return uint(word(d, 0)) === amountIn && uint(word(d, 1)) === outAmt;
    });
    if (hits.length === 1) evLogs = [hits[0]];
  } else {
    const pairs = [];
    for (const l0 of ownedConversions) {
      if (topicAddr(l0.topics[1]) !== path[1] || topicAddr(l0.topics[2]) !== path[0] || topicAddr(l0.topics[3]) !== path[2]) continue;
      const d0 = l0.data.slice(2).toLowerCase();
      if (uint(word(d0, 0)) !== amountIn) continue;
      const midAmt = uint(word(d0, 1));
      if (!midAmt) continue;
      for (const l1 of ownedConversions) {
        if (l1.idx <= l0.idx) continue;
        if (topicAddr(l1.topics[1]) !== path[3] || topicAddr(l1.topics[2]) !== path[2] || topicAddr(l1.topics[3]) !== path[4]) continue;
        const d1 = l1.data.slice(2).toLowerCase();
        if (uint(word(d1, 0)) === midAmt && uint(word(d1, 1)) === outAmt) {
          pairs.push([l0, l1]);
        }
      }
    }
    if (pairs.length === 1) evLogs = pairs[0];
  }
  if (!evLogs) return;
  const evClaims = new Map(evLogs.map(l => [l, n]));
  if (ctx.model && !ctx.model.canPlace(evClaims)) return;
  const evLastIdx = evLogs[evLogs.length - 1].idx;

  const nativeIn = tokenIn === zero;
  const nativeOut = tokenOut === zero;
  const val = parseVal(n.value);
  const inSubtree = l => {
    const os = ctx.owners?.get(l);
    if (!os) return true;
    for (const o of os) if (isSub(n.path, o.path)) return true;
    return false;
  };
  const ins = [];
  const outs = [];
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (!inSubtree(l) || l.idx >= evLastIdx || l.topics.length !== 3 || l.data?.length !== 66) continue;
    const from = topicAddr(l.topics[1]);
    const to = topicAddr(l.topics[2]);
    const v = uint(l.data.slice(2).toLowerCase());
    if (!from || !to || from === to || !v) continue;
    if (!nativeIn && l.emitter === tokenIn && from === n.sender && to !== zero && v === amountIn) ins.push(l);
    if (!nativeOut && l.emitter === tokenOut && from !== zero && to === beneficiary && v === outAmt) outs.push(l);
  }

  const ids = [];
  const roles = [];
  const seen = new Set();
  const push = (log, role) => {
    if (!log || seen.has(log.idx)) return false;
    seen.add(log.idx);
    ids.push(log.idx);
    roles.push(role);
    return true;
  };
  if (nativeIn) {
    if (val !== amountIn) return;
  } else {
    if (val !== 0n || ins.length === 0) return;
    if (!push(ins[0], 'in')) return;
  }
  if (nativeOut) {
    const ethOutOk = ctx.nodes.some(
      x => x.valid && x.kind === 'call' && isSub(n.path, x.path) && x.target === beneficiary && x.sender !== beneficiary && parseVal(x.value) === outAmt,
    );
    if (!ethOutOk) return;
  } else {
    if (outs.length === 0) return;
    if (!push(outs[outs.length - 1], 'out')) return;
  }
  if (!push(evLogs[evLogs.length - 1], 'event')) return;

  const preimageHex = body.slice(7 * 64, (7 + pathLen) * 64);
  const poolId = ctx.hex.keccakHex(preimageHex);
  const hookData = '0x' + preimageHex;
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId,
    innerSwapPath: null,
    tokenIn,
    tokenOut,
    hookData,
    receiptIndices: ids.join(','),
    receiptRoles: roles,
    evidence: pathLen === 3 ? 'bancor-v2-convert-1hop' : 'bancor-v2-convert-2hop',
    amountVenueInRaw: String(amountIn),
    amountPayerInRaw: String(amountIn),
    amountPoolOutRaw: String(outAmt),
    amountReceivedOutRaw: String(outAmt),
  };
}
