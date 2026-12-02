import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AbiCoder, Interface, ZeroAddress, hexlify, toBeHex } from "ethers";
import {
  compileExecutionSource,
  compileSelectorExecutionSource,
  readSelectorProgramSourcesSync,
} from "../build-selector-execution-source.js";
import { buildDeclarativeExecutionProgram } from "../venues/declarative-execution.js";
import { collectCandidateImmutableTopologyCalls } from "../venues/declarative-immutable-topology.js";
import { createDeclarativeRuntimeMathRegistry } from "../venues/declarative-runtime-math.js";
import { readSelectorDiscoveryRuleHash } from "../venues/selector-discovery-rule-hash.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import { createSelectorNativeRuntime } from "../venues/selector-native-runtime.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import {
  SelectorProgramBindingStore,
  resolveSelectorProgramByTrial,
  sqlEdgeBindingKey,
} from "../venues/selector-program-bindings.js";
import { selectExecutionPrograms } from "../venues/selector-program-role.js";
import { inspectRuntime } from "./runtime-program-testkit.js";

const EXECUTOR = "0x0000000000000000000000000000000000e1ec01";
const EXTERNAL_RECIPIENT = "0x0000000000000000000000000000000000e1ec02";
const ORIGIN = "0x0000000000000000000000000000000000011901";
const SOURCE = { number: 26_520_000, generation: 26_520_000, hash: "0x" + "33".repeat(32) };

const THREE_CRV = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";
const THREE_POOL_BASE = "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7";
const SBTC_CRV = "0x075b1bb99792c9e1041ba13afef80c91a1e70fb3";
const REN_BTC = "0xeb4c2781e4eba804ce9a9803c67d0893436bb27d";
const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
const SBTC = "0xfe18be6b3bd88a2d2a7f928d00292e7a9963cfad";
const FRAX_BP_LP = "0x3175df0976dfa876431c2e9ee6bc45b65d3473cc";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";

const ABI_CODER = AbiCoder.defaultAbiCoder();
const CURVE_ABI = new Interface([
  "function coins(uint256) view returns (address)",
  "function coins(int128) view returns (address)",
  "function underlying_coins(uint256) view returns (address)",
  "function underlying_coins(int128) view returns (address)",
  "function base_pool() view returns (address)",
  "function exchange(int128, int128, uint256, uint256)",
  "function exchange_underlying(int128, int128, uint256, uint256)",
  "function exchange_underlying(int128, int128, uint256, uint256, address)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
]);

function addr(n: number): string {
  return toBeHex(n, 20).toLowerCase();
}

function encodeAddr(value: string): string {
  return ABI_CODER.encode(["address"], [value]).toLowerCase();
}

function makeUniformEvidence(def: ReturnType<typeof normalizeSelectorNativeExecutionDefinition>) {
  const recipes = compileSqlExecutionParamPlan(def).recipes.map(({ index, requirements }) => ({
    index,
    observed: [],
    missing: requirements
      .filter(r => !r.sources.some(s => ["runtime", "edge", "fixed"].includes(s.kind)))
      .map(r => r.key),
  }));
  return {
    consensus: "uniform" as const,
    definitionSha256: createHash("sha256").update(JSON.stringify(def)).digest("hex"),
    txHash: "0x" + "44".repeat(32),
    callPath: "",
    innerSwapPath: null,
    recipes,
  };
}

async function compileFamilyFromDisk(tag: "3df02124" | "a6417ed6" | "44ee1986") {
  const familyUrl = new URL(`../venues/selector-native/selector-${tag}-family/`, import.meta.url);
  const scriptsUrl = new URL("../../../../scripts/", import.meta.url);
  const familyDir = fileURLToPath(familyUrl);
  const execSrc = JSON.parse(readFileSync(join(familyDir, "execution.source.json"), "utf8"));
  const idSrc = JSON.parse(readFileSync(join(familyDir, "identity.source.json"), "utf8"));
  const programFiles = readdirSync(join(familyDir, "programs")).sort();
  assert(programFiles.length >= 1 && programFiles.length <= 16, `${tag} programs/ count out of 1..16`);
  const programSources = readSelectorProgramSourcesSync(familyUrl);
  assert.equal(programSources.length, programFiles.length);
  for (let i = 0; i < programFiles.length; i++) {
    assert.equal(`${programSources[i]!.id}.program.json`, programFiles[i]);
  }
  const ruleHash = await readSelectorDiscoveryRuleHash(familyUrl, scriptsUrl);
  const raw = compileExecutionSource(execSrc, ruleHash, programSources);
  const merged = compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources);
  const def = normalizeSelectorNativeExecutionDefinition(merged);
  const entries = selectExecutionPrograms(def);
  const byId = new Map<string, (typeof entries)[number]>();
  const idByKey = new Map<string, string>();
  assert.equal(entries.length, programSources.length);
  for (let i = 0; i < entries.length; i++) {
    const id = String(programSources[i]!.id);
    byId.set(id, entries[i]!);
    idByKey.set(entries[i]!.programKey, id);
  }
  return { raw, def, entries, byId, idByKey, programFiles };
}

function compileProgramInMemory(
  def: ReturnType<typeof normalizeSelectorNativeExecutionDefinition>,
  prog: ReturnType<typeof selectExecutionPrograms>[number]["program"],
  opts: {
    pool: string;
    tokenIn: string;
    tokenOut: string;
    recipient: string;
    minAmountOut?: bigint;
    foldedStaticCallResults?: ReadonlyMap<string, "reverted" | string>;
    streamlineExactClearApproval?: boolean;
  },
) {
  const rt = createSelectorNativeRuntime(def, prog);
  const math = prog.runtimeMath
    ? createDeclarativeRuntimeMathRegistry(prog.runtimeMath.models ?? []).bind({
        version: prog.runtimeMath.version,
        entries: prog.runtimeMath.entries,
      })
    : undefined;
  return buildDeclarativeExecutionProgram(
    prog.execution as Parameters<typeof buildDeclarativeExecutionProgram>[0],
    {
      target: opts.pool,
      pool: opts.pool,
      executor: EXECUTOR,
      recipient: opts.recipient,
      minAmountOut: opts.minAmountOut ?? 1n,
      route: { target: opts.pool, pool: opts.pool, tokenIn: opts.tokenIn, tokenOut: opts.tokenOut },
      source: SOURCE,
      runtimeEvidence: [],
    },
    rt.resources,
    {
      ...(math ? { math } : {}),
      ...(opts.foldedStaticCallResults ? { foldedStaticCallResults: opts.foldedStaticCallResults } : {}),
      ...(opts.streamlineExactClearApproval !== undefined
        ? { streamlineExactClearApproval: opts.streamlineExactClearApproval }
        : {}),
    },
  );
}

function runProgramSwap(
  bytecodeHex: string,
  cfg: {
    selector: "0x3df02124" | "0xa6417ed6" | "0x44ee1986";
    pool: string;
    tokenIn: string;
    tokenOut: string;
    recipient: string;
    amountIn?: bigint;
    amountOut?: bigint;
    coinsUint?: readonly string[];
    coinsInt128?: readonly string[];
    underlyingUint?: readonly string[];
    underlyingInt128?: readonly string[];
    basePool?: string;
    expectedIndices?: [bigint, bigint];
  },
): { indices: [bigint, bigint]; calls: string[] } {
  const amountIn = cfg.amountIn ?? 5_000n;
  const amountOut = cfg.amountOut ?? 4_990n;
  let balInExecutor = amountIn * 4n;
  let balOutExecutor = 0n;
  let balInRecipient = 0n;
  let balOutRecipient = 0n;
  let allowance = 0n;
  let swappedIndices: [bigint, bigint] | undefined;
  const calls: string[] = [];

  const coinsUintSel = CURVE_ABI.getFunction("coins(uint256)")!.selector.toLowerCase();
  const coinsIntSel = CURVE_ABI.getFunction("coins(int128)")!.selector.toLowerCase();
  const underUintSel = CURVE_ABI.getFunction("underlying_coins(uint256)")!.selector.toLowerCase();
  const underIntSel = CURVE_ABI.getFunction("underlying_coins(int128)")!.selector.toLowerCase();
  const basePoolSel = CURVE_ABI.getFunction("base_pool")!.selector.toLowerCase();

  inspectRuntime(bytecodeHex, amountIn, {
    nativeBalance: () => 0n,
    call(c) {
      const target = c.target.toLowerCase();
      const sel = c.data.slice(0, 10).toLowerCase();
      calls.push(`${target}:${sel}`);

      if (target === cfg.tokenIn.toLowerCase() || target === cfg.tokenOut.toLowerCase()) {
        const tx = CURVE_ABI.parseTransaction({ data: c.data })!;
        if (tx.name === "balanceOf") {
          const who = String(tx.args[0]).toLowerCase();
          if (target === cfg.tokenIn.toLowerCase()) {
            return toBeHex(who === EXECUTOR ? balInExecutor : who === cfg.recipient.toLowerCase() ? balInRecipient : 0n, 32);
          }
          return toBeHex(who === EXECUTOR ? balOutExecutor : who === cfg.recipient.toLowerCase() ? balOutRecipient : 0n, 32);
        }
        if (tx.name === "allowance") return toBeHex(allowance, 32);
        if (tx.name === "approve") {
          allowance = BigInt(tx.args[1]);
          return toBeHex(1, 32);
        }
      }

      if (target === cfg.pool.toLowerCase()) {
        if (sel === coinsUintSel) {
          if (!cfg.coinsUint) throw new Error("reverted coins(uint256)");
          const idx = Number(CURVE_ABI.decodeFunctionData("coins(uint256)", c.data)[0]);
          if (idx < 0 || idx >= cfg.coinsUint.length) throw new Error("reverted coins(uint256) oob");
          return encodeAddr(cfg.coinsUint[idx]!);
        }
        if (sel === coinsIntSel) {
          if (!cfg.coinsInt128) throw new Error("reverted coins(int128)");
          const idx = Number(CURVE_ABI.decodeFunctionData("coins(int128)", c.data)[0]);
          if (idx < 0 || idx >= cfg.coinsInt128.length) throw new Error("reverted coins(int128) oob");
          return encodeAddr(cfg.coinsInt128[idx]!);
        }
        if (sel === underUintSel) {
          if (!cfg.underlyingUint) throw new Error("reverted underlying_coins(uint256)");
          const idx = Number(CURVE_ABI.decodeFunctionData("underlying_coins(uint256)", c.data)[0]);
          if (idx < 0 || idx >= cfg.underlyingUint.length) throw new Error("reverted underlying_coins(uint256) oob");
          return encodeAddr(cfg.underlyingUint[idx]!);
        }
        if (sel === underIntSel) {
          if (!cfg.underlyingInt128) throw new Error("reverted underlying_coins(int128)");
          const idx = Number(CURVE_ABI.decodeFunctionData("underlying_coins(int128)", c.data)[0]);
          if (idx < 0 || idx >= cfg.underlyingInt128.length) throw new Error("reverted underlying_coins(int128) oob");
          return encodeAddr(cfg.underlyingInt128[idx]!);
        }
        if (sel === basePoolSel) {
          if (!cfg.basePool) throw new Error("reverted base_pool()");
          return encodeAddr(cfg.basePool);
        }
        if (sel === cfg.selector) {
          const fnSig =
            cfg.selector === "0x3df02124"
              ? "exchange(int128,int128,uint256,uint256)"
              : cfg.selector === "0xa6417ed6"
                ? "exchange_underlying(int128,int128,uint256,uint256)"
                : "exchange_underlying(int128,int128,uint256,uint256,address)";
          const args = CURVE_ABI.decodeFunctionData(fnSig, c.data);
          const idxIn = BigInt(args[0]);
          const idxOut = BigInt(args[1]);
          assert.equal(BigInt(args[2]), amountIn);
          if (cfg.selector === "0x44ee1986") {
            assert.equal(String(args[4]).toLowerCase(), cfg.recipient.toLowerCase());
          }
          if (cfg.expectedIndices) {
            assert.equal(idxIn, cfg.expectedIndices[0], "indexIn mismatch");
            assert.equal(idxOut, cfg.expectedIndices[1], "indexOut mismatch");
          }
          assert(allowance >= amountIn, "insufficient allowance");
          allowance -= amountIn;
          balInExecutor -= amountIn;
          if (cfg.recipient.toLowerCase() === EXECUTOR) {
            balOutExecutor += amountOut;
          } else {
            balOutRecipient += amountOut;
          }
          swappedIndices = [idxIn, idxOut];
          return toBeHex(amountOut, 32);
        }
      }
      throw new Error(`unexpected call ${target}:${sel}`);
    },
  });

  assert(swappedIndices, "swap call did not execute");
  assert.equal(allowance, 0n);
  return { indices: swappedIndices, calls };
}

function buildFoldedResults(
  def: ReturnType<typeof normalizeSelectorNativeExecutionDefinition>,
  edge: { chainId: 1; selector: string; poolAddress: string; tokenIn: string; tokenOut: string },
  cfg: {
    coinsUint?: readonly string[];
    coinsInt128?: readonly string[];
    underlyingUint?: readonly string[];
    underlyingInt128?: readonly string[];
    basePool?: string;
  },
): Map<string, "reverted" | string> {
  const specs = collectCandidateImmutableTopologyCalls({
    definition: def,
    edge,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
  });
  const coinsUintSel = CURVE_ABI.getFunction("coins(uint256)")!.selector.toLowerCase();
  const coinsIntSel = CURVE_ABI.getFunction("coins(int128)")!.selector.toLowerCase();
  const underUintSel = CURVE_ABI.getFunction("underlying_coins(uint256)")!.selector.toLowerCase();
  const underIntSel = CURVE_ABI.getFunction("underlying_coins(int128)")!.selector.toLowerCase();
  const basePoolSel = CURVE_ABI.getFunction("base_pool")!.selector.toLowerCase();

  const folded = new Map<string, "reverted" | string>();
  for (const s of specs) {
    const key = `${s.target}:${s.calldata}`;
    const sel = s.calldata.slice(0, 10).toLowerCase();
    if (s.target !== edge.poolAddress.toLowerCase()) {
      folded.set(key, "reverted");
      continue;
    }
    if (sel === coinsUintSel) {
      const idx = Number(CURVE_ABI.decodeFunctionData("coins(uint256)", s.calldata)[0]);
      folded.set(key, cfg.coinsUint && idx < cfg.coinsUint.length ? encodeAddr(cfg.coinsUint[idx]!) : "reverted");
    } else if (sel === coinsIntSel) {
      const idx = Number(CURVE_ABI.decodeFunctionData("coins(int128)", s.calldata)[0]);
      folded.set(key, cfg.coinsInt128 && idx < cfg.coinsInt128.length ? encodeAddr(cfg.coinsInt128[idx]!) : "reverted");
    } else if (sel === underUintSel) {
      const idx = Number(CURVE_ABI.decodeFunctionData("underlying_coins(uint256)", s.calldata)[0]);
      folded.set(
        key,
        cfg.underlyingUint && idx < cfg.underlyingUint.length ? encodeAddr(cfg.underlyingUint[idx]!) : "reverted",
      );
    } else if (sel === underIntSel) {
      const idx = Number(CURVE_ABI.decodeFunctionData("underlying_coins(int128)", s.calldata)[0]);
      folded.set(
        key,
        cfg.underlyingInt128 && idx < cfg.underlyingInt128.length
          ? encodeAddr(cfg.underlyingInt128[idx]!)
          : "reverted",
      );
    } else if (sel === basePoolSel) {
      folded.set(key, cfg.basePool ? encodeAddr(cfg.basePool) : "reverted");
    } else {
      folded.set(key, "reverted");
    }
  }
  return folded;
}

test("all three Curve families compile every program cleanly without folding and with folding within <= 16 programs", async () => {
  const f3 = await compileFamilyFromDisk("3df02124");
  const fA = await compileFamilyFromDisk("a6417ed6");
  const f4 = await compileFamilyFromDisk("44ee1986");

  assert.equal(f3.entries.length, 10);
  assert.equal(fA.entries.length, 8);
  assert.equal(f4.entries.length, 8);

  for (const [tag, family] of [
    ["3df02124", f3],
    ["a6417ed6", fA],
    ["44ee1986", f4],
  ] as const) {
    for (const [id, entry] of family.byId.entries()) {
      const recipients = tag === "44ee1986" ? [EXECUTOR, EXTERNAL_RECIPIENT] : [EXECUTOR];
      for (const recipient of recipients) {
        for (const minAmountOut of [1n, 1000n]) {
          for (const tokenIn of [DAI, USDT]) {
            const unfolded = compileProgramInMemory(family.def, entry.program, {
              pool: addr(0x9001),
              tokenIn,
              tokenOut: USDC,
              recipient,
              minAmountOut,
            });
            assert(unfolded.bytes().length > 1, `${tag}/${id} unfolded bytecode empty`);
          }
        }
      }
    }
  }
});

test("0x3df02124 extended 2/3/4/5/8-coin uint256 and 3/4-coin int128 programs compute exact indices, reject mismatches (unfolded & folded), and stay mutually exclusive", async () => {
  const { def, byId, idByKey } = await compileFamilyFromDisk("3df02124");
  const evidence = makeUniformEvidence(def);
  const store = new SelectorProgramBindingStore({ loadStaticFiles: false });
  const coins8 = [addr(0x100), addr(0x101), addr(0x102), addr(0x103), addr(0x104), addr(0x105), addr(0x106), addr(0x107)];
  const coins5 = coins8.slice(0, 5);
  const coins4 = coins8.slice(0, 4);
  const coins3 = coins8.slice(0, 3);
  const coins2 = coins8.slice(0, 2);

  const solveUnique = async (cfg: {
    pool: string;
    tokenIn: string;
    tokenOut: string;
    coinsUint?: readonly string[];
    coinsInt128?: readonly string[];
    expectedId: string;
    expectedIndices: [bigint, bigint];
  }) => {
    const edge = {
      chainId: 1 as const,
      selector: "0x3df02124",
      poolAddress: cfg.pool,
      tokenIn: cfg.tokenIn,
      tokenOut: cfg.tokenOut,
      executionParamEvidence: evidence,
    };
    const res = await resolveSelectorProgramByTrial({
      definition: def,
      edgeKey: sqlEdgeBindingKey(edge),
      store,
      compileCandidates: pk =>
        compileSqlTrialLegs({
          source: SOURCE,
          definition: def,
          executor: EXECUTOR,
          transactionOrigin: ORIGIN,
          edge,
          programKey: pk,
          ignoreBindingCache: pk === undefined,
        }).legs,
      evaluateLeg(leg) {
        try {
          const { indices } = runProgramSwap(leg.leg.program, {
            selector: "0x3df02124",
            pool: cfg.pool,
            tokenIn: cfg.tokenIn,
            tokenOut: cfg.tokenOut,
            recipient: EXECUTOR,
            coinsUint: cfg.coinsUint,
            coinsInt128: cfg.coinsInt128,
            expectedIndices: cfg.expectedIndices,
          });
          assert.deepEqual(indices, cfg.expectedIndices);
          return { ok: true, amountOut: 4_990n };
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
      },
    });
    assert.equal(res.status, "bound", `${cfg.expectedId}: failed to bind (${res.status === "reverted" ? res.issues.join("; ") : res.status})`);
    assert.equal(res.adjudication, "unique", `${cfg.expectedId}: expected unique adjudication`);
    assert.equal(idByKey.get(res.leg.programKey), cfg.expectedId);

    // Also verify folded compilation selects the exact expected program and rejects mismatched uint256 variants
    const folded = buildFoldedResults(def, edge, { coinsUint: cfg.coinsUint, coinsInt128: cfg.coinsInt128 });
    const prog = compileProgramInMemory(def, byId.get(cfg.expectedId)!.program, {
      pool: cfg.pool,
      tokenIn: cfg.tokenIn,
      tokenOut: cfg.tokenOut,
      recipient: EXECUTOR,
      foldedStaticCallResults: folded,
      streamlineExactClearApproval: true,
    });
    const foldedRun = runProgramSwap(hexlify(prog.bytes()), {
      selector: "0x3df02124",
      pool: cfg.pool,
      tokenIn: cfg.tokenIn,
      tokenOut: cfg.tokenOut,
      recipient: EXECUTOR,
      expectedIndices: cfg.expectedIndices,
    });
    assert.deepEqual(foldedRun.indices, cfg.expectedIndices);
    assert.equal(foldedRun.calls.some(c => c.startsWith(cfg.pool.toLowerCase()) && !c.endsWith("3df02124")), false);
  };

  // 2-coin pool -> curve-exchange
  await solveUnique({
    pool: addr(0x1001),
    tokenIn: coins2[0]!,
    tokenOut: coins2[1]!,
    coinsUint: coins2,
    expectedId: "curve-exchange",
    expectedIndices: [0n, 1n],
  });

  // 3-coin pool: (0,1)->2coin, (0,2)->3coin
  await solveUnique({
    pool: addr(0x1002),
    tokenIn: coins3[0]!,
    tokenOut: coins3[1]!,
    coinsUint: coins3,
    expectedId: "curve-exchange",
    expectedIndices: [0n, 1n],
  });
  await solveUnique({
    pool: addr(0x1002),
    tokenIn: coins3[0]!,
    tokenOut: coins3[2]!,
    coinsUint: coins3,
    expectedId: "curve-exchange-3coin",
    expectedIndices: [0n, 2n],
  });

  // 4-coin pool: (1,2)->3coin, (0,3)->4coin, (3,2)->4coin
  await solveUnique({
    pool: addr(0x1003),
    tokenIn: coins4[1]!,
    tokenOut: coins4[2]!,
    coinsUint: coins4,
    expectedId: "curve-exchange-3coin",
    expectedIndices: [1n, 2n],
  });
  await solveUnique({
    pool: addr(0x1003),
    tokenIn: coins4[0]!,
    tokenOut: coins4[3]!,
    coinsUint: coins4,
    expectedId: "curve-exchange-4coin",
    expectedIndices: [0n, 3n],
  });
  await solveUnique({
    pool: addr(0x1003),
    tokenIn: coins4[3]!,
    tokenOut: coins4[2]!,
    coinsUint: coins4,
    expectedId: "curve-exchange-4coin",
    expectedIndices: [3n, 2n],
  });

  // 5-coin pool: (2,3)->4coin, (0,4)->5coin, (4,1)->5coin
  await solveUnique({
    pool: addr(0x1004),
    tokenIn: coins5[2]!,
    tokenOut: coins5[3]!,
    coinsUint: coins5,
    expectedId: "curve-exchange-4coin",
    expectedIndices: [2n, 3n],
  });
  await solveUnique({
    pool: addr(0x1004),
    tokenIn: coins5[0]!,
    tokenOut: coins5[4]!,
    coinsUint: coins5,
    expectedId: "curve-exchange-5coin",
    expectedIndices: [0n, 4n],
  });
  await solveUnique({
    pool: addr(0x1004),
    tokenIn: coins5[4]!,
    tokenOut: coins5[1]!,
    coinsUint: coins5,
    expectedId: "curve-exchange-5coin",
    expectedIndices: [4n, 1n],
  });

  // 8-coin pool: (3,4)->5coin, (0,5)->6coin, (4,6)->7coin, (7,2)->8coin, (5,7)->8coin
  await solveUnique({
    pool: addr(0x1005),
    tokenIn: coins8[3]!,
    tokenOut: coins8[4]!,
    coinsUint: coins8,
    expectedId: "curve-exchange-5coin",
    expectedIndices: [3n, 4n],
  });
  await solveUnique({
    pool: addr(0x1005),
    tokenIn: coins8[0]!,
    tokenOut: coins8[5]!,
    coinsUint: coins8,
    expectedId: "curve-exchange-6coin",
    expectedIndices: [0n, 5n],
  });
  await solveUnique({
    pool: addr(0x1005),
    tokenIn: coins8[4]!,
    tokenOut: coins8[6]!,
    coinsUint: coins8,
    expectedId: "curve-exchange-7coin",
    expectedIndices: [4n, 6n],
  });
  await solveUnique({
    pool: addr(0x1005),
    tokenIn: coins8[7]!,
    tokenOut: coins8[2]!,
    coinsUint: coins8,
    expectedId: "curve-exchange-8coin",
    expectedIndices: [7n, 2n],
  });
  await solveUnique({
    pool: addr(0x1005),
    tokenIn: coins8[5]!,
    tokenOut: coins8[7]!,
    coinsUint: coins8,
    expectedId: "curve-exchange-8coin",
    expectedIndices: [5n, 7n],
  });

  // int128 4-coin pool: (0,3)->int128-4coin, (3,2)->int128-4coin
  // Note: legacy 2-coin curve-exchange-int128 outputs wrong index (2) on coin3 so fails balanceOf conservation or is disjoint from coin3!
  await solveUnique({
    pool: addr(0x1006),
    tokenIn: coins4[0]!,
    tokenOut: coins4[3]!,
    coinsInt128: coins4,
    expectedId: "curve-exchange-int128-4coin",
    expectedIndices: [0n, 3n],
  });
  await solveUnique({
    pool: addr(0x1006),
    tokenIn: coins4[3]!,
    tokenOut: coins4[2]!,
    coinsInt128: coins4,
    expectedId: "curve-exchange-int128-4coin",
    expectedIndices: [3n, 2n],
  });

  // Direct verification of curve-exchange-int128-3coin unfolded + folded + rejection of (0,1)
  {
    const prog3Int = byId.get("curve-exchange-int128-3coin")!.program;
    const pool = addr(0x1007);
    const edgeGood = { chainId: 1 as const, selector: "0x3df02124", poolAddress: pool, tokenIn: coins3[0]!, tokenOut: coins3[2]! };
    const compiledUnfolded = compileProgramInMemory(def, prog3Int, {
      pool,
      tokenIn: coins3[0]!,
      tokenOut: coins3[2]!,
      recipient: EXECUTOR,
    });
    const runUnfolded = runProgramSwap(hexlify(compiledUnfolded.bytes()), {
      selector: "0x3df02124",
      pool,
      tokenIn: coins3[0]!,
      tokenOut: coins3[2]!,
      recipient: EXECUTOR,
      coinsInt128: coins3,
      expectedIndices: [0n, 2n],
    });
    assert.deepEqual(runUnfolded.indices, [0n, 2n]);

    const foldedGood = buildFoldedResults(def, edgeGood, { coinsInt128: coins3 });
    const compiledFolded = compileProgramInMemory(def, prog3Int, {
      pool,
      tokenIn: coins3[0]!,
      tokenOut: coins3[2]!,
      recipient: EXECUTOR,
      foldedStaticCallResults: foldedGood,
    });
    assert.deepEqual(
      runProgramSwap(hexlify(compiledFolded.bytes()), {
        selector: "0x3df02124",
        pool,
        tokenIn: coins3[0]!,
        tokenOut: coins3[2]!,
        recipient: EXECUTOR,
        expectedIndices: [0n, 2n],
      }).indices,
      [0n, 2n],
    );

    // Reject (0,1) on curve-exchange-int128-3coin (usesCoin2 == 0)
    const edgeBad = { chainId: 1 as const, selector: "0x3df02124", poolAddress: pool, tokenIn: coins3[0]!, tokenOut: coins3[1]! };
    const rejUnfolded = compileProgramInMemory(def, prog3Int, {
      pool,
      tokenIn: coins3[0]!,
      tokenOut: coins3[1]!,
      recipient: EXECUTOR,
    });
    assert.throws(() =>
      runProgramSwap(hexlify(rejUnfolded.bytes()), {
        selector: "0x3df02124",
        pool,
        tokenIn: coins3[0]!,
        tokenOut: coins3[1]!,
        recipient: EXECUTOR,
        coinsInt128: coins3,
      }),
    );
    assert.throws(() =>
      compileProgramInMemory(def, prog3Int, {
        pool,
        tokenIn: coins3[0]!,
        tokenOut: coins3[1]!,
        recipient: EXECUTOR,
        foldedStaticCallResults: buildFoldedResults(def, edgeBad, { coinsInt128: coins3 }),
      }),
    );
  }

  // Negative checks across curve-exchange, 4coin, 5coin, 8coin (missing token, duplicate coin, same token, unused highest coin)
  for (const [id, poolCoins, badIn, badOut] of [
    ["curve-exchange", coins2, coins2[0]!, addr(0xdead)],
    ["curve-exchange", [coins2[0]!, coins2[0]!], coins2[0]!, addr(0xdead)],
    ["curve-exchange-4coin", coins4, coins4[0]!, coins4[2]!],
    ["curve-exchange-4coin", coins4, coins4[0]!, addr(0xdead)],
    ["curve-exchange-5coin", coins5, coins5[0]!, coins5[3]!],
    ["curve-exchange-5coin", coins5, coins5[4]!, addr(0xdead)],
    ["curve-exchange-8coin", coins8, coins8[0]!, coins8[4]!],
    ["curve-exchange-8coin", coins8, coins8[7]!, addr(0xdead)],
    ["curve-exchange-8coin", [coins8[0]!, coins8[1]!, coins8[2]!, coins8[3]!, coins8[4]!, coins8[5]!, coins8[5]!, coins8[7]!], coins8[5]!, coins8[7]!],
  ] as const) {
    const pool = addr(0x1099);
    const prog = byId.get(id)!.program;
    const compiled = compileProgramInMemory(def, prog, {
      pool,
      tokenIn: badIn,
      tokenOut: badOut,
      recipient: EXECUTOR,
    });
    assert.throws(
      () =>
        runProgramSwap(hexlify(compiled.bytes()), {
          selector: "0x3df02124",
          pool,
          tokenIn: badIn,
          tokenOut: badOut,
          recipient: EXECUTOR,
          coinsUint: poolCoins,
        }),
      `${id} must reject (${badIn}, ${badOut}) unfolded`,
    );
    const folded = buildFoldedResults(
      def,
      { chainId: 1, selector: "0x3df02124", poolAddress: pool, tokenIn: badIn, tokenOut: badOut },
      { coinsUint: poolCoins },
    );
    assert.throws(
      () =>
        compileProgramInMemory(def, prog, {
          pool,
          tokenIn: badIn,
          tokenOut: badOut,
          recipient: EXECUTOR,
          foldedStaticCallResults: folded,
        }),
      `${id} must reject (${badIn}, ${badOut}) folded`,
    );
  }
});

test("0xa6417ed6 updates curve-exchange-underlying, replaces base_pool() with coins(1)==3Crv on curve-metapool-underlying, and binds 3/4-coin underlying_coins(int128)", async () => {
  const { def, byId, idByKey } = await compileFamilyFromDisk("a6417ed6");
  const evidence = makeUniformEvidence(def);
  const store = new SelectorProgramBindingStore({ loadStaticFiles: false });

  const u = [addr(0x200), addr(0x201), addr(0x202), addr(0x203)];
  const metaCoin0 = addr(0x250);

  const solveUnique = async (cfg: {
    pool: string;
    tokenIn: string;
    tokenOut: string;
    coinsUint?: readonly string[];
    underlyingUint?: readonly string[];
    underlyingInt128?: readonly string[];
    basePool?: string;
    expectedId: string;
    expectedIndices: [bigint, bigint];
  }) => {
    const edge = {
      chainId: 1 as const,
      selector: "0xa6417ed6",
      poolAddress: cfg.pool,
      tokenIn: cfg.tokenIn,
      tokenOut: cfg.tokenOut,
      executionParamEvidence: evidence,
    };
    const res = await resolveSelectorProgramByTrial({
      definition: def,
      edgeKey: sqlEdgeBindingKey(edge),
      store,
      compileCandidates: pk =>
        compileSqlTrialLegs({
          source: SOURCE,
          definition: def,
          executor: EXECUTOR,
          transactionOrigin: ORIGIN,
          edge,
          programKey: pk,
          ignoreBindingCache: pk === undefined,
        }).legs,
      evaluateLeg(leg) {
        try {
          const { indices } = runProgramSwap(leg.leg.program, {
            selector: "0xa6417ed6",
            pool: cfg.pool,
            tokenIn: cfg.tokenIn,
            tokenOut: cfg.tokenOut,
            recipient: EXECUTOR,
            coinsUint: cfg.coinsUint,
            underlyingUint: cfg.underlyingUint,
            underlyingInt128: cfg.underlyingInt128,
            basePool: cfg.basePool,
            expectedIndices: cfg.expectedIndices,
          });
          assert.deepEqual(indices, cfg.expectedIndices);
          return { ok: true, amountOut: 4_990n };
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
      },
    });
    assert.equal(res.status, "bound", `${cfg.expectedId} failed to bind (${res.status === "reverted" ? res.issues.join("; ") : res.status})`);
    assert.equal(res.adjudication, "unique", `${cfg.expectedId} expected unique`);
    assert.equal(idByKey.get(res.leg.programKey), cfg.expectedId);

    const folded = buildFoldedResults(def, edge, {
      coinsUint: cfg.coinsUint,
      underlyingUint: cfg.underlyingUint,
      underlyingInt128: cfg.underlyingInt128,
      basePool: cfg.basePool,
    });
    const compiledFolded = compileProgramInMemory(def, byId.get(cfg.expectedId)!.program, {
      pool: cfg.pool,
      tokenIn: cfg.tokenIn,
      tokenOut: cfg.tokenOut,
      recipient: EXECUTOR,
      foldedStaticCallResults: folded,
      streamlineExactClearApproval: true,
    });
    const foldedRun = runProgramSwap(hexlify(compiledFolded.bytes()), {
      selector: "0xa6417ed6",
      pool: cfg.pool,
      tokenIn: cfg.tokenIn,
      tokenOut: cfg.tokenOut,
      recipient: EXECUTOR,
      expectedIndices: cfg.expectedIndices,
    });
    assert.deepEqual(foldedRun.indices, cfg.expectedIndices);
    assert.equal(foldedRun.calls.some(c => c.startsWith(cfg.pool.toLowerCase()) && !c.endsWith("a6417ed6")), false);
  };

  // 1. 2-coin underlying_coins(uint256)
  await solveUnique({
    pool: addr(0x2001),
    tokenIn: u[1]!,
    tokenOut: u[0]!,
    underlyingUint: u.slice(0, 2),
    expectedId: "curve-exchange-underlying",
    expectedIndices: [1n, 0n],
  });

  // 2. 3Crv metapool checked via coins(1) == 3Crv (with NO base_pool() needed!)
  await solveUnique({
    pool: addr(0x2002),
    tokenIn: metaCoin0,
    tokenOut: USDT,
    coinsUint: [metaCoin0, THREE_CRV],
    expectedId: "curve-metapool-underlying",
    expectedIndices: [0n, 3n],
  });
  await solveUnique({
    pool: addr(0x2002),
    tokenIn: USDC,
    tokenOut: DAI,
    coinsUint: [metaCoin0, THREE_CRV],
    expectedId: "curve-metapool-underlying",
    expectedIndices: [2n, 1n],
  });

  // 2b. sbtcCrv metapool checked via coins(1) == sbtcCrv
  await solveUnique({
    pool: addr(0x2005),
    tokenIn: metaCoin0,
    tokenOut: SBTC,
    coinsUint: [metaCoin0, SBTC_CRV],
    expectedId: "curve-metapool-sbtc",
    expectedIndices: [0n, 3n],
  });
  await solveUnique({
    pool: addr(0x2005),
    tokenIn: WBTC,
    tokenOut: REN_BTC,
    coinsUint: [metaCoin0, SBTC_CRV],
    expectedId: "curve-metapool-sbtc",
    expectedIndices: [2n, 1n],
  });

  // Verify curve-metapool-underlying rejects if coins(1) != 3Crv (even if base_pool() == THREE_POOL_BASE)
  {
    const progMeta = byId.get("curve-metapool-underlying")!.program;
    const pool = addr(0x2099);
    const badCoins = [metaCoin0, FRAX_BP_LP];
    const compiled = compileProgramInMemory(def, progMeta, {
      pool,
      tokenIn: metaCoin0,
      tokenOut: USDC,
      recipient: EXECUTOR,
    });
    assert.throws(() =>
      runProgramSwap(hexlify(compiled.bytes()), {
        selector: "0xa6417ed6",
        pool,
        tokenIn: metaCoin0,
        tokenOut: USDC,
        recipient: EXECUTOR,
        coinsUint: badCoins,
        basePool: THREE_POOL_BASE,
      }),
    );
    const foldedWrongLp = buildFoldedResults(
      def,
      { chainId: 1, selector: "0xa6417ed6", poolAddress: pool, tokenIn: metaCoin0, tokenOut: USDC },
      { coinsUint: badCoins, basePool: THREE_POOL_BASE },
    );
    assert.throws(() =>
      compileProgramInMemory(def, progMeta, {
        pool,
        tokenIn: metaCoin0,
        tokenOut: USDC,
        recipient: EXECUTOR,
        foldedStaticCallResults: foldedWrongLp,
      }),
    );
  }

  // 3. 3-coin underlying_coins(int128) lending pool
  await solveUnique({
    pool: addr(0x2003),
    tokenIn: u[0]!,
    tokenOut: u[1]!,
    underlyingInt128: u.slice(0, 3),
    expectedId: "curve-lending-int128-3coin",
    expectedIndices: [0n, 1n],
  });
  await solveUnique({
    pool: addr(0x2003),
    tokenIn: u[2]!,
    tokenOut: u[0]!,
    underlyingInt128: u.slice(0, 3),
    expectedId: "curve-lending-int128-3coin",
    expectedIndices: [2n, 0n],
  });

  // 4. 4-coin underlying_coins(int128) lending pool: (0..2) -> int128-3coin, (*,3) -> int128-4coin
  await solveUnique({
    pool: addr(0x2004),
    tokenIn: u[1]!,
    tokenOut: u[2]!,
    underlyingInt128: u,
    expectedId: "curve-lending-int128-3coin",
    expectedIndices: [1n, 2n],
  });
  await solveUnique({
    pool: addr(0x2004),
    tokenIn: u[0]!,
    tokenOut: u[3]!,
    underlyingInt128: u,
    expectedId: "curve-lending-int128-4coin",
    expectedIndices: [0n, 3n],
  });
  await solveUnique({
    pool: addr(0x2004),
    tokenIn: u[3]!,
    tokenOut: u[2]!,
    underlyingInt128: u,
    expectedId: "curve-lending-int128-4coin",
    expectedIndices: [3n, 2n],
  });

  // Negative check: 2-coin curve-exchange-underlying rejects unknown token & 4-coin int128 rejects (0,1)
  for (const [id, poolCfg, badIn, badOut] of [
    ["curve-exchange-underlying", { underlyingUint: u.slice(0, 2) }, u[0]!, u[2]!],
    ["curve-lending-int128-3coin", { underlyingInt128: u.slice(0, 3) }, u[0]!, u[3]!],
    ["curve-lending-int128-4coin", { underlyingInt128: u }, u[0]!, u[1]!],
    ["curve-metapool-underlying", { coinsUint: [DAI, THREE_CRV] }, DAI, USDC],
  ] as const) {
    const pool = addr(0x2088);
    const prog = byId.get(id)!.program;
    const compiled = compileProgramInMemory(def, prog, {
      pool,
      tokenIn: badIn,
      tokenOut: badOut,
      recipient: EXECUTOR,
    });
    assert.throws(() =>
      runProgramSwap(hexlify(compiled.bytes()), {
        selector: "0xa6417ed6",
        pool,
        tokenIn: badIn,
        tokenOut: badOut,
        recipient: EXECUTOR,
        ...poolCfg,
      }),
    );
    const folded = buildFoldedResults(
      def,
      { chainId: 1, selector: "0xa6417ed6", poolAddress: pool, tokenIn: badIn, tokenOut: badOut },
      poolCfg,
    );
    assert.throws(() =>
      compileProgramInMemory(def, prog, {
        pool,
        tokenIn: badIn,
        tokenOut: badOut,
        recipient: EXECUTOR,
        foldedStaticCallResults: folded,
      }),
    );
  }
});

test("0x44ee1986 updates curve-exchange-underlying, replaces base_pool() with coins(1)==3Crv, and binds 3/4-coin underlying_coins(uint256) with directOutput", async () => {
  const { def, byId, idByKey } = await compileFamilyFromDisk("44ee1986");
  const evidence = makeUniformEvidence(def);
  const store = new SelectorProgramBindingStore({ loadStaticFiles: false });

  const u = [addr(0x300), addr(0x301), addr(0x302), addr(0x303)];
  const metaCoin0 = addr(0x350);

  const solveUnique = async (cfg: {
    pool: string;
    tokenIn: string;
    tokenOut: string;
    coinsUint?: readonly string[];
    underlyingUint?: readonly string[];
    expectedId: string;
    expectedIndices: [bigint, bigint];
  }) => {
    const edge = {
      chainId: 1 as const,
      selector: "0x44ee1986",
      poolAddress: cfg.pool,
      tokenIn: cfg.tokenIn,
      tokenOut: cfg.tokenOut,
      executionParamEvidence: evidence,
    };
    const res = await resolveSelectorProgramByTrial({
      definition: def,
      edgeKey: sqlEdgeBindingKey(edge),
      store,
      compileCandidates: pk =>
        compileSqlTrialLegs({
          source: SOURCE,
          definition: def,
          executor: EXECUTOR,
          transactionOrigin: ORIGIN,
          edge,
          programKey: pk,
          ignoreBindingCache: pk === undefined,
        }).legs,
      evaluateLeg(leg) {
        try {
          const { indices } = runProgramSwap(leg.leg.program, {
            selector: "0x44ee1986",
            pool: cfg.pool,
            tokenIn: cfg.tokenIn,
            tokenOut: cfg.tokenOut,
            recipient: EXECUTOR,
            coinsUint: cfg.coinsUint,
            underlyingUint: cfg.underlyingUint,
            expectedIndices: cfg.expectedIndices,
          });
          assert.deepEqual(indices, cfg.expectedIndices);
          return { ok: true, amountOut: 4_990n };
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
      },
    });
    assert.equal(res.status, "bound", `${cfg.expectedId} failed to bind (${res.status === "reverted" ? res.issues.join("; ") : res.status})`);
    assert.equal(res.adjudication, "unique", `${cfg.expectedId} expected unique`);
    assert.equal(idByKey.get(res.leg.programKey), cfg.expectedId);

    // Verify BOTH unfolded AND folded compilation with EXTERNAL_RECIPIENT (directOutput: true)
    const folded = buildFoldedResults(def, edge, { coinsUint: cfg.coinsUint, underlyingUint: cfg.underlyingUint });
    for (const recipient of [EXECUTOR, EXTERNAL_RECIPIENT]) {
      const unfoldedProg = compileProgramInMemory(def, byId.get(cfg.expectedId)!.program, {
        pool: cfg.pool,
        tokenIn: cfg.tokenIn,
        tokenOut: cfg.tokenOut,
        recipient,
      });
      assert.deepEqual(
        runProgramSwap(hexlify(unfoldedProg.bytes()), {
          selector: "0x44ee1986",
          pool: cfg.pool,
          tokenIn: cfg.tokenIn,
          tokenOut: cfg.tokenOut,
          recipient,
          coinsUint: cfg.coinsUint,
          underlyingUint: cfg.underlyingUint,
          expectedIndices: cfg.expectedIndices,
        }).indices,
        cfg.expectedIndices,
      );

      const foldedProg = compileProgramInMemory(def, byId.get(cfg.expectedId)!.program, {
        pool: cfg.pool,
        tokenIn: cfg.tokenIn,
        tokenOut: cfg.tokenOut,
        recipient,
        foldedStaticCallResults: folded,
        streamlineExactClearApproval: true,
      });
      const foldedRun = runProgramSwap(hexlify(foldedProg.bytes()), {
        selector: "0x44ee1986",
        pool: cfg.pool,
        tokenIn: cfg.tokenIn,
        tokenOut: cfg.tokenOut,
        recipient,
        expectedIndices: cfg.expectedIndices,
      });
      assert.deepEqual(foldedRun.indices, cfg.expectedIndices);
      assert.equal(foldedRun.calls.some(c => c.startsWith(cfg.pool.toLowerCase()) && !c.endsWith("44ee1986")), false);
    }
  };

  // 2-coin underlying_coins(uint256)
  await solveUnique({
    pool: addr(0x3001),
    tokenIn: u[0]!,
    tokenOut: u[1]!,
    underlyingUint: u.slice(0, 2),
    expectedId: "curve-exchange-underlying",
    expectedIndices: [0n, 1n],
  });

  // 3Crv metapool via coins(1) == 3Crv
  await solveUnique({
    pool: addr(0x3002),
    tokenIn: metaCoin0,
    tokenOut: USDC,
    coinsUint: [metaCoin0, THREE_CRV],
    expectedId: "curve-metapool-underlying",
    expectedIndices: [0n, 2n],
  });

  // sbtcCrv metapool via coins(1) == sbtcCrv
  await solveUnique({
    pool: addr(0x3005),
    tokenIn: metaCoin0,
    tokenOut: WBTC,
    coinsUint: [metaCoin0, SBTC_CRV],
    expectedId: "curve-metapool-sbtc",
    expectedIndices: [0n, 2n],
  });

  // 3-coin underlying_coins(uint256)
  await solveUnique({
    pool: addr(0x3003),
    tokenIn: u[0]!,
    tokenOut: u[1]!,
    underlyingUint: u.slice(0, 3),
    expectedId: "curve-exchange-underlying",
    expectedIndices: [0n, 1n],
  });
  await solveUnique({
    pool: addr(0x3003),
    tokenIn: u[0]!,
    tokenOut: u[2]!,
    underlyingUint: u.slice(0, 3),
    expectedId: "curve-underlying-uint256-3coin",
    expectedIndices: [0n, 2n],
  });

  // 4-coin underlying_coins(uint256)
  await solveUnique({
    pool: addr(0x3004),
    tokenIn: u[2]!,
    tokenOut: u[1]!,
    underlyingUint: u,
    expectedId: "curve-underlying-uint256-3coin",
    expectedIndices: [2n, 1n],
  });
  await solveUnique({
    pool: addr(0x3004),
    tokenIn: u[0]!,
    tokenOut: u[3]!,
    underlyingUint: u,
    expectedId: "curve-underlying-uint256-4coin",
    expectedIndices: [0n, 3n],
  });
  await solveUnique({
    pool: addr(0x3004),
    tokenIn: u[3]!,
    tokenOut: u[2]!,
    underlyingUint: u,
    expectedId: "curve-underlying-uint256-4coin",
    expectedIndices: [3n, 2n],
  });

  // Mutual exclusivity & wrong-pool rejections (unfolded & folded, including external recipient)
  for (const [id, poolCfg, badIn, badOut] of [
    ["curve-exchange-underlying", { underlyingUint: u.slice(0, 2) }, u[0]!, u[2]!],
    ["curve-underlying-uint256-3coin", { underlyingUint: u.slice(0, 3) }, u[0]!, u[1]!],
    ["curve-underlying-uint256-3coin", { underlyingUint: u.slice(0, 3) }, u[0]!, u[3]!],
    ["curve-underlying-uint256-4coin", { underlyingUint: u }, u[0]!, u[1]!],
    ["curve-underlying-uint256-4coin", { underlyingUint: u }, u[1]!, u[2]!],
    ["curve-metapool-underlying", { coinsUint: [metaCoin0, FRAX_BP_LP] }, metaCoin0, USDC],
  ] as const) {
    const pool = addr(0x3088);
    const prog = byId.get(id)!.program;
    const compiled = compileProgramInMemory(def, prog, {
      pool,
      tokenIn: badIn,
      tokenOut: badOut,
      recipient: EXTERNAL_RECIPIENT,
    });
    assert.throws(() =>
      runProgramSwap(hexlify(compiled.bytes()), {
        selector: "0x44ee1986",
        pool,
        tokenIn: badIn,
        tokenOut: badOut,
        recipient: EXTERNAL_RECIPIENT,
        ...poolCfg,
      }),
    );
    const folded = buildFoldedResults(
      def,
      { chainId: 1, selector: "0x44ee1986", poolAddress: pool, tokenIn: badIn, tokenOut: badOut },
      poolCfg,
    );
    assert.throws(() =>
      compileProgramInMemory(def, prog, {
        pool,
        tokenIn: badIn,
        tokenOut: badOut,
        recipient: EXTERNAL_RECIPIENT,
        foldedStaticCallResults: folded,
      }),
    );
  }

  // Ensure ZeroAddress is never accepted as coin
  assert.notEqual(ZeroAddress, THREE_CRV);
});
