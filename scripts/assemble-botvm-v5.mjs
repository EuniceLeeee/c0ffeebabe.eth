#!/usr/bin/env node
/**
 * Self-contained Cancun/Osaka EVM macro-assembler for BotVM v5 (native zero-frame dynamic execution + 0x17 dynamic WETH sweep).
 *
 * Emits `out/BotVM.sol/BotVM.v5.json` (leaves `out/BotVM.sol/BotVM.json` and `BotVM.v4.json` untouched
 * so deployed BotVM v4 remains hash-pinned and compatible until mainnet upgrade).
 *
 * Key BotVM v5 architectural upgrades (100% protocol-agnostic, 100% v2/v3/v4-compatible):
 *   - Ultra-fast callback entry checks `TLOAD(STATE_SLOT) & (1 << 160)` BEFORE any
 *     selector checks and auto-clears `STATE_SLOT` to 0 immediately
 *   - Pure-stack zero-frame `fastDirectLoop` for direct opcodes (`0x00`, `0x01`,
 *     `0x02`, `0x03`, `0x05`, `0x0a`, `0x0e`, `0x10`, `0x11`, `0x12`, `0x13`,
 *     `0x14`, `0x15`, `0x17`) with scratch at memory `0x00` and ZERO 700B frame overhead
 *   - New opcode `0x17 DYNAMIC_WETH_SWEEP`:
 *     `[0x17][gasBudgetFloorWei:12][baseBilledGas:4][expectedInnerGas:4][minNetProfitWei:8][shareBps:2][innerScript...]`
 *     measures actual WETH gain and inner gas delta with safe unsigned arithmetic,
 *     dynamically computes coinbase tip via `min(floor((actualGross - actualGasCost) * shareBps / 10000), distributable - minNet)`,
 *     unwraps exact `actualGross`, pays coinbase and sweeps remainder to owner
 *   - Preserves all v2 (`0x10`), v3 (`0x11`, `0x12`), and v4 (`0x13`, `0x14`, `0x15`, `0x16`) opcodes and magic markers
 */
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(resolve(root, "listener/package.json"));
const { ethers } = require("ethers");

const WETH_MAINNET = BigInt("0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2");
const STATE_SLOT = 0x1337n;
const CALLBACK_HASH_SLOT = BigInt(ethers.id("BotVM.runtime.callback.hash"));
const DIAGNOSTIC_KEY_SLOT = BigInt(ethers.id("BotVM.runtime.hop.diagnostic.key.v1"));
const TARGET_MASK = (1n << 160n) - 1n;
const AUTO_CLEAR_BIT = 1n << 160n;
const clearLow160 = (x, shlFn, shrFn) => shlFn(160n, shrFn(160n, x));
const PRESERVE_F1_LOW160 = (0xffn << 248n) | TARGET_MASK;
const PRESERVE_F2_F3_LOW160 = (0xffffffn << 224n) | (0xffffffn << 200n) | TARGET_MASK;
const MEM_TAG = 1n << 63n;
const MEM_MASK = (1n << 63n) - 1n;

const sel4 = (sig) => BigInt(ethers.id(sig).slice(0, 10));
const SEL_OWNER = sel4("owner()");
const SEL_SWEEP = sel4("sweep(address)");
const SEL_EXECUTE = sel4("execute(bytes)");
const SEL_EXECUTE_RAW = sel4("executeRaw()");
const SEL_EXEC_SUBSCRIPT = sel4("execSubscript(bytes)");
const SEL_HOP_FAILED = sel4("RuntimeHopFailed(uint256,address,bytes32,bytes,bytes32)");
const SEL_ERROR = sel4("Error(string)");
const SEL_PANIC = sel4("Panic(uint256)");
const SEL_BALANCE_OF = sel4("balanceOf(address)");
const SEL_TRANSFER = sel4("transfer(address,uint256)");
const SEL_ALLOWANCE = sel4("allowance(address,address)");
const SEL_APPROVE = sel4("approve(address,uint256)");
const SEL_WITHDRAW = sel4("withdraw(uint256)");
const SEL_DEPOSIT = sel4("deposit()");

// Magic tail marker after terminal INVALID (0xfe):
// "BOTVMV2\x10" + "BOTVMV3\x12" + "BOTVMV4\x15" + "BOTVMV4\x16" + "BOTVMV5\x17"
export const BOTVM_V5_MAGIC_BYTES = [
  0xfe,
  0x42, 0x4f, 0x54, 0x56, 0x4d, 0x56, 0x32, 0x10,
  0x42, 0x4f, 0x54, 0x56, 0x4d, 0x56, 0x33, 0x12,
  0x42, 0x4f, 0x54, 0x56, 0x4d, 0x56, 0x34, 0x15,
  0x42, 0x4f, 0x54, 0x56, 0x4d, 0x56, 0x34, 0x16,
  0x42, 0x4f, 0x54, 0x56, 0x4d, 0x56, 0x35, 0x17,
];
export const BOTVM_V4_MAGIC_BYTES = BOTVM_V5_MAGIC_BYTES;
export const BOTVM_V3_MAGIC_BYTES = BOTVM_V5_MAGIC_BYTES;

class EvmAssembler {
  constructor() {
    this.tokens = [];
    this.labels = new Set();
    this.idCounter = 0;
    this.stackDepth = 0;
    this.currentFrame = null;
    this.subroutines = new Map();
  }

  freshLabel(prefix = "L") {
    return `${prefix}_${++this.idCounter}`;
  }

  rawOp(byte, popCount = 0, pushCount = 0) {
    if (this.stackDepth < popCount) {
      throw new Error(`Stack underflow on op 0x${byte.toString(16)}: depth=${this.stackDepth}, need=${popCount}`);
    }
    this.stackDepth = this.stackDepth - popCount + pushCount;
    this.tokens.push({ kind: "bytes", bytes: [byte] });
  }

  pushBigInt(value) {
    const v = BigInt(value);
    if (v < 0n || v >= (1n << 256n)) {
      throw new Error(`pushBigInt out of uint256 range: ${v}`);
    }
    this.stackDepth += 1;
    if (v === 0n) {
      this.tokens.push({ kind: "bytes", bytes: [0x5f] }); // PUSH0 (Cancun)
      return;
    }
    let hex = v.toString(16);
    if (hex.length % 2 !== 0) hex = "0" + hex;
    const bytes = [];
    for (let i = 0; i < hex.length; i += 2) {
      bytes.push(parseInt(hex.slice(i, i + 2), 16));
    }
    this.tokens.push({ kind: "bytes", bytes: [0x5f + bytes.length, ...bytes] });
  }

  pushOwner() {
    this.stackDepth += 1;
    this.tokens.push({ kind: "owner_push32" });
  }

  pushLabel(name) {
    this.stackDepth += 1;
    this.tokens.push({ kind: "label_push2", name });
  }

  markLabel(name) {
    if (this.labels.has(name)) {
      throw new Error(`Duplicate label: ${name}`);
    }
    this.labels.add(name);
    this.tokens.push({ kind: "jumpdest", name });
  }

  appendRawBytes(bytes) {
    this.tokens.push({ kind: "bytes", bytes });
  }

  // Evaluate an expression producer (must increase stack depth by +1)
  evalExpr(expr) {
    const before = this.stackDepth;
    if (typeof expr === "bigint" || typeof expr === "number") {
      this.pushBigInt(BigInt(expr));
    } else if (typeof expr === "function") {
      expr();
    } else {
      throw new Error(`Invalid expression: ${String(expr)}`);
    }
    if (this.stackDepth !== before + 1) {
      throw new Error(`Expression left stack delta ${this.stackDepth - before} (expected +1)`);
    }
  }

  // Evaluate a statement (must preserve stack depth, or terminate control flow)
  evalStmt(stmt) {
    const before = this.stackDepth;
    stmt();
    if (this.stackDepth !== before) {
      throw new Error(`Statement left stack delta ${this.stackDepth - before} (expected 0)`);
    }
  }

  assemble() {
    // Pass 1: compute exact byte offsets
    const labelOffsets = new Map();
    const ownerOffsets = [];
    let offset = 0;
    for (const tok of this.tokens) {
      if (tok.kind === "bytes") {
        offset += tok.bytes.length;
      } else if (tok.kind === "owner_push32") {
        ownerOffsets.push({ start: offset + 1, length: 32 });
        offset += 33;
      } else if (tok.kind === "label_push2") {
        offset += 3; // PUSH2 + 2B
      } else if (tok.kind === "jumpdest") {
        labelOffsets.set(tok.name, offset);
        offset += 1;
      }
    }
    if (offset > 0xffff) {
      throw new Error(`Runtime bytecode exceeds 64KB PUSH2 range: ${offset}`);
    }

    // Pass 2: emit bytes
    const out = new Uint8Array(offset);
    let p = 0;
    for (const tok of this.tokens) {
      if (tok.kind === "bytes") {
        for (const b of tok.bytes) out[p++] = b;
      } else if (tok.kind === "owner_push32") {
        out[p++] = 0x7f; // PUSH32
        p += 32; // 32 zero placeholder bytes
      } else if (tok.kind === "label_push2") {
        const target = labelOffsets.get(tok.name);
        if (target === undefined) {
          throw new Error(`Unresolved label: ${tok.name}`);
        }
        out[p++] = 0x61; // PUSH2
        out[p++] = (target >> 8) & 0xff;
        out[p++] = target & 0xff;
      } else if (tok.kind === "jumpdest") {
        out[p++] = 0x5b; // JUMPDEST
      }
    }
    return { bytes: out, ownerOffsets, labelOffsets };
  }
}

function buildBotVmV2() {
  const asm = new EvmAssembler();

  // ─── Yul-Style Expression Combinators (exact stack argument order) ───
  const lit = (v) => () => asm.pushBigInt(BigInt(v));
  const owner = () => () => asm.pushOwner();
  const address = () => () => asm.rawOp(0x30, 0, 1);
  const caller = () => () => asm.rawOp(0x33, 0, 1);
  const callvalue = () => () => asm.rawOp(0x34, 0, 1);
  const calldatasize = () => () => asm.rawOp(0x36, 0, 1);
  const returndatasize = () => () => asm.rawOp(0x3d, 0, 1);
  const coinbase = () => () => asm.rawOp(0x41, 0, 1);
  const selfbalance = () => () => asm.rawOp(0x47, 0, 1);
  const gas = () => () => asm.rawOp(0x5a, 0, 1);

  const unary = (op, a) => () => {
    asm.evalExpr(a);
    asm.rawOp(op, 1, 1);
  };
  // EVM binary op pops s[0]=first, s[1]=second -> pushes s[0] OP s[1].
  // So bin(op, a, b) evaluates b first, then a, then emits op!
  const bin = (op, a, b) => () => {
    asm.evalExpr(b);
    asm.evalExpr(a);
    asm.rawOp(op, 2, 1);
  };

  const iszero = (a) => unary(0x15, a);
  const not = (a) => unary(0x19, a);
  const calldataload = (a) => unary(0x35, a);
  const extcodesize = (a) => unary(0x3b, a);
  const mload = (a) => unary(0x51, a);
  const sload = (a) => unary(0x54, a);
  const tload = (a) => unary(0x5c, a);

  const add = (a, b) => bin(0x01, a, b);
  const mul = (a, b) => bin(0x02, a, b);
  const sub = (a, b) => bin(0x03, a, b);
  const div = (a, b) => bin(0x04, a, b);
  const lt = (a, b) => bin(0x10, a, b);
  const gt = (a, b) => bin(0x11, a, b);
  const eq = (a, b) => bin(0x14, a, b);
  const and = (a, b) => bin(0x16, a, b);
  const or = (a, b) => bin(0x17, a, b);
  const xor = (a, b) => bin(0x18, a, b);
  const byte = (i, x) => bin(0x1a, i, x);
  const shl = (shift, val) => bin(0x1b, shift, val);
  const shr = (shift, val) => bin(0x1c, shift, val);
  const keccak256 = (off, len) => bin(0x20, off, len);

  const align32 = (n) => and(add(n, 31n), not(31n));

  const callExpr = (g, addr, val, aOff, aLen, rOff, rLen) => () => {
    asm.evalExpr(rLen);
    asm.evalExpr(rOff);
    asm.evalExpr(aLen);
    asm.evalExpr(aOff);
    asm.evalExpr(val);
    asm.evalExpr(addr);
    asm.evalExpr(g);
    asm.rawOp(0xf1, 7, 1);
  };

  const staticcallExpr = (g, addr, aOff, aLen, rOff, rLen) => () => {
    asm.evalExpr(rLen);
    asm.evalExpr(rOff);
    asm.evalExpr(aLen);
    asm.evalExpr(aOff);
    asm.evalExpr(addr);
    asm.evalExpr(g);
    asm.rawOp(0xfa, 6, 1);
  };

  // ─── Statements ───
  const stop = () => {
    asm.rawOp(0x00, 0, 0);
  };
  const popExpr = (e) => {
    asm.evalExpr(e);
    asm.rawOp(0x50, 1, 0);
  };
  const mstore = (off, val) => {
    asm.evalExpr(val);
    asm.evalExpr(off);
    asm.rawOp(0x52, 2, 0);
  };
  const mstore8 = (off, val) => {
    asm.evalExpr(val);
    asm.evalExpr(off);
    asm.rawOp(0x53, 2, 0);
  };
  const tstore = (slot, val) => {
    asm.evalExpr(val);
    asm.evalExpr(slot);
    asm.rawOp(0x5d, 2, 0);
  };
  const calldatacopy = (dst, src, len) => {
    asm.evalExpr(len);
    asm.evalExpr(src);
    asm.evalExpr(dst);
    asm.rawOp(0x37, 3, 0);
  };
  const returndatacopy = (dst, src, len) => {
    asm.evalExpr(len);
    asm.evalExpr(src);
    asm.evalExpr(dst);
    asm.rawOp(0x3e, 3, 0);
  };
  const mcopy = (dst, src, len) => {
    asm.evalExpr(len);
    asm.evalExpr(src);
    asm.evalExpr(dst);
    asm.rawOp(0x5e, 3, 0);
  };
  const evmReturn = (off, len) => {
    asm.evalExpr(len);
    asm.evalExpr(off);
    asm.rawOp(0xf3, 2, 0);
  };
  const evmRevert = (off, len) => {
    asm.evalExpr(len);
    asm.evalExpr(off);
    asm.rawOp(0xfd, 2, 0);
  };
  const jump = (label) => {
    asm.pushLabel(label);
    asm.rawOp(0x56, 1, 0);
  };
  const jumpi = (label, cond) => {
    asm.evalExpr(cond);
    asm.pushLabel(label);
    asm.rawOp(0x57, 2, 0);
  };

  const ifThen = (cond, thenFn, elseFn) => {
    const before = asm.stackDepth;
    if (!elseFn) {
      const endLbl = asm.freshLabel("endif");
      jumpi(endLbl, iszero(cond));
      thenFn();
      if (asm.stackDepth !== before) throw new Error("ifThen stack mismatch");
      asm.markLabel(endLbl);
    } else {
      const elseLbl = asm.freshLabel("else");
      const endLbl = asm.freshLabel("endif");
      jumpi(elseLbl, iszero(cond));
      thenFn();
      if (asm.stackDepth !== before) throw new Error("ifThen true-branch stack mismatch");
      jump(endLbl);
      asm.markLabel(elseLbl);
      elseFn();
      if (asm.stackDepth !== before) throw new Error("ifThen false-branch stack mismatch");
      asm.markLabel(endLbl);
    }
  };

  const whileLoop = (condFn, bodyFn) => {
    const before = asm.stackDepth;
    const headLbl = asm.freshLabel("while");
    const exitLbl = asm.freshLabel("endwhile");
    asm.markLabel(headLbl);
    jumpi(exitLbl, iszero(condFn()));
    bodyFn(exitLbl, headLbl);
    if (asm.stackDepth !== before) throw new Error("whileLoop stack mismatch");
    jump(headLbl);
    asm.markLabel(exitLbl);
  };

  // ─── LIFO Memory-Frame Subroutine System ───
  // 0x40: ARENA_PTR (bump pointer for frames & dynamic buffers)
  // 0x60: CUR_FP (pointer to current subroutine frame)
  // Frame layout:
  //   [fp + 0]  : saved caller FP
  //   [fp + 32] : saved return PC
  //   [fp + 64 + i*32] : args & locals
  function declareSub(name, argNames, localNames, extraFrameBytes = 0, returnCount = 0) {
    const slots = new Map();
    let idx = 0;
    for (const a of argNames) slots.set(a, 64 + idx++ * 32);
    for (const l of localNames) slots.set(l, 64 + idx++ * 32);
    const frameSize = 64 + idx * 32 + extraFrameBytes;
    const entryLabel = `sub_${name}`;
    const meta = { name, entryLabel, argNames, slots, frameSize, extraBaseOffset: 64 + idx * 32, returnCount };
    asm.subroutines.set(name, meta);
    return meta;
  }

  const fpExpr = () => mload(0x60n);
  const slotAddr = (varName) => {
    if (!asm.currentFrame || !asm.currentFrame.slots.has(varName)) {
      throw new Error(`Unknown local '${varName}' in frame '${asm.currentFrame?.name}'`);
    }
    const off = BigInt(asm.currentFrame.slots.get(varName));
    return add(fpExpr(), off);
  };
  const get = (varName) => mload(slotAddr(varName));
  const set = (varName, val) => mstore(slotAddr(varName), val);
  const extraBase = () => add(fpExpr(), BigInt(asm.currentFrame.extraBaseOffset));

  // Array access within extraFrameBytes: arrOff is byte offset from extraBase
  const getArr = (baseOff, indexExpr) => mload(add(add(extraBase(), BigInt(baseOff)), shl(5n, indexExpr)));
  const setArr = (baseOff, indexExpr, valExpr) =>
    mstore(add(add(extraBase(), BigInt(baseOff)), shl(5n, indexExpr)), valExpr);

  function emitSubBody(meta, bodyFn) {
    if (asm.stackDepth !== 0) {
      throw new Error(`Non-zero stack depth before subroutine ${meta.name}: ${asm.stackDepth}`);
    }
    asm.currentFrame = meta;
    // On entry, caller pushed [arg0, arg1, ..., arg_{k-1}, retPC] (retPC on top)
    asm.stackDepth = meta.argNames.length + 1;
    asm.markLabel(meta.entryLabel);

    // Allocate frame: fp = mload(0x40); mstore(0x40, fp + frameSize); mstore(fp, mload(0x60)); mstore(0x60, fp)
    // Pop retPC -> [fp + 32], then pop arg_{k-1} .. arg_0 -> [fp + 64 + j*32]
    asm.pushBigInt(0x40n);
    asm.rawOp(0x51, 1, 1); // [..., retPC, fp]
    asm.rawOp(0x80, 1, 2); // [..., retPC, fp, fp]
    asm.pushBigInt(0x60n);
    asm.rawOp(0x51, 1, 1); // [..., retPC, fp, fp, oldFp]
    asm.rawOp(0x90, 2, 2); // [..., retPC, fp, oldFp, fp]
    asm.rawOp(0x52, 2, 0); // mstore(fp, oldFp) -> [..., retPC, fp]

    asm.rawOp(0x80, 1, 2); // [..., retPC, fp, fp]
    asm.pushBigInt(BigInt(meta.frameSize));
    asm.rawOp(0x01, 2, 1); // [..., retPC, fp, fp + frameSize]
    asm.pushBigInt(0x40n);
    asm.rawOp(0x52, 2, 0); // mstore(0x40, fp + frameSize) -> [..., retPC, fp]

    asm.rawOp(0x80, 1, 2); // [..., retPC, fp, fp]
    asm.pushBigInt(0x60n);
    asm.rawOp(0x52, 2, 0); // mstore(0x60, fp) -> [..., retPC, fp]

    // Store retPC at fp + 32: stack is [..., retPC, fp]
    asm.pushBigInt(32n);
    asm.rawOp(0x01, 2, 1); // [..., retPC, fp + 32]
    asm.rawOp(0x52, 2, 0); // mstore(fp + 32, retPC) -> [arg0, ..., arg_{k-1}]

    // Pop arguments in reverse order
    for (let i = meta.argNames.length - 1; i >= 0; i--) {
      const off = BigInt(meta.slots.get(meta.argNames[i]));
      asm.pushBigInt(0x60n);
      asm.rawOp(0x51, 1, 1);
      asm.pushBigInt(off);
      asm.rawOp(0x01, 2, 1);
      asm.rawOp(0x52, 2, 0);
    }

    if (asm.stackDepth !== 0) {
      throw new Error(`Prologue stack depth mismatch in ${meta.name}: ${asm.stackDepth}`);
    }

    const retLabel = asm.freshLabel(`ret_${meta.name}`);
    const returnFromSub = (...retExprs) => {
      if (retExprs.length !== meta.returnCount) {
        throw new Error(`Subroutine ${meta.name} expects ${meta.returnCount} return values, got ${retExprs.length}`);
      }
      // Temporarily stash return values in [0x00, 0x20, ...] scratch before popping frame
      for (let i = 0; i < retExprs.length; i++) {
        mstore(BigInt(i * 32), retExprs[i]);
      }
      jump(retLabel);
    };

    bodyFn(returnFromSub);

    asm.markLabel(retLabel);
    // Push return values from [0x00, 0x20, ...] onto operand stack, then pop frame and jump to retPC
    for (let i = 0; i < meta.returnCount; i++) {
      asm.evalExpr(mload(BigInt(i * 32)));
    }
    // Restore 0x40 = fp, 0x60 = mload(fp), jump(mload(fp + 32))
    asm.pushBigInt(0x60n);
    asm.rawOp(0x51, 1, 1); // [rets..., fp]
    asm.rawOp(0x80, 1, 2); // [rets..., fp, fp]
    asm.rawOp(0x51, 1, 1); // [rets..., fp, oldFp]
    asm.pushBigInt(0x60n);
    asm.rawOp(0x52, 2, 0); // mstore(0x60, oldFp) -> [rets..., fp]
    asm.rawOp(0x80, 1, 2); // [rets..., fp, fp]
    asm.pushBigInt(0x40n);
    asm.rawOp(0x52, 2, 0); // mstore(0x40, fp) -> [rets..., fp]
    asm.pushBigInt(32n);
    asm.rawOp(0x01, 2, 1); // [rets..., fp + 32]
    asm.rawOp(0x51, 1, 1); // [rets..., retPC]
    asm.rawOp(0x56, 1 + meta.returnCount, 0); // JUMP (consumes retPC; reset compile-time stack depth to 0)
    asm.currentFrame = null;
  }

  function invokeSub(name, argExprs) {
    const meta = asm.subroutines.get(name);
    if (!meta) throw new Error(`Undeclared subroutine: ${name}`);
    if (argExprs.length !== meta.argNames.length) {
      throw new Error(`Arg count mismatch calling ${name}: expected ${meta.argNames.length}, got ${argExprs.length}`);
    }
    const retLbl = asm.freshLabel(`after_${name}`);
    for (const e of argExprs) asm.evalExpr(e);
    asm.pushLabel(retLbl);
    asm.pushLabel(meta.entryLabel);
    // JUMP transfers to entryLabel, which consumes args + retLbl and pushes meta.returnCount values at retLbl
    asm.rawOp(0x56, 1 + argExprs.length + 1, meta.returnCount);
    asm.markLabel(retLbl);
  }

  const callSub0 = (name, args) => {
    const meta = asm.subroutines.get(name);
    if (meta.returnCount !== 0) throw new Error(`${name} returns ${meta.returnCount} values; use callSub1/callSubN`);
    invokeSub(name, args);
  };
  const callSub1 = (name, args) => () => {
    const meta = asm.subroutines.get(name);
    if (meta.returnCount !== 1) throw new Error(`${name} returns ${meta.returnCount} values, not 1`);
    invokeSub(name, args);
  };

  // ─── Revert Helpers & Fast Stack-Only Leaf Routines ───
  const LBL_FAIL_STR = "shared_fail_str";
  const LBL_FAIL_PADDED_STR = "shared_fail_padded_str";
  const LBL_PANIC = "shared_panic";
  const LBL_FAST_WORD_AT = "fast_word_at";
  const LBL_FAST_U8_AT = "fast_u8_at";
  const LBL_FAST_U24_AT = "fast_u24_at";
  const LBL_FAST_ADDR_AT = "fast_addr_at";
  const LBL_FAST_COPY = "fast_copy_to_mem";
  const LBL_FAST_NEED = "fast_need";

  const failStubs = new Map();
  function getFailStub(msg) {
    let lbl = failStubs.get(msg);
    if (!lbl) {
      lbl = `fail_stub_${failStubs.size}`;
      failStubs.set(msg, lbl);
    }
    return lbl;
  }

  function fail(msg) {
    const buf = Buffer.from(msg, "utf8");
    if (buf.length > 32 && msg !== "runtime calldata instruction bounds") {
      throw new Error(`Revert string > 32 bytes: ${msg}`);
    }
    jump(getFailStub(msg));
  }

  function panic(code) {
    asm.evalExpr(lit(BigInt(code)));
    asm.pushLabel(LBL_PANIC);
    asm.rawOp(0x56, 2, 0);
  }

  function need(pExpr, endExpr, sizeExpr, reason) {
    const stubLbl = getFailStub(reason);
    const retLbl = asm.freshLabel("after_need");
    asm.evalExpr(pExpr);
    asm.evalExpr(endExpr);
    asm.evalExpr(sizeExpr);
    asm.pushLabel(stubLbl);
    asm.pushLabel(retLbl);
    asm.pushLabel(LBL_FAST_NEED);
    asm.rawOp(0x56, 6, 0);
    asm.markLabel(retLbl);
  }

  // ─── Unified Calldata / Memory Byte-Source Accessors (Zero-Frame Stack Leaves) ───
  // Bit 63 == 0 -> calldata offset; Bit 63 == 1 -> memory offset (pos & MEM_MASK).
  const callFast1 = (targetLbl, pos) => () => {
    const retLbl = asm.freshLabel("after_r");
    asm.evalExpr(pos);
    asm.pushLabel(retLbl);
    asm.pushLabel(targetLbl);
    asm.rawOp(0x56, 3, 1);
    asm.markLabel(retLbl);
  };
  const wordAt = (pos) => callFast1(LBL_FAST_WORD_AT, pos);
  const u8At = (pos) => callFast1(LBL_FAST_U8_AT, pos);
  const u24At = (pos) => callFast1(LBL_FAST_U24_AT, pos);
  const u96At = (pos) => shr(160n, wordAt(pos));
  const addrAt = (pos) => callFast1(LBL_FAST_ADDR_AT, pos);
  const copyToMem = (dst, pos, len) => {
    const retLbl = asm.freshLabel("after_copy");
    asm.evalExpr(dst);
    asm.evalExpr(pos);
    asm.evalExpr(len);
    asm.pushLabel(retLbl);
    asm.pushLabel(LBL_FAST_COPY);
    asm.rawOp(0x56, 5, 0);
    asm.markLabel(retLbl);
  };

  // ─── Declare All Subroutines Upfront (supports mutual recursion) ───
  const subErc20Balance = declareSub("erc20Balance", ["token"], [], 0, 1);
  const subReadAllowance = declareSub("readAllowance", ["token", "spender"], [], 0, 1);
  const subTryApprove = declareSub("tryApprove", ["token", "spender", "amount"], [], 0, 1);
  const subEnsureAllowance = declareSub("ensureAllowance", ["token", "spender", "minimum", "grant"], [], 0, 0);
  const subWethWithdraw = declareSub("wethWithdraw", ["wad"], [], 0, 0);
  const subBubbleFailure = declareSub("bubbleFailure", ["legacyWord", "legacyLen"], ["scratch", "rds"], 0, 0);
  const subHopFailure = declareSub(
    "hopFailure",
    ["hopIndex", "flowPos", "flowLen", "flowHash", "target", "reasonPtr", "reasonLen", "legacyWord", "legacyLen", "requireKey"],
    ["key", "fHash", "tmp", "proof", "total", "outPtr"],
    0,
    0,
  );
  const subRunCallSeq = declareSub(
    "runCallSeq",
    ["p", "end", "hopIndex", "flowPos", "flowLen", "flowHash"],
    ["count", "hasReturn", "targetResult", "op", "header", "target", "size", "next", "oldState", "consumed", "isSelf", "oldHash", "incoming", "outgoing", "scriptSize", "scratch", "rds", "mode", "offset", "val"],
    0,
    1,
  );
  // runKernelV1 reserves 512 bytes in extraFrameBytes for registers r[0..15]
  const subRunKernelV1 = declareSub(
    "runKernelV1",
    ["p", "end", "amountIn", "readonly", "depth", "hopIndex", "flowPos", "flowLen", "flowHash"],
    [
      "workBase", "returned", "returnedSize", "count", "targetResult", "op",
      "header", "target", "mode", "vr", "incoming", "outgoing", "patches", "patchStart", "revertSize",
      "size", "next", "i", "patch", "offset", "regIdx", "oldState", "oldTarget", "oldHash", "frame",
      "scriptSize", "ok", "val", "a", "b", "dst", "childTarget", "childOut",
    ],
    512,
    2,
  );
  const subRunKernelEntry = declareSub(
    "runKernelEntry",
    ["p", "end", "amountIn", "hopIndex", "flowPos", "flowLen", "flowHash"],
    ["t", "o"],
    0,
    2,
  );
  // runRuntimeAmountFlow reserves 6*32 (routeTokens) + 6*32 (routeBalances) = 384 bytes
  const subRunRuntimeFlow = declareSub(
    "runRuntimeFlow",
    ["flowStart", "flowEnd"],
    [
      "flowLen", "amount", "flags", "tolerance", "count", "startOff", "maxInputMask",
      "tokenCount", "scan", "previous", "i", "j", "found", "tokenIn", "tokenOut", "legSize",
      "beforeInput", "beforeNative", "ip", "minOut", "lastTarget", "unusedOut",
      "afterInput", "spent", "baseline", "afterOut", "remaining", "rb",
    ],
    384,
    0,
  );
  const subRunAmountFlow = declareSub(
    "runAmountFlow",
    ["flowStart", "flowEnd"],
    [
      "flowLen", "amount", "tolerance", "steps", "ip", "previousToken", "step",
      "tokenIn", "tokenOut", "cases", "stepBodyLen", "stepEnd",
      "cip", "baseSize", "baseStart", "found", "quoted", "selected", "selectedSize", "selectedMode",
      "c", "mode", "size", "actionStart", "actionEnd", "savedArena", "buf", "patchEnd", "offset", "j",
      "beforeIn", "beforeOut", "afterOut",
    ],
    0,
    0,
  );
  const subRunTopVM = declareSub(
    "runTopVM",
    ["startPos", "endPos", "inSweep"],
    [
      "ip", "len", "header", "first", "size", "op",
      "target", "val", "scratch", "ok", "w", "token", "threshold",
      "nativeBefore", "paddedLen", "received", "wethBefore",
    ],
    0,
    1,
  );

  function legacyPair(msg) {
    const buf = Buffer.from(msg, "utf8");
    const word = BigInt("0x" + buf.toString("hex").padEnd(64, "0"));
    return [lit(word), lit(BigInt(buf.length))];
  }

  // Pure-stack primitives for BotVM v3 zero-frame dispatcher & fastDirectLoop
  const raw = (op, pop, pushN) => asm.rawOp(op, pop, pushN);
  const dup = (n) => raw(0x7f + n, n, n + 1);
  const swap = (n) => raw(0x8f + n, n + 1, n + 1);
  const push = (v) => asm.pushBigInt(BigInt(v));
  const pop1 = () => raw(0x50, 1, 0);
  const jmp = (lbl) => { asm.pushLabel(lbl); raw(0x56, 1, 0); };
  const jmpi = (lbl) => { asm.pushLabel(lbl); raw(0x57, 2, 0); };

  // ═══════════════════════════════════════════════════════════════════════
  // 1. CONTRACT ENTRY DISPATCHER (BotVM v3 Ultra-Fast Callback + Raw First)
  // ═══════════════════════════════════════════════════════════════════════
  const LBL_STOP = "entry_stop";
  const LBL_FAST_CB = "entry_fast_cb";
  const LBL_FALLBACK = "entry_fallback";
  const LBL_FN_OWNER = "fn_owner";
  const LBL_FN_SWEEP = "fn_sweep";
  const LBL_FN_EXECUTE = "fn_execute";
  const LBL_FN_EXECUTE_RAW = "fn_execute_raw";
  const LBL_FN_EXEC_SUBSCRIPT = "fn_exec_subscript";
  const LBL_REVERT0 = "entry_revert0";
  const LBL_FAST_LOOP = "fast_direct_loop";
  const LBL_FAST_DONE = "fast_direct_done";
  const LBL_OP_00 = "fast_op_00";
  const LBL_OP_01 = "fast_op_01";
  const LBL_OP_02 = "fast_op_02";
  const LBL_OP_03 = "fast_op_03";
  const LBL_OP_03_SWEEP_RET = "fast_op_03_sweep_ret";
  const LBL_OP_05 = "fast_op_05";
  const LBL_OP_0A = "fast_op_0a";
  const LBL_OP_0A_COLD = "fast_op_0a_cold";
  const LBL_OP_0A_AFTER = "fast_op_0a_after";
  const LBL_OP_0E = "fast_op_0e";
  const LBL_OP_0E_AFTER = "fast_op_0e_after";
  const LBL_OP_10 = "fast_op_10";
  const LBL_0x10_POST = "fast_op_10_post";
  const LBL_OP_11 = "fast_op_11";
  const LBL_OP_12 = "fast_op_12";
  const LBL_0x12_POST = "fast_op_12_post";
  const LBL_OP_17 = "fast_op_17";
  const LBL_0x17_POST = "fast_op_17_post";
  const LBL_17_GAS_SUB = "fast_17_gas_sub";
  const LBL_17_EXTRA_SUB = "fast_17_extra_sub";
  const LBL_17_GP_DROP = "fast_17_gp_drop";
  const LBL_17_COST_DROP = "fast_17_cost_drop";
  const LBL_17_MIN_DROP = "fast_17_min_drop";
  const LBL_SWEEP_PAYOUT = "fast_sweep_payout";
  const LBL_SWEEP_OWNER = "fast_sweep_owner";
  const LBL_SWEEP_DONE = "fast_sweep_done";
  const LBL_AFTER_LEGACY = "fast_after_legacy";
  const LBL_FAST_WETH_BAL = "fast_weth_bal";
  const LBL_FAST_BUBBLE_CALL = "fast_bubble_call";
  const LBL_FAST_BUBBLE_CALLVAL = "fast_bubble_callval";
  const DYN_AMT_SLOT = 0x1338n;
  const DYN_BASE_SLOT = 0x1339n;
  const LBL_FAST_TOK_BAL = "fast_tok_bal";
  const LBL_FAST_TOK_BAL_NATIVE = "fast_tok_bal_native";
  const LBL_FAST_CB_NO_TARGET = "fast_cb_no_target";
  const LBL_OP_08_FAST = "fast_op_08";
  const LBL_OP_13 = "fast_op_13";
  const LBL_13_AFTER_DEBT = "fast_13_after_debt";
  const LBL_13_STORE_DEBT = "fast_13_store_debt";
  const LBL_13_AFTER_P1 = "fast_13_after_p1";
  const LBL_13_AFTER_P2 = "fast_13_after_p2";
  const LBL_13_NO_CB_SET = "fast_13_no_cb_set";
  const LBL_13_AFTER_CB_SET = "fast_13_after_cb_set";
  const LBL_13_DO_CALL = "fast_13_do_call";
  const LBL_13_AFTER_CB_CLR = "fast_13_after_cb_clr";
  const LBL_13_STORE_CAP = "fast_13_store_cap";
  const LBL_13_DONE = "fast_13_done";
  const LBL_OP_14 = "fast_op_14";
  const LBL_14_M1 = "fast_14_m1";
  const LBL_14_M2 = "fast_14_m2";
  const LBL_14_M3 = "fast_14_m3";
  const LBL_14_M4 = "fast_14_m4";
  const LBL_OP_15 = "fast_op_15";
  const LBL_15_POST = "fast_op_15_post";

  // 1) receive() external payable: calldatasize() == 0 -> STOP (~18 gas)
  raw(0x36, 0, 1); raw(0x15, 1, 1); jmpi(LBL_STOP);

  // 2) Ultra-fast 0x11 CALL_CB callback check BEFORE selector dispatch!
  push(STATE_SLOT); raw(0x5c, 1, 1); // [s]
  dup(1); push(AUTO_CLEAR_BIT); raw(0x16, 2, 1); jmpi(LBL_FAST_CB); // [s]
  pop1(); // []

  // 3) calldatasize() < 4 -> legacy fallback()
  push(4n); raw(0x36, 0, 1); raw(0x10, 2, 1); jmpi(LBL_FALLBACK);

  // 4) Pure-stack selector dispatch (executeRaw FIRST!)
  push(0n); raw(0x35, 1, 1); push(224n); raw(0x1c, 2, 1); // [sel]
  dup(1); push(SEL_EXECUTE_RAW); raw(0x14, 2, 1); jmpi(LBL_FN_EXECUTE_RAW);
  dup(1); push(SEL_EXECUTE); raw(0x14, 2, 1); jmpi(LBL_FN_EXECUTE);
  dup(1); push(SEL_EXEC_SUBSCRIPT); raw(0x14, 2, 1); jmpi(LBL_FN_EXEC_SUBSCRIPT);
  dup(1); push(SEL_OWNER); raw(0x14, 2, 1); jmpi(LBL_FN_OWNER);
  dup(1); push(SEL_SWEEP); raw(0x14, 2, 1); jmpi(LBL_FN_SWEEP);
  pop1(); // [] -> fall through to legacy fallback()

  // ── Legacy fallback() external payable (handles 0x02 and 0x0e guarded callbacks) ──
  asm.markLabel(LBL_FALLBACK);
  mstore(0x00n, tload(STATE_SLOT)); // state
  mstore(0x20n, and(shr(224n, mload(0x00n)), 0xffffffn)); // field2 = scriptStart
  jumpi(LBL_STOP, iszero(mload(0x20n)));
  mstore(0x80n, calldataload(sub(mload(0x20n), 32n)));
  mstore(0xa0n, and(mload(0x00n), TARGET_MASK));
  ifThen(gt(mload(0x80n), 0xffffffffffffffffn), () => panic(0x41));
  ifThen(mload(0xa0n), () => {
    ifThen(iszero(eq(mload(0xa0n), caller())), () => fail("runtime callback sender"));
    ifThen(
      or(gt(mload(0x20n), calldatasize()), gt(mload(0x80n), sub(calldatasize(), mload(0x20n)))),
      () => fail("runtime callback bounds"),
    );
    calldatacopy(0xc0n, mload(0x20n), mload(0x80n));
    ifThen(iszero(eq(keccak256(0xc0n, mload(0x80n)), tload(CALLBACK_HASH_SLOT))), () =>
      fail("runtime callback script"),
    );
    tstore(STATE_SLOT, or(clearLow160(mload(0x00n), shl, shr), 1n));
  });
  // Enter pure-stack fastDirectLoop([LBL_STOP, field2 + scriptLen, field2])
  asm.pushLabel(LBL_STOP);
  asm.evalExpr(add(mload(0x20n), mload(0x80n)));
  asm.evalExpr(mload(0x20n));
  jmp(LBL_FAST_LOOP);

  // ── Ultra-fast 0x11 / 0x13 CALL_CB callback entry (authenticated caller==target + auto-clear STATE_SLOT) ──
  asm.stackDepth = 1; // [s]
  asm.markLabel(LBL_FAST_CB);
  push(0n); push(STATE_SLOT); raw(0x5d, 2, 0); // TSTORE(STATE_SLOT, 0) immediately!
  dup(1); push(TARGET_MASK); raw(0x16, 2, 1); // [s, expectedTarget]
  dup(1); raw(0x15, 1, 1); jmpi(LBL_FAST_CB_NO_TARGET);
  raw(0x33, 0, 1); raw(0x14, 2, 1); raw(0x15, 1, 1); jmpi(getFailStub("runtime callback sender"));
  push(0n);
  asm.stackDepth = 2;
  asm.markLabel(LBL_FAST_CB_NO_TARGET);
  pop1(); // [s]
  push(224n); raw(0x1c, 2, 1); // [start] (uint16 field2, top 16 bits are 0)
  dup(1); push(32n); raw(0x11, 2, 1); jmpi(LBL_REVERT0); // 32 > start -> revert
  raw(0x36, 0, 1); dup(2); raw(0x11, 2, 1); jmpi(LBL_REVERT0); // start > cds -> revert
  push(32n); dup(2); raw(0x03, 2, 1); raw(0x35, 1, 1); // [start, len = calldataload(start - 32)]
  dup(2); raw(0x36, 0, 1); raw(0x03, 2, 1); // [start, len, cds - start]
  dup(2); raw(0x11, 2, 1); jmpi(LBL_REVERT0); // len > cds - start -> revert
  dup(2); raw(0x01, 2, 1); // [start, end = start + len]
  asm.pushLabel(LBL_STOP); // [start, end, LBL_STOP]
  swap(2); // [LBL_STOP, end, start]
  jmp(LBL_FAST_LOOP);

  // ── executeRaw() external onlyOwner (pure-stack zero-frame entry!) ──
  asm.stackDepth = 1; // [sel]
  asm.markLabel(LBL_FN_EXECUTE_RAW);
  pop1();
  raw(0x34, 0, 1); jmpi(LBL_REVERT0);
  raw(0x33, 0, 1); asm.pushOwner(); raw(0x14, 2, 1); raw(0x15, 1, 1); jmpi(getFailStub("not owner"));
  asm.pushLabel(LBL_STOP);
  raw(0x36, 0, 1); // endPos = calldatasize()
  push(4n);        // ip = 4
  jmp(LBL_FAST_LOOP);

  // ── execute(bytes calldata script) external onlyOwner ──
  asm.stackDepth = 1; // [sel]
  asm.markLabel(LBL_FN_EXECUTE);
  pop1();
  jumpi(LBL_REVERT0, callvalue());
  ifThen(iszero(eq(caller(), owner())), () => fail("not owner"));
  jumpi(LBL_REVERT0, lt(calldatasize(), 68n));
  mstore(0x00n, calldataload(4n)); // ABI offset
  jumpi(LBL_REVERT0, gt(mload(0x00n), sub(calldatasize(), 36n)));
  mstore(0x20n, add(4n, mload(0x00n))); // length word pos
  mstore(0x80n, calldataload(mload(0x20n))); // scriptLen
  mstore(0x20n, add(mload(0x20n), 32n)); // cdStart
  jumpi(LBL_REVERT0, gt(mload(0x80n), sub(calldatasize(), mload(0x20n))));
  asm.pushLabel(LBL_STOP);
  asm.evalExpr(add(mload(0x20n), mload(0x80n))); // cdEnd
  asm.evalExpr(mload(0x20n));                    // cdStart
  jmp(LBL_FAST_LOOP);

  // ── execSubscript(bytes calldata script) external ──
  asm.stackDepth = 1; // [sel]
  asm.markLabel(LBL_FN_EXEC_SUBSCRIPT);
  pop1();
  jumpi(LBL_REVERT0, callvalue());
  ifThen(iszero(eq(caller(), address())), () => fail("not self"));
  jumpi(LBL_REVERT0, lt(calldatasize(), 68n));
  mstore(0x00n, calldataload(4n));
  jumpi(LBL_REVERT0, gt(mload(0x00n), sub(calldatasize(), 36n)));
  mstore(0x20n, add(4n, mload(0x00n)));
  mstore(0x80n, calldataload(mload(0x20n)));
  mstore(0x20n, add(mload(0x20n), 32n));
  jumpi(LBL_REVERT0, gt(mload(0x80n), sub(calldatasize(), mload(0x20n))));
  asm.pushLabel(LBL_STOP);
  asm.evalExpr(add(mload(0x20n), mload(0x80n)));
  asm.evalExpr(mload(0x20n));
  jmp(LBL_FAST_LOOP);

  // ── owner() external view returns (address) ──
  asm.stackDepth = 1; // [sel]
  asm.markLabel(LBL_FN_OWNER);
  pop1();
  jumpi(LBL_REVERT0, callvalue());
  mstore(0n, owner());
  evmReturn(0n, 32n);

  // ── sweep(address token) external onlyOwner ──
  asm.stackDepth = 1; // [sel]
  asm.markLabel(LBL_FN_SWEEP);
  pop1();
  jumpi(LBL_REVERT0, callvalue());
  jumpi(LBL_REVERT0, lt(calldatasize(), 36n));
  ifThen(iszero(eq(caller(), owner())), () => fail("not owner"));
  mstore(0x80n, calldataload(4n));
  jumpi(LBL_REVERT0, shr(160n, mload(0x80n)));
  mstore(0x40n, 0xc0n);
  mstore(0x60n, 0n);
  mstore(0xa0n, callSub1("erc20Balance", [mload(0x80n)]));
  ifThen(mload(0xa0n), () => {
    mstore(0x00n, shl(224n, SEL_TRANSFER));
    mstore(0x04n, owner());
    mstore(0x24n, mload(0xa0n));
    ifThen(iszero(callExpr(gas(), mload(0x80n), 0n, 0x00n, 0x44n, 0n, 0n)), () => fail("sweep failed"));
  });

  asm.stackDepth = 0;
  asm.markLabel(LBL_STOP);
  stop();

  asm.stackDepth = 0;
  asm.markLabel(LBL_REVERT0);
  evmRevert(0n, 0n);

  // ═══════════════════════════════════════════════════════════════════════
  // 1B. PURE-STACK ZERO-FRAME DIRECT OPCODE ENGINE (BotVM v3 Hot Path)
  // Stack invariant at LBL_FAST_LOOP: [retTarget, endPos, ip] (depth = 3)
  // Scratch memory starts at 0x00; ZERO 0x40/0x60 memory frame allocated!
  // ═══════════════════════════════════════════════════════════════════════
  asm.stackDepth = 3;
  asm.markLabel(LBL_FAST_LOOP);
  dup(2); dup(2); raw(0x10, 2, 1); raw(0x15, 1, 1); jmpi(LBL_FAST_DONE); // ip >= endPos -> done
  dup(1); raw(0x35, 1, 1); push(0n); raw(0x1a, 2, 1); // [ret, end, ip, op]
  swap(1); push(1n); raw(0x01, 2, 1); swap(1);        // [ret, end, ip', op]

  // Hot-path opcode dispatch (0x00 CALL & 0x11 CALL_CB checked first!)
  dup(1); raw(0x15, 1, 1); jmpi(LBL_OP_00);
  dup(1); push(0x13n); raw(0x14, 2, 1); jmpi(LBL_OP_13);
  dup(1); push(0x11n); raw(0x14, 2, 1); jmpi(LBL_OP_11);
  dup(1); push(0x14n); raw(0x14, 2, 1); jmpi(LBL_OP_14);
  dup(1); push(0x15n); raw(0x14, 2, 1); jmpi(LBL_OP_15);
  dup(1); push(0x08n); raw(0x14, 2, 1); jmpi(LBL_OP_08_FAST);
  dup(1); push(0x03n); raw(0x14, 2, 1); jmpi(LBL_OP_03);
  dup(1); push(0x05n); raw(0x14, 2, 1); jmpi(LBL_OP_05);
  dup(1); push(0x02n); raw(0x14, 2, 1); jmpi(LBL_OP_02);
  dup(1); push(0x01n); raw(0x14, 2, 1); jmpi(LBL_OP_01);
  dup(1); push(0x0an); raw(0x14, 2, 1); jmpi(LBL_OP_0A);
  dup(1); push(0x12n); raw(0x14, 2, 1); jmpi(LBL_OP_12);
  dup(1); push(0x17n); raw(0x14, 2, 1); jmpi(LBL_OP_17);
  dup(1); push(0x10n); raw(0x14, 2, 1); jmpi(LBL_OP_10);
  dup(1); push(0x0en); raw(0x14, 2, 1); jmpi(LBL_OP_0E);

  // Legacy opcode handoff (0x04, 0x06..0x09, 0x0b..0x0d, 0x0f, or invalid) -> single-step subRunTopVM -> return to fastDirectLoop!
  pop1(); // [ret, end, ip']
  push(1n); swap(1); raw(0x03, 2, 1); // [ret, end, ip'-1]
  push(0x80n); push(0x40n); raw(0x52, 2, 0);
  push(0n); push(0x60n); raw(0x52, 2, 0);
  // Preserve [ret, end] below args: pass [startPos=ip'-1, endPos=end, inSweep=(ret!=LBL_STOP), retPC]
  dup(2); // [ret, end, startPos, endPos]
  dup(4); asm.pushLabel(LBL_STOP); raw(0x14, 2, 1); raw(0x15, 1, 1); // [ret, end, startPos, endPos, inSweep]
  asm.pushLabel(LBL_AFTER_LEGACY);
  asm.pushLabel(subRunTopVM.entryLabel);
  raw(0x56, 5, 1); // JUMP subRunTopVM (consumes 3 args + retPC + dest, returns nextIp -> [ret, end, nextIp])

  asm.stackDepth = 3; // [ret, end, nextIp]
  asm.markLabel(LBL_AFTER_LEGACY);
  jmp(LBL_FAST_LOOP);

  asm.stackDepth = 3;
  asm.markLabel(LBL_FAST_DONE);
  pop1(); pop1(); raw(0x56, 1, 0); // JUMP retTarget

  // ── 0x00 CALL: [target:20][len:3][payload:N] ──
  asm.stackDepth = 4; // [ret, end, ip', 0]
  asm.markLabel(LBL_OP_00);
  pop1(); // [ret, end, ip']
  dup(1); raw(0x35, 1, 1); // [ret, end, ip', word]
  dup(1); push(96n); raw(0x1c, 2, 1); // [ret, end, ip', word, target]
  swap(1); push(72n); raw(0x1c, 2, 1); push(0xffffffn); raw(0x16, 2, 1); // [ret, end, ip', target, len]
  swap(2); push(23n); raw(0x01, 2, 1); // [ret, end, len, target, payloadStart]
  dup(3); dup(2); raw(0x01, 2, 1);     // [ret, end, len, target, payloadStart, nextIp]
  dup(5); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("script slice bounds")); // nextIp > end
  dup(4); dup(3); push(0n); raw(0x37, 3, 0); // CALLDATACOPY(0, payloadStart, len)
  swap(1); pop1(); // [ret, end, len, target, nextIp]
  swap(2);         // [ret, end, nextIp, target, len]
  push(0n); push(0n); swap(2); push(0n); push(0n); dup(6); raw(0x5a, 0, 1); raw(0xf1, 7, 1); // [ret, end, nextIp, target, ok]
  swap(1); pop1(); // [ret, end, nextIp, ok]
  raw(0x15, 1, 1); jmpi(LBL_FAST_BUBBLE_CALL);
  jmp(LBL_FAST_LOOP);

  // ── 0x11 CALL_CB: [field2:2][target:20][len:2][payload:N] ──
  asm.stackDepth = 4; // [ret, end, ip', 0x11]
  asm.markLabel(LBL_OP_11);
  pop1(); // [ret, end, ip']
  dup(1); raw(0x35, 1, 1); // [ret, end, ip', word]
  dup(1); push(240n); raw(0x1c, 2, 1); // [ret, end, ip', word, field2]
  dup(1); raw(0x15, 1, 1); jmpi(getFailStub("script size bounds")); // reject field2 == 0
  push(224n); raw(0x1b, 2, 1); push(AUTO_CLEAR_BIT); raw(0x17, 2, 1); // [..., word, hiBits]
  dup(2); push(16n); raw(0x1b, 2, 1); push(96n); raw(0x1c, 2, 1); // [..., word, hiBits, target]
  dup(1); swap(2); raw(0x17, 2, 1); // [..., word, target, stateVal = hiBits | target]
  push(STATE_SLOT); raw(0x5d, 2, 0); // TSTORE(STATE_SLOT, stateVal) -> [ret, end, ip', word, target]
  swap(1); push(64n); raw(0x1c, 2, 1); push(0xffffn); raw(0x16, 2, 1); // [ret, end, ip', target, len]
  swap(2); push(24n); raw(0x01, 2, 1); // [ret, end, len, target, payloadStart]
  dup(3); dup(2); raw(0x01, 2, 1);     // [ret, end, len, target, payloadStart, nextIp]
  dup(5); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("script slice bounds")); // nextIp > end
  dup(4); dup(3); push(0n); raw(0x37, 3, 0); // CALLDATACOPY(0, payloadStart, len)
  swap(1); pop1(); // [ret, end, len, target, nextIp]
  swap(2);         // [ret, end, nextIp, target, len]
  push(0n); push(0n); swap(2); push(0n); push(0n); dup(6); raw(0x5a, 0, 1); raw(0xf1, 7, 1); // [ret, end, nextIp, target, ok]
  push(0n); push(STATE_SLOT); raw(0x5d, 2, 0); // TSTORE(STATE_SLOT, 0)
  swap(1); pop1(); // [ret, end, nextIp, ok]
  raw(0x15, 1, 1); jmpi(LBL_FAST_BUBBLE_CALL);
  jmp(LBL_FAST_LOOP);

  // ── 0x01 CALL_VALUE: [target:20][value:12][len:3][payload:N] ──
  asm.stackDepth = 4; // [ret, end, ip', 0x01]
  asm.markLabel(LBL_OP_01);
  pop1(); // [ret, end, ip']
  dup(1); raw(0x35, 1, 1); // [ret, end, ip', w0]
  dup(1); push(96n); raw(0x1c, 2, 1); // [ret, end, ip', w0, target]
  swap(1); push(160n); raw(0x1b, 2, 1); push(160n); raw(0x1c, 2, 1); // [ret, end, ip', target, val]
  dup(3); push(32n); raw(0x01, 2, 1); raw(0x35, 1, 1); push(232n); raw(0x1c, 2, 1); // [ret, end, ip', target, val, len]
  swap(3); push(35n); raw(0x01, 2, 1); // [ret, end, len, target, val, payloadStart]
  dup(4); dup(2); raw(0x01, 2, 1);     // [ret, end, len, target, val, payloadStart, nextIp]
  dup(6); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("script slice bounds")); // nextIp > end
  dup(5); dup(3); push(0n); raw(0x37, 3, 0); // CALLDATACOPY(0, payloadStart, len)
  swap(1); pop1(); // [ret, end, len, target, val, nextIp]
  swap(3);         // [ret, end, nextIp, target, val, len]
  push(0n); push(0n); swap(2); push(0n); dup(5); dup(7); raw(0x5a, 0, 1); raw(0xf1, 7, 1); // [ret, end, nextIp, target, val, ok]
  swap(2); pop1(); pop1(); // [ret, end, nextIp, ok]
  raw(0x15, 1, 1); jmpi(LBL_FAST_BUBBLE_CALLVAL);
  jmp(LBL_FAST_LOOP);

  // ── 0x02 SET_FIELD2: [field2:3] ──
  asm.stackDepth = 4; // [ret, end, ip', 0x02]
  asm.markLabel(LBL_OP_02);
  pop1(); // [ret, end, ip']
  dup(1); push(3n); raw(0x01, 2, 1); // [ret, end, ip', nextIp]
  dup(3); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("script size bounds")); // nextIp > end
  swap(1); raw(0x35, 1, 1); push(232n); raw(0x1c, 2, 1); push(224n); raw(0x1b, 2, 1); // [ret, end, nextIp, f2<<224]
  push(STATE_SLOT); raw(0x5c, 1, 1); push(PRESERVE_F1_LOW160); raw(0x16, 2, 1); raw(0x17, 2, 1);
  push(STATE_SLOT); raw(0x5d, 2, 0);
  jmp(LBL_FAST_LOOP);

  // ── 0x03 RETURN: [len:3][data:N] ──
  asm.stackDepth = 4; // [ret, end, ip', 0x03]
  asm.markLabel(LBL_OP_03);
  pop1(); // [ret, end, ip']
  dup(1); push(3n); raw(0x01, 2, 1); // [ret, end, ip', dataStart]
  dup(3); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("script size bounds"));
  swap(1); raw(0x35, 1, 1); push(232n); raw(0x1c, 2, 1); // [ret, end, dataStart, len]
  dup(2); dup(2); raw(0x01, 2, 1); // [ret, end, dataStart, len, dataEnd]
  dup(4); swap(1); raw(0x11, 2, 1); jmpi(getFailStub("script return bounds")); // dataEnd > end
  dup(4); asm.pushLabel(LBL_STOP); raw(0x14, 2, 1); raw(0x15, 1, 1); jmpi(LBL_OP_03_SWEEP_RET);
  dup(1); dup(3); push(0n); raw(0x37, 3, 0); // CALLDATACOPY(0, dataStart, len)
  push(0n); raw(0xf3, 2, 0); // RETURN(0, len)

  asm.stackDepth = 4; // [ret, end, dataStart, len]
  asm.markLabel(LBL_OP_03_SWEEP_RET);
  pop1(); pop1(); pop1(); raw(0x56, 1, 0); // JUMP retTarget

  // ── 0x05 CLEAR_STATE ──
  asm.stackDepth = 4; // [ret, end, ip', 0x05]
  asm.markLabel(LBL_OP_05);
  pop1(); // [ret, end, ip']
  push(STATE_SLOT); raw(0x5c, 1, 1); push(PRESERVE_F1_LOW160); raw(0x16, 2, 1);
  push(STATE_SLOT); raw(0x5d, 2, 0);
  jmp(LBL_FAST_LOOP);

  // ── 0x0a ENSURE_ALLOWANCE (inline zero-frame warm check, cold fallback to ensureAllowance) ──
  asm.stackDepth = 4; // [ret, end, ip', 0x0a]
  asm.markLabel(LBL_OP_0A);
  pop1(); // [ret, end, ip']
  dup(1); push(104n); raw(0x01, 2, 1); // [ret, end, ip', nextIp]
  dup(3); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("allowance bounds"));
  push(SEL_ALLOWANCE << 224n); push(0n); raw(0x52, 2, 0);
  raw(0x30, 0, 1); push(4n); raw(0x52, 2, 0);
  dup(2); push(20n); raw(0x01, 2, 1); raw(0x35, 1, 1); push(96n); raw(0x1c, 2, 1); push(0x24n); raw(0x52, 2, 0);
  push(0x20n); push(0n); push(0x44n); push(0n);
  dup(6); raw(0x35, 1, 1); push(96n); raw(0x1c, 2, 1); // token
  raw(0x5a, 0, 1); raw(0xfa, 6, 1); // [ret, end, ip', nextIp, ok]
  raw(0x15, 1, 1); jmpi(LBL_OP_0A_COLD);
  push(32n); raw(0x3d, 0, 1); raw(0x10, 2, 1); jmpi(LBL_OP_0A_COLD); // rds < 32
  dup(2); push(40n); raw(0x01, 2, 1); raw(0x35, 1, 1); // [ret, end, ip', nextIp, min]
  push(0n); raw(0x51, 1, 1); raw(0x10, 2, 1); jmpi(LBL_OP_0A_COLD); // MLOAD(0) < min
  swap(1); pop1(); // [ret, end, nextIp]
  jmp(LBL_FAST_LOOP);

  asm.stackDepth = 4; // [ret, end, ip', nextIp]
  asm.markLabel(LBL_OP_0A_COLD);
  push(0x80n); push(0x40n); raw(0x52, 2, 0);
  push(0n); push(0x60n); raw(0x52, 2, 0);
  dup(2); raw(0x35, 1, 1); push(96n); raw(0x1c, 2, 1); // token
  dup(3); push(20n); raw(0x01, 2, 1); raw(0x35, 1, 1); push(96n); raw(0x1c, 2, 1); // spender
  dup(4); push(40n); raw(0x01, 2, 1); raw(0x35, 1, 1); // min
  dup(5); push(72n); raw(0x01, 2, 1); raw(0x35, 1, 1); // grant
  asm.pushLabel(LBL_OP_0A_AFTER);
  asm.pushLabel(subEnsureAllowance.entryLabel);
  raw(0x56, 6, 0);

  asm.stackDepth = 4; // [ret, end, ip', nextIp]
  asm.markLabel(LBL_OP_0A_AFTER);
  swap(1); pop1(); // [ret, end, nextIp]
  jmp(LBL_FAST_LOOP);

  // ── 0x0e RUNTIME_PROGRAM_SLICE (mixed-mode bridge back into fastDirectLoop) ──
  asm.stackDepth = 4; // [ret, end, ip', 0x0e]
  asm.markLabel(LBL_OP_0E);
  pop1(); // [ret, end, ip']
  dup(1); push(35n); raw(0x01, 2, 1); // [ret, end, ip', subStart]
  dup(3); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("runtime program header"));
  dup(2); push(32n); raw(0x01, 2, 1); raw(0x35, 1, 1); push(232n); raw(0x1c, 2, 1); // [ret, end, ip', subStart, size]
  dup(2); raw(0x01, 2, 1); // [ret, end, ip', subStart, subEnd]
  dup(4); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("runtime program bounds"));
  push(0x80n); push(0x40n); raw(0x52, 2, 0);
  push(0n); push(0x60n); raw(0x52, 2, 0);
  dup(2); // subStart
  dup(2); // subEnd
  dup(5); raw(0x35, 1, 1); // amount (MaxUint256 sentinel => read TLOAD(DYN_AMT_SLOT))
  const LBL_0E_HAVE_AMT = asm.freshLabel("op_0e_have_amt");
  dup(1); raw(0x19, 1, 1); jmpi(LBL_0E_HAVE_AMT);
  pop1(); push(DYN_AMT_SLOT); raw(0x5c, 1, 1);
  dup(1); raw(0x15, 1, 1); jmpi(getFailStub("min profit"));
  asm.stackDepth = 8;
  asm.markLabel(LBL_0E_HAVE_AMT);
  push(0n); push(0n); push(0n); push(0n);
  asm.pushLabel(LBL_OP_0E_AFTER);
  asm.pushLabel(subRunKernelEntry.entryLabel);
  raw(0x56, 9, 2); // consumes 7 args + retPC + dest, returns 2 values

  asm.stackDepth = 7; // [ret, end, ip', subStart, subEnd, r0, r1]
  asm.markLabel(LBL_OP_0E_AFTER);
  pop1(); pop1();
  swap(2); pop1(); pop1(); // [ret, end, subEnd]
  jmp(LBL_FAST_LOOP);

  // Helper macro: call zero-frame LBL_FAST_WETH_BAL (pushes WETH.balanceOf(address(this)))
  const callFastWethBal = () => {
    const retLbl = asm.freshLabel("after_wbal");
    asm.pushLabel(retLbl);
    asm.pushLabel(LBL_FAST_WETH_BAL);
    raw(0x56, 2, 1);
    asm.markLabel(retLbl);
  };

  // ── 0x10 NATIVE_COINBASE_SWEEP: [bribeWei:12][minProfitWei:12][innerScript...] ──
  asm.stackDepth = 4; // [ret, end, ip', 0x10]
  asm.markLabel(LBL_OP_10);
  pop1(); // [ret, end, ip']
  dup(1); push(24n); raw(0x01, 2, 1); // [ret, end, ip', innerStart]
  dup(3); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("sweep header"));
  swap(1); raw(0x35, 1, 1); // [ret, end, innerStart, w]
  dup(1); push(160n); raw(0x1c, 2, 1); // [ret, end, innerStart, w, bribeWei]
  swap(1); push(96n); raw(0x1b, 2, 1); push(160n); raw(0x1c, 2, 1); // [ret, end, innerStart, bribeWei, minProfitWei]
  dup(1); raw(0x15, 1, 1); jmpi(getFailStub("sweep config"));
  dup(1); dup(3); raw(0x11, 2, 1); jmpi(getFailStub("sweep config")); // bribeWei > minProfitWei
  callFastWethBal(); // [ret, end, innerStart, bribeWei, minProfitWei, preWeth]
  asm.pushLabel(LBL_0x10_POST);
  dup(6); // end
  dup(6); // innerStart
  jmp(LBL_FAST_LOOP);

  asm.stackDepth = 6; // [ret, end, innerStart, bribeWei, minProfitWei, preWeth]
  asm.markLabel(LBL_0x10_POST);
  callFastWethBal(); // [..., bribeWei, minProfitWei, preWeth, postWeth]
  dup(2); dup(2); raw(0x10, 2, 1); jmpi(getFailStub("min profit")); // postWeth < preWeth
  raw(0x03, 2, 1); // delta = postWeth - preWeth -> [..., bribeWei, minProfitWei, delta]
  dup(2); swap(1); raw(0x10, 2, 1); jmpi(getFailStub("min profit")); // delta < minProfitWei
  jmp(LBL_SWEEP_PAYOUT); // [ret, end, innerStart, bribeWei, minProfitWei] (depth 5)

  // ── 0x12 FAST_WETH_SWEEP: [bribeWei:12][minPostWeth:12][withdrawAmt:12][innerScript...] ──
  asm.stackDepth = 4; // [ret, end, ip', 0x12]
  asm.markLabel(LBL_OP_12);
  pop1(); // [ret, end, ip']
  dup(1); push(36n); raw(0x01, 2, 1); // [ret, end, ip', innerStart]
  dup(3); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("sweep header")); // innerStart > end
  swap(1); // [ret, end, innerStart, ip']
  dup(1); raw(0x35, 1, 1); // [ret, end, innerStart, ip', w0]
  dup(1); push(160n); raw(0x1c, 2, 1); // [ret, end, innerStart, ip', w0, bribeWei]
  swap(2); // [ret, end, innerStart, bribeWei, w0, ip']
  push(24n); raw(0x01, 2, 1); raw(0x35, 1, 1); push(160n); raw(0x1c, 2, 1); // [ret, end, innerStart, bribeWei, w0, withdrawAmt]
  swap(1); push(96n); raw(0x1b, 2, 1); push(160n); raw(0x1c, 2, 1); // [ret, end, innerStart, bribeWei, withdrawAmt, minPostWeth]
  dup(2); raw(0x15, 1, 1); jmpi(getFailStub("sweep config")); // withdrawAmt == 0
  dup(2); dup(4); raw(0x11, 2, 1); jmpi(getFailStub("sweep config")); // bribeWei > withdrawAmt
  asm.pushLabel(LBL_0x12_POST); // [ret, end, innerStart, bribeWei, withdrawAmt, minPostWeth, LBL_0x12_POST]
  dup(6); // end
  dup(6); // innerStart
  jmp(LBL_FAST_LOOP);

  asm.stackDepth = 6; // [ret, end, innerStart, bribeWei, withdrawAmt, minPostWeth]
  asm.markLabel(LBL_0x12_POST);
  callFastWethBal(); // [ret, end, innerStart, bribeWei, withdrawAmt, minPostWeth, postWeth]
  raw(0x10, 2, 1); jmpi(getFailStub("min profit")); // postWeth < minPostWeth -> pops both, falls into LBL_SWEEP_PAYOUT!

  // ── Shared Sweep Payout (depth 5: [ret, _, _, bribeWei, withdrawAmt]) ──
  asm.stackDepth = 5;
  asm.markLabel(LBL_SWEEP_PAYOUT);
  push(1n); push(STATE_SLOT); raw(0x5d, 2, 0); // Lock callbacks
  push(SEL_WITHDRAW << 224n); push(0n); raw(0x52, 2, 0);
  dup(1); push(4n); raw(0x52, 2, 0);
  push(0n); push(0n); push(0x24n); push(0n); push(0n); push(WETH_MAINNET); raw(0x5a, 0, 1); raw(0xf1, 7, 1);
  raw(0x15, 1, 1); jmpi(getFailStub("weth withdraw failed"));
  dup(2); raw(0x15, 1, 1); jmpi(LBL_SWEEP_OWNER);
  push(0n); push(0n); push(0n); push(0n); dup(6); raw(0x41, 0, 1); raw(0x5a, 0, 1); raw(0xf1, 7, 1);
  raw(0x15, 1, 1); jmpi(getFailStub("coinbase tip failed"));

  asm.stackDepth = 5;
  asm.markLabel(LBL_SWEEP_OWNER);
  raw(0x03, 2, 1); // ownerPayout = withdrawAmt - bribeWei -> [ret, _, _, ownerPayout]
  dup(1); raw(0x15, 1, 1); jmpi(LBL_SWEEP_DONE);
  push(0n); push(0n); push(0n); push(0n); dup(5); asm.pushOwner(); raw(0x5a, 0, 1); raw(0xf1, 7, 1);
  raw(0x15, 1, 1); jmpi(getFailStub("owner sweep failed"));

  asm.stackDepth = 4; // [ret, _, _, ownerPayout]
  asm.markLabel(LBL_SWEEP_DONE);
  pop1(); pop1(); pop1(); raw(0x56, 1, 0); // JUMP retTarget

  // ── 0x17 DYNAMIC_WETH_SWEEP:
  //   [gasBudgetFloorWei:12][baseBilledGas:4][expectedInnerGas:4][minNetProfitWei:8][shareBps:2][innerScript...]
  //   P0-4 shallow 5-slot stack across LBL_FAST_LOOP: [ret, end, headerIp, preWeth, g_pre]
  asm.stackDepth = 4; // [ret, end, headerIp, 0x17]
  asm.markLabel(LBL_OP_17);
  pop1();                                                             // 3: [ret, end, headerIp]
  dup(2); dup(2); push(30n); raw(0x01, 2, 1);                         // 5: [ret, end, headerIp, end, headerIp+30]
  raw(0x10, 2, 1); raw(0x15, 1, 1); jmpi(getFailStub("sweep header")); // 3: require (headerIp+30) < end
  dup(1); raw(0x35, 1, 1);                                            // 4: [ret, end, headerIp, w]
  // Validate baseBilledGas != 0
  dup(1); push(96n); raw(0x1b, 2, 1); push(224n); raw(0x1c, 2, 1);    // 5: [..., w, baseBilledGas]
  raw(0x15, 1, 1); jmpi(getFailStub("sweep config"));                 // 4: [ret, end, headerIp, w]
  // Validate minNetProfitWei != 0
  dup(1); push(160n); raw(0x1b, 2, 1); push(192n); raw(0x1c, 2, 1);   // 5: [..., w, minNetProfitWei]
  raw(0x15, 1, 1); jmpi(getFailStub("sweep config"));                 // 4: [ret, end, headerIp, w]
  // Validate shareBps in [1, 10000] (consumes w)
  push(224n); raw(0x1b, 2, 1); push(240n); raw(0x1c, 2, 1);           // 4: [ret, end, headerIp, shareBps]
  dup(1); raw(0x15, 1, 1); jmpi(getFailStub("sweep config"));         // 4: shareBps == 0
  push(10000n); raw(0x10, 2, 1); jmpi(getFailStub("sweep config"));   // 3: 10000 < shareBps -> [ret, end, headerIp]
  callFastWethBal();                                                  // 4: [ret, end, headerIp, preWeth]
  raw(0x5a, 0, 1);                                                    // 5: [ret, end, headerIp, preWeth, g_pre]
  asm.pushLabel(LBL_0x17_POST);                                       // 6: [ret, end, headerIp, preWeth, g_pre, LBL_0x17_POST]
  dup(5);                                                             // 7: [..., LBL_0x17_POST, end]
  dup(5); push(30n); raw(0x01, 2, 1);                                 // 8: [..., LBL_0x17_POST, end, headerIp+30]
  jmp(LBL_FAST_LOOP);

  asm.stackDepth = 5; // [ret, end, headerIp, preWeth, g_pre]
  asm.markLabel(LBL_0x17_POST);
  // Immediately snapshot g_post BEFORE WETH.balanceOf so balanceOf gas is excluded from innerUsed
  raw(0x5a, 0, 1);                                                    // 6: [ret, end, headerIp, preWeth, g_pre, g_post]
  swap(1);                                                            // 6: [ret, end, headerIp, preWeth, g_post, g_pre]
  // P0-1 safe unsigned delta: innerUsed = g_pre > g_post ? g_pre - g_post : 0
  dup(2); dup(2); raw(0x11, 2, 1); jmpi(LBL_17_GAS_SUB);              // 6: GT(g_pre, g_post)
  pop1(); dup(1);                                                     // 6: [..., g_post, g_post]
  asm.stackDepth = 6;
  asm.markLabel(LBL_17_GAS_SUB);
  raw(0x03, 2, 1);                                                    // 5: [ret, end, headerIp, preWeth, innerUsed]
  push(0x80n); raw(0x52, 2, 0);                                       // 4: MSTORE(0x80, innerUsed) -> [ret, end, headerIp, preWeth]

  // Measure postWeth and actualGross = postWeth - preWeth (revert "min profit" if postWeth <= preWeth)
  callFastWethBal();                                                  // 5: [ret, end, headerIp, preWeth, postWeth]
  dup(2); dup(2); raw(0x11, 2, 1); raw(0x15, 1, 1);                   // 6: !(postWeth > preWeth)
  jmpi(getFailStub("min profit"));                                    // 5: [ret, end, headerIp, preWeth, postWeth]
  raw(0x03, 2, 1);                                                    // 4: [ret, end, headerIp, actualGross]

  // Re-read header word w = CALLDATALOAD(headerIp)
  swap(1); raw(0x35, 1, 1);                                           // 4: [ret, end, actualGross, w]

  // P0-1 safe unsigned extraInnerGas = innerUsed > expectedInnerGas ? innerUsed - expectedInnerGas : 0
  dup(1); push(128n); raw(0x1b, 2, 1); push(224n); raw(0x1c, 2, 1);   // 5: [ret, end, actualGross, w, expectedInnerGas]
  push(0x80n); raw(0x51, 1, 1);                                       // 6: [..., w, expectedInnerGas, innerUsed]
  dup(2); dup(2); raw(0x11, 2, 1); jmpi(LBL_17_EXTRA_SUB);            // 6: GT(innerUsed, expectedInnerGas)
  pop1(); dup(1);                                                     // 6: [..., expectedInnerGas, expectedInnerGas]
  asm.stackDepth = 6;
  asm.markLabel(LBL_17_EXTRA_SUB);
  raw(0x03, 2, 1);                                                    // 5: [ret, end, actualGross, w, extraInnerGas]

  // effectiveGasUnits = baseBilledGas + extraInnerGas
  dup(2); push(96n); raw(0x1b, 2, 1); push(224n); raw(0x1c, 2, 1);    // 6: [..., w, extraInnerGas, baseBilledGas]
  raw(0x01, 2, 1);                                                    // 5: [ret, end, actualGross, w, effectiveGasUnits]

  // effGasPrice = max(GASPRICE, BASEFEE) — keep GASPRICE<=BASEFEE on identical branch for eth_estimateGas & 0-tip tx
  raw(0x3a, 0, 1);                                                    // 6: [..., effectiveGasUnits, gasPrice]
  raw(0x48, 0, 1);                                                    // 7: [..., effectiveGasUnits, gasPrice, baseFee]
  dup(2); dup(2); raw(0x10, 2, 1); jmpi(LBL_17_GP_DROP);              // 7: LT(baseFee, gasPrice)
  swap(1);                                                            // 7: [..., baseFee, gasPrice]
  asm.stackDepth = 7;
  asm.markLabel(LBL_17_GP_DROP);
  pop1();                                                             // 6: [ret, end, actualGross, w, effectiveGasUnits, effGasPrice]

  // dynGasCost = effectiveGasUnits * effGasPrice
  raw(0x02, 2, 1);                                                    // 5: [ret, end, actualGross, w, dynGasCost]

  // actualGasCost = max(gasBudgetFloorWei, dynGasCost)
  dup(2); push(160n); raw(0x1c, 2, 1);                                // 6: [ret, end, actualGross, w, dynGasCost, floor]
  dup(2); dup(2); raw(0x10, 2, 1); jmpi(LBL_17_COST_DROP);            // 6: LT(floor, dynGasCost)
  swap(1);                                                            // 6: [..., floor, dynGasCost]
  asm.stackDepth = 6;
  asm.markLabel(LBL_17_COST_DROP);
  pop1();                                                             // 5: [ret, end, actualGross, w, actualGasCost]

  // Require actualGross > actualGasCost; distributable = actualGross - actualGasCost
  dup(1); dup(4); raw(0x11, 2, 1); raw(0x15, 1, 1);                   // 6: !(actualGross > actualGasCost)
  jmpi(getFailStub("min profit"));                                    // 5: [ret, end, actualGross, w, actualGasCost]
  dup(3); raw(0x03, 2, 1);                                            // 5: [ret, end, actualGross, w, distributable]

  // Unpack minNetProfitWei; require distributable > minNet; ceiling = distributable - minNet
  dup(2); push(160n); raw(0x1b, 2, 1); push(192n); raw(0x1c, 2, 1);   // 6: [ret, end, actualGross, w, distributable, minNet]
  dup(1); dup(3); raw(0x11, 2, 1); raw(0x15, 1, 1);                   // 7: !(distributable > minNet)
  jmpi(getFailStub("min profit"));                                    // 6: [ret, end, actualGross, w, distributable, minNet]
  dup(2); raw(0x03, 2, 1);                                            // 6: [ret, end, actualGross, w, distributable, ceiling]

  // rawBid = (distributable * shareBps) / 10000
  swap(2);                                                            // 6: [ret, end, actualGross, ceiling, distributable, w]
  push(224n); raw(0x1b, 2, 1); push(240n); raw(0x1c, 2, 1);           // 6: [ret, end, actualGross, ceiling, distributable, shareBps]
  raw(0x02, 2, 1);                                                    // 5: [ret, end, actualGross, ceiling, distributable * shareBps]
  push(10000n); swap(1); raw(0x04, 2, 1);                             // 5: [ret, end, actualGross, ceiling, rawBid]

  // bribeWei = min(rawBid, ceiling)
  dup(2); dup(2); raw(0x11, 2, 1); jmpi(LBL_17_MIN_DROP);             // 5: GT(rawBid, ceiling)
  swap(1);                                                            // 5: [..., rawBid, ceiling]
  asm.stackDepth = 5;
  asm.markLabel(LBL_17_MIN_DROP);
  pop1();                                                             // 4: [ret, end, actualGross, bribeWei]

  // Require bribeWei > 0
  dup(1); raw(0x15, 1, 1); jmpi(getFailStub("min profit"));           // 4: [ret, end, actualGross, bribeWei]

  // Setup depth 5 for LBL_SWEEP_PAYOUT: [ret, _, _, bribeWei, actualGross]
  push(0n); swap(2);                                                  // 5: [ret, end, 0, bribeWei, actualGross]
  jmp(LBL_SWEEP_PAYOUT);


  // Helper macro: call zero-frame LBL_FAST_TOK_BAL (consumes [token], pushes [bal])
  const callFastTokBal = () => {
    const retLbl = asm.freshLabel("after_tbal");
    asm.pushLabel(retLbl); // [..., token, retLbl]
    swap(1);               // [..., retLbl, token]
    asm.pushLabel(LBL_FAST_TOK_BAL);
    raw(0x56, 3, 1);       // JUMP LBL_FAST_TOK_BAL -> returns [..., bal]
    asm.markLabel(retLbl);
  };

  // ── Zero-frame token/native balance leaf ([retPC, token] -> [bal]) ──
  asm.stackDepth = 2; // [retPC, token]
  asm.markLabel(LBL_FAST_TOK_BAL);
  dup(1); raw(0x15, 1, 1); jmpi(LBL_FAST_TOK_BAL_NATIVE);
  push(SEL_BALANCE_OF << 224n); push(0n); raw(0x52, 2, 0);
  raw(0x30, 0, 1); push(4n); raw(0x52, 2, 0);
  push(0x20n); push(0n); push(0x24n); push(0n); dup(5); raw(0x5a, 0, 1); raw(0xfa, 6, 1); // [retPC, token, ok]
  raw(0x15, 1, 1); jmpi(getFailStub("balanceOf failed"));
  push(32n); raw(0x3d, 0, 1); raw(0x10, 2, 1); jmpi(getFailStub("balanceOf failed"));
  pop1(); push(0n); raw(0x51, 1, 1); // [retPC, bal]
  swap(1); raw(0x56, 2, 0);

  asm.stackDepth = 2; // [retPC, 0]
  asm.markLabel(LBL_FAST_TOK_BAL_NATIVE);
  pop1(); raw(0x47, 0, 1); // [retPC, selfbalance()]
  swap(1); raw(0x56, 2, 0);

  // ── 0x08 ASSERT_BALANCE_GTE (zero-frame): [token:20][threshold:32] ──
  asm.stackDepth = 4; // [ret, end, ip', 0x08]
  asm.markLabel(LBL_OP_08_FAST);
  pop1(); // [ret, end, ip']
  dup(1); push(52n); raw(0x01, 2, 1); // [ret, end, ip', nextIp]
  dup(3); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("script word bounds"));
  dup(2); raw(0x35, 1, 1); push(96n); raw(0x1c, 2, 1); // [ret, end, ip', nextIp, token]
  callFastTokBal(); // [ret, end, ip', nextIp, bal]
  dup(3); push(20n); raw(0x01, 2, 1); raw(0x35, 1, 1); // [ret, end, ip', nextIp, bal, threshold]
  swap(1); raw(0x10, 2, 1); jmpi(getFailStub("min profit")); // bal < threshold
  swap(1); pop1(); // [ret, end, nextIp]
  jmp(LBL_FAST_LOOP);

  // ── 0x13 DYN_CALL: [flags:1][field2:2][target:20][patch1:2][patch2:2][retOff:2][len:2][payload:len] ──
  const LBL_13_AFTER_DYN_IN = asm.freshLabel("fast_13_after_dyn_in");
  const LBL_13_DROP_AMT = asm.freshLabel("fast_13_drop_amt");
  const LBL_13_WITH_CB = asm.freshLabel("fast_13_with_cb");
  const LBL_13_CB_FAIL = asm.freshLabel("fast_13_cb_fail");
  const LBL_13_CB_RESTORE_POP = asm.freshLabel("fast_13_cb_restore_pop");
  const LBL_13_POST_CALL = asm.freshLabel("fast_13_post_call");

  asm.stackDepth = 4; // [ret, end, ip', 0x13]
  asm.markLabel(LBL_OP_13);
  pop1(); // [ret, end, ip']
  dup(1); push(31n); raw(0x01, 2, 1); // [ret, end, ip', payloadStart]
  dup(3); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("script size bounds"));
  swap(1); raw(0x35, 1, 1); // [ret, end, payloadStart, w0]
  dup(1); push(8n); raw(0x1c, 2, 1); push(0xffffn); raw(0x16, 2, 1); // [ret, end, payloadStart, w0, len]
  dup(1); dup(4); raw(0x01, 2, 1); // [ret, end, payloadStart, w0, len, nextIp]
  dup(5); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("script slice bounds"));
  dup(2); dup(5); push(0n); raw(0x37, 3, 0); // CALLDATACOPY(0, payloadStart, len)
  swap(3); pop1(); // [ret, end, nextIp, w0, len]
  dup(2); push(248n); raw(0x1c, 2, 1); // [ret, end, nextIp, w0, len, flags]

  // Optional LOAD_CB_DEBT (flags & 0x40)
  dup(1); push(0x40n); raw(0x16, 2, 1); raw(0x15, 1, 1); jmpi(LBL_13_AFTER_DEBT);
  dup(3); push(24n); raw(0x1c, 2, 1); push(0xffffn); raw(0x16, 2, 1); // [..., w0, len, flags, retOff]
  raw(0x36, 0, 1); dup(2); push(32n); raw(0x01, 2, 1); raw(0x11, 2, 1); jmpi(getFailStub("runtime calldata bounds"));
  raw(0x35, 1, 1); // [..., w0, len, flags, debt]
  dup(1); raw(0x15, 1, 1); jmpi(getFailStub("runtime amount mismatch"));
  dup(2); push(0x80n); raw(0x16, 2, 1); raw(0x15, 1, 1); jmpi(LBL_13_STORE_DEBT);
  dup(1); push(DYN_AMT_SLOT); raw(0x5c, 1, 1); raw(0x10, 2, 1); jmpi(getFailStub("runtime amount mismatch"));
  asm.stackDepth = 7;
  asm.markLabel(LBL_13_STORE_DEBT);
  push(DYN_AMT_SLOT); raw(0x5d, 2, 0);
  asm.stackDepth = 6;
  asm.markLabel(LBL_13_AFTER_DEBT);

  // Fast unified DYN_AMT_SLOT load for PATCH_1 (0x04) | PATCH_2 (0x08) | USE_VALUE (0x02) => mask 0x0e
  push(0n); // [ret, end, nextIp, w0, len, flags, val=0]
  dup(2); push(0x0en); raw(0x16, 2, 1); raw(0x15, 1, 1); jmpi(LBL_13_AFTER_DYN_IN);
  push(DYN_AMT_SLOT); raw(0x5c, 1, 1); // [ret, end, nextIp, w0, len, flags, val=0, amt]

  // Optional PATCH_1 (flags & 0x04)
  dup(3); push(0x04n); raw(0x16, 2, 1); raw(0x15, 1, 1); jmpi(LBL_13_AFTER_P1);
  dup(5); push(56n); raw(0x1c, 2, 1); push(0xffffn); raw(0x16, 2, 1); // p1
  dup(5); dup(2); push(32n); raw(0x01, 2, 1); raw(0x11, 2, 1); jmpi(getFailStub("runtime patch bounds"));
  dup(2); swap(1); raw(0x52, 2, 0);
  asm.stackDepth = 8;
  asm.markLabel(LBL_13_AFTER_P1);

  // Optional PATCH_2 (flags & 0x08)
  dup(3); push(0x08n); raw(0x16, 2, 1); raw(0x15, 1, 1); jmpi(LBL_13_AFTER_P2);
  dup(5); push(40n); raw(0x1c, 2, 1); push(0xffffn); raw(0x16, 2, 1); // p2
  dup(5); dup(2); push(32n); raw(0x01, 2, 1); raw(0x11, 2, 1); jmpi(getFailStub("runtime patch bounds"));
  dup(2); swap(1); raw(0x52, 2, 0);
  asm.stackDepth = 8;
  asm.markLabel(LBL_13_AFTER_P2);

  // Optional USE_VALUE (flags & 0x02)
  dup(3); push(0x02n); raw(0x16, 2, 1); raw(0x15, 1, 1); jmpi(LBL_13_DROP_AMT);
  swap(1);
  asm.stackDepth = 8;
  asm.markLabel(LBL_13_DROP_AMT);
  pop1(); // [ret, end, nextIp, w0, len, flags, val]

  asm.stackDepth = 7;
  asm.markLabel(LBL_13_AFTER_DYN_IN);

  // Split NO_CB vs HAS_CB (flags & 0x01) so non-callback hops pay 0 STATE_SLOT overhead
  dup(2); push(0x01n); raw(0x16, 2, 1); jmpi(LBL_13_WITH_CB);

  // Fast Path A: NO_CB ([ret, end, nextIp, w0, len, flags, val])
  push(0n); push(0n); dup(5); push(0n); dup(5);
  dup(9); push(72n); raw(0x1c, 2, 1); push(TARGET_MASK); raw(0x16, 2, 1); // target
  raw(0x5a, 0, 1); raw(0xf1, 7, 1); // [ret, end, nextIp, w0, len, flags, val, ok]
  swap(1); pop1(); // [ret, end, nextIp, w0, len, flags, ok]
  swap(2); pop1(); // [ret, end, nextIp, w0, ok, flags]
  swap(1); raw(0x15, 1, 1); jmpi(LBL_FAST_BUBBLE_CALL); // [ret, end, nextIp, w0, flags]
  jmp(LBL_13_POST_CALL);

  // Fast Path B: HAS_CB ([ret, end, nextIp, w0, len, flags, val])
  asm.stackDepth = 7;
  asm.markLabel(LBL_13_WITH_CB);
  push(STATE_SLOT); raw(0x5c, 1, 1); // [..., w0, len, flags, val, savedState]
  dup(5); push(232n); raw(0x1c, 2, 1); push(0xffffn); raw(0x16, 2, 1); // field2
  dup(1); raw(0x15, 1, 1); jmpi(getFailStub("script size bounds"));
  push(224n); raw(0x1b, 2, 1); push(AUTO_CLEAR_BIT); raw(0x17, 2, 1);
  dup(6); push(72n); raw(0x1c, 2, 1); push(TARGET_MASK); raw(0x16, 2, 1); // [..., savedState, hiBits, target]
  dup(1); swap(2); raw(0x17, 2, 1);
  push(STATE_SLOT); raw(0x5d, 2, 0); // [ret, end, nextIp, w0, len, flags, val, savedState, target]
  push(0n); push(0n); dup(7); push(0n); dup(7); dup(6);
  raw(0x5a, 0, 1); raw(0xf1, 7, 1); // [ret, end, nextIp, w0, len, flags, val, savedState, target, ok]
  swap(1); pop1(); // [ret, end, nextIp, w0, len, flags, val, savedState, ok]
  swap(2); pop1(); // [ret, end, nextIp, w0, len, flags, ok, savedState]
  swap(3); pop1(); // [ret, end, nextIp, w0, savedState, flags, ok]
  raw(0x15, 1, 1); jmpi(LBL_13_CB_FAIL); // [ret, end, nextIp, w0, savedState, flags]
  push(STATE_SLOT); raw(0x5c, 1, 1); jmpi(getFailStub("runtime callback missing")); // require curState == 0!
  swap(1); // [ret, end, nextIp, w0, flags, savedState]
  dup(1); raw(0x15, 1, 1); jmpi(LBL_13_CB_RESTORE_POP); // skip TSTORE when savedState == 0!
  push(STATE_SLOT); raw(0x5d, 2, 0);
  jmp(LBL_13_POST_CALL);

  asm.stackDepth = 6;
  asm.markLabel(LBL_13_CB_FAIL);
  pop1(); push(STATE_SLOT); raw(0x5d, 2, 0);
  jmp(LBL_FAST_BUBBLE_CALL);

  asm.stackDepth = 6;
  asm.markLabel(LBL_13_CB_RESTORE_POP);
  pop1();

  // Shared Post-Call Return Capture ([ret, end, nextIp, w0, flags], depth = 5)
  asm.stackDepth = 5;
  asm.markLabel(LBL_13_POST_CALL);
  dup(1); push(0x30n); raw(0x16, 2, 1); raw(0x15, 1, 1); jmpi(LBL_13_DONE);
  swap(1); push(24n); raw(0x1c, 2, 1); push(0xffffn); raw(0x16, 2, 1); // [ret, end, nextIp, flags, retOff]
  raw(0x3d, 0, 1); dup(2); push(32n); raw(0x01, 2, 1); raw(0x11, 2, 1); jmpi(getFailStub("runtime word bounds"));
  push(32n); swap(1); push(0n); raw(0x3e, 3, 0); // RETURNDATACOPY(0, retOff, 32)
  push(0n); raw(0x51, 1, 1); // [ret, end, nextIp, flags, val]
  swap(1); push(0x20n); raw(0x16, 2, 1); raw(0x15, 1, 1); jmpi(LBL_13_STORE_CAP); // [ret, end, nextIp, val]
  dup(1); push(255n); raw(0x1c, 2, 1); raw(0x15, 1, 1); jmpi(getFailStub("runtime signed range"));
  push(0n); raw(0x03, 2, 1); // 0 - val
  asm.stackDepth = 4;
  asm.markLabel(LBL_13_STORE_CAP);
  dup(1); raw(0x15, 1, 1); jmpi(getFailStub("min profit"));
  push(DYN_AMT_SLOT); raw(0x5d, 2, 0);
  jmp(LBL_FAST_LOOP);

  asm.stackDepth = 5;
  asm.markLabel(LBL_13_DONE);
  pop1(); pop1();
  jmp(LBL_FAST_LOOP);

  // ── 0x14 DYN_CAPTURE ──
  // Sub-modes:
  //   mode 0: [0x14][0x00][token:20] (21B after op) -> TSTORE(DYN_BASE_SLOT, bal(token))
  //   mode 1: [0x14][0x01][token:20] (21B after op) -> amt = bal(token) - TLOAD(DYN_BASE_SLOT), require >0, TSTORE(DYN_AMT_SLOT, amt)
  //   mode 2: [0x14][0x02][cdOff:2]  ( 3B after op) -> raw = calldataload(cdOff), require neg int256, TSTORE(DYN_AMT_SLOT, -raw)
  //   mode 3: [0x14][0x03][cdOff:2]  ( 3B after op) -> amt = calldataload(cdOff), require >0, TSTORE(DYN_AMT_SLOT, amt)
  //   mode 4: [0x14][0x04][amt:16]   (17B after op) -> TSTORE(DYN_AMT_SLOT, uint128(amt))
  //   mode 5: [0x14][0x05][flags:1][cdOff:1][token:20] (23B after op = 24B total, 1 ABI word!) -> pay callback debt to CALLER
  //   mode 6: [0x14][0x06][flags:1][cdOff:1][token:20][recipient:20] (43B after op = 44B total) -> pay callback debt to recipient
  const LBL_14_M5 = asm.freshLabel("fast_14_m5");
  const LBL_14_M6 = asm.freshLabel("fast_14_m6");
  const LBL_14_PAY_DEBT = asm.freshLabel("fast_14_pay_debt");
  const LBL_14_PAY_EXEC = asm.freshLabel("fast_14_pay_exec");
  asm.stackDepth = 4; // [ret, end, ip', 0x14]
  asm.markLabel(LBL_OP_14);
  pop1(); // [ret, end, ip']
  dup(2); dup(2); push(3n); raw(0x01, 2, 1); raw(0x11, 2, 1); jmpi(getFailStub("script size bounds"));
  dup(1); raw(0x35, 1, 1); // [ret, end, ip', w]
  dup(1); push(0n); raw(0x1a, 2, 1); // [ret, end, ip', w, mode = byte(0, w)]
  dup(1); push(5n); raw(0x14, 2, 1); jmpi(LBL_14_M5);
  dup(1); push(2n); raw(0x14, 2, 1); jmpi(LBL_14_M2);
  dup(1); push(4n); raw(0x14, 2, 1); jmpi(LBL_14_M4);
  dup(1); push(1n); raw(0x14, 2, 1); jmpi(LBL_14_M1);
  dup(1); push(3n); raw(0x14, 2, 1); jmpi(LBL_14_M3);
  dup(1); push(6n); raw(0x14, 2, 1); jmpi(LBL_14_M6);
  // mode 0 require mode == 0:
  raw(0x15, 1, 1); raw(0x15, 1, 1); jmpi(getFailStub("invalid opcode")); // [ret, end, ip', w]
  swap(1); push(21n); raw(0x01, 2, 1); // [ret, end, w, nextIp]
  dup(3); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("script size bounds"));
  swap(1); push(8n); raw(0x1b, 2, 1); push(96n); raw(0x1c, 2, 1); // [ret, end, nextIp, token]
  callFastTokBal(); // [ret, end, nextIp, bal]
  push(DYN_BASE_SLOT); raw(0x5d, 2, 0);
  jmp(LBL_FAST_LOOP);

  asm.stackDepth = 5; // [ret, end, ip', w, mode=1]
  asm.markLabel(LBL_14_M1);
  pop1(); swap(1); push(21n); raw(0x01, 2, 1); // [ret, end, w, nextIp]
  dup(3); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("script size bounds"));
  swap(1); push(8n); raw(0x1b, 2, 1); push(96n); raw(0x1c, 2, 1); // [ret, end, nextIp, token]
  callFastTokBal(); // [ret, end, nextIp, bal]
  push(DYN_BASE_SLOT); raw(0x5c, 1, 1); // [ret, end, nextIp, bal, base]
  dup(1); dup(3); raw(0x11, 2, 1); raw(0x15, 1, 1); jmpi(getFailStub("min profit")); // !(bal > base)
  swap(1); raw(0x03, 2, 1); // bal - base
  push(DYN_AMT_SLOT); raw(0x5d, 2, 0);
  jmp(LBL_FAST_LOOP);

  asm.stackDepth = 5; // [ret, end, ip', w, mode=2 (CB_NEG_INT)]
  asm.markLabel(LBL_14_M2);
  pop1(); swap(1); push(3n); raw(0x01, 2, 1); // [ret, end, w, nextIp]
  swap(1); push(232n); raw(0x1c, 2, 1); push(0xffffn); raw(0x16, 2, 1); // [ret, end, nextIp, cdOff]
  raw(0x36, 0, 1); dup(2); push(32n); raw(0x01, 2, 1); raw(0x11, 2, 1); jmpi(getFailStub("runtime calldata bounds"));
  raw(0x35, 1, 1); // [ret, end, nextIp, rawWord]
  dup(1); push(255n); raw(0x1c, 2, 1); raw(0x15, 1, 1); jmpi(getFailStub("runtime signed range"));
  push(0n); raw(0x03, 2, 1); // -rawWord
  dup(1); raw(0x15, 1, 1); jmpi(getFailStub("min profit"));
  push(DYN_AMT_SLOT); raw(0x5d, 2, 0);
  jmp(LBL_FAST_LOOP);

  asm.stackDepth = 5; // [ret, end, ip', w, mode=3 (CB_UINT)]
  asm.markLabel(LBL_14_M3);
  pop1(); swap(1); push(3n); raw(0x01, 2, 1); // [ret, end, w, nextIp]
  swap(1); push(232n); raw(0x1c, 2, 1); push(0xffffn); raw(0x16, 2, 1); // [ret, end, nextIp, cdOff]
  raw(0x36, 0, 1); dup(2); push(32n); raw(0x01, 2, 1); raw(0x11, 2, 1); jmpi(getFailStub("runtime calldata bounds"));
  raw(0x35, 1, 1); // [ret, end, nextIp, amt]
  dup(1); raw(0x15, 1, 1); jmpi(getFailStub("min profit"));
  push(DYN_AMT_SLOT); raw(0x5d, 2, 0);
  jmp(LBL_FAST_LOOP);

  asm.stackDepth = 5; // [ret, end, ip', w, mode=4 (SET_CONST uint128)]
  asm.markLabel(LBL_14_M4);
  pop1(); swap(1); push(17n); raw(0x01, 2, 1); // [ret, end, w, nextIp]
  dup(3); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("script size bounds"));
  swap(1); push(8n); raw(0x1b, 2, 1); push(128n); raw(0x1c, 2, 1); // [ret, end, nextIp, amt]
  dup(1); raw(0x15, 1, 1); jmpi(getFailStub("min profit"));
  push(DYN_AMT_SLOT); raw(0x5d, 2, 0);
  jmp(LBL_FAST_LOOP);

  asm.stackDepth = 5; // [ret, end, ip', w, mode=5 (PAY_CB_DEBT_CALLER)]
  asm.markLabel(LBL_14_M5);
  pop1(); swap(1); push(23n); raw(0x01, 2, 1); // [ret, end, w, nextIp]
  dup(3); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("script size bounds"));
  swap(1); raw(0x33, 0, 1); // [ret, end, nextIp, w, CALLER]
  jmp(LBL_14_PAY_DEBT);

  asm.stackDepth = 5; // [ret, end, ip', w, mode=6 (PAY_CB_DEBT_TO)]
  asm.markLabel(LBL_14_M6);
  pop1(); dup(2); push(43n); raw(0x01, 2, 1); // [ret, end, ip', w, nextIp]
  dup(4); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("script size bounds"));
  swap(2); push(23n); raw(0x01, 2, 1); raw(0x35, 1, 1); push(96n); raw(0x1c, 2, 1); // [ret, end, nextIp, w, recipient]

  asm.stackDepth = 5; // [ret, end, nextIp, w, recipient]
  asm.markLabel(LBL_14_PAY_DEBT);
  push(SEL_TRANSFER << 224n); push(0n); raw(0x52, 2, 0);
  push(4n); raw(0x52, 2, 0); // mem[4] = recipient -> [ret, end, nextIp, w]
  dup(1); push(2n); raw(0x1a, 2, 1); // [ret, end, nextIp, w, cdOff = byte(2, w)]
  raw(0x36, 0, 1); dup(2); push(32n); raw(0x01, 2, 1); raw(0x11, 2, 1); jmpi(getFailStub("runtime calldata bounds"));
  raw(0x35, 1, 1); // [ret, end, nextIp, w, debt]
  dup(1); raw(0x15, 1, 1); jmpi(getFailStub("runtime amount mismatch"));
  dup(1); push(255n); raw(0x1c, 2, 1); jmpi(getFailStub("runtime signed range"));
  dup(2); push(1n); raw(0x1a, 2, 1); raw(0x15, 1, 1); jmpi(LBL_14_PAY_EXEC); // flags = byte(1, w) == 0 -> skip cap
  dup(1); push(DYN_AMT_SLOT); raw(0x5c, 1, 1); raw(0x10, 2, 1); jmpi(getFailStub("runtime amount mismatch"));
  asm.stackDepth = 5; // [ret, end, nextIp, w, debt]
  asm.markLabel(LBL_14_PAY_EXEC);
  push(0x24n); raw(0x52, 2, 0); // mem[0x24] = debt -> [ret, end, nextIp, w]
  push(24n); raw(0x1b, 2, 1); push(96n); raw(0x1c, 2, 1); // [ret, end, nextIp, token]
  push(0n); push(0n); push(0x44n); push(0n); push(0n); dup(6); raw(0x5a, 0, 1); raw(0xf1, 7, 1); // [ret, end, nextIp, token, ok]
  swap(1); pop1(); // [ret, end, nextIp, ok]
  raw(0x15, 1, 1); jmpi(LBL_FAST_BUBBLE_CALL);
  push(32n); raw(0x3d, 0, 1); raw(0x10, 2, 1); jmpi(LBL_FAST_LOOP);
  push(32n); push(0n); push(0n); raw(0x3e, 3, 0);
  push(0n); raw(0x51, 1, 1); raw(0x15, 1, 1); jmpi(getFailStub("runtime external call"));
  jmp(LBL_FAST_LOOP);

  // ── 0x15 PROFIT_DELTA_GUARD: [token:20][minProfit:12][innerScript:remaining] ──
  asm.stackDepth = 4; // [ret, end, ip', 0x15]
  asm.markLabel(LBL_OP_15);
  pop1(); // [ret, end, ip']
  dup(1); push(32n); raw(0x01, 2, 1); // [ret, end, ip', innerStart]
  dup(3); dup(2); raw(0x11, 2, 1); jmpi(getFailStub("sweep header"));
  swap(1); raw(0x35, 1, 1); // [ret, end, innerStart, w0]
  dup(1); push(96n); raw(0x1c, 2, 1); // [ret, end, innerStart, w0, token]
  swap(1); push(160n); raw(0x1b, 2, 1); push(160n); raw(0x1c, 2, 1); // [ret, end, innerStart, token, minProfit]
  dup(1); raw(0x15, 1, 1); jmpi(getFailStub("sweep config"));
  dup(2); callFastTokBal(); // [ret, end, innerStart, token, minProfit, preBal]
  asm.pushLabel(LBL_15_POST);
  dup(6); // end
  dup(6); // innerStart
  jmp(LBL_FAST_LOOP);

  asm.stackDepth = 6; // [ret, end, innerStart, token, minProfit, preBal]
  asm.markLabel(LBL_15_POST);
  dup(3); callFastTokBal(); // [..., token, minProfit, preBal, postBal]
  dup(2); dup(2); raw(0x10, 2, 1); jmpi(getFailStub("min profit")); // postBal < preBal
  raw(0x03, 2, 1); // postBal - preBal
  dup(2); swap(1); raw(0x10, 2, 1); jmpi(getFailStub("min profit")); // delta < minProfit
  pop1(); pop1(); pop1(); pop1();
  raw(0x56, 1, 0); // JUMP ret

  // ── Zero-frame WETH.balanceOf(address(this)) leaf ([retPC] -> [bal]) ──
  asm.stackDepth = 1; // [retPC]
  asm.markLabel(LBL_FAST_WETH_BAL);
  push(SEL_BALANCE_OF << 224n); push(0n); raw(0x52, 2, 0);
  raw(0x30, 0, 1); push(4n); raw(0x52, 2, 0);
  push(0x20n); push(0n); push(0x24n); push(0n); push(WETH_MAINNET); raw(0x5a, 0, 1); raw(0xfa, 6, 1);
  raw(0x15, 1, 1); jmpi(getFailStub("balanceOf failed"));
  push(32n); raw(0x3d, 0, 1); raw(0x10, 2, 1); jmpi(getFailStub("balanceOf failed"));
  push(0n); raw(0x51, 1, 1); // [retPC, bal]
  swap(1); raw(0x56, 2, 0);  // JUMP retPC (leaves [bal])

  // ── Zero-frame revert bubbling ──
  asm.stackDepth = 0;
  asm.markLabel(LBL_FAST_BUBBLE_CALL);
  raw(0x3d, 0, 1); raw(0x15, 1, 1); jmpi(getFailStub("call failed"));
  raw(0x3d, 0, 1); push(0n); push(0n); raw(0x3e, 3, 0);
  raw(0x3d, 0, 1); push(0n); raw(0xfd, 2, 0);

  asm.stackDepth = 0;
  asm.markLabel(LBL_FAST_BUBBLE_CALLVAL);
  raw(0x3d, 0, 1); raw(0x15, 1, 1); jmpi(getFailStub("call+value failed"));
  raw(0x3d, 0, 1); push(0n); push(0n); raw(0x3e, 3, 0);
  raw(0x3d, 0, 1); push(0n); raw(0xfd, 2, 0);

  // ═══════════════════════════════════════════════════════════════════════
  // 2. SHARED REVERT & FAST ZERO-FRAME LEAF HELPERS
  // ═══════════════════════════════════════════════════════════════════════
  // shared_fail_str: stack on entry = [packedAscii, msgLen] (msgLen on top)
  asm.stackDepth = 2;
  asm.markLabel(LBL_FAIL_STR);
  asm.rawOp(0x80, 1, 2); // [packed, msgLen, msgLen]
  asm.pushBigInt(3n);
  asm.rawOp(0x1b, 2, 1); // [packed, msgLen, 8*msgLen]
  asm.pushBigInt(256n);
  asm.rawOp(0x03, 2, 1); // [packed, msgLen, 256 - 8*msgLen]
  asm.rawOp(0x90, 2, 2); // [packed, shiftBits, msgLen]
  asm.rawOp(0x91, 3, 3); // [msgLen, shiftBits, packed]
  asm.rawOp(0x90, 2, 2); // [msgLen, packed, shiftBits]
  asm.rawOp(0x1b, 2, 1); // [msgLen, rightPaddedWord]
  asm.rawOp(0x90, 2, 2); // [rightPaddedWord, msgLen]
  asm.markLabel(LBL_FAIL_PADDED_STR);
  asm.pushBigInt(36n);
  asm.rawOp(0x52, 2, 0); // mstore(36, msgLen) -> [rightPaddedWord]
  asm.pushBigInt(68n);
  asm.rawOp(0x52, 2, 0); // mstore(68, rightPaddedWord) -> []
  mstore(0n, shl(224n, SEL_ERROR));
  mstore(4n, 32n);
  evmRevert(0n, 100n);

  // shared_panic: stack on entry = [code]
  asm.stackDepth = 1;
  asm.markLabel(LBL_PANIC);
  asm.pushBigInt(4n);
  asm.rawOp(0x52, 2, 0); // mstore(4, code) -> []
  mstore(0n, shl(224n, SEL_PANIC));
  evmRevert(0n, 36n);

  // Direct single-hop zero-frame calldata/memory readers (saves 2nd JUMP/RETURN hop on every byte/u24/addr read)
  const emitDirectReader = (entryLbl, postFn) => {
    const memLbl = asm.freshLabel("fast_rd_mem");
    asm.stackDepth = 2; // [pos, callerRet]
    asm.markLabel(entryLbl);
    asm.rawOp(0x90, 2, 2); // [callerRet, pos]
    asm.rawOp(0x80, 1, 2); // [callerRet, pos, pos]
    asm.pushBigInt(63n);
    asm.rawOp(0x1c, 2, 1); // [callerRet, pos, pos>>63]
    asm.pushLabel(memLbl);
    asm.rawOp(0x57, 2, 0); // JUMPI -> [callerRet, pos]
    asm.rawOp(0x35, 1, 1); // CALLDATALOAD -> [callerRet, word]
    postFn();
    asm.rawOp(0x90, 2, 2); // [val, callerRet]
    asm.rawOp(0x56, 2, 0); // JUMP
    asm.stackDepth = 2;
    asm.markLabel(memLbl);
    asm.pushBigInt(MEM_MASK);
    asm.rawOp(0x16, 2, 1); // AND -> [callerRet, memAddr]
    asm.rawOp(0x51, 1, 1); // MLOAD -> [callerRet, word]
    postFn();
    asm.rawOp(0x90, 2, 2); // [val, callerRet]
    asm.rawOp(0x56, 2, 0); // JUMP
  };
  emitDirectReader(LBL_FAST_U8_AT, () => {
    asm.pushBigInt(0n);
    asm.rawOp(0x1a, 2, 1); // BYTE(0, word)
  });
  emitDirectReader(LBL_FAST_U24_AT, () => {
    asm.pushBigInt(232n);
    asm.rawOp(0x1c, 2, 1); // SHR(232, word)
  });
  emitDirectReader(LBL_FAST_ADDR_AT, () => {
    asm.pushBigInt(96n);
    asm.rawOp(0x1c, 2, 1); // SHR(96, word)
  });

  // fast_word_at: stack on entry = [pos, retLbl] -> returns [word]
  const LBL_WORD_MEM = "fast_word_mem";
  asm.stackDepth = 2;
  asm.markLabel(LBL_FAST_WORD_AT);
  asm.rawOp(0x90, 2, 2); // [retLbl, pos]
  asm.rawOp(0x80, 1, 2); // [retLbl, pos, pos]
  asm.pushBigInt(63n);
  asm.rawOp(0x1c, 2, 1); // [retLbl, pos, pos>>63]
  asm.pushLabel(LBL_WORD_MEM);
  asm.rawOp(0x57, 2, 0); // JUMPI -> [retLbl, pos]
  asm.rawOp(0x35, 1, 1); // CALLDATALOAD -> [retLbl, word]
  asm.rawOp(0x90, 2, 2); // [word, retLbl]
  asm.rawOp(0x56, 2, 0); // JUMP
  asm.stackDepth = 2;
  asm.markLabel(LBL_WORD_MEM);
  asm.pushBigInt(MEM_MASK);
  asm.rawOp(0x16, 2, 1); // AND -> [retLbl, memAddr]
  asm.rawOp(0x51, 1, 1); // MLOAD -> [retLbl, word]
  asm.rawOp(0x90, 2, 2); // [word, retLbl]
  asm.rawOp(0x56, 2, 0); // JUMP

  // fast_copy_to_mem: stack on entry = [dst, pos, len, retLbl] -> returns []
  const LBL_COPY_MEM = "fast_copy_mem";
  const LBL_COPY_EMPTY = "fast_copy_empty";
  asm.stackDepth = 4;
  asm.markLabel(LBL_FAST_COPY);
  asm.rawOp(0x81, 2, 3); // DUP2 (len) -> [dst, pos, len, retLbl, len]
  asm.rawOp(0x15, 1, 1); // ISZERO
  asm.pushLabel(LBL_COPY_EMPTY);
  asm.rawOp(0x57, 2, 0); // JUMPI -> [dst, pos, len, retLbl]
  asm.rawOp(0x92, 4, 4); // SWAP3 -> [retLbl, pos, len, dst]
  asm.rawOp(0x90, 2, 2); // SWAP1 -> [retLbl, pos, dst, len]
  asm.rawOp(0x91, 3, 3); // SWAP2 -> [retLbl, len, dst, pos]
  asm.rawOp(0x80, 1, 2); // DUP1 -> [retLbl, len, dst, pos, pos]
  asm.pushBigInt(63n);
  asm.rawOp(0x1c, 2, 1); // SHR
  asm.pushLabel(LBL_COPY_MEM);
  asm.rawOp(0x57, 2, 0); // JUMPI -> [retLbl, len, dst, pos]
  asm.rawOp(0x90, 2, 2); // SWAP1 -> [retLbl, len, pos, dst]
  asm.rawOp(0x37, 3, 0); // CALLDATACOPY -> [retLbl]
  asm.rawOp(0x56, 1, 0); // JUMP
  asm.stackDepth = 4;
  asm.markLabel(LBL_COPY_MEM);
  asm.pushBigInt(MEM_MASK);
  asm.rawOp(0x16, 2, 1); // AND -> [retLbl, len, dst, memSrc]
  asm.rawOp(0x90, 2, 2); // SWAP1 -> [retLbl, len, memSrc, dst]
  asm.rawOp(0x5e, 3, 0); // MCOPY -> [retLbl]
  asm.rawOp(0x56, 1, 0); // JUMP
  asm.stackDepth = 4;
  asm.markLabel(LBL_COPY_EMPTY);
  asm.rawOp(0x92, 4, 4); // SWAP3 -> [retLbl, pos, len, dst]
  asm.rawOp(0x50, 1, 0);
  asm.rawOp(0x50, 1, 0);
  asm.rawOp(0x50, 1, 0); // -> [retLbl]
  asm.rawOp(0x56, 1, 0); // JUMP

  // fast_need: stack on entry = [p, end, size, failStubLbl, retLbl] -> returns []
  const LBL_NEED_FAIL = "fast_need_fail";
  asm.stackDepth = 5;
  asm.markLabel(LBL_FAST_NEED);
  asm.rawOp(0x83, 4, 5); // DUP4 (end) -> [p, end, size, failStubLbl, retLbl, end]
  asm.rawOp(0x85, 6, 7); // DUP6 (p) -> [..., end, p]
  asm.rawOp(0x11, 2, 1); // GT (p > end)
  asm.pushLabel(LBL_NEED_FAIL);
  asm.rawOp(0x57, 2, 0); // JUMPI -> [p, end, size, failStubLbl, retLbl]
  asm.rawOp(0x84, 5, 6); // DUP5 (p) -> [..., p]
  asm.rawOp(0x84, 5, 6); // DUP5 (end) -> [..., p, end]
  asm.rawOp(0x03, 2, 1); // SUB (end - p) -> [..., end-p]
  asm.rawOp(0x83, 4, 5); // DUP4 (size) -> [..., end-p, size]
  asm.rawOp(0x11, 2, 1); // GT (size > end - p)
  asm.pushLabel(LBL_NEED_FAIL);
  asm.rawOp(0x57, 2, 0); // JUMPI -> [p, end, size, failStubLbl, retLbl]
  asm.rawOp(0x93, 5, 5); // SWAP4 -> [retLbl, end, size, failStubLbl, p]
  asm.rawOp(0x50, 1, 0);
  asm.rawOp(0x50, 1, 0);
  asm.rawOp(0x50, 1, 0);
  asm.rawOp(0x50, 1, 0); // -> [retLbl]
  asm.rawOp(0x56, 1, 0); // JUMP
  asm.stackDepth = 5;
  asm.markLabel(LBL_NEED_FAIL);
  asm.rawOp(0x50, 1, 0); // POP retLbl -> [p, end, size, failStubLbl]
  asm.rawOp(0x56, 4, 0); // JUMP to failStubLbl (reverts frame)

  // erc20Balance(token) -> uint256
  emitSubBody(subErc20Balance, (ret) => {
    mstore(0x00n, shl(224n, SEL_BALANCE_OF));
    mstore(0x04n, address());
    ifThen(iszero(staticcallExpr(gas(), get("token"), 0x00n, 0x24n, 0x00n, 0x20n)), () =>
      evmRevert(0n, 0n),
    );
    ifThen(lt(returndatasize(), 32n), () => evmRevert(0n, 0n));
    ret(mload(0x00n));
  });

  // readAllowance(token, spender) -> uint256
  emitSubBody(subReadAllowance, (ret) => {
    mstore(0x00n, shl(224n, SEL_ALLOWANCE));
    mstore(0x04n, address());
    mstore(0x24n, get("spender"));
    ifThen(iszero(staticcallExpr(gas(), get("token"), 0x00n, 0x44n, 0x00n, 0x20n)), () =>
      fail("allowance read failed"),
    );
    ifThen(iszero(eq(returndatasize(), 32n)), () => fail("allowance read failed"));
    ret(mload(0x00n));
  });

  // tryApprove(token, spender, amount) -> 0 | 1
  emitSubBody(subTryApprove, (ret) => {
    mstore(0x00n, shl(224n, SEL_APPROVE));
    mstore(0x04n, get("spender"));
    mstore(0x24n, get("amount"));
    ifThen(iszero(callExpr(gas(), get("token"), 0n, 0x00n, 0x44n, 0x00n, 0x20n)), () => ret(0n));
    ifThen(iszero(returndatasize()), () => ret(1n));
    ret(and(eq(returndatasize(), 32n), eq(mload(0x00n), 1n)));
  });

  // ensureAllowance(token, spender, minimum, grant)
  emitSubBody(subEnsureAllowance, (ret) => {
    ifThen(
      or(
        or(iszero(get("token")), iszero(get("spender"))),
        or(iszero(get("minimum")), lt(get("grant"), get("minimum"))),
      ),
      () => fail("allowance config"),
    );
    ifThen(iszero(extcodesize(get("token"))), () => fail("allowance token has no code"));
    ifThen(
      iszero(lt(callSub1("readAllowance", [get("token"), get("spender")]), get("minimum"))),
      () => ret(),
    );
    ifThen(iszero(callSub1("tryApprove", [get("token"), get("spender"), get("grant")])), () => {
      ifThen(iszero(callSub1("tryApprove", [get("token"), get("spender"), 0n])), () =>
        fail("allowance reset failed"),
      );
      ifThen(callSub1("readAllowance", [get("token"), get("spender")]), () =>
        fail("allowance not reset"),
      );
      ifThen(iszero(callSub1("tryApprove", [get("token"), get("spender"), get("grant")])), () =>
        fail("allowance approve failed"),
      );
    });
    ifThen(
      iszero(eq(callSub1("readAllowance", [get("token"), get("spender")]), get("grant"))),
      () => fail("allowance not set"),
    );
  });

  // wethWithdraw(wad)
  emitSubBody(subWethWithdraw, () => {
    mstore(0x00n, shl(224n, SEL_WITHDRAW));
    mstore(0x04n, get("wad"));
    ifThen(iszero(callExpr(gas(), WETH_MAINNET, 0n, 0x00n, 0x24n, 0n, 0n)), () =>
      fail("weth unwrap failed"),
    );
  });

  // bubbleFailure(legacyWord, legacyLen)
  emitSubBody(subBubbleFailure, () => {
    set("rds", returndatasize());
    ifThen(iszero(lt(get("rds"), 4n)), () => {
      set("scratch", mload(0x40n));
      returndatacopy(get("scratch"), 0n, get("rds"));
      ifThen(eq(shr(224n, mload(get("scratch"))), SEL_HOP_FAILED), () => {
        evmRevert(get("scratch"), get("rds"));
      });
    });
    asm.evalExpr(get("legacyWord"));
    asm.evalExpr(get("legacyLen"));
    asm.pushLabel(LBL_FAIL_PADDED_STR);
    asm.rawOp(0x56, 3, 0);
  });

  // hopFailure(hopIndex, flowPos, flowLen, flowHash, target, reasonPtr, reasonLen, legacyWord, legacyLen, requireKey)
  emitSubBody(subHopFailure, () => {
    set("key", sload(DIAGNOSTIC_KEY_SLOT));
    set("fHash", get("flowHash"));
    ifThen(and(iszero(get("fHash")), iszero(iszero(get("flowLen")))), () => {
      set("tmp", mload(0x40n));
      copyToMem(get("tmp"), get("flowPos"), get("flowLen"));
      set("fHash", keccak256(get("tmp"), get("flowLen")));
    });
    ifThen(or(iszero(get("fHash")), and(iszero(iszero(get("requireKey"))), iszero(get("key")))), () => {
      asm.evalExpr(get("legacyWord"));
      asm.evalExpr(get("legacyLen"));
      asm.pushLabel(LBL_FAIL_PADDED_STR);
      asm.rawOp(0x56, 3, 0);
    });
    // Compute proof = keccak256(abi.encode(key, hopIndex, target, fHash, keccak256(reasonPtr, reasonLen)))
    set("tmp", mload(0x40n));
    mstore(get("tmp"), get("key"));
    mstore(add(get("tmp"), 32n), get("hopIndex"));
    mstore(add(get("tmp"), 64n), get("target"));
    mstore(add(get("tmp"), 96n), get("fHash"));
    mstore(add(get("tmp"), 128n), keccak256(get("reasonPtr"), get("reasonLen")));
    set("proof", keccak256(get("tmp"), 160n));

    set("outPtr", add(get("tmp"), 160n));
    set("total", add(196n, align32(get("reasonLen"))));
    mstore(add(get("outPtr"), sub(get("total"), 32n)), 0n);
    mstore(get("outPtr"), shl(224n, SEL_HOP_FAILED));
    mstore(add(get("outPtr"), 4n), get("hopIndex"));
    mstore(add(get("outPtr"), 36n), get("target"));
    mstore(add(get("outPtr"), 68n), get("fHash"));
    mstore(add(get("outPtr"), 100n), 160n);
    mstore(add(get("outPtr"), 132n), get("proof"));
    mstore(add(get("outPtr"), 164n), get("reasonLen"));
    ifThen(get("reasonLen"), () => {
      mcopy(add(get("outPtr"), 196n), get("reasonPtr"), get("reasonLen"));
    });
    evmRevert(get("outPtr"), get("total"));
  });

  // ═══════════════════════════════════════════════════════════════════════
  // 3. RUNTIME CALL SEQUENCE v2 (Call-Only Kernel)
  // ═══════════════════════════════════════════════════════════════════════
  emitSubBody(subRunCallSeq, (ret) => {
    ifThen(
      or(
        or(iszero(gt(get("end"), add(get("p"), 1n))), gt(sub(get("end"), get("p")), 65536n)),
        iszero(eq(u8At(get("p")), 2n)),
      ),
      () => fail("runtime program version"),
    );
    set("p", add(get("p"), 1n));
    set("count", 0n);
    set("hasReturn", 0n);
    set("targetResult", 0n);

    const checkSeqCall = () => {
      ifThen(iszero(extcodesize(get("target"))), () => fail("runtime call target"));
      ifThen(iszero(callExpr(gas(), get("target"), 0n, get("scratch"), get("size"), 0n, 0n)), () => {
        set("rds", returndatasize());
        returndatacopy(get("scratch"), 0n, get("rds"));
        mstore(0x40n, add(get("scratch"), align32(get("rds"))));
        const [lw, ll] = legacyPair("runtime external call");
        callSub0("hopFailure", [
          get("hopIndex"), get("flowPos"), get("flowLen"), get("flowHash"),
          get("target"), get("scratch"), get("rds"), lw, ll, 0n,
        ]);
      });
    };

    whileLoop(
      () => lt(get("p"), get("end")),
      () => {
        set("count", add(get("count"), 1n));
        ifThen(gt(get("count"), 128n), () => fail("runtime instruction limit"));
        set("op", u8At(get("p")));
        set("p", add(get("p"), 1n));

        ifThen(
          eq(get("op"), 10n),
          () => {
            // directCall
            need(get("p"), get("end"), 23n, "runtime call header");
            set("header", wordAt(get("p")));
            set("target", shr(96n, get("header")));
            set("size", and(shr(72n, get("header")), 0xffffffn));
            set("p", add(get("p"), 23n));
            need(get("p"), get("end"), get("size"), "runtime slice bounds");
            set("next", add(get("p"), get("size")));
            set("oldState", tload(STATE_SLOT));
            set("consumed", eq(and(get("oldState"), TARGET_MASK), 1n));
            set("isSelf", eq(get("target"), address()));
            set("oldHash", 0n);
            ifThen(get("isSelf"), () => set("oldHash", tload(CALLBACK_HASH_SLOT)));
            ifThen(iszero(get("consumed")), () =>
              tstore(STATE_SLOT, or(clearLow160(get("oldState"), shl, shr), 1n)),
            );
            set("scratch", mload(0x40n));
            copyToMem(get("scratch"), get("p"), get("size"));
            checkSeqCall();
            ifThen(or(get("isSelf"), iszero(get("consumed"))), () => tstore(STATE_SLOT, get("oldState")));
            ifThen(get("isSelf"), () => tstore(CALLBACK_HASH_SLOT, get("oldHash")));
            set("p", get("next"));
            set("targetResult", get("target"));
            set("hasReturn", 1n);
          },
          () =>
            ifThen(
              eq(get("op"), 12n),
              () => {
                // callbackCall
                need(get("p"), get("end"), 29n, "runtime call header");
                set("header", wordAt(get("p")));
                set("target", shr(96n, get("header")));
                set("incoming", and(shr(72n, get("header")), 0xffffffn));
                set("outgoing", and(shr(48n, get("header")), 0xffffffn));
                set("size", and(shr(24n, get("header")), 0xffffffn));
                ifThen(or(lt(get("incoming"), 32n), lt(get("outgoing"), 32n)), () =>
                  fail("runtime callback offset"),
                );
                set("p", add(get("p"), 29n));
                need(get("p"), get("end"), get("size"), "runtime slice bounds");
                set("next", add(get("p"), get("size")));
                ifThen(gt(get("outgoing"), get("size")), () => fail("runtime word bounds"));
                set("scriptSize", wordAt(add(get("p"), sub(get("outgoing"), 32n))));
                need(get("outgoing"), get("size"), get("scriptSize"), "runtime slice bounds");
                set("scratch", mload(0x40n));
                copyToMem(get("scratch"), get("p"), get("size"));
                set("oldState", tload(STATE_SLOT));
                set("oldHash", tload(CALLBACK_HASH_SLOT));
                tstore(CALLBACK_HASH_SLOT, keccak256(add(get("scratch"), get("outgoing")), get("scriptSize")));
                tstore(STATE_SLOT, or(shl(224n, get("incoming")), get("target")));
                checkSeqCall();
                ifThen(iszero(eq(and(tload(STATE_SLOT), TARGET_MASK), 1n)), () => {
                  const [lw, ll] = legacyPair("runtime callback missing");
                  mstore(get("scratch"), shl(224n, SEL_ERROR));
                  mstore(add(get("scratch"), 4n), 32n);
                  mstore(add(get("scratch"), 36n), ll);
                  mstore(add(get("scratch"), 68n), lw);
                  mstore(0x40n, add(get("scratch"), 128n));
                  callSub0("hopFailure", [
                    get("hopIndex"), get("flowPos"), get("flowLen"), get("flowHash"),
                    get("target"), get("scratch"), 100n, lw, ll, 0n,
                  ]);
                });
                tstore(STATE_SLOT, get("oldState"));
                tstore(CALLBACK_HASH_SLOT, get("oldHash"));
                set("p", get("next"));
                set("targetResult", get("target"));
                set("hasReturn", 1n);
              },
              () =>
                ifThen(
                  eq(get("op"), 11n),
                  () => {
                    need(get("p"), get("end"), 36n, "runtime return floor bounds");
                    set("mode", u8At(get("p")));
                    set("offset", u24At(add(get("p"), 1n)));
                    ifThen(gt(get("mode"), 1n), () => fail("runtime return floor mode"));
                    ifThen(iszero(get("hasReturn")), () => fail("runtime word bounds"));
                    need(get("offset"), returndatasize(), 32n, "runtime word bounds");
                    returndatacopy(0n, get("offset"), 32n);
                    set("val", mload(0n));
                    ifThen(get("mode"), () => {
                      ifThen(iszero(shr(255n, get("val"))), () => panic(0x11));
                      set("val", sub(0n, get("val")));
                    });
                    ifThen(lt(get("val"), wordAt(add(get("p"), 4n))), () => panic(0x11));
                    set("p", add(get("p"), 36n));
                  },
                  () =>
                    ifThen(
                      eq(get("op"), 9n),
                      () => {
                        need(get("p"), get("end"), 33n, "runtime diagnostic bounds");
                        set("hopIndex", u8At(get("p")));
                        set("flowHash", wordAt(add(get("p"), 1n)));
                        set("flowLen", 0n);
                        ifThen(or(gt(get("hopIndex"), 5n), iszero(get("flowHash"))), () =>
                          fail("runtime diagnostic context"),
                        );
                        set("p", add(get("p"), 33n));
                      },
                      () => fail("runtime opcode"),
                    ),
                ),
            ),
        );
      },
    );
    ret(get("targetResult"));
  });

  // ═══════════════════════════════════════════════════════════════════════
  // 4. RUNTIME AMOUNT KERNEL v1 (16-Register Program Interpreter)
  // ═══════════════════════════════════════════════════════════════════════
  emitSubBody(subRunKernelV1, (ret) => {
    ifThen(gt(get("depth"), 8n), () => fail("runtime nesting limit"));
    ifThen(
      or(
        or(iszero(gt(get("end"), add(get("p"), 1n))), gt(sub(get("end"), get("p")), 65536n)),
        iszero(eq(u8At(get("p")), 1n)),
      ),
      () => fail("runtime program version"),
    );
    set("p", add(get("p"), 1n));

    // Zero 512B register file at extraBase() via out-of-bounds calldatacopy, set r[0] = amountIn
    calldatacopy(extraBase(), calldatasize(), 512n);
    setArr(0, 0n, get("amountIn"));

    set("workBase", add(extraBase(), 512n));
    mstore(0x40n, get("workBase"));
    set("returned", get("workBase"));
    set("returnedSize", 0n);
    set("count", 0n);
    set("targetResult", 0n);

    const getRegChecked = (idxExpr) => {
      set("regIdx", idxExpr);
      ifThen(gt(get("regIdx"), 15n), () => panic(0x32));
      return getArr(0, get("regIdx"));
    };

    whileLoop(
      () => lt(get("p"), get("end")),
      () => {
        set("count", add(get("count"), 1n));
        ifThen(gt(get("count"), 128n), () => fail("runtime instruction limit"));
        set("op", u8At(get("p")));
        set("p", add(get("p"), 1n));

        ifThen(
          eq(get("op"), 0n),
          () => {
            // op 0: CONST [dst:1][word:32]
            need(get("p"), get("end"), 33n, "runtime constant bounds");
            set("dst", u8At(get("p")));
            ifThen(gt(get("dst"), 15n), () => panic(0x32));
            setArr(0, get("dst"), wordAt(add(get("p"), 1n)));
            set("p", add(get("p"), 33n));
          },
          () =>
            ifThen(
              eq(get("op"), 1n),
              () => {
                // op 1: INVOKE (general patched / static / callback / value / expected-revert call)
                ifThen(get("readonly"), () => {
                  need(get("p"), get("end"), 29n, "runtime readonly call");
                  set("mode", u8At(add(get("p"), 20n)));
                  ifThen(and(iszero(eq(get("mode"), 1n)), iszero(eq(get("mode"), 2n))), () =>
                    fail("runtime readonly call"),
                  );
                });
                need(get("p"), get("end"), 29n, "runtime call header");
                set("header", wordAt(get("p")));
                set("target", shr(96n, get("header")));
                set("mode", byte(20n, get("header")));
                set("vr", byte(21n, get("header")));
                set("incoming", and(shr(56n, get("header")), 0xffffffn));
                set("outgoing", and(shr(32n, get("header")), 0xffffffn));
                set("patches", byte(28n, get("header")));
                set("patchStart", add(get("p"), 29n));
                set("revertSize", 0n);
                ifThen(eq(get("mode"), 2n), () => {
                  need(get("patchStart"), get("end"), 3n, "runtime size bounds");
                  set("revertSize", u24At(get("patchStart")));
                  set("patchStart", add(get("patchStart"), 3n));
                  ifThen(gt(get("revertSize"), 65536n), () => fail("runtime revert size"));
                });
                set("p", add(get("patchStart"), shl(2n, get("patches"))));
                need(get("p"), get("end"), 3n, "runtime size bounds");
                set("size", u24At(get("p")));
                set("p", add(get("p"), 3n));
                need(get("p"), get("end"), get("size"), "runtime slice bounds");
                set("next", add(get("p"), get("size")));

                copyToMem(get("workBase"), get("p"), get("size"));
                set("i", 0n);
                whileLoop(
                  () => lt(get("i"), get("patches")),
                  () => {
                    set("patch", add(get("patchStart"), shl(2n, get("i"))));
                    set("offset", u24At(get("patch")));
                    ifThen(or(lt(get("offset"), 4n), gt(add(get("offset"), 32n), get("size"))), () =>
                      fail("runtime patch bounds"),
                    );
                    set("val", getRegChecked(u8At(add(get("patch"), 3n))));
                    mstore(add(get("workBase"), get("offset")), get("val"));
                    set("i", add(get("i"), 1n));
                  },
                );

                ifThen(or(iszero(extcodesize(get("target"))), gt(get("mode"), 2n)), () =>
                  fail("runtime call target"),
                );
                ifThen(get("mode"), () => {
                  ifThen(
                    or(
                      or(iszero(eq(get("vr"), 255n)), get("incoming")),
                      and(eq(get("mode"), 2n), iszero(iszero(get("outgoing")))),
                    ),
                    () => fail("runtime static config"),
                  );
                });

                set("oldTarget", 0n);
                set("oldHash", 0n);
                set("oldState", 0n);
                set("frame", or(get("incoming"), and(iszero(eq(get("mode"), 1n)), eq(get("target"), address()))));
                ifThen(iszero(eq(get("mode"), 1n)), () => {
                  set("oldState", tload(STATE_SLOT));
                  set("oldTarget", and(get("oldState"), TARGET_MASK));
                  ifThen(and(iszero(get("incoming")), iszero(eq(get("oldTarget"), 1n))), () => {
                    tstore(STATE_SLOT, or(clearLow160(get("oldState"), shl, shr), 1n));
                  });
                });
                ifThen(get("frame"), () => set("oldHash", tload(CALLBACK_HASH_SLOT)));
                ifThen(get("incoming"), () => {
                  ifThen(or(lt(get("incoming"), 32n), lt(get("outgoing"), 32n)), () =>
                    fail("runtime callback offset"),
                  );
                  need(get("outgoing"), get("size"), 0n, "runtime word bounds");
                  set("scriptSize", mload(add(get("workBase"), sub(get("outgoing"), 32n))));
                  need(get("outgoing"), get("size"), get("scriptSize"), "runtime slice bounds");
                  tstore(CALLBACK_HASH_SLOT, keccak256(add(get("workBase"), get("outgoing")), get("scriptSize")));
                  tstore(STATE_SLOT, or(shl(224n, get("incoming")), get("target")));
                });

                ifThen(
                  eq(get("mode"), 1n),
                  () => set("ok", staticcallExpr(gas(), get("target"), get("workBase"), get("size"), 0n, 0n)),
                  () => {
                    set("val", 0n);
                    ifThen(iszero(eq(get("vr"), 255n)), () => set("val", getRegChecked(get("vr"))));
                    set("ok", callExpr(gas(), get("target"), get("val"), get("workBase"), get("size"), 0n, 0n));
                  },
                );

                ifThen(eq(get("mode"), 2n), () => {
                  ifThen(or(get("ok"), iszero(eq(returndatasize(), get("revertSize")))), () =>
                    fail("runtime expected revert"),
                  );
                });
                ifThen(and(iszero(eq(get("mode"), 2n)), iszero(get("ok"))), () => {
                  set("returnedSize", returndatasize());
                  returndatacopy(get("workBase"), 0n, get("returnedSize"));
                  mstore(0x40n, add(get("workBase"), align32(get("returnedSize"))));
                  const [lw, ll] = legacyPair("runtime external call");
                  callSub0("hopFailure", [
                    get("hopIndex"), get("flowPos"), get("flowLen"), get("flowHash"),
                    get("target"), get("workBase"), get("returnedSize"), lw, ll, 0n,
                  ]);
                });
                ifThen(get("incoming"), () => {
                  ifThen(iszero(eq(and(tload(STATE_SLOT), TARGET_MASK), 1n)), () => {
                    const [lw, ll] = legacyPair("runtime callback missing");
                    mstore(get("workBase"), shl(224n, SEL_ERROR));
                    mstore(add(get("workBase"), 4n), 32n);
                    mstore(add(get("workBase"), 36n), ll);
                    mstore(add(get("workBase"), 68n), lw);
                    mstore(0x40n, add(get("workBase"), 128n));
                    callSub0("hopFailure", [
                      get("hopIndex"), get("flowPos"), get("flowLen"), get("flowHash"),
                      get("target"), get("workBase"), 100n, lw, ll, 0n,
                    ]);
                  });
                });
                ifThen(iszero(eq(get("mode"), 1n)), () => {
                  ifThen(or(get("frame"), iszero(eq(get("oldTarget"), 1n))), () =>
                    tstore(STATE_SLOT, get("oldState")),
                  );
                });
                ifThen(get("frame"), () => tstore(CALLBACK_HASH_SLOT, get("oldHash")));

                set("returnedSize", returndatasize());
                returndatacopy(get("workBase"), 0n, get("returnedSize"));
                set("returned", get("workBase"));
                mstore(0x40n, add(get("workBase"), align32(get("returnedSize"))));
                set("targetResult", get("target"));
                set("p", get("next"));
              },
              () =>
                ifThen(
                  eq(get("op"), 2n),
                  () => {
                    // op 2: MATH [kind:1][dst:1][a:1][b:1]
                    need(get("p"), get("end"), 4n, "runtime math bounds");
                    set("header", wordAt(get("p")));
                    set("mode", byte(0n, get("header")));
                    set("dst", byte(1n, get("header")));
                    set("i", byte(2n, get("header")));
                    set("regIdx", byte(3n, get("header")));
                    ifThen(gt(or(get("dst"), or(get("i"), get("regIdx"))), 15n), () => panic(0x32));
                    set("a", getArr(0, get("i")));
                    set("b", getArr(0, get("regIdx")));
                    set("val", 0n);

                    ifThen(
                      eq(get("mode"), 0n),
                      () => {
                        set("val", add(get("a"), get("b")));
                        ifThen(lt(get("val"), get("a")), () => panic(0x11));
                      },
                      () =>
                        ifThen(
                          eq(get("mode"), 1n),
                          () => {
                            ifThen(lt(get("a"), get("b")), () => panic(0x11));
                            set("val", sub(get("a"), get("b")));
                          },
                          () =>
                            ifThen(
                              eq(get("mode"), 2n),
                              () => {
                                set("val", mul(get("a"), get("b")));
                                ifThen(get("a"), () => {
                                  ifThen(iszero(eq(div(get("val"), get("a")), get("b"))), () => panic(0x11));
                                });
                              },
                              () =>
                                ifThen(
                                  eq(get("mode"), 3n),
                                  () => {
                                    ifThen(iszero(get("b")), () => panic(0x12));
                                    set("val", div(get("a"), get("b")));
                                  },
                                  () =>
                                    ifThen(
                                      eq(get("mode"), 4n),
                                      () => {
                                        ifThen(gt(get("b"), 255n), () => fail("runtime shift"));
                                        set("val", shr(get("b"), get("a")));
                                      },
                                      () =>
                                        ifThen(
                                          eq(get("mode"), 5n),
                                          () => set("val", and(get("a"), get("b"))),
                                          () =>
                                            ifThen(
                                              eq(get("mode"), 6n),
                                              () => {
                                                ifThen(shr(255n, get("a")), () => fail("runtime signed range"));
                                                set("val", sub(0n, get("a")));
                                              },
                                              () =>
                                                ifThen(
                                                  eq(get("mode"), 7n),
                                                  () => set("val", eq(get("a"), get("b"))),
                                                  () =>
                                                    ifThen(
                                                      eq(get("mode"), 8n),
                                                      () => {
                                                        set("val", get("a"));
                                                        ifThen(lt(get("b"), get("a")), () => set("val", get("b")));
                                                      },
                                                      () => fail("runtime math opcode"),
                                                    ),
                                                ),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    );
                    setArr(0, get("dst"), get("val"));
                    set("p", add(get("p"), 4n));
                  },
                  () =>
                    ifThen(
                      eq(get("op"), 3n),
                      () => {
                        // op 3: ASSERT_EQ [a:1][b:1]
                        need(get("p"), get("end"), 2n, "runtime equality bounds");
                        set("header", wordAt(get("p")));
                        set("i", byte(0n, get("header")));
                        set("regIdx", byte(1n, get("header")));
                        ifThen(gt(or(get("i"), get("regIdx")), 15n), () => panic(0x32));
                        ifThen(iszero(eq(getArr(0, get("i")), getArr(0, get("regIdx")))), () =>
                          fail("runtime amount mismatch"),
                        );
                        set("p", add(get("p"), 2n));
                      },
                      () =>
                        ifThen(
                          eq(get("op"), 4n),
                          () => {
                            // op 4: ALLOWANCE [token:20][spender:20][minReg:1][grant:32]
                            ifThen(get("readonly"), () => fail("runtime readonly allowance"));
                            need(get("p"), get("end"), 73n, "runtime allowance bounds");
                            set("oldState", tload(STATE_SLOT));
                            tstore(STATE_SLOT, or(clearLow160(get("oldState"), shl, shr), 1n));
                            set("val", getRegChecked(u8At(add(get("p"), 40n))));
                            callSub0("ensureAllowance", [
                              addrAt(get("p")),
                              addrAt(add(get("p"), 20n)),
                              get("val"),
                              wordAt(add(get("p"), 41n)),
                            ]);
                            tstore(STATE_SLOT, get("oldState"));
                            set("p", add(get("p"), 73n));
                          },
                          () =>
                            ifThen(
                              eq(get("op"), 5n),
                              () => {
                                // op 5: SELFBALANCE [dst:1]
                                need(get("p"), get("end"), 1n, "runtime native balance bounds");
                                set("dst", u8At(get("p")));
                                ifThen(gt(get("dst"), 15n), () => panic(0x32));
                                setArr(0, get("dst"), selfbalance());
                                set("p", add(get("p"), 1n));
                              },
                              () =>
                                ifThen(
                                  eq(get("op"), 6n),
                                  () => {
                                    // op 6: READ_RETURN [dst:1][offset:3]
                                    need(get("p"), get("end"), 4n, "runtime result bounds");
                                    set("offset", u24At(add(get("p"), 1n)));
                                    need(get("offset"), get("returnedSize"), 32n, "runtime word bounds");
                                    set("dst", u8At(get("p")));
                                    ifThen(gt(get("dst"), 15n), () => panic(0x32));
                                    setArr(0, get("dst"), mload(add(get("returned"), get("offset"))));
                                    set("p", add(get("p"), 4n));
                                  },
                                  () =>
                                    ifThen(
                                      eq(get("op"), 7n),
                                      () => {
                                        // op 7: READ_CALLDATA [dst:1][offset:3]
                                        ifThen(gt(add(get("p"), 4n), get("end")), () =>
                                          fail("runtime calldata instruction bounds"),
                                        );
                                        set("offset", u24At(add(get("p"), 1n)));
                                        need(get("offset"), calldatasize(), 32n, "runtime calldata bounds");
                                        set("dst", u8At(get("p")));
                                        ifThen(gt(get("dst"), 15n), () => panic(0x32));
                                        setArr(0, get("dst"), calldataload(get("offset")));
                                        set("p", add(get("p"), 4n));
                                      },
                                      () =>
                                        ifThen(
                                          eq(get("op"), 8n),
                                          () => {
                                            // op 8: SUBPROGRAM [amountReg:1][outputReg:1][mode:1][size:3][slice:size]
                                            need(get("p"), get("end"), 6n, "runtime subprogram header");
                                            set("header", wordAt(get("p")));
                                            set("i", byte(0n, get("header")));
                                            set("dst", byte(1n, get("header")));
                                            set("mode", byte(2n, get("header")));
                                            ifThen(gt(or(get("i"), get("dst")), 15n), () => panic(0x32));
                                            ifThen(gt(get("mode"), 1n), () => fail("runtime subprogram mode"));
                                            set("size", u24At(add(get("p"), 3n)));
                                            set("p", add(get("p"), 6n));
                                            need(get("p"), get("end"), get("size"), "runtime slice bounds");
                                            invokeSub("runKernelV1", [
                                              get("p"),
                                              add(get("p"), get("size")),
                                              getArr(0, get("i")),
                                              or(get("readonly"), get("mode")),
                                              add(get("depth"), 1n),
                                              get("hopIndex"),
                                              get("flowPos"),
                                              get("flowLen"),
                                              get("flowHash"),
                                            ]);
                                            // Stack has [childTarget, childOut] (childOut on top)
                                            asm.pushBigInt(0x60n);
                                            asm.rawOp(0x51, 1, 1);
                                            asm.pushBigInt(BigInt(subRunKernelV1.slots.get("childOut")));
                                            asm.rawOp(0x01, 2, 1);
                                            asm.rawOp(0x52, 2, 0);
                                            asm.pushBigInt(0x60n);
                                            asm.rawOp(0x51, 1, 1);
                                            asm.pushBigInt(BigInt(subRunKernelV1.slots.get("childTarget")));
                                            asm.rawOp(0x01, 2, 1);
                                            asm.rawOp(0x52, 2, 0);

                                            setArr(0, get("dst"), get("childOut"));
                                            ifThen(get("childTarget"), () => set("targetResult", get("childTarget")));
                                            set("p", add(get("p"), get("size")));
                                          },
                                          () =>
                                            ifThen(
                                              eq(get("op"), 9n),
                                              () => {
                                                // op 9: DIAGNOSTIC [hopIndex:1][flowHash:32]
                                                need(get("p"), get("end"), 33n, "runtime diagnostic bounds");
                                                set("hopIndex", u8At(get("p")));
                                                set("flowHash", wordAt(add(get("p"), 1n)));
                                                set("flowLen", 0n);
                                                ifThen(or(gt(get("hopIndex"), 5n), iszero(get("flowHash"))), () =>
                                                  fail("runtime diagnostic context"),
                                                );
                                                set("p", add(get("p"), 33n));
                                              },
                                              () =>
                                                ifThen(
                                                  eq(get("op"), 10n),
                                                  () => {
                                                    // op 10: DIRECT [target:20][size:3][payload:size]
                                                    ifThen(get("readonly"), () => fail("runtime readonly call"));
                                                    need(get("p"), get("end"), 23n, "runtime call header");
                                                    set("target", addrAt(get("p")));
                                                    set("size", u24At(add(get("p"), 20n)));
                                                    set("p", add(get("p"), 23n));
                                                    need(get("p"), get("end"), get("size"), "runtime slice bounds");
                                                    set("next", add(get("p"), get("size")));
                                                    ifThen(iszero(extcodesize(get("target"))), () =>
                                                      fail("runtime call target"),
                                                    );
                                                    set("oldState", tload(STATE_SLOT));
                                                    set("oldTarget", and(get("oldState"), TARGET_MASK));
                                                    set("frame", eq(get("target"), address()));
                                                    set("oldHash", 0n);
                                                    ifThen(get("frame"), () => set("oldHash", tload(CALLBACK_HASH_SLOT)));
                                                    ifThen(iszero(eq(get("oldTarget"), 1n)), () => {
                                                      tstore(STATE_SLOT, or(clearLow160(get("oldState"), shl, shr), 1n));
                                                    });
                                                    copyToMem(get("workBase"), get("p"), get("size"));
                                                    ifThen(
                                                      iszero(callExpr(gas(), get("target"), 0n, get("workBase"), get("size"), 0n, 0n)),
                                                      () => {
                                                        set("returnedSize", returndatasize());
                                                        returndatacopy(get("workBase"), 0n, get("returnedSize"));
                                                        mstore(0x40n, add(get("workBase"), align32(get("returnedSize"))));
                                                        const [lw, ll] = legacyPair("runtime external call");
                                                        callSub0("hopFailure", [
                                                          get("hopIndex"), get("flowPos"), get("flowLen"), get("flowHash"),
                                                          get("target"), get("workBase"), get("returnedSize"), lw, ll, 0n,
                                                        ]);
                                                      },
                                                    );
                                                    ifThen(or(get("frame"), iszero(eq(get("oldTarget"), 1n))), () =>
                                                      tstore(STATE_SLOT, get("oldState")),
                                                    );
                                                    ifThen(get("frame"), () => tstore(CALLBACK_HASH_SLOT, get("oldHash")));
                                                    set("returnedSize", returndatasize());
                                                    returndatacopy(get("workBase"), 0n, get("returnedSize"));
                                                    set("returned", get("workBase"));
                                                    mstore(0x40n, add(get("workBase"), align32(get("returnedSize"))));
                                                    set("targetResult", get("target"));
                                                    set("p", get("next"));
                                                  },
                                                  () =>
                                                    ifThen(
                                                      eq(get("op"), 11n),
                                                      () => {
                                                        // op 11: RETURN_FLOOR [mode:1][offset:3][floor:32]
                                                        need(get("p"), get("end"), 36n, "runtime return floor bounds");
                                                        set("mode", u8At(get("p")));
                                                        set("offset", u24At(add(get("p"), 1n)));
                                                        ifThen(gt(get("mode"), 1n), () =>
                                                          fail("runtime return floor mode"),
                                                        );
                                                        need(get("offset"), get("returnedSize"), 32n, "runtime word bounds");
                                                        set("val", mload(add(get("returned"), get("offset"))));
                                                        ifThen(get("mode"), () => {
                                                          ifThen(iszero(shr(255n, get("val"))), () => panic(0x11));
                                                          set("val", sub(0n, get("val")));
                                                        });
                                                        ifThen(lt(get("val"), wordAt(add(get("p"), 4n))), () => panic(0x11));
                                                        set("p", add(get("p"), 36n));
                                                      },
                                                      () => fail("runtime opcode"),
                                                    ),
                                                ),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        );
      },
    );
    ret(get("targetResult"), getArr(0, 0n));
  });

  // runKernelEntry(p, end, amountIn, hopIndex, flowPos, flowLen, flowHash) -> (lastTarget, result)
  emitSubBody(subRunKernelEntry, (ret) => {
    ifThen(and(gt(get("end"), get("p")), eq(u8At(get("p")), 2n)), () => {
      set(
        "t",
        callSub1("runCallSeq", [
          get("p"), get("end"), get("hopIndex"), get("flowPos"), get("flowLen"), get("flowHash"),
        ]),
      );
      ret(get("t"), get("amountIn"));
    });
    invokeSub("runKernelV1", [
      get("p"), get("end"), get("amountIn"), 0n, 0n,
      get("hopIndex"), get("flowPos"), get("flowLen"), get("flowHash"),
    ]);
    asm.pushBigInt(0x60n);
    asm.rawOp(0x51, 1, 1);
    asm.pushBigInt(BigInt(subRunKernelEntry.slots.get("o")));
    asm.rawOp(0x01, 2, 1);
    asm.rawOp(0x52, 2, 0);
    asm.pushBigInt(0x60n);
    asm.rawOp(0x51, 1, 1);
    asm.pushBigInt(BigInt(subRunKernelEntry.slots.get("t")));
    asm.rawOp(0x01, 2, 1);
    asm.rawOp(0x52, 2, 0);
    ret(get("t"), get("o"));
  });

  // ═══════════════════════════════════════════════════════════════════════
  // 5. ZERO-COPY RUNTIME AMOUNT FLOW (0x0c)
  // ═══════════════════════════════════════════════════════════════════════
  // extraBase layout: [0..192): routeTokens[0..5], [192..384): routeBalances[0..5]
  emitSubBody(subRunRuntimeFlow, () => {
    set("flowLen", sub(get("flowEnd"), get("flowStart")));
    ifThen(lt(get("flowLen"), 33n), () => fail("runtime flow header"));
    set("amount", wordAt(get("flowStart")));
    set("flags", u8At(add(get("flowStart"), 32n)));
    set("tolerance", shr(7n, get("flags")));
    set("count", and(get("flags"), 0x07n));
    ifThen(and(get("flags"), 0x38n), () => fail("runtime flow flags"));
    ifThen(
      or(iszero(get("amount")), or(iszero(get("count")), gt(get("count"), 6n))),
      () => fail("runtime flow config"),
    );
    set("startOff", 33n);
    set("maxInputMask", 0n);
    ifThen(and(get("flags"), 0x40n), () => {
      ifThen(lt(get("flowLen"), 34n), () => fail("runtime input policy bounds"));
      set("maxInputMask", u8At(add(get("flowStart"), 33n)));
      ifThen(
        or(iszero(get("maxInputMask")), iszero(lt(get("maxInputMask"), shl(get("count"), 1n)))),
        () => fail("runtime input policy mask"),
      );
      set("startOff", 34n);
    });

    set("tokenCount", 0n);
    set("scan", add(get("flowStart"), get("startOff")));
    set("previous", 0n);
    set("i", 0n);
    whileLoop(
      () => lt(get("i"), get("count")),
      () => {
        need(get("scan"), get("flowEnd"), 75n, "runtime flow leg");
        set("tokenIn", addrAt(get("scan")));
        set("tokenOut", addrAt(add(get("scan"), 20n)));
        ifThen(
          or(or(iszero(get("tokenIn")), iszero(get("tokenOut"))), eq(get("tokenIn"), get("tokenOut"))),
          () => fail("runtime flow tokens"),
        );
        ifThen(and(iszero(iszero(get("i"))), iszero(eq(get("previous"), get("tokenIn")))), () =>
          fail("runtime flow continuity"),
        );
        set("found", 0n);
        set("j", 0n);
        whileLoop(
          () => and(lt(get("j"), get("tokenCount")), iszero(get("found"))),
          () => {
            ifThen(eq(getArr(0, get("j")), get("tokenIn")), () => set("found", 1n));
            set("j", add(get("j"), 1n));
          },
        );
        ifThen(iszero(get("found")), () => {
          setArr(0, get("tokenCount"), get("tokenIn"));
          setArr(192, get("tokenCount"), callSub1("erc20Balance", [get("tokenIn")]));
          set("tokenCount", add(get("tokenCount"), 1n));
        });
        set("previous", get("tokenOut"));
        set("legSize", u24At(add(get("scan"), 72n)));
        need(add(get("scan"), 75n), get("flowEnd"), get("legSize"), "runtime flow bounds");
        set("scan", add(add(get("scan"), 75n), get("legSize")));
        set("i", add(get("i"), 1n));
      },
    );

    ifThen(iszero(eq(get("scan"), get("flowEnd"))), () => fail("runtime flow bounds"));
    ifThen(iszero(eq(get("previous"), getArr(0, 0n))), () => fail("runtime flow closure"));
    ifThen(lt(getArr(192, 0n), get("amount")), () => fail("runtime input balance"));

    set("beforeInput", getArr(192, 0n));
    setArr(192, 0n, sub(get("beforeInput"), get("amount")));
    set("beforeNative", selfbalance());
    set("ip", add(get("flowStart"), get("startOff")));
    set("i", 0n);

    const emitHopGuard = (msg) => {
      const [lw, ll] = legacyPair(msg);
      set("j", mload(0x40n));
      mstore(get("j"), shl(224n, SEL_ERROR));
      mstore(add(get("j"), 4n), 32n);
      mstore(add(get("j"), 36n), ll);
      mstore(add(get("j"), 68n), lw);
      mstore(0x40n, add(get("j"), 128n));
      callSub0("hopFailure", [
        get("i"), get("flowStart"), get("flowLen"), 0n,
        get("lastTarget"), get("j"), 100n, lw, ll, 1n,
      ]);
    };

    whileLoop(
      () => lt(get("i"), get("count")),
      () => {
        set("tokenIn", addrAt(get("ip")));
        set("tokenOut", addrAt(add(get("ip"), 20n)));
        set("minOut", wordAt(add(get("ip"), 40n)));
        set("legSize", u24At(add(get("ip"), 72n)));

        invokeSub("runKernelEntry", [
          add(get("ip"), 75n),
          add(add(get("ip"), 75n), get("legSize")),
          get("amount"),
          get("i"),
          get("flowStart"),
          get("flowLen"),
          0n,
        ]);
        asm.pushBigInt(0x60n);
        asm.rawOp(0x51, 1, 1);
        asm.pushBigInt(BigInt(subRunRuntimeFlow.slots.get("unusedOut")));
        asm.rawOp(0x01, 2, 1);
        asm.rawOp(0x52, 2, 0);
        asm.pushBigInt(0x60n);
        asm.rawOp(0x51, 1, 1);
        asm.pushBigInt(BigInt(subRunRuntimeFlow.slots.get("lastTarget")));
        asm.rawOp(0x01, 2, 1);
        asm.rawOp(0x52, 2, 0);

        set("afterInput", callSub1("erc20Balance", [get("tokenIn")]));
        ifThen(iszero(lt(get("afterInput"), get("beforeInput"))), () => fail("runtime input debit"));
        set("spent", sub(get("beforeInput"), get("afterInput")));
        ifThen(gt(get("spent"), get("amount")), () => fail("runtime input rounding"));
        ifThen(iszero(and(get("maxInputMask"), shl(get("i"), 1n))), () => {
          ifThen(gt(sub(get("amount"), get("spent")), get("tolerance")), () =>
            fail("runtime input rounding"),
          );
        });
        ifThen(lt(get("spent"), get("amount")), () => {
          set("j", 0n);
          set("found", 0n);
          whileLoop(
            () => and(lt(get("j"), get("tokenCount")), iszero(get("found"))),
            () => {
              ifThen(eq(getArr(0, get("j")), get("tokenIn")), () => {
                setArr(192, get("j"), add(getArr(192, get("j")), sub(get("amount"), get("spent"))));
                set("found", 1n);
              });
              set("j", add(get("j"), 1n));
            },
          );
        });

        set("baseline", 0n);
        set("j", 0n);
        set("found", 0n);
        whileLoop(
          () => and(lt(get("j"), get("tokenCount")), iszero(get("found"))),
          () => {
            ifThen(eq(getArr(0, get("j")), get("tokenOut")), () => {
              set("baseline", getArr(192, get("j")));
              set("found", 1n);
            });
            set("j", add(get("j"), 1n));
          },
        );

        set("afterOut", callSub1("erc20Balance", [get("tokenOut")]));
        ifThen(lt(get("afterOut"), get("baseline")), () => emitHopGuard("runtime output inventory"));
        set("amount", sub(get("afterOut"), get("baseline")));
        set("beforeInput", get("afterOut"));
        ifThen(or(iszero(get("amount")), lt(get("amount"), get("minOut"))), () =>
          emitHopGuard("runtime minimum output"),
        );

        set("ip", add(add(get("ip"), 75n), get("legSize")));
        set("i", add(get("i"), 1n));
      },
    );

    set("i", 1n);
    whileLoop(
      () => lt(get("i"), get("tokenCount")),
      () => {
        set("remaining", callSub1("erc20Balance", [getArr(0, get("i"))]));
        set("rb", getArr(192, get("i")));
        ifThen(
          or(lt(get("remaining"), get("rb")), gt(sub(get("remaining"), get("rb")), get("tolerance"))),
          () => fail("runtime route inventory"),
        );
        set("i", add(get("i"), 1n));
      },
    );
    ifThen(iszero(eq(selfbalance(), get("beforeNative"))), () => fail("runtime native inventory"));
  });

  // ═══════════════════════════════════════════════════════════════════════
  // 6. LEGACY ACTUAL AMOUNT FLOW v1 (0x09)
  // ═══════════════════════════════════════════════════════════════════════
  emitSubBody(subRunAmountFlow, () => { fail("v1 flow retired in v4"); });

  // ═══════════════════════════════════════════════════════════════════════
  // 7. TOP-LEVEL VM INTERPRETER (Opcodes 0x00 .. 0x10 + 0x0e / 0x0f Fast Path)
  // ═══════════════════════════════════════════════════════════════════════
  // Terminal 0x16 TRY_SUBSCRIPT: repeated [gasLimit:u24][size:u24][script:size].
  // Keep the dispatch at the former invalid-opcode leaf so existing scripts
  // execute exactly the same instructions. Only owner-issued, guarded programs
  // may start groups. Each child has its own revert boundary and a gas ceiling.
  function emitTrySubscripts() {
    ifThen(iszero(eq(get("op"), 0x16n)), () => fail("invalid opcode"));
    ifThen(iszero(and(get("inSweep"), eq(caller(), owner()))), () => fail("unguarded groups"));
    ifThen(tload(STATE_SLOT), () => fail("active callback"));
    set("scratch", mload(0x40n));
    mstore(get("scratch"), shl(224n, SEL_EXEC_SUBSCRIPT));
    mstore(add(get("scratch"), 4n), 32n);
    set("ok", 0n);
    // Token balances and pool state carry over, VM registers must not.
    tstore(DYN_AMT_SLOT, 0n);
    tstore(DYN_BASE_SLOT, 0n);
    whileLoop(
      () => lt(get("ip"), get("endPos")),
      () => {
        need(get("ip"), get("endPos"), 6n, "script size bounds");
        set("val", u24At(get("ip")));
        set("size", u24At(add(get("ip"), 3n)));
        ifThen(or(iszero(get("size")), iszero(get("val"))), () => fail("empty group"));
        set("ip", add(get("ip"), 6n));
        need(get("ip"), get("endPos"), get("size"), "script slice bounds");
        mstore(add(get("scratch"), 36n), get("size"));
        copyToMem(add(get("scratch"), 68n), get("ip"), get("size"));
        // execSubscript checks the explicit length. No ABI padding or returndata
        // copy is needed. A failed call rolls back that group only.
        const success = callExpr(get("val"), address(), 0n, get("scratch"), add(68n, get("size")), 0n, 0n);
        ifThen(success, () => {
          set("ok", 1n);
          tstore(STATE_SLOT, 0n);
          tstore(CALLBACK_HASH_SLOT, 0n);
          tstore(DYN_AMT_SLOT, 0n);
          tstore(DYN_BASE_SLOT, 0n);
        });
        set("ip", add(get("ip"), get("size")));
      },
    );
    ifThen(iszero(get("ok")), () => fail("no successful group"));
  }

  emitSubBody(subRunTopVM, (ret) => {
    set("len", sub(get("endPos"), get("startPos")));
    ifThen(iszero(get("len")), () => ret(get("endPos")));

    // Standalone 0x0f (call sequence v2) fast path
    set("header", wordAt(get("startPos")));
    set("first", byte(0n, get("header")));
    ifThen(and(gt(get("len"), 2n), eq(get("first"), 0x0fn)), () => {
      ifThen(iszero(eq(byte(1n, get("header")), 2n)), () => fail("runtime sequence version"));
      popExpr(callSub1("runCallSeq", [add(get("startPos"), 1n), get("endPos"), 0n, 0n, 0n, 0n]));
      ret(get("endPos"));
    });

    set("ip", get("startPos"));
    whileLoop(
      () => lt(get("ip"), get("endPos")),
      () => {
        set("op", u8At(get("ip")));
        set("ip", add(get("ip"), 1n));

        ifThen(
          eq(get("op"), 0x00n),
          () => {
            // 0x00: CALL (no value) [addr:20][len:3][payload:N]
            need(get("ip"), get("endPos"), 23n, "script size bounds");
            set("target", addrAt(get("ip")));
            set("size", u24At(add(get("ip"), 20n)));
            need(add(get("ip"), 23n), get("endPos"), get("size"), "script slice bounds");
            set("scratch", mload(0x40n));
            copyToMem(get("scratch"), add(get("ip"), 23n), get("size"));
            ifThen(iszero(callExpr(gas(), get("target"), 0n, get("scratch"), get("size"), 0n, 0n)), () => {
              const [lw, ll] = legacyPair("call failed");
              callSub0("bubbleFailure", [lw, ll]);
            });
            set("ip", add(add(get("ip"), 23n), get("size")));
          },
          () =>
            ifThen(
              eq(get("op"), 0x01n),
              () => {
                // 0x01: CALL (with uint96 value) [addr:20][value:12][len:3][payload:N]
                need(get("ip"), get("endPos"), 35n, "script size bounds");
                set("target", addrAt(get("ip")));
                set("val", u96At(add(get("ip"), 20n)));
                set("size", u24At(add(get("ip"), 32n)));
                need(add(get("ip"), 35n), get("endPos"), get("size"), "script slice bounds");
                set("scratch", mload(0x40n));
                copyToMem(get("scratch"), add(get("ip"), 35n), get("size"));
                ifThen(
                  iszero(callExpr(gas(), get("target"), get("val"), get("scratch"), get("size"), 0n, 0n)),
                  () => {
                    const [lw, ll] = legacyPair("call+value failed");
                    callSub0("bubbleFailure", [lw, ll]);
                  },
                );
                set("ip", add(add(get("ip"), 35n), get("size")));
              },
              () =>
                ifThen(
                  eq(get("op"), 0x02n),
                  () => {
                    // 0x02: SET_FIELD2 [field2:3]
                    need(get("ip"), get("endPos"), 3n, "script size bounds");
                    set("val", u24At(get("ip")));
                    tstore(STATE_SLOT, or(and(tload(STATE_SLOT), PRESERVE_F1_LOW160), shl(224n, get("val"))));
                    set("ip", add(get("ip"), 3n));
                  },
                  () =>
                    ifThen(
                      eq(get("op"), 0x03n),
                      () => {
                        // 0x03: RETURN [len:3][data:N]
                        need(get("ip"), get("endPos"), 3n, "script size bounds");
                        set("size", u24At(get("ip")));
                        need(add(get("ip"), 3n), get("endPos"), get("size"), "script return bounds");
                        ifThen(get("inSweep"), () => ret(get("endPos")));
                        set("scratch", mload(0x40n));
                        copyToMem(get("scratch"), add(get("ip"), 3n), get("size"));
                        evmReturn(get("scratch"), get("size"));
                      },
                      () =>
                        ifThen(
                          eq(get("op"), 0x04n),
                          () => {
                            // 0x04: WETH_UNWRAP
                            set("val", callSub1("erc20Balance", [WETH_MAINNET]));
                            ifThen(get("val"), () => callSub0("wethWithdraw", [get("val")]));
                          },
                          () =>
                            ifThen(
                              eq(get("op"), 0x05n),
                              () => {
                                // 0x05: CLEAR_STATE
                                tstore(STATE_SLOT, and(tload(STATE_SLOT), PRESERVE_F1_LOW160));
                              },
                              () =>
                                ifThen(
                                  eq(get("op"), 0x06n),
                                  () => {
                                    // 0x06: SET_FIELD3 [field3:3]
                                    need(get("ip"), get("endPos"), 3n, "script size bounds");
                                    set("val", u24At(get("ip")));
                                    tstore(
                                      STATE_SLOT,
                                      or(and(tload(STATE_SLOT), PRESERVE_F1_LOW160), shl(200n, get("val"))),
                                    );
                                    set("ip", add(get("ip"), 3n));
                                  },
                                  () =>
                                    ifThen(
                                      eq(get("op"), 0x07n),
                                      () => {
                                        // 0x07: CLEAR_FIELD1
                                        tstore(STATE_SLOT, and(tload(STATE_SLOT), PRESERVE_F2_F3_LOW160));
                                      },
                                      () =>
                                        ifThen(
                                          eq(get("op"), 0x08n),
                                          () => {
                                            // 0x08: ASSERT_BALANCE_GTE [token:20][threshold:32]
                                            need(get("ip"), get("endPos"), 52n, "script word bounds");
                                            set("token", addrAt(get("ip")));
                                            set("threshold", wordAt(add(get("ip"), 20n)));
                                            ifThen(lt(callSub1("erc20Balance", [get("token")]), get("threshold")), () =>
                                              fail("min profit"),
                                            );
                                            set("ip", add(get("ip"), 52n));
                                          },
                                          () =>
                                            ifThen(
                                              eq(get("op"), 0x09n),
                                              () => {
                                                // 0x09: ACTUAL_AMOUNT_FLOW v1
                                                need(get("ip"), get("endPos"), 3n, "flow header");
                                                set("size", u24At(get("ip")));
                                                need(add(get("ip"), 3n), get("endPos"), get("size"), "flow bounds");
                                                callSub0("runAmountFlow", [
                                                  add(get("ip"), 3n),
                                                  add(add(get("ip"), 3n), get("size")),
                                                ]);
                                                set("ip", add(add(get("ip"), 3n), get("size")));
                                              },
                                              () =>
                                                ifThen(
                                                  eq(get("op"), 0x0bn),
                                                      () => {
                                                        // 0x0b: WRAP_NATIVE_DELTA [size:3][subscript:size]
                                                        need(get("ip"), get("endPos"), 3n, "native wrap header");
                                                        set("size", u24At(get("ip")));
                                                        need(
                                                          add(get("ip"), 3n),
                                                          get("endPos"),
                                                          get("size"),
                                                          "native wrap bounds",
                                                        );
                                                        set("nativeBefore", selfbalance());
                                                        set("scratch", mload(0x40n));
                                                        set("paddedLen", align32(get("size")));
                                                        mstore(get("scratch"), shl(224n, SEL_EXEC_SUBSCRIPT));
                                                        mstore(add(get("scratch"), 4n), 32n);
                                                        mstore(add(get("scratch"), 36n), get("size"));
                                                        ifThen(get("paddedLen"), () => {
                                                          mstore(
                                                            add(add(get("scratch"), 68n), sub(get("paddedLen"), 32n)),
                                                            0n,
                                                          );
                                                        });
                                                        copyToMem(
                                                          add(get("scratch"), 68n),
                                                          add(get("ip"), 3n),
                                                          get("size"),
                                                        );
                                                        ifThen(
                                                          iszero(
                                                            callExpr(
                                                              gas(),
                                                              address(),
                                                              0n,
                                                              get("scratch"),
                                                              add(68n, get("paddedLen")),
                                                              0n,
                                                              0n,
                                                            ),
                                                          ),
                                                          () => {
                                                            const [lw, ll] = legacyPair("native wrap action failed");
                                                            callSub0("bubbleFailure", [lw, ll]);
                                                          },
                                                        );
                                                        ifThen(lt(selfbalance(), get("nativeBefore")), () =>
                                                          fail("native inventory consumed"),
                                                        );
                                                        set("received", sub(selfbalance(), get("nativeBefore")));
                                                        ifThen(get("received"), () => {
                                                          set("wethBefore", callSub1("erc20Balance", [WETH_MAINNET]));
                                                          mstore(0x00n, shl(224n, SEL_DEPOSIT));
                                                          ifThen(
                                                            iszero(
                                                              callExpr(
                                                                gas(),
                                                                WETH_MAINNET,
                                                                get("received"),
                                                                0x00n,
                                                                0x04n,
                                                                0n,
                                                                0n,
                                                              ),
                                                            ),
                                                            () => fail("native wrap failed"),
                                                          );
                                                          ifThen(
                                                            iszero(
                                                              eq(
                                                                callSub1("erc20Balance", [WETH_MAINNET]),
                                                                add(get("wethBefore"), get("received")),
                                                              ),
                                                            ),
                                                            () => fail("native wrap amount"),
                                                          );
                                                        });
                                                        ifThen(iszero(eq(selfbalance(), get("nativeBefore"))), () =>
                                                          fail("native wrap residual"),
                                                        );
                                                        set("ip", add(add(get("ip"), 3n), get("size")));
                                                      },
                                                      () =>
                                                        ifThen(
                                                          eq(get("op"), 0x0cn),
                                                          () => {
                                                            // 0x0c: RUNTIME_AMOUNT_FLOW (ZERO-COPY IN-PLACE)
                                                            need(get("ip"), get("endPos"), 3n, "runtime flow header");
                                                            set("size", u24At(get("ip")));
                                                            need(
                                                              add(get("ip"), 3n),
                                                              get("endPos"),
                                                              get("size"),
                                                              "runtime flow bounds",
                                                            );
                                                            callSub0("runRuntimeFlow", [
                                                              add(get("ip"), 3n),
                                                              add(add(get("ip"), 3n), get("size")),
                                                            ]);
                                                            set("ip", add(add(get("ip"), 3n), get("size")));
                                                          },
                                                          () =>
                                                            ifThen(
                                                              eq(get("op"), 0x0dn),
                                                              () => {
                                                                // 0x0d: REVERT [len:3][data:N]
                                                                need(get("ip"), get("endPos"), 3n, "script size bounds");
                                                                set("size", u24At(get("ip")));
                                                                need(
                                                                  add(get("ip"), 3n),
                                                                  get("endPos"),
                                                                  get("size"),
                                                                  "script revert bounds",
                                                                );
                                                                set("scratch", mload(0x40n));
                                                                copyToMem(get("scratch"), add(get("ip"), 3n), get("size"));
                                                                evmRevert(get("scratch"), get("size"));
                                                              },
                                                              emitTrySubscripts,
                                                            ),
                                                        ),
                                                    ),
                                                ),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
        );
        // For calldata single-step handoff (MEM_TAG == 0), return immediately to fastDirectLoop!
        ifThen(iszero(shr(63n, get("startPos"))), () => ret(get("ip")));
      },
    );
    ret(get("ip"));
  });

  // Emit deduplicated revert string stubs
  for (const [msg, lbl] of failStubs.entries()) {
    asm.markLabel(lbl);
    const buf = Buffer.from(msg, "utf8");
    if (buf.length > 32) {
      const word0 = BigInt("0x" + Buffer.from("runtime calldata instruction bou", "utf8").toString("hex"));
      const word1 = BigInt("0x" + Buffer.from("nds", "utf8").toString("hex").padEnd(64, "0"));
      mstore(0n, shl(224n, SEL_ERROR));
      mstore(4n, 32n);
      mstore(36n, 35n);
      mstore(68n, word0);
      mstore(100n, word1);
      evmRevert(0n, 132n);
    } else {
      const packed = buf.length === 0 ? 0n : BigInt("0x" + buf.toString("hex"));
      asm.evalExpr(lit(packed));
      asm.evalExpr(lit(BigInt(buf.length)));
      asm.pushLabel(LBL_FAIL_STR);
      asm.rawOp(0x56, 3, 0);
    }
  }

  // Append unreachable capability markers ("BOTVMV2\x10" .. "BOTVMV5\x17" after 0xfe INVALID)
  asm.appendRawBytes(BOTVM_V5_MAGIC_BYTES);

  const runtime = asm.assemble();

  // ═══════════════════════════════════════════════════════════════════════
  // 8. CONSTRUCTOR INITCODE (patches CALLER into all owner PUSH32 slots)
  // ═══════════════════════════════════════════════════════════════════════
  const initAsm = new EvmAssembler();
  const LBL_INIT_OK = "init_ok";
  // nonpayable constructor: if callvalue() != 0 -> revert(0, 0)
  initAsm.rawOp(0x34, 0, 1); // CALLVALUE
  initAsm.rawOp(0x15, 1, 1); // ISZERO
  initAsm.pushLabel(LBL_INIT_OK);
  initAsm.rawOp(0x57, 2, 0); // JUMPI
  initAsm.pushBigInt(0n);
  initAsm.pushBigInt(0n);
  initAsm.rawOp(0xfd, 2, 0); // REVERT(0, 0)
  initAsm.markLabel(LBL_INIT_OK);

  // Measure init prefix size cleanly using a 2-byte runtimeStart placeholder
  // CODECOPY(0, runtimeOffset, runtimeLen)
  const runtimeLen = BigInt(runtime.bytes.length);
  // Build deterministic init prefix with fixed PUSH2 for runtimeOffset
  const buildInitWithOffset = (rtOffset) => {
    const a = new EvmAssembler();
    const ok = "ok";
    a.rawOp(0x34, 0, 1);
    a.rawOp(0x15, 1, 1);
    a.pushLabel(ok);
    a.rawOp(0x57, 2, 0);
    a.pushBigInt(0n);
    a.pushBigInt(0n);
    a.rawOp(0xfd, 2, 0);
    a.markLabel(ok);
    a.pushBigInt(runtimeLen);
    a.tokens.push({ kind: "bytes", bytes: [0x61, (rtOffset >> 8) & 0xff, rtOffset & 0xff] });
    a.stackDepth += 1;
    a.pushBigInt(0n);
    a.rawOp(0x39, 3, 0); // CODECOPY(0, rtOffset, runtimeLen)
    for (const ref of runtime.ownerOffsets) {
      a.rawOp(0x33, 0, 1); // CALLER
      a.pushBigInt(BigInt(ref.start));
      a.rawOp(0x52, 2, 0); // MSTORE(ref.start, caller())
    }
    a.pushBigInt(runtimeLen);
    a.pushBigInt(0n);
    a.rawOp(0xf3, 2, 0); // RETURN(0, runtimeLen)
    return a.assemble().bytes;
  };

  const prefixProbe = buildInitWithOffset(0);
  const initPrefixBytes = buildInitWithOffset(prefixProbe.length);
  if (initPrefixBytes.length !== prefixProbe.length) {
    throw new Error("Constructor prefix size changed across offset fixup");
  }
  const creationBytes = new Uint8Array(initPrefixBytes.length + runtime.bytes.length);
  creationBytes.set(initPrefixBytes, 0);
  creationBytes.set(runtime.bytes, initPrefixBytes.length);

  return {
    runtimeBytes: runtime.bytes,
    creationBytes,
    ownerOffsets: runtime.ownerOffsets,
  };
}

export function writeBotVmV5Artifact(outputPath = resolve(root, "out/BotVM.sol/BotVM.v5.json")) {
  const { runtimeBytes, creationBytes, ownerOffsets } = buildBotVmV2();
  if (runtimeBytes.length > 24_576) {
    throw new Error(`EIP-170 violation: runtimeBytes=${runtimeBytes.length} > 24576`);
  }

  const solFiles = [
    "src/BotVM.sol",
    "src/Constants.sol",
    "src/RuntimeAmountVM.sol",
    "src/RuntimeAmountKernel.sol",
    "src/RuntimeCallSequence.sol",
    "src/interfaces/IERC20.sol",
  ];
  const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
  const metadataSources = {};
  const sourceHashes = {};
  for (const rel of solFiles) {
    const raw = readFileSync(resolve(root, rel));
    metadataSources[rel] = { keccak256: ethers.keccak256(raw), urls: [] };
    sourceHashes[rel] = sha256(raw);
  }

  const abi = [
    { type: "constructor", inputs: [], stateMutability: "nonpayable" },
    { type: "fallback", stateMutability: "payable" },
    { type: "receive", stateMutability: "payable" },
    {
      type: "function",
      name: "execSubscript",
      inputs: [{ name: "script", type: "bytes", internalType: "bytes" }],
      outputs: [],
      stateMutability: "nonpayable",
    },
    {
      type: "function",
      name: "execute",
      inputs: [{ name: "script", type: "bytes", internalType: "bytes" }],
      outputs: [],
      stateMutability: "nonpayable",
    },
    {
      type: "function",
      name: "executeRaw",
      inputs: [],
      outputs: [],
      stateMutability: "nonpayable",
    },
    {
      type: "function",
      name: "owner",
      inputs: [],
      outputs: [{ name: "", type: "address", internalType: "address" }],
      stateMutability: "view",
    },
    {
      type: "function",
      name: "sweep",
      inputs: [{ name: "token", type: "address", internalType: "address" }],
      outputs: [],
      stateMutability: "nonpayable",
    },
    {
      type: "error",
      name: "RuntimeHopFailed",
      inputs: [
        { name: "hop", type: "uint256", internalType: "uint256" },
        { name: "target", type: "address", internalType: "address" },
        { name: "flowHash", type: "bytes32", internalType: "bytes32" },
        { name: "reason", type: "bytes", internalType: "bytes" },
        { name: "proof", type: "bytes32", internalType: "bytes32" },
      ],
    },
  ];

  const methodIdentifiers = {
    "execSubscript(bytes)": ethers.id("execSubscript(bytes)").slice(2, 10),
    "execute(bytes)": ethers.id("execute(bytes)").slice(2, 10),
    "executeRaw()": ethers.id("executeRaw()").slice(2, 10),
    "owner()": ethers.id("owner()").slice(2, 10),
    "sweep(address)": ethers.id("sweep(address)").slice(2, 10),
  };

  const metadataObj = {
    compiler: { version: "botvm-v5-cancun-macro-asm/5.0.0" },
    language: "Solidity",
    output: { abi },
    settings: {
      compilationTarget: { "src/BotVM.sol": "BotVM" },
      evmVersion: "cancun",
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
    },
    sources: metadataSources,
    version: 1,
  };
  const rawMetadata = JSON.stringify(metadataObj);

  const artifact = {
    contractName: "BotVM",
    sourceName: "src/BotVM.sol",
    abi,
    bytecode: {
      object: ethers.hexlify(creationBytes),
      sourceMap: "",
      linkReferences: {},
    },
    deployedBytecode: {
      object: ethers.hexlify(runtimeBytes),
      sourceMap: "",
      linkReferences: {},
      immutableReferences: {
        "12": ownerOffsets,
      },
    },
    methodIdentifiers,
    rawMetadata,
    metadata: metadataObj,
    buildProvenance: {
      compiler: "botvm-v5-cancun-macro-asm/5.0.0",
      evmVersion: "cancun",
      zeroCopyCalldata: true,
      pureStackDirectEngine: true,
      nativeCoinbaseSweepOpcode: "0x10",
      callCbOpcode: "0x11",
      fastWethSweepOpcode: "0x12",
      dynCallOpcode: "0x13",
      dynCaptureOpcode: "0x14",
      profitDeltaGuardOpcode: "0x15",
      trySubscriptOpcode: "0x16",
      dynamicWethSweepOpcode: "0x17",
      sourceHashes,
    },
  };

  mkdirSync(dirname(outputPath), { recursive: true });
  const serialized = JSON.stringify(artifact, null, 2) + "\n";
  writeFileSync(outputPath, serialized);
  return {
    artifactPath: outputPath,
    artifactSha256: sha256(Buffer.from(serialized)),
    runtimeBytes: runtimeBytes.length,
    creationBytes: creationBytes.length,
    eip170HeadroomBytes: 24_576 - runtimeBytes.length,
    ownerImmutableCount: ownerOffsets.length,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const summary = writeBotVmV5Artifact();
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
}
