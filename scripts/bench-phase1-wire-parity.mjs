#!/usr/bin/env node
/**
 * Corrected Phase 1 Old-vs-New Parity & Speedup Benchmark
 *
 * Compares `SEARCHER_HOT_ENGINE_MODE=legacy` (JSON N-API) vs `phase1-bin`
 * (zero-copy MVW1 binary wire + stateful incremental State-Stream frame diff +
 * pre-registered probe/R3a templates + slot-level incremental ProbeWitness +
 * thread-local REVM arena + incremental Overlay CSR DFS) across 200+ real
 * recorded Frankfurt State-Stream frames.
 *
 * Usage:
 *   node scripts/bench-phase1-wire-parity.mjs
 *   node scripts/bench-phase1-wire-parity.mjs --frames /path/to/state-stream-frames-250.jsonl
 *   node scripts/bench-phase1-wire-parity.mjs --pools 50 --threads 3 --limit 248 [--json]
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { tsImport } from "../listener/node_modules/tsx/dist/esm/api/index.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const LISTENER_ROOT = resolve(REPO_ROOT, "listener");
const requireFromListener = createRequire(resolve(LISTENER_ROOT, "package.json"));

const DEFAULT_FRA_FRAMES_PATH =
  "/home/eunice/.gemini/antigravity/brain/f65e9307-c515-4f9f-9792-481b2276c300/scratch/fra-7b71de09-bench/state-stream-frames-250.jsonl";

const OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
const EXECUTOR = "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe";
const DEFAULT_FEE_RECIPIENT = "0x4838B106FCe9647Bdf1E7877BF73cE8B0BAD5f97";
const TOKEN_OUT = "0x000000000000000000000000000000000000a002";

function wordHex(v) {
  return `0x${v.toString(16).padStart(64, "0")}`;
}

function addrWord(addr) {
  return `0x${addr.toLowerCase().slice(2).padStart(64, "0")}`;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function mean(values) {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function fmt(n, digits = 3) {
  return Number.isFinite(n) ? n.toFixed(digits) : "0";
}

function buildMinimalErc20Code() {
  const ops = [];
  const labels = new Map();
  const refs = [];
  const op = (...b) => ops.push(...b);
  const p1 = (v) => op(0x60, v & 0xff);
  const p4 = (v) => op(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const lbl = (name) => {
    labels.set(name, ops.length);
    op(0x5b);
  };
  const jmp = (name) => {
    op(0x61, 0, 0);
    refs.push([ops.length - 2, name]);
    op(0x56);
  };
  const jmpi = (name) => {
    op(0x61, 0, 0);
    refs.push([ops.length - 2, name]);
    op(0x57);
  };
  op(0x5f, 0x35);
  p1(0xe0);
  op(0x1c);
  op(0x80);
  p4(0xd0e30db0);
  op(0x14);
  jmpi("deposit");
  op(0x80);
  p4(0x70a08231);
  op(0x14);
  jmpi("balanceOf");
  op(0x80);
  p4(0xa9059cbb);
  op(0x14);
  jmpi("transfer");
  p4(0x095ea7b3);
  op(0x14);
  jmpi("retTrue");
  op(0x5f, 0x5f, 0xfd);
  lbl("deposit");
  op(0x50, 0x33, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x80, 0x54, 0x34, 0x01, 0x90, 0x55, 0x00);
  lbl("balanceOf");
  op(0x50);
  p1(0x04);
  op(0x35, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x54, 0x5f, 0x52);
  p1(0x20);
  op(0x5f, 0xf3);
  lbl("transfer");
  op(0x50, 0x33, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x80, 0x54);
  p1(0x24);
  op(0x35, 0x80, 0x82, 0x10);
  jmpi("rev");
  op(0x90, 0x03, 0x90, 0x55);
  p1(0x04);
  op(0x35, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x80, 0x54);
  p1(0x24);
  op(0x35, 0x01, 0x90, 0x55);
  jmp("retTrue");
  lbl("rev");
  op(0x5f, 0x5f, 0xfd);
  lbl("retTrue");
  p1(0x01);
  op(0x5f, 0x52);
  p1(0x20);
  op(0x5f, 0xf3);
  for (const [pos, name] of refs) {
    const dest = labels.get(name);
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return `0x${Buffer.from(ops).toString("hex")}`;
}

/**
 * Minimal oracle venue contract deployed at every real recorded Frankfurt State-Stream venue address:
 * Takes a 32-byte storage slot in calldata[0..32], executes `SLOAD(slot)`, returns 32 bytes.
 */
function buildVenueSlotReaderCode() {
  // PUSH0 CALLDATALOAD SLOAD PUSH0 MSTORE PUSH1 0x20 PUSH0 RETURN
  return "0x5f35545f5260205ff3";
}

/**
 * PropAMM-style pool reading live Frankfurt oracle slot via STATICCALL:
 *   slot 0 = tokenOut address
 *   slot 1 = venueAddress (or 0 for static non-oracle pool)
 *   slot 2 = venueSlot (real recorded Frankfurt storage slot)
 *   slot 3 = baseRateWad (e.g. 1.01e18)
 *
 * On call(selector + amountIn):
 *   if venueAddress != 0:
 *     word = STATICCALL(venueAddress, abi.encode(venueSlot))
 *     rate = baseRateWad + (word & 0xffff) * 1e12
 *   else:
 *     rate = baseRateWad
 *   out = amountIn * rate / 1e18
 *   tokenOut.transfer(msg.sender, out)
 *   return abi.encode(out)
 */
function buildVenueLinkedPoolCode() {
  const ops = [];
  const labels = new Map();
  const refs = [];
  const p1 = (v) => ops.push(0x60, v & 0xff);
  const p2 = (v) => ops.push(0x61, (v >> 8) & 0xff, v & 0xff);
  const p4 = (v) => ops.push(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const p8 = (v) => ops.push(0x67, ...Buffer.from(v.toString(16).padStart(16, "0"), "hex"));
  const lbl = (name) => {
    labels.set(name, ops.length);
    ops.push(0x5b);
  };
  const jmpi = (name) => {
    ops.push(0x61, 0, 0);
    refs.push([ops.length - 2, name]);
    ops.push(0x57);
  };

  // stack: [] ; load rate into mem[0xa0]
  // baseRate = sload(3) -> mem[0xa0]
  p1(0x03);
  ops.push(0x54);
  p1(0xa0);
  ops.push(0x52);

  // venue = sload(1); if venue == 0 skip staticcall
  p1(0x01);
  ops.push(0x54, 0x80, 0x15);
  jmpi("noVenue");

  // mem[0x00] = sload(2) (venueSlot)
  p1(0x02);
  ops.push(0x54, 0x5f, 0x52);
  // staticcall(gas, venue, 0x00, 0x20, 0x20, 0x20)
  // stack has [venue]
  p1(0x20); // retSize
  p1(0x20); // retOffset
  p1(0x20); // argsSize
  ops.push(0x5f); // argsOffset
  ops.push(0x84); // dup5 = venue
  ops.push(0x5a, 0xfa); // GAS STATICCALL
  ops.push(0x15);
  jmpi("rev");
  ops.push(0x50); // pop venue

  // word = mload(0x20) & 0xffff; rate = mload(0xa0) + word * 1e12
  p1(0x20);
  ops.push(0x51);
  p2(0xffff);
  ops.push(0x16);
  p8(10n ** 12n);
  ops.push(0x02);
  p1(0xa0);
  ops.push(0x51, 0x01);
  p1(0xa0);
  ops.push(0x52);
  ops.push(0x61, 0, 0);
  refs.push([ops.length - 2, "compute"]);
  ops.push(0x56);

  lbl("noVenue");
  ops.push(0x50); // pop venue (0)

  lbl("compute");
  // out = calldataload(4) * mload(0xa0) / 1e18
  p1(0x04);
  ops.push(0x35);
  p1(0xa0);
  ops.push(0x51, 0x02);
  p8(10n ** 18n);
  ops.push(0x90, 0x04);
  // store out in mem[0x80]
  ops.push(0x80);
  p1(0x80);
  ops.push(0x52);

  // tokenOut.transfer(msg.sender, out)
  p4(0xa9059cbb);
  p1(0xe0);
  ops.push(0x1b, 0x5f, 0x52);
  ops.push(0x33);
  p1(0x04);
  ops.push(0x52);
  p1(0x80);
  ops.push(0x51);
  p1(0x24);
  ops.push(0x52);
  ops.push(0x5f, 0x5f);
  p1(0x44);
  ops.push(0x5f, 0x5f, 0x5f, 0x54, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  p1(0x20);
  p1(0x80);
  ops.push(0xf3);

  lbl("rev");
  ops.push(0x5f, 0x5f, 0xfd);

  for (const [pos, name] of refs) {
    const dest = labels.get(name);
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return `0x${Buffer.from(ops).toString("hex")}`;
}

/**
 * Bare dynamic cycle executor (NO BotVM v5 0x17!):
 * Runs 2-hop cycle WETH -> poolA -> TOKEN_OUT -> poolB -> WETH with `amountIn = calldataload(4)`.
 */
function buildBareCycleExecutorCode() {
  const ops = [];
  const p1 = (v) => ops.push(0x60, v & 0xff);
  const p4 = (v) => ops.push(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const labels = new Map();
  const refs = [];
  const lbl = (name) => {
    labels.set(name, ops.length);
    ops.push(0x5b);
  };
  const jmpi = (name) => {
    ops.push(0x61, 0, 0);
    refs.push([ops.length - 2, name]);
    ops.push(0x57);
  };

  p1(0x04);
  ops.push(0x35, 0x5f, 0x52);

  // 1. WETH.transfer(poolA, amountIn)
  p4(0xa9059cbb);
  p1(0xe0);
  ops.push(0x1b);
  p1(0x40);
  ops.push(0x52);
  p1(0x02);
  ops.push(0x54);
  p1(0x44);
  ops.push(0x52);
  ops.push(0x5f, 0x51);
  p1(0x64);
  ops.push(0x52);
  ops.push(0x5f, 0x5f);
  p1(0x44);
  p1(0x40);
  ops.push(0x5f, 0x5f, 0x54, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  // 2. outA = poolA(0x12345678 || amountIn) -> mem[0x20]
  p4(0x12345678);
  p1(0xe0);
  ops.push(0x1b);
  p1(0x40);
  ops.push(0x52);
  ops.push(0x5f, 0x51);
  p1(0x44);
  ops.push(0x52);
  p1(0x20);
  p1(0x20);
  p1(0x24);
  p1(0x40);
  ops.push(0x5f);
  p1(0x02);
  ops.push(0x54, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  // 3. TOKEN_OUT.transfer(poolB, outA)
  p4(0xa9059cbb);
  p1(0xe0);
  ops.push(0x1b);
  p1(0x40);
  ops.push(0x52);
  p1(0x03);
  ops.push(0x54);
  p1(0x44);
  ops.push(0x52);
  p1(0x20);
  ops.push(0x51);
  p1(0x64);
  ops.push(0x52);
  ops.push(0x5f, 0x5f);
  p1(0x44);
  p1(0x40);
  ops.push(0x5f);
  p1(0x01);
  ops.push(0x54, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  // 4. outB = poolB(0x12345678 || outA) -> mem[0x00]
  p4(0x12345678);
  p1(0xe0);
  ops.push(0x1b);
  p1(0x40);
  ops.push(0x52);
  p1(0x20);
  ops.push(0x51);
  p1(0x44);
  ops.push(0x52);
  p1(0x20);
  ops.push(0x5f);
  p1(0x24);
  ops.push(0x40);
  ops.push(0x5f);
  p1(0x03);
  ops.push(0x54, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  p1(0x20);
  ops.push(0x5f, 0xf3);

  lbl("rev");
  ops.push(0x5f, 0x5f, 0xfd);

  for (const [pos, name] of refs) {
    const dest = labels.get(name);
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return `0x${Buffer.from(ops).toString("hex")}`;
}

function generateSyntheticFrankfurtFrames(count) {
  const venues = Array.from({ length: 10 }, (_, i) =>
    `0x00000000000000000000000000000000000f00${(i + 1).toString(16).padStart(2, "0")}`,
  );
  const venueSlots = venues.map((_, vIdx) =>
    Array.from({ length: 16 }, (__, sIdx) => wordHex(BigInt(vIdx * 100 + sIdx + 1))),
  );
  const currentState = new Map();
  for (let v = 0; v < venues.length; v++) {
    const m = {};
    for (let s = 0; s < venueSlots[v].length; s++) {
      m[venueSlots[v][s]] = wordHex(BigInt(1000 + v * 37 + s * 13));
    }
    currentState.set(venues[v], m);
  }

  let rng = 0x517cc1b727220a95n;
  const nextU32 = () => {
    rng = (rng * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return Number((rng >> 32n) & 0xffffffffn);
  };

  const frames = [];
  for (let i = 0; i < count; i++) {
    const blkIdx = Math.floor(i / 20);
    const parentBlock = 24_100_000 + blkIdx;
    const parentBlockHash = wordHex(BigInt(0x100000 + blkIdx));
    // Mutate ~30% of slots each frame (matching live ~55-75% unchanged slots)
    const mutateVenues = 2 + (nextU32() % 2);
    for (let k = 0; k < mutateVenues; k++) {
      const vIdx = nextU32() % venues.length;
      const slotsObj = currentState.get(venues[vIdx]);
      const mutSlots = 4 + (nextU32() % 8);
      for (let m = 0; m < mutSlots; m++) {
        const sIdx = nextU32() % venueSlots[vIdx].length;
        slotsObj[venueSlots[vIdx][sIdx]] = wordHex(BigInt(nextU32()));
      }
    }
    const mergedStateDiff = {};
    for (const [addr, slotsObj] of currentState) {
      mergedStateDiff[addr] = { ...slotsObj };
    }
    frames.push({
      parentBlock,
      parentBlockHash,
      parentTimestampSec: 1_760_100_000 + blkIdx * 12,
      feeRecipient: DEFAULT_FEE_RECIPIENT,
      mergedStateDiff,
    });
  }
  return frames;
}

function loadFrames(framesPath, limit) {
  if (framesPath && existsSync(framesPath)) {
    const rawLines = readFileSync(framesPath, "utf8").trim().split("\n");
    const frames = [];
    for (const line of rawLines) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line);
      if (rec.type !== "frame" || !rec.frame) continue;
      frames.push({
        parentBlock: Number(rec.parentBlock),
        parentBlockHash: String(rec.parentBlockHash).toLowerCase(),
        parentTimestampSec: Number(rec.parentTimestampSec ?? 1_760_100_000),
        feeRecipient: String(rec.frame.feeRecipient ?? DEFAULT_FEE_RECIPIENT).toLowerCase(),
        mergedStateDiff: rec.frame.mergedStateDiff ?? {},
      });
      if (frames.length >= limit) break;
    }
    if (frames.length > 0) {
      return { source: framesPath, frames };
    }
  }
  return { source: "synthetic-fallback", frames: generateSyntheticFrankfurtFrames(limit) };
}

async function runOverlayDfsParityBench(BackrunOverlayGraph, deriveEdgeTaxonomy, nativeAddon, frameCount) {
  const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const E18 = 10n ** 18n;
  const addrN = (n) => `0x${n.toString(16).padStart(40, "0")}`;
  const hubs = [WETH, addrN(0x1001), addrN(0x1002), addrN(0x1003), addrN(0x1004), addrN(0x1005)];
  const tokens = [...hubs];
  for (let i = 0; i < 180; i++) tokens.push(addrN(0x2000 + i));

  const specs = [];
  let poolSeq = 1;
  // Build dense realistic hub-and-spoke + cross-hub background graph (~1,800 directed edges)
  for (let i = 0; i < hubs.length; i++) {
    for (let j = i + 1; j < hubs.length; j++) {
      for (let k = 0; k < 6; k++) {
        const pool = addrN(0x50000 + poolSeq++);
        const rate = 9_960n + BigInt((poolSeq * 7) % 35);
        specs.push({
          edgeId: `bg:${pool}:0`,
          poolAddress: pool,
          tokenIn: hubs[i],
          tokenOut: hubs[j],
          quote: { amountIn: E18, amountOut: (E18 * rate) / 10_000n },
        });
        specs.push({
          edgeId: `bg:${pool}:1`,
          poolAddress: pool,
          tokenIn: hubs[j],
          tokenOut: hubs[i],
          quote: { amountIn: E18, amountOut: (E18 * rate) / 10_000n },
        });
      }
    }
  }
  for (let t = hubs.length; t < tokens.length; t++) {
    const hA = hubs[t % hubs.length];
    const hB = hubs[(t * 3 + 1) % hubs.length];
    for (const [a, b] of [
      [hA, tokens[t]],
      [tokens[t], hB],
    ]) {
      const pool = addrN(0x50000 + poolSeq++);
      const rate = 9_950n + BigInt((poolSeq * 11) % 45);
      specs.push({
        edgeId: `bg:${pool}:0`,
        poolAddress: pool,
        tokenIn: a,
        tokenOut: b,
        quote: { amountIn: E18, amountOut: (E18 * rate) / 10_000n },
      });
      specs.push({
        edgeId: `bg:${pool}:1`,
        poolAddress: pool,
        tokenIn: b,
        tokenOut: a,
        quote: { amountIn: E18, amountOut: (E18 * rate) / 10_000n },
      });
    }
  }

  // Standby PropAMM overlay edges (16 edges across hub pairs, unquoted in base)
  const overlayEdgeIds = [];
  const overlayPairs = [];
  for (let i = 0; i < 16; i++) {
    const hA = hubs[i % hubs.length];
    const hB = hubs[(i + 1) % hubs.length];
    const pool = addrN(0x90000 + i);
    const eid = `prop:${i}:${hA.slice(-4)}->${hB.slice(-4)}`;
    overlayEdgeIds.push(eid);
    overlayPairs.push({ edgeId: eid, poolAddress: pool, tokenIn: hA, tokenOut: hB });
    specs.push({
      edgeId: eid,
      poolAddress: pool,
      tokenIn: hA,
      tokenOut: hB,
    });
  }

  const makePub = () => {
    const block = 24_100_000;
    const hash = `0x${block.toString(16).padStart(64, "0")}`;
    const tokenEdges = Object.freeze(
      specs.map((s) => ({
        adapterId: "test:swap",
        target: s.poolAddress.toLowerCase(),
        instanceKey: s.poolAddress.toLowerCase(),
        tokenIn: s.tokenIn.toLowerCase(),
        tokenOut: s.tokenOut.toLowerCase(),
        canonicalEdgeId: s.edgeId,
        slotKind: "swap",
        ...deriveEdgeTaxonomy("swap", undefined),
      })),
    );
    const rows = new Map();
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i];
      if (!s.quote) continue;
      rows.set(s.edgeId, {
        edgeId: s.edgeId,
        status: "quoted",
        effectiveMid: Number(s.quote.amountOut) / Number(s.quote.amountIn),
        amountIn: s.quote.amountIn,
        amountOut: s.quote.amountOut,
        instanceKey: s.poolAddress.toLowerCase(),
        tokenIn: s.tokenIn.toLowerCase(),
        tokenOut: s.tokenOut.toLowerCase(),
      });
    }
    return {
      graph: { edges: tokenEdges },
      sourceBlock: block,
      sourceBlockHash: hash,
      generation: 1,
      effectiveMids: {
        source: { number: block, hash, generation: 1 },
        reference: "default",
        referenceWethInput: E18,
        complete: true,
        wallMs: 0,
        rows,
      },
    };
  };

  const makeJointSession = () => {
    const raw = new nativeAddon.JointGraphSession();
    return {
      resetAndEnumerate: raw.resetAndEnumerate.bind(raw),
      updateAndEnumerate: raw.updateAndEnumerate.bind(raw),
      enumerateWithOverlay: raw.enumerateWithOverlay.bind(raw),
    };
  };

  const pub = makePub();
  const warmGraph = new BackrunOverlayGraph({ sessionFactory: makeJointSession });
  warmGraph.applyPricing(pub);
  warmGraph.ensureStandbySlots(overlayEdgeIds);

  const dfsFrames = Math.min(frameCount, 80);
  const coldMs = [];
  const warmMs = [];
  let totalCyclesChecked = 0;

  for (let f = 0; f < dfsFrames; f++) {
    // Mutate only 3 of 16 overlay edges per frame (realistic State-Stream churn)
    const overlayQuotes = [];
    for (let i = 0; i < overlayPairs.length; i++) {
      const p = overlayPairs[i];
      const changed = (i + f) % 5 === 0 ? BigInt((f % 7) * 5) : 0n;
      const bps = 10_040n + BigInt(i * 3) + changed;
      overlayQuotes.push({
        edgeId: p.edgeId,
        amountIn: E18,
        amountOut: (E18 * bps) / 10_000n,
      });
    }

    const opts = {
      fundingTokens: [WETH],
      maxHops: 4,
      minSpreadBps: 5,
      maxCandidates: 16,
      requireOverlayEdge: true,
    };

    const tCold0 = performance.now();
    const coldGraph = new BackrunOverlayGraph({ sessionFactory: makeJointSession });
    coldGraph.applyPricing(pub);
    coldGraph.ensureStandbySlots(overlayEdgeIds);
    const coldRes = coldGraph.enumerateWithPostVictimOverlay(overlayQuotes, opts);
    coldMs.push(performance.now() - tCold0);

    const tWarm0 = performance.now();
    const warmRes = warmGraph.enumerateWithPostVictimOverlay(overlayQuotes, opts);
    warmMs.push(performance.now() - tWarm0);

    assert.equal(
      warmRes.candidates.length,
      coldRes.candidates.length,
      `Overlay DFS frame ${f} candidate count parity`,
    );
    for (let k = 0; k < coldRes.candidates.length; k++) {
      assert.deepEqual(
        warmRes.candidates[k],
        coldRes.candidates[k],
        `Overlay DFS frame ${f} candidate ${k} bit-exact parity`,
      );
    }
    totalCyclesChecked += warmRes.candidates.length;
  }

  return {
    frames: dfsFrames,
    baseEdges: specs.length - overlayPairs.length,
    totalCyclesChecked,
    coldP50Ms: percentile(coldMs, 50),
    coldP95Ms: percentile(coldMs, 95),
    warmP50Ms: percentile(warmMs, 50),
    warmP95Ms: percentile(warmMs, 95),
    speedupP50: percentile(coldMs, 50) / Math.max(1e-6, percentile(warmMs, 50)),
    speedupP95: percentile(coldMs, 95) / Math.max(1e-6, percentile(warmMs, 95)),
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      frames: { type: "string", default: DEFAULT_FRA_FRAMES_PATH },
      pools: { type: "string", default: "50" },
      threads: { type: "string", default: "3" },
      limit: { type: "string", default: "248" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });

  const poolCount = Math.max(6, Number(values.pools));
  const threads = Math.max(1, Math.min(6, Number(values.threads)));
  const limit = Math.max(20, Number(values.limit));

  const { AbiCoder, concat, keccak256 } = requireFromListener("ethers");
  const ABI = AbiCoder.defaultAbiCoder();
  const erc20Slot = (account) => keccak256(ABI.encode(["address", "uint256"], [account, 0n])).toLowerCase();

  const [
    { RuntimeAmountProgram },
    { bytesToHex },
    { ADDR },
    { loadBotVmV4RuntimeCode },
    { StateStreamLocalR2Runner },
    { buildBatchProbeOwnerCode, buildBatchRecorderCode, buildStartupBatchItem, encodeStartupBatchCalldata, STARTUP_BATCH_ITEM_GAS_CAP },
    { compileStartupPrefix },
    { RUST_ENUMERATOR_BINARY },
    { encodeRunR2RequestBin, StreamFrameDiffTracker },
    { BackrunOverlayGraph },
    { deriveEdgeTaxonomy },
  ] = await Promise.all([
    tsImport(resolve(LISTENER_ROOT, "src/adapters/runtime-amount-program.ts"), import.meta.url),
    tsImport(resolve(LISTENER_ROOT, "src/shared/compiler/encoder.ts"), import.meta.url),
    tsImport(resolve(LISTENER_ROOT, "src/shared/constants/addresses.ts"), import.meta.url),
    tsImport(resolve(LISTENER_ROOT, "src/shared/executor/botvm-executor.ts"), import.meta.url),
    tsImport(resolve(LISTENER_ROOT, "src/searcher/simulator/r2-local.ts"), import.meta.url),
    tsImport(resolve(LISTENER_ROOT, "src/searcher/simulator/startup-prefix-batch-probe.ts"), import.meta.url),
    tsImport(resolve(LISTENER_ROOT, "src/searcher/simulator/startup-prefix-program.ts"), import.meta.url),
    tsImport(resolve(LISTENER_ROOT, "src/searcher/detector/blockscan-rust-artifact.ts"), import.meta.url),
    tsImport(resolve(LISTENER_ROOT, "src/searcher/simulator/hot-wire-codec.ts"), import.meta.url),
    tsImport(resolve(LISTENER_ROOT, "src/searcher/backrun/backrun-overlay-graph.ts"), import.meta.url),
    tsImport(resolve(LISTENER_ROOT, "src/searcher/strategy-taxonomy.ts"), import.meta.url),
  ]);

  const nativeAddon = requireFromListener(RUST_ENUMERATOR_BINARY);
  const { source, frames } = loadFrames(values.frames, limit);

  // Collect all unique real Frankfurt (venueAddress, slot) pairs observed across all frames
  const venueSlotsMap = new Map();
  const allVenueSlotPairs = [];
  const seenPairs = new Set();
  for (const f of frames) {
    for (const [rawAddr, slotObj] of Object.entries(f.mergedStateDiff)) {
      const addr = rawAddr.toLowerCase();
      if (!venueSlotsMap.has(addr)) venueSlotsMap.set(addr, new Set());
      const sSet = venueSlotsMap.get(addr);
      for (const rawSlot of Object.keys(slotObj)) {
        const slot = rawSlot.toLowerCase();
        sSet.add(slot);
        const k = `${addr}:${slot}`;
        if (!seenPairs.has(k)) {
          seenPairs.add(k);
          allVenueSlotPairs.push([addr, slot]);
        }
      }
    }
  }

  const v4Code = loadBotVmV4RuntimeCode(OWNER).code;
  const ownerProbeCode = buildBatchProbeOwnerCode(EXECUTOR);
  const batchRecorderCode = buildBatchRecorderCode(EXECUTOR, OWNER);
  const erc20Code = buildMinimalErc20Code();
  const venueReaderCode = buildVenueSlotReaderCode();
  const poolCode = buildVenueLinkedPoolCode();
  const bareCycleCode = buildBareCycleExecutorCode();

  const pools = Array.from(
    { length: poolCount },
    (_, i) => `0x000000000000000000000000000000000000c${(i + 1).toString(16).padStart(3, "0")}`,
  );
  const returnPools = [0, 1, 2].map(
    (i) => `0x000000000000000000000000000000000000e00${i + 1}`,
  );
  const r3aExecs = [0, 1, 2].map(
    (i) => `0x000000000000000000000000000000000000d00${i + 1}`,
  );

  // Base accounts: ERC20s, 13 real Frankfurt venues, 50 PropAMM pools, 3 return pools, 3 bare-script R3a executors
  const feeRecipients = new Set([DEFAULT_FEE_RECIPIENT.toLowerCase()]);
  for (const f of frames) feeRecipients.add(f.feeRecipient.toLowerCase());

  const baseAccounts = [
    { address: OWNER, balance: "0x21e19e0c9bab2400000", nonce: 1 },
    { address: EXECUTOR, balance: "0x0", nonce: 1, code: v4Code },
    ...[...feeRecipients].map((fr) => ({ address: fr, balance: "0x0", nonce: 0 })),
    { address: ADDR.WETH, balance: "0x0", nonce: 1, code: erc20Code },
    { address: TOKEN_OUT, balance: "0x0", nonce: 1, code: erc20Code },
    ...[...venueSlotsMap.keys()].map((v) => ({ address: v, balance: "0x0", nonce: 1, code: venueReaderCode })),
    ...pools.map((p) => ({ address: p, balance: "0x0", nonce: 1, code: poolCode })),
    ...returnPools.map((p) => ({ address: p, balance: "0x0", nonce: 1, code: poolCode })),
    ...r3aExecs.map((e) => ({ address: e, balance: "0x0", nonce: 1, code: bareCycleCode })),
  ];

  // Populate base storage for all real Frankfurt venue slots (default 0x0 so absent slots never CacheMiss)
  const baseStorage = [
    { address: ADDR.WETH, slot: erc20Slot(EXECUTOR), value: wordHex(500n * 10n ** 18n) },
    { address: TOKEN_OUT, slot: erc20Slot(EXECUTOR), value: wordHex(0n) },
  ];
  for (const [vAddr, vSlot] of allVenueSlotPairs) {
    baseStorage.push({ address: vAddr, slot: vSlot, value: wordHex(0n) });
  }

  for (let i = 0; i < poolCount; i++) {
    const p = pools[i];
    // Assign ~88% of pools to distinct real Frankfurt (venue, slot) pairs, ~12% to static pools
    const pair = i < Math.floor(poolCount * 0.88) && allVenueSlotPairs.length > 0
      ? allVenueSlotPairs[(i * 3) % allVenueSlotPairs.length]
      : null;
    baseStorage.push(
      { address: p, slot: wordHex(0n), value: addrWord(TOKEN_OUT) },
      { address: p, slot: wordHex(1n), value: pair ? addrWord(pair[0]) : wordHex(0n) },
      { address: p, slot: wordHex(2n), value: pair ? pair[1] : wordHex(0n) },
      { address: p, slot: wordHex(3n), value: wordHex((101n + BigInt(i % 7)) * 10n ** 16n) },
      { address: ADDR.WETH, slot: erc20Slot(p), value: wordHex(1000n * 10n ** 18n) },
      { address: TOKEN_OUT, slot: erc20Slot(p), value: wordHex(5000n * 10n ** 18n) },
    );
  }
  for (let i = 0; i < 3; i++) {
    const rp = returnPools[i];
    const ex = r3aExecs[i];
    const rpPair = allVenueSlotPairs.length > 0
      ? allVenueSlotPairs[(i * 11 + 5) % allVenueSlotPairs.length]
      : null;
    baseStorage.push(
      { address: rp, slot: wordHex(0n), value: addrWord(ADDR.WETH) },
      { address: rp, slot: wordHex(1n), value: rpPair ? addrWord(rpPair[0]) : wordHex(0n) },
      { address: rp, slot: wordHex(2n), value: rpPair ? rpPair[1] : wordHex(0n) },
      { address: rp, slot: wordHex(3n), value: wordHex((1015n + BigInt(i * 5)) * 10n ** 15n) },
      { address: ADDR.WETH, slot: erc20Slot(rp), value: wordHex(5000n * 10n ** 18n) },
      { address: TOKEN_OUT, slot: erc20Slot(rp), value: wordHex(1000n * 10n ** 18n) },
      { address: ADDR.WETH, slot: erc20Slot(ex), value: wordHex(500n * 10n ** 18n) },
      { address: TOKEN_OUT, slot: erc20Slot(ex), value: wordHex(0n) },
      { address: ex, slot: wordHex(0n), value: addrWord(ADDR.WETH) },
      { address: ex, slot: wordHex(1n), value: addrWord(TOKEN_OUT) },
      { address: ex, slot: wordHex(2n), value: addrWord(pools[i]) },
      { address: ex, slot: wordHex(3n), value: addrWord(rp) },
    );
  }

  const buildSwapProgramForPool = (tokenIn, pool) => {
    const transferTemplate = concat(["0xa9059cbb", ABI.encode(["address", "uint256"], [pool, 0n])]);
    const swapTemplate = concat(["0x12345678", ABI.encode(["uint256"], [0n])]);
    return bytesToHex(
      new RuntimeAmountProgram()
        .call(tokenIn, transferTemplate, { patches: [{ offset: 36, reg: 0 }] })
        .call(pool, swapTemplate, { patches: [{ offset: 4, reg: 0 }] })
        .bytes(),
    );
  };

  const legacyRunner = new StateStreamLocalR2Runner({
    mode: "on",
    r3aMode: "on",
    hotEngineMode: "legacy",
    maxThreads: threads,
    enableBackgroundLearner: false,
  });
  const binRunner = new StateStreamLocalR2Runner({
    mode: "on",
    r3aMode: "on",
    hotEngineMode: "phase1-bin",
    maxThreads: threads,
    enableBackgroundLearner: false,
  });

  const v4BundleId = legacyRunner.registerCodeBundle(v4Code);
  const ownerBundleId = legacyRunner.registerCodeBundle(ownerProbeCode);
  const recorderBundleId = legacyRunner.registerCodeBundle(batchRecorderCode);
  binRunner.registerCodeBundle(v4Code);
  binRunner.registerCodeBundle(ownerProbeCode);
  binRunner.registerCodeBundle(batchRecorderCode);

  const envelopes = pools.map((p, idx) => {
    const compiled = compileStartupPrefix(
      {
        amount: 10n ** 17n,
        legs: [{ tokenIn: ADDR.WETH, tokenOut: TOKEN_OUT, program: buildSwapProgramForPool(ADDR.WETH, p) }],
      },
      EXECUTOR,
    );
    const item = buildStartupBatchItem(compiled, true);
    assert.ok(item !== null, "buildStartupBatchItem failed");
    const batchCalldata = encodeStartupBatchCalldata([item], STARTUP_BATCH_ITEM_GAS_CAP);
    return {
      id: `edge-${idx}`,
      stateOverrides: [{ address: compiled.recorder, balance: "0x0", nonce: 0, codeBundleId: recorderBundleId }],
      calls: [
        {
          from: OWNER,
          to: OWNER,
          data: batchCalldata,
          value: "0x0",
          gasLimit: 4_000_000,
          gasPrice: 1_000_000_000,
        },
      ],
    };
  });

  // 3 R3a cycles × 6 coarse probe amounts = 18 trials/frame (bare dynamic script, NO 0x17!)
  const coarseAmounts = [
    "0x38d7ea4c68000", // 0.001 WETH
    "0x2386f26fc10000", // 0.01 WETH
    "0x16345785d8a0000", // 0.1 WETH
    "0xde0b6b3a7640000", // 1 WETH
    "0x4563918244f40000", // 5 WETH
    "0x8ac7230489e80000", // 10 WETH
  ];
  const r3aCycles = r3aExecs.map((ex, i) => ({
    id: `r3a-cycle-${i}`,
    profitToken: ADDR.WETH,
    executor: ex,
    owner: OWNER,
    templateCalldataHex: `0xdeadbeef${"00".repeat(32)}`,
    patchOffsets16: [20],
    amountsHex: coarseAmounts,
    preBalanceSlot: erc20Slot(ex),
    gasLimit: 1_500_000,
  }));

  const baseSharedOverrides = [
    { address: OWNER, balance: "0x21e19e0c9bab2400000", codeBundleId: ownerBundleId },
    { address: EXECUTOR, codeBundleId: v4BundleId },
  ];

  // Wire byte tracker (measures actual legacy JSON vs phase1-bin request bytes per frame)
  const wireTracker = new StreamFrameDiffTracker();
  const legacyReqBytes = [];
  const binReqBytes = [];

  const r2LegacyMs = [];
  const r2BinMs = [];
  const r2LegacyRustMs = [];
  const r2BinRustMs = [];
  const r3aBatchLegacyMs = [];
  const r3aBatchBinMs = [];
  const r3aBatchLegacyRustMs = [];
  const r3aBatchBinRustMs = [];
  const r3aEnvLegacyMs = [];
  const r3aEnvBinMs = [];

  let activeBlockHash = "";
  let blockTransitions = 0;
  let totalR2ProbesChecked = 0;
  let totalR3aTrialsChecked = 0;
  let totalR3aSkipEnvelopesChecked = 0;
  let dynamicQuoteChangesObserved = 0;
  const prevReturnDataByEdge = new Map();

  try {
    for (let fIdx = 0; fIdx < frames.length; fIdx++) {
      const f = frames[fIdx];
      const header = {
        number: f.parentBlock,
        hash: f.parentBlockHash,
        parentHash: wordHex(BigInt(Math.max(0, f.parentBlock - 1))),
        timestamp: f.parentTimestampSec,
        gasLimit: 36_000_000n,
        baseFeePerGas: 1_000_000_000n,
      };
      const targetEnv = {
        number: header.number + 1,
        timestamp: header.timestamp + 12,
        gasLimit: Number(header.gasLimit),
        baseFeePerGas: Number(header.baseFeePerGas),
        feeRecipient: f.feeRecipient,
        excessBlobGas: 0,
      };

      if (f.parentBlockHash !== activeBlockHash) {
        activeBlockHash = f.parentBlockHash;
        blockTransitions++;
        wireTracker.resetAll();
        await legacyRunner.setBlock({
          header,
          feeRecipient: f.feeRecipient,
          baseAccounts,
          baseStorage,
          triggerPrewarm: false,
        });
        await binRunner.setBlock({
          header,
          feeRecipient: f.feeRecipient,
          baseAccounts,
          baseStorage,
          triggerPrewarm: false,
        });
      }

      // Compute exact wire payload sizes for reporting
      const mergedShared = [...baseSharedOverrides];
      for (const [addr, slotMap] of Object.entries(f.mergedStateDiff)) {
        const pairs = Object.entries(slotMap);
        if (pairs.length > 0) mergedShared.push({ address: addr, stateDiff: pairs });
      }
      const legJsonStr = JSON.stringify({
        chainId: 1,
        parentHash: header.hash,
        targetEnv,
        requiredCodeBundleIds: [v4BundleId, ownerBundleId, recorderBundleId],
        sharedStateOverrides: mergedShared,
        maxThreads: threads,
        learnOnMiss: false,
        envelopes,
      });
      legacyReqBytes.push(Buffer.byteLength(legJsonStr, "utf8"));
      const wirePrep = wireTracker.prepare(1, header.hash, mergedShared);
      const binBufSample = encodeRunR2RequestBin({
        chainId: 1,
        parentHash: header.hash,
        targetEnv,
        sessionId: 1,
        frameSeq: fIdx + 1,
        isFrameDiff: wirePrep.isDiff,
        resetSession: !wirePrep.isDiff,
        maxThreads: threads,
        requiredCodeBundleIds: [v4BundleId, ownerBundleId, recorderBundleId],
        ...(wirePrep.isDiff ? { frameDiff: wirePrep.diff } : { sharedStateOverrides: mergedShared }),
        envelopes,
        resolveProbeTemplateId: (i) => i + 1,
      });
      wirePrep.commit();
      binReqBytes.push(binBufSample.length);

      // 1) R2 Probing (50 BotVM v4 envelopes) — Legacy vs Phase1-Bin
      const tR2Leg0 = performance.now();
      const legR2 = await legacyRunner.runEnvelopes({
        header,
        targetEnv,
        requiredCodeBundleIds: [v4BundleId, ownerBundleId, recorderBundleId],
        sharedStateOverrides: baseSharedOverrides,
        extraStateDiffOverrides: f.mergedStateDiff,
        envelopes,
      });
      const dtR2Leg = performance.now() - tR2Leg0;

      const tR2Bin0 = performance.now();
      const binR2 = await binRunner.runEnvelopes({
        header,
        targetEnv,
        requiredCodeBundleIds: [v4BundleId, ownerBundleId, recorderBundleId],
        sharedStateOverrides: baseSharedOverrides,
        extraStateDiffOverrides: f.mergedStateDiff,
        envelopes,
      });
      const dtR2Bin = performance.now() - tR2Bin0;

      assert.equal(legR2.kind, "executed", `frame ${fIdx}: legacy R2 failed (${legR2.reason})`);
      assert.equal(binR2.kind, "executed", `frame ${fIdx}: phase1-bin R2 failed (${binR2.reason})`);
      assert.equal(binR2.outcomes.length, legR2.outcomes.length, `frame ${fIdx}: R2 length mismatch`);
      for (let i = 0; i < legR2.outcomes.length; i++) {
        assert.deepEqual(
          binR2.outcomes[i],
          legR2.outcomes[i],
          `frame ${fIdx} edge ${i}: R2 BIT-EXACT PARITY FAILURE`,
        );
        assert.equal(binR2.outcomes[i].ok, true, `frame ${fIdx} edge ${i}: expected ok`);
        const rd = binR2.outcomes[i].calls[0].returnData;
        const prevRd = prevReturnDataByEdge.get(i);
        if (prevRd !== undefined && prevRd !== rd) dynamicQuoteChangesObserved++;
        prevReturnDataByEdge.set(i, rd);
        totalR2ProbesChecked++;
      }

      // 2) R3a Bare-Script Parametric Sizing (3 cycles × 6 coarse amounts = 18 trials)
      const tR3aLeg0 = performance.now();
      const legR3a = await legacyRunner.runR3aLocalBatch({
        header,
        targetEnv,
        extraStateDiffOverrides: f.mergedStateDiff,
        cycles: r3aCycles,
      });
      const dtR3aLeg = performance.now() - tR3aLeg0;

      const tR3aBin0 = performance.now();
      const binR3a = await binRunner.runR3aLocalBatch({
        header,
        targetEnv,
        extraStateDiffOverrides: f.mergedStateDiff,
        cycles: r3aCycles,
      });
      const dtR3aBin = performance.now() - tR3aBin0;

      assert.equal(legR3a.kind, "executed", `frame ${fIdx}: legacy R3a batch failed`);
      assert.equal(binR3a.kind, "executed", `frame ${fIdx}: phase1-bin R3a batch failed`);
      assert.equal(binR3a.ok, legR3a.ok);
      assert.deepEqual(binR3a.cycles, legR3a.cycles, `frame ${fIdx}: R3a batch BIT-EXACT PARITY FAILURE`);
      for (const cyc of binR3a.cycles) {
        assert.equal(cyc.ok, true);
        totalR3aTrialsChecked += cyc.trials.length;
      }

      // 3) R3a skipWitness Envelopes (3 single-EVM envelopes matching C1 SolverBatchProbe path)
      const r3aEnvs = envelopes.slice(0, 3);
      const tSkipLeg0 = performance.now();
      const legSkip = await legacyRunner.runEnvelopes({
        header,
        targetEnv,
        requiredCodeBundleIds: [v4BundleId, ownerBundleId, recorderBundleId],
        sharedStateOverrides: baseSharedOverrides,
        extraStateDiffOverrides: f.mergedStateDiff,
        envelopes: r3aEnvs,
        skipWitness: true,
      });
      const dtSkipLeg = performance.now() - tSkipLeg0;

      const tSkipBin0 = performance.now();
      const binSkip = await binRunner.runEnvelopes({
        header,
        targetEnv,
        requiredCodeBundleIds: [v4BundleId, ownerBundleId, recorderBundleId],
        sharedStateOverrides: baseSharedOverrides,
        extraStateDiffOverrides: f.mergedStateDiff,
        envelopes: r3aEnvs,
        skipWitness: true,
      });
      const dtSkipBin = performance.now() - tSkipBin0;

      assert.equal(legSkip.kind, "executed");
      assert.equal(binSkip.kind, "executed");
      assert.deepEqual(binSkip.outcomes, legSkip.outcomes, `frame ${fIdx}: R3a skipWitness BIT-EXACT PARITY FAILURE`);
      totalR3aSkipEnvelopesChecked += binSkip.outcomes.length;

      // Record steady-state latencies (skip first frame warmup for JIT stability)
      if (fIdx >= 1) {
        r2LegacyMs.push(dtR2Leg);
        r2BinMs.push(dtR2Bin);
        r2LegacyRustMs.push(legR2.execMs);
        r2BinRustMs.push(binR2.execMs);
        r3aBatchLegacyMs.push(dtR3aLeg);
        r3aBatchBinMs.push(dtR3aBin);
        r3aBatchLegacyRustMs.push(legR3a.execMs);
        r3aBatchBinRustMs.push(binR3a.execMs);
        r3aEnvLegacyMs.push(dtSkipLeg);
        r3aEnvBinMs.push(dtSkipBin);
      }
    }

    const legWitness = legacyRunner.witnessStats();
    const binWitness = binRunner.witnessStats();
    const dfsBench = await runOverlayDfsParityBench(BackrunOverlayGraph, deriveEdgeTaxonomy, nativeAddon, frames.length);

    const combinedLegacyMs = r2LegacyMs.map((v, i) => v + r3aBatchLegacyMs[i]);
    const combinedBinMs = r2BinMs.map((v, i) => v + r3aBatchBinMs[i]);

    const summary = {
      source,
      frames: frames.length,
      blocks: blockTransitions,
      pools: poolCount,
      threads,
      parity: {
        bitExact: true,
        r2ProbesChecked: totalR2ProbesChecked,
        r3aBatchTrialsChecked: totalR3aTrialsChecked,
        r3aSkipEnvelopesChecked: totalR3aSkipEnvelopesChecked,
        overlayDfsCyclesChecked: dfsBench.totalCyclesChecked,
        dynamicQuoteChangesObserved,
      },
      wireBytes: {
        legacyP50: percentile(legacyReqBytes, 50),
        legacyP95: percentile(legacyReqBytes, 95),
        binP50: percentile(binReqBytes, 50),
        binP95: percentile(binReqBytes, 95),
        reductionFactorP50: percentile(legacyReqBytes, 50) / Math.max(1, percentile(binReqBytes, 50)),
      },
      witness: {
        legacyHits: legWitness?.witnessHits ?? 0,
        legacyMisses: legWitness?.witnessMisses ?? 0,
        binHits: binWitness?.witnessHits ?? 0,
        binMisses: binWitness?.witnessMisses ?? 0,
        binSlotIncrementalHits: binWitness?.slotIncrementalHits ?? 0,
        binSlotInvalidations: binWitness?.slotInvalidations ?? 0,
      },
      r2Ms: {
        legacyP50: percentile(r2LegacyMs, 50),
        legacyP95: percentile(r2LegacyMs, 95),
        legacyMean: mean(r2LegacyMs),
        legacyRustP50: percentile(r2LegacyRustMs, 50),
        binP50: percentile(r2BinMs, 50),
        binP95: percentile(r2BinMs, 95),
        binMean: mean(r2BinMs),
        binRustP50: percentile(r2BinRustMs, 50),
        speedupP50: percentile(r2LegacyMs, 50) / Math.max(1e-6, percentile(r2BinMs, 50)),
        speedupP95: percentile(r2LegacyMs, 95) / Math.max(1e-6, percentile(r2BinMs, 95)),
      },
      r3aBatchMs: {
        legacyP50: percentile(r3aBatchLegacyMs, 50),
        legacyP95: percentile(r3aBatchLegacyMs, 95),
        legacyRustP50: percentile(r3aBatchLegacyRustMs, 50),
        binP50: percentile(r3aBatchBinMs, 50),
        binP95: percentile(r3aBatchBinMs, 95),
        binRustP50: percentile(r3aBatchBinRustMs, 50),
        speedupP50: percentile(r3aBatchLegacyMs, 50) / Math.max(1e-6, percentile(r3aBatchBinMs, 50)),
        speedupP95: percentile(r3aBatchLegacyMs, 95) / Math.max(1e-6, percentile(r3aBatchBinMs, 95)),
      },
      r3aSkipWitnessMs: {
        legacyP50: percentile(r3aEnvLegacyMs, 50),
        legacyP95: percentile(r3aEnvLegacyMs, 95),
        binP50: percentile(r3aEnvBinMs, 50),
        binP95: percentile(r3aEnvBinMs, 95),
        speedupP50: percentile(r3aEnvLegacyMs, 50) / Math.max(1e-6, percentile(r3aEnvBinMs, 50)),
        speedupP95: percentile(r3aEnvLegacyMs, 95) / Math.max(1e-6, percentile(r3aEnvBinMs, 95)),
      },
      combinedR2PlusR3aMs: {
        legacyP50: percentile(combinedLegacyMs, 50),
        legacyP95: percentile(combinedLegacyMs, 95),
        binP50: percentile(combinedBinMs, 50),
        binP95: percentile(combinedBinMs, 95),
        speedupP50: percentile(combinedLegacyMs, 50) / Math.max(1e-6, percentile(combinedBinMs, 50)),
        speedupP95: percentile(combinedLegacyMs, 95) / Math.max(1e-6, percentile(combinedBinMs, 95)),
      },
      overlayDfs: dfsBench,
    };

    if (values.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log("=== Phase 1 Old-vs-New Parity & Speedup Benchmark ===");
      console.log(`Source: ${summary.source}`);
      console.log(
        `Workload: ${summary.frames} frames across ${summary.blocks} blocks | ${summary.pools} BotVM v4 R2 pools | 3 R3a cycles x 6 coarse trials (bare script, no 0x17) | ${summary.threads} threads`,
      );
      console.log(
        `Parity: 100% BIT-EXACT PASS (R2=${summary.parity.r2ProbesChecked}, R3aBatch=${summary.parity.r3aBatchTrialsChecked}, R3aSkip=${summary.parity.r3aSkipEnvelopesChecked}, DFS=${summary.parity.overlayDfsCyclesChecked}, dynamicQuoteChanges=${summary.parity.dynamicQuoteChangesObserved})`,
      );
      console.log(
        `Wire Payload Bytes (R2 req): legacy p50=${summary.wireBytes.legacyP50}B p95=${summary.wireBytes.legacyP95}B | phase1-bin p50=${summary.wireBytes.binP50}B p95=${summary.wireBytes.binP95}B (${fmt(summary.wireBytes.reductionFactorP50, 1)}x smaller)`,
      );
      console.log(
        `Witness Telemetry (last block): bin hits=${summary.witness.binHits} (Tier-1 slotIncrementalHits=${summary.witness.binSlotIncrementalHits}, slotInvalidations=${summary.witness.binSlotInvalidations}) misses=${summary.witness.binMisses}`,
      );
      console.log(
        `R2 (50 probes):      legacy p50=${fmt(summary.r2Ms.legacyP50)}ms (rust=${fmt(summary.r2Ms.legacyRustP50)}ms) p95=${fmt(summary.r2Ms.legacyP95)}ms | phase1-bin p50=${fmt(summary.r2Ms.binP50)}ms (rust=${fmt(summary.r2Ms.binRustP50)}ms) p95=${fmt(summary.r2Ms.binP95)}ms | speedup p50=${fmt(summary.r2Ms.speedupP50, 2)}x p95=${fmt(summary.r2Ms.speedupP95, 2)}x`,
      );
      console.log(
        `R3a Batch (3x6):     legacy p50=${fmt(summary.r3aBatchMs.legacyP50)}ms (rust=${fmt(summary.r3aBatchMs.legacyRustP50)}ms) p95=${fmt(summary.r3aBatchMs.legacyP95)}ms | phase1-bin p50=${fmt(summary.r3aBatchMs.binP50)}ms (rust=${fmt(summary.r3aBatchMs.binRustP50)}ms) p95=${fmt(summary.r3aBatchMs.binP95)}ms | speedup p50=${fmt(summary.r3aBatchMs.speedupP50, 2)}x p95=${fmt(summary.r3aBatchMs.speedupP95, 2)}x`,
      );
      console.log(
        `R3a SkipWitness (3): legacy p50=${fmt(summary.r3aSkipWitnessMs.legacyP50)}ms p95=${fmt(summary.r3aSkipWitnessMs.legacyP95)}ms | phase1-bin p50=${fmt(summary.r3aSkipWitnessMs.binP50)}ms p95=${fmt(summary.r3aSkipWitnessMs.binP95)}ms | speedup p50=${fmt(summary.r3aSkipWitnessMs.speedupP50, 2)}x p95=${fmt(summary.r3aSkipWitnessMs.speedupP95, 2)}x`,
      );
      console.log(
        `Combined R2+R3a:     legacy p50=${fmt(summary.combinedR2PlusR3aMs.legacyP50)}ms p95=${fmt(summary.combinedR2PlusR3aMs.legacyP95)}ms | phase1-bin p50=${fmt(summary.combinedR2PlusR3aMs.binP50)}ms p95=${fmt(summary.combinedR2PlusR3aMs.binP95)}ms | speedup p50=${fmt(summary.combinedR2PlusR3aMs.speedupP50, 2)}x p95=${fmt(summary.combinedR2PlusR3aMs.speedupP95, 2)}x`,
      );
      console.log(
        `Overlay CSR DFS (${summary.overlayDfs.baseEdges} base edges, ${summary.overlayDfs.frames} frames): cold p50=${fmt(summary.overlayDfs.coldP50Ms)}ms p95=${fmt(summary.overlayDfs.coldP95Ms)}ms | warm incremental p50=${fmt(summary.overlayDfs.warmP50Ms)}ms p95=${fmt(summary.overlayDfs.warmP95Ms)}ms | speedup p50=${fmt(summary.overlayDfs.speedupP50, 2)}x p95=${fmt(summary.overlayDfs.speedupP95, 2)}x`,
      );
    }
  } finally {
    await legacyRunner.close();
    await binRunner.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
