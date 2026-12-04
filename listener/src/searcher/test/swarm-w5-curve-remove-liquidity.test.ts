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
import {
  assertVerifiedSelectorSourceCall,
  createSelectorSourceCallWitnessReader,
} from "../venues/selector-source-call-witness.js";
import {
  assertSelectorSourceIdentity,
  issueDirectSelectorSourceIdentity,
  readSelectorSourceIdentity,
} from "../venues/selector-source-identity.js";
import { inspectRuntime } from "./runtime-program-testkit.js";

const W5_TAGS = ["f1dc3cc9", "081579a5", "0fbcee6e", "0e08bda6", "07329bcd"] as const;
type W5Tag = (typeof W5_TAGS)[number];

const EXECUTOR = "0x0000000000000000000000000000000000e1ec01";
const EXTERNAL_RECIPIENT = "0x0000000000000000000000000000000000e1ec02";
const ORIGIN = "0x0000000000000000000000000000000000011901";
const ROUTER = "0x00000000000000000000000000000000005007e5";
const FEE_RECEIVER = "0x0000000000000000000000000000000000fee001";
const SOURCE = { number: 26_525_000, generation: 26_525_000, hash: "0x" + "55".repeat(32) };

// Real mainnet Curve addresses for Tricrypto2 (`token()`) and Curve Aave (`lp_token()` + `underlying_coins()`)
const TRICRYPTO2_POOL = "0xd51a44d3fae010294c616388b506acda1bfaae46";
const CRV3CRYPTO_LP = "0xc4ad29ba4b3c580e6d59105fff484999997675ff";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

const CURVE_AAVE_POOL = "0xdebf20617708857ebe4f679508e7b7863a8a8eee";
const AM3CRV_LP = "0xfd2a8fa60abd58efe3eee34dd494cd491dc14900";
const ADAI = "0x028171bca77440897b824ca71d1c56cac55b68a3";
const AUSDC = "0xbcca60bb61934080951369a648fb03df4f96263c";
const AUSDT = "0x3ed3b47dd13ec9a98b44e6204a523e766b225811";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

const ABI_CODER = AbiCoder.defaultAbiCoder();
const COMMON_ABI = new Interface([
  "function coins(uint256) view returns (address)",
  "function coins(int128) view returns (address)",
  "function underlying_coins(uint256) view returns (address)",
  "function lp_token() view returns (address)",
  "function token() view returns (address)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function transfer(address, uint256) returns (bool)",
  "function burnFrom(address, uint256) returns (bool)",
  "function withdraw(address, uint256, address) returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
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
    txHash: "0x" + "66".repeat(32),
    callPath: "",
    innerSwapPath: null,
    recipes,
  };
}

async function loadFamily(tag: W5Tag) {
  const familyUrl = new URL(`../venues/selector-native/selector-${tag}-family/`, import.meta.url);
  const scriptsUrl = new URL("../../../../scripts/", import.meta.url);
  const familyDir = fileURLToPath(familyUrl);
  const execSrc = JSON.parse(readFileSync(join(familyDir, "execution.source.json"), "utf8"));
  const idSrc = JSON.parse(readFileSync(join(familyDir, "identity.source.json"), "utf8"));
  const generated = JSON.parse(readFileSync(join(familyDir, `selector-${tag}.json`), "utf8"));
  const rule = JSON.parse(readFileSync(join(familyDir, "edge-discovery.json"), "utf8"));
  const discoverRaw = rule.type === "familyModule" ? readFileSync(join(familyDir, "discover.mjs"), "utf8") : "";
  const discoverMod = rule.type === "familyModule" ? await import(new URL("discover.mjs", familyUrl).href) : undefined;

  const programFiles = readdirSync(join(familyDir, "programs")).sort();
  assert(programFiles.length >= 1 && programFiles.length <= 16, `${tag}: programs/ count out of 1..16`);
  const programSources = readSelectorProgramSourcesSync(familyUrl);
  assert.equal(programSources.length, programFiles.length);

  const ruleHash = await readSelectorDiscoveryRuleHash(familyUrl, scriptsUrl);
  const rawExec = compileExecutionSource(execSrc, ruleHash, programSources);
  const compiled = compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources);
  assert.deepEqual(generated, compiled, `${tag}: selector-${tag}.json out of sync with split sources`);

  const def = normalizeSelectorNativeExecutionDefinition(compiled);
  const entries = selectExecutionPrograms(def);
  const byId = new Map<string, (typeof entries)[number]>();
  const idByKey = new Map<string, string>();
  assert.equal(entries.length, programSources.length);
  for (let i = 0; i < entries.length; i++) {
    const id = String(programSources[i]!.id);
    byId.set(id, entries[i]!);
    idByKey.set(entries[i]!.programKey, id);
  }
  return {
    tag,
    selector: `0x${tag}`,
    execSrc,
    idSrc,
    programSources,
    rule,
    discoverRaw,
    discover: discoverMod?.discover as ((...args: unknown[]) => unknown) | undefined,
    ruleHash,
    rawExec,
    def,
    entries,
    byId,
    idByKey,
  };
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
      ...(opts.recipient.toLowerCase() !== EXECUTOR
        ? { settlement: { kind: "direct-output" as const, recipient: opts.recipient } }
        : {}),
      minAmountOut: opts.minAmountOut ?? 1n,
      route: { target: opts.pool, tokenIn: opts.tokenIn, tokenOut: opts.tokenOut },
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

function buildFoldedResults(
  def: ReturnType<typeof normalizeSelectorNativeExecutionDefinition>,
  edge: { chainId: 1; selector: string; poolAddress: string; tokenIn: string; tokenOut: string },
  cfg: {
    coinsUint?: readonly string[];
    coinsInt128?: readonly string[];
    underlyingUint?: readonly string[];
  },
): Map<string, "reverted" | string> {
  const specs = collectCandidateImmutableTopologyCalls({
    definition: def,
    edge,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
  });
  const coinsUintSel = COMMON_ABI.getFunction("coins(uint256)")!.selector.toLowerCase();
  const coinsIntSel = COMMON_ABI.getFunction("coins(int128)")!.selector.toLowerCase();
  const underUintSel = COMMON_ABI.getFunction("underlying_coins(uint256)")!.selector.toLowerCase();

  const folded = new Map<string, "reverted" | string>();
  for (const s of specs) {
    const key = `${s.target}:${s.calldata}`;
    const sel = s.calldata.slice(0, 10).toLowerCase();
    if (s.target !== edge.poolAddress.toLowerCase()) {
      folded.set(key, "reverted");
      continue;
    }
    if (sel === coinsUintSel) {
      const idx = Number(COMMON_ABI.decodeFunctionData("coins(uint256)", s.calldata)[0]);
      folded.set(key, cfg.coinsUint && idx < cfg.coinsUint.length ? encodeAddr(cfg.coinsUint[idx]!) : "reverted");
    } else if (sel === coinsIntSel) {
      const idx = Number(COMMON_ABI.decodeFunctionData("coins(int128)", s.calldata)[0]);
      folded.set(key, cfg.coinsInt128 && idx < cfg.coinsInt128.length ? encodeAddr(cfg.coinsInt128[idx]!) : "reverted");
    } else if (sel === underUintSel) {
      const idx = Number(COMMON_ABI.decodeFunctionData("underlying_coins(uint256)", s.calldata)[0]);
      folded.set(
        key,
        cfg.underlyingUint && idx < cfg.underlyingUint.length ? encodeAddr(cfg.underlyingUint[idx]!) : "reverted",
      );
    } else {
      folded.set(key, "reverted");
    }
  }
  return folded;
}

function runRedeemProgram(
  bytecodeHex: string,
  cfg: {
    signature: string;
    selector: string;
    pool: string;
    tokenIn: string;
    tokenOut: string;
    recipient: string;
    amountIn?: bigint;
    amountOut?: bigint;
    coinsUint?: readonly string[];
    coinsInt128?: readonly string[];
    underlyingUint?: readonly string[];
    consumesAllowanceOnBurn?: boolean;
    streamlined?: boolean;
    expectedIndex?: bigint;
    expectedBool?: boolean;
  },
): { coinIndex: bigint; boolArg?: boolean; receiverArg?: string; calls: string[]; approveCalls: number } {
  const amountIn = cfg.amountIn ?? 2_500n;
  const amountOut = cfg.amountOut ?? 2_520n;
  const poolLower = cfg.pool.toLowerCase();
  const inLower = cfg.tokenIn.toLowerCase();
  const outLower = cfg.tokenOut.toLowerCase();
  const recvLower = cfg.recipient.toLowerCase();

  let balInExecutor = amountIn * 4n;
  let balOutExecutor = 0n;
  let balInRecipient = 0n;
  let balOutRecipient = 0n;
  let allowance = 0n;
  let approveCalls = 0;
  let recordedIndex: bigint | undefined;
  let recordedBool: boolean | undefined;
  let recordedReceiver: string | undefined;
  const calls: string[] = [];

  const redeemIface = new Interface([cfg.signature]);
  const coinsUintSel = COMMON_ABI.getFunction("coins(uint256)")!.selector.toLowerCase();
  const coinsIntSel = COMMON_ABI.getFunction("coins(int128)")!.selector.toLowerCase();
  const underUintSel = COMMON_ABI.getFunction("underlying_coins(uint256)")!.selector.toLowerCase();
  const balanceSel = COMMON_ABI.getFunction("balanceOf")!.selector.toLowerCase();
  const allowanceSel = COMMON_ABI.getFunction("allowance")!.selector.toLowerCase();
  const approveSel = COMMON_ABI.getFunction("approve")!.selector.toLowerCase();

  inspectRuntime(bytecodeHex, amountIn, {
    nativeBalance: () => 0n,
    call(c) {
      const target = c.target.toLowerCase();
      const sel = c.data.slice(0, 10).toLowerCase();
      calls.push(`${target}:${sel}`);

      if ((target === inLower || target === outLower) && (sel === balanceSel || sel === allowanceSel || sel === approveSel)) {
        const tx = COMMON_ABI.parseTransaction({ data: c.data })!;
        if (tx.name === "balanceOf") {
          const who = String(tx.args[0]).toLowerCase();
          if (target === inLower) {
            return toBeHex(who === EXECUTOR ? balInExecutor : who === recvLower ? balInRecipient : 0n, 32);
          }
          return toBeHex(who === EXECUTOR ? balOutExecutor : who === recvLower ? balOutRecipient : 0n, 32);
        }
        if (tx.name === "allowance") {
          assert.equal(target, inLower);
          return toBeHex(allowance, 32);
        }
        if (tx.name === "approve") {
          assert.equal(target, inLower);
          assert.equal(String(tx.args[0]).toLowerCase(), poolLower);
          allowance = BigInt(tx.args[1]);
          approveCalls++;
          // Simulate non-boolean ERC20 approve return ("0x") to confirm requireBool is false!
          return "0x";
        }
      }

      if (target === poolLower) {
        if (sel === coinsUintSel) {
          if (!cfg.coinsUint) throw new Error("reverted coins(uint256)");
          const idx = Number(COMMON_ABI.decodeFunctionData("coins(uint256)", c.data)[0]);
          if (idx < 0 || idx >= cfg.coinsUint.length) throw new Error("reverted coins(uint256) oob");
          return encodeAddr(cfg.coinsUint[idx]!);
        }
        if (sel === coinsIntSel) {
          if (!cfg.coinsInt128) throw new Error("reverted coins(int128)");
          const idx = Number(COMMON_ABI.decodeFunctionData("coins(int128)", c.data)[0]);
          if (idx < 0 || idx >= cfg.coinsInt128.length) throw new Error("reverted coins(int128) oob");
          return encodeAddr(cfg.coinsInt128[idx]!);
        }
        if (sel === underUintSel) {
          if (!cfg.underlyingUint) throw new Error("reverted underlying_coins(uint256)");
          const idx = Number(COMMON_ABI.decodeFunctionData("underlying_coins(uint256)", c.data)[0]);
          if (idx < 0 || idx >= cfg.underlyingUint.length) throw new Error("reverted underlying_coins(uint256) oob");
          return encodeAddr(cfg.underlyingUint[idx]!);
        }
        if (sel === cfg.selector) {
          const fn = redeemIface.fragments[0] as any;
          const args = redeemIface.decodeFunctionData(fn, c.data);
          assert.equal(BigInt(args[0]), amountIn);
          const idx = BigInt(args[1]);
          if (cfg.expectedIndex !== undefined) {
            assert.equal(idx, cfg.expectedIndex, `coinIndex mismatch: got ${idx}, expected ${cfg.expectedIndex}`);
          }
          recordedIndex = idx;

          if (fn.inputs.length === 5) {
            recordedBool = Boolean(args[3]);
            recordedReceiver = String(args[4]).toLowerCase();
            assert.equal(recordedReceiver, recvLower);
            if (cfg.expectedBool !== undefined) {
              assert.equal(recordedBool, cfg.expectedBool);
            }
          } else if (fn.inputs.length === 4) {
            recordedReceiver = String(args[3]).toLowerCase();
            assert.equal(recordedReceiver, recvLower);
          }

          if (inLower !== poolLower) {
            assert(allowance >= amountIn, "external LP redemption requires approval allowance >= amountIn");
            if (cfg.consumesAllowanceOnBurn !== false) {
              allowance -= amountIn;
            }
          } else {
            assert.equal(allowance, 0n, "self-LP redemption must not set unnecessary self-allowance");
          }

          balInExecutor -= amountIn;
          if (fn.inputs.length === 3 || recvLower === EXECUTOR) {
            balOutExecutor += amountOut;
          } else {
            balOutRecipient += amountOut;
          }
          return toBeHex(amountOut, 32);
        }
      }

      throw new Error(`unexpected call ${target}:${sel}`);
    },
  });

  assert(recordedIndex !== undefined, "remove_liquidity_one_coin call did not execute");
  if (cfg.streamlined && inLower !== poolLower && cfg.consumesAllowanceOnBurn === false) {
    assert.equal(allowance, amountIn);
  } else {
    assert.equal(allowance, 0n, "residual allowance must be cleared to 0");
  }
  return {
    coinIndex: recordedIndex,
    ...(recordedBool !== undefined ? { boolArg: recordedBool } : {}),
    ...(recordedReceiver !== undefined ? { receiverArg: recordedReceiver } : {}),
    calls,
    approveCalls,
  };
}

test("all 5 Curve remove_liquidity_one_coin families compile split directState sources cleanly with zero unresolved params and no requireBool=true", async () => {
  for (const tag of W5_TAGS) {
    const f = await loadFamily(tag);
    assert.equal(f.execSrc.format, "selector-execution-template/v1");
    assert.equal(f.execSrc.domain, "protocol");
    assert.equal(f.execSrc.activation.enabled, true);
    assert.equal(f.idSrc.activation.enabled, true);
    assert.equal(/\b(?:import|require)\b/.test(f.discoverRaw), false, `${tag}: discover.mjs must be self-contained`);

    assert.deepEqual(f.def.directState, {
      discoveryRuleHash: f.ruleHash,
      pool: "edge.poolAddress",
      assets: ["edge.tokenIn", "edge.tokenOut"],
      watch: "pool-touch",
      on: ["call-target", "log-emitter", "asset-transfer-endpoint"],
      unclassifiedWatch: "each-block",
    });

    for (const ps of f.programSources) {
      const serialized = JSON.stringify(ps);
      assert.equal(serialized.includes('"requireBool":true'), false, `${tag}/${ps.id}: must never set requireBool: true`);
    }

    const plan = compileSqlExecutionParamPlan(f.def);
    assert.equal(plan.recipes.length, f.entries.length);
    for (const r of plan.recipes) {
      const unresolved = r.requirements.filter(
        req => !req.sources.some(s => ["runtime", "edge", "fixed"].includes(s.kind)),
      );
      assert.deepEqual(unresolved, [], `${tag} recipe ${r.index} has unresolved requirements`);
    }
  }
});

test("0-RPC and RPC source identity confirm self-LP, token() (Tricrypto2), lp_token() (Curve Aave), and underlying_coins across all 5 families", async () => {
  const selfPool = addr(0x7001);
  const coins4 = [USDT, WBTC, WETH, DAI] as const;

  for (const tag of W5_TAGS) {
    const f = await loadFamily(tag);
    const hasUnderlying = tag === "0e08bda6" || tag === "07329bcd";

    // 1. Self-LP 4-coin pool
    for (let idx = 0; idx < 4; idx++) {
      const edge = {
        chainId: 1 as const,
        selector: f.selector,
        poolAddress: selfPool,
        tokenIn: selfPool,
        tokenOut: coins4[idx]!,
      };
      const direct = issueDirectSelectorSourceIdentity({ definition: f.def, edge, source: SOURCE });
      assert.equal(direct.matches.length, 1);
      assertSelectorSourceIdentity(direct.matches[0]!, { definition: f.def, edge, source: SOURCE });

      const rpcId = await readSelectorSourceIdentity({
        definition: f.def,
        edge,
        source: SOURCE,
        readRequests: async requests =>
          requests.map(r => {
            assert.equal(r.kind, "eth-call");
            if (r.kind !== "eth-call") throw new Error("unreachable");
            const tx = COMMON_ABI.parseTransaction({ data: r.data })!;
            if (tx.name === "coins") {
              const qIdx = Number(tx.args[0]);
              return {
                id: r.id,
                ok: true as const,
                source: SOURCE,
                completion: "returned" as const,
                data: encodeAddr(coins4[qIdx]!),
                provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
              };
            }
            return {
              id: r.id,
              ok: true as const,
              source: SOURCE,
              completion: "reverted-as-declared" as const,
              data: "0x",
              provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
            };
          }),
      });
      assert.equal(rpcId.matches.length, 1, `${tag} self-LP coin${idx}: ${rpcId.issues.join("; ")}`);
      assert.equal(rpcId.matches[0]!.direction, `redeem-coin${idx}`);
    }

    // 2. Separate LP via token() — Tricrypto2 (`crv3crypto -> USDT/WBTC/WETH`)
    for (const [idx, coinOut] of [USDT, WBTC, WETH].entries()) {
      const edge = {
        chainId: 1 as const,
        selector: f.selector,
        poolAddress: TRICRYPTO2_POOL,
        tokenIn: CRV3CRYPTO_LP,
        tokenOut: coinOut,
      };
      const direct = issueDirectSelectorSourceIdentity({ definition: f.def, edge, source: SOURCE });
      assert.equal(direct.matches.length, 1);
      assertSelectorSourceIdentity(direct.matches[0]!, { definition: f.def, edge, source: SOURCE });

      const rpcId = await readSelectorSourceIdentity({
        definition: f.def,
        edge,
        source: SOURCE,
        readRequests: async requests =>
          requests.map(r => {
            if (r.kind !== "eth-call") throw new Error("unreachable");
            const tx = COMMON_ABI.parseTransaction({ data: r.data })!;
            if (tx.name === "token") {
              return {
                id: r.id,
                ok: true as const,
                source: SOURCE,
                completion: "returned" as const,
                data: encodeAddr(CRV3CRYPTO_LP),
                provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(2, 32) },
              };
            }
            if (tx.name === "coins") {
              const qIdx = Number(tx.args[0]);
              const tri = [USDT, WBTC, WETH];
              if (qIdx < tri.length) {
                return {
                  id: r.id,
                  ok: true as const,
                  source: SOURCE,
                  completion: "returned" as const,
                  data: encodeAddr(tri[qIdx]!),
                  provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(2, 32) },
                };
              }
            }
            return {
              id: r.id,
              ok: true as const,
              source: SOURCE,
              completion: "reverted-as-declared" as const,
              data: "0x",
              provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(2, 32) },
            };
          }),
      });
      assert.equal(rpcId.matches.length, 1, `${tag} Tricrypto2 coin${idx}: ${rpcId.issues.join("; ")}`);
      assert.equal(rpcId.matches[0]!.direction, `token-redeem-coin${idx}`);
    }

    // 3. Separate LP via lp_token() — Curve Aave (`am3CRV -> aDAI/aUSDC/aUSDT` + `DAI/USDC/USDT` on bool families)
    const aTokens = [ADAI, AUSDC, AUSDT] as const;
    const uTokens = [DAI, USDC, USDT] as const;
    const checkAaveIdentity = async (tokenOut: string, expectedDir: string) => {
      const edge = {
        chainId: 1 as const,
        selector: f.selector,
        poolAddress: CURVE_AAVE_POOL,
        tokenIn: AM3CRV_LP,
        tokenOut,
      };
      const rpcId = await readSelectorSourceIdentity({
        definition: f.def,
        edge,
        source: SOURCE,
        readRequests: async requests =>
          requests.map(r => {
            if (r.kind !== "eth-call") throw new Error("unreachable");
            const tx = COMMON_ABI.parseTransaction({ data: r.data })!;
            if (tx.name === "lp_token") {
              return {
                id: r.id,
                ok: true as const,
                source: SOURCE,
                completion: "returned" as const,
                data: encodeAddr(AM3CRV_LP),
                provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(3, 32) },
              };
            }
            if (tx.name === "coins" && Number(tx.args[0]) < 3) {
              return {
                id: r.id,
                ok: true as const,
                source: SOURCE,
                completion: "returned" as const,
                data: encodeAddr(aTokens[Number(tx.args[0])]!),
                provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(3, 32) },
              };
            }
            if (tx.name === "underlying_coins" && Number(tx.args[0]) < 3) {
              return {
                id: r.id,
                ok: true as const,
                source: SOURCE,
                completion: "returned" as const,
                data: encodeAddr(uTokens[Number(tx.args[0])]!),
                provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(3, 32) },
              };
            }
            return {
              id: r.id,
              ok: true as const,
              source: SOURCE,
              completion: "reverted-as-declared" as const,
              data: "0x",
              provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(3, 32) },
            };
          }),
      });
      assert.equal(rpcId.matches.length, 1, `${tag} Curve Aave ${expectedDir}: ${rpcId.issues.join("; ")}`);
      assert.equal(rpcId.matches[0]!.direction, expectedDir);
    };

    await checkAaveIdentity(AUSDT, "lp-token-redeem-coin2");
    if (hasUnderlying) {
      await checkAaveIdentity(DAI, "lp-token-redeem-underlying-coin0");
      await checkAaveIdentity(USDC, "lp-token-redeem-underlying-coin1");
      await checkAaveIdentity(USDT, "lp-token-redeem-underlying-coin2");
    }

    // 4. Rejects wrong LP token or zero output
    const wrongLp = await readSelectorSourceIdentity({
      definition: f.def,
      edge: { chainId: 1, selector: f.selector, poolAddress: TRICRYPTO2_POOL, tokenIn: addr(0xdead), tokenOut: WETH },
      source: SOURCE,
      readRequests: async requests =>
        requests.map(r => ({
          id: r.id,
          ok: true as const,
          source: SOURCE,
          completion: "returned" as const,
          data: encodeAddr(CRV3CRYPTO_LP),
          provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(4, 32) },
        })),
    });
    assert.equal(wrongLp.matches.length, 0);
  }
});

test("discover.mjs passes discoverFamilyEventEdges AND assertVerifiedSelectorSourceCall across self-LP, Tricrypto2 token(), Curve Aave lp_token(), admin fee transfers, and repeated calls", async () => {
  const { discoverFamilyEventEdges } = await import(
    new URL("../../../../scripts/selector-family-event-discovery.mjs", import.meta.url).href
  );
  const txHash = "0x" + "aa".repeat(32);
  const blockHash = SOURCE.hash;

  for (const tag of W5_TAGS) {
    const f = await loadFamily(tag);
    const callIface = new Interface([f.execSrc.signature]);
    const hasReceiver = tag !== "f1dc3cc9";
    const hasBool = tag === "0e08bda6" || tag === "07329bcd";
    const expectedRecipient = hasReceiver ? EXTERNAL_RECIPIENT : ROUTER;

    const encodeRedeem = (burnAmt: bigint, coinIdx: number, minOut: bigint, boolVal = false, recv = EXTERNAL_RECIPIENT) => {
      const args: unknown[] = [burnAmt, coinIdx, minOut];
      if (hasBool) args.push(boolVal);
      if (hasReceiver) args.push(recv);
      return callIface.encodeFunctionData(callIface.fragments[0] as any, args);
    };

    // Case A: Two repeated calls in one tx on Tricrypto2 (`token()` separate LP `crv3crypto -> WETH`) verified via createSelectorSourceCallWitnessReader + assertVerifiedSelectorSourceCall
    {
      const burnAmt = 1_500n;
      const outAmt = 3_050n;
      const callInput = encodeRedeem(burnAmt, 2, 3_000n, false, expectedRecipient);
      const rcLogs: any[] = [];
      const rpcQty = (n: number) => "0x" + n.toString(16);
      const traceLog = (address: string, ev: { data: string; topics: readonly string[] }, relIdx: number, pos: number) => {
        rcLogs.push({
          address,
          topics: [...ev.topics],
          data: ev.data,
          logIndex: rpcQty(100 + rcLogs.length),
          blockHash,
          blockNumber: rpcQty(SOURCE.number),
          transactionHash: txHash,
          transactionIndex: "0x0",
          removed: false,
        });
        return { address, data: ev.data, topics: [...ev.topics], index: rpcQty(relIdx), position: rpcQty(pos) };
      };

      const buildTricryptoCall = (relStart: number) => {
        const burnLog = traceLog(
          CRV3CRYPTO_LP,
          COMMON_ABI.encodeEventLog("Transfer", [ROUTER, ZeroAddress, burnAmt]),
          relStart,
          0,
        );
        const feeLog = traceLog(
          USDT,
          COMMON_ABI.encodeEventLog("Transfer", [TRICRYPTO2_POOL, FEE_RECEIVER, 7n]),
          relStart + 1,
          0,
        );
        const outLog = traceLog(
          WETH,
          COMMON_ABI.encodeEventLog("Transfer", [TRICRYPTO2_POOL, expectedRecipient, outAmt]),
          relStart + 2,
          0,
        );
        return {
          type: "CALL",
          from: ROUTER,
          to: TRICRYPTO2_POOL,
          input: callInput,
          output: toBeHex(outAmt, 32),
          value: "0x0",
          logs: [],
          calls: [
            {
              type: "CALL",
              from: TRICRYPTO2_POOL,
              to: CRV3CRYPTO_LP,
              input: COMMON_ABI.encodeFunctionData("burnFrom", [ROUTER, burnAmt]),
              value: "0x0",
              logs: [burnLog],
            },
            {
              type: "CALL",
              from: TRICRYPTO2_POOL,
              to: USDT,
              input: COMMON_ABI.encodeFunctionData("transfer", [FEE_RECEIVER, 7n]),
              value: "0x0",
              logs: [feeLog],
            },
            {
              type: "CALL",
              from: TRICRYPTO2_POOL,
              to: WETH,
              input: COMMON_ABI.encodeFunctionData("transfer", [expectedRecipient, outAmt]),
              value: "0x0",
              logs: [outLog],
            },
          ],
        };
      };

      const trace = {
        type: "CALL",
        from: ORIGIN,
        to: ROUTER,
        input: "0xdeadbeef",
        value: "0x0",
        calls: [buildTricryptoCall(0), buildTricryptoCall(3)],
      };
      const tx = {
        hash: txHash,
        from: ORIGIN,
        to: ROUTER,
        blockNumber: "0x" + SOURCE.number.toString(16),
        blockHash,
        transactionIndex: "0x0",
        chainId: "0x1",
        value: "0x0",
        input: "0xdeadbeef",
      };
      const rc = {
        transactionHash: txHash,
        from: ORIGIN,
        to: ROUTER,
        status: "0x1",
        blockNumber: tx.blockNumber,
        blockHash,
        transactionIndex: "0x0",
        logs: rcLogs,
      };
      const block = { number: tx.blockNumber, hash: blockHash, transactions: [txHash] };
      const witnessReader = createSelectorSourceCallWitnessReader({
        async send(method) {
          if (method === "debug_traceTransaction") return trace;
          return method === "eth_getBlockByNumber" ? block : method === "eth_getTransactionByHash" ? tx : rc;
        },
      });

      const edge = {
        chainId: 1 as const,
        selector: f.selector,
        poolAddress: TRICRYPTO2_POOL,
        poolId: null,
        tokenIn: CRV3CRYPTO_LP,
        tokenOut: WETH,
      };
      const [proof0, proof1] = await Promise.all([
        witnessReader({ txHash, callPath: "0", edge, source: SOURCE }),
        witnessReader({ txHash, callPath: "1", edge, source: SOURCE }),
      ]);
      assert.deepEqual(proof0.receiptIndices, [100, 102]);
      assert.deepEqual(proof1.receiptIndices, [103, 105]);
      assert.equal(proof0.amountIn, String(burnAmt));
      assert.equal(proof0.amountOut, String(outAmt));
      assertVerifiedSelectorSourceCall(proof0, { edge, source: SOURCE, discoveryRuleHash: f.ruleHash });
      assertVerifiedSelectorSourceCall(proof1, { edge, source: SOURCE, discoveryRuleHash: f.ruleHash });
    }

    // Case B: Two repeated self-LP redemptions (`l.emitter === n.target`) in one tx verified via createSelectorSourceCallWitnessReader + assertVerifiedSelectorSourceCall
    {
      const selfPool = addr(0x8801);
      const burnAmt = 900n;
      const outAmt = 910n;
      const blockNumHex = "0x" + SOURCE.number.toString(16);
      const callInput = encodeRedeem(burnAmt, 1, 900n, false, expectedRecipient);
      const burnEv = COMMON_ABI.encodeEventLog("Transfer", [ROUTER, ZeroAddress, burnAmt]);
      const outEv = COMMON_ABI.encodeEventLog("Transfer", [selfPool, expectedRecipient, outAmt]);
      const rcLogs = [
        {
          address: selfPool,
          topics: [...burnEv.topics],
          data: burnEv.data,
          logIndex: "0x10",
          blockHash,
          blockNumber: blockNumHex,
          transactionHash: txHash,
          transactionIndex: "0x0",
          removed: false,
        },
        {
          address: USDC,
          topics: [...outEv.topics],
          data: outEv.data,
          logIndex: "0x11",
          blockHash,
          blockNumber: blockNumHex,
          transactionHash: txHash,
          transactionIndex: "0x0",
          removed: false,
        },
        {
          address: selfPool,
          topics: [...burnEv.topics],
          data: burnEv.data,
          logIndex: "0x12",
          blockHash,
          blockNumber: blockNumHex,
          transactionHash: txHash,
          transactionIndex: "0x0",
          removed: false,
        },
        {
          address: USDC,
          topics: [...outEv.topics],
          data: outEv.data,
          logIndex: "0x13",
          blockHash,
          blockNumber: blockNumHex,
          transactionHash: txHash,
          transactionIndex: "0x0",
          removed: false,
        },
      ];
      const trace = {
        type: "CALL",
        from: ORIGIN,
        to: ROUTER,
        input: "0x12345678",
        value: "0x0",
        calls: [
          {
            type: "CALL",
            from: ROUTER,
            to: selfPool,
            input: callInput,
            output: toBeHex(outAmt, 32),
            value: "0x0",
            logs: [{ address: selfPool, topics: [...burnEv.topics], data: burnEv.data, index: "0x0", position: "0x0" }],
            calls: [
              {
                type: "CALL",
                from: selfPool,
                to: USDC,
                input: COMMON_ABI.encodeFunctionData("transfer", [expectedRecipient, outAmt]),
                value: "0x0",
                logs: [{ address: USDC, topics: [...outEv.topics], data: outEv.data, index: "0x1", position: "0x0" }],
              },
            ],
          },
          {
            type: "CALL",
            from: ROUTER,
            to: selfPool,
            input: callInput,
            output: toBeHex(outAmt, 32),
            value: "0x0",
            logs: [{ address: selfPool, topics: [...burnEv.topics], data: burnEv.data, index: "0x2", position: "0x0" }],
            calls: [
              {
                type: "CALL",
                from: selfPool,
                to: USDC,
                input: COMMON_ABI.encodeFunctionData("transfer", [expectedRecipient, outAmt]),
                value: "0x0",
                logs: [{ address: USDC, topics: [...outEv.topics], data: outEv.data, index: "0x3", position: "0x0" }],
              },
            ],
          },
        ],
      };
      const tx = {
        hash: txHash,
        from: ORIGIN,
        to: ROUTER,
        blockNumber: blockNumHex,
        blockHash,
        transactionIndex: "0x0",
        chainId: "0x1",
        value: "0x0",
        input: "0x12345678",
      };
      const rc = {
        transactionHash: txHash,
        from: ORIGIN,
        to: ROUTER,
        status: "0x1",
        blockNumber: tx.blockNumber,
        blockHash,
        transactionIndex: "0x0",
        logs: rcLogs,
      };
      const block = { number: tx.blockNumber, hash: blockHash, transactions: [txHash] };
      const witnessReader = createSelectorSourceCallWitnessReader({
        async send(method) {
          if (method === "debug_traceTransaction") return trace;
          return method === "eth_getBlockByNumber" ? block : method === "eth_getTransactionByHash" ? tx : rc;
        },
      });
      const edge = {
        chainId: 1 as const,
        selector: f.selector,
        poolAddress: selfPool,
        poolId: null,
        tokenIn: selfPool,
        tokenOut: USDC,
      };
      const [proof0, proof1] = await Promise.all([
        witnessReader({ txHash, callPath: "0", edge, source: SOURCE }),
        witnessReader({ txHash, callPath: "1", edge, source: SOURCE }),
      ]);
      assert.deepEqual(proof0.receiptIndices, [16, 17]);
      assert.deepEqual(proof1.receiptIndices, [18, 19]);
      assertVerifiedSelectorSourceCall(proof0, { edge, source: SOURCE, discoveryRuleHash: f.ruleHash });
      assertVerifiedSelectorSourceCall(proof1, { edge, source: SOURCE, discoveryRuleHash: f.ruleHash });
    }

    // Case C: Curve Aave `_use_underlying = true` on `0x0e08bda6` / `0x07329bcd` where LendingPool withdraws underlying from `aDAI` to `_receiver`, plus zero-burn / native-ETH rejection
    if (hasBool) {
      const burnAmt = 2_000n;
      const outAmt = 2_045n;
      const callInput = encodeRedeem(burnAmt, 0, 2_000n, true, EXTERNAL_RECIPIENT);
      const lpBurnEv = COMMON_ABI.encodeEventLog("Transfer", [ROUTER, ZeroAddress, burnAmt]);
      const aBurnEv = COMMON_ABI.encodeEventLog("Transfer", [CURVE_AAVE_POOL, ZeroAddress, outAmt]);
      const daiOutEv = COMMON_ABI.encodeEventLog("Transfer", [ADAI, EXTERNAL_RECIPIENT, outAmt]);

      const frames = [
        { path: "", ok: true, kind: "call", sender: ORIGIN, target: ROUTER, input: "0x12345678", value: "0x0", output: null },
        { path: "0", ok: true, kind: "call", sender: ROUTER, target: CURVE_AAVE_POOL, input: callInput, value: "0x0", output: toBeHex(outAmt, 32) },
        { path: "0,0", ok: true, kind: "call", sender: CURVE_AAVE_POOL, target: AM3CRV_LP, input: COMMON_ABI.encodeFunctionData("burnFrom", [ROUTER, burnAmt]), value: "0x0", output: null },
        { path: "0,1", ok: true, kind: "call", sender: CURVE_AAVE_POOL, target: addr(0xaa7e), input: COMMON_ABI.encodeFunctionData("withdraw", [DAI, outAmt, EXTERNAL_RECIPIENT]), value: "0x0", output: null },
        { path: "0,1,0", ok: true, kind: "call", sender: addr(0xaa7e), target: ADAI, input: "0x11223344", value: "0x0", output: null },
        { path: "0,1,1", ok: true, kind: "call", sender: ADAI, target: DAI, input: COMMON_ABI.encodeFunctionData("transfer", [EXTERNAL_RECIPIENT, outAmt]), value: "0x0", output: null },
      ];
      const logs = [
        { idx: 30, emitter: AM3CRV_LP, topics: [...lpBurnEv.topics], data: lpBurnEv.data },
        { idx: 31, emitter: ADAI, topics: [...aBurnEv.topics], data: aBurnEv.data },
        { idx: 32, emitter: DAI, topics: [...daiOutEv.topics], data: daiOutEv.data },
      ];
      const edges = discoverFamilyEventEdges(frames, logs, { [f.selector]: f.rule }, { [f.selector]: f.discover });
      assert.equal(edges.length, 1, `${tag}: expected 1 Curve Aave underlying edge`);
      assert.equal(edges[0]!.tokenIn, AM3CRV_LP);
      assert.equal(edges[0]!.tokenOut, DAI);
      assert.equal(edges[0]!.receiptIndices, "30,32");

      // Native ETH redemption (`use_eth = true` with WETH burn and NO ERC-20 transfer to receiver) is ignored cleanly
      const ethFrames = [
        { path: "", ok: true, kind: "call", sender: ORIGIN, target: ROUTER, input: "0x12345678", value: "0x0", output: null },
        { path: "0", ok: true, kind: "call", sender: ROUTER, target: TRICRYPTO2_POOL, input: encodeRedeem(burnAmt, 2, 1n, true, EXTERNAL_RECIPIENT), value: "0x0", output: null },
        { path: "0,0", ok: true, kind: "call", sender: TRICRYPTO2_POOL, target: CRV3CRYPTO_LP, input: COMMON_ABI.encodeFunctionData("burnFrom", [ROUTER, burnAmt]), value: "0x0", output: null },
      ];
      const ethLogs = [{ idx: 40, emitter: CRV3CRYPTO_LP, topics: [...lpBurnEv.topics], data: lpBurnEv.data }];
      assert.equal(
        discoverFamilyEventEdges(ethFrames, ethLogs, { [f.selector]: f.rule }, { [f.selector]: f.discover }).length,
        0,
      );
    }

    // Case D: Zero burn amount (`burnAmt === 0n`) is rejected
    {
      const zeroCall = encodeRedeem(0n, 0, 0n, false, expectedRecipient);
      const zeroBurn = COMMON_ABI.encodeEventLog("Transfer", [ROUTER, ZeroAddress, 0n]);
      const someOut = COMMON_ABI.encodeEventLog("Transfer", [TRICRYPTO2_POOL, expectedRecipient, 500n]);
      const frames = [
        { path: "", ok: true, kind: "call", sender: ORIGIN, target: TRICRYPTO2_POOL, input: zeroCall, value: "0x0", output: null },
        { path: "0", ok: true, kind: "call", sender: TRICRYPTO2_POOL, target: USDT, input: COMMON_ABI.encodeFunctionData("transfer", [expectedRecipient, 500n]), value: "0x0", output: null },
      ];
      const logs = [
        { idx: 1, emitter: TRICRYPTO2_POOL, topics: [...zeroBurn.topics], data: zeroBurn.data },
        { idx: 2, emitter: USDT, topics: [...someOut.topics], data: someOut.data },
      ];
      assert.equal(
        discoverFamilyEventEdges(frames, logs, { [f.selector]: f.rule }, { [f.selector]: f.discover }).length,
        0,
      );
    }
  }
});

test("BotVM trial binding, 2/3/4-coin index resolution, self-LP vs external-LP approval, receiver directOutput, and static folding succeed across all 5 families", async () => {
  const c0 = addr(0x3100);
  const c1 = addr(0x3101);
  const c2 = addr(0x3102);
  const c3 = addr(0x3103);
  const coins2 = [c0, c1] as const;
  const coins3 = [c0, c1, c2] as const;
  const coins4 = [c0, c1, c2, c3] as const;

  for (const tag of W5_TAGS) {
    const f = await loadFamily(tag);
    const evidence = makeUniformEvidence(f.def);
    const store = new SelectorProgramBindingStore({ loadStaticFiles: false });
    const hasReceiver = tag !== "f1dc3cc9";
    const hasBool = tag === "0e08bda6" || tag === "07329bcd";

    // Reject ZeroAddress input/output and tokenOut === poolAddress at compileSqlTrialLegs time
    for (const badEdge of [
      { chainId: 1 as const, selector: f.selector, poolAddress: TRICRYPTO2_POOL, tokenIn: ZeroAddress, tokenOut: WETH, executionParamEvidence: evidence },
      { chainId: 1 as const, selector: f.selector, poolAddress: TRICRYPTO2_POOL, tokenIn: CRV3CRYPTO_LP, tokenOut: ZeroAddress, executionParamEvidence: evidence },
      { chainId: 1 as const, selector: f.selector, poolAddress: TRICRYPTO2_POOL, tokenIn: CRV3CRYPTO_LP, tokenOut: TRICRYPTO2_POOL, executionParamEvidence: evidence },
    ]) {
      assert.equal(compileSqlTrialLegs({ source: SOURCE, definition: f.def, executor: EXECUTOR, transactionOrigin: ORIGIN, edge: badEdge }).legs.length, 0);
    }

    const verifyUniqueBindingAndFolding = async (cfg: {
      pool: string;
      tokenIn: string;
      tokenOut: string;
      coinsUint?: readonly string[];
      coinsInt128?: readonly string[];
      underlyingUint?: readonly string[];
      consumesAllowanceOnBurn?: boolean;
      expectedId: string;
      expectedIndex: bigint;
      expectedBool?: boolean;
    }) => {
      const edge = {
        chainId: 1 as const,
        selector: f.selector,
        poolAddress: cfg.pool,
        tokenIn: cfg.tokenIn,
        tokenOut: cfg.tokenOut,
        executionParamEvidence: evidence,
      };
      const first = await resolveSelectorProgramByTrial({
        definition: f.def,
        edgeKey: sqlEdgeBindingKey(edge),
        store,
        compileCandidates: pk =>
          compileSqlTrialLegs({
            source: SOURCE,
            definition: f.def,
            executor: EXECUTOR,
            transactionOrigin: ORIGIN,
            edge,
            programKey: pk,
            ignoreBindingCache: pk === undefined,
          }).legs,
        evaluateLeg(leg) {
          try {
            const out = runRedeemProgram(leg.leg.program, {
              signature: f.execSrc.signature,
              selector: f.selector,
              pool: cfg.pool,
              tokenIn: cfg.tokenIn,
              tokenOut: cfg.tokenOut,
              recipient: EXECUTOR,
              coinsUint: cfg.coinsUint,
              coinsInt128: cfg.coinsInt128,
              underlyingUint: cfg.underlyingUint,
              consumesAllowanceOnBurn: cfg.consumesAllowanceOnBurn,
              expectedIndex: cfg.expectedIndex,
              expectedBool: cfg.expectedBool,
            });
            if (cfg.tokenIn.toLowerCase() === cfg.pool.toLowerCase()) {
              assert.equal(out.approveCalls, 0, "self-LP must skip ERC-20 approve");
            } else {
              assert(out.approveCalls >= 2, "external-LP must run exact-clear ERC-20 approve");
            }
            return { ok: true, amountOut: 2_520n };
          } catch (err) {
            return { ok: false, reason: err instanceof Error ? err.message : String(err) };
          }
        },
      });
      assert.equal(first.status, "bound", `${tag}/${cfg.expectedId} failed: ${first.status === "reverted" ? first.issues.join("; ") : first.status}`);
      assert.equal(first.adjudication, "unique", `${tag}/${cfg.expectedId} expected unique adjudication`);
      assert.equal(f.idByKey.get(first.leg.programKey), cfg.expectedId);

      // Second call must hit binding cache
      const second = await resolveSelectorProgramByTrial({
        definition: f.def,
        edgeKey: sqlEdgeBindingKey(edge),
        store,
        compileCandidates: pk =>
          compileSqlTrialLegs({
            source: SOURCE,
            definition: f.def,
            executor: EXECUTOR,
            transactionOrigin: ORIGIN,
            edge,
            programKey: pk,
            ignoreBindingCache: pk === undefined,
          }).legs,
        evaluateLeg: () => {
          throw new Error("unexpected trial evaluation on cached edge");
        },
      });
      assert.equal(second.status, "cache-hit");

      // Direct recipient (`EXTERNAL_RECIPIENT`) vs callerOnlyError (`0xf1dc3cc9`) + static folding
      const prog = f.byId.get(cfg.expectedId)!.program;
      if (!hasReceiver) {
        assert.equal(prog.execution?.settlement?.directOutput, false);
        assert.throws(
          () =>
            compileProgramInMemory(f.def, prog, {
              pool: cfg.pool,
              tokenIn: cfg.tokenIn,
              tokenOut: cfg.tokenOut,
              recipient: EXTERNAL_RECIPIENT,
            }),
          /caller only|unsupported declared settlement/,
        );
      } else {
        assert.equal(prog.execution?.settlement?.directOutput, true);
        const directProg = compileProgramInMemory(f.def, prog, {
          pool: cfg.pool,
          tokenIn: cfg.tokenIn,
          tokenOut: cfg.tokenOut,
          recipient: EXTERNAL_RECIPIENT,
        });
        const directRes = runRedeemProgram(hexlify(directProg.bytes()), {
          signature: f.execSrc.signature,
          selector: f.selector,
          pool: cfg.pool,
          tokenIn: cfg.tokenIn,
          tokenOut: cfg.tokenOut,
          recipient: EXTERNAL_RECIPIENT,
          coinsUint: cfg.coinsUint,
          coinsInt128: cfg.coinsInt128,
          underlyingUint: cfg.underlyingUint,
          consumesAllowanceOnBurn: cfg.consumesAllowanceOnBurn,
          expectedIndex: cfg.expectedIndex,
          expectedBool: cfg.expectedBool,
        });
        assert.equal(directRes.receiverArg, EXTERNAL_RECIPIENT);
      }

      const folded = buildFoldedResults(f.def, edge, {
        coinsUint: cfg.coinsUint,
        coinsInt128: cfg.coinsInt128,
        underlyingUint: cfg.underlyingUint,
      });
      const foldedProg = compileProgramInMemory(f.def, prog, {
        pool: cfg.pool,
        tokenIn: cfg.tokenIn,
        tokenOut: cfg.tokenOut,
        recipient: hasReceiver ? EXTERNAL_RECIPIENT : EXECUTOR,
        foldedStaticCallResults: folded,
        streamlineExactClearApproval: true,
      });
      const foldedRun = runRedeemProgram(hexlify(foldedProg.bytes()), {
        signature: f.execSrc.signature,
        selector: f.selector,
        pool: cfg.pool,
        tokenIn: cfg.tokenIn,
        tokenOut: cfg.tokenOut,
        recipient: hasReceiver ? EXTERNAL_RECIPIENT : EXECUTOR,
        consumesAllowanceOnBurn: cfg.consumesAllowanceOnBurn,
        streamlined: true,
        expectedIndex: cfg.expectedIndex,
        expectedBool: cfg.expectedBool,
      });
      assert.equal(foldedRun.coinIndex, cfg.expectedIndex);
      const topologySels = new Set([
        COMMON_ABI.getFunction("coins(uint256)")!.selector.toLowerCase(),
        COMMON_ABI.getFunction("coins(int128)")!.selector.toLowerCase(),
        COMMON_ABI.getFunction("underlying_coins(uint256)")!.selector.toLowerCase(),
      ]);
      assert.equal(
        foldedRun.calls.some(c => topologySels.has(c.split(":")[1]!)),
        false,
        `${tag}/${cfg.expectedId}: folded program must make 0 coin-topology static calls to pool`,
      );
    };

    // 1. Self-LP 2-coin pool (`coin0` & `coin1`)
    const p2 = addr(0x4102);
    await verifyUniqueBindingAndFolding({
      pool: p2,
      tokenIn: p2,
      tokenOut: coins2[0]!,
      coinsUint: coins2,
      expectedId: "curve-remove-liquidity-2coin",
      expectedIndex: 0n,
      ...(hasBool ? { expectedBool: false } : {}),
    });
    await verifyUniqueBindingAndFolding({
      pool: p2,
      tokenIn: p2,
      tokenOut: coins2[1]!,
      coinsUint: coins2,
      expectedId: "curve-remove-liquidity-2coin",
      expectedIndex: 1n,
      ...(hasBool ? { expectedBool: false } : {}),
    });

    // 2. Separate-LP Tricrypto2 3-coin pool (`burnFrom` without consuming allowance!)
    await verifyUniqueBindingAndFolding({
      pool: TRICRYPTO2_POOL,
      tokenIn: CRV3CRYPTO_LP,
      tokenOut: USDT,
      coinsUint: [USDT, WBTC, WETH],
      consumesAllowanceOnBurn: false,
      expectedId: "curve-remove-liquidity-2coin",
      expectedIndex: 0n,
      ...(hasBool ? { expectedBool: false } : {}),
    });
    await verifyUniqueBindingAndFolding({
      pool: TRICRYPTO2_POOL,
      tokenIn: CRV3CRYPTO_LP,
      tokenOut: WETH,
      coinsUint: [USDT, WBTC, WETH],
      consumesAllowanceOnBurn: false,
      expectedId: "curve-remove-liquidity-3coin",
      expectedIndex: 2n,
      ...(hasBool ? { expectedBool: false } : {}),
    });

    // 3. 4-coin pool (`coin3`, external LP consuming allowance via `transferFrom`)
    const p4 = addr(0x4104);
    const lp4 = addr(0x4204);
    await verifyUniqueBindingAndFolding({
      pool: p4,
      tokenIn: lp4,
      tokenOut: coins4[3]!,
      coinsUint: coins4,
      consumesAllowanceOnBurn: true,
      expectedId: "curve-remove-liquidity-4coin",
      expectedIndex: 3n,
      ...(hasBool ? { expectedBool: false } : {}),
    });

    // 4. `0x081579a5` int128-getter pools (`coins(int128)`)
    if (tag === "081579a5") {
      const pInt = addr(0x4108);
      await verifyUniqueBindingAndFolding({
        pool: pInt,
        tokenIn: pInt,
        tokenOut: coins3[1]!,
        coinsInt128: coins3,
        expectedId: "curve-remove-liquidity-int128-2coin",
        expectedIndex: 1n,
      });
      await verifyUniqueBindingAndFolding({
        pool: pInt,
        tokenIn: pInt,
        tokenOut: coins3[2]!,
        coinsInt128: coins3,
        expectedId: "curve-remove-liquidity-int128-3coin",
        expectedIndex: 2n,
      });
      await verifyUniqueBindingAndFolding({
        pool: addr(0x4109),
        tokenIn: addr(0x4109),
        tokenOut: coins4[3]!,
        coinsInt128: coins4,
        expectedId: "curve-remove-liquidity-int128-4coin",
        expectedIndex: 3n,
      });
    }

    // 5. `0x0e08bda6` & `0x07329bcd` Curve Aave / Lending pools (`_use_underlying = true` vs `false`)
    if (hasBool) {
      await verifyUniqueBindingAndFolding({
        pool: CURVE_AAVE_POOL,
        tokenIn: AM3CRV_LP,
        tokenOut: AUSDC,
        coinsUint: [ADAI, AUSDC, AUSDT],
        underlyingUint: [DAI, USDC, USDT],
        consumesAllowanceOnBurn: false,
        expectedId: "curve-remove-liquidity-2coin",
        expectedIndex: 1n,
        expectedBool: false,
      });
      await verifyUniqueBindingAndFolding({
        pool: CURVE_AAVE_POOL,
        tokenIn: AM3CRV_LP,
        tokenOut: DAI,
        coinsUint: [ADAI, AUSDC, AUSDT],
        underlyingUint: [DAI, USDC, USDT],
        consumesAllowanceOnBurn: true,
        expectedId: "curve-remove-liquidity-underlying-2coin",
        expectedIndex: 0n,
        expectedBool: true,
      });
      await verifyUniqueBindingAndFolding({
        pool: CURVE_AAVE_POOL,
        tokenIn: AM3CRV_LP,
        tokenOut: USDT,
        coinsUint: [ADAI, AUSDC, AUSDT],
        underlyingUint: [DAI, USDC, USDT],
        consumesAllowanceOnBurn: true,
        expectedId: "curve-remove-liquidity-underlying-3coin",
        expectedIndex: 2n,
        expectedBool: true,
      });
      const u4Pool = addr(0x4110);
      await verifyUniqueBindingAndFolding({
        pool: u4Pool,
        tokenIn: AM3CRV_LP,
        tokenOut: coins4[3]!,
        underlyingUint: coins4,
        consumesAllowanceOnBurn: true,
        expectedId: "curve-remove-liquidity-underlying-4coin",
        expectedIndex: 3n,
        expectedBool: true,
      });
    }

    // 6. Folded compilation rejects mismatched coins on 2-coin / 3-coin / 4-coin programs
    const badFolded = buildFoldedResults(
      f.def,
      { chainId: 1, selector: f.selector, poolAddress: p4, tokenIn: lp4, tokenOut: addr(0xdead) },
      { coinsUint: coins4 },
    );
    for (const id of ["curve-remove-liquidity-2coin", "curve-remove-liquidity-3coin", "curve-remove-liquidity-4coin"]) {
      assert.throws(() =>
        compileProgramInMemory(f.def, f.byId.get(id)!.program, {
          pool: p4,
          tokenIn: lp4,
          tokenOut: addr(0xdead),
          recipient: EXECUTOR,
          foldedStaticCallResults: badFolded,
        }),
      );
    }
  }
});
