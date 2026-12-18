import { AbiCoder, concat, getAddress, getBytes, hexlify } from "ethers";

const ABI = AbiCoder.defaultAbiCoder();
const SOLVER_BATCH_MAGIC = 0xba7c1001n;
const SOLVER_PARAMETRIC_MAGIC = 0xba7c2001n;
const MAX_U128 = (1n << 128n) - 1n;
const PARABOLIC_SCALE = 1_000_000_000_000n; // 1e12
const PARABOLIC_SCALE_SQ = PARABOLIC_SCALE * PARABOLIC_SCALE; // 1e24

/**
 * Per-item gas ceiling inside SolverBatchProbe. Normal 2-5 hop arbitrage trials
 * consume ~180k-950k gas; any item reverting near this cap (or hitting an
 * observer anomaly) automatically falls back to standalone TX_GAS (16.77M)
 * simulation so zero false OOGs or altered observer verdicts can occur.
 */
export const SOLVER_BATCH_ITEM_GAS_CAP = 3_500_000n;
/**
 * Sized to EIP-7825 per-tx `TX_GAS` (16.77M) minus the 1.6M batch stop reserve:
 * 3-5 hop RuntimeAmountProgram trials average ~1.2M-1.6M gas, so 9 items fit in a
 * single outer call without overflowing into sequential `retryTail` round-trips.
 */
export const SOLVER_BATCH_MAX_ITEMS_PER_CALL = 4;
export const SOLVER_BATCH_MAX_CALLS_PER_SIM = 2;

interface AsmBuilder {
  op(...bytes: number[]): AsmBuilder;
  push1(v: number): AsmBuilder;
  push2(v: number): AsmBuilder;
  push3(v: number): AsmBuilder;
  push4(v: number): AsmBuilder;
  pushBig(v: bigint): AsmBuilder;
  pushAddr(addr: string): AsmBuilder;
  label(name: string): AsmBuilder;
  jump(name: string): AsmBuilder;
  jumpi(name: string): AsmBuilder;
}

function assembleEvm(build: (c: AsmBuilder) => void): string {
  const ops: number[] = [];
  const labels = new Map<string, number>();
  const refs: Array<[number, string]> = [];
  const ctx: AsmBuilder = {
    op(...bytes) {
      for (const b of bytes) ops.push(b);
      return ctx;
    },
    push1(v) {
      ops.push(0x60, v & 0xff);
      return ctx;
    },
    push2(v) {
      ops.push(0x61, (v >> 8) & 0xff, v & 0xff);
      return ctx;
    },
    push3(v) {
      ops.push(0x62, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff);
      return ctx;
    },
    push4(v) {
      ops.push(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
      return ctx;
    },
    pushBig(v) {
      if (v < 0n || v >= 1n << 256n) throw new Error(`pushBig out of range: ${v}`);
      if (v === 0n) {
        ops.push(0x5f);
        return ctx;
      }
      let hex = v.toString(16);
      if (hex.length % 2 !== 0) hex = "0" + hex;
      const bytes = Buffer.from(hex, "hex");
      ops.push(0x5f + bytes.length, ...bytes);
      return ctx;
    },
    pushAddr(addr) {
      ops.push(0x73, ...getBytes(addr));
      return ctx;
    },
    label(name) {
      labels.set(name, ops.length);
      ops.push(0x5b);
      return ctx;
    },
    jump(name) {
      ops.push(0x61, 0, 0);
      refs.push([ops.length - 2, name]);
      ops.push(0x56);
      return ctx;
    },
    jumpi(name) {
      ops.push(0x61, 0, 0);
      refs.push([ops.length - 2, name]);
      ops.push(0x57);
      return ctx;
    },
  };
  build(ctx);
  for (const [pos, name] of refs) {
    const dest = labels.get(name);
    if (dest === undefined) throw new Error(`missing EVM label ${name}`);
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return hexlify(Uint8Array.from(ops));
}

type EvmExpr = () => void;

function createStructuredAsm(c: AsmBuilder) {
  let uid = 0;
  const nextLabel = (prefix: string) => `${prefix}_${uid++}`;
  const k = (v: number | bigint): EvmExpr => () => c.pushBig(BigInt(v));
  const ml = (slot: number): EvmExpr => () => {
    c.pushBig(BigInt(slot)).op(0x51);
  };
  const mlAt = (addr: EvmExpr): EvmExpr => () => {
    addr();
    c.op(0x51);
  };
  const clAt = (off: EvmExpr): EvmExpr => () => {
    off();
    c.op(0x35);
  };
  const ms = (slot: number, val: EvmExpr): void => {
    val();
    c.pushBig(BigInt(slot)).op(0x52);
  };
  const msAt = (addr: EvmExpr, val: EvmExpr): void => {
    val();
    addr();
    c.op(0x52);
  };
  // EVM binary op where s[0] is left operand `a` and s[1] is right operand `b` (push b first, then a).
  const bin = (opcode: number, a: EvmExpr, b: EvmExpr): EvmExpr => () => {
    b();
    a();
    c.op(opcode);
  };
  const add = (a: EvmExpr, b: EvmExpr) => bin(0x01, a, b);
  const mul = (a: EvmExpr, b: EvmExpr) => bin(0x02, a, b);
  const sub = (a: EvmExpr, b: EvmExpr) => bin(0x03, a, b);
  const div = (a: EvmExpr, b: EvmExpr) => bin(0x04, a, b);
  const lt = (a: EvmExpr, b: EvmExpr) => bin(0x10, a, b);
  const gt = (a: EvmExpr, b: EvmExpr) => bin(0x11, a, b);
  const eq = (a: EvmExpr, b: EvmExpr) => bin(0x14, a, b);
  const and = (a: EvmExpr, b: EvmExpr) => bin(0x16, a, b);
  const or = (a: EvmExpr, b: EvmExpr) => bin(0x17, a, b);
  // EVM SHL/SHR pop shift=s[0], val=s[1] -> push val first, then shift.
  const shl = (val: EvmExpr, shift: EvmExpr): EvmExpr => () => {
    val();
    shift();
    c.op(0x1b);
  };
  const shr = (val: EvmExpr, shift: EvmExpr): EvmExpr => () => {
    val();
    shift();
    c.op(0x1c);
  };
  const iszero = (a: EvmExpr): EvmExpr => () => {
    a();
    c.op(0x15);
  };
  const le = (a: EvmExpr, b: EvmExpr) => iszero(gt(a, b));
  const ge = (a: EvmExpr, b: EvmExpr) => iszero(lt(a, b));
  const ne = (a: EvmExpr, b: EvmExpr) => iszero(eq(a, b));
  const calldatasize: EvmExpr = () => c.op(0x36);
  const returndatasize: EvmExpr = () => c.op(0x3d);
  const gasleft: EvmExpr = () => c.op(0x5a);

  const ifThen = (cond: EvmExpr, body: () => void): void => {
    const endLbl = nextLabel("if_end");
    cond();
    c.op(0x15).jumpi(endLbl);
    body();
    c.label(endLbl);
  };
  const ifElse = (cond: EvmExpr, thenBody: () => void, elseBody: () => void): void => {
    const elseLbl = nextLabel("if_else");
    const endLbl = nextLabel("if_end");
    cond();
    c.op(0x15).jumpi(elseLbl);
    thenBody();
    c.jump(endLbl);
    c.label(elseLbl);
    elseBody();
    c.label(endLbl);
  };
  const whileLoop = (cond: () => EvmExpr, body: (breakLbl: string) => void): void => {
    const topLbl = nextLabel("wh_top");
    const endLbl = nextLabel("wh_end");
    c.label(topLbl);
    cond()();
    c.op(0x15).jumpi(endLbl);
    body(endLbl);
    c.jump(topLbl);
    c.label(endLbl);
  };

  return {
    k,
    ml,
    mlAt,
    clAt,
    ms,
    msAt,
    add,
    mul,
    sub,
    div,
    lt,
    gt,
    le,
    ge,
    eq,
    ne,
    and,
    or,
    shl,
    shr,
    iszero,
    calldatasize,
    returndatasize,
    gasleft,
    ifThen,
    ifElse,
    whileLoop,
  };
}

const solverOwnerCodeCache = new Map<string, string>();

/**
 * Installed on `owner` ONLY inside `eth_simulateV1` stateOverrides (`validation: false`).
 * Preserves exact `tx.origin == owner` and `msg.sender == owner` at `BotVM`, measures
 * pre/post `profitToken.balanceOf(executor)` via STATICCALL inside the same child frame,
 * and reverts the child frame after packing `(magic, status, gasUsed, preBalance, postBalance, returnData)`
 * so pool reserves, flashloans, ticks, balances, and transient storage roll back 100% between trials.
 */
export function buildSolverBatchOwnerCode(executor: string): string {
  const cacheKey = executor.toLowerCase();
  const cached = solverOwnerCodeCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const code = assembleEvm((c) => {
    c.push1(0x04).op(0x36, 0x10).jumpi("stop");
    c.op(0x5f, 0x35).push1(0xe0).op(0x1c);
    c.op(0x80).push4(0xba7c1001).op(0x14).jumpi("probeOne");
    c.op(0x80).push4(0xba7c2000).op(0x14).jumpi("runParametricBatch");
    c.push4(0xba7c1000).op(0x14).jumpi("runBatch");
    c.op(0x5f, 0x5f, 0xfd);
    c.label("stop").op(0x00);

    // probeOne: [0xba7c1001:4][profitToken:32][gasCap:32][botvmCalldata:len]
    c.label("probeOne");
    c.op(0x50).op(0x33, 0x30, 0x14).jumpi("selfOk").op(0x5f, 0x5f, 0xfd);
    c.label("selfOk");
    c.push1(0x44).op(0x36, 0x10, 0x15).jumpi("sizeOk").op(0x5f, 0x5f, 0xfd);
    c.label("sizeOk");
    // mem[0x60] = profitToken
    c.push1(0x04).op(0x35).push1(0x60).op(0x52);
    // mem[0x00..0x24] = balanceOf(executor)
    c.push4(0x70a08231).push1(0xe0).op(0x1b, 0x5f, 0x52);
    c.pushAddr(executor).push1(0x04).op(0x52);
    // STATICCALL(gas, profitToken, 0, 0x24, 0x40, 0x20)
    c.push1(0x20)
      .push1(0x40)
      .push1(0x24)
      .op(0x5f)
      .push1(0x60)
      .op(0x51, 0x5a, 0xfa);
    c.op(0x3d).push1(0x20).op(0x14, 0x16).jumpi("preOk");
    c.jump("observerFailed");

    c.label("preOk");
    // mem[0x80] = preBalance
    c.push1(0x40).op(0x51).push1(0x80).op(0x52);
    // len = calldatasize - 0x44 -> mem[0x00], copy botvmCalldata to mem[0x0100]
    c.push1(0x44).op(0x36, 0x03).op(0x5f, 0x52);
    c.op(0x5f, 0x51).push1(0x44).push2(0x0100).op(0x37);
    // mem[0xc0] = gasBefore
    c.op(0x5a).push1(0xc0).op(0x52);
    // CALL(gasCap, executor, 0, 0x0100, len, 0, 0)
    c.op(0x5f, 0x5f)
      .op(0x5f, 0x51)
      .push2(0x0100)
      .op(0x5f)
      .pushAddr(executor)
      .push1(0x24)
      .op(0x35, 0xf1);
    c.push1(0xe0).op(0x52);
    // mem[0xc0] = gasBefore - gasAfter
    c.op(0x5a).push1(0xc0).op(0x51).op(0x03).push1(0xc0).op(0x52);

    c.push1(0xe0).op(0x51).jumpi("mainSuccess");
    // Main reverted (status = 0): pack [magic, 0, gasUsed, preBalance, 0, retLen, returnData] and REVERT
    c.push4(0xba7c1001).push3(0x010000).op(0x52);
    c.op(0x5f).push3(0x010020).op(0x52);
    c.push1(0xc0).op(0x51).push3(0x010040).op(0x52);
    c.push1(0x80).op(0x51).push3(0x010060).op(0x52);
    c.op(0x5f).push3(0x010080).op(0x52);
    c.op(0x3d).push3(0x0100a0).op(0x52);
    c.op(0x3d, 0x5f).push3(0x0100c0).op(0x3e);
    c.op(0x3d).push1(0xc0).op(0x01).push3(0x010000).op(0xfd);

    c.label("mainSuccess");
    // Measure postBalance via STATICCALL(gas, profitToken, 0, 0x24, 0x40, 0x20)
    c.push4(0x70a08231).push1(0xe0).op(0x1b, 0x5f, 0x52);
    c.pushAddr(executor).push1(0x04).op(0x52);
    c.push1(0x20)
      .push1(0x40)
      .push1(0x24)
      .op(0x5f)
      .push1(0x60)
      .op(0x51, 0x5a, 0xfa);
    c.op(0x3d).push1(0x20).op(0x14, 0x16).jumpi("postOk");
    c.jump("observerFailed");

    c.label("postOk");
    c.push1(0x40).op(0x51).push3(0x010080).op(0x52);
    c.push4(0xba7c1001).push3(0x010000).op(0x52);
    c.push1(0x01).push3(0x010020).op(0x52);
    c.push1(0xc0).op(0x51).push3(0x010040).op(0x52);
    c.push1(0x80).op(0x51).push3(0x010060).op(0x52);
    c.op(0x5f).push3(0x0100a0).op(0x52);
    c.push1(0xc0).push3(0x010000).op(0xfd);

    c.label("observerFailed");
    c.push4(0xba7c1001).push3(0x010000).op(0x52);
    c.push1(0x02).push3(0x010020).op(0x52);
    c.op(0x5f).push3(0x010040).op(0x52);
    c.op(0x5f).push3(0x010060).op(0x52);
    c.op(0x5f).push3(0x010080).op(0x52);
    c.op(0x5f).push3(0x0100a0).op(0x52);
    c.push1(0xc0).push3(0x010000).op(0xfd);

    // runBatch: stream of [profitToken:32][gasCap:32][len:32][botvmCalldata:len]
    c.label("runBatch");
    c.push1(0x04).op(0x5f, 0x52);
    c.op(0x5f).push1(0x20).op(0x52);
    c.push3(0x010020).push1(0x40).op(0x52);

    c.label("batchLoop");
    c.op(0x36).op(0x5f, 0x51).op(0x10).jumpi("batchBody");
    c.jump("batchFinish");
    c.label("batchBody");
    c.op(0x36).op(0x5f, 0x51).push1(0x60).op(0x01).op(0x11).jumpi("batchFinish");
    c.op(0x5f, 0x51, 0x35).push1(0x60).op(0x52);
    c.op(0x5f, 0x51).push1(0x20).op(0x01, 0x35).push1(0x80).op(0x52);
    c.op(0x5f, 0x51).push1(0x40).op(0x01, 0x35).push1(0xa0).op(0x52);
    c.push2(0xfd00).push1(0xa0).op(0x51).push1(0x44).op(0x01).op(0x11).jumpi("batchFinish");
    c.push3(0x186a00).op(0x5a, 0x10).jumpi("batchFinish");

    c.push4(0xba7c1001).push1(0xe0).op(0x1b).push2(0x0100).op(0x52);
    c.push1(0x60).op(0x51).push2(0x0104).op(0x52);
    c.push1(0x80).op(0x51).push2(0x0124).op(0x52);
    c.push1(0xa0).op(0x51).op(0x5f, 0x51).push1(0x60).op(0x01).push2(0x0144).op(0x37);
    c.op(0x5f, 0x5f)
      .push1(0xa0)
      .op(0x51)
      .push1(0x44)
      .op(0x01)
      .push2(0x0100)
      .op(0x5f, 0x30)
      .push2(0xea60)
      .op(0x5a, 0x03)
      .op(0xf1);
    c.jumpi("batchFinish");
    c.push1(0xc0).op(0x3d, 0x10).jumpi("batchFinish");
    c.push1(0x20).op(0x5f).push1(0xc0).op(0x3e);
    c.push1(0xc0).op(0x51).push4(0xba7c1001).op(0x14, 0x15).jumpi("batchFinish");
    c.push1(0x40)
      .op(0x51)
      .op(0x3d, 0x81, 0x52)
      .op(0x3d, 0x5f)
      .op(0x82)
      .push1(0x20)
      .op(0x01)
      .op(0x3e);
    c.op(0x3d).push1(0x20).op(0x01).op(0x01).push1(0x40).op(0x52);
    c.push1(0x20).op(0x51).push1(0x01).op(0x01).push1(0x20).op(0x52);
    c.op(0x5f, 0x51).push1(0x60).op(0x01).push1(0xa0).op(0x51).op(0x01).op(0x5f, 0x52);
    c.jump("batchLoop");
    c.label("batchFinish");
    c.push1(0x20).op(0x51).push3(0x010000).op(0x52);
    c.push3(0x010000).push1(0x40).op(0x51).op(0x03).push3(0x010000).op(0xf3);

    // -------------------------------------------------------------------------
    // runParametricBatch (0xba7c2000):
    // In-EVM 1-RTT coarse grid + 4-point parabolic fine search (`selectParabolicGuidedProbes`)
    // over parametric BotVM v4 cycle templates, reusing `probeOne` (0xba7c1001) child rollback frames.
    // -------------------------------------------------------------------------
    c.label("runParametricBatch");
    c.op(0x50); // pop selector copy
    const s = createStructuredAsm(c);
    const {
      k, ml, mlAt, clAt, ms, msAt,
      add, mul, sub, div, lt, gt, le, ge, eq, ne, and, or, shl, shr, iszero,
      calldatasize, returndatasize, gasleft,
      ifThen, ifElse, whileLoop,
    } = s;

    const V_CD_POS = 0x0200;
    const V_PROCESSED = 0x0220;
    const V_OUT_PTR = 0x0240;
    const V_PROFIT_TOKEN = 0x0260;
    const V_GAS_CAP = 0x0280;
    const V_MAX_AMT = 0x02a0;
    const V_PATCH_COUNT = 0x02c0;
    const V_COARSE_COUNT = 0x02e0;
    const V_FINE_COUNT = 0x0300;
    const V_TMPL_LEN = 0x0320;
    const V_PATCH_CD_OFF = 0x0340;
    const V_COARSE_CD_OFF = 0x0360;
    const V_TMPL_CD_OFF = 0x0380;
    const V_NEXT_CD_POS = 0x03a0;
    const V_BEST_STATUS = 0x03c0;
    const V_BEST_AMT = 0x03e0;
    const V_BEST_GAS = 0x0400;
    const V_BEST_PRE = 0x0420;
    const V_BEST_POST = 0x0440;
    const V_BEST_PROFIT = 0x0460;
    const V_BEST_COARSE_IDX = 0x0480;
    const V_TRIALS_RUN = 0x04a0;
    const V_SEED_STATUS = 0x04c0;
    const V_ANOMALY = 0x04e0;
    const V_CUR_LO = 0x0500;
    const V_CUR_HI = 0x0520;
    const V_CUR_BEST = 0x0540;
    const V_POS_COUNT = 0x0560;
    const V_POS_BEST_IDX = 0x0580;
    const V_X_VERTEX = 0x05a0;
    const V_CHOSEN_COUNT = 0x05c0;
    const V_IDX = 0x05e0;

    const V_J = 0x0600;
    const V_CAND = 0x0620;
    const V_VALID = 0x0640;
    const V_X0 = 0x0660;
    const V_Y0 = 0x0680;
    const V_X1 = 0x06a0;
    const V_Y1 = 0x06c0;
    const V_X2 = 0x06e0;
    const V_Y2 = 0x0700;
    const V_DX0 = 0x0720;
    const V_DX2 = 0x0740;
    const V_DY10 = 0x0760;
    const V_DY12 = 0x0780;
    const V_DENOM = 0x07a0;
    const V_TERMA = 0x07c0;
    const V_TERMB = 0x07e0;
    const V_X1S = 0x0800;
    const V_Y1S = 0x0820;
    const V_Y2S = 0x0840;
    const V_SCALEY = 0x0860;
    const V_DELTA = 0x0880;
    const V_SPAN = 0x08a0;
    const V_TRIAL_ST = 0x08c0;
    const V_TRIAL_GAS = 0x08e0;
    const V_TRIAL_PRE = 0x0900;
    const V_TRIAL_POST = 0x0920;
    const V_TRIAL_PROFIT = 0x0940;
    const V_CALL_OK = 0x0960;
    const V_PTR = 0x0980;
    const V_HI_PROF = 0x09a0;

    const RET_BUF = 0x0a00;        // 6 words (0x0a00..0x0abf)
    const COARSE_AMT_ARR = 0x0b00; // 16 words (0x0b00..0x0cff)
    const COARSE_PROF_ARR = 0x0d00;// 16 words (0x0d00..0x0eff)
    const POS_X_ARR = 0x0f00;      // 16 words (0x0f00..0x10ff)
    const POS_Y_ARR = 0x1100;      // 16 words (0x1100..0x12ff)
    const CHOSEN_ARR = 0x1300;     // 8 words  (0x1300..0x13ff)
    const PROBE_BUF = 0x2000;      // 0x2000..0x11fff (64 KB)
    const PROBE_PAYLOAD = 0x2044;  // PROBE_BUF + 68
    const OUT_BASE = 0x20000;      // mem[OUT_BASE] = processedCount
    const OUT_DATA = 0x20020;      // 13 words (416 B) per processed cycle

    const arrAddr = (base: number, idxExpr: EvmExpr): EvmExpr =>
      add(k(base), shl(idxExpr, k(5)));

    const emitEvalTrial = (amtExpr: EvmExpr): void => {
      ms(V_CAND, amtExpr);
      ms(V_TRIAL_ST, k(2));
      ms(V_TRIAL_GAS, k(0));
      ms(V_TRIAL_PRE, k(0));
      ms(V_TRIAL_POST, k(0));
      ms(V_TRIAL_PROFIT, k(0));

      ifElse(
        or(iszero(ml(V_CAND)), ne(shr(ml(V_CAND), k(128)), k(0))),
        () => {
          ms(V_ANOMALY, k(1));
        },
        () => {
          // Patch every 16-byte uint128 amount slot in PROBE_PAYLOAD.
          ms(V_J, k(0));
          whileLoop(
            () => lt(ml(V_J), ml(V_PATCH_COUNT)),
            (brk) => {
              const off16 = clAt(add(ml(V_PATCH_CD_OFF), shl(ml(V_J), k(5))));
              ms(V_DELTA, off16);
              ifThen(gt(add(ml(V_DELTA), k(16)), ml(V_TMPL_LEN)), () => {
                ms(V_ANOMALY, k(1));
                c.jump(brk);
              });
              ms(V_PTR, add(k(PROBE_PAYLOAD), ml(V_DELTA)));
              const oldWord = mlAt(ml(V_PTR));
              const low128 = shr(shl(oldWord, k(128)), k(128));
              msAt(ml(V_PTR), or(shl(ml(V_CAND), k(128)), low128));
              ms(V_J, add(ml(V_J), k(1)));
            },
          );

          ifThen(iszero(ml(V_ANOMALY)), () => {
            // Child call to self.probeOne(profitToken, gasCap, patchedTemplate):
            // CALL(gasleft - 60_000, address(this), 0, PROBE_BUF, 0x44 + templateLen, 0, 0)
            c.op(0x5f, 0x5f);
            add(k(0x44), ml(V_TMPL_LEN))();
            c.push2(PROBE_BUF).op(0x5f, 0x30);
            sub(gasleft, k(60_000))();
            c.op(0xf1);
            c.push2(V_CALL_OK).op(0x52);

            ifElse(
              or(ne(ml(V_CALL_OK), k(0)), lt(returndatasize, k(0xc0))),
              () => {
                ms(V_ANOMALY, k(1));
              },
              () => {
                // RETURNDATACOPY(RET_BUF, 0, 0xc0)
                c.push1(0xc0).op(0x5f).push2(RET_BUF).op(0x3e);
                ifElse(
                  ne(ml(RET_BUF), k(SOLVER_BATCH_MAGIC)),
                  () => {
                    ms(V_ANOMALY, k(1));
                  },
                  () => {
                    ms(V_TRIALS_RUN, add(ml(V_TRIALS_RUN), k(1)));
                    ms(V_TRIAL_ST, ml(RET_BUF + 0x20));
                    ms(V_TRIAL_GAS, ml(RET_BUF + 0x40));
                    ms(V_TRIAL_PRE, ml(RET_BUF + 0x60));
                    ms(V_TRIAL_POST, ml(RET_BUF + 0x80));
                    // Treat reverts within 150k of gasCap as nearGasCap anomaly (triggers standalone fallback).
                    ifThen(
                      and(
                        eq(ml(V_TRIAL_ST), k(0)),
                        and(
                          gt(ml(V_GAS_CAP), k(150_000)),
                          ge(ml(V_TRIAL_GAS), sub(ml(V_GAS_CAP), k(150_000))),
                        ),
                      ),
                      () => {
                        ms(V_TRIAL_ST, k(2));
                      },
                    );
                    ifElse(
                      eq(ml(V_TRIAL_ST), k(2)),
                      () => {
                        ms(V_ANOMALY, k(1));
                      },
                      () => {
                        ifThen(
                          and(eq(ml(V_TRIAL_ST), k(1)), gt(ml(V_TRIAL_POST), ml(V_TRIAL_PRE))),
                          () => {
                            ms(V_TRIAL_PROFIT, sub(ml(V_TRIAL_POST), ml(V_TRIAL_PRE)));
                          },
                        );
                      },
                    );
                  },
                );
              },
            );
          });
        },
      );
    };

    const emitTryAddProbe = (candExpr: EvmExpr): void => {
      ms(V_CAND, candExpr);
      ms(
        V_VALID,
        and(
          lt(ml(V_CHOSEN_COUNT), ml(V_FINE_COUNT)),
          and(gt(ml(V_CAND), ml(V_CUR_LO)), lt(ml(V_CAND), ml(V_CUR_HI))),
        ),
      );
      ifThen(ml(V_VALID), () => {
        ms(V_J, k(0));
        whileLoop(
          () => and(ml(V_VALID), lt(ml(V_J), ml(V_COARSE_COUNT))),
          () => {
            ifThen(eq(mlAt(arrAddr(COARSE_AMT_ARR, ml(V_J))), ml(V_CAND)), () => {
              ms(V_VALID, k(0));
            });
            ms(V_J, add(ml(V_J), k(1)));
          },
        );
        ms(V_J, k(0));
        whileLoop(
          () => and(ml(V_VALID), lt(ml(V_J), ml(V_CHOSEN_COUNT))),
          () => {
            ifThen(eq(mlAt(arrAddr(CHOSEN_ARR, ml(V_J))), ml(V_CAND)), () => {
              ms(V_VALID, k(0));
            });
            ms(V_J, add(ml(V_J), k(1)));
          },
        );
        ifThen(ml(V_VALID), () => {
          msAt(arrAddr(CHOSEN_ARR, ml(V_CHOSEN_COUNT)), ml(V_CAND));
          ms(V_CHOSEN_COUNT, add(ml(V_CHOSEN_COUNT), k(1)));
        });
      });
    };

    ms(V_CD_POS, k(0x04));
    ms(V_PROCESSED, k(0));
    ms(V_OUT_PTR, k(OUT_DATA));

    whileLoop(
      () => lt(ml(V_CD_POS), calldatasize),
      (breakOuter) => {
        // Require header (7 words = 0xe0 bytes) inside calldata.
        ifThen(gt(add(ml(V_CD_POS), k(0xe0)), calldatasize), () => c.jump(breakOuter));
        // Stop reserve: 2.8M gas before starting subsequent cycles (1.6M for the first cycle).
        ifElse(
          gt(ml(V_PROCESSED), k(0)),
          () => {
            ifThen(lt(gasleft, k(2_800_000)), () => c.jump(breakOuter));
          },
          () => {
            ifThen(lt(gasleft, k(1_600_000)), () => c.jump(breakOuter));
          },
        );

        ms(V_PROFIT_TOKEN, clAt(ml(V_CD_POS)));
        ms(V_GAS_CAP, clAt(add(ml(V_CD_POS), k(0x20))));
        ms(V_MAX_AMT, clAt(add(ml(V_CD_POS), k(0x40))));
        ms(V_PATCH_COUNT, clAt(add(ml(V_CD_POS), k(0x60))));
        ms(V_COARSE_COUNT, clAt(add(ml(V_CD_POS), k(0x80))));
        ms(V_FINE_COUNT, clAt(add(ml(V_CD_POS), k(0xa0))));
        ms(V_TMPL_LEN, clAt(add(ml(V_CD_POS), k(0xc0))));

        // Bounds validation on counts & template length.
        ifThen(
          or(
            or(iszero(ml(V_PATCH_COUNT)), gt(ml(V_PATCH_COUNT), k(32))),
            or(
              or(iszero(ml(V_COARSE_COUNT)), gt(ml(V_COARSE_COUNT), k(16))),
              or(gt(ml(V_FINE_COUNT), k(4)), gt(add(ml(V_TMPL_LEN), k(0x44)), k(0xfd00))),
            ),
          ),
          () => c.jump(breakOuter),
        );

        ms(V_PATCH_CD_OFF, add(ml(V_CD_POS), k(0xe0)));
        ms(V_COARSE_CD_OFF, add(ml(V_PATCH_CD_OFF), shl(ml(V_PATCH_COUNT), k(5))));
        ms(V_TMPL_CD_OFF, add(ml(V_COARSE_CD_OFF), shl(ml(V_COARSE_COUNT), k(5))));
        ms(V_NEXT_CD_POS, add(ml(V_TMPL_CD_OFF), ml(V_TMPL_LEN)));
        ifThen(gt(ml(V_NEXT_CD_POS), calldatasize), () => c.jump(breakOuter));

        // Stage `probeOne` envelope header + templateCalldata once per cycle:
        // [0xba7c1001:4][profitToken:32][gasCap:32][templateCalldata:templateLen][0:32]
        ms(PROBE_BUF, shl(k(0xba7c1001), k(224)));
        ms(PROBE_BUF + 0x04, ml(V_PROFIT_TOKEN));
        ms(PROBE_BUF + 0x24, ml(V_GAS_CAP));
        // CALLDATACOPY(PROBE_PAYLOAD, V_TMPL_CD_OFF, V_TMPL_LEN)
        ml(V_TMPL_LEN)();
        ml(V_TMPL_CD_OFF)();
        c.push2(PROBE_PAYLOAD).op(0x37);
        // Zero 32 bytes right after templateCalldata so unaligned MLOADs near end are clean.
        msAt(add(k(PROBE_PAYLOAD), ml(V_TMPL_LEN)), k(0));

        // Reset per-cycle state.
        ms(V_BEST_STATUS, k(0));
        ms(V_BEST_AMT, clAt(ml(V_COARSE_CD_OFF)));
        ms(V_BEST_GAS, k(0));
        ms(V_BEST_PRE, k(0));
        ms(V_BEST_POST, k(0));
        ms(V_BEST_PROFIT, k(0));
        ms(V_BEST_COARSE_IDX, k(0));
        ms(V_TRIALS_RUN, k(0));
        ms(V_SEED_STATUS, k(2));
        ms(V_ANOMALY, k(0));
        ms(V_POS_COUNT, k(0));
        ms(V_POS_BEST_IDX, k(0));
        ms(V_X_VERTEX, k(0));
        ms(V_CHOSEN_COUNT, k(0));
        ms(CHOSEN_ARR, k(0));
        ms(CHOSEN_ARR + 0x20, k(0));
        ms(CHOSEN_ARR + 0x40, k(0));
        ms(CHOSEN_ARR + 0x60, k(0));

        // 1. Evaluate all coarse grid points (sorted ascending).
        ms(V_IDX, k(0));
        whileLoop(
          () => and(iszero(ml(V_ANOMALY)), lt(ml(V_IDX), ml(V_COARSE_COUNT))),
          (brkCoarse) => {
            ifThen(and(gt(ml(V_IDX), k(0)), lt(gasleft, k(900_000))), () => {
              ms(V_ANOMALY, k(1));
              c.jump(brkCoarse);
            });
            const amt = clAt(add(ml(V_COARSE_CD_OFF), shl(ml(V_IDX), k(5))));
            msAt(arrAddr(COARSE_AMT_ARR, ml(V_IDX)), amt);
            emitEvalTrial(mlAt(arrAddr(COARSE_AMT_ARR, ml(V_IDX))));
            msAt(arrAddr(COARSE_PROF_ARR, ml(V_IDX)), ml(V_TRIAL_PROFIT));

            ifThen(iszero(ml(V_IDX)), () => {
              ms(V_SEED_STATUS, ml(V_TRIAL_ST));
              ms(V_BEST_GAS, ml(V_TRIAL_GAS));
              ms(V_BEST_PRE, ml(V_TRIAL_PRE));
              ms(V_BEST_POST, ml(V_TRIAL_POST));
            });

            ifThen(eq(ml(V_TRIAL_ST), k(1)), () => {
              ifElse(
                iszero(ml(V_BEST_STATUS)),
                () => {
                  ms(V_BEST_STATUS, k(1));
                  ms(V_BEST_AMT, mlAt(arrAddr(COARSE_AMT_ARR, ml(V_IDX))));
                  ms(V_BEST_GAS, ml(V_TRIAL_GAS));
                  ms(V_BEST_PRE, ml(V_TRIAL_PRE));
                  ms(V_BEST_POST, ml(V_TRIAL_POST));
                  ms(V_BEST_PROFIT, ml(V_TRIAL_PROFIT));
                  ms(V_BEST_COARSE_IDX, ml(V_IDX));
                },
                () => {
                  ifThen(gt(ml(V_TRIAL_PROFIT), ml(V_BEST_PROFIT)), () => {
                    ms(V_BEST_AMT, mlAt(arrAddr(COARSE_AMT_ARR, ml(V_IDX))));
                    ms(V_BEST_GAS, ml(V_TRIAL_GAS));
                    ms(V_BEST_PRE, ml(V_TRIAL_PRE));
                    ms(V_BEST_POST, ml(V_TRIAL_POST));
                    ms(V_BEST_PROFIT, ml(V_TRIAL_PROFIT));
                    ms(V_BEST_COARSE_IDX, ml(V_IDX));
                  });
                },
              );
            });

            ifThen(gt(ml(V_TRIAL_PROFIT), k(0)), () => {
              msAt(arrAddr(POS_X_ARR, ml(V_POS_COUNT)), mlAt(arrAddr(COARSE_AMT_ARR, ml(V_IDX))));
              msAt(arrAddr(POS_Y_ARR, ml(V_POS_COUNT)), ml(V_TRIAL_PROFIT));
              ifThen(
                and(
                  eq(ml(V_TRIAL_PROFIT), ml(V_BEST_PROFIT)),
                  eq(mlAt(arrAddr(COARSE_AMT_ARR, ml(V_IDX))), ml(V_BEST_AMT)),
                ),
                () => {
                  ms(V_POS_BEST_IDX, ml(V_POS_COUNT));
                },
              );
              ms(V_POS_COUNT, add(ml(V_POS_COUNT), k(1)));
            });

            ms(V_IDX, add(ml(V_IDX), k(1)));
          },
        );

        // 2. If coarse search found a strictly profitable point, compute 4 parabolic fine probes & evaluate!
        ifThen(
          and(
            iszero(ml(V_ANOMALY)),
            and(gt(ml(V_BEST_PROFIT), k(0)), gt(ml(V_FINE_COUNT), k(0))),
          ),
          () => {
            ms(V_CUR_BEST, ml(V_BEST_AMT));
            ifElse(
              gt(ml(V_BEST_COARSE_IDX), k(0)),
              () => {
                ms(V_CUR_LO, mlAt(arrAddr(COARSE_AMT_ARR, sub(ml(V_BEST_COARSE_IDX), k(1)))));
              },
              () => {
                ms(V_CUR_LO, div(ml(V_CUR_BEST), k(3)));
              },
            );
            ifElse(
              lt(add(ml(V_BEST_COARSE_IDX), k(1)), ml(V_COARSE_COUNT)),
              () => {
                ms(V_CUR_HI, mlAt(arrAddr(COARSE_AMT_ARR, add(ml(V_BEST_COARSE_IDX), k(1)))));
              },
              () => {
                ms(V_CUR_HI, mul(ml(V_CUR_BEST), k(3)));
              },
            );
            ifThen(gt(ml(V_CUR_HI), k(MAX_U128)), () => {
              ms(V_CUR_HI, k(MAX_U128));
            });
            ifThen(and(gt(ml(V_MAX_AMT), k(0)), gt(ml(V_CUR_HI), ml(V_MAX_AMT))), () => {
              ms(V_CUR_HI, ml(V_MAX_AMT));
            });

            ifThen(gt(ml(V_CUR_HI), add(ml(V_CUR_LO), k(1))), () => {
              // 2a. Estimate concave parabolic vertex `xVertex` inside (curLo, curHi) (1e12 fixed-point).
              ifThen(ge(ml(V_POS_COUNT), k(2)), () => {
                // Case 1: 3-point interior parabola bracketing posBestIdx.
                ifThen(
                  and(
                    gt(ml(V_POS_BEST_IDX), k(0)),
                    lt(add(ml(V_POS_BEST_IDX), k(1)), ml(V_POS_COUNT)),
                  ),
                  () => {
                    ms(V_X0, mlAt(arrAddr(POS_X_ARR, sub(ml(V_POS_BEST_IDX), k(1)))));
                    ms(V_Y0, mlAt(arrAddr(POS_Y_ARR, sub(ml(V_POS_BEST_IDX), k(1)))));
                    ms(V_X1, mlAt(arrAddr(POS_X_ARR, ml(V_POS_BEST_IDX))));
                    ms(V_Y1, mlAt(arrAddr(POS_Y_ARR, ml(V_POS_BEST_IDX))));
                    ms(V_X2, mlAt(arrAddr(POS_X_ARR, add(ml(V_POS_BEST_IDX), k(1)))));
                    ms(V_Y2, mlAt(arrAddr(POS_Y_ARR, add(ml(V_POS_BEST_IDX), k(1)))));

                    ms(V_DX0, div(mul(sub(ml(V_X1), ml(V_X0)), k(PARABOLIC_SCALE)), ml(V_X2)));
                    ms(V_DX2, div(mul(sub(ml(V_X2), ml(V_X1)), k(PARABOLIC_SCALE)), ml(V_X2)));
                    ms(V_DY10, sub(k(PARABOLIC_SCALE), div(mul(ml(V_Y0), k(PARABOLIC_SCALE)), ml(V_Y1))));
                    ms(V_DY12, sub(k(PARABOLIC_SCALE), div(mul(ml(V_Y2), k(PARABOLIC_SCALE)), ml(V_Y1))));
                    ms(
                      V_DENOM,
                      mul(k(2), add(mul(ml(V_DX0), ml(V_DY12)), mul(ml(V_DX2), ml(V_DY10)))),
                    );
                    ifThen(gt(ml(V_DENOM), k(PARABOLIC_SCALE)), () => {
                      ms(V_TERMA, mul(mul(ml(V_DX0), ml(V_DX0)), ml(V_DY12)));
                      ms(V_TERMB, mul(mul(ml(V_DX2), ml(V_DX2)), ml(V_DY10)));
                      ms(V_X1S, div(mul(ml(V_X1), k(PARABOLIC_SCALE)), ml(V_X2)));
                      ms(V_CAND, k(0));
                      ifElse(
                        ge(ml(V_TERMA), ml(V_TERMB)),
                        () => {
                          ms(
                            V_DELTA,
                            div(
                              add(sub(ml(V_TERMA), ml(V_TERMB)), div(ml(V_DENOM), k(2))),
                              ml(V_DENOM),
                            ),
                          );
                          ifThen(gt(ml(V_X1S), ml(V_DELTA)), () => {
                            ms(
                              V_CAND,
                              div(mul(ml(V_X2), sub(ml(V_X1S), ml(V_DELTA))), k(PARABOLIC_SCALE)),
                            );
                          });
                        },
                        () => {
                          ms(
                            V_DELTA,
                            div(
                              add(sub(ml(V_TERMB), ml(V_TERMA)), div(ml(V_DENOM), k(2))),
                              ml(V_DENOM),
                            ),
                          );
                          ms(
                            V_CAND,
                            div(mul(ml(V_X2), add(ml(V_X1S), ml(V_DELTA))), k(PARABOLIC_SCALE)),
                          );
                        },
                      );
                      ifThen(and(gt(ml(V_CAND), ml(V_CUR_LO)), lt(ml(V_CAND), ml(V_CUR_HI))), () => {
                        ms(V_X_VERTEX, ml(V_CAND));
                      });
                    });
                  },
                );

                // Case 2: Zero-anchored AMM parabola through (0, 0), (x1, y1), (x2, y2).
                ifThen(iszero(ml(V_X_VERTEX)), () => {
                  ifElse(
                    gt(ml(V_POS_BEST_IDX), k(0)),
                    () => {
                      ms(V_X1, mlAt(arrAddr(POS_X_ARR, sub(ml(V_POS_BEST_IDX), k(1)))));
                      ms(V_Y1, mlAt(arrAddr(POS_Y_ARR, sub(ml(V_POS_BEST_IDX), k(1)))));
                      ms(V_X2, mlAt(arrAddr(POS_X_ARR, ml(V_POS_BEST_IDX))));
                      ms(V_Y2, mlAt(arrAddr(POS_Y_ARR, ml(V_POS_BEST_IDX))));
                    },
                    () => {
                      ms(V_X1, mlAt(arrAddr(POS_X_ARR, k(0))));
                      ms(V_Y1, mlAt(arrAddr(POS_Y_ARR, k(0))));
                      ms(V_X2, mlAt(arrAddr(POS_X_ARR, k(1))));
                      ms(V_Y2, mlAt(arrAddr(POS_Y_ARR, k(1))));
                    },
                  );
                  ifElse(
                    gt(ml(V_Y1), ml(V_Y2)),
                    () => ms(V_SCALEY, ml(V_Y1)),
                    () => ms(V_SCALEY, ml(V_Y2)),
                  );
                  ms(V_X1S, div(mul(ml(V_X1), k(PARABOLIC_SCALE)), ml(V_X2)));
                  ifThen(and(gt(ml(V_X1S), k(0)), lt(ml(V_X1S), k(PARABOLIC_SCALE))), () => {
                    ms(V_Y1S, div(mul(ml(V_Y1), k(PARABOLIC_SCALE)), ml(V_SCALEY)));
                    ms(V_Y2S, div(mul(ml(V_Y2), k(PARABOLIC_SCALE)), ml(V_SCALEY)));
                    // lhs = y1s * S, rhs = y2s * x1s; strictly concave iff lhs > rhs + x1s.
                    ms(V_TERMA, mul(ml(V_Y1S), k(PARABOLIC_SCALE)));
                    ms(V_TERMB, mul(ml(V_Y2S), ml(V_X1S)));
                    ifThen(gt(ml(V_TERMA), add(ml(V_TERMB), ml(V_X1S))), () => {
                      ms(V_DENOM, mul(k(2), sub(ml(V_TERMA), ml(V_TERMB))));
                      const num2 = sub(
                        mul(ml(V_Y1S), k(PARABOLIC_SCALE_SQ)),
                        mul(ml(V_Y2S), mul(ml(V_X1S), ml(V_X1S))),
                      );
                      ms(V_DELTA, div(add(num2, div(ml(V_DENOM), k(2))), ml(V_DENOM)));
                      ms(V_CAND, div(mul(ml(V_X2), ml(V_DELTA)), k(PARABOLIC_SCALE)));
                      ifThen(and(gt(ml(V_CAND), ml(V_CUR_LO)), lt(ml(V_CAND), ml(V_CUR_HI))), () => {
                        ms(V_X_VERTEX, ml(V_CAND));
                      });
                    });
                  });
                });
              });

              // 2b. Select up to `fineCount` probes matching `selectParabolicGuidedProbes`.
              ifElse(
                ne(ml(V_X_VERTEX), k(0)),
                () => {
                  emitTryAddProbe(ml(V_X_VERTEX));
                  emitTryAddProbe(div(mul(ml(V_X_VERTEX), k(88)), k(100)));
                  emitTryAddProbe(div(mul(ml(V_X_VERTEX), k(112)), k(100)));
                  ifElse(
                    and(lt(ml(V_X_VERTEX), ml(V_CUR_BEST)), gt(ml(V_CUR_HI), ml(V_CUR_BEST))),
                    () => {
                      ms(V_SPAN, sub(ml(V_CUR_HI), ml(V_CUR_BEST)));
                      ifElse(
                        ge(ml(V_CUR_HI), mul(ml(V_CUR_BEST), k(4))),
                        () => emitTryAddProbe(add(ml(V_CUR_BEST), div(ml(V_SPAN), k(6)))),
                        () => emitTryAddProbe(add(ml(V_CUR_BEST), div(ml(V_SPAN), k(3)))),
                      );
                    },
                    () => {
                      ifThen(gt(ml(V_CUR_BEST), ml(V_CUR_LO)), () => {
                        emitTryAddProbe(
                          add(ml(V_CUR_LO), div(sub(ml(V_CUR_BEST), ml(V_CUR_LO)), k(2))),
                        );
                      });
                    },
                  );
                },
                () => {
                  ifThen(
                    and(
                      and(lt(ml(V_CUR_LO), ml(V_CUR_BEST)), lt(ml(V_CUR_BEST), ml(V_CUR_HI))),
                      and(ge(ml(V_CUR_HI), mul(ml(V_CUR_BEST), k(4))), ge(ml(V_FINE_COUNT), k(4))),
                    ),
                    () => {
                      ms(V_HI_PROF, k(0));
                      ms(V_J, k(0));
                      whileLoop(
                        () => lt(ml(V_J), ml(V_COARSE_COUNT)),
                        () => {
                          ifThen(eq(mlAt(arrAddr(COARSE_AMT_ARR, ml(V_J))), ml(V_CUR_HI)), () => {
                            ms(V_HI_PROF, mlAt(arrAddr(COARSE_PROF_ARR, ml(V_J))));
                          });
                          ms(V_J, add(ml(V_J), k(1)));
                        },
                      );
                      ifThen(and(eq(ml(V_POS_COUNT), k(1)), iszero(ml(V_HI_PROF))), () => {
                        ms(V_SPAN, sub(ml(V_CUR_HI), ml(V_CUR_BEST)));
                        emitTryAddProbe(
                          add(ml(V_CUR_LO), div(sub(ml(V_CUR_BEST), ml(V_CUR_LO)), k(2))),
                        );
                        emitTryAddProbe(add(ml(V_CUR_BEST), div(ml(V_SPAN), k(8))));
                        emitTryAddProbe(add(ml(V_CUR_BEST), div(ml(V_SPAN), k(4))));
                        emitTryAddProbe(add(ml(V_CUR_BEST), div(mul(ml(V_SPAN), k(7)), k(16))));
                      });
                    },
                  );
                },
              );

              // Fallback to `selectParallelSectionProbes` for any remaining slots.
              ifThen(lt(ml(V_CHOSEN_COUNT), ml(V_FINE_COUNT)), () => {
                ifThen(
                  and(
                    and(lt(ml(V_CUR_LO), ml(V_CUR_BEST)), lt(ml(V_CUR_BEST), ml(V_CUR_HI))),
                    ge(ml(V_FINE_COUNT), k(4)),
                  ),
                  () => {
                    ms(V_SPAN, sub(ml(V_CUR_BEST), ml(V_CUR_LO)));
                    emitTryAddProbe(add(ml(V_CUR_LO), div(ml(V_SPAN), k(3))));
                    emitTryAddProbe(add(ml(V_CUR_LO), div(mul(ml(V_SPAN), k(2)), k(3))));
                    ms(V_SPAN, sub(ml(V_CUR_HI), ml(V_CUR_BEST)));
                    ifElse(
                      ge(ml(V_CUR_HI), mul(ml(V_CUR_BEST), k(4))),
                      () => {
                        emitTryAddProbe(add(ml(V_CUR_BEST), div(ml(V_SPAN), k(6))));
                        emitTryAddProbe(add(ml(V_CUR_BEST), div(ml(V_SPAN), k(2))));
                      },
                      () => {
                        emitTryAddProbe(add(ml(V_CUR_BEST), div(ml(V_SPAN), k(3))));
                        emitTryAddProbe(add(ml(V_CUR_BEST), div(mul(ml(V_SPAN), k(2)), k(3))));
                      },
                    );
                  },
                );
                ifThen(lt(ml(V_CHOSEN_COUNT), ml(V_FINE_COUNT)), () => {
                  ms(V_SPAN, sub(ml(V_CUR_HI), ml(V_CUR_LO)));
                  ms(V_IDX, k(1));
                  whileLoop(
                    () =>
                      and(
                        le(ml(V_IDX), ml(V_FINE_COUNT)),
                        lt(ml(V_CHOSEN_COUNT), ml(V_FINE_COUNT)),
                      ),
                    () => {
                      emitTryAddProbe(
                        add(
                          ml(V_CUR_LO),
                          div(mul(ml(V_SPAN), ml(V_IDX)), add(ml(V_FINE_COUNT), k(1))),
                        ),
                      );
                      ms(V_IDX, add(ml(V_IDX), k(1)));
                    },
                  );
                });
                ifThen(
                  and(
                    lt(ml(V_CHOSEN_COUNT), ml(V_FINE_COUNT)),
                    le(sub(ml(V_CUR_HI), ml(V_CUR_LO)), add(mul(ml(V_FINE_COUNT), k(4)), k(4))),
                  ),
                  () => {
                    ms(V_IDX, add(ml(V_CUR_LO), k(1)));
                    whileLoop(
                      () =>
                        and(
                          lt(ml(V_IDX), ml(V_CUR_HI)),
                          lt(ml(V_CHOSEN_COUNT), ml(V_FINE_COUNT)),
                        ),
                      () => {
                        emitTryAddProbe(ml(V_IDX));
                        ms(V_IDX, add(ml(V_IDX), k(1)));
                      },
                    );
                  },
                );
              });

              // 2c. Evaluate chosen fine probes in EVM and keep maximum profit!
              ms(V_IDX, k(0));
              whileLoop(
                () => and(iszero(ml(V_ANOMALY)), lt(ml(V_IDX), ml(V_CHOSEN_COUNT))),
                (brkFine) => {
                  ifThen(lt(gasleft, k(900_000)), () => c.jump(brkFine));
                  emitEvalTrial(mlAt(arrAddr(CHOSEN_ARR, ml(V_IDX))));
                  ifThen(
                    and(eq(ml(V_TRIAL_ST), k(1)), gt(ml(V_TRIAL_PROFIT), ml(V_BEST_PROFIT))),
                    () => {
                      ms(V_BEST_STATUS, k(1));
                      ms(V_BEST_AMT, mlAt(arrAddr(CHOSEN_ARR, ml(V_IDX))));
                      ms(V_BEST_GAS, ml(V_TRIAL_GAS));
                      ms(V_BEST_PRE, ml(V_TRIAL_PRE));
                      ms(V_BEST_POST, ml(V_TRIAL_POST));
                      ms(V_BEST_PROFIT, ml(V_TRIAL_PROFIT));
                    },
                  );
                  ms(V_IDX, add(ml(V_IDX), k(1)));
                },
              );
            });
          },
        );

        // 3. Emit fixed 13-word (416 B) cycle summary record into OUT_DATA.
        ifThen(ml(V_ANOMALY), () => {
          ms(V_BEST_STATUS, k(2));
        });
        msAt(ml(V_OUT_PTR), k(SOLVER_PARAMETRIC_MAGIC));
        msAt(add(ml(V_OUT_PTR), k(0x20)), ml(V_BEST_STATUS));
        msAt(add(ml(V_OUT_PTR), k(0x40)), ml(V_BEST_AMT));
        msAt(add(ml(V_OUT_PTR), k(0x60)), ml(V_BEST_GAS));
        msAt(add(ml(V_OUT_PTR), k(0x80)), ml(V_BEST_PRE));
        msAt(add(ml(V_OUT_PTR), k(0xa0)), ml(V_BEST_POST));
        msAt(add(ml(V_OUT_PTR), k(0xc0)), ml(V_TRIALS_RUN));
        msAt(add(ml(V_OUT_PTR), k(0xe0)), ml(V_SEED_STATUS));
        msAt(add(ml(V_OUT_PTR), k(0x100)), ml(CHOSEN_ARR));
        msAt(add(ml(V_OUT_PTR), k(0x120)), ml(CHOSEN_ARR + 0x20));
        msAt(add(ml(V_OUT_PTR), k(0x140)), ml(CHOSEN_ARR + 0x40));
        msAt(add(ml(V_OUT_PTR), k(0x160)), ml(CHOSEN_ARR + 0x60));
        msAt(add(ml(V_OUT_PTR), k(0x180)), ml(V_X_VERTEX));

        ms(V_OUT_PTR, add(ml(V_OUT_PTR), k(0x1a0)));
        ms(V_PROCESSED, add(ml(V_PROCESSED), k(1)));
        ms(V_CD_POS, ml(V_NEXT_CD_POS));
      },
    );

    ms(OUT_BASE, ml(V_PROCESSED));
    sub(ml(V_OUT_PTR), k(OUT_BASE))();
    c.push3(OUT_BASE).op(0xf3);
  });
  solverOwnerCodeCache.set(cacheKey, code);
  return code;
}

import { addressToBytes, uint256ToBytes } from "../../shared/compiler/encoder.js";

const solverBatchAddrCache = new Map<string, string>();
function fastSolverChecksum(addr: string): string {
  const hit = solverBatchAddrCache.get(addr);
  if (hit !== undefined) return hit;
  const cs = getAddress(addr);
  if (solverBatchAddrCache.size >= 4096) solverBatchAddrCache.clear();
  solverBatchAddrCache.set(addr, cs);
  solverBatchAddrCache.set(cs, cs);
  return cs;
}

export interface CompiledSolverBatchItem {
  readonly profitToken: string;
  readonly executeCalldata: Uint8Array;
}

const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
function fastSolverBytes(hex: string): Uint8Array {
  if (HEX_BYTES_RE.test(hex)) return Buffer.from(hex.slice(2), "hex");
  return getBytes(hex);
}

export function buildSolverBatchItem(
  profitToken: string,
  calldataHex: string,
): CompiledSolverBatchItem | null {
  const executeCalldata = fastSolverBytes(calldataHex);
  if (68 + executeCalldata.length > 0xfd00) return null;
  return {
    profitToken: fastSolverChecksum(profitToken),
    executeCalldata,
  };
}

export function encodeSolverBatchCalldata(
  items: readonly CompiledSolverBatchItem[],
  gasCap = SOLVER_BATCH_ITEM_GAS_CAP,
): string {
  const gasBytes = uint256ToBytes(gasCap);
  let totalLen = 4;
  for (let i = 0; i < items.length; i++) {
    totalLen += 96 + items[i]!.executeCalldata.length;
  }
  const out = new Uint8Array(totalLen);
  out[0] = 0xba;
  out[1] = 0x7c;
  out[2] = 0x10;
  out[3] = 0x00;
  let offset = 4;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    out.set(addressToBytes(item.profitToken), offset + 12);
    out.set(gasBytes, offset + 32);
    out.set(uint256ToBytes(BigInt(item.executeCalldata.length)), offset + 64);
    out.set(item.executeCalldata, offset + 96);
    offset += 96 + item.executeCalldata.length;
  }
  return "0x" + Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString("hex");
}

export interface DecodedSolverBatchOutcome {
  readonly status: "success" | "revert" | "observer-failed";
  readonly gasUsed: bigint;
  readonly preBalance: bigint;
  readonly postBalance: bigint;
  readonly returnData: string;
  readonly nearGasCap: boolean;
}

export function decodeSolverBatchReturnData(
  returnDataHex: string,
  expectedMaxItems: number,
  gasCap = SOLVER_BATCH_ITEM_GAS_CAP,
): DecodedSolverBatchOutcome[] {
  const bytes = fastSolverBytes(returnDataHex);
  const ret = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Read full-width words directly from the checked frame, including high balance bits.
  const word = (offset: number) => BigInt("0x" + ret.toString("hex", offset, offset + 32));
  if (ret.length < 32) throw new Error("malformed SolverBatchProbe returnData");
  const processed = Number(word(0));
  if (!Number.isSafeInteger(processed) || processed < 0 || processed > expectedMaxItems) {
    throw new Error(`invalid SolverBatchProbe processed count ${processed}`);
  }
  let pos = 32;
  const out: DecodedSolverBatchOutcome[] = [];
  for (let i = 0; i < processed; i++) {
    if (pos + 32 > ret.length) throw new Error("truncated SolverBatchProbe item length");
    const rsize = Number(word(pos));
    pos += 32;
    if (rsize < 192 || pos + rsize > ret.length) throw new Error("truncated SolverBatchProbe item body");
    const start = pos;
    pos += rsize;
    const magic = word(start);
    if (magic !== SOLVER_BATCH_MAGIC) throw new Error("invalid SolverBatchProbe item magic");
    const statusWord = word(start + 32);
    const gasUsed = word(start + 64);
    const preBalance = word(start + 96);
    const postBalance = word(start + 128);
    const retLen = Number(word(start + 160));
    if (statusWord === 1n) {
      out.push({
        status: "success",
        gasUsed,
        preBalance,
        postBalance,
        returnData: "0x",
        nearGasCap: false,
      });
    } else if (statusWord === 0n) {
      if (192 + retLen > rsize) {
        throw new Error("truncated SolverBatchProbe revert payload");
      }
      const rawErr = "0x" + ret.toString("hex", start + 192, start + 192 + retLen);
      out.push({
        status: "revert",
        gasUsed,
        preBalance,
        postBalance: 0n,
        returnData: rawErr,
        nearGasCap: gasUsed >= gasCap - 150_000n,
      });
    } else {
      out.push({
        status: "observer-failed",
        gasUsed: 0n,
        preBalance: 0n,
        postBalance: 0n,
        returnData: "0x",
        nearGasCap: false,
      });
    }
  }
  return out;
}

export interface CompiledSolverParametricItem {
  readonly profitToken: string;
  readonly maxAmountIn: bigint;
  readonly patchOffsets16: readonly number[];
  readonly coarseAmounts: readonly bigint[];
  readonly fineCount: number;
  readonly templateCalldata: Uint8Array;
}

export function buildSolverParametricItem(input: {
  readonly profitToken: string;
  readonly maxAmountIn?: bigint;
  readonly patchOffsets16: readonly number[];
  readonly coarseAmounts: readonly bigint[];
  readonly fineCount?: number;
  readonly templateCalldataHex: string;
}): CompiledSolverParametricItem | null {
  const templateCalldata = fastSolverBytes(input.templateCalldataHex);
  if (templateCalldata.length < 4 || 68 + templateCalldata.length > 0xfd00) return null;
  if (input.patchOffsets16.length === 0 || input.patchOffsets16.length > 32) return null;
  for (const off16 of input.patchOffsets16) {
    if (!Number.isInteger(off16) || off16 < 0 || off16 + 16 > templateCalldata.length) {
      return null;
    }
  }
  const uniqueSorted = [...new Set(input.coarseAmounts.filter((a) => a > 0n && a <= MAX_U128))].sort(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  );
  if (uniqueSorted.length === 0 || uniqueSorted.length > 16) return null;
  const fineCount = input.fineCount === undefined ? 4 : Math.max(0, Math.min(4, Math.trunc(input.fineCount)));
  const maxAmountIn =
    input.maxAmountIn !== undefined && input.maxAmountIn > 0n
      ? (input.maxAmountIn > MAX_U128 ? MAX_U128 : input.maxAmountIn)
      : 0n;
  return {
    profitToken: fastSolverChecksum(input.profitToken),
    maxAmountIn,
    patchOffsets16: [...input.patchOffsets16],
    coarseAmounts: uniqueSorted,
    fineCount,
    templateCalldata,
  };
}

export function encodeSolverParametricBatchCalldata(
  items: readonly CompiledSolverParametricItem[],
  gasCap = SOLVER_BATCH_ITEM_GAS_CAP,
): string {
  const gasBytes = uint256ToBytes(gasCap);
  let totalLen = 4;
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    totalLen +=
      224 +
      (it.patchOffsets16.length + it.coarseAmounts.length) * 32 +
      it.templateCalldata.length;
  }
  const out = new Uint8Array(totalLen);
  out[0] = 0xba;
  out[1] = 0x7c;
  out[2] = 0x20;
  out[3] = 0x00;
  let offset = 4;
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    out.set(addressToBytes(it.profitToken), offset + 12);
    out.set(gasBytes, offset + 32);
    out.set(uint256ToBytes(it.maxAmountIn), offset + 64);
    out.set(uint256ToBytes(BigInt(it.patchOffsets16.length)), offset + 96);
    out.set(uint256ToBytes(BigInt(it.coarseAmounts.length)), offset + 128);
    out.set(uint256ToBytes(BigInt(it.fineCount)), offset + 160);
    out.set(uint256ToBytes(BigInt(it.templateCalldata.length)), offset + 192);
    offset += 224;
    for (const off16 of it.patchOffsets16) {
      out.set(uint256ToBytes(BigInt(off16)), offset);
      offset += 32;
    }
    for (const amt of it.coarseAmounts) {
      out.set(uint256ToBytes(amt), offset);
      offset += 32;
    }
    out.set(it.templateCalldata, offset);
    offset += it.templateCalldata.length;
  }
  return "0x" + Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString("hex");
}

export interface DecodedSolverParametricOutcome {
  readonly status: "success" | "revert" | "observer-failed";
  readonly bestAmount: bigint;
  readonly gasUsed: bigint;
  readonly preBalance: bigint;
  readonly postBalance: bigint;
  readonly trialsRun: number;
  readonly seedStatus: "success" | "revert" | "observer-failed";
  readonly fineProbes: readonly bigint[];
  readonly xVertex: bigint | null;
}

export function decodeSolverParametricBatchReturnData(
  returnDataHex: string,
  expectedMaxItems: number,
): DecodedSolverParametricOutcome[] {
  const bytes = fastSolverBytes(returnDataHex);
  const ret = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (offset: number) => BigInt("0x" + ret.toString("hex", offset, offset + 32));
  if (ret.length < 32) throw new Error("malformed SolverBatchProbe parametric returnData");
  const processed = Number(word(0));
  if (!Number.isSafeInteger(processed) || processed < 0 || processed > expectedMaxItems) {
    throw new Error(`invalid SolverBatchProbe parametric processed count ${processed}`);
  }
  const RECORD_BYTES = 13 * 32; // 416 B
  if (ret.length < 32 + processed * RECORD_BYTES) {
    throw new Error("truncated SolverBatchProbe parametric returnData");
  }
  const out: DecodedSolverParametricOutcome[] = [];
  let pos = 32;
  for (let i = 0; i < processed; i++, pos += RECORD_BYTES) {
    const magic = word(pos);
    if (magic !== SOLVER_PARAMETRIC_MAGIC) {
      throw new Error("invalid SolverBatchProbe parametric item magic");
    }
    const statusWord = word(pos + 0x20);
    const bestAmount = word(pos + 0x40);
    const gasUsed = word(pos + 0x60);
    const preBalance = word(pos + 0x80);
    const postBalance = word(pos + 0xa0);
    const trialsRun = Number(word(pos + 0xc0));
    const seedWord = word(pos + 0xe0);
    const fineProbes: bigint[] = [];
    for (let k = 0; k < 4; k++) {
      const p = word(pos + 0x100 + k * 0x20);
      if (p > 0n) fineProbes.push(p);
    }
    const rawVertex = word(pos + 0x180);
    const status: DecodedSolverParametricOutcome["status"] =
      statusWord === 1n ? "success" : statusWord === 0n ? "revert" : "observer-failed";
    const seedStatus: DecodedSolverParametricOutcome["seedStatus"] =
      seedWord === 1n ? "success" : seedWord === 0n ? "revert" : "observer-failed";
    out.push({
      status,
      bestAmount,
      gasUsed,
      preBalance,
      postBalance,
      trialsRun,
      seedStatus,
      fineProbes,
      xVertex: rawVertex > 0n ? rawVertex : null,
    });
  }
  return out;
}

export interface DeduplicatedSolverBatchPlan<T> {
  /** Unique leader items in deterministic first-seen order (executed once in EVM). */
  readonly uniqueItems: readonly T[];
  /** Mapping from every original input index `i` to its leader index in `uniqueItems`. */
  readonly originalToUnique: readonly number[];
  /** Grouping of all original indices sharing each leader index in `uniqueItems`. */
  readonly groupsByUnique: ReadonlyArray<readonly number[]>;
  /** Number of redundant trials eliminated before RPC dispatch. */
  readonly duplicateCount: number;
}

/**
 * Canonical intra-context execution key for `SolverBatchProbe` deduplication.
 * Callers MUST only deduplicate items that already share the exact same pinned state
 * context (`source`, `header`, `prefixCalls`, `extraStateDiffOverrides`, `blockFeeRecipient`).
 */
export function solverBatchExecutionDedupKey(
  profitToken: string,
  flashAmount: bigint,
  calldataHex: string,
): string {
  return `${profitToken.toLowerCase()}:${flashAmount.toString(16)}:${calldataHex.toLowerCase()}`;
}

/**
 * Shared batch-level deduplication for BlockScan, Backrun, and State-Stream solver waves.
 * Collapses identical intra-context trials before chunking into `SolverBatchProbe` envelopes
 * while preserving exact 1-to-1 result restoration for every original caller slot.
 */
export function deduplicateSolverBatchItems<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
): DeduplicatedSolverBatchPlan<T> {
  if (items.length <= 1) {
    return {
      uniqueItems: items,
      originalToUnique: items.length === 1 ? [0] : [],
      groupsByUnique: items.length === 1 ? [[0]] : [],
      duplicateCount: 0,
    };
  }
  const uniqueItems: T[] = [];
  const originalToUnique = new Array<number>(items.length);
  const groupsByUnique: number[][] = [];
  const keyToUniqueIdx = new Map<string, number>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const key = keyOf(item);
    let uIdx = keyToUniqueIdx.get(key);
    if (uIdx === undefined) {
      uIdx = uniqueItems.length;
      keyToUniqueIdx.set(key, uIdx);
      uniqueItems.push(item);
      groupsByUnique.push([i]);
    } else {
      groupsByUnique[uIdx]!.push(i);
    }
    originalToUnique[i] = uIdx;
  }

  return {
    uniqueItems,
    originalToUnique,
    groupsByUnique,
    duplicateCount: items.length - uniqueItems.length,
  };
}
