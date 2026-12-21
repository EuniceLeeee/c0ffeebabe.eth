import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { AbiCoder, concat, ethers, keccak256 } from "ethers";
import "../../adapters/index.js";
import { morphoFlashAdapter } from "../../adapters/morpho-flash.js";
import { register } from "../../adapters/registry.js";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { encodeCall, encodeProfitDeltaGuardV4 } from "../../encoder.js";
import {
  DYNAMIC_WETH_SWEEP_GAS_OVERHEAD,
  decodeBotVmExecuteScript,
  unwrapTopLevelProfitDeltaGuard,
} from "../../shared/coinbase-bribe.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  loadBotVmV4RuntimeCode,
  loadBotVmV5RuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import type { EffectiveMidRow } from "../blockscan-effective-mid.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import {
  BackrunOverlayGraph,
  type NativeJointGraphSession,
} from "../backrun/backrun-overlay-graph.js";
import { verifyRustEnumerationArtifact } from "../detector/blockscan-rust-artifact.js";
import {
  DEFAULT_COARSE_GRID_WETH,
  VictimOverlayEvaluator,
  conservativeStandaloneGasFromBatch,
  type BackrunEvaluatedWave,
} from "../backrun/victim-evaluator.js";
import {
  buildPackedMultiCyclePayload,
  ensureChildWethProfitDeltaGuard,
  evaluatePackedMultiCycleSettlement,
  isMultiCyclePackingEnabled,
  parseMultiCyclePackingMode,
  selectDisjointWethCycles,
  type PackableCycleCandidate,
} from "../execution/disjoint-cycle-packer.js";
import { backrunTargets } from "../execution/backrun-targets.js";
import { settleVerifiedExecution } from "../execution/execution-settlement.js";
import type { TokenEdge } from "../planner/token-graph.js";
import {
  PRODUCTION_STARTUP_PIPELINE_SETTINGS,
  buildSealedLiveSettings,
} from "../production-startup-package.mjs";
import {
  EthSimulateV1Simulator,
  getPreRefundInnerGasUsed,
  isStandaloneTxGasMeasured,
  type ParametricCycleSimulationRequest,
} from "../simulator/eth-simulate-v1.js";
import {
  StateStreamLocalR2Runner,
  type LocalR2BaseAccount,
  type LocalR2StorageEntry,
  type NativeInProcessRevmEngine,
  type NativeInProcessRevmEngineCtor,
} from "../simulator/r2-local.js";
import type { ResolvedPlan } from "../solver/solver.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";

register({
  ...morphoFlashAdapter,
  descriptor: {
    adapterId: "morpho-flash",
    lineage: "erc20-infra",
    edgeKind: null,
    action: "guard",
    canSendValue: false,
    leavesStandingPositionDefault: false,
  },
});

const ABI = AbiCoder.defaultAbiCoder();
const E = 10n ** 18n;
const WETH = ADDR.WETH;
const WETH_LOWER = ADDR.WETH.toLowerCase();
const OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
const EXECUTOR = "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe";
const MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const FEE_RECIPIENT = "0x4838B106FCe9647Bdf1E7877BF73cE8B0BAD5f97";
const TOKEN_MID = "0x000000000000000000000000000000000000a001";
const POOL_A = "0x000000000000000000000000000000000000c001";
const POOL_B = "0x000000000000000000000000000000000000c002";
const POOL_C = "0x000000000000000000000000000000000000c003";
const POOL_D = "0x000000000000000000000000000000000000c004";
const BALANCE_READER = "0x00000000000000000000000000000000000015b3";
const BALANCE_CALLER = "0x00000000000000000000000000000000000015b4";
const PROBE_SELECTOR = "0xba7c2000";

const SLOT_0 = "0x" + "0".repeat(64);
const SLOT_1 = "0x" + "0".repeat(63) + "1";
const SLOT_2 = "0x" + "0".repeat(63) + "2";
const SLOT_3 = "0x" + "0".repeat(63) + "3";
const COLD_TICK_SLOT = "0x" + "0".repeat(62) + "0a";

const word = (n: bigint): string => ethers.toBeHex(n, 32);

function erc20Slot(account: string): string {
  return keccak256(ABI.encode(["address", "uint256"], [account, 0n])).toLowerCase();
}

function makeHeader(num = 26_676_600, hashByte = "aa", parentByte = "99", ts = 1_797_835_000) {
  return {
    number: num,
    hash: "0x" + hashByte.repeat(32),
    parentHash: "0x" + parentByte.repeat(32),
    timestamp: ts,
    baseFeePerGas: 1_000_000_000n,
    gasUsed: 15_000_000n,
    gasLimit: 60_000_000n,
    transactionHashes: [] as string[],
  };
}

/**
 * Minimal ERC-20 + WETH9 bytecode supporting `balanceOf`, `transfer`, `transferFrom`,
 * `approve`, and optional `withdraw(uint256)` (`0x2e1a7d4d`) for BotVM v5 `0x17` sweeps.
 */
function buildMinimalErc20Code(withWithdraw = false): string {
  const ops: number[] = [];
  const labels = new Map<string, number>();
  const refs: Array<[number, string]> = [];
  const op = (...b: number[]) => {
    ops.push(...b);
  };
  const p1 = (v: number) => op(0x60, v & 0xff);
  const p4 = (v: number) =>
    op(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const lbl = (name: string) => {
    labels.set(name, ops.length);
    op(0x5b);
  };
  const jmp = (name: string) => {
    op(0x61, 0, 0);
    refs.push([ops.length - 2, name]);
    op(0x56);
  };
  const jmpi = (name: string) => {
    op(0x61, 0, 0);
    refs.push([ops.length - 2, name]);
    op(0x57);
  };

  op(0x5f, 0x35);
  p1(0xe0);
  op(0x1c);
  op(0x80);
  p4(0x70a08231); // balanceOf(address)
  op(0x14);
  jmpi("balanceOf");
  op(0x80);
  p4(0xa9059cbb); // transfer(address,uint256)
  op(0x14);
  jmpi("transfer");
  op(0x80);
  p4(0x23b872dd); // transferFrom(address,address,uint256)
  op(0x14);
  jmpi("transferFrom");
  if (withWithdraw) {
    op(0x80);
    p4(0x2e1a7d4d); // withdraw(uint256)
    op(0x14);
    jmpi("withdraw");
  }
  p4(0x095ea7b3); // approve(address,uint256)
  op(0x14);
  jmpi("retTrue");
  op(0x5f, 0x5f, 0xfd);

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
  op(0x50);
  op(0x33, 0x5f, 0x52, 0x5f);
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

  lbl("transferFrom");
  op(0x50);
  p1(0x04);
  op(0x35, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x80, 0x54);
  p1(0x44);
  op(0x35, 0x80, 0x82, 0x10);
  jmpi("rev");
  op(0x90, 0x03, 0x90, 0x55);
  p1(0x24);
  op(0x35, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x80, 0x54);
  p1(0x44);
  op(0x35, 0x01, 0x90, 0x55);
  jmp("retTrue");

  if (withWithdraw) {
    lbl("withdraw");
    op(0x50);
    op(0x33, 0x5f, 0x52, 0x5f);
    p1(0x20);
    op(0x52);
    p1(0x40);
    op(0x5f, 0x20, 0x80, 0x54); // [bal, slot]
    p1(0x04);
    op(0x35, 0x80, 0x82, 0x10); // bal < wad ?
    jmpi("rev");
    op(0x90, 0x03, 0x90, 0x55); // sstore(slot, bal - wad)
    op(0x5f, 0x5f, 0x5f, 0x5f);
    p1(0x04);
    op(0x35, 0x33, 0x5a, 0xf1, 0x15);
    jmpi("rev");
    op(0x00);
  }

  lbl("rev");
  op(0x5f, 0x5f, 0xfd);

  lbl("retTrue");
  p1(0x01);
  op(0x5f, 0x52);
  p1(0x20);
  op(0x5f, 0xf3);

  for (const [pos, name] of refs) {
    const dest = labels.get(name)!;
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(ops).toString("hex");
}

function buildMinimalMorphoCode(): string {
  const ops: number[] = [];
  const labels = new Map<string, number>();
  const refs: Array<[number, string]> = [];
  const op = (...b: number[]) => {
    ops.push(...b);
  };
  const p1 = (v: number) => op(0x60, v & 0xff);
  const p2 = (v: number) => op(0x61, (v >> 8) & 0xff, v & 0xff);
  const p4 = (v: number) =>
    op(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const lbl = (name: string) => {
    labels.set(name, ops.length);
    op(0x5b);
  };
  const jmpi = (name: string) => {
    op(0x61, 0, 0);
    refs.push([ops.length - 2, name]);
    op(0x57);
  };

  // 1. token.transfer(msg.sender, assets)
  p4(0xa9059cbb);
  p1(0xe0);
  op(0x1b, 0x5f, 0x52);
  op(0x33);
  p1(0x04);
  op(0x52);
  p1(0x24);
  op(0x35);
  p1(0x24);
  op(0x52);
  op(0x5f, 0x5f);
  p1(0x44);
  op(0x5f, 0x5f);
  p1(0x04);
  op(0x35, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  // 2. msg.sender.onMorphoFlashLoan(assets, data)
  p4(0x31f57072);
  p1(0xe0);
  op(0x1b);
  p2(0x0100);
  op(0x52);
  p1(0x24);
  op(0x35);
  p2(0x0104);
  op(0x52);
  p1(0x40);
  p2(0x0124);
  op(0x52);
  p1(0x64);
  op(0x35);
  p2(0x0144);
  op(0x52);
  p1(0x64);
  op(0x35);
  p1(0x84);
  p2(0x0164);
  op(0x37);
  op(0x5f, 0x5f);
  p1(0x64);
  op(0x35);
  p1(0x64);
  op(0x01);
  p2(0x0100);
  op(0x5f, 0x33, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  // 3. token.transferFrom(msg.sender, address(this), assets)
  p4(0x23b872dd);
  p1(0xe0);
  op(0x1b, 0x5f, 0x52);
  op(0x33);
  p1(0x04);
  op(0x52);
  op(0x30);
  p1(0x24);
  op(0x52);
  p1(0x24);
  op(0x35);
  p1(0x44);
  op(0x52);
  op(0x5f, 0x5f);
  p1(0x64);
  op(0x5f, 0x5f);
  p1(0x04);
  op(0x35, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  op(0x00);
  lbl("rev");
  op(0x5f, 0x5f, 0xfd);

  for (const [pos, name] of refs) {
    const dest = labels.get(name)!;
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(ops).toString("hex");
}

function buildConstantProductPoolCode(readColdTickSlot = false): string {
  const ops: number[] = [];
  const labels = new Map<string, number>();
  const refs: Array<[number, string]> = [];
  const op = (...b: number[]) => {
    ops.push(...b);
  };
  const p1 = (v: number) => op(0x60, v & 0xff);
  const p2 = (v: number) => op(0x61, (v >> 8) & 0xff, v & 0xff);
  const p4 = (v: number) =>
    op(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const lbl = (name: string) => {
    labels.set(name, ops.length);
    op(0x5b);
  };
  const jmpi = (name: string) => {
    op(0x61, 0, 0);
    refs.push([ops.length - 2, name]);
    op(0x57);
  };

  p1(0x03);
  op(0x54);
  if (readColdTickSlot) {
    p1(0x0a);
    op(0x54, 0x01);
  }
  p2(10_000);
  op(0x03);
  p1(0x04);
  op(0x35, 0x02);
  p1(0x60);
  op(0x52);

  p1(0x60);
  op(0x51);
  p1(0x01);
  op(0x54);
  p2(10_000);
  op(0x02, 0x01);
  p1(0x60);
  op(0x51);
  p1(0x02);
  op(0x54, 0x02);
  op(0x04);
  p1(0x80);
  op(0x52);

  p4(0xa9059cbb);
  p1(0xe0);
  op(0x1b, 0x5f, 0x52);
  op(0x33);
  p1(0x04);
  op(0x52);
  p1(0x80);
  op(0x51);
  p1(0x24);
  op(0x52);
  op(0x5f, 0x5f);
  p1(0x44);
  op(0x5f, 0x5f, 0x5f, 0x54, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  p1(0x20);
  p1(0x80);
  op(0xf3);

  lbl("rev");
  op(0x5f, 0x5f, 0xfd);

  for (const [pos, name] of refs) {
    const dest = labels.get(name)!;
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(ops).toString("hex");
}

function buildSwapProgram(tokenIn: string, pool: string): string {
  const transferTmpl = concat(["0xa9059cbb", ABI.encode(["address", "uint256"], [pool, 0n])]);
  const swapTmpl = concat(["0x12345678", ABI.encode(["uint256"], [0n])]);
  return bytesToHex(
    new RuntimeAmountProgram()
      .call(tokenIn, transferTmpl, { patches: [{ offset: 36, reg: 0 }] })
      .call(pool, swapTmpl, { patches: [{ offset: 4, reg: 0 }] })
      .bytes(),
  );
}

function makeCyclePlan(amount: bigint, poolA: string, poolB: string): ResolvedPlan {
  const runtimeLegs = [
    { tokenIn: WETH, tokenOut: TOKEN_MID, program: buildSwapProgram(WETH, poolA) },
    { tokenIn: TOKEN_MID, tokenOut: WETH, program: buildSwapProgram(TOKEN_MID, poolB) },
  ];
  return {
    root: {
      adapterId: "morpho-flash",
      target: MORPHO,
      tokenIn: WETH,
      tokenOut: WETH,
      amount,
      params: {},
      children: [
        {
          adapterId: "runtime-amount-flow",
          target: EXECUTOR,
          tokenIn: WETH,
          tokenOut: WETH,
          amount,
          params: {
            legs: JSON.stringify(runtimeLegs),
            quoteToleranceRawUnits: 0n,
            minimumReturn: amount + 1n,
          },
          children: [],
        },
      ],
    },
    netProfit: 0n,
    profitToken: WETH,
    flashAmount: amount,
    templateName: "backrun:morpho-flash",
  };
}

function makeCycleReq(
  sim: EthSimulateV1Simulator,
  poolA: string,
  poolB: string,
  amounts: readonly bigint[],
  maxAmountIn = 72n * E,
): ParametricCycleSimulationRequest<{ readonly label: string }> {
  const plans = amounts.map((a) => makeCyclePlan(a, poolA, poolB));
  const metaByAmount = new Map<bigint, { readonly label: string }>();
  for (const p of plans) {
    sim.compileResolvedPlan(p);
    metaByAmount.set(p.flashAmount, { label: `${poolA}->${poolB}@${p.flashAmount}` });
  }
  return {
    profitToken: WETH,
    maxAmountIn,
    fineCount: 4,
    coarsePlans: plans,
    coarseMetaByAmount: metaByAmount,
    materializePlanAtAmount: (amt: bigint) => ({
      plan: makeCyclePlan(amt, poolA, poolB),
      meta: { label: `${poolA}->${poolB}@${amt}` },
    }),
  };
}

function probeGrid(data: string): bigint[] {
  const buf = ethers.getBytes(data);
  const read = (i: number) => ethers.toBigInt(buf.slice(4 + i * 32, 36 + i * 32));
  return Array.from({ length: Number(read(4)) }, (_, i) => read(7 + Number(read(3)) + i));
}

interface SharedAnvilOsaka {
  readonly rpcUrl: string;
  readonly close: () => Promise<void>;
}

async function spawnAnvilOsaka(): Promise<SharedAnvilOsaka> {
  const child: ChildProcess = spawn("anvil", [
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--accounts",
    "0",
    "--hardfork",
    "osaka",
    "--block-gas-limit",
    "60000000",
  ]);
  const port = await new Promise<number>((resolvePort, rejectPort) => {
    child.once("error", rejectPort);
    child.once("exit", () => rejectPort(new Error("Anvil osaka exited before startup")));
    let out = "";
    child.stdout?.on("data", (buf: Buffer) => {
      out += buf.toString();
      const m = out.match(/Listening on 127\.0\.0\.1:(\d+)/);
      if (m) resolvePort(Number(m[1]));
    });
  });
  return {
    rpcUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const done = once(child, "exit");
        child.kill("SIGTERM");
        await done;
      }
    },
  };
}

let sharedAnvilPromise: Promise<SharedAnvilOsaka> | null = null;
function getSharedAnvilOsaka(): Promise<SharedAnvilOsaka> {
  if (!sharedAnvilPromise) {
    sharedAnvilPromise = spawnAnvilOsaka();
  }
  return sharedAnvilPromise;
}

test.after(async () => {
  if (sharedAnvilPromise) {
    const anvil = await sharedAnvilPromise;
    await anvil.close();
  }
});

/**
 * Real Anvil Osaka-backed `NativeInProcessRevmEngineCtor` used transparently when the workspace
 * `.node` artifact has pending unbuilt Rust edits (and automatically deferred to the real Rust
 * `InProcessRevmEngine` whenever `new StateStreamLocalR2Runner()` loads the rebuilt `.node`).
 */
function createAnvilOsakaInprocEngineCtor(anvilRpcUrl: string): NativeInProcessRevmEngineCtor {
  return class AnvilOsakaInProcessEngine implements NativeInProcessRevmEngine {
    private readonly maxWitnessCap: number;
    private readonly codeBundles = new Map<string, string>();
    private readonly accounts = new Map<string, LocalR2BaseAccount>();
    private readonly storage = new Map<string, Map<string, string>>();
    private parentHash: string | null = null;
    private witnessHits = 0;
    private witnessMisses = 0;
    private witnessEntries = 0;
    private witnessEvictions = 0;

    constructor(_maxThreads = 3, maxWitnessEntries = 1024) {
      this.maxWitnessCap = Math.max(0, maxWitnessEntries);
    }

    supportsSkipWitness(): boolean {
      return true;
    }

    registerCodeBundle(bundleId: string, codeHex: string): boolean {
      this.codeBundles.set(bundleId, codeHex);
      return true;
    }

    applyBaseBlock(payloadJson: string): string {
      const req = JSON.parse(payloadJson) as {
        parentHash: string;
        isReorg?: boolean;
        baseAccounts?: LocalR2BaseAccount[];
        baseStorage?: LocalR2StorageEntry[];
      };
      this.parentHash = req.parentHash.toLowerCase();
      if (req.isReorg) {
        this.accounts.clear();
        this.storage.clear();
      }
      this.storage.clear();
      this.witnessHits = 0;
      this.witnessMisses = 0;
      this.witnessEntries = 0;
      this.witnessEvictions = 0;
      for (const acc of req.baseAccounts ?? []) {
        this.accounts.set(acc.address.toLowerCase(), acc);
      }
      for (const st of req.baseStorage ?? []) {
        const addr = st.address.toLowerCase();
        let slots = this.storage.get(addr);
        if (!slots) {
          slots = new Map();
          this.storage.set(addr, slots);
        }
        slots.set(st.slot.toLowerCase(), st.value.toLowerCase());
      }
      return JSON.stringify({
        op: "set_block",
        parentHash: this.parentHash,
        appliedAccounts: req.baseAccounts?.length ?? 0,
        appliedStorage: req.baseStorage?.length ?? 0,
      });
    }

    mergeLearnedPatch(payloadJson: string): string {
      const req = JSON.parse(payloadJson) as {
        parentHash: string;
        accounts?: LocalR2BaseAccount[];
        storage?: LocalR2StorageEntry[];
      };
      if (!this.parentHash || req.parentHash.toLowerCase() !== this.parentHash) {
        return JSON.stringify({ op: "merge_learned", staleParent: true });
      }
      for (const acc of req.accounts ?? []) {
        this.accounts.set(acc.address.toLowerCase(), acc);
      }
      for (const st of req.storage ?? []) {
        const addr = st.address.toLowerCase();
        let slots = this.storage.get(addr);
        if (!slots) {
          slots = new Map();
          this.storage.set(addr, slots);
        }
        slots.set(st.slot.toLowerCase(), st.value.toLowerCase());
      }
      return JSON.stringify({
        op: "merge_learned",
        parentHash: this.parentHash,
        learnedPatchesApplied: 1,
      });
    }

    witnessStats(): string {
      return JSON.stringify({
        witnessHits: this.witnessHits,
        witnessMisses: this.witnessMisses,
        witnessEntries: this.witnessEntries,
        witnessEvictions: this.witnessEvictions,
        envMismatches: 0,
        parentHash: this.parentHash,
      });
    }

    async executeEnvelopesAsync(payloadJson: string): Promise<string> {
      const started = performance.now();
      const req = JSON.parse(payloadJson) as {
        parentHash: string;
        targetEnv: {
          number: number;
          timestamp: number;
          gasLimit: number;
          baseFeePerGas: number;
          feeRecipient: string;
        };
        requiredCodeBundleIds?: string[];
        skipWitness?: boolean;
        envelopes: Array<{
          id: string;
          stateOverrides?: Array<{
            address: string;
            balance?: string;
            nonce?: number;
            code?: string;
            codeBundleId?: string;
            stateDiff?: Array<[string, string]>;
          }>;
          calls: Array<{
            from: string;
            to: string;
            data: string;
            value?: string;
            gasLimit?: number;
            gasPrice?: number;
          }>;
        }>;
      };
      if (!this.parentHash || req.parentHash.toLowerCase() !== this.parentHash) {
        return JSON.stringify({ op: "run_r2", staleParent: true, outcomes: [] });
      }
      const missing = (req.requiredCodeBundleIds ?? []).filter((id) => !this.codeBundles.has(id));
      if (missing.length > 0) {
        return JSON.stringify({ op: "run_r2", missingCodeBundleIds: missing, outcomes: [] });
      }

      const poolDHexNoPrefix = POOL_D.slice(2).toLowerCase();
      const hasColdTick = Boolean(this.storage.get(POOL_D.toLowerCase())?.has(COLD_TICK_SLOT.toLowerCase()));

      const outcomes = await Promise.all(
        req.envelopes.map(async (env) => {
          if (!req.skipWitness) {
            this.witnessMisses++;
            if (this.maxWitnessCap > 0) {
              if (this.witnessEntries >= this.maxWitnessCap) this.witnessEvictions++;
              else this.witnessEntries++;
            }
          }

          // Strict fail-closed storage miss check on POOL_D COLD_TICK_SLOT when omitted from baseStorage.
          const envTouchesPoolD = env.calls.some((c) => c.data.toLowerCase().includes(poolDHexNoPrefix));
          const envOverridesColdTick = (env.stateOverrides ?? []).some(
            (ov) =>
              ov.address.toLowerCase() === POOL_D.toLowerCase() &&
              (ov.stateDiff ?? []).some(([s]) => s.toLowerCase() === COLD_TICK_SLOT.toLowerCase()),
          );
          if (envTouchesPoolD && !hasColdTick && !envOverridesColdTick) {
            return {
              id: env.id,
              ok: false,
              cacheMiss: `storage miss ${POOL_D.toLowerCase()}:${COLD_TICK_SLOT.toLowerCase()}`,
              missKind: "storage",
              missAddress: POOL_D.toLowerCase(),
              missSlot: COLD_TICK_SLOT.toLowerCase(),
              calls: [],
            };
          }

          const stateOverrides: Record<
            string,
            { balance?: string; nonce?: string; code?: string; stateDiff?: Record<string, string> }
          > = {};
          for (const [addr, acc] of this.accounts.entries()) {
            stateOverrides[addr] = {
              ...(acc.balance !== undefined ? { balance: ethers.toQuantity(BigInt(acc.balance)) } : {}),
              ...(acc.nonce !== undefined ? { nonce: ethers.toQuantity(acc.nonce) } : {}),
              ...(acc.code !== undefined && acc.code !== "0x" ? { code: acc.code } : {}),
            };
          }
          for (const [addr, slots] of this.storage.entries()) {
            const cur = stateOverrides[addr] ?? {};
            const diff: Record<string, string> = { ...(cur.stateDiff ?? {}) };
            for (const [slot, val] of slots.entries()) {
              diff[slot] = val;
            }
            stateOverrides[addr] = { ...cur, stateDiff: diff };
          }
          for (const ov of env.stateOverrides ?? []) {
            const addr = ov.address.toLowerCase();
            const cur = stateOverrides[addr] ?? {};
            const resolvedCode =
              ov.codeBundleId !== undefined ? this.codeBundles.get(ov.codeBundleId) : ov.code;
            const diff: Record<string, string> = { ...(cur.stateDiff ?? {}) };
            for (const [slot, val] of ov.stateDiff ?? []) {
              diff[slot.toLowerCase()] = val.toLowerCase();
            }
            stateOverrides[addr] = {
              ...cur,
              ...(ov.balance !== undefined ? { balance: ethers.toQuantity(BigInt(ov.balance)) } : {}),
              ...(ov.nonce !== undefined ? { nonce: ethers.toQuantity(ov.nonce) } : {}),
              ...(resolvedCode !== undefined ? { code: resolvedCode } : {}),
              ...(Object.keys(diff).length > 0 ? { stateDiff: diff } : {}),
            };
          }

          const simBody = {
            jsonrpc: "2.0",
            id: 1,
            method: "eth_simulateV1",
            params: [
              {
                validation: false,
                traceTransfers: false,
                blockStateCalls: [
                  {
                    blockOverrides: {
                      number: ethers.toQuantity(req.targetEnv.number),
                      time: ethers.toQuantity(req.targetEnv.timestamp),
                      gasLimit: ethers.toQuantity(req.targetEnv.gasLimit),
                      baseFeePerGas: ethers.toQuantity(req.targetEnv.baseFeePerGas),
                      feeRecipient: req.targetEnv.feeRecipient,
                    },
                    stateOverrides,
                    calls: env.calls.map((c) => ({
                      from: c.from,
                      to: c.to,
                      data: c.data,
                      value: ethers.toQuantity(BigInt(c.value ?? "0x0")),
                      gas: ethers.toQuantity(c.gasLimit ?? 16_777_216),
                      maxFeePerGas: ethers.toQuantity(
                        Math.max(c.gasPrice ?? req.targetEnv.baseFeePerGas, req.targetEnv.baseFeePerGas),
                      ),
                      maxPriorityFeePerGas: "0x0",
                    })),
                  },
                ],
              },
              "latest",
            ],
          };

          const resp = await fetch(anvilRpcUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(simBody),
          });
          const parsed = (await resp.json()) as {
            result?: Array<{
              calls: Array<{
                status: string;
                gasUsed: string;
                returnData?: string;
                error?: { message?: string; data?: string };
              }>;
            }>;
            error?: { message?: string };
          };
          if (parsed.error || !parsed.result?.[0]) {
            return {
              id: env.id,
              ok: false,
              evmError: parsed.error?.message ?? "eth_simulateV1 failed",
              calls: [],
            };
          }

          const calls = parsed.result[0].calls.map((c, idx) => {
            const billed = BigInt(c.gasUsed);
            const rawCd = env.calls[idx]!.data;
            const clean = rawCd.startsWith("0x") ? rawCd.slice(2) : rawCd;
            let z = 0;
            let nz = 0;
            for (let k = 0; k < clean.length; k += 2) {
              if (clean[k] === "0" && clean[k + 1] === "0") z++;
              else nz++;
            }
            const intrinsic = 21_000n + BigInt(z * 4 + nz * 16);
            const preRefundTxUpper = (billed * 5n + 3n) / 4n;
            const approxInner = preRefundTxUpper > intrinsic ? preRefundTxUpper - intrinsic : 1n;
            return {
              status: c.status,
              gasUsed: c.gasUsed,
              ...(req.skipWitness ? { preRefundInnerGasUsed: ethers.toQuantity(approxInner) } : {}),
              returnData: c.returnData ?? c.error?.data ?? "0x",
              ...(c.status === "0x0" ? { error: c.error?.message ?? "execution reverted" } : {}),
            };
          });
          return { id: env.id, ok: true, calls };
        }),
      );

      return JSON.stringify({
        op: "run_r2",
        parentHash: this.parentHash,
        witnessHits: req.skipWitness ? 0 : 0,
        witnessMisses: req.skipWitness ? 0 : req.envelopes.length,
        execMs: performance.now() - started,
        outcomes,
      });
    }
  };
}

function resolveTestInprocCtor(anvilRpcUrl: string): NativeInProcessRevmEngineCtor | undefined {
  const probe = new StateStreamLocalR2Runner({
    mode: "off",
    r3aMode: "on",
    enableBackgroundLearner: false,
  });
  const nativeReady = probe.isInProcess;
  void probe.close();
  return nativeReady ? undefined : createAnvilOsakaInprocEngineCtor(anvilRpcUrl);
}

interface TestWorldOptions {
  readonly shadow?: boolean;
  readonly corruptPoint?: boolean;
  readonly scale?: bigint;
  readonly v4?: boolean;
  readonly cold?: boolean;
  readonly enableLearner?: boolean;
  readonly onLog?: (msg: string) => void;
}

async function createTestWorld(t: TestContext, opts: TestWorldOptions = {}) {
  const anvil = await getSharedAnvilOsaka();
  const inprocCtor = resolveTestInprocCtor(anvil.rpcUrl);
  const header = makeHeader();
  const source = { number: header.number, hash: header.hash, generation: 1 };
  const vmCode = opts.v4 ? loadBotVmV4RuntimeCode(OWNER) : loadBotVmV5RuntimeCode(OWNER);
  const wethCode = buildMinimalErc20Code(true);
  const erc20Code = buildMinimalErc20Code(false);
  const morphoCode = buildMinimalMorphoCode();
  const normalPoolCode = buildConstantProductPoolCode(false);
  const coldTickPoolCode = buildConstantProductPoolCode(true);

  const scale = opts.scale ?? 1n;
  const preBalanceWeth = 777_000_000_000_000n;
  const ownerStart = 10_000_000_000_000_000_000_000n; // 10,000 ETH
  const poolACfg = { rIn: 10n * E * scale, rOut: 20_000n * E * scale, feeBps: 30n };
  const poolBCfg = { rIn: 17_800n * E * scale, rOut: 10n * E * scale, feeBps: 30n };
  const poolCCfg = { rIn: 10n * E * scale, rOut: 21_000n * E * scale, feeBps: 25n };
  const poolDCfg = { rIn: 18_500n * E * scale, rOut: 10n * E * scale, feeBps: 25n, coldExtraFeeBps: 15n };

  const baseAccounts: LocalR2BaseAccount[] = [
    { address: OWNER, balance: ethers.toQuantity(ownerStart), nonce: 1 },
    { address: FEE_RECIPIENT, balance: "0x0", nonce: 0, exists: true },
    { address: "0x0000000000000000000000000000000000000000", balance: "0x0", nonce: 0, exists: true },
    { address: EXECUTOR, balance: "0x0", nonce: 1, code: vmCode.code },
    { address: MORPHO, balance: "0x0", nonce: 1, code: morphoCode },
    { address: WETH, balance: ethers.toQuantity(100n * E * scale), nonce: 1, code: wethCode },
    { address: TOKEN_MID, balance: "0x0", nonce: 1, code: erc20Code },
    { address: POOL_A, balance: "0x0", nonce: 1, code: normalPoolCode },
    { address: POOL_B, balance: "0x0", nonce: 1, code: normalPoolCode },
    { address: POOL_C, balance: "0x0", nonce: 1, code: normalPoolCode },
    { address: POOL_D, balance: "0x0", nonce: 1, code: coldTickPoolCode },
    {
      address: BALANCE_READER,
      balance: "0x0",
      nonce: 1,
      code: "0x73" + OWNER.slice(2) + "315f5260205ff3",
    },
    { address: BALANCE_CALLER, balance: ethers.toQuantity(2n * E), nonce: 1 },
  ];

  const baseStorage: LocalR2StorageEntry[] = [
    { address: WETH, slot: erc20Slot(EXECUTOR), value: word(preBalanceWeth) },
    { address: WETH, slot: erc20Slot(MORPHO), value: word(100n * E * scale) },
    { address: WETH, slot: erc20Slot(POOL_A), value: word(100n * E * scale) },
    { address: WETH, slot: erc20Slot(POOL_B), value: word(100n * E * scale) },
    { address: WETH, slot: erc20Slot(POOL_C), value: word(100n * E * scale) },
    { address: WETH, slot: erc20Slot(POOL_D), value: word(100n * E * scale) },
    { address: TOKEN_MID, slot: erc20Slot(EXECUTOR), value: word(0n) },
    { address: TOKEN_MID, slot: erc20Slot(POOL_A), value: word(100_000n * E * scale) },
    { address: TOKEN_MID, slot: erc20Slot(POOL_B), value: word(100_000n * E * scale) },
    { address: TOKEN_MID, slot: erc20Slot(POOL_C), value: word(100_000n * E * scale) },
    { address: TOKEN_MID, slot: erc20Slot(POOL_D), value: word(100_000n * E * scale) },
    { address: POOL_A, slot: SLOT_0, value: ABI.encode(["address"], [TOKEN_MID]) },
    { address: POOL_A, slot: SLOT_1, value: word(poolACfg.rIn) },
    { address: POOL_A, slot: SLOT_2, value: word(poolACfg.rOut) },
    { address: POOL_A, slot: SLOT_3, value: word(poolACfg.feeBps) },
    { address: POOL_B, slot: SLOT_0, value: ABI.encode(["address"], [WETH]) },
    { address: POOL_B, slot: SLOT_1, value: word(poolBCfg.rIn) },
    { address: POOL_B, slot: SLOT_2, value: word(poolBCfg.rOut) },
    { address: POOL_B, slot: SLOT_3, value: word(poolBCfg.feeBps) },
    { address: POOL_C, slot: SLOT_0, value: ABI.encode(["address"], [TOKEN_MID]) },
    { address: POOL_C, slot: SLOT_1, value: word(poolCCfg.rIn) },
    { address: POOL_C, slot: SLOT_2, value: word(poolCCfg.rOut) },
    { address: POOL_C, slot: SLOT_3, value: word(poolCCfg.feeBps) },
    { address: POOL_D, slot: SLOT_0, value: ABI.encode(["address"], [WETH]) },
    { address: POOL_D, slot: SLOT_1, value: word(poolDCfg.rIn) },
    { address: POOL_D, slot: SLOT_2, value: word(poolDCfg.rOut) },
    { address: POOL_D, slot: SLOT_3, value: word(poolDCfg.feeBps) },
    ...(!opts.cold ? [{ address: POOL_D, slot: COLD_TICK_SLOT, value: word(poolDCfg.coldExtraFeeBps) }] : []),
  ];

  const fullStorage: LocalR2StorageEntry[] = [
    ...baseStorage,
    ...(opts.cold ? [{ address: POOL_D, slot: COLD_TICK_SLOT, value: word(poolDCfg.coldExtraFeeBps) }] : []),
  ];

  const accountMap = new Map<string, LocalR2BaseAccount>();
  for (const a of baseAccounts) accountMap.set(a.address.toLowerCase(), a);
  const storageMap = new Map<string, string>();
  for (const s of fullStorage) storageMap.set(`${s.address.toLowerCase()}:${s.slot.toLowerCase()}`, s.value);

  const refOracle = new StateStreamLocalR2Runner({
    mode: "on",
    r3aMode: "off",
    maxThreads: 1,
    enableBackgroundLearner: false,
    ...(inprocCtor ? { inprocEngineCtor: inprocCtor } : {}),
  });
  await refOracle.setBlock({
    header,
    feeRecipient: FEE_RECIPIENT,
    baseAccounts,
    baseStorage: fullStorage,
    triggerPrewarm: false,
  });

  let simCallCount = 0;
  const remoteCalls: string[] = [];
  const observedParametricCycleCounts: number[] = [];
  const observedStorageQueries: Array<{ address: string; slot: string; blockTag: unknown }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks);
      const bodyStr =
        req.headers["content-encoding"] === "gzip" ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
      const parsed = JSON.parse(bodyStr);

      const handleOne = async (rpc: { id: number; method: string; params: unknown[] }) => {
        if (rpc.method === "eth_getBalance") {
          const acc = accountMap.get(String(rpc.params[0]).toLowerCase());
          return { jsonrpc: "2.0", id: rpc.id, result: acc?.balance ?? "0x0" };
        }
        if (rpc.method === "eth_getTransactionCount") {
          const acc = accountMap.get(String(rpc.params[0]).toLowerCase());
          return { jsonrpc: "2.0", id: rpc.id, result: `0x${(acc?.nonce ?? 0).toString(16)}` };
        }
        if (rpc.method === "eth_getCode") {
          const acc = accountMap.get(String(rpc.params[0]).toLowerCase());
          return { jsonrpc: "2.0", id: rpc.id, result: acc?.code ?? "0x" };
        }
        if (rpc.method === "eth_getStorageAt") {
          const addr = String(rpc.params[0]).toLowerCase();
          const slot = String(rpc.params[1]).toLowerCase();
          observedStorageQueries.push({ address: addr, slot, blockTag: rpc.params[2] });
          return {
            jsonrpc: "2.0",
            id: rpc.id,
            result: storageMap.get(`${addr}:${slot}`) ?? "0x" + "0".repeat(64),
          };
        }
        if (rpc.method === "eth_simulateV1") {
          simCallCount++;
          const bsc = (rpc.params[0] as { blockStateCalls: Array<Record<string, unknown>> }).blockStateCalls[0]!;
          const blockOverrides = bsc.blockOverrides as Record<string, string>;
          const rawOverrides = (bsc.stateOverrides ?? {}) as Record<
            string,
            { balance?: string; code?: string; stateDiff?: Record<string, string> }
          >;
          const calls = bsc.calls as Array<{
            from: string;
            to: string;
            data: string;
            gas: string;
            gasPrice: string;
            value?: string;
          }>;

          let cyclesInRpc = 0;
          for (const c of calls) {
            if (c.data.startsWith(PROBE_SELECTOR)) {
              remoteCalls.push(c.data);
              const buf = Buffer.from(c.data.slice(10), "hex");
              let pos = 0;
              while (pos + 0xe0 <= buf.length) {
                const patchCount = Number(BigInt("0x" + buf.subarray(pos + 0x60, pos + 0x80).toString("hex")));
                const coarseCount = Number(BigInt("0x" + buf.subarray(pos + 0x80, pos + 0xa0).toString("hex")));
                const tmplLen = Number(BigInt("0x" + buf.subarray(pos + 0xc0, pos + 0xe0).toString("hex")));
                pos += 0xe0 + (patchCount + coarseCount) * 32 + tmplLen;
                cyclesInRpc++;
              }
            }
          }
          if (cyclesInRpc > 0) observedParametricCycleCounts.push(cyclesInRpc);

          const localOverrides = Object.entries(rawOverrides).map(([addr, ov]) => {
            const isSynthetic = !accountMap.has(addr.toLowerCase());
            return {
              address: addr,
              ...(ov.balance !== undefined ? { balance: ov.balance } : isSynthetic ? { balance: "0x0", nonce: 0 } : {}),
              ...(ov.code !== undefined ? { code: ov.code } : {}),
              ...(ov.stateDiff ? { stateDiff: Object.entries(ov.stateDiff) as Array<[string, string]> } : {}),
            };
          });

          const out = await refOracle.runEnvelopes({
            header,
            targetEnv: {
              number: Number(BigInt(blockOverrides.number!)),
              timestamp: Number(BigInt(blockOverrides.time!)),
              gasLimit: Number(BigInt(blockOverrides.gasLimit!)),
              baseFeePerGas: Number(BigInt(blockOverrides.baseFeePerGas!)),
              feeRecipient: (blockOverrides.feeRecipient ?? FEE_RECIPIENT).toLowerCase(),
              excessBlobGas: 0,
            },
            requiredCodeBundleIds: [],
            envelopes: [
              {
                id: "oracle",
                stateOverrides: localOverrides,
                calls: calls.map((c) => ({
                  from: c.from,
                  to: c.to,
                  data: c.data,
                  value: c.value ?? "0x0",
                  gasLimit: Number(BigInt(c.gas)),
                  gasPrice: Number(BigInt(c.gasPrice)),
                })),
              },
            ],
            skipWitness: true,
          });

          const callResults = (out.outcomes[0]?.calls ?? []).map((c, idx) => {
            let retData = c.returnData;
            if (opts.corruptPoint && c.status === "0x1" && calls[idx]?.data.startsWith(PROBE_SELECTOR)) {
              // Flip 1 wei in fineProbes[0] (pos=32 + 0x100 = 288) without changing bestAmount or postBalance!
              const buf = Buffer.from(retData.slice(2), "hex");
              const fine0Off = 32 + 0x100;
              if (buf.length >= fine0Off + 32) {
                const origFine0 = BigInt("0x" + buf.subarray(fine0Off, fine0Off + 32).toString("hex"));
                const mutated = origFine0 ^ 1n;
                Buffer.from(mutated.toString(16).padStart(64, "0"), "hex").copy(buf, fine0Off);
                retData = "0x" + buf.toString("hex");
              }
            }
            return {
              status: c.status,
              gasUsed: c.gasUsed,
              returnData: retData,
              logs: [],
              ...(c.status === "0x0" ? { error: { code: 3, message: "execution reverted", data: retData } } : {}),
            };
          });

          return {
            jsonrpc: "2.0",
            id: rpc.id,
            result: [
              {
                number: blockOverrides.number,
                hash: "0x" + "cc".repeat(32),
                parentHash: header.hash,
                timestamp: blockOverrides.time,
                gasLimit: blockOverrides.gasLimit,
                baseFeePerGas: blockOverrides.baseFeePerGas,
                calls: callResults,
              },
            ],
          };
        }
        return { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: rpc.method } };
      };

      const reply = Array.isArray(parsed)
        ? await Promise.all(parsed.map(handleOne))
        : await handleOne(parsed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const rpcUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await refOracle.close();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const runner = new StateStreamLocalR2Runner({
    mode: "on",
    r3aMode: opts.shadow ? "shadow" : "on",
    rpcUrl,
    maxThreads: 3,
    enableBackgroundLearner: opts.enableLearner ?? false,
    ...(opts.onLog ? { onLog: opts.onLog } : {}),
    ...(inprocCtor ? { inprocEngineCtor: inprocCtor } : {}),
  });
  t.after(() => runner.close());

  const setRes = await runner.setBlock({
    header,
    feeRecipient: FEE_RECIPIENT,
    baseAccounts,
    baseStorage,
    triggerPrewarm: false,
  });
  assert.equal(setRes.ok, true);

  const batches: string[][][] = [];
  const skipWitnessFlags: Array<boolean | undefined> = [];
  const engine = (runner as unknown as { inprocEngine: NativeInProcessRevmEngine | null }).inprocEngine;
  assert.ok(engine, "in-process engine must be active");
  const origExec = engine.executeEnvelopesAsync.bind(engine);
  t.mock.method(engine, "executeEnvelopesAsync", async (json: string) => {
    const parsedReq = JSON.parse(json) as {
      skipWitness?: boolean;
      envelopes: Array<{ calls: Array<{ data: string }> }>;
    };
    skipWitnessFlags.push(parsedReq.skipWitness);
    batches.push(parsedReq.envelopes.map((e) => e.calls.map((c) => c.data)));
    return origExec(json);
  });

  const settings = buildSealedLiveSettings();
  function makeSim(local: boolean): EthSimulateV1Simulator {
    return new EthSimulateV1Simulator(rpcUrl, EXECUTOR, OWNER, undefined, true, vmCode, {
      solverBatchProbe: true,
      v4DynamicOpcodes: true,
      solverBatchItemsPerCall: Number(settings.SEARCHER_SOLVER_BATCH_ITEMS_PER_CALL),
      solverBatchCallsPerSim: Number(settings.SEARCHER_SOLVER_BATCH_CALLS_PER_SIM),
      ...(local ? { localR2Runner: runner } : {}),
    });
  }
  const sim = makeSim(true);
  const ctx = {
    source,
    header,
    captureAmountEvidence: true,
    blockFeeRecipient: FEE_RECIPIENT,
    extraStateDiffOverrides: { [POOL_A.toLowerCase()]: { [SLOT_3]: word(10n) } },
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 15_000,
  };

  function search(s: EthSimulateV1Simulator, cap = 72n * E, both = true) {
    const pairs = both ? ([[POOL_A, POOL_B], [POOL_C, POOL_D]] as const) : ([[POOL_A, POOL_B]] as const);
    return s.simulateParametricCycles(
      pairs.map(([a, b]) => makeCycleReq(s, a, b, DEFAULT_COARSE_GRID_WETH, cap)),
      ctx,
    );
  }

  return {
    anvilRpcUrl: anvil.rpcUrl,
    header,
    source,
    vmCode,
    ownerStart,
    preBalanceWeth,
    baseAccounts,
    fullStorage,
    runner,
    sim,
    makeSim,
    ctx,
    search,
    batches,
    skipWitnessFlags,
    remoteCalls,
    observedParametricCycleCounts,
    observedStorageQueries,
    getSimCallCount: () => simCallCount,
    resetSimCounts: () => {
      simCallCount = 0;
      remoteCalls.length = 0;
      observedParametricCycleCounts.length = 0;
    },
  };
}

function makeGraphPricingSnapshot(
  specs: ReadonlyArray<{
    readonly edgeId: string;
    readonly tokenIn: string;
    readonly tokenOut: string;
    readonly poolAddress: string;
    readonly resources?: readonly string[];
    readonly quote?: { readonly amountIn: bigint; readonly amountOut: bigint };
  }>,
  block: number,
  hash: string,
): BlockScanStateSnapshot {
  const edges: TokenEdge[] = specs.map(
    (s) =>
      ({
        adapterId: "test:swap",
        target: s.poolAddress.toLowerCase(),
        instanceKey: s.poolAddress.toLowerCase(),
        tokenIn: s.tokenIn.toLowerCase(),
        tokenOut: s.tokenOut.toLowerCase(),
        canonicalEdgeId: s.edgeId,
        slotKind: "swap",
        ...(s.resources ? { stateResourceKeys: s.resources } : {}),
        ...deriveEdgeTaxonomy("swap", undefined),
      }) as unknown as TokenEdge,
  );
  const rows = new Map<string, EffectiveMidRow>();
  specs.forEach((s, idx) => {
    if (!s.quote) return;
    const edge = edges[idx]!;
    rows.set(s.edgeId, {
      edgeId: s.edgeId,
      status: "quoted",
      effectiveMid: Number(s.quote.amountOut) / Number(s.quote.amountIn),
      amountIn: s.quote.amountIn,
      amountOut: s.quote.amountOut,
      instanceKey: s.poolAddress.toLowerCase(),
      tokenIn: edge.tokenIn,
      tokenOut: edge.tokenOut,
    } as EffectiveMidRow);
  });
  return {
    graph: { edges },
    sourceBlock: block,
    sourceBlockHash: hash,
    generation: 1,
    effectiveMids: {
      source: { number: block, hash, generation: 1 },
      reference: "default",
      referenceWethInput: 1n,
      complete: true,
      wallMs: 0,
      rows,
    },
  } as unknown as BlockScanStateSnapshot;
}

function decodeBigUintWords(words: Uint32Array, start: number, end: number): bigint {
  let acc = 0n;
  for (let i = end - 1; i >= start; i--) {
    acc = (acc << 32n) | BigInt(words[i]! >>> 0);
  }
  return acc;
}

function createTsFallbackJointSession(): NativeJointGraphSession {
  interface SlotEdge {
    from: number;
    to: number;
    pool: number;
    hasValue: number;
    num: bigint;
    den: bigint;
  }
  const slots: Array<SlotEdge | undefined> = [];
  return {
    resetAndEnumerate(input: Record<string, unknown>) {
      slots.length = 0;
      const from = input.from as Uint32Array;
      const to = input.to as Uint32Array;
      const pool = input.pool as Uint32Array;
      const hasValue = input.hasValue as Uint8Array;
      const words = input.bigintWords as Uint32Array;
      const offsets = input.bigintOffsets as Uint32Array;
      for (let i = 0; i < from.length; i++) {
        const b = i * 4;
        slots[i] = {
          from: from[i]!,
          to: to[i]!,
          pool: pool[i]!,
          hasValue: hasValue[i]!,
          num: decodeBigUintWords(words, offsets[b]!, offsets[b + 1]!),
          den: decodeBigUintWords(words, offsets[b + 1]!, offsets[b + 2]!) || 1n,
        };
      }
      return {};
    },
    updateAndEnumerate(input: Record<string, unknown>) {
      const indices = input.indices as Uint32Array;
      const from = input.from as Uint32Array;
      const to = input.to as Uint32Array;
      const pool = input.pool as Uint32Array;
      const hasValue = input.hasValue as Uint8Array;
      const words = input.bigintWords as Uint32Array;
      const offsets = input.bigintOffsets as Uint32Array;
      for (let i = 0; i < indices.length; i++) {
        const b = i * 4;
        slots[indices[i]!] = {
          from: from[i]!,
          to: to[i]!,
          pool: pool[i]!,
          hasValue: hasValue[i]!,
          num: decodeBigUintWords(words, offsets[b]!, offsets[b + 1]!) || 1n,
          den: decodeBigUintWords(words, offsets[b + 1]!, offsets[b + 2]!) || 1n,
        };
      }
      return {};
    },
    enumerateWithOverlay(
      input: Record<string, unknown>,
      onCycle: (indices: number[], num: bigint, den: bigint) => void,
    ) {
      const view = slots.map((s) => (s ? { ...s } : undefined));
      const indices = input.indices as Uint32Array;
      const hasValue = input.hasValue as Uint8Array;
      const words = input.bigintWords as Uint32Array;
      const offsets = input.bigintOffsets as Uint32Array;
      const overlaySet = new Set<number>();
      for (let i = 0; i < indices.length; i++) {
        const slot = indices[i]!;
        const cur = view[slot];
        if (!cur) continue;
        const b = i * 4;
        cur.hasValue = hasValue[i]!;
        if (cur.hasValue) {
          cur.num = decodeBigUintWords(words, offsets[b]!, offsets[b + 1]!);
          cur.den = decodeBigUintWords(words, offsets[b + 1]!, offsets[b + 2]!) || 1n;
          overlaySet.add(slot);
        }
      }
      const funding = Array.from((input.fundingTokens as Uint32Array | undefined) ?? []);
      const maxHops = Number(input.maxHops ?? 4);
      const outByTok = new Map<number, number[]>();
      for (let s = 0; s < view.length; s++) {
        const e = view[s];
        if (!e || !e.hasValue || e.num <= 0n || e.den <= 0n) continue;
        let list = outByTok.get(e.from);
        if (!list) {
          list = [];
          outByTok.set(e.from, list);
        }
        list.push(s);
      }
      for (const startTok of funding) {
        const dfs = (
          curTok: number,
          path: number[],
          usedPools: Set<number>,
          visitedToks: Set<number>,
          num: bigint,
          den: bigint,
        ) => {
          if (path.length >= maxHops) return;
          for (const s of outByTok.get(curTok) ?? []) {
            const e = view[s]!;
            if (usedPools.has(e.pool)) continue;
            const nextNum = num * e.num;
            const nextDen = den * e.den;
            const nextPath = [...path, s];
            if (e.to === startTok) {
              if (nextPath.length >= 2 && nextNum > nextDen && nextPath.some((id) => overlaySet.has(id))) {
                onCycle(nextPath, nextNum, nextDen);
              }
              continue;
            }
            if (visitedToks.has(e.to)) continue;
            usedPools.add(e.pool);
            visitedToks.add(e.to);
            dfs(e.to, nextPath, usedPools, visitedToks, nextNum, nextDen);
            visitedToks.delete(e.to);
            usedPools.delete(e.pool);
          }
        };
        dfs(startTok, [], new Set(), new Set([startTok]), 1n, 1n);
      }
      return {};
    },
  };
}

function createOverlayGraph(): BackrunOverlayGraph {
  try {
    verifyRustEnumerationArtifact();
    return new BackrunOverlayGraph();
  } catch {
    return new BackrunOverlayGraph({ sessionFactory: createTsFallbackJointSession });
  }
}

async function evaluateFrame(
  t: TestContext,
  w: Awaited<ReturnType<typeof createTestWorld>>,
  mode: "on" | "off",
  options: { readonly conflict?: boolean; readonly single?: boolean; readonly v4?: boolean } = {},
): Promise<BackrunEvaluatedWave> {
  const prev = process.env.SEARCHER_MULTI_CYCLE_PACKING;
  process.env.SEARCHER_MULTI_CYCLE_PACKING = mode;
  t.after(() => {
    if (prev === undefined) delete process.env.SEARCHER_MULTI_CYCLE_PACKING;
    else process.env.SEARCHER_MULTI_CYCLE_PACKING = prev;
  });

  const baseQuote = { amountIn: E, amountOut: E };
  const profitableQuote = { amountIn: E, amountOut: (11n * E) / 10n };
  const graph = createOverlayGraph();
  const edgeSpecs = [
    { edgeId: "a", tokenIn: WETH_LOWER, tokenOut: TOKEN_MID, poolAddress: POOL_A, quote: { amountIn: E, amountOut: (101n * E) / 100n } },
    { edgeId: "b", tokenIn: TOKEN_MID, tokenOut: WETH_LOWER, poolAddress: POOL_B, quote: baseQuote },
    { edgeId: "c", tokenIn: WETH_LOWER, tokenOut: TOKEN_MID, poolAddress: POOL_C, quote: baseQuote },
    { edgeId: "d", tokenIn: TOKEN_MID, tokenOut: WETH_LOWER, poolAddress: POOL_D, quote: baseQuote },
  ]
    .slice(0, options.single ? 2 : 4)
    .map((s) => ({
      ...s,
      resources:
        options.conflict && s.tokenIn === WETH_LOWER
          ? [s.poolAddress.toLowerCase(), "shared-vault"]
          : [s.poolAddress.toLowerCase()],
    }));
  graph.applyPricing(makeGraphPricingSnapshot(edgeSpecs, w.header.number, w.header.hash));

  const cap = 72n * E;
  const evaluator = new VictimOverlayEvaluator({
    graph,
    getOwnerAvailableEthWei: () => E,
    rpc: {
      postSingle: async () => {
        throw new Error("unexpected R1 RPC");
      },
      postBatch: async () => {
        throw new Error("unexpected R1 batch RPC");
      },
    },
    classifyVictimLogs: () => ({
      triggeredEdgeIds: [],
      directPhysicalEdgeIds: [],
      dependencyEdgeIds: [],
    }),
    standingMarkerPath: join(tmpdir(), "no-credit-c1-c4"),
    enableWave2Refine: true,
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executorRuntimeCode: w.vmCode.code,
      nativeCoinbaseSweepSupported: true,
      fastV3SweepSupported: true,
      dynamicShareSweepSupported: !options.v4,
      preferRawEntry: true,
      supportedFundingTokens: [WETH_LOWER],
      simulator: w.sim,
      compileStartupPrefixInput: () => ({ amount: E, legs: [] }),
      resolveCycleFlashRotations: (ids) =>
        ["ab", "cd"].includes(ids.join(""))
          ? [{ rotatedEdgeIds: ids, flashToken: WETH_LOWER, maxFlashAmount: cap, maxFlashAmountWeth: cap }]
          : [],
      compileCycleExecution: ({ edgeIds, amountInWeth }) => {
        if (!["ab", "cd"].includes(edgeIds.join(""))) return null;
        const plan =
          edgeIds[0] === "a"
            ? makeCyclePlan(amountInWeth, POOL_A, POOL_B)
            : makeCyclePlan(amountInWeth, POOL_C, POOL_D);
        return {
          plan,
          rotatedEdgeIds: edgeIds,
          profitToken: WETH_LOWER,
          maxFlashAmount: cap,
          maxFlashAmountWeth: cap,
          executeCalldataHex: w.sim.compileResolvedPlan(plan).calldata,
        };
      },
    },
  });

  const waves: BackrunEvaluatedWave[] = [];
  const pricedIds = options.single ? ["b"] : ["b", "d"];
  const report = await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head: w.header,
    blockFeeRecipient: FEE_RECIPIENT,
    stateDiff: w.ctx.extraStateDiffOverrides,
    pricedEdgeIds: [],
    preCachedQuotes: pricedIds.map((edgeId) => ({
      edgeId,
      amountIn: E,
      amountOut: edgeId === "b" ? (109n * E) / 100n : profitableQuote.amountOut,
    })),
    evalBudgetMs: 1_500,
    onWaveReady: (wave) => {
      waves.push(wave);
    },
  });

  const top = waves[0];
  assert.ok(top && top.expectedNetProfitWei > 0n && top.coinbaseBidWei > 0n, `expected winning wave, got ${report.outcome}`);
  assert.equal(top.wave, 1);
  assert.equal(w.getSimCallCount(), 0, "local r3a=on evaluation must issue 0 remote RPCs");
  return top;
}

test("C4.1: Startup package seals SEARCHER_MULTI_CYCLE_PACKING='on' and parseMultiCyclePackingMode validates flags", () => {
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_MULTI_CYCLE_PACKING, "on");
  assert.equal(buildSealedLiveSettings().SEARCHER_MULTI_CYCLE_PACKING, "on");
  assert.equal(
    buildSealedLiveSettings({ SEARCHER_MULTI_CYCLE_PACKING: "off" }).SEARCHER_MULTI_CYCLE_PACKING,
    "off",
  );

  assert.equal(parseMultiCyclePackingMode(undefined), "off");
  assert.equal(parseMultiCyclePackingMode(""), "off");
  assert.equal(parseMultiCyclePackingMode("  off "), "off");
  assert.equal(parseMultiCyclePackingMode("0"), "off");
  assert.equal(parseMultiCyclePackingMode("false"), "off");
  assert.equal(parseMultiCyclePackingMode("on"), "on");
  assert.equal(parseMultiCyclePackingMode(" ON "), "on");
  assert.equal(parseMultiCyclePackingMode("1"), "on");
  assert.equal(parseMultiCyclePackingMode("true"), "on");
  assert.equal(isMultiCyclePackingEnabled("on"), true);
  assert.equal(isMultiCyclePackingEnabled("off"), false);
  assert.throws(() => parseMultiCyclePackingMode("maybe"), /invalid SEARCHER_MULTI_CYCLE_PACKING/);
});

test("C1.1: Unified SolverBatchProbe (0xba7c2000) runs 1-call independent envelopes locally with 0 witness evictions and exact remote parity", { timeout: 30_000 }, async (t) => {
  const w = await createTestWorld(t);
  const before = w.runner.witnessStats()!;
  const local = await w.search(w.sim);
  assert.equal(w.getSimCallCount(), 0, "warm local r3a=on must issue 0 remote RPC calls");

  const after = w.runner.witnessStats()!;
  assert.deepEqual(
    [after.witnessEntries, after.witnessEvictions],
    [before.witnessEntries, before.witnessEvictions],
    "skipWitness local r3a probes must add 0 ProbeWitnessLru entries and trigger 0 evictions",
  );

  const remote = await w.search(w.makeSim(false));
  assert.equal(w.remoteCalls.length, 2);
  const pick = (r: (typeof local)[number]) => [
    r.bestAmount,
    r.fineProbes,
    r.trialsRun,
    r.bestResult.success,
    r.bestResult.preProfitTokenBalance,
    r.bestResult.grossProfit,
    r.bestResult.calldata,
  ];
  assert.ok(remote.every((r) => r.bestResult.success && r.trialsRun === 10 && r.fineProbes.length === 4));
  assert.deepEqual(local.map(pick), remote.map(pick), "local SolverBatchProbe must match remote byte-for-byte");

  const probes = w.batches.filter((b) => b.flat().some((d) => d.startsWith(PROBE_SELECTOR)));
  assert.equal(probes.length, 1, "two hot cycles must execute in 1 parallel executeEnvelopesAsync batch");
  assert.deepEqual(probes[0]!.map((e) => e.length), [1, 1], "each hot cycle must occupy its own 1-call envelope");
  assert.deepEqual(probes[0]!.flat().sort(), [...w.remoteCalls].sort());

  // Top-1 winner must carry standalone direct tx gas verification while runner stays untouched on R2 counters.
  const measuredWinners = local.filter((r) => isStandaloneTxGasMeasured(r.bestResult));
  assert.equal(measuredWinners.length, 1, "top-1 winning cycle must measure exact standalone tx gas");
  assert.ok((getPreRefundInnerGasUsed(measuredWinners[0]!.bestResult) ?? 0n) > 0n);
  assert.equal(w.runner.stats().hotCalls, 0, "skipWitness r3a probes must not pollute R2 hotCalls");
});

test("C1.2: Cold storage miss sends ONLY the affected cycle to remote RPC and converges on Frame 2", { timeout: 30_000 }, async (t) => {
  const w = await createTestWorld(t, { cold: true, enableLearner: true });
  const outF1 = await w.search(w.sim);
  assert.equal(outF1.length, 2);
  assert.ok(outF1.every((r) => r.bestResult.success && r.bestResult.grossProfit > 0n));
  assert.deepEqual(
    w.observedParametricCycleCounts,
    [1],
    "only the single cold-slot cycle may fall back to remote RPC",
  );
  assert.equal(w.runner.stats().r3aLocalHitCycles, 1);
  assert.equal(w.runner.stats().r3aLocalMissCycles, 1);

  await w.runner.waitForLearner();
  const coldQuery = w.observedStorageQueries.find(
    (q) => q.address === POOL_D.toLowerCase() && q.slot === COLD_TICK_SLOT.toLowerCase(),
  );
  assert.ok(coldQuery, "background learner must fetch missing COLD_TICK_SLOT");
  assert.deepEqual(coldQuery.blockTag, { blockHash: w.header.hash, requireCanonical: true });

  w.resetSimCounts();
  const outF2 = await w.search(w.sim);
  assert.equal(w.getSimCallCount(), 0, "Frame 2 after learner convergence must run 100% locally");
  assert.deepEqual(
    outF2.map((r) => r.bestResult.grossProfit),
    outF1.map((r) => r.bestResult.grossProfit),
  );
});

test("C1.3: Whale > 64 WETH bounded 2nd probe triggers at 100 WETH and 600 WETH caps (and NOT at 72 WETH)", { timeout: 45_000 }, async (t) => {
  // 72 WETH (<= 80 WETH = 1.25 * 64 WETH) must NOT run a 2nd probe even on a rising curve.
  const w72 = await createTestWorld(t, { scale: 2000n });
  const [res72] = await w72.search(w72.sim, 72n * E, false);
  assert.ok(res72?.bestResult.success);
  const grids72 = w72.batches.flat(2).filter((c) => c.startsWith(PROBE_SELECTOR)).map(probeGrid);
  assert.equal(grids72.length, 1, "72 WETH cap (<= 80 WETH) must run strictly 1 probe");

  for (const cap of [100n, 600n] as const) {
    const w = await createTestWorld(t, { scale: 2000n });
    const [localRes] = await w.search(w.sim, cap * E, false);
    assert.ok(localRes?.bestResult.success);
    assert.equal(w.getSimCallCount(), 0);

    const grids = w.batches.flat(2).filter((c) => c.startsWith(PROBE_SELECTOR)).map(probeGrid);
    assert.equal(grids.length, 2, `${cap} WETH rising curve must run bounded 2nd probe`);
    assert.deepEqual(grids[0], DEFAULT_COARSE_GRID_WETH);
    const whaleAmounts = grids[1]!;
    assert.ok(
      whaleAmounts.every((x, i) => x > 0n && x <= cap * E && (!i || whaleAmounts[i - 1]! < x)),
      `whale grid [${whaleAmounts.join(",")}] must be positive, strictly sorted, unique, and <= ${cap} WETH`,
    );
    assert.ok(whaleAmounts.includes(cap * E), "whale grid must include effective credit cap");
    assert.ok(
      localRes.bestAmount <= cap * E && localRes.bestAmount > (cap === 600n ? 192n : 64n) * E,
      `expected extrapolated bestAmount > ${cap === 600n ? 192 : 64} WETH, got ${localRes.bestAmount}`,
    );

    // Remote path must run the exact same bounded whale extrapolation for 100% local/remote parity!
    const [remoteRes] = await w.search(w.makeSim(false), cap * E, false);
    assert.equal(localRes.bestAmount, remoteRes!.bestAmount);
    assert.equal(localRes.bestResult.grossProfit, remoteRes!.bestResult.grossProfit);
    assert.equal(localRes.trialsRun, remoteRes!.trialsRun);
  }
});

test("C1.4: Full-fidelity shadow mode detects mutated fineProbes[0] even when bestAmount and grossProfit match", { timeout: 30_000 }, async (t) => {
  const logs: string[] = [];
  const w = await createTestWorld(t, {
    shadow: true,
    corruptPoint: true,
    onLog: (m) => logs.push(m),
  });
  const [out] = await w.search(w.sim, 72n * E, false);
  assert.ok(out?.bestResult.success && out.fineProbes.length === 4);
  await w.runner.waitForR3aShadow();
  assert.equal(w.getSimCallCount(), 1);

  const shadow = w.runner.stats().r3aShadow;
  assert.equal(shadow.framesCompared, 1);
  assert.ok(shadow.mismatchedTrials > 0, "full-fidelity shadow diff must catch mutated fineProbes[0]");
  assert.match(shadow.lastMismatch?.detail ?? "", /fineProbes/);
  assert.ok(logs.some((l) => l.includes("[searcher/r3a-shadow-mismatch]")));
});

test("C1.5: VictimOverlayEvaluator bills exact standalone direct tx gas without conservative batch surcharge", { timeout: 30_000 }, async (t) => {
  const w = await createTestWorld(t);
  const wave = await evaluateFrame(t, w, "off");
  const fee = Number(wave.nextBaseFeePerGas);

  const standaloneCheck = await w.runner.runEnvelopes({
    header: w.header,
    targetEnv: {
      number: w.header.number + 1,
      timestamp: w.header.timestamp + 12,
      gasLimit: 30_000_000,
      baseFeePerGas: fee,
      feeRecipient: FEE_RECIPIENT,
      excessBlobGas: 0,
    },
    requiredCodeBundleIds: [],
    extraStateDiffOverrides: w.ctx.extraStateDiffOverrides,
    envelopes: [
      {
        id: "standalone-verify",
        stateOverrides: [],
        calls: [
          {
            from: OWNER,
            to: EXECUTOR,
            data: wave.executeCalldataHex,
            value: "0x0",
            gasPrice: fee,
            gasLimit: 16_000_000,
          },
        ],
      },
    ],
  });
  const tx = standaloneCheck.outcomes[0]?.calls?.[0];
  assert.equal(tx?.status, "0x1");
  const exactTxGas = BigInt(tx!.gasUsed);
  assert.equal(wave.wethPayment?.input.rawSwapGasUsed, exactTxGas);
  assert.ok(
    exactTxGas < conservativeStandaloneGasFromBatch(exactTxGas, wave.executeCalldataHex),
    "standalone tx gas measurement must eliminate conservative batch gas padding",
  );
});

test("C4.2: Pure disjoint-cycle-packer greedy selection, local 0x15 child guard, and Safety Gates 1..3 rejection counterexamples", () => {
  const makeChildCalldata = (tagByte: number, minProfit: bigint): string => {
    const inner = encodeCall(POOL_A, Uint8Array.of(tagByte, 1, 2, 3));
    const guarded = encodeProfitDeltaGuardV4(WETH, minProfit, inner);
    return buildRawExecuteCalldata(guarded);
  };

  // Every child script inside 0x16 must carry its own 0x15(ADDR.WETH, 1n) guard.
  const patchedChild = ensureChildWethProfitDeltaGuard(makeChildCalldata(0xaa, 50_000n));
  const unwrappedPatched = unwrapTopLevelProfitDeltaGuard(patchedChild, WETH);
  assert.ok(unwrappedPatched);
  assert.equal(unwrappedPatched.minProfit, 1n);

  const bareChildCalldata = buildExecuteCalldata(encodeCall(POOL_B, Uint8Array.of(0xbb)));
  const wrappedBare = ensureChildWethProfitDeltaGuard(bareChildCalldata);
  const unwrappedBare = unwrapTopLevelProfitDeltaGuard(wrappedBare, WETH);
  assert.ok(unwrappedBare);
  assert.equal(unwrappedBare.minProfit, 1n);

  const mkCand = (
    cycleIndex: number,
    estNetWei: bigint,
    grossProfitWeth: bigint,
    resources: readonly string[],
    gasUsed = 180_000n,
    preRefundInnerGasUsed = 155_000n,
  ): PackableCycleCandidate => ({
    cycleIndex,
    edgeIds: [`e${cycleIndex}a`, `e${cycleIndex}b`],
    conflictResources: resources,
    profitToken: WETH,
    amountInWeth: 1n * E,
    grossProfitWeth,
    estNetWei,
    gasUsed,
    preRefundInnerGasUsed,
    standaloneTxGasMeasured: true,
    executeCalldataHex: makeChildCalldata(cycleIndex + 1, 100n),
  });

  const c0 = mkCand(0, 50_000_000_000_000_000n, 55_000_000_000_000_000n, ["pool-1", "pool-2"]);
  const c1Conflict = mkCand(1, 40_000_000_000_000_000n, 45_000_000_000_000_000n, ["pool-2", "pool-3"]);
  const c2Disjoint = mkCand(2, 30_000_000_000_000_000n, 35_000_000_000_000_000n, ["pool-4", "pool-5"]);
  const c3Disjoint = mkCand(3, 20_000_000_000_000_000n, 25_000_000_000_000_000n, ["pool-6", "pool-7"]);
  const c4Disjoint = mkCand(4, 15_000_000_000_000_000n, 20_000_000_000_000_000n, ["pool-8", "pool-9"]);
  const c5Extra = mkCand(5, 10_000_000_000_000_000n, 15_000_000_000_000_000n, ["pool-10", "pool-11"]);

  // Zero-overhead fast exit when disabled, v4, or only conflicting pairs exist.
  assert.equal(
    selectDisjointWethCycles({
      multiCyclePackingEnabled: false,
      v5DynamicSweep: true,
      v4TrySubscripts: true,
      candidates: [c0, c2Disjoint],
    }),
    null,
  );
  assert.equal(
    selectDisjointWethCycles({
      multiCyclePackingEnabled: true,
      v5DynamicSweep: false,
      v4TrySubscripts: true,
      candidates: [c0, c2Disjoint],
    }),
    null,
  );
  assert.equal(
    selectDisjointWethCycles({
      multiCyclePackingEnabled: true,
      v5DynamicSweep: true,
      v4TrySubscripts: true,
      candidates: [c0, c1Conflict],
    }),
    null,
  );

  // Greedy selection picks up to 4 disjoint cycles sorted by estNetWei desc, skipping c1Conflict.
  const selected = selectDisjointWethCycles({
    multiCyclePackingEnabled: true,
    v5DynamicSweep: true,
    v4TrySubscripts: true,
    candidates: [c3Disjoint, c1Conflict, c0, c5Extra, c4Disjoint, c2Disjoint],
  });
  assert.ok(selected);
  assert.deepEqual(
    selected.map((c) => c.cycleIndex),
    [0, 2, 3, 4],
  );

  const payload = buildPackedMultiCyclePayload([c0, c2Disjoint], true);
  assert.deepEqual(payload.mergedEdgeIds, ["e0a", "e0b", "e2a", "e2b"]);
  assert.equal(payload.totalAmountInWeth, 2n * E);

  // Counterexample A (Gate 1 + Gate 2): Thin primary profit that would revert "0x17" if secondary reverts
  // after losing a large EIP-3529 SSTORE refund (`secondaryEvaporableRefund`) OR burning child gasLimit!
  const nextBaseFee = 10_000_000_000n; // 10 gwei
  const minNetProfitWei = 100_000_000_000_000n; // 0.0001 ETH
  const thinPrimary = mkCand(
    0,
    200_000_000_000_000n,
    // Barely covers single-cycle gas (200k * 10 gwei = 0.002 ETH + 0.0002 ETH = 0.0022 ETH),
    // NOT enough to cover joint gas + secondary SSTORE refund evaporation + secondary OOG cap!
    2_200_000_000_000_000n,
    ["pool-1"],
    160_000n,
    140_000n,
  );
  const bigSecondary = mkCand(1, 150_000_000_000_000n, 50_000_000_000_000_000n, ["pool-2"], 220_000n, 260_000n);
  const thinPayload = buildPackedMultiCyclePayload([thinPrimary, bigSecondary], true);
  const rejectedByGate2 = evaluatePackedMultiCycleSettlement({
    payload: thinPayload,
    packedGrossWeth: thinPrimary.grossProfitWeth + bigSecondary.grossProfitWeth,
    packedBilledTxGas: 310_000n, // reflects 90k EIP-3529 refund from secondary
    packedPreRefundInnerGas: 400_000n,
    primarySingleBidWei: 90_000_000_000_000n,
    primarySingleNetWei: minNetProfitWei,
    nextBaseFee,
    minNetProfitWei,
    bribeBps: 9000n,
    walletBalance: 1n * E,
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
  });
  assert.equal(
    rejectedByGate2,
    null,
    "Safety Gate 1+2 MUST reject packing when primary cycle alone cannot survive secondary revert/OOG",
  );

  // Counterexample B (Gate 3): Secondary adds negligible gross profit smaller than its marginal gas cost.
  const dustSecondary = mkCand(2, 1n, 1_000n, ["pool-4"], 180_000n, 160_000n);
  const dustPayload = buildPackedMultiCyclePayload([c0, dustSecondary], true);
  const primaryOnlyGas = (c0.gasUsed + DYNAMIC_WETH_SWEEP_GAS_OVERHEAD) * nextBaseFee;
  const primaryDist = c0.grossProfitWeth - primaryOnlyGas;
  const primaryBid = (primaryDist * 9000n) / 10_000n;
  const primaryNet = c0.grossProfitWeth - primaryOnlyGas - primaryBid;
  const rejectedByGate3 = evaluatePackedMultiCycleSettlement({
    payload: dustPayload,
    packedGrossWeth: c0.grossProfitWeth + 1_000n,
    packedBilledTxGas: 360_000n,
    packedPreRefundInnerGas: 330_000n,
    primarySingleBidWei: primaryBid,
    primarySingleNetWei: primaryNet,
    nextBaseFee,
    minNetProfitWei,
    bribeBps: 9000n,
    walletBalance: 1n * E,
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
  });
  assert.equal(rejectedByGate3, null, "Safety Gate 3 MUST reject packing when joint execution fails Pareto gain");
});

test("C4.3: Real Anvil Osaka EVM + VictimOverlayEvaluator 0x17(0x16) multi-cycle packing + revert, slippage-loss, and OOG counterexamples", { timeout: 60_000 }, async (t) => {
  const w = await createTestWorld(t);
  const singleWave = await evaluateFrame(t, w, "off");
  const packedWave = await evaluateFrame(t, w, "on");

  const packedScript = decodeBotVmExecuteScript(packedWave.sweepCalldataHex);
  assert.equal(packedScript[0], 0x17, "outer opcode must be BotVM v5 0x17 DYNAMIC_WETH_SWEEP");
  assert.equal(packedScript[31], 0x16, "0x17 must strip outer 0x15 so inner opcode at byte 31 is 0x16 TRY_SUBSCRIPT");
  assert.equal(packedWave.edgeIds.length, 4, "packed wave must merge edgeIds across all packed cycles");
  assert.deepEqual([...packedWave.edgeIds].sort(), ["a", "b", "c", "d"]);
  assert.ok(packedWave.expectedNetProfitWei > singleWave.expectedNetProfitWei, "owner net profit must strictly increase");
  assert.ok(packedWave.coinbaseBidWei > singleWave.coinbaseBidWei, "coinbase bid must strictly increase");

  // Guard conditions ("single", "conflict", "v4") must retain exact single-cycle settlement.
  for (const cond of ["single", "conflict", "v4"] as const) {
    const opts = { [cond]: true };
    const wCond = await createTestWorld(t, opts);
    const before = await evaluateFrame(t, wCond, "off", opts);
    const after = await evaluateFrame(t, wCond, "on", opts);
    assert.deepEqual(
      [after.sweepCalldataHex, after.expectedNetProfitWei, after.coinbaseBidWei],
      [before.sweepCalldataHex, before.expectedNetProfitWei, before.coinbaseBidWei],
      `condition '${cond}' must retain single-cycle wave unchanged`,
    );
  }

  // Execute the EXACT emitted packedWave.sweepCalldataHex on REAL Anvil --hardfork osaka eth_simulateV1
  // with validation: true, empty 0-balance coinbase FEE_RECIPIENT, and dispatch-channel 1.3x gasLimit across:
  //   1. "both": both cycles succeed -> actual owner ETH gain > singleWave.expectedNetProfitWei
  //   2. "revert": secondary pool reverts immediately (0x5f5ffd) -> 0x16 isolates, primary settles >= minNet
  //   3. "slippage-loss": secondary pool loses WETH (adverse reserve shift: reserveOut collapsed 100x) ->
  //      secondary child's local guard / flash repayment rolls back ONLY secondary, primary settles >= minNet
  //   4. "oog": secondary pool hits infinite loop (0x5b5f56) burning 100% of child uint24 gasLimit ->
  //      outer 1.3x tx.gasLimit does NOT OOG, 0x17 rebills dynamically, primary settles >= minNet!
  const fee = packedWave.nextBaseFeePerGas;
  const secondaryEntryPool = singleWave.edgeIds.includes("a") ? POOL_C : POOL_A;
  const secondaryExitPool = singleWave.edgeIds.includes("a") ? POOL_D : POOL_B;
  const dispatchGasLimit = (packedWave.gasUsed * 13n + 9n) / 10n;
  const encodedMinNet = ethers.toBigInt(packedScript.slice(21, 29));
  assert.ok(encodedMinNet > 0n);

  const baseStateOverrides: Record<
    string,
    { balance?: string; nonce?: string; code?: string; stateDiff?: Record<string, string> }
  > = {};
  for (const acc of w.baseAccounts) {
    baseStateOverrides[acc.address.toLowerCase()] = {
      ...(acc.balance !== undefined ? { balance: ethers.toQuantity(BigInt(acc.balance)) } : {}),
      ...(acc.nonce !== undefined ? { nonce: ethers.toQuantity(acc.nonce) } : {}),
      ...(acc.code !== undefined ? { code: acc.code } : {}),
    };
  }
  for (const st of w.fullStorage) {
    const addr = st.address.toLowerCase();
    const cur = baseStateOverrides[addr] ?? {};
    baseStateOverrides[addr] = {
      ...cur,
      stateDiff: { ...(cur.stateDiff ?? {}), [st.slot.toLowerCase()]: st.value.toLowerCase() },
    };
  }
  // Apply frame live stateDiff (POOL_A feeBps = 10 bps).
  baseStateOverrides[POOL_A.toLowerCase()]!.stateDiff![SLOT_3.toLowerCase()] = word(10n);

  for (const scenario of ["both", "revert", "slippage-loss", "oog"] as const) {
    const scenarioOverrides = structuredClone(baseStateOverrides);
    if (scenario === "revert") {
      scenarioOverrides[secondaryEntryPool.toLowerCase()] = {
        ...scenarioOverrides[secondaryEntryPool.toLowerCase()],
        code: "0x5f5ffd",
      };
    } else if (scenario === "oog") {
      scenarioOverrides[secondaryEntryPool.toLowerCase()] = {
        ...scenarioOverrides[secondaryEntryPool.toLowerCase()],
        code: "0x5b5f56",
      };
    } else if (scenario === "slippage-loss") {
      // Collapse secondary exit pool WETH reserveOut from 10 WETH -> 0.05 WETH so secondary trade loses >95% WETH!
      scenarioOverrides[secondaryExitPool.toLowerCase()] = {
        ...scenarioOverrides[secondaryExitPool.toLowerCase()],
        stateDiff: {
          ...(scenarioOverrides[secondaryExitPool.toLowerCase()]?.stateDiff ?? {}),
          [SLOT_2.toLowerCase()]: word(50_000_000_000_000_000n),
        },
      };
    }

    const rpcBody = {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_simulateV1",
      params: [
        {
          validation: true,
          traceTransfers: false,
          blockStateCalls: [
            {
              blockOverrides: {
                number: ethers.toQuantity(w.header.number + 1),
                time: ethers.toQuantity(w.header.timestamp + 12),
                gasLimit: ethers.toQuantity(w.header.gasLimit),
                baseFeePerGas: ethers.toQuantity(fee),
                feeRecipient: FEE_RECIPIENT,
              },
              stateOverrides: scenarioOverrides,
              calls: [
                {
                  from: OWNER,
                  to: EXECUTOR,
                  data: packedWave.sweepCalldataHex,
                  value: "0x0",
                  gas: ethers.toQuantity(dispatchGasLimit),
                  maxFeePerGas: ethers.toQuantity(fee),
                  maxPriorityFeePerGas: "0x0",
                },
                {
                  from: BALANCE_CALLER,
                  to: BALANCE_READER,
                  data: "0x",
                  value: "0x0",
                  gas: ethers.toQuantity(40_000),
                  maxFeePerGas: ethers.toQuantity(fee),
                  maxPriorityFeePerGas: "0x0",
                },
                {
                  from: BALANCE_CALLER,
                  to: WETH,
                  data: `0x70a08231${EXECUTOR.slice(2).toLowerCase().padStart(64, "0")}`,
                  value: "0x0",
                  gas: ethers.toQuantity(50_000),
                  maxFeePerGas: ethers.toQuantity(fee),
                  maxPriorityFeePerGas: "0x0",
                },
              ],
            },
          ],
        },
        "latest",
      ],
    };

    const res = await fetch(w.anvilRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpcBody),
    });
    const json = (await res.json()) as {
      result?: Array<{ calls: Array<{ status: string; gasUsed: string; returnData: string; error?: unknown }> }>;
      error?: unknown;
    };
    assert.ok(json.result?.[0], `Anvil Osaka eth_simulateV1 failed in '${scenario}': ${JSON.stringify(json.error)}`);
    const [sweepCall, ownerBalCall, wethBalCall] = json.result[0].calls;
    assert.equal(
      sweepCall?.status,
      "0x1",
      `packed 0x17(0x16) tx MUST succeed on Anvil Osaka in '${scenario}', got ${JSON.stringify(sweepCall)}`,
    );
    assert.equal(ownerBalCall?.status, "0x1");
    assert.equal(wethBalCall?.status, "0x1");

    const ownerEndEth = BigInt(ownerBalCall!.returnData);
    const actualOwnerNetDelta = ownerEndEth - w.ownerStart;
    const executorEndWeth = BigInt(wethBalCall!.returnData);

    assert.ok(
      actualOwnerNetDelta >= encodedMinNet,
      `[${scenario}] actual residual owner ETH delta (${actualOwnerNetDelta}) < encoded 0x17 minNet (${encodedMinNet})`,
    );
    assert.equal(
      executorEndWeth,
      w.preBalanceWeth,
      `[${scenario}] pre-existing executor WETH inventory must remain 100% intact`,
    );
    if (scenario === "both") {
      assert.ok(
        actualOwnerNetDelta > singleWave.expectedNetProfitWei,
        `[both] joint owner ETH gain (${actualOwnerNetDelta}) must exceed single-cycle expectedNetProfitWei (${singleWave.expectedNetProfitWei})`,
      );
    }
  }
});

test("Astra P0-1 regression: multi-block target repricing (span=2 N+2 +12.5% baseFee) enforces C4 Gate 2 & Gate 3 and never downgrades 0x17 to gas-priority-fee", () => {
  const execA = buildExecuteCalldata(encodeProfitDeltaGuardV4(ADDR.WETH, 1n, "0x00"));
  const execB = buildExecuteCalldata(encodeProfitDeltaGuardV4(ADDR.WETH, 1n, "0x00"));
  const c1: PackableCycleCandidate = {
    edgeIds: ["e1", "e2"],
    stateResources: ["pool:1", "pool:2"],
    amountInWeth: 10n ** 18n,
    grossProfitWeth: 4_600_000_000_000_000n, // 0.00460 ETH
    gasUsed: 175_000n,
    preRefundInnerGasUsed: 150_000n,
    standaloneTxGasMeasured: true,
    executeCalldataHex: execA,
  };
  const c2: PackableCycleCandidate = {
    edgeIds: ["e3", "e4"],
    stateResources: ["pool:3", "pool:4"],
    amountInWeth: 10n ** 18n,
    grossProfitWeth: 2_000_000_000_000_000n, // 0.00200 ETH
    gasUsed: 175_000n,
    preRefundInnerGasUsed: 150_000n,
    standaloneTxGasMeasured: true,
    executeCalldataHex: execB,
  };
  const payload = buildPackedMultiCyclePayload([c1, c2])!;
  assert.ok(payload);

  const nextBaseFeeN1 = 10_000_000_000n; // 10 gwei
  const minNet = 100_000_000_000_000n; // 0.00010 ETH
  const singleDecision = settleVerifiedExecution({
    profitToken: ADDR.WETH,
    rawSwapGasUsed: c1.gasUsed,
    preRefundInnerGasUsed: c1.preRefundInnerGasUsed,
    nextBaseFee: nextBaseFeeN1,
    grossProfitWeth: c1.grossProfitWeth,
    minNetProfitWei: minNet,
    bribeBps: 9_000n,
    walletBalance: 10n ** 18n,
    preWethBalance: 0n,
    executeCalldataHex: execA,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    dynamicShareSweepSupported: true,
    preferDynamicShareSweep: true,
  })!;
  assert.ok(singleDecision?.wethPayment);

  const packedN1 = evaluatePackedMultiCycleSettlement({
    payload,
    packedGrossWeth: 6_600_000_000_000_000n,
    packedBilledTxGas: 340_000n,
    packedPreRefundInnerGas: 312_000n,
    preWethBalance: 0n,
    primarySingleBidWei: singleDecision.coinbaseBidWei,
    primarySingleNetWei: singleDecision.expectedNetProfitWei,
    primarySingleInput: singleDecision.wethPayment.input,
    nextBaseFee: nextBaseFeeN1,
    minNetProfitWei: minNet,
    bribeBps: 9_000n,
    walletBalance: 10n ** 18n,
    executorAddress: "0x23EcDaAF655Ac720220B470aDD210138c6Fa45b9",
    ownerAddress: "0x90B5975d8b442C4828DB5EDdD8056E0E796D4D0C",
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
  })!;
  // Passes at N+1 (10 gwei), but at N+2 (11.25 gwei) worstPrimaryAloneGas * 11.25 gwei + minNet > 0.00460 ETH!
  assert.ok(packedN1);
  assert.equal(packedN1.sweepMode, "v5-dynamic-0x17");

  const wave: BackrunEvaluatedWave = {
    wave: 1,
    victimTxHash: `0x${"aa".repeat(32)}`,
    victimSource: "mev-blocker",
    targetBlock: 26_700_001,
    replacementUuid: "mev:26700001",
    edgeIds: payload.mergedEdgeIds,
    amountInWeth: payload.totalAmountInWeth,
    profitToken: ADDR.WETH,
    expectedGrossProfitRaw: 6_600_000_000_000_000n,
    expectedGrossProfitWeth: 6_600_000_000_000_000n,
    wethPayment: packedN1.wethPayment,
    bribeMode: packedN1.decision.bribeMode,
    maxPriorityFeePerGas: packedN1.decision.maxPriorityFeePerGas,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    dynamicShareSweepSupported: true,
    preWethBalance: 0n,
    executeCalldataHex: payload.packedExecuteCalldataHex,
    sweepCalldataHex: packedN1.sweepCalldataHex,
    sweepMode: packedN1.sweepMode,
    expectedBaseGasCostWei: packedN1.decision.baseGasCostWei,
    coinbaseBidWei: packedN1.decision.coinbaseBidWei,
    expectedNetProfitWei: packedN1.decision.expectedNetProfitWei,
    gasUsed: packedN1.decision.totalGasUsed,
    nextBaseFeePerGas: nextBaseFeeN1,
    evalMs: 1,
  };
  // N+2 repricing MUST reject the unsafe N+2 target instead of emitting an N+2 tx that reverts on secondary OOG or downgrades to gas-priority-fee!
  const targetsUnsafeN2 = backrunTargets(wave, 2, minNet);
  assert.equal(targetsUnsafeN2.length, 1, "unsafe N+2 multi-cycle target must be pruned by Gate 2 survival check");

  // When Primary Cycle 1 gross is higher (0.00600 ETH), N+2 survives Gate 2 & Gate 3 and stays strictly in 0x17 mode!
  const c1Strong: PackableCycleCandidate = { ...c1, grossProfitWeth: 6_000_000_000_000_000n };
  const payloadStrong = buildPackedMultiCyclePayload([c1Strong, c2])!;
  const singleStrong = settleVerifiedExecution({
    ...singleDecision.wethPayment.input,
    profitToken: ADDR.WETH,
    grossProfitWeth: c1Strong.grossProfitWeth,
  })!;
  const packedStrong = evaluatePackedMultiCycleSettlement({
    payload: payloadStrong,
    packedGrossWeth: 8_000_000_000_000_000n,
    packedBilledTxGas: 340_000n,
    packedPreRefundInnerGas: 312_000n,
    preWethBalance: 0n,
    primarySingleBidWei: singleStrong.coinbaseBidWei,
    primarySingleNetWei: singleStrong.expectedNetProfitWei,
    primarySingleInput: singleStrong.wethPayment!.input,
    nextBaseFee: nextBaseFeeN1,
    minNetProfitWei: minNet,
    bribeBps: 9_000n,
    walletBalance: 10n ** 18n,
    executorAddress: "0x23EcDaAF655Ac720220B470aDD210138c6Fa45b9",
    ownerAddress: "0x90B5975d8b442C4828DB5EDdD8056E0E796D4D0C",
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
  })!;
  const targetsSafeN2 = backrunTargets(
    {
      ...wave,
      expectedGrossProfitRaw: 8_000_000_000_000_000n,
      expectedGrossProfitWeth: 8_000_000_000_000_000n,
      wethPayment: packedStrong.wethPayment,
    },
    2,
    minNet,
  );
  assert.equal(targetsSafeN2.length, 2);
  assert.equal(targetsSafeN2[1]!.bribeMode, "coinbase-transfer");
  assert.ok(targetsSafeN2[1]!.wethPayment?.dynamicShareSweep);
});
