import {
  ZERO_ADDRESS,
  WETH_ADDRESS,
  TRANSFER_TOPIC,
  word,
  argWord,
  uint,
  sint,
  abs,
  parseVal,
  abiAddr,
  topicAddr,
  isSubPath,
} from './hex.mjs';
import { matchSettlement } from './settlement.mjs';

function readLogWord(log, ref) {
  if (typeof ref !== 'string') return undefined;
  if (ref.startsWith('topic')) {
    const idx = Number(ref.slice(5));
    const t = log.topics[idx];
    return typeof t === 'string' && t.startsWith('0x') && t.length === 66 ? t.slice(2) : undefined;
  }
  if (ref.startsWith('data')) {
    return word(log.data, Number(ref.slice(4)));
  }
  return undefined;
}

function readLogAddr(log, ref) {
  if (typeof ref !== 'string') return null;
  if (ref.startsWith('topic')) return topicAddr(log.topics[Number(ref.slice(5))]);
  if (ref.startsWith('data')) return abiAddr(word(log.data, Number(ref.slice(4))));
  return null;
}

function resolveEnvVal(val, env) {
  if (typeof val === 'string' && val.startsWith('$')) return env[val.slice(1)];
  return val;
}

function resolveBigIntVal(val, env) {
  if (val === undefined) return undefined;
  if (typeof val === 'bigint') return val;
  if (typeof val === 'string' && val.startsWith('$')) {
    const v = env[val.slice(1)];
    return typeof v === 'bigint' ? v : undefined;
  }
  return BigInt(val);
}

function resolveAddrVal(val, env) {
  if (val === undefined) return undefined;
  if (Array.isArray(val)) {
    const out = [];
    for (const item of val) {
      const r = resolveAddrVal(item, env);
      if (r === undefined) return undefined;
      out.push(r);
    }
    return out;
  }
  if (typeof val === 'string' && val.startsWith('$')) return env[val.slice(1)];
  return val;
}

function compareVals(left, op, right) {
  if (left === undefined || right === undefined) return false;
  if (op === '==') return left === right;
  if (op === '!=') return left !== right;
  if (op === '<=') return left <= right;
  if (op === '>=') return left >= right;
  if (op === '<') return left < right;
  if (op === '>') return left > right;
  return false;
}

function extractCallEnv(node, callCfg) {
  const env = {
    sender: node.sender,
    target: node.target,
    zero: ZERO_ADDRESS,
    weth: WETH_ADDRESS,
  };
  if (!callCfg) return env;
  if (callCfg.nonZeroSender && (!node.sender || node.sender === ZERO_ADDRESS)) return null;
  if (callCfg.senderNotTarget && node.sender === node.target) return null;
  if (callCfg.noValue && parseVal(node.value) !== 0n) return null;
  if (callCfg.forbidTargets && callCfg.forbidTargets.includes(node.target)) return null;
  if (
    callCfg.exactArgs !== undefined &&
    (typeof node.input !== 'string' || node.input.length !== 10 + callCfg.exactArgs * 64)
  ) {
    return null;
  }
  if (
    callCfg.minArgs !== undefined &&
    (typeof node.input !== 'string' || node.input.length < 10 + callCfg.minArgs * 64)
  ) {
    return null;
  }

  for (const [name, rawSpec] of Object.entries(callCfg.addrArgs ?? {})) {
    const spec = typeof rawSpec === 'number' ? { index: rawSpec } : rawSpec;
    const hasWord = typeof node.input === 'string' && node.input.length >= 10 + (spec.index + 1) * 64;
    if (!hasWord) {
      if (spec.optional) {
        if (spec.defaultRef) env[name] = resolveAddrVal(spec.defaultRef, env);
        continue;
      }
      return null;
    }
    let a = abiAddr(argWord(node.input, spec.index));
    if (a === null) {
      if (spec.optional && spec.defaultRef) {
        env[name] = resolveAddrVal(spec.defaultRef, env);
        continue;
      }
      return null;
    }
    if (a === ZERO_ADDRESS) {
      if (spec.zeroFallbackToSender) a = node.sender;
      else if (!spec.allowZero) return null;
    }
    if (!a || (!spec.allowZero && a === ZERO_ADDRESS)) return null;
    if (spec.notTarget && a === node.target) return null;
    env[name] = a;
  }

  for (const [name, rawSpec] of Object.entries(callCfg.uintArgs ?? {})) {
    const spec = typeof rawSpec === 'number' ? { index: rawSpec } : rawSpec;
    const hasWord = typeof node.input === 'string' && node.input.length >= 10 + (spec.index + 1) * 64;
    if (!hasWord) {
      if (spec.optional) continue;
      return null;
    }
    const u = uint(argWord(node.input, spec.index));
    if (u === undefined) {
      if (spec.optional) continue;
      return null;
    }
    if (!spec.allowZero && u === 0n) return null;
    if (spec.max !== undefined && u > BigInt(spec.max)) return null;
    if (spec.oneOf && !spec.oneOf.some(x => u === BigInt(x))) return null;
    env[name] = u;
  }

  if (callCfg.singleNonZeroCoin) {
    const sc = callCfg.singleNonZeroCoin;
    if (sc.count !== undefined) {
      const start = sc.startArg ?? 0;
      let reqAmt = 0n;
      let nonZero = 0;
      for (let k = 0; k < sc.count; k++) {
        const v = uint(argWord(node.input, start + k));
        if (v === undefined) return null;
        if (v > 0n) {
          nonZero++;
          reqAmt = v;
        }
      }
      if (nonZero !== 1) return null;
      env.reqAmt = reqAmt;
    } else if (sc.offsetArg !== undefined) {
      const minWords = sc.minInputWords ?? 4;
      if (typeof node.input === 'string' && node.input.length >= 10 + minWords * 64) {
        const offBytes = uint(argWord(node.input, sc.offsetArg));
        const minOff = BigInt(sc.minOffsetBytes ?? 64);
        if (
          offBytes === undefined ||
          offBytes < minOff ||
          offBytes % 32n !== 0n ||
          offBytes > 4096n
        ) {
          return null;
        }
        if (sc.minMintArg !== undefined) {
          const mm = uint(argWord(node.input, sc.minMintArg));
          if (mm === undefined) return null;
          env.minMint = mm;
        }
        const lenIdx = Number(offBytes / 32n);
        const arrLenBig = uint(argWord(node.input, lenIdx));
        if (arrLenBig === undefined || arrLenBig < 2n || arrLenBig > 8n) return null;
        const arrLen = Number(arrLenBig);
        if (node.input.length < 10 + (lenIdx + 1 + arrLen) * 64) return null;
        let reqAmt = 0n;
        let nonZero = 0;
        for (let k = 0; k < arrLen; k++) {
          const v = uint(argWord(node.input, lenIdx + 1 + k));
          if (v === undefined) return null;
          if (v > 0n) {
            nonZero++;
            reqAmt = v;
          }
        }
        if (nonZero !== 1) return null;
        env.reqAmt = reqAmt;
      } else if (!sc.optionalWhenTruncated) {
        return null;
      }
    }
  }

  return env;
}

function matchDataLength(data, dataWords) {
  if (dataWords === undefined) return true;
  if (Array.isArray(dataWords)) return dataWords.some(w => data?.length === 2 + w * 64);
  return data?.length === 2 + dataWords * 64;
}

function doesEventMatchEnv(l, v, env, emitterTarget) {
  if (l.emitter !== emitterTarget) return false;
  if (v.topicCount !== undefined && l.topics.length !== v.topicCount) return false;
  if (!matchDataLength(l.data, v.dataWords)) return false;
  for (const [lRef, eRef] of Object.entries(v.matchAddr ?? {})) {
    const expected = resolveAddrVal(eRef, env);
    if (!expected || readLogAddr(l, lRef) !== expected) return false;
  }
  for (const [lRef, eRef] of Object.entries(v.matchUint ?? {})) {
    const expected = resolveBigIntVal(eRef, env);
    const actual = uint(readLogWord(l, lRef));
    if (expected === undefined || actual === undefined || actual !== expected) return false;
  }
  return true;
}

function orderedEventMatch(calls, records, v, getEnvForCall, ctx) {
  if (calls.length === 0 || calls.length !== records.length) return undefined;
  const ops = new Set(calls);
  const bindings = new Map();
  for (let i = 0; i < calls.length; i++) {
    const op = calls[i];
    const l = records[i];
    const owners = ctx.owners.get(l);
    for (let p = op.parent; p; p = p.parent) if (ops.has(p)) return undefined;
    const env = getEnvForCall(op);
    if (!env || !owners?.has(op) || !doesEventMatchEnv(l, v, env, op.target) || Array.from(owners).some(o => !ops.has(o))) {
      return undefined;
    }
    bindings.set(l, op);
  }
  if (!ctx.model.canPlace(bindings)) return undefined;
  return new Map(Array.from(bindings, ([l, op]) => [op, l]));
}

function matchSingleVariantEvent(node, v, baseEnv, callCfg, ctx) {
  if (v.emitterScope === 'directChild') {
    const childFrames = (node.children ?? []).filter(
      ch => ch.valid && ch.kind === 'call' && ch.sender === node.target && ch.target !== node.target && (!v.childSelector || ch.selector === v.childSelector),
    );
    const matched = [];
    for (const ch of childFrames) {
      let ev = ctx.uniqueLog(ch, v.topic0, (f, l) => {
        if (f === ch) return doesEventMatchEnv(l, v, baseEnv, ch.target);
        if (f.kind !== 'call') return undefined;
        const pCall = f.parent?.own;
        if (pCall && pCall.valid && pCall.kind === 'call' && pCall.selector === node.selector) {
          const pEnv = extractCallEnv(pCall, callCfg);
          return pEnv ? doesEventMatchEnv(l, v, pEnv, f.target) : false;
        }
        return undefined;
      });
      if (!ev) {
        const calls = ctx.nodes.filter(op => {
          const pCall = op.parent?.own;
          return (
            op.valid &&
            op.kind === 'call' &&
            op.target === ch.target &&
            (!v.childSelector || op.selector === v.childSelector) &&
            pCall &&
            pCall.valid &&
            pCall.kind === 'call' &&
            pCall.selector === node.selector &&
            pCall.target !== op.target
          );
        });
        const records = (ctx.byTopic.get(v.topic0) ?? []).filter(l => l.emitter === ch.target);
        ev = orderedEventMatch(calls, records, v, op => extractCallEnv(op.parent.own, callCfg), ctx)?.get(ch);
      }
      if (ev) matched.push({ ev, evFrame: ch });
    }
    return matched.length === 1 ? matched[0] : null;
  }

  let ev = ctx.uniqueLog(node, v.topic0, (f, l) => {
    if (f === node) return doesEventMatchEnv(l, v, baseEnv, node.target);
    if (v.strictOrderedEvent) {
      if (f.kind !== 'call') return undefined;
      if (f.selector === node.selector && f.target === node.target) {
        const oEnv = extractCallEnv(f, callCfg);
        return oEnv ? doesEventMatchEnv(l, v, oEnv, f.target) : false;
      }
      return undefined;
    }
    return false;
  });
  if (!ev && v.strictOrderedEvent) {
    const calls = ctx.nodes.filter(
      op => op.valid && op.kind === 'call' && op.target === node.target && op.selector === node.selector,
    );
    const records = (ctx.byTopic.get(v.topic0) ?? []).filter(l => l.emitter === node.target);
    ev = orderedEventMatch(calls, records, v, op => extractCallEnv(op, callCfg), ctx)?.get(node);
  }
  return ev ? { ev, evFrame: node } : null;
}

function matchEventVariants(node, variants, variantMode, baseEnv, callCfg, ctx) {
  if (!variants || variants.length === 0) {
    return { ev: null, evFrame: node, env: baseEnv, variant: null };
  }
  const hits = [];
  for (const v of variants) {
    const m = matchSingleVariantEvent(node, v, baseEnv, callCfg, ctx);
    if (m) {
      hits.push({ ev: m.ev, evFrame: m.evFrame, variant: v });
      if (variantMode === 'first') break;
    }
  }
  if (hits.length === 0) return null;
  if (variantMode !== 'first' && hits.length !== 1) return null;

  const { ev, evFrame, variant } = hits[0];
  const env = { ...baseEnv };

  if (variant.decode === 'univ2Swap') {
    const w = [0, 1, 2, 3].map(i => uint(word(ev.data, i)));
    if (w.some(x => x === undefined)) return null;
    const ins = [w[0], w[1]].filter(x => x > 0n);
    const outs = [w[2], w[3]].filter(x => x > 0n);
    if (ins.length !== 1 || outs.length !== 1) return null;
    env.amountIn = ins[0];
    env.amountOut = outs[0];
  } else if (variant.decode === 'signedPair') {
    const a0 = sint(word(ev.data, 0));
    const a1 = sint(word(ev.data, 1));
    if (a0 === undefined || a1 === undefined || a0 === 0n || a1 === 0n || (a0 > 0n) === (a1 > 0n)) return null;
    env.amountIn = abs(a0 > 0n ? a0 : a1);
    env.amountOut = abs(a0 < 0n ? a0 : a1);
  } else if (variant.decode === 'curveExchange') {
    const soldId = uint(word(ev.data, 0));
    const amountIn = uint(word(ev.data, 1));
    const boughtId = uint(word(ev.data, 2));
    const amountOut = uint(word(ev.data, 3));
    if (soldId === undefined || boughtId === undefined || !amountIn || !amountOut) return null;
    if (variant.checkCoinsDistinct !== false && soldId === boughtId) return null;
    if (variant.maxCoinIndex !== undefined) {
      const mx = BigInt(variant.maxCoinIndex);
      if (soldId > mx || boughtId > mx) return null;
    }
    env.amountIn = amountIn;
    env.amountOut = amountOut;
  }

  for (const [name, rawSpec] of Object.entries(variant.addrFields ?? {})) {
    const spec = typeof rawSpec === 'string' ? { ref: rawSpec } : rawSpec;
    const a = readLogAddr(ev, spec.ref);
    if (!a || (!spec.allowZero && a === ZERO_ADDRESS)) return null;
    if (spec.notTarget && a === node.target) return null;
    env[name] = a;
  }

  for (const [name, rawSpec] of Object.entries(variant.uintFields ?? {})) {
    const spec = typeof rawSpec === 'string' ? { ref: rawSpec } : rawSpec;
    const u = uint(readLogWord(ev, spec.ref));
    if (u === undefined || (!spec.allowZero && u === 0n)) return null;
    env[name] = u;
  }

  for (const chk of variant.checks ?? []) {
    const left = typeof chk.left === 'string' && chk.left.startsWith('$') ? env[chk.left.slice(1)] : resolveBigIntVal(chk.left, env) ?? resolveAddrVal(chk.left, env);
    const right = typeof chk.right === 'string' && chk.right.startsWith('$') ? env[chk.right.slice(1)] : (typeof left === 'bigint' ? resolveBigIntVal(chk.right, env) : resolveAddrVal(chk.right, env));
    if (!compareVals(left, chk.op, right)) return null;
  }

  return { ev, evFrame, env, variant };
}

function hydrateTier(rawTier, env) {
  const t = { ...rawTier };
  if (rawTier.whenFlagEquals !== undefined) {
    const flagVal = resolveBigIntVal(rawTier.whenFlagEquals.ref, env);
    if (flagVal !== BigInt(rawTier.whenFlagEquals.value)) return null;
  }
  if (rawTier.token !== undefined) {
    t.token = resolveAddrVal(rawTier.token, env);
    if (t.token === undefined) return null;
  }
  if (rawTier.notTokens !== undefined) {
    t.notTokens = resolveAddrVal(rawTier.notTokens, env);
    if (t.notTokens === undefined) return null;
  }
  if (rawTier.from !== undefined) {
    t.from = resolveAddrVal(rawTier.from, env);
    if (t.from === undefined || t.from === null) return null;
  }
  if (rawTier.notFrom !== undefined) {
    t.notFrom = resolveAddrVal(rawTier.notFrom, env);
    if (t.notFrom === undefined || t.notFrom === null) return null;
  }
  if (rawTier.to !== undefined) {
    t.to = resolveAddrVal(rawTier.to, env);
    if (t.to === undefined || t.to === null) return null;
  }
  if (rawTier.notTo !== undefined) {
    t.notTo = resolveAddrVal(rawTier.notTo, env);
    if (t.notTo === undefined || t.notTo === null) return null;
  }
  if (rawTier.amount !== undefined) {
    t.amount = resolveBigIntVal(rawTier.amount, env);
    if (t.amount === undefined && !rawTier.optionalAmount) return null;
  }
  if (rawTier.maxAmount !== undefined) {
    t.maxAmount = resolveBigIntVal(rawTier.maxAmount, env);
    if (t.maxAmount === undefined && !rawTier.optionalMaxAmount) return null;
  }
  if (rawTier.minAmount !== undefined) {
    t.minAmount = resolveBigIntVal(rawTier.minAmount, env);
    if (t.minAmount === undefined && !rawTier.optionalMinAmount) return null;
  }
  if (rawTier.tolerance !== undefined) {
    t.tolerance = resolveBigIntVal(rawTier.tolerance, env);
  }
  return t;
}

function hydrateLeg(rawLeg, env) {
  const leg = hydrateTier(rawLeg, env);
  if (!leg) return null;
  if (rawLeg.ethImplicitAmount !== undefined) {
    leg.ethImplicitAmount = resolveBigIntVal(rawLeg.ethImplicitAmount, env);
  }
  if (rawLeg.nativeInAmount !== undefined) {
    leg.nativeInAmount = resolveBigIntVal(rawLeg.nativeInAmount, env);
  }
  if (rawLeg.nativeFlagEquals !== undefined) {
    const fv = resolveBigIntVal(rawLeg.nativeFlagEquals.ref, env);
    leg.nativeFlagOk = fv === BigInt(rawLeg.nativeFlagEquals.value);
  }
  if (rawLeg.tiers) {
    const hydratedTiers = [];
    for (const rt of rawLeg.tiers) {
      const ht = hydrateTier(rt, env);
      if (ht) hydratedTiers.push(ht);
    }
    if (hydratedTiers.length === 0) return null;
    leg.tiers = hydratedTiers;
  }
  return leg;
}

function checkOutputReturn(node, outputCheck, env, settled) {
  if (!outputCheck) return true;
  if (!node.output || node.output === '0x') return !outputCheck.mandatory;
  if (node.output.length !== 66) return false;
  const ret = uint(word(node.output, 0));
  if (ret === undefined) return false;
  const expected =
    outputCheck.equals === '$settledOut'
      ? BigInt(settled.amountReceivedOutRaw)
      : outputCheck.equals === '$settledIn'
        ? BigInt(settled.amountPayerInRaw)
        : resolveBigIntVal(outputCheck.equals, env);
  if (expected === undefined) return false;
  if (outputCheck.gteWithMaxDiff !== undefined) {
    const maxDiff = BigInt(outputCheck.gteWithMaxDiff);
    return ret >= expected && ret - expected <= maxDiff;
  }
  return ret === expected;
}

function resolveEvidence(cfg, variant, env, settled) {
  if (cfg.evidenceByFlag) {
    const v = resolveBigIntVal(cfg.evidenceByFlag.ref, env);
    return v === BigInt(cfg.evidenceByFlag.equals) ? cfg.evidenceByFlag.whenTrue : cfg.evidenceByFlag.whenFalse;
  }
  if (cfg.evidenceByNativeIn && settled.tokenIn === ZERO_ADDRESS) {
    return cfg.evidenceByNativeIn;
  }
  return variant?.evidence ?? cfg.evidence;
}

function executeConversionBranch(node, branchCfg, transferTopic, ctx) {
  const baseEnv = extractCallEnv(node, branchCfg.call);
  if (!baseEnv) return { matchedEvent: false, edge: null };

  const variants = branchCfg.eventVariants ?? (branchCfg.event ? [branchCfg.event] : []);
  let ev = null;
  let evFrame = node;
  let env = baseEnv;
  let variant = null;
  let usedReturnFallback = false;

  if (variants.length > 0) {
    const m = matchEventVariants(node, variants, branchCfg.variantMode ?? 'exclusive', baseEnv, branchCfg.call, ctx);
    if (!m) {
      if (branchCfg.returnFallback?.kind === 'signedPairZeroForOneArg' && node.output?.length === 2 + 2 * 64) {
        const z = argWord(node.input, branchCfg.returnFallback.zeroForOneArg);
        if (z !== '0'.repeat(64) && z !== '0'.repeat(63) + '1') return { matchedEvent: false, edge: null };
        const a0 = sint(word(node.output, 0));
        const a1 = sint(word(node.output, 1));
        if (
          a0 === undefined ||
          a1 === undefined ||
          a0 === 0n ||
          a1 === 0n ||
          (z.endsWith('1') ? !(a0 > 0n && a1 < 0n) : !(a1 > 0n && a0 < 0n))
        ) {
          return { matchedEvent: false, edge: null };
        }
        env = { ...baseEnv, amountIn: abs(a0 > 0n ? a0 : a1), amountOut: abs(a0 < 0n ? a0 : a1) };
        usedReturnFallback = true;
      } else {
        return { matchedEvent: false, edge: null };
      }
    } else {
      ev = m.ev;
      evFrame = m.evFrame ?? node;
      env = m.env;
      variant = m.variant;
    }
  }

  const rawSettlement = variant?.settlement ?? branchCfg.settlement;
  const inLeg = hydrateLeg(rawSettlement.in, env);
  const outLeg = hydrateLeg(rawSettlement.out, env);
  if (!inLeg || !outLeg) return { matchedEvent: !!ev, edge: null };

  const settled = matchSettlement(
    node,
    {
      ...rawSettlement,
      transferTopic,
      event: ev,
      eventFrame: evFrame,
      in: inLeg,
      out: outLeg,
    },
    ctx,
  );
  if (!settled) return { matchedEvent: !!ev, edge: null };
  if (!checkOutputReturn(node, variant?.outputCheck ?? branchCfg.outputCheck, env, settled)) {
    return { matchedEvent: !!ev, edge: null };
  }

  const evidence = usedReturnFallback
    ? branchCfg.returnFallback.evidence
    : resolveEvidence(branchCfg, variant, env, settled);

  return {
    matchedEvent: !!ev,
    edge: {
      selector: node.selector,
      callPath: node.path,
      selectorTarget: node.target,
      poolAddress: node.target,
      poolId: null,
      innerSwapPath: null,
      tokenIn: settled.tokenIn,
      tokenOut: settled.tokenOut,
      receiptIndices: settled.receiptIndices,
      receiptRoles: settled.receiptRoles,
      evidence,
      amountVenueInRaw: settled.amountVenueInRaw,
      amountPayerInRaw: settled.amountPayerInRaw,
      amountPoolOutRaw: settled.amountPoolOutRaw,
      amountReceivedOutRaw: settled.amountReceivedOutRaw,
    },
  };
}

export function runEventSwap(node, cfg, ctx) {
  const res = executeConversionBranch(node, cfg, cfg.transferTopic, ctx);
  if (res.edge) return res.edge;
  if (res.matchedEvent && cfg.settlementFallback) {
    const fb = executeConversionBranch(
      node,
      { ...cfg, settlement: cfg.settlementFallback },
      cfg.transferTopic,
      ctx,
    );
    if (fb.edge) return fb.edge;
  }
  return undefined;
}

export function runVaultMintBurn(node, cfg, ctx) {
  const primary = executeConversionBranch(node, cfg, cfg.transferTopic, ctx);
  if (primary.edge) return primary.edge;
  if (!primary.matchedEvent && cfg.fallback) {
    const fb = executeConversionBranch(node, cfg.fallback, cfg.transferTopic, ctx);
    if (fb.edge) return fb.edge;
  }
  return undefined;
}

function readFrameRefAddr(frame, ref) {
  if (ref === 'sender') return frame.sender;
  if (ref === 'target') return frame.target;
  if (typeof ref === 'string' && ref.startsWith('arg')) {
    return abiAddr(argWord(frame.input, Number(ref.slice(3))));
  }
  return null;
}

function readFrameRefUint(frame, ref) {
  if (typeof ref === 'string' && ref.startsWith('arg')) {
    return uint(argWord(frame.input, Number(ref.slice(3))));
  }
  return undefined;
}

export function runSameTxCreditPair(node, cfg, ctx) {
  const debtCfg = cfg.debt;
  if (typeof node.input !== 'string' || node.input.length < 10 + debtCfg.minArgs * 64) return undefined;

  const debtAsset = readFrameRefAddr(node, debtCfg.asset);
  const account = readFrameRefAddr(node, debtCfg.account);
  if (!debtAsset || debtAsset === ZERO_ADDRESS || !account || account === ZERO_ADDRESS) return undefined;
  if (debtCfg.forbidSelfAsset !== false && debtAsset === node.target) return undefined;

  let debtColAsset = null;
  if (debtCfg.colAssetFromDebt) {
    debtColAsset = readFrameRefAddr(node, debtCfg.colAssetFromDebt);
    if (!debtColAsset || debtColAsset === ZERO_ADDRESS || debtColAsset === debtAsset) return undefined;
  }

  for (const extraRef of debtCfg.extraAddrNonZero ?? []) {
    const a = readFrameRefAddr(node, extraRef);
    if (!a || a === ZERO_ADDRESS) return undefined;
  }

  for (const chk of debtCfg.argChecks ?? []) {
    const u = uint(argWord(node.input, chk.arg));
    if (u === undefined || u !== BigInt(chk.equals)) return undefined;
  }

  let debtAmount = debtCfg.amount ? readFrameRefUint(node, debtCfg.amount) : undefined;
  if (debtCfg.amount && !debtAmount) return undefined;

  const debtEnv = {
    debtAsset,
    account,
    debtAmount,
    ...(debtCfg.extraEnvAddr
      ? Object.fromEntries(Object.entries(debtCfg.extraEnvAddr).map(([k, r]) => [k, readFrameRefAddr(node, r)]))
      : {}),
  };

  const evSpec = debtCfg.event;
  const bEv = ctx.uniqueLog(node, evSpec.topic0, (f, l) => {
    if (f !== node || l.emitter !== node.target) return false;
    if (l.topics.length !== evSpec.topicCount || l.data?.length !== 2 + evSpec.dataWords * 64) return false;
    for (const [lRef, eRef] of Object.entries(evSpec.bindAddr ?? {})) {
      const expected = resolveAddrVal(eRef, debtEnv);
      if (!expected || readLogAddr(l, lRef) !== expected) return false;
    }
    for (const [lRef, eRef] of Object.entries(evSpec.bindUint ?? {})) {
      const expected = resolveBigIntVal(eRef, debtEnv);
      const actual = uint(readLogWord(l, lRef));
      if (expected === undefined || actual === undefined || actual !== expected) return false;
    }
    if (evSpec.positiveDataWord !== undefined) {
      const u = uint(word(l.data, evSpec.positiveDataWord));
      if (!u || u <= 0n) return false;
    }
    return true;
  });
  if (!bEv) return undefined;

  if (debtCfg.amountFromEvent) {
    debtAmount = uint(readLogWord(bEv, debtCfg.amountFromEvent));
    if (!debtAmount) return undefined;
  }
  const debtTopic1 = bEv.topics[1];
  if (debtCfg.nonZeroTopic1 && (!/^0x[0-9a-f]{64}$/.test(debtTopic1) || /^0x0{64}$/.test(debtTopic1))) {
    return undefined;
  }

  const nIndex = ctx.nodes.indexOf(node);
  const supplies = [];
  for (let i = 0; i < nIndex; i++) {
    const s = ctx.nodes[i];
    if (!s.valid || s.kind !== 'call' || s.target !== node.target || typeof s.input !== 'string') continue;

    for (const cv of cfg.collateral.variants) {
      if (s.selector !== cv.selector || s.input.length < 10 + cv.minArgs * 64) continue;
      if (cv.matchInputPrefixWords !== undefined) {
        const len = cv.matchInputPrefixWords * 64;
        if (s.input.slice(10, 10 + len) !== node.input.slice(10, 10 + len)) continue;
      }
      const sAcc = readFrameRefAddr(s, cv.account);
      if (sAcc !== account) continue;

      const colAsset = cv.asset === '$debtColAsset' ? debtColAsset : readFrameRefAddr(s, cv.asset);
      if (!colAsset || colAsset === ZERO_ADDRESS) continue;
      if (cv.forbidSelfAsset !== false && colAsset === node.target) continue;

      const colAmount = readFrameRefUint(s, cv.amount);
      if (!colAmount) continue;

      let argsOk = true;
      for (const chk of cv.argChecks ?? []) {
        const u = uint(argWord(s.input, chk.arg));
        if (u === undefined || u !== BigInt(chk.equals)) {
          argsOk = false;
          break;
        }
      }
      if (!argsOk) continue;

      const colEnv = { colAsset, colAmount, account, debtTopic1 };
      const cEvSpec = cv.event;
      const sEv = ctx.uniqueLog(s, cEvSpec.topic0, (f, l) => {
        if (f !== s || l.emitter !== node.target) return false;
        if (l.topics.length !== cEvSpec.topicCount || l.data?.length !== 2 + cEvSpec.dataWords * 64) return false;
        for (const [lRef, eRef] of Object.entries(cEvSpec.bindRaw ?? {})) {
          const expected = resolveEnvVal(eRef, colEnv);
          const actual = lRef.startsWith('topic') ? l.topics[Number(lRef.slice(5))] : undefined;
          if (!expected || actual !== expected) return false;
        }
        for (const [lRef, eRef] of Object.entries(cEvSpec.bindAddr ?? {})) {
          const expected = resolveAddrVal(eRef, colEnv);
          if (!expected || readLogAddr(l, lRef) !== expected) return false;
        }
        for (const [lRef, eRef] of Object.entries(cEvSpec.bindUint ?? {})) {
          const expected = resolveBigIntVal(eRef, colEnv);
          const actual = uint(readLogWord(l, lRef));
          if (expected === undefined || actual === undefined || actual !== expected) return false;
        }
        return true;
      });
      if (!sEv || sEv.idx >= bEv.idx) continue;
      supplies.push({ s, sEv, colAsset, colAmount });
    }
  }

  if (supplies.length !== 1) return undefined;
  const match = supplies[0];
  if (match.colAsset === debtAsset) return undefined;
  if (!ctx.model.canPlace(new Map([[match.sEv, match.s], [bEv, node]]))) return undefined;

  const poolId =
    cfg.poolId === 'debtTopic1'
      ? debtTopic1
      : cfg.poolId === 'padColAsset'
        ? '0x000000000000000000000000' + match.colAsset.slice(2)
        : null;

  return {
    selector: node.selector,
    callPath: node.path,
    selectorTarget: node.target,
    poolAddress: node.target,
    poolId,
    innerSwapPath: null,
    tokenIn: match.colAsset,
    tokenOut: debtAsset,
    receiptIndices: String(bEv.idx),
    receiptRoles: ['event'],
    evidence: cfg.evidence,
    amountVenueInRaw: String(match.colAmount),
    amountPayerInRaw: String(match.colAmount),
    amountPoolOutRaw: String(debtAmount),
    amountReceivedOutRaw: String(debtAmount),
  };
}

export function runZeroInOutClaim(node, cfg, ctx) {
  if (parseVal(node.value) !== 0n) return undefined;
  const env = extractCallEnv(node, cfg.call);
  if (!env) return undefined;

  const transferTopic = cfg.transferTopic ?? TRANSFER_TOPIC;
  const matchRecipient = cfg.matchRecipient !== false;
  const expectedRecipient = matchRecipient && env.recipient ? env.recipient : null;
  const allowMintOutflow = cfg.allowMintOutflow === true;
  const allowNativeOutflow = cfg.allowNativeOutflow === true;

  const byToken = new Map();
  const addOutflow = (tokenOut, recipient, amount, logIdx) => {
    let bucket = byToken.get(tokenOut);
    if (!bucket) {
      bucket = { amount: 0n, recipient, indices: [] };
      byToken.set(tokenOut, bucket);
    }
    bucket.amount += amount;
    if (logIdx !== null) bucket.indices.push(String(logIdx));
  };

  const logs = ctx.subtreeLogs(node, transferTopic);
  for (const l of logs) {
    if (!l || l.topics.length !== 3 || typeof l.data !== 'string' || l.data.length !== 66) continue;
    const from = topicAddr(l.topics[1]);
    const to = topicAddr(l.topics[2]);
    const amt = uint(word(l.data, 0));
    if (!from || !to || !amt || amt <= 0n || from === to) continue;
    if (l.emitter === ZERO_ADDRESS) continue;
    const isFromTarget = from === node.target || (allowMintOutflow && from === ZERO_ADDRESS);
    if (!isFromTarget || to === ZERO_ADDRESS || to === node.target) continue;
    if (expectedRecipient && to !== expectedRecipient) continue;
    addOutflow(l.emitter, to, amt, l.idx);
  }

  if (allowNativeOutflow) {
    for (const c of ctx.nodes) {
      if (!c.valid || c.kind !== 'call') continue;
      if (c === node || !isSubPath(node.path, c.path)) continue;
      if (c.sender !== node.target || !c.target || c.target === ZERO_ADDRESS || c.target === node.target) continue;
      const val = parseVal(c.value);
      if (val <= 0n) continue;
      if (expectedRecipient && c.target !== expectedRecipient) continue;
      addOutflow(ZERO_ADDRESS, c.target, val, null);
    }
  }

  if (byToken.size === 0) return undefined;

  const out = [];
  for (const tokenOut of [...byToken.keys()].sort()) {
    const bucket = byToken.get(tokenOut);
    if (bucket.amount <= 0n) continue;
    out.push({
      selector: node.selector,
      callPath: node.path,
      selectorTarget: node.target,
      poolAddress: node.target,
      poolId: null,
      poolNamespace: cfg.poolNamespace ?? null,
      innerSwapPath: null,
      tokenIn: null,
      tokenOut,
      recipient: bucket.recipient,
      receiptIndices: bucket.indices.join(','),
      receiptRoles: bucket.indices.map(() => 'out'),
      evidence: cfg.evidence ?? 'zero-in-out-claim',
      amountPoolOutRaw: String(bucket.amount),
      amountReceivedOutRaw: String(bucket.amount),
      calldata: typeof node.input === 'string' ? node.input.toLowerCase() : null,
    });
  }
  return out.length > 0 ? out : undefined;
}
