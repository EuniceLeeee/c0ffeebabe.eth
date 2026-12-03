import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Interface, ZeroAddress, toBeHex } from "ethers";
import { compileSelectorExecutionSource, readSelectorProgramSourcesSync } from "../build-selector-execution-source.js";
import { readSelectorDiscoveryRuleHash } from "../venues/selector-discovery-rule-hash.js";
import { normalizeSelectorNativeExecutionDefinition as normalize } from "../venues/selector-native-definition.js";
import { selectExecutionPrograms, selectSingleExecution } from "../venues/selector-program-role.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import { readSelectorSourceIdentity, issueDirectSelectorSourceIdentity, assertSelectorSourceIdentity } from "../venues/selector-source-identity.js";
import { sqlSelectorModules } from "../sql-edge-live-producer.js";
import { isEnabledSqlExecutionLeg } from "../sql-execution-selectors.js";
import { discoverFamilyEventEdges } from "../../../../scripts/selector-family-event-discovery.mjs";

import { discover as discoverBc157ac1 } from "../venues/selector-native/selector-bc157ac1-family/discover.mjs";
import { discover as discover9f40a7b3 } from "../venues/selector-native/selector-9f40a7b3-family/discover.mjs";
import { discover as discover836a1040 } from "../venues/selector-native/selector-836a1040-family/discover.mjs";
import { discover as discoverA318c1a4 } from "../venues/selector-native/selector-a318c1a4-family/discover.mjs";
import { discover as discoverE8eda9df } from "../venues/selector-native/selector-e8eda9df-family/discover.mjs";
import { discover as discover4232cd63 } from "../venues/selector-native/selector-4232cd63-family/discover.mjs";
import { discover as discover90323177 } from "../venues/selector-native/selector-90323177-family/discover.mjs";
import { discover as discover26441318 } from "../venues/selector-native/selector-26441318-family/discover.mjs";
import { discover as discover3edd1128 } from "../venues/selector-native/selector-3edd1128-family/discover.mjs";

const H = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const addr = (n: number) => toBeHex(n, 20);
const source = { number: 26500000, generation: 26500000, hash: toBeHex(26500000, 32) };

const UNDERLYING = addr(101);
const RECEIPT = addr(102);
const RECEIPT_ALT = addr(103);
const POOL = addr(104);
const ROUTER = addr(105);
const USER = addr(106);
const OWNER = addr(107);
const EXECUTOR = addr(108);

const abi = new Interface([
  "function asset() view returns (address)",
  "function baseToken() view returns (address)",
  "function getReserveData(address) view returns ((uint256,uint128,uint128,uint128,uint128,uint128,uint40,uint16,address,address,address,address,uint128,uint128,uint128))",
  "function assetStorage(address) view returns (address,address,address,uint256,uint256,uint256)",
  "function deposit(uint256,address,uint256) returns (uint256)",
  "function redeem(uint256,address,address,uint256) returns (uint256)",
  "function mint(uint256,address,uint256) returns (uint256)",
  "function withdraw(uint256,address,address,uint256) returns (uint256)",
  "function deposit(address,uint256,address,uint16)",
  "function supplyTo(address,address,uint256)",
  "function supplyFrom(address,address,address,uint256)",
  "function withdrawFrom(address,address,address,uint256)",
  "function deposit(address,uint256,bool) returns (uint256,uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function transferFrom(address,address,uint256) returns (bool)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
  "event Deposit(address indexed sender,address indexed owner,uint256 assets,uint256 shares)",
  "event Withdraw(address indexed sender,address indexed receiver,address indexed owner,uint256 assets,uint256 shares)",
  "event Supply(address indexed reserve,address user,address indexed onBehalfOf,uint256 amount,uint16 indexed referralCode)",
  "event Deposit(address indexed reserve,address user,address indexed onBehalfOf,uint256 amount,uint16 indexed referralCode)",
  "event Mint(address indexed caller,address indexed onBehalfOf,uint256 value,uint256 balanceIncrease,uint256 index)",
  "event Mint(address indexed account,uint256 amount,uint256 index)",
  "event Supply(address indexed from,address indexed dst,uint256 amount)",
  "event Withdraw(address indexed src,address indexed to,uint256 amount)",
  "event Deposit(address indexed asset,address indexed depositor,uint256 amount,bool collateralOnly)",
]);

const f = (path: string, sender: string, target: string, input: string, ok = true) => ({
  path,
  ok,
  kind: "call",
  sender,
  target,
  input,
  value: "0",
  output: null,
});
const evLog = (idx: number, emitter: string, eventSig: string, args: unknown[]) => ({
  idx,
  emitter,
  ...abi.encodeEventLog(abi.getEvent(eventSig)!, args),
});

interface LendingProtocolSpec {
  readonly tag: string;
  readonly expectedExecCount: number;
  readonly variants: ReadonlyArray<{
    readonly dirId: string;
    readonly tokenIn: string;
    readonly tokenOut: string;
    readonly replyCall: (method: string) => string;
    readonly badReplyCall: (method: string) => string;
  }>;
}

const SPECS: readonly LendingProtocolSpec[] = [
  {
    tag: "bc157ac1",
    expectedExecCount: 1,
    variants: [{
      dirId: "ftoken-deposit",
      tokenIn: UNDERLYING,
      tokenOut: POOL,
      replyCall: () => abi.encodeFunctionResult("asset", [UNDERLYING]),
      badReplyCall: () => abi.encodeFunctionResult("asset", [ZeroAddress]),
    }],
  },
  {
    tag: "9f40a7b3",
    expectedExecCount: 1,
    variants: [{
      dirId: "ftoken-redeem",
      tokenIn: POOL,
      tokenOut: UNDERLYING,
      replyCall: () => abi.encodeFunctionResult("asset", [UNDERLYING]),
      badReplyCall: () => abi.encodeFunctionResult("asset", [ZeroAddress]),
    }],
  },
  {
    tag: "836a1040",
    expectedExecCount: 1,
    variants: [{
      dirId: "ftoken-mint",
      tokenIn: UNDERLYING,
      tokenOut: POOL,
      replyCall: () => abi.encodeFunctionResult("asset", [UNDERLYING]),
      badReplyCall: () => abi.encodeFunctionResult("asset", [ZeroAddress]),
    }],
  },
  {
    tag: "a318c1a4",
    expectedExecCount: 1,
    variants: [{
      dirId: "ftoken-withdraw",
      tokenIn: POOL,
      tokenOut: UNDERLYING,
      replyCall: () => abi.encodeFunctionResult("asset", [UNDERLYING]),
      badReplyCall: () => abi.encodeFunctionResult("asset", [ZeroAddress]),
    }],
  },
  {
    tag: "e8eda9df",
    expectedExecCount: 1,
    variants: [{
      dirId: "aave-v3-deposit",
      tokenIn: UNDERLYING,
      tokenOut: RECEIPT,
      replyCall: () =>
        abi.encodeFunctionResult("getReserveData", [[0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, RECEIPT, addr(1), addr(2), addr(3), 0n, 0n, 0n]]),
      badReplyCall: () =>
        abi.encodeFunctionResult("getReserveData", [[0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, ZeroAddress, addr(1), addr(2), addr(3), 0n, 0n, 0n]]),
    }],
  },
  {
    tag: "4232cd63",
    expectedExecCount: 1,
    variants: [{
      dirId: "comet-base-supply-to",
      tokenIn: UNDERLYING,
      tokenOut: POOL,
      replyCall: () => abi.encodeFunctionResult("baseToken", [UNDERLYING]),
      badReplyCall: () => abi.encodeFunctionResult("baseToken", [ZeroAddress]),
    }],
  },
  {
    tag: "90323177",
    expectedExecCount: 1,
    variants: [{
      dirId: "comet-base-supply-from",
      tokenIn: UNDERLYING,
      tokenOut: POOL,
      replyCall: () => abi.encodeFunctionResult("baseToken", [UNDERLYING]),
      badReplyCall: () => abi.encodeFunctionResult("baseToken", [ZeroAddress]),
    }],
  },
  {
    tag: "26441318",
    expectedExecCount: 1,
    variants: [{
      dirId: "comet-base-withdraw-from",
      tokenIn: POOL,
      tokenOut: UNDERLYING,
      replyCall: () => abi.encodeFunctionResult("baseToken", [UNDERLYING]),
      badReplyCall: () => abi.encodeFunctionResult("baseToken", [ZeroAddress]),
    }],
  },
  {
    tag: "3edd1128",
    expectedExecCount: 2,
    variants: [
      {
        dirId: "silo-v1-deposit-collateral",
        tokenIn: UNDERLYING,
        tokenOut: RECEIPT,
        replyCall: () => abi.encodeFunctionResult("assetStorage", [RECEIPT, RECEIPT_ALT, addr(9), 0n, 0n, 0n]),
        badReplyCall: () => abi.encodeFunctionResult("assetStorage", [ZeroAddress, ZeroAddress, ZeroAddress, 0n, 0n, 0n]),
      },
      {
        dirId: "silo-v1-deposit-collateral-only",
        tokenIn: UNDERLYING,
        tokenOut: RECEIPT_ALT,
        replyCall: () => abi.encodeFunctionResult("assetStorage", [RECEIPT, RECEIPT_ALT, addr(9), 0n, 0n, 0n]),
        badReplyCall: () => abi.encodeFunctionResult("assetStorage", [ZeroAddress, ZeroAddress, ZeroAddress, 0n, 0n, 0n]),
      },
    ],
  },
];

for (const spec of SPECS) {
  test(`lending protocol 0x${spec.tag} compiles deterministically, registers as enabled protocol, and binds 0-RPC & RPC identities`, async () => {
    const dirUrl = new URL(`../venues/selector-native/selector-${spec.tag}-family/`, import.meta.url);
    const execSrc = JSON.parse(readFileSync(new URL("execution.source.json", dirUrl), "utf8"));
    const idSrc = JSON.parse(readFileSync(new URL("identity.source.json", dirUrl), "utf8"));
    const programSources = readSelectorProgramSourcesSync(dirUrl);
    const generated = JSON.parse(readFileSync(new URL(`selector-${spec.tag}.json`, dirUrl), "utf8"));
    const ruleHash = await readSelectorDiscoveryRuleHash(dirUrl, new URL("../../../../scripts/", import.meta.url));
    const compiled = compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources);
    assert.deepEqual(generated, compiled);

    const mod = sqlSelectorModules.get(`0x${spec.tag}`)!;
    assert.ok(mod, `0x${spec.tag} registered in sqlSelectorModules`);
    assert.equal(mod.definition.domain, "protocol");
    assert.equal(isEnabledSqlExecutionLeg(mod), true);

    const def = normalize(compiled);
    const execPrograms = selectExecutionPrograms(def);
    assert.equal(execPrograms.length, spec.expectedExecCount);
    if (spec.expectedExecCount === 1) {
      assert.equal(selectSingleExecution(def).program.type, "execution");
    }

    for (const [idx, variant] of spec.variants.entries()) {
      const edge = {
        chainId: 1 as const,
        selector: `0x${spec.tag}`,
        poolAddress: POOL,
        tokenIn: variant.tokenIn,
        tokenOut: variant.tokenOut,
      };
      const expectedProgramKey = execPrograms.length === 1 ? execPrograms[0]!.programKey : execPrograms[idx]!.programKey;
      const direct = issueDirectSelectorSourceIdentity({ definition: def, edge, source, programKey: expectedProgramKey });
      assert.equal(direct.matches.length, 1, `direct identity failed for 0x${spec.tag} (${variant.dirId}): ${direct.issues.join("; ")}`);
      assertSelectorSourceIdentity(direct.matches[0]!, { definition: def, edge, source, programKey: expectedProgramKey });

      const trialFromIdentity = compileSqlTrialLegs({
        source,
        definition: def,
        executor: EXECUTOR,
        transactionOrigin: OWNER,
        programKey: expectedProgramKey,
        sourceIdentity: direct.matches[0]!,
        edge,
      });
      assert.equal(trialFromIdentity.legs.length, 1, trialFromIdentity.issues.join("; "));
      assert.equal(trialFromIdentity.legs[0]!.taxonomy.slotKind, "protocol");
      assert.ok(trialFromIdentity.legs[0]!.leg.program.toLowerCase().includes(spec.tag));

      const recipes = compileSqlExecutionParamPlan(def).recipes.map(({ index, requirements }) => ({
        index,
        observed: [],
        missing: requirements.filter(r => !r.sources.some(s => ["runtime", "edge", "fixed"].includes(s.kind))).map(r => r.key),
      }));
      const trial = compileSqlTrialLegs({
        source,
        definition: def,
        executor: EXECUTOR,
        transactionOrigin: OWNER,
        programKey: expectedProgramKey,
        edge: {
          ...edge,
          executionParamEvidence: {
            consensus: "uniform",
            definitionSha256: H(def),
            txHash: toBeHex(999, 32),
            callPath: "",
            innerSwapPath: null,
            recipes,
          },
        },
      });
      assert.equal(trial.legs.length, 1, trial.issues.join("; "));
      assert.equal(trial.legs[0]!.taxonomy.slotKind, "protocol");
      assert.ok(trial.legs[0]!.leg.program.toLowerCase().includes(spec.tag));

      const okRes = await readSelectorSourceIdentity({
        definition: def,
        edge,
        source,
        readRequests: async requests => requests.map(r => ({
          id: r.id,
          ok: true as const,
          source,
          completion: r.kind === "eth-call" ? ("returned" as const) : ("reverted-as-declared" as const),
          data: r.kind === "eth-call" ? variant.replyCall(r.data.slice(0, 10)) : "0x",
          provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
        })),
      });
      assert.equal(okRes.matches.length, 1, okRes.issues.join("; "));
      assert.equal(okRes.matches[0]!.direction, variant.dirId);

      const badRes = await readSelectorSourceIdentity({
        definition: def,
        edge,
        source,
        readRequests: async requests => requests.map(r => ({
          id: r.id,
          ok: true as const,
          source,
          completion: r.kind === "eth-call" ? ("returned" as const) : ("reverted-as-declared" as const),
          data: r.kind === "eth-call" ? variant.badReplyCall(r.data.slice(0, 10)) : "0x",
          provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(2, 32) },
        })),
      });
      assert.equal(badRes.matches.length, 0);
    }
  });
}

test("all 9 lending protocol discover.mjs modules extract exact receipt edges and reject malformed inputs", () => {
  const modules: Record<string, any> = {
    "0xbc157ac1": discoverBc157ac1,
    "0x9f40a7b3": discover9f40a7b3,
    "0x836a1040": discover836a1040,
    "0xa318c1a4": discoverA318c1a4,
    "0xe8eda9df": discoverE8eda9df,
    "0x4232cd63": discover4232cd63,
    "0x90323177": discover90323177,
    "0x26441318": discover26441318,
    "0x3edd1128": discover3edd1128,
  };
  const rules = Object.fromEntries(
    Object.keys(modules).map(sel => [
      sel,
      JSON.parse(readFileSync(new URL(`../venues/selector-native/selector-${sel.slice(2)}-family/edge-discovery.json`, import.meta.url), "utf8")),
    ]),
  );
  const run = (frames: any[], logs: any[]) => discoverFamilyEventEdges(frames, logs, rules, modules);
  const root = () => f("", USER, ROUTER, "0xdeadbeef");

  // 1. 0xbc157ac1 Fluid fToken deposit(assets, receiver, minOut)
  {
    const edges = run(
      [
        root(),
        f("0", ROUTER, POOL, abi.encodeFunctionData("deposit(uint256,address,uint256)", [1000n, OWNER, 900n])),
        f("0,0", POOL, UNDERLYING, abi.encodeFunctionData("transferFrom", [ROUTER, POOL, 1000n])),
      ],
      [
        evLog(1, UNDERLYING, "Transfer", [ROUTER, POOL, 1000n]),
        evLog(2, POOL, "Transfer", [ZeroAddress, OWNER, 950n]),
        evLog(3, POOL, "Deposit(address,address,uint256,uint256)", [ROUTER, OWNER, 1000n, 950n]),
      ],
    );
    assert.equal(edges.length, 1);
    assert.equal(edges[0]!.selector, "0xbc157ac1");
    assert.equal(edges[0]!.tokenIn, UNDERLYING);
    assert.equal(edges[0]!.tokenOut, POOL);
    assert.equal(edges[0]!.evidence, "ftoken-deposit-min-out");
  }

  // 2. 0x9f40a7b3 Fluid fToken redeem(shares, receiver, owner, minOut)
  {
    const edges = run(
      [
        root(),
        f("0", ROUTER, POOL, abi.encodeFunctionData("redeem(uint256,address,address,uint256)", [950n, OWNER, ROUTER, 900n])),
        f("0,0", POOL, UNDERLYING, abi.encodeFunctionData("transfer", [OWNER, 1000n])),
      ],
      [
        evLog(1, POOL, "Transfer", [ROUTER, ZeroAddress, 950n]),
        evLog(2, UNDERLYING, "Transfer", [POOL, OWNER, 1000n]),
        evLog(3, POOL, "Withdraw(address,address,address,uint256,uint256)", [ROUTER, OWNER, ROUTER, 1000n, 950n]),
      ],
    );
    assert.equal(edges.length, 1);
    assert.equal(edges[0]!.tokenIn, POOL);
    assert.equal(edges[0]!.tokenOut, UNDERLYING);
    assert.equal(edges[0]!.evidence, "ftoken-redeem-min-out");
  }

  // 3. 0x836a1040 Fluid fToken mint(shares, receiver, maxAssets)
  {
    const edges = run(
      [
        root(),
        f("0", ROUTER, POOL, abi.encodeFunctionData("mint(uint256,address,uint256)", [950n, OWNER, 1100n])),
        f("0,0", POOL, UNDERLYING, abi.encodeFunctionData("transferFrom", [ROUTER, POOL, 1000n])),
      ],
      [
        evLog(1, UNDERLYING, "Transfer", [ROUTER, POOL, 1000n]),
        evLog(2, POOL, "Transfer", [ZeroAddress, OWNER, 950n]),
        evLog(3, POOL, "Deposit(address,address,uint256,uint256)", [ROUTER, OWNER, 1000n, 950n]),
      ],
    );
    assert.equal(edges.length, 1);
    assert.equal(edges[0]!.evidence, "ftoken-mint-max-in");
    // Must reject when actual assets > maxIn
    const rejected = run(
      [
        root(),
        f("0", ROUTER, POOL, abi.encodeFunctionData("mint(uint256,address,uint256)", [950n, OWNER, 999n])),
        f("0,0", POOL, UNDERLYING, abi.encodeFunctionData("transferFrom", [ROUTER, POOL, 1000n])),
      ],
      [
        evLog(1, UNDERLYING, "Transfer", [ROUTER, POOL, 1000n]),
        evLog(2, POOL, "Transfer", [ZeroAddress, OWNER, 950n]),
        evLog(3, POOL, "Deposit(address,address,uint256,uint256)", [ROUTER, OWNER, 1000n, 950n]),
      ],
    );
    assert.equal(rejected.length, 0);
  }

  // 4. 0xa318c1a4 Fluid fToken withdraw(assets, receiver, owner, maxBurn)
  {
    const edges = run(
      [
        root(),
        f("0", ROUTER, POOL, abi.encodeFunctionData("withdraw(uint256,address,address,uint256)", [1000n, OWNER, ROUTER, 980n])),
        f("0,0", POOL, UNDERLYING, abi.encodeFunctionData("transfer", [OWNER, 1000n])),
      ],
      [
        evLog(1, POOL, "Transfer", [ROUTER, ZeroAddress, 950n]),
        evLog(2, UNDERLYING, "Transfer", [POOL, OWNER, 1000n]),
        evLog(3, POOL, "Withdraw(address,address,address,uint256,uint256)", [ROUTER, OWNER, ROUTER, 1000n, 950n]),
      ],
    );
    assert.equal(edges.length, 1);
    assert.equal(edges[0]!.evidence, "ftoken-withdraw-max-in");
  }

  // 5a. 0xe8eda9df Aave V3 / Spark deposit(asset, amount, onBehalfOf, 0)
  {
    const edgesV3 = run(
      [
        root(),
        f("0", ROUTER, POOL, abi.encodeFunctionData("deposit(address,uint256,address,uint16)", [UNDERLYING, 500n, OWNER, 0])),
        f("0,0", POOL, UNDERLYING, abi.encodeFunctionData("transferFrom", [ROUTER, RECEIPT, 500n])),
        f("0,1", POOL, RECEIPT, "0x40c10f19"),
      ],
      [
        evLog(1, UNDERLYING, "Transfer", [ROUTER, RECEIPT, 500n]),
        evLog(2, RECEIPT, "Mint(address,address,uint256,uint256,uint256)", [ROUTER, OWNER, 505n, 5n, 10n ** 27n]),
        evLog(3, POOL, "Supply(address,address,address,uint256,uint16)", [UNDERLYING, ROUTER, OWNER, 500n, 0]),
      ],
    );
    assert.equal(edgesV3.length, 1);
    assert.equal(edgesV3[0]!.tokenIn, UNDERLYING);
    assert.equal(edgesV3[0]!.tokenOut, RECEIPT);
    assert.equal(edgesV3[0]!.evidence, "aave-v3-deposit");
  }

  // 5b. 0xe8eda9df Aave V2 deposit(asset, amount, onBehalfOf, 0)
  {
    const edgesV2 = run(
      [
        root(),
        f("0", ROUTER, POOL, abi.encodeFunctionData("deposit(address,uint256,address,uint16)", [UNDERLYING, 500n, OWNER, 0])),
        f("0,0", POOL, UNDERLYING, abi.encodeFunctionData("transferFrom", [ROUTER, RECEIPT, 500n])),
        f("0,1", POOL, RECEIPT, "0x40c10f19"),
      ],
      [
        evLog(1, UNDERLYING, "Transfer", [ROUTER, RECEIPT, 500n]),
        evLog(2, RECEIPT, "Mint(address,uint256,uint256)", [OWNER, 500n, 10n ** 27n]),
        evLog(3, POOL, "Deposit(address,address,address,uint256,uint16)", [UNDERLYING, ROUTER, OWNER, 500n, 0]),
      ],
    );
    assert.equal(edgesV2.length, 1);
    assert.equal(edgesV2[0]!.evidence, "aave-v2-deposit");
  }

  // 6. 0x4232cd63 Comet supplyTo(dst, asset, amt)
  {
    const edges = run(
      [
        root(),
        f("0", ROUTER, POOL, abi.encodeFunctionData("supplyTo", [OWNER, UNDERLYING, 700n])),
        f("0,0", POOL, UNDERLYING, abi.encodeFunctionData("transferFrom", [ROUTER, POOL, 700n])),
      ],
      [
        evLog(1, UNDERLYING, "Transfer", [ROUTER, POOL, 700n]),
        evLog(2, POOL, "Supply(address,address,uint256)", [ROUTER, OWNER, 700n]),
        evLog(3, POOL, "Transfer", [ZeroAddress, OWNER, 700n]),
      ],
    );
    assert.equal(edges.length, 1);
    assert.equal(edges[0]!.tokenIn, UNDERLYING);
    assert.equal(edges[0]!.tokenOut, POOL);
    assert.equal(edges[0]!.evidence, "comet-base-supply-to");
  }

  // 7. 0x90323177 Comet supplyFrom(from, dst, asset, amt)
  {
    const edges = run(
      [
        root(),
        f("0", ROUTER, POOL, abi.encodeFunctionData("supplyFrom", [OWNER, EXECUTOR, UNDERLYING, 700n])),
        f("0,0", POOL, UNDERLYING, abi.encodeFunctionData("transferFrom", [OWNER, POOL, 700n])),
      ],
      [
        evLog(1, UNDERLYING, "Transfer", [OWNER, POOL, 700n]),
        evLog(2, POOL, "Supply(address,address,uint256)", [OWNER, EXECUTOR, 700n]),
        evLog(3, POOL, "Transfer", [ZeroAddress, EXECUTOR, 700n]),
      ],
    );
    assert.equal(edges.length, 1);
    assert.equal(edges[0]!.tokenIn, UNDERLYING);
    assert.equal(edges[0]!.tokenOut, POOL);
    assert.equal(edges[0]!.evidence, "comet-base-supply-from");
  }

  // 8. 0x26441318 Comet withdrawFrom(src, to, asset, amt)
  {
    const edges = run(
      [
        root(),
        f("0", ROUTER, POOL, abi.encodeFunctionData("withdrawFrom", [OWNER, EXECUTOR, UNDERLYING, 700n])),
        f("0,0", POOL, UNDERLYING, abi.encodeFunctionData("transfer", [EXECUTOR, 700n])),
      ],
      [
        evLog(1, UNDERLYING, "Transfer", [POOL, EXECUTOR, 700n]),
        evLog(2, POOL, "Withdraw(address,address,uint256)", [OWNER, EXECUTOR, 700n]),
        evLog(3, POOL, "Transfer", [OWNER, ZeroAddress, 700n]),
      ],
    );
    assert.equal(edges.length, 1);
    assert.equal(edges[0]!.tokenIn, POOL);
    assert.equal(edges[0]!.tokenOut, UNDERLYING);
    assert.equal(edges[0]!.evidence, "comet-base-withdraw-from");
  }

  // 9. 0x3edd1128 Silo V1 deposit(asset, amt, false | true)
  for (const [colOnly, expectedOut, expectedEvidence] of [
    [false, RECEIPT, "silo-v1-deposit-collateral"],
    [true, RECEIPT_ALT, "silo-v1-deposit-collateral-only"],
  ] as const) {
    const edges = run(
      [
        root(),
        f("0", OWNER, POOL, abi.encodeFunctionData("deposit(address,uint256,bool)", [UNDERLYING, 1200n, colOnly])),
        f("0,0", POOL, UNDERLYING, abi.encodeFunctionData("transferFrom", [OWNER, POOL, 1200n])),
        f("0,1", POOL, expectedOut, "0x40c10f19"),
      ],
      [
        evLog(1, UNDERLYING, "Transfer", [OWNER, POOL, 1200n]),
        evLog(2, expectedOut, "Transfer", [ZeroAddress, OWNER, 1200n]),
        evLog(3, POOL, "Deposit(address,address,uint256,bool)", [UNDERLYING, OWNER, 1200n, colOnly]),
      ],
    );
    assert.equal(edges.length, 1);
    assert.equal(edges[0]!.tokenIn, UNDERLYING);
    assert.equal(edges[0]!.tokenOut, expectedOut);
    assert.equal(edges[0]!.evidence, expectedEvidence);
  }
});
