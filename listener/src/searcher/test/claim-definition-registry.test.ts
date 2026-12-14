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
  claimInstanceKey,
  type ClaimBindingEntry,
  type ClaimInstanceRow,
  type ClaimTouchBindingRow,
} from "../sql-claim-tables.js";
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
  assert.equal(normalized.targetSource?.kind, "claim-instances");

  // Idempotent normalization + meta edits do not affect semantic hash.
  assert.deepEqual(normalizeSelectorNativeClaimDefinition(normalized), normalized);
  const metaChanged = {
    ...raw,
    meta: { label: "renamed label", notes: ["arbitrary text"] },
  };
  assert.equal(selectorFamilySemanticHash(metaChanged), selectorFamilySemanticHash(raw));

  // Reject legacy ready-edge-pools targetSource cleanly.
  assert.throws(
    () =>
      validateSelectorNativeClaimDefinition({
        ...raw,
        targetSource: { kind: "ready-edge-pools", selectors: [UNIV3_SWAP_SELECTOR] },
      }),
    /targetSource/,
  );

  // Compile plugin & module contract
  const plugin = defineClaimFamily(compileSelectorNativeClaimFamily(raw));
  assert.equal(plugin.manifest.domain, "claim");
  assert.equal(plugin.actionAdapters[0]?.descriptor.edgeKind, "protocol");
  assert.equal(plugin.actionAdapters[0]?.descriptor.action, "convert");
  assert.equal(plugin.actionAdapters[0]?.descriptor.leavesStandingPositionDefault, false);
  assert.equal(plugin.claim.targetSource.kind, "claim-instances");
  assert.deepEqual(plugin.claim.pricing.programIds, ["v2-skim"]);

  // Fail closed when metadata.programId is omitted or unknown (no silent executionVariants[0] fallback).
  assert.throws(
    () =>
      plugin.claim.execution.buildCalldata({
        target: PAIR_A,
        tokenOut: TOKEN_A,
        executor: EXECUTOR,
        recipient: EXECUTOR,
        sideKey: "token0",
        metadata: { reserveIndex: 0 },
      }),
    /missing bound metadata\.programId/,
  );
  assert.throws(
    () =>
      plugin.claim.execution.buildCalldata({
        target: PAIR_A,
        tokenOut: TOKEN_A,
        executor: EXECUTOR,
        recipient: EXECUTOR,
        sideKey: "token0",
        metadata: { reserveIndex: 0, programId: "unknown-prog" },
      }),
    /unknown bound claim programId/,
  );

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

function makeTestClaimTables() {
  const mkRow = (target: string, tokenOut: string): ClaimInstanceRow => ({
    claimInstanceKey: claimInstanceKey({
      chainId: 1,
      selector: "0xbc25cf77",
      target,
      poolNamespace: null,
      poolId: null,
      tokenOut,
    }),
    familyId: "selector-native-0xbc25cf77",
    chainId: 1,
    selector: "0xbc25cf77",
    target: target.toLowerCase(),
    poolNamespace: null,
    poolId: null,
    tokenOut: tokenOut.toLowerCase(),
    observations: 1,
    witnesses: [
      {
        blockNumber: SOURCE.number,
        blockHash: SOURCE.hash,
        txHash: `0x${"1".repeat(64)}`,
        transactionIndex: 1,
        traceAddress: "0",
        calldata: "0xbc25cf77" + "0".repeat(24) + EXECUTOR.slice(2).toLowerCase(),
        recipient: EXECUTOR.toLowerCase(),
        amountOutRaw: "500",
        netClaimRaw: "500",
        prepaidInRaw: "0",
      },
    ],
  });

  const rows = [
    mkRow(PAIR_A, TOKEN_A),
    mkRow(PAIR_A, TOKEN_B),
    mkRow(PAIR_B, TOKEN_A),
    mkRow(PAIR_B, TOKEN_C),
  ];
  const bindings: Record<string, ClaimBindingEntry> = {};
  const mkBind = (row: ClaimInstanceRow, sideKey: string, reserveIndex: number, otherTokens: string[]) => {
    bindings[row.claimInstanceKey] = {
      claimInstanceKey: row.claimInstanceKey,
      selector: "0xbc25cf77",
      target: row.target,
      tokenOut: row.tokenOut,
      programKey: "parameters:" + "a".repeat(64),
      programId: "v2-skim",
      programHash: "b".repeat(64),
      sideKey,
      otherTokens: otherTokens.map((t) => t.toLowerCase()),
      metadata: { reserveIndex, programId: "v2-skim" },
      actionGroupKey: `v2-skim:${row.target}`,
      anchorBlockHash: SOURCE.hash,
    };
  };
  mkBind(rows[0]!, "token0", 0, [TOKEN_B]);
  mkBind(rows[1]!, "token1", 1, [TOKEN_A]);
  mkBind(rows[2]!, "token0", 0, [TOKEN_C]);
  mkBind(rows[3]!, "token1", 1, [TOKEN_A]);

  const touchMap = new Map<string, ClaimTouchBindingRow>();
  for (const row of rows) {
    const isPairBTokenC = row.target === PAIR_B.toLowerCase() && row.tokenOut === TOKEN_C.toLowerCase();
    touchMap.set(row.claimInstanceKey, {
      claimInstanceKey: row.claimInstanceKey,
      selector: "0xbc25cf77",
      target: row.target,
      tokenOut: row.tokenOut,
      actionGroupKey: `v2-skim:${row.target}`,
      touches: isPairBTokenC
        ? [{ poolAddress: DEP_CONTRACT.toLowerCase(), activity: { on: ["call-target", "log-emitter"], assets: [] } }]
        : [],
      resourceKeys: isPairBTokenC
        ? [`v2-skim:${row.target}`, row.target, DEP_CONTRACT.toLowerCase()]
        : [`v2-skim:${row.target}`, row.target],
      quarantined: false,
    });
  }
  return { rows, bindings, touchMap };
}

test("ClaimRegistry builds from 3 independent verified Claim tables with 0 identity RPCs and tracks data-driven dirtiness", async () => {
  const { rows, bindings, touchMap } = makeTestClaimTables();
  const registry = await ClaimRegistry.build({
    claimInstances: rows,
    claimBindings: bindings,
    claimTouchBindings: touchMap,
  });

  // 2 action groups (PAIR_A, PAIR_B), 4 pre-verified instances, 0 RPC calls!
  assert.equal(registry.targets.length, 2);
  assert.equal(registry.getVerifiedInstances().length, 4);

  // 1. Ordinary unrelated Transfer on TOKEN_B between ALICE and BOB does NOT dirty PAIR_A or PAIR_B
  const pad = (addr: string) => ethers.zeroPadValue(addr, 32).toLowerCase();
  assert.deepEqual(
    registry.findDirtyTargetKeys({
      logs: [{ address: TOKEN_B, topics: [TRANSFER_TOPIC, pad(ALICE), pad(BOB)], data: ethers.toBeHex(100, 32) }],
    }),
    [],
  );

  // 2. Direct Transfer into PAIR_A dirties ONLY PAIR_A and returns both sides in the actionGroupKey with 0 RPCs
  const dirtyPairA = await registry.resolveDirtyInstances({
    logs: [{ address: TOKEN_B, topics: [TRANSFER_TOPIC, pad(ALICE), pad(PAIR_A)], data: ethers.toBeHex(500, 32) }],
    source: SOURCE,
  });
  assert.equal(dirtyPairA.length, 2);
  assert.ok(dirtyPairA.every((inst) => inst.actionGroupKey === `v2-skim:${PAIR_A.toLowerCase()}`));

  // 3. Log emitted ONLY by independent claim-touch-binding DEP_CONTRACT dirties PAIR_B, NOT PAIR_A!
  const dirtyDep = await registry.resolveDirtyInstances({
    logs: [{ address: DEP_CONTRACT, topics: [REBASE_TOPIC], data: "0x" }],
    source: SOURCE,
  });
  assert.equal(dirtyDep.length, 2);
  assert.ok(dirtyDep.every((inst) => inst.target === PAIR_B.toLowerCase()));

  // 4. Token contract fallback: non-Transfer rebase log on TOKEN_B dirties PAIR_A!
  const dirtyTokenFallback = registry.findDirtyTargetKeys({
    logs: [{ address: TOKEN_B, topics: [REBASE_TOPIC], data: "0x" }],
  });
  assert.equal(dirtyTokenFallback.length, 1);
  assert.ok(dirtyTokenFallback[0]!.endsWith(PAIR_A.toLowerCase()));
});

test("ClaimSurplusReader deduplicates batched reads, skips deficit action groups, filters <=1 wei dust, and handles onPricingPublished + prefixCalls", async () => {
  const { rows, bindings, touchMap } = makeTestClaimTables();
  const registry = await ClaimRegistry.build({
    claimInstances: rows,
    claimBindings: bindings,
    claimTouchBindings: touchMap,
  });
  const instA = registry.getInstancesForActionGroup(`v2-skim:${PAIR_A.toLowerCase()}`);
  const instB = registry.getInstancesForActionGroup(`v2-skim:${PAIR_B.toLowerCase()}`);
  assert.equal(instA.length, 2);
  assert.equal(instB.length, 2);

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
