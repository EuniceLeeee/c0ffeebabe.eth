// Frankencoin MintingHubV2 collateral liquidation bid: ChallengeSucceeded(address indexed position,uint256,uint256,uint256,uint256) + ZCHF/collateral transfers.
const selector = "0x7eb81bb3";
const eventTopic0 = "0x7d3a26e8d43c5b70f86266bfa26c212e3c097716ff7240ccb6a9034e48754e23";
const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const zero = "0x0000000000000000000000000000000000000000";

const word = (d, i) => d?.slice(2 + i * 64, 2 + (i + 1) * 64);
const argWord = (d, i) => d?.slice(10 + i * 64, 10 + (i + 1) * 64);
const uint = (w) => (typeof w === "string" && /^[0-9a-f]{64}$/i.test(w) ? BigInt("0x" + w) : undefined);
const addr = (w) => (typeof w === "string" && /^0{24}[a-f0-9]{40}$/i.test(w) ? "0x" + w.slice(24).toLowerCase() : null);
const topicAddr = (t) => (typeof t === "string" && /^0x[0-9a-f]{64}$/i.test(t) ? addr(t.slice(2)) : null);
const parseVal = (v) => (typeof v === "string" && /^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v) ? BigInt(v) : 0n);

const inSubtree = (n, l) => {
  const os = l && n._ctxOwners?.get(l);
  if (!os) return false;
  for (const o of os) {
    if (o === n || (n.path === "" ? o.path !== "" : o.path.startsWith(n.path + ","))) return true;
  }
  return false;
};

export function discover(n, _c, ctx) {
  if (n.kind !== "call" || n.selector !== selector || parseVal(n.value) !== 0n) return;
  if (!n.sender || n.sender === zero || n.sender === n.target) return;
  if (typeof n.input !== "string" || n.input.length !== 10 + 3 * 64) return;

  const challengeNum = uint(argWord(n.input, 0));
  const reqSize = uint(argWord(n.input, 1));
  const postpone = argWord(n.input, 2);
  if (challengeNum === undefined || challengeNum > 0xffffffffn) return;
  if (reqSize === undefined || reqSize === 0n) return;
  if (postpone?.toLowerCase() !== "0".repeat(64)) return;

  n._ctxOwners = ctx.owners;
  const ev = ctx.uniqueLog(
    n,
    eventTopic0,
    (f, l) =>
      f === n &&
      l.emitter === n.target &&
      l.topics.length === 2 &&
      l.data?.length === 2 + 4 * 64 &&
      uint(word(l.data, 0)) === challengeNum,
  );
  if (!ev) return;

  const position = topicAddr(ev.topics[1]);
  const offer = uint(word(ev.data, 1));
  const acquired = uint(word(ev.data, 2));
  if (!position || position === zero || position === n.target) return;
  if (!offer || !acquired || acquired > reqSize) return;

  const ins = [];
  const outs = [];
  for (const l of ctx.byTopic.get(transferTopic) ?? []) {
    if (!inSubtree(n, l) || l.topics.length !== 3 || l.data?.length !== 66) continue;
    const tok = l.emitter.toLowerCase();
    if (tok === zero || tok === n.target || tok === position) continue;
    const from = topicAddr(l.topics[1]);
    const to = topicAddr(l.topics[2]);
    const v = uint(word(l.data, 0));
    if (!from || !to || from === to || !v) continue;
    if (from === n.sender && to === n.target && v === offer) ins.push({ log: l, token: tok });
    if (from === position && to === n.sender && v === acquired) outs.push({ log: l, token: tok });
  }
  if (ins.length !== 1 || outs.length !== 1) return;
  const tokIn = ins[0].token;
  const tokOut = outs[0].token;
  if (tokIn === tokOut) return;

  const poolId = ("0x" + position.slice(2) + "0000000000000000" + challengeNum.toString(16).padStart(8, "0")).toLowerCase();
  return {
    selector: n.selector,
    callPath: n.path,
    selectorTarget: n.target,
    poolAddress: n.target,
    poolId,
    innerSwapPath: null,
    tokenIn: tokIn,
    tokenOut: tokOut,
    receiptIndices: `${ins[0].log.idx},${outs[0].log.idx},${ev.idx}`,
    receiptRoles: ["in", "out", "event"],
    evidence: "frankencoin-challenge-bid",
    amountVenueInRaw: String(offer),
    amountPayerInRaw: String(offer),
    amountPoolOutRaw: String(acquired),
    amountReceivedOutRaw: String(acquired),
  };
}
