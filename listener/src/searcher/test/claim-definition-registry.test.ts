import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ethers } from "ethers";
import type { LoadedTouchBindingsTable } from "../parquet-edge-touch-bindings.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import { defineClaimFamily } from "../venues/adapter-family-plugin.js";
import {
  normalizeSelectorNativeClaimDefinition,
  validateSelectorNativeClaimDefinition,
  compileSelectorNativeClaimFamily,
} from "../venues/selector-native-claim.js";
import {
  compileSelectorExecutionSource,
  readSelectorProgramSourcesSync,
} from "../build-selector-execution-source.js";
import { readSelectorDiscoveryRuleHash } from "../venues/selector-discovery-rule-hash.js";
import { defineSelectorFamilyModule } from "../venues/selector-family-module.js";
import { selectorFamilySemanticHash } from "../venues/selector-family-definition.js";
import { ClaimRegistry } from "../claim/claim-registry.js";
import {
  readClaimSurplus,
  subscribeClaimSurplusReader,
  type ClaimSurplusSnapshot,
} from "../claim/claim-surplus-reader.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";

const EXECUTOR = "0x00000000000000000000000000000000b07c0de5";
const PAIR_A = "0x000000000000000000000000000000000000aa01";
const PAIR_B = "0x000000000000000000000000000000000000bb02";
const TOKEN_A = "0x0000000000000000000000000000000000001001";
const TOKEN_B = "0x0000000000000000000000000000000000001002";
const TOKEN_C = "0x0000000000000000000000000000000000001003";
const DEP_CONTRACT = "0x000000000000000000000000000000000000d391";
const ALICE = "0x000000000000000000000000000000000000cafe";
const BOB = "0x000000000000000000000000000000000000babe";

const SOURCE: CanonicalSource = {
  number: 25_000_001,
  hash: `0x${"ab".repeat(32)}`,
  generation: 1,
};

const PAIR_IFACE = new ethers.Interface([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112,uint112,uint32)",
]);
const ERC20_IFACE = new ethers.Interface([
  "function balanceOf(address) view returns (uint256)",
]);
const TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)");
const REBASE_TOPIC = ethers.id("SharePriceUpdated(uint256)");
const UNIV2_SWAP_SELECTOR = "0x022c0d9f";
const UNIV3_SWAP_SELECTOR = "0x128acb08";

function loadSkimDef() {
  return JSON.parse(
    readFileSync(
      new URL(
        "../venues/selector-native/selector-bc25cf77-family/selector-bc25cf77.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
}

test("selector-native-claim unified 4-file source compiles, isolates meta, supports multi-program + oracle, and rejects amountIn", async () => {
  const famDirUrl = new URL("../venues/selector-native/selector-bc25cf77-family/", import.meta.url);
  const scriptsDirUrl = new URL("../../../../scripts/", import.meta.url);
  const execSrc = JSON.parse(readFileSync(new URL("execution.source.json", famDirUrl), "utf8"));
  const idSrc = JSON.parse(readFileSync(new URL("identity.source.json", famDirUrl), "utf8"));
  const programSources = readSelectorProgramSourcesSync(famDirUrl);
  const ruleHash = await readSelectorDiscoveryRuleHash(famDirUrl, scriptsDirUrl);
  const compiledFromSources = compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources);

  const raw = loadSkimDef();
  assert.deepEqual(raw, compiledFromSources, "generated selector-bc25cf77.json must match compiled 4-file source JSON");

  const normalized = normalizeSelectorNativeClaimDefinition(raw);
  assert.equal(normalized.domain, "claim");
  assert.equal(normalized.selector, "0xbc25cf77");
  assert.equal(normalized.targetSource?.kind, "ready-edge-pools");
  assert.deepEqual(normalized.targetSource?.selectors, [UNIV2_SWAP_SELECTOR]);

  // Idempotent normalization + meta edits do not affect semantic hash.
  assert.deepEqual(normalizeSelectorNativeClaimDefinition(normalized), normalized);
  const metaChanged = {
    ...raw,
    meta: { label: "renamed label", notes: ["arbitrary text"] },
  };
  assert.equal(selectorFamilySemanticHash(metaChanged), selectorFamilySemanticHash(raw));

  // Changing targetSource selector DOES alter semantic hash.
  const targetChanged = {
    ...raw,
    targetSource: { kind: "ready-edge-pools", selectors: [UNIV3_SWAP_SELECTOR] },
  };
  assert.notEqual(selectorFamilySemanticHash(targetChanged), selectorFamilySemanticHash(raw));

  // Compile plugin & module contract
  const plugin = defineClaimFamily(compileSelectorNativeClaimFamily(raw));
  assert.equal(plugin.manifest.domain, "claim");
  assert.equal(plugin.actionAdapters[0]?.descriptor.edgeKind, "protocol");
  assert.equal(plugin.actionAdapters[0]?.descriptor.action, "convert");
  assert.equal(plugin.actionAdapters[0]?.descriptor.leavesStandingPositionDefault, false);
  assert.equal(plugin.claim.targetSource.kind, "ready-edge-pools");
  assert.deepEqual(plugin.claim.targetSource.selectors, [UNIV2_SWAP_SELECTOR]);

  const mod = defineSelectorFamilyModule(raw);
  assert.equal(mod.definition.domain, "claim");

  // Multi-program variant + oracle.json compilation works cleanly through the unified compiler.
  const altProgram = {
    ...programSources[0],
    id: "v2-skim-alt",
    surplus: { call: "function balanceOf(address) view returns (uint256)", to: "$tokenOut", args: ["$target"], output: 0 },
  };
  const compiledMulti = compileSelectorExecutionSource(
    { ...execSrc, state: { ...execSrc.state, on: ["call-target", "log-emitter", "asset-transfer-endpoint", "oracle"] } },
    ruleHash,
    idSrc,
    [programSources[0], altProgram],
    {
      format: "selector-oracle-touch/v1",
      selector: "0xbc25cf77",
      probes: [
        {
          id: "claim-oracle-probe",
          kind: "oracle-getters",
          rootCalls: [
            { to: "$pool", call: "function token0() view returns (address)" },
          ],
        },
      ],
    },
  );
  const normalizedMulti = normalizeSelectorNativeClaimDefinition(compiledMulti);
  assert.equal(
    normalizedMulti.programs.filter((p) => p.type !== "independentIdentity").length,
    2,
    "multi-program claim must compile all execution programs",
  );
  assert.equal(normalizedMulti.oracleTouch?.probes[0]?.id, "claim-oracle-probe");

  const execProgIdx = raw.programs.findIndex((p: Record<string, unknown>) => p.type !== "independentIdentity");
  assert(execProgIdx >= 0);
  const baseExecProg = raw.programs[execProgIdx];
  const withModifiedExec = (patch: Record<string, unknown>) => ({
    ...raw,
    programs: raw.programs.map((p: Record<string, unknown>, idx: number) => (idx === execProgIdx ? { ...p, ...patch } : p)),
  });

  // Reject wrong domain, amountIn roles/refs, missing debitMaximum="0", mismatched execution selector.
  assert.throws(
    () => validateSelectorNativeClaimDefinition({ ...raw, domain: "protocol" }),
    /domain='claim'/,
  );
  assert.throws(
    () =>
      validateSelectorNativeClaimDefinition(
        withModifiedExec({
          parameters: [{ path: [0], role: "amountIn" }],
        }),
      ),
    /amountIn|role/,
  );
  assert.throws(
    () =>
      validateSelectorNativeClaimDefinition(
        withModifiedExec({
          execution: {
            ...baseExecProg.execution,
            steps: [
              {
                ...baseExecProg.execution.steps[0],
                call: {
                  ...baseExecProg.execution.steps[0].call,
                  args: ["$amountIn"],
                },
              },
            ],
          },
        }),
      ),
    /amountIn/,
  );
  assert.throws(
    () =>
      validateSelectorNativeClaimDefinition(
        withModifiedExec({
          surplusFlow: {
            ...baseExecProg.surplusFlow,
            steps: [
              {
                ...baseExecProg.surplusFlow.steps[0],
                requests: [{ id: "x", kind: "eth-call", to: "$target", data: { runtime: "amountIn" }, completion: "return-data" }],
              },
            ],
          },
        }),
      ),
    /amountIn/,
  );
  assert.throws(
    () =>
      validateSelectorNativeClaimDefinition(
        withModifiedExec({
          execution: {
            ...baseExecProg.execution,
            effects: [
              { kind: "debit", token: "$tokenOut", account: "$executor", maximum: "1" },
            ],
          },
        }),
      ),
    /debitMaximum='0'/,
  );
  assert.throws(
    () =>
      validateSelectorNativeClaimDefinition(
        withModifiedExec({
          execution: {
            ...baseExecProg.execution,
            steps: [
              {
                id: "skim",
                call: {
                  target: "$target",
                  signature: "function swap(uint256,uint256,address,bytes)",
                  args: [0, 0, "$recipient", "0x"],
                },
              },
            ],
          },
        }),
      ),
    /selector differs/,
  );
});

test("ClaimRegistry builds from synthetic Ready edges, verifies identity once, and tracks data-driven dirtiness", async () => {
  let identityRpcCalls = 0;
  const mockEdges = [
    {
      candidateInstanceKey: "edge-a-01",
      selector: UNIV2_SWAP_SELECTOR,
      poolAddress: PAIR_A,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
    },
    {
      candidateInstanceKey: "edge-a-10",
      selector: UNIV2_SWAP_SELECTOR,
      poolAddress: PAIR_A,
      tokenIn: TOKEN_B,
      tokenOut: TOKEN_A,
    },
    {
      candidateInstanceKey: "edge-b-01",
      selector: UNIV2_SWAP_SELECTOR,
      poolAddress: PAIR_B,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_C,
    },
    {
      // Non-V2 edge touching TOKEN_C that also carries touch-binding co-dependencies [TOKEN_C, DEP_CONTRACT]
      candidateInstanceKey: "edge-dep-c",
      selector: UNIV3_SWAP_SELECTOR,
      poolAddress: "0x000000000000000000000000000000000000cc03",
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_C,
    },
  ];

  const touchBindings: Pick<LoadedTouchBindingsTable, "sqlExtraPoolTouches"> = {
    sqlExtraPoolTouches: new Map([
      [
        "edge-dep-c",
        [
          { poolAddress: TOKEN_C, activity: { on: ["call-target", "log-emitter"], assets: [] } },
          { poolAddress: DEP_CONTRACT, activity: { on: ["call-target", "log-emitter"], assets: [] } },
        ],
      ],
    ]),
  };

  const ethCallBatch = async ({
    calls,
    source,
  }: {
    readonly calls: readonly { readonly id: string; readonly to: string; readonly data: string }[];
    readonly source: CanonicalSource;
  }) => {
    identityRpcCalls += calls.length;
    return calls.map((call) => {
      const to = call.to.toLowerCase();
      const sel = call.data.slice(0, 10).toLowerCase();
      const provenance = { kind: "revm-strict", fingerprint: "test" };
      if (to === PAIR_A.toLowerCase() && sel === PAIR_IFACE.getFunction("token0")!.selector.toLowerCase()) {
        return {
          id: call.id,
          ok: true as const,
          completion: "returned" as const,
          source,
          provenance,
          data: PAIR_IFACE.encodeFunctionResult("token0", [TOKEN_A]),
        };
      }
      if (to === PAIR_A.toLowerCase() && sel === PAIR_IFACE.getFunction("token1")!.selector.toLowerCase()) {
        return {
          id: call.id,
          ok: true as const,
          completion: "returned" as const,
          source,
          provenance,
          data: PAIR_IFACE.encodeFunctionResult("token1", [TOKEN_B]),
        };
      }
      if (to === PAIR_B.toLowerCase() && sel === PAIR_IFACE.getFunction("token0")!.selector.toLowerCase()) {
        return {
          id: call.id,
          ok: true as const,
          completion: "returned" as const,
          source,
          provenance,
          data: PAIR_IFACE.encodeFunctionResult("token0", [TOKEN_A]),
        };
      }
      if (to === PAIR_B.toLowerCase() && sel === PAIR_IFACE.getFunction("token1")!.selector.toLowerCase()) {
        return {
          id: call.id,
          ok: true as const,
          completion: "returned" as const,
          source,
          provenance,
          data: PAIR_IFACE.encodeFunctionResult("token1", [TOKEN_C]),
        };
      }
      return {
        id: call.id,
        ok: false as const,
        source,
        failure: "rpc" as const,
      };
    });
  };

  const registry = await ClaimRegistry.build({
    edges: mockEdges,
    touchBindings,
    source: SOURCE,
    ethCallBatch,
    verifyEagerly: false,
  });

  // 2 targets matching selector 0x022c0d9f; V3 pool 0xcc03 excluded cleanly.
  assert.equal(registry.targets.length, 2);
  assert.equal(identityRpcCalls, 0, "lazy mode performs zero identity RPCs until dirty");

  // 1. Ordinary unrelated Transfer on TOKEN_B between ALICE and BOB does NOT dirty PAIR_A or PAIR_B
  const pad = (addr: string) => ethers.zeroPadValue(addr, 32).toLowerCase();
  assert.deepEqual(
    registry.findDirtyTargetKeys({
      logs: [{ address: TOKEN_B, topics: [TRANSFER_TOPIC, pad(ALICE), pad(BOB)], data: ethers.toBeHex(100, 32) }],
    }),
    [],
  );

  // 2. Direct Transfer into PAIR_A dirties ONLY PAIR_A and triggers identity verification ONCE
  const dirtyPairA = await registry.resolveDirtyInstances({
    logs: [{ address: TOKEN_B, topics: [TRANSFER_TOPIC, pad(ALICE), pad(PAIR_A)], data: ethers.toBeHex(500, 32) }],
    source: SOURCE,
    ethCallBatch,
  });
  assert.equal(dirtyPairA.length, 2);
  assert.equal(identityRpcCalls, 2);
  assert.deepEqual(dirtyPairA[0]!.otherTokens, [TOKEN_B]);
  assert.deepEqual(dirtyPairA[1]!.otherTokens, [TOKEN_A]);

  // Repeating dirty resolution on PAIR_A performs ZERO additional identity RPCs
  await registry.resolveDirtyInstances({
    logs: [{ address: PAIR_A, topics: [ethers.id("Sync(uint112,uint112)")], data: "0x" }],
    source: SOURCE,
    ethCallBatch,
  });
  assert.equal(identityRpcCalls, 2);

  // 3. Log emitted ONLY by external dependency DEP_CONTRACT dirties PAIR_B (via TOKEN_C co-dep), NOT PAIR_A!
  const dirtyDep = await registry.resolveDirtyInstances({
    logs: [{ address: DEP_CONTRACT, topics: [REBASE_TOPIC], data: "0x" }],
    source: SOURCE,
    ethCallBatch,
  });
  assert.equal(dirtyDep.length, 2);
  assert.ok(dirtyDep.every((inst) => inst.target === PAIR_B.toLowerCase()));
  assert.equal(identityRpcCalls, 4);

  // 4. Token contract fallback: non-Transfer rebase log on TOKEN_B (no touchBindings deps for B) dirties PAIR_A!
  const dirtyTokenFallback = registry.findDirtyTargetKeys({
    logs: [{ address: TOKEN_B, topics: [REBASE_TOPIC], data: "0x" }],
  });
  assert.equal(dirtyTokenFallback.length, 1);
  assert.ok(dirtyTokenFallback[0]!.endsWith(PAIR_A.toLowerCase()));
});

test("ClaimSurplusReader deduplicates batched reads, builds claimByToken, and handles onPricingPublished + prefixCalls", async () => {
  const registry = await ClaimRegistry.build({
    edges: [
      { candidateInstanceKey: "e0", selector: UNIV2_SWAP_SELECTOR, poolAddress: PAIR_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
      { candidateInstanceKey: "e1", selector: UNIV2_SWAP_SELECTOR, poolAddress: PAIR_B, tokenIn: TOKEN_A, tokenOut: TOKEN_C },
    ],
    verifyEagerly: false,
  });
  const keyA = registry.targets.find((t) => t.target === PAIR_A.toLowerCase())!.targetKey;
  const keyB = registry.targets.find((t) => t.target === PAIR_B.toLowerCase())!.targetKey;
  const instA = registry.seedVerifiedTarget(keyA, [
    { sideKey: "token0", tokenOut: TOKEN_A, metadata: { reserveIndex: 0 } },
    { sideKey: "token1", tokenOut: TOKEN_B, metadata: { reserveIndex: 1 } },
  ]);
  const instB = registry.seedVerifiedTarget(keyB, [
    { sideKey: "token0", tokenOut: TOKEN_A, metadata: { reserveIndex: 0 } },
    { sideKey: "token1", tokenOut: TOKEN_C, metadata: { reserveIndex: 1 } },
  ]);

  let batchInvocations = 0;
  let lastBatchedCallsCount = 0;
  let sawPrefixCall = false;

  const mockTransport = async ({
    calls,
    source,
    prefixCalls,
  }: {
    readonly calls: readonly { readonly id: string; readonly to: string; readonly data: string }[];
    readonly source: CanonicalSource;
    readonly prefixCalls: readonly unknown[];
  }) => {
    batchInvocations++;
    lastBatchedCallsCount = calls.length;
    sawPrefixCall = prefixCalls.length > 0;
    const extraAfterPrefix = sawPrefixCall ? 123n : 0n;
    return calls.map((call) => {
      const to = call.to.toLowerCase();
      const sel = call.data.slice(0, 10).toLowerCase();
      const provenance = { kind: "revm-strict", fingerprint: "test-surplus" };
      if (sel === PAIR_IFACE.getFunction("getReserves")!.selector.toLowerCase()) {
        return {
          id: call.id,
          ok: true as const,
          completion: "returned" as const,
          source,
          provenance,
          data: PAIR_IFACE.encodeFunctionResult("getReserves", [1000n, 2000n, 1]),
        };
      }
      if (sel === ERC20_IFACE.getFunction("balanceOf")!.selector.toLowerCase()) {
        // PAIR_A: token0 has +250 surplus, token1 has reserve-matching 2000 (0 surplus)
        // PAIR_B: token0 has 900 (< 1000 reserve => 0 surplus), token1 reverts cleanly to test isolation
        if (to === TOKEN_A.toLowerCase()) {
          const decodedArg = ERC20_IFACE.decodeFunctionData("balanceOf", call.data)[0]!.toLowerCase();
          const bal = decodedArg === PAIR_A.toLowerCase() ? 1250n + extraAfterPrefix : 900n;
          return {
            id: call.id,
            ok: true as const,
            completion: "returned" as const,
            source,
            provenance,
            data: ERC20_IFACE.encodeFunctionResult("balanceOf", [bal]),
          };
        }
        if (to === TOKEN_B.toLowerCase()) {
          return {
            id: call.id,
            ok: true as const,
            completion: "returned" as const,
            source,
            provenance,
            data: ERC20_IFACE.encodeFunctionResult("balanceOf", [2000n]),
          };
        }
        return { id: call.id, ok: false as const, source, failure: "rpc" as const };
      }
      return { id: call.id, ok: false as const, source, failure: "rpc" as const };
    });
  };

  // 4 instances (2 pairs * 2 sides) share 2 getReserves() calls + 4 balanceOf() calls = 6 unique calls in 1 batch!
  const topRes = await readClaimSurplus([...instA, ...instB], {
    source: SOURCE,
    transport: mockTransport,
  });
  assert.equal(batchInvocations, 1);
  assert.equal(lastBatchedCallsCount, 6);
  assert.equal(sawPrefixCall, false);
  assert.equal(topRes.quotes.length, 1);
  assert.equal(topRes.quotes[0]!.amount, 250n);
  assert.equal(topRes.claimByToken.get(TOKEN_A.toLowerCase())?.[0]?.amount, 250n);

  // Prefix call mode (simulating post-victim rebalance delta) reuses same reader cleanly
  const postRes = await readClaimSurplus(instA, {
    source: SOURCE,
    prefixCalls: [{ from: ALICE, to: DEP_CONTRACT, data: "0xdeadbeef" }],
    transport: mockTransport,
  });
  assert.equal(sawPrefixCall, true);
  assert.equal(postRes.quotes[0]!.amount, 373n);

  // Subscription to onPricingPublished reads dirty instances when snapshot arrives
  let listenerFn: ((snap: BlockScanStateSnapshot) => void) | undefined;
  let received: ClaimSurplusSnapshot | undefined;
  const sub = subscribeClaimSurplusReader({
    onPricingPublished: (fn) => {
      listenerFn = fn;
      return () => {
        listenerFn = undefined;
      };
    },
    registry,
    readBlockTouchedObservations: async () => ({
      touchedAddresses: [PAIR_A],
    }),
    readSurplusOptions: { transport: mockTransport },
    onSnapshot: (snap) => {
      received = snap;
    },
  });

  listenerFn!({
    sourceBlock: SOURCE.number,
    sourceBlockHash: SOURCE.hash,
    generation: SOURCE.generation,
  } as unknown as BlockScanStateSnapshot);
  await sub.settled();
  assert.ok(received);
  assert.equal(received!.quotes.length, 1);
  assert.equal(received!.quotes[0]!.amount, 250n);
  sub.unsubscribe();
});
