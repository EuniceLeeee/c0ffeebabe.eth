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

const H = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const addr = (n: number) => toBeHex(n, 20).toLowerCase();
const ABI_CODER = AbiCoder.defaultAbiCoder();
const encodeAddr = (a: string) => ABI_CODER.encode(["address"], [a]).toLowerCase();

const EXECUTOR = addr(0xe101);
const EXTERNAL_RECIPIENT = addr(0xe102);
const ORIGIN = addr(0x0191);
const ROUTER = addr(0x0909);
const FEE_RECEIVER = addr(0xfee1);
const SOURCE = { number: 26_600_000, generation: 26_600_000, hash: "0x" + "66".repeat(32) };

// Canonical Mainnet Curve 3pool & tokens (including void-return USDT)
const CURVE_3POOL = "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7";
const THREE_CRV = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";

const W4_FAMILIES = [
  {
    hex: "0b4c7e4d",
    selector: "0x0b4c7e4d",
    signature: "function add_liquidity(uint256[2], uint256)",
    hasReceiver: false,
    dynamicArray: false,
    coinCounts: [2],
    expectedExecCount: 2,
    expectedIdCount: 12,
  },
  {
    hex: "4515cef3",
    selector: "0x4515cef3",
    signature: "function add_liquidity(uint256[3], uint256)",
    hasReceiver: false,
    dynamicArray: false,
    coinCounts: [3],
    expectedExecCount: 2,
    expectedIdCount: 18,
  },
  {
    hex: "029b2f34",
    selector: "0x029b2f34",
    signature: "function add_liquidity(uint256[4], uint256)",
    hasReceiver: false,
    dynamicArray: false,
    coinCounts: [4],
    expectedExecCount: 2,
    expectedIdCount: 24,
  },
  {
    hex: "0c3e4b54",
    selector: "0x0c3e4b54",
    signature: "function add_liquidity(uint256[2], uint256, address)",
    hasReceiver: true,
    dynamicArray: false,
    coinCounts: [2],
    expectedExecCount: 2,
    expectedIdCount: 12,
  },
  {
    hex: "75b96abc",
    selector: "0x75b96abc",
    signature: "function add_liquidity(uint256[3], uint256, address)",
    hasReceiver: true,
    dynamicArray: false,
    coinCounts: [3],
    expectedExecCount: 2,
    expectedIdCount: 18,
  },
  {
    hex: "a7256d09",
    selector: "0xa7256d09",
    signature: "function add_liquidity(uint256[], uint256, address) returns (uint256)",
    hasReceiver: true,
    dynamicArray: true,
    coinCounts: [2, 3, 4, 5],
    expectedExecCount: 9,
    expectedIdCount: 30,
  },
] as const;

const COMMON_ABI = new Interface([
  "function coins(uint256) view returns (address)",
  "function coins(int128) view returns (address)",
  "function lp_token() view returns (address)",
  "function token() view returns (address)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function transferFrom(address, address, uint256) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
]);

async function loadW4Family(hex: string) {
  const familyUrl = new URL(`../venues/selector-native/selector-${hex}-family/`, import.meta.url);
  const scriptsUrl = new URL("../../../../scripts/", import.meta.url);
  const familyDir = fileURLToPath(familyUrl);
  const execSrc = JSON.parse(readFileSync(join(familyDir, "execution.source.json"), "utf8"));
  const idSrc = JSON.parse(readFileSync(join(familyDir, "identity.source.json"), "utf8"));
  const edgeDisc = JSON.parse(readFileSync(join(familyDir, "edge-discovery.json"), "utf8"));
  const generated = JSON.parse(readFileSync(join(familyDir, `selector-${hex}.json`), "utf8"));
  const programFiles = readdirSync(join(familyDir, "programs")).sort();
  const programSources = readSelectorProgramSourcesSync(familyUrl);
  assert.equal(programSources.length, programFiles.length);
  for (let i = 0; i < programFiles.length; i++) {
    assert.equal(`${programSources[i]!.id}.program.json`, programFiles[i]);
  }
  const ruleHash = await readSelectorDiscoveryRuleHash(familyUrl, scriptsUrl);
  const execOnly = compileExecutionSource(execSrc, ruleHash, programSources);
  assert(execOnly);
  const compiled = compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources);
  assert.deepEqual(generated, compiled, `selector-${hex}.json differs from split-source compilation`);
  const def = normalizeSelectorNativeExecutionDefinition(compiled);
  const entries = selectExecutionPrograms(def);
  const discoverMod = edgeDisc.type === "familyModule" ? await import(new URL("discover.mjs", familyUrl).href) : undefined;
  return { execSrc, idSrc, edgeDisc, ruleHash, def, entries, programSources, discover: discoverMod?.discover };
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
    definitionSha256: H(def),
    txHash: "0x" + "ab".repeat(32),
    callPath: "",
    innerSwapPath: null,
    recipes,
  };
}

function compileProgramBytecode(
  def: ReturnType<typeof normalizeSelectorNativeExecutionDefinition>,
  prog: ReturnType<typeof selectExecutionPrograms>[number]["program"],
  opts: {
    pool: string;
    tokenIn: string;
    tokenOut: string;
    recipient: string;
    minAmountOut?: bigint;
    foldedStaticCallResults?: ReadonlyMap<string, "reverted" | string>;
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
      ...(opts.recipient.toLowerCase() !== EXECUTOR
        ? { settlement: { kind: "direct-output" as const, recipient: opts.recipient } }
        : {}),
    },
    rt.resources,
    {
      ...(math ? { math } : {}),
      ...(opts.foldedStaticCallResults ? { foldedStaticCallResults: opts.foldedStaticCallResults } : {}),
    },
  );
}

test("all 6 Curve add_liquidity families satisfy split-source compilation parity, activation, approval, and BotVM register invariants", async () => {
  for (const spec of W4_FAMILIES) {
    const fam = await loadW4Family(spec.hex);
    assert.equal(fam.execSrc.format, "selector-execution-template/v1");
    assert.equal(fam.execSrc.domain, "protocol");
    assert.equal(fam.execSrc.activation.enabled, true);
    assert.deepEqual(fam.execSrc.state, {
      pool: "edge.poolAddress",
      assets: ["edge.tokenIn", "edge.tokenOut"],
      watch: "pool-touch",
      on: ["call-target", "log-emitter", "asset-transfer-endpoint"],
      unclassifiedWatch: "each-block",
    });
    assert.equal(fam.def.directState?.discoveryRuleHash, fam.ruleHash);
    assert.equal(fam.entries.length, spec.expectedExecCount);
    assert.equal(fam.def.programs.filter(p => p.type === "independentIdentity").length, spec.expectedIdCount);

    for (const ps of fam.programSources) {
      const depositStep = (ps.steps as Record<string, any>[]).find(s => s.id === "deposit")!;
      assert(depositStep, `${ps.id} missing deposit step`);
      assert.equal(depositStep.approval.mode, "exact-clear");
      assert.equal(depositStep.approval.verifyAllowance, true);
      assert.notEqual(depositStep.approval.requireBool, true, `${ps.id} must not set requireBool: true (USDT compat)`);
    }

    const pool = addr(0x5000 + Number("0x" + spec.hex.slice(0, 4)));
    const lp = addr(0x6000 + Number("0x" + spec.hex.slice(0, 4)));
    const coin0 = addr(0x7001);

    for (const entry of fam.entries) {
      // Unfolded bytecode with minAmountOut > 1n (exercises temporary constant register allocation)
      const selfRecipientProg = compileProgramBytecode(fam.def, entry.program, {
        pool,
        tokenIn: coin0,
        tokenOut: lp,
        recipient: EXECUTOR,
        minAmountOut: 987n,
      });
      assert(selfRecipientProg.bytes().length > 0);

      if (spec.hasReceiver) {
        const extProg = compileProgramBytecode(fam.def, entry.program, {
          pool,
          tokenIn: coin0,
          tokenOut: lp,
          recipient: EXTERNAL_RECIPIENT,
          minAmountOut: 987n,
        });
        assert(extProg.bytes().length > 0);
      } else {
        assert.throws(
          () =>
            compileProgramBytecode(fam.def, entry.program, {
              pool,
              tokenIn: coin0,
              tokenOut: lp,
              recipient: EXTERNAL_RECIPIENT,
              minAmountOut: 987n,
            }),
          /unsupported declared settlement request|2-arg curve add_liquidity mints LP to caller only/,
        );
      }
    }
  }
});

test("all 6 Curve add_liquidity families confirm 0-RPC direct identity and RPC identity across self-LP, lp_token(), token(), coins(uint256), and coins(int128)", async () => {
  const coinsUintSel = COMMON_ABI.getFunction("coins(uint256)")!.selector.toLowerCase();
  const coinsIntSel = COMMON_ABI.getFunction("coins(int128)")!.selector.toLowerCase();
  const lpTokenSel = COMMON_ABI.getFunction("lp_token")!.selector.toLowerCase();
  const tokenSel = COMMON_ABI.getFunction("token")!.selector.toLowerCase();

  for (const spec of W4_FAMILIES) {
    const fam = await loadW4Family(spec.hex);
    const pool = addr(0x8100);
    const separateLp = addr(0x8200);
    const maxCoins = spec.dynamicArray ? 4 : spec.coinCounts[0]!;
    const coins = Array.from({ length: maxCoins }, (_, i) => addr(0x8300 + i));

    for (const coinKind of ["uint256", "int128"] as const) {
      for (const lpMode of ["self", "lp_token", "token"] as const) {
        const tokenOut = lpMode === "self" ? pool : separateLp;
        for (let idx = 0; idx < maxCoins; idx++) {
          const tokenIn = coins[idx]!;
          const edge = {
            chainId: 1 as const,
            selector: spec.selector,
            poolAddress: pool,
            tokenIn,
            tokenOut,
          };

          // 1. 0-RPC direct identity
          const direct = issueDirectSelectorSourceIdentity({ definition: fam.def, edge, source: SOURCE });
          assert.equal(direct.matches.length, 1, `${spec.selector} direct identity failed: ${direct.issues.join("; ")}`);
          assertSelectorSourceIdentity(direct.matches[0]!, { definition: fam.def, edge, source: SOURCE });

          // 2. RPC identity confirmation
          const rpcRes = await readSelectorSourceIdentity({
            definition: fam.def,
            edge,
            source: SOURCE,
            readRequests: async requests =>
              requests.map(r => {
                assert.equal(r.kind, "eth-call");
                if (r.kind !== "eth-call") throw new Error("unexpected request kind");
                const sel = r.data.slice(0, 10).toLowerCase();
                if (sel === coinsUintSel && coinKind === "uint256") {
                  const q = Number(COMMON_ABI.decodeFunctionData("coins(uint256)", r.data)[0]);
                  if (q >= 0 && q < coins.length) {
                    return {
                      id: r.id,
                      ok: true as const,
                      source: SOURCE,
                      completion: "returned" as const,
                      data: encodeAddr(coins[q]!),
                      provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
                    };
                  }
                } else if (sel === coinsIntSel && coinKind === "int128") {
                  const q = Number(COMMON_ABI.decodeFunctionData("coins(int128)", r.data)[0]);
                  if (q >= 0 && q < coins.length) {
                    return {
                      id: r.id,
                      ok: true as const,
                      source: SOURCE,
                      completion: "returned" as const,
                      data: encodeAddr(coins[q]!),
                      provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
                    };
                  }
                } else if (sel === lpTokenSel && lpMode === "lp_token") {
                  return {
                    id: r.id,
                    ok: true as const,
                    source: SOURCE,
                    completion: "returned" as const,
                    data: encodeAddr(separateLp),
                    provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
                  };
                } else if (sel === tokenSel && lpMode === "token") {
                  return {
                    id: r.id,
                    ok: true as const,
                    source: SOURCE,
                    completion: "returned" as const,
                    data: encodeAddr(separateLp),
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
          assert.equal(
            rpcRes.matches.length,
            1,
            `${spec.selector} RPC identity (${coinKind}, ${lpMode}, idx=${idx}) failed: ${rpcRes.issues.join("; ")}`,
          );
          assertSelectorSourceIdentity(rpcRes.matches[0]!, { definition: fam.def, edge, source: SOURCE });
        }

        // Negative RPC check: zero/wrong LP token rejected
        const wrongEdge = {
          chainId: 1 as const,
          selector: spec.selector,
          poolAddress: pool,
          tokenIn: coins[0]!,
          tokenOut: addr(0x9999),
        };
        const badRes = await readSelectorSourceIdentity({
          definition: fam.def,
          edge: wrongEdge,
          source: SOURCE,
          readRequests: async requests =>
            requests.map(r => {
              if (r.kind !== "eth-call") throw new Error("unexpected");
              const sel = r.data.slice(0, 10).toLowerCase();
              if (sel === coinsUintSel) {
                const q = Number(COMMON_ABI.decodeFunctionData("coins(uint256)", r.data)[0]);
                if (q === 0) {
                  return {
                    id: r.id,
                    ok: true as const,
                    source: SOURCE,
                    completion: "returned" as const,
                    data: encodeAddr(coins[0]!),
                    provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(2, 32) },
                  };
                }
              }
              if (sel === lpTokenSel) {
                return {
                  id: r.id,
                  ok: true as const,
                  source: SOURCE,
                  completion: "returned" as const,
                  data: encodeAddr(ZeroAddress),
                  provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(2, 32) },
                };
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
        assert.equal(badRes.matches.length, 0);
      }
    }
  }
});

test("discover() + discoverFamilyEventEdges + assertVerifiedSelectorSourceCall verify self-LP, 3pool->3Crv (USDT), and _receiver across all 6 families", async () => {
  const { discoverFamilyEventEdges } = await import(
    new URL("../../../../scripts/selector-family-event-discovery.mjs", import.meta.url).href
  );
  const transferEvent = COMMON_ABI.getEvent("Transfer")!;
  const approvalEvent = COMMON_ABI.getEvent("Approval")!;
  const mintSel = "0x40c10f19"; // mint(address,uint256)

  for (const [specIdx, spec] of W4_FAMILIES.entries()) {
    const fam = await loadW4Family(spec.hex);
    const callAbi = new Interface([spec.signature]);
    const fn = callAbi.fragments[0] as any;
    const nCoins = spec.dynamicArray ? 3 : spec.coinCounts[0]!;

    // Test both self-LP and separate-LP (including canonical 3pool -> 3Crv with USDT on 0x4515cef3!)
    for (const isSeparateLp of [false, true]) {
      const is3PoolCase = spec.hex === "4515cef3" && isSeparateLp;
      const pool = is3PoolCase ? CURVE_3POOL : addr(0xa100 + specIdx * 4 + (isSeparateLp ? 1 : 0));
      const lpToken = isSeparateLp ? (is3PoolCase ? THREE_CRV : addr(0xa200 + specIdx)) : pool;
      const tokenIn = is3PoolCase ? USDT : addr(0xa300 + specIdx);
      const depositIdx = nCoins - 1;
      const amountIn = is3PoolCase ? 250_000_000n : 1_500_000n;
      const minMint = 1_000n;
      const mintedOut = 249_950_000n;
      const lpReceiver = spec.hasReceiver ? EXTERNAL_RECIPIENT : ROUTER;

      const amounts = Array.from({ length: nCoins }, (_, i) => (i === depositIdx ? amountIn : 0n));
      const callArgs = spec.hasReceiver ? [amounts, minMint, lpReceiver] : [amounts, minMint];
      const addLiqCalldata = callAbi.encodeFunctionData(fn, callArgs).toLowerCase();
      const approveCalldata = COMMON_ABI.encodeFunctionData("approve", [pool, amountIn]).toLowerCase();
      const transferFromCalldata = COMMON_ABI.encodeFunctionData("transferFrom", [ROUTER, pool, amountIn]).toLowerCase();
      const mintCalldata = (mintSel + ABI_CODER.encode(["address", "uint256"], [lpReceiver, mintedOut]).slice(2)).toLowerCase();

      const evApprove = COMMON_ABI.encodeEventLog(approvalEvent, [ROUTER, pool, amountIn]);
      const evIn = COMMON_ABI.encodeEventLog(transferEvent, [ROUTER, pool, amountIn]);
      const evFeeMint = COMMON_ABI.encodeEventLog(transferEvent, [ZeroAddress, FEE_RECEIVER, 12n]);
      const evOut = COMMON_ABI.encodeEventLog(transferEvent, [ZeroAddress, lpReceiver, mintedOut]);

      // Build realistic router trace: frame "0" = tokenIn.approve(pool), frame "1" = pool.add_liquidity(...)
      const txHash = toBeHex(0xbeef00 + specIdx * 2 + (isSeparateLp ? 1 : 0), 32).toLowerCase();
      const blockHash = toBeHex(0xca0000 + specIdx, 32).toLowerCase();
      const blockHex = "0x" + (SOURCE.number - 10).toString(16);
      const rootInput = "0xdeadbeef";

      const rawReceiptLogs = [
        { address: tokenIn, topics: evApprove.topics.map(t => t.toLowerCase()), data: evApprove.data.toLowerCase() },
        { address: tokenIn, topics: evIn.topics.map(t => t.toLowerCase()), data: evIn.data.toLowerCase() },
        // Include an admin-fee LP mint to FEE_RECEIVER to prove discover.mjs discriminates receiver!
        { address: lpToken, topics: evFeeMint.topics.map(t => t.toLowerCase()), data: evFeeMint.data.toLowerCase() },
        { address: lpToken, topics: evOut.topics.map(t => t.toLowerCase()), data: evOut.data.toLowerCase() },
      ].map((l, idx) => ({
        ...l,
        logIndex: "0x" + idx.toString(16),
        transactionIndex: "0x0",
        transactionHash: txHash,
        blockHash,
        blockNumber: blockHex,
        removed: false,
      }));

      const addLiqOutput = spec.hex === "a7256d09" ? toBeHex(mintedOut, 32).toLowerCase() : "0x";
      const traceTree = isSeparateLp
        ? {
            type: "CALL",
            from: ORIGIN,
            to: ROUTER,
            input: rootInput,
            output: "0x",
            value: "0x0",
            calls: [
              {
                type: "CALL",
                from: ROUTER,
                to: tokenIn,
                input: approveCalldata,
                output: is3PoolCase ? "0x" : toBeHex(1, 32),
                value: "0x0",
                logs: [{ address: tokenIn, topics: rawReceiptLogs[0]!.topics, data: rawReceiptLogs[0]!.data, position: 0 }],
              },
              {
                type: "CALL",
                from: ROUTER,
                to: pool,
                input: addLiqCalldata,
                output: addLiqOutput,
                value: "0x0",
                calls: [
                  {
                    type: "CALL",
                    from: pool,
                    to: tokenIn,
                    input: transferFromCalldata,
                    output: is3PoolCase ? "0x" : toBeHex(1, 32),
                    value: "0x0",
                    logs: [{ address: tokenIn, topics: rawReceiptLogs[1]!.topics, data: rawReceiptLogs[1]!.data, position: 0 }],
                  },
                  {
                    type: "STATICCALL",
                    from: pool,
                    to: lpToken,
                    input: "0x18160ddd",
                    output: toBeHex(1_000_000_000n, 32),
                    value: "0x0",
                  },
                  {
                    type: "CALL",
                    from: pool,
                    to: lpToken,
                    input: mintCalldata,
                    output: "0x",
                    value: "0x0",
                    logs: [
                      { address: lpToken, topics: rawReceiptLogs[2]!.topics, data: rawReceiptLogs[2]!.data, position: 0 },
                      { address: lpToken, topics: rawReceiptLogs[3]!.topics, data: rawReceiptLogs[3]!.data, position: 0 },
                    ],
                  },
                ],
              },
            ],
          }
        : {
            type: "CALL",
            from: ORIGIN,
            to: ROUTER,
            input: rootInput,
            output: "0x",
            value: "0x0",
            calls: [
              {
                type: "CALL",
                from: ROUTER,
                to: tokenIn,
                input: approveCalldata,
                output: toBeHex(1, 32),
                value: "0x0",
                logs: [{ address: tokenIn, topics: rawReceiptLogs[0]!.topics, data: rawReceiptLogs[0]!.data, position: 0 }],
              },
              {
                type: "CALL",
                from: ROUTER,
                to: pool,
                input: addLiqCalldata,
                output: addLiqOutput,
                value: "0x0",
                calls: [
                  {
                    type: "CALL",
                    from: pool,
                    to: tokenIn,
                    input: transferFromCalldata,
                    output: toBeHex(1, 32),
                    value: "0x0",
                    logs: [{ address: tokenIn, topics: rawReceiptLogs[1]!.topics, data: rawReceiptLogs[1]!.data, position: 0 }],
                  },
                ],
                logs: [
                  { address: pool, topics: rawReceiptLogs[2]!.topics, data: rawReceiptLogs[2]!.data, position: 1 },
                  { address: pool, topics: rawReceiptLogs[3]!.topics, data: rawReceiptLogs[3]!.data, position: 1 },
                ],
              },
            ],
          };

      const reader = createSelectorSourceCallWitnessReader({
        async send(method) {
          if (method === "debug_traceTransaction") return traceTree;
          if (method === "eth_getTransactionByHash") {
            return {
              hash: txHash,
              chainId: "0x1",
              from: ORIGIN,
              to: ROUTER,
              input: rootInput,
              value: "0x0",
              blockHash,
              blockNumber: blockHex,
              transactionIndex: "0x0",
            };
          }
          if (method === "eth_getTransactionReceipt") {
            return {
              transactionHash: txHash,
              status: "0x1",
              from: ORIGIN,
              to: ROUTER,
              blockHash,
              blockNumber: blockHex,
              transactionIndex: "0x0",
              logs: rawReceiptLogs,
            };
          }
          if (method === "eth_getBlockByNumber") {
            return {
              number: blockHex,
              hash: blockHash,
              transactions: [txHash],
            };
          }
          throw new Error(`unexpected RPC method: ${method}`);
        },
      });

      const edge = {
        chainId: 1 as const,
        selector: spec.selector,
        poolAddress: pool,
        poolId: null,
        poolNamespace: null,
        tokenIn,
        tokenOut: lpToken,
        tokenInId: null,
        tokenOutId: null,
      };

      const witness = await reader({
        txHash,
        callPath: "1",
        edge,
        source: SOURCE,
      });

      assertVerifiedSelectorSourceCall(witness, {
        edge,
        source: SOURCE,
        discoveryRuleHash: fam.ruleHash,
      });
      assert.equal(witness.tokenIn, tokenIn);
      assert.equal(witness.tokenOut, lpToken);
      assert.equal(witness.amountIn, String(amountIn));
      assert.equal(witness.amountOut, String(mintedOut));
      assert.deepEqual(witness.receiptIndices, [1, 3]);

      // Negative discovery test: multi-sided deposit (2 non-zero coin amounts) must NOT emit a single-token edge
      const multiAmounts = Array.from({ length: nCoins }, (_, i) => (i < 2 ? 500n : 0n));
      const multiCalldata = callAbi
        .encodeFunctionData(fn, spec.hasReceiver ? [multiAmounts, 1n, lpReceiver] : [multiAmounts, 1n])
        .toLowerCase();
      const multiFrames = [
        { path: "", ok: true, kind: "call", sender: ORIGIN, target: pool, input: multiCalldata, value: "0x0", output: null },
      ];
      const multiLogs = [
        { idx: 0, emitter: tokenIn, topics: rawReceiptLogs[1]!.topics, data: rawReceiptLogs[1]!.data },
        { idx: 1, emitter: lpToken, topics: rawReceiptLogs[3]!.topics, data: rawReceiptLogs[3]!.data },
      ];
      const multiEdges = discoverFamilyEventEdges(
        multiFrames,
        multiLogs,
        { [spec.selector]: fam.edgeDisc },
        { [spec.selector]: fam.discover },
      );
      assert.equal(multiEdges.length, 0, `${spec.selector} must ignore multi-coin deposits`);
    }
  }
});

test("BotVM trial & execution across all 6 families: coins(uint256) + coins(int128), 3pool->3Crv void-return USDT, _receiver, and 2..5 coin NG", async () => {
  const coinsUintSel = COMMON_ABI.getFunction("coins(uint256)")!.selector.toLowerCase();
  const coinsIntSel = COMMON_ABI.getFunction("coins(int128)")!.selector.toLowerCase();

  for (const [specIdx, spec] of W4_FAMILIES.entries()) {
    const fam = await loadW4Family(spec.hex);
    const callAbi = new Interface([
      spec.dynamicArray ? "function add_liquidity(uint256[], uint256, address)" : spec.signature,
    ]);
    const store = new SelectorProgramBindingStore({ loadStaticFiles: false });

    for (const nCoins of spec.coinCounts) {
      const coinKinds: readonly ("uint256" | "int128")[] =
        spec.dynamicArray && nCoins === 5 ? ["uint256"] : ["uint256", "int128"];

      for (const coinKind of coinKinds) {
        const is3PoolCase = spec.hex === "4515cef3" && coinKind === "uint256";
        const pool = is3PoolCase
          ? CURVE_3POOL
          : addr(0xb000 + specIdx * 32 + nCoins * 4 + (coinKind === "int128" ? 1 : 0));
        const lpToken = is3PoolCase
          ? THREE_CRV
          : coinKind === "int128"
            ? addr(0xc000 + specIdx * 16 + nCoins)
            : pool; // exercise both separate-LP and self-LP!
        const coins = is3PoolCase
          ? [DAI, USDC, USDT]
          : Array.from({ length: nCoins }, (_, i) => addr(0xd000 + specIdx * 64 + nCoins * 8 + i));

        for (let depositIdx = 0; depositIdx < nCoins; depositIdx++) {
          const tokenIn = coins[depositIdx]!;
          const isUsdt = tokenIn === USDT;
          const edge = {
            chainId: 1 as const,
            selector: spec.selector,
            poolAddress: pool,
            tokenIn,
            tokenOut: lpToken,
            executionParamEvidence: makeUniformEvidence(fam.def),
          };

          const runDepositSim = (programHex: string, amountIn: bigint, expectedLpOut: bigint, recipient: string) => {
            let execTokenInBal = amountIn * 3n;
            let execLpBal = 0n;
            let recipTokenInBal = 0n;
            let recipLpBal = 0n;
            let allowance = isUsdt ? 77n : 0n; // Start non-zero on USDT to prove exact-clear resets to 0 first!
            let addLiqCalls = 0;

            inspectRuntime(programHex, amountIn, {
              nativeBalance: () => 0n,
              call(c) {
                const target = c.target.toLowerCase();
                const sel = c.data.slice(0, 10).toLowerCase();

                if (target === tokenIn || target === lpToken) {
                  if (sel === "0x70a08231") {
                    const who = String(COMMON_ABI.decodeFunctionData("balanceOf", c.data)[0]).toLowerCase();
                    if (target === tokenIn) {
                      return toBeHex(who === EXECUTOR ? execTokenInBal : who === recipient ? recipTokenInBal : 0n, 32);
                    }
                    return toBeHex(who === EXECUTOR ? execLpBal : who === recipient ? recipLpBal : 0n, 32);
                  }
                  if (target === tokenIn && sel === "0xdd62ed3e") {
                    const [ownerAddr, spenderAddr] = COMMON_ABI.decodeFunctionData("allowance", c.data);
                    assert.equal(String(ownerAddr).toLowerCase(), EXECUTOR);
                    assert.equal(String(spenderAddr).toLowerCase(), pool);
                    return toBeHex(allowance, 32);
                  }
                  if (target === tokenIn && sel === "0x095ea7b3") {
                    const [spenderAddr, newAllow] = COMMON_ABI.decodeFunctionData("approve", c.data);
                    assert.equal(String(spenderAddr).toLowerCase(), pool);
                    const nextAllow = BigInt(newAllow);
                    if (isUsdt && allowance !== 0n && nextAllow !== 0n) {
                      throw new Error("USDT: non-zero to non-zero approve reverts");
                    }
                    allowance = nextAllow;
                    // USDT approve returns empty 0x (void)!
                    return isUsdt ? "0x" : toBeHex(1, 32);
                  }
                }

                if (target === pool) {
                  if (sel === coinsUintSel) {
                    if (coinKind !== "uint256") throw new Error("reverted coins(uint256)");
                    const q = Number(COMMON_ABI.decodeFunctionData("coins(uint256)", c.data)[0]);
                    if (q < 0 || q >= coins.length) throw new Error("reverted coins(uint256) oob");
                    return encodeAddr(coins[q]!);
                  }
                  if (sel === coinsIntSel) {
                    if (coinKind !== "int128") throw new Error("reverted coins(int128)");
                    const q = Number(COMMON_ABI.decodeFunctionData("coins(int128)", c.data)[0]);
                    if (q < 0 || q >= coins.length) throw new Error("reverted coins(int128) oob");
                    return encodeAddr(coins[q]!);
                  }
                  if (sel === spec.selector) {
                    const decoded = callAbi.decodeFunctionData("add_liquidity", c.data);
                    const amounts = (decoded[0] as readonly bigint[]).map(v => BigInt(v));
                    if (amounts.length !== nCoins) {
                      throw new Error(`wrong amounts length ${amounts.length} !== ${nCoins}`);
                    }
                    const expectedAmounts = Array.from({ length: nCoins }, (_, i) => (i === depositIdx ? amountIn : 0n));
                    assert.deepEqual(amounts, expectedAmounts);
                    if (spec.hasReceiver) {
                      assert.equal(String(decoded[2]).toLowerCase(), recipient);
                    }
                    assert(allowance >= amountIn, "insufficient allowance");
                    allowance -= amountIn;
                    execTokenInBal -= amountIn;
                    if (recipient === EXECUTOR) {
                      execLpBal += expectedLpOut;
                    } else {
                      recipLpBal += expectedLpOut;
                    }
                    addLiqCalls++;
                    // Curve 3pool & older Curve pools have void return ("0x"); NG returns uint256
                    return spec.dynamicArray ? toBeHex(expectedLpOut, 32) : "0x";
                  }
                }
                throw new Error(`unexpected call ${target}:${sel}`);
              },
            });

            assert.equal(addLiqCalls, 1);
            assert.equal(allowance, 0n, "exact-clear must leave zero residual allowance");
          };

          // 1. Resolve right program via resolveSelectorProgramByTrial and verify binding store cache
          const trialRes = await resolveSelectorProgramByTrial({
            definition: fam.def,
            edgeKey: sqlEdgeBindingKey(edge),
            store,
            compileCandidates: pk =>
              compileSqlTrialLegs({
                source: SOURCE,
                definition: fam.def,
                executor: EXECUTOR,
                transactionOrigin: ORIGIN,
                edge,
                programKey: pk,
                ignoreBindingCache: pk === undefined,
              }).legs,
            evaluateLeg(leg) {
              try {
                runDepositSim(leg.leg.program, 10_000n, 9_980n, EXECUTOR);
                return { ok: true, amountOut: 9_980n };
              } catch (err) {
                return { ok: false, reason: err instanceof Error ? err.message : String(err) };
              }
            },
          });
          assert.equal(
            trialRes.status,
            "bound",
            `${spec.selector} (${nCoins}coin, ${coinKind}, idx=${depositIdx}) failed trial`,
          );

          // 2. Also verify static topology folding (collectCandidateImmutableTopologyCalls) + external recipient on 3-arg
          const boundEntry = fam.entries.find(e => e.programKey === trialRes.leg.programKey)!;
          const topoCalls = collectCandidateImmutableTopologyCalls({
            definition: fam.def,
            edge,
            executor: EXECUTOR,
            transactionOrigin: ORIGIN,
            programKey: boundEntry.programKey,
          });
          assert.equal(topoCalls.length, nCoins);
          const folded = new Map<string, "reverted" | string>();
          for (const tc of topoCalls) {
            const sel = tc.calldata.slice(0, 10).toLowerCase();
            const q = Number(
              COMMON_ABI.decodeFunctionData(
                sel === coinsUintSel ? "coins(uint256)" : "coins(int128)",
                tc.calldata,
              )[0],
            );
            folded.set(`${tc.target}:${tc.calldata}`, encodeAddr(coins[q]!));
          }

          const recipientsToTest = spec.hasReceiver ? [EXECUTOR, EXTERNAL_RECIPIENT] : [EXECUTOR];
          for (const recipient of recipientsToTest) {
            const foldedProg = compileProgramBytecode(fam.def, boundEntry.program, {
              pool,
              tokenIn,
              tokenOut: lpToken,
              recipient,
              minAmountOut: 4_500n,
              foldedStaticCallResults: folded,
            });
            runDepositSim(hexlify(foldedProg.bytes()), 5_000n, 4_990n, recipient);
          }
        }
      }
    }
  }
});
