import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { serialize as v8Serialize } from "node:v8";
import { Interface, toBeHex } from "ethers";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { FunctionFragment } from "ethers";
import {
  ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
  ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
  CLAIM_ACCEPTANCE_SCHEMA_VERSION,
  assertProtocolAcceptanceLaunchReady,
  computeFamilyDiscoveryHash,
  computeFamilyPricingHash,
  computeFamilySemanticDigest,
  diffAcceptanceWork,
  discoverAdaptedSelectorFamilies,
  readAcceptanceReceipt,
  resolveAcceptanceLayout,
  resolveUnifiedAcceptanceRuntimeInputs,
} from "../protocol-acceptance-receipt.js";
import {
  claimInstanceKey,
  writeClaimInstancesAndManifest,
  type ClaimInstanceRow,
} from "../sql-claim-tables.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import {
  computeLogBinarySearchSteps,
  type OfflineContinuationSnapshot,
  type OnChainClassifier,
} from "../quoted-edge-funnel-gate.js";
import { buildEffectiveMids } from "../blockscan-effective-mid.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { CanonicalEdgeId } from "../venues/blockscan-state-capability.js";
import { QuotedEdgeExclusionStore } from "../quoted-edge-exclusion-store.js";
import type { PhysicalSelectorCensusEntry } from "../selector-parity-physical-exclusion.js";
import { SelectorProgramBindingStore } from "../venues/selector-program-bindings.js";
import { selectExecutionPrograms } from "../venues/selector-program-role.js";
import { sqlSourceTemplateVariantId } from "../sql-trial-variant.js";
import {
  ACCEPTANCE_MAX_INPUT_PATH_HOPS,
  ACCEPTANCE_PRICE_TRANSPORT_CAPACITY,
  ACCEPTANCE_STARTUP_REVERT_FILTER_DEFAULT,
  AdaptiveReplayLimiter,
  computeCrossFamilyBucketExclusion,
  computeGate1BucketExclusions,
  createAcceptanceFactStore,
  extractWatchedAddressesForFast5A,
  loadFamilyDefinitionFromDisk,
  loadUpstreamWitnessMap,
  priorBlockReceiptsTouchWatchedAddresses,
  partitionProgramEdgesIntoVerificationBranches,
  rankWitnessCandidatesByTxIndex,
  resolveAcceptanceStartupRevertFilter,
  runAcceptanceGatePipeline,
  runUnifiedProtocolAcceptance,
  tryResolve5AScaledDonorTransfer,
  tryZeroAnvil5AReplay,
  verify5BOutputConservation,
  type AcceptanceGate,
  type AcceptanceTableBundle,
  type AcceptanceTableMeta,
  type AcceptanceTableProvider,
  type PrefixReplayerFn,
} from "./protocol-acceptance-test.js";
import {
  computeFamilyCapabilityManifestInputFingerprint,
  saveFamilyCapabilityManifestFingerprint,
  shouldRebuildFamilyCapabilityManifest,
} from "./protocol-acceptance-cli.js";
import { ensureReleaseProtocolAcceptance } from "../../../../scripts/ensure-release-protocol-acceptance.mjs";

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const POOL_A = "0x0000000000000000000000000000000000001001";
const POOL_B = "0x0000000000000000000000000000000000002002";

const SIG_1 = "function swap(uint256,uint256)";
const SEL_1 = FunctionFragment.from(SIG_1).selector.toLowerCase();
const HEX_1 = SEL_1.slice(2);
const SIG_2 = "function deposit(uint256,uint256)";
const SEL_2 = FunctionFragment.from(SIG_2).selector.toLowerCase();
const HEX_2 = SEL_2.slice(2);

function makeProgramSpec(index: number) {
  return {
    type: "execution",
    projection: { facts: {}, descriptor: {} },
    execution: { version: 1, index },
  };
}

function makeCensus(
  coveredTxCount: number,
  selectorTxCount: number,
  classifiedExcludedTxCount = 0,
  uncoveredTargets: ReadonlyArray<{ readonly target: string; readonly count: number }> = [],
): PhysicalSelectorCensusEntry {
  return {
    selectorTxCount,
    coveredTxCount,
    rawFullyCoveredTxCount: coveredTxCount,
    fullyCoveredTxCount: coveredTxCount,
    classifiedExcludedTxCount,
    selectorCallCount: selectorTxCount,
    preDedupDiscoveredCallCount: coveredTxCount,
    classifiedExcludedCallCount: classifiedExcludedTxCount,
    classifiedExcludedByReason: classifiedExcludedTxCount > 0 ? { "physical-non-conversion": classifiedExcludedTxCount } : {},
    uncoveredTargets,
    rawUncoveredTargets: uncoveredTargets,
  };
}

function writeSyntheticFamily(
  venuesRoot: string,
  signature: string,
  options: { readonly enabled: boolean; readonly programIds: readonly string[] },
): { readonly selector: string; readonly familyDir: string; readonly programKeysById: ReadonlyMap<string, string> } {
  const selector = FunctionFragment.from(signature).selector.toLowerCase();
  const hex = selector.slice(2);
  const familyDir = join(venuesRoot, `selector-${hex}-family`);
  mkdirSync(join(familyDir, "programs"), { recursive: true });
  writeFileSync(
    join(familyDir, `selector-${hex}.json`),
    JSON.stringify(
      {
        format: "selector-family/v2",
        selector,
        signature,
        domain: "swap",
        activation: { enabled: options.enabled, envKey: `SEARCHER_FAMILY_SELECTOR_${hex.toUpperCase()}_ENABLED` },
        directState: {
          discoveryRuleHash: "a".repeat(64),
          pool: "edge.poolAddress",
          assets: ["edge.tokenIn", "edge.tokenOut"],
          watch: "pool-touch",
          on: ["call-target", "log-emitter", "asset-transfer-endpoint"],
          unclassifiedWatch: "each-block",
        },
        programs: options.programIds.map((_, idx) => makeProgramSpec(idx)),
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(familyDir, "edge-discovery.json"),
    JSON.stringify({ version: 1, selector, rules: [] }) + "\n",
  );
  writeFileSync(join(familyDir, "discover.mjs"), `export const version = 1;\n`);
  for (let i = 0; i < options.programIds.length; i++) {
    const id = options.programIds[i]!;
    writeFileSync(
      join(familyDir, "programs", `${id}.program.json`),
      JSON.stringify({ id, ...makeProgramSpec(i) }, null, 2) + "\n",
    );
  }
  const famInfo = discoverAdaptedSelectorFamilies(venuesRoot).find((f) => f.selector === selector)!;
  const execPrograms = selectExecutionPrograms(loadFamilyDefinitionFromDisk(famInfo));
  const map = new Map<string, string>();
  for (let i = 0; i < options.programIds.length; i++) {
    map.set(options.programIds[i]!, execPrograms[i]!.programKey);
  }
  return { selector, familyDir, programKeysById: map };
}

function makeEdge(id: string, selector: string, pool: string, hasUniformTx = true): SqlPriceEdge {
  return {
    chainId: 1,
    candidateInstanceKey: id,
    selector: selector.toLowerCase(),
    poolAddress: pool.toLowerCase(),
    poolNamespace: null,
    poolId: null,
    tokenIn: WETH,
    tokenOut: USDC,
    tokenInId: null,
    tokenOutId: null,
    ...(hasUniformTx
      ? {
          executionParamEvidence: {
            consensus: "uniform",
            txHash: `0x${"a".repeat(63)}1`,
          } as unknown as SqlPriceEdge["executionParamEvidence"],
        }
      : {}),
  };
}

function buildMockProvider(spec: {
  readonly anchorBlock: number;
  readonly edges: readonly SqlPriceEdge[];
  readonly quotedProgramKeyByEdgeId: ReadonlyMap<string, string>;
  readonly txCountsBySelector: ReadonlyMap<string, PhysicalSelectorCensusEntry>;
  readonly excludedEdges?: ReadonlySet<string>;
  readonly counts?: { loads: number; builds: number };
}): AcceptanceTableProvider {
  return {
    async loadExistingTables(input) {
      if (spec.counts) spec.counts.loads += 1;
      return buildBundle(false, true, input.layout, input.meta.anchorBlock);
    },
    async buildTables(input) {
      if (spec.counts) spec.counts.builds += 1;
      mkdirSync(input.layout.edgesDir, { recursive: true });
      mkdirSync(input.layout.pricesDir, { recursive: true });
      writeFileSync(join(input.layout.edgesDir, "sql-live-input.json"), "{}");
      writeFileSync(join(input.layout.edgesDir, "selector-tx-counts.json"), "{}");
      writeFileSync(join(input.layout.pricesDir, "current.bin"), "mock");
      const meta: AcceptanceTableMeta = {
        schemaVersion: 1,
        anchorBlock: input.currentHead,
        anchorBlockHash: `0x${"5".repeat(64)}`,
        updatedAtMs: Date.now(),
        familyDigests: Object.fromEntries(input.families.map((f) => [f.selector, f.semanticDigest])),
        familyDiscoveryHashes: Object.fromEntries(input.families.map((f) => [f.selector, f.discoveryHash])),
        familyPricingHashes: Object.fromEntries(input.families.map((f) => [f.selector, f.pricingHash])),
      };
      writeFileSync(input.layout.priceMetaFile, JSON.stringify(meta, null, 2));
      return buildBundle(true, false, input.layout, input.currentHead);
    },
  };

  function buildBundle(
    refreshedTables: boolean,
    reusedTables: boolean,
    layout: ReturnType<typeof resolveAcceptanceLayout>,
    anchorBlock: number,
  ): AcceptanceTableBundle {
    const quotedRows = new Map();
    const rowStatusByEdgeId = new Map<string, string>();
    for (const e of spec.edges) {
      const programKey = spec.quotedProgramKeyByEdgeId.get(e.candidateInstanceKey);
      if (programKey) {
        rowStatusByEdgeId.set(e.candidateInstanceKey, "quoted");
        quotedRows.set(e.candidateInstanceKey, {
          edgeId: e.candidateInstanceKey,
          tokenIn: e.tokenIn,
          tokenOut: e.tokenOut,
          poolKey: e.poolAddress,
          amountIn: 20_000_000_000_000_000n,
          amountOut: 50_000_000n,
          amountSpent: 20_000_000_000_000_000n,
          variantId: sqlSourceTemplateVariantId(programKey),
        });
      } else {
        rowStatusByEdgeId.set(e.candidateInstanceKey, "quote-failed");
      }
    }
    const continuation: OfflineContinuationSnapshot = {
      source: { number: anchorBlock, hash: `0x${"5".repeat(64)}`, generation: anchorBlock },
      maxInputPathHops: 6,
      referenceWethInput: 20_000_000_000_000_000n,
      entryTokens: new Set([WETH]),
      quotedRows,
      rowStatusByEdgeId,
      disabledEdgeIds: new Set(),
      simRejectPools: new Set(),
      startupObservations: new Map(),
    };
    const classifier: OnChainClassifier | undefined = spec.excludedEdges
      ? {
          async classifyTargets(targets) {
            const out = new Map();
            for (const t of targets) {
              const id = t.edge.candidateInstanceKey;
              if (spec.excludedEdges!.has(id)) {
                out.set(id, {
                  kind: "exclude",
                  reason: "zero-executable-output",
                });
              }
            }
            return out;
          },
        }
      : undefined;
    return {
      anchorBlock,
      anchorBlockHash: `0x${"5".repeat(64)}`,
      updatedAtMs: Date.now(),
      refreshedTables,
      reusedTables,
      edges: spec.edges,
      txCountsBySelector: spec.txCountsBySelector,
      continuation,
      selectorDefinitions: new Map(),
      programBindings: new SelectorProgramBindingStore({ cacheFile: layout.programBindingsCacheFile }),
      exclusionStore: new QuotedEdgeExclusionStore({ cacheFile: layout.exclusionsCacheFile }),
      ...(classifier ? { classifier } : {}),
    };
  }
}

test("computeFamilySemanticDigest ignores activation.enabled flips and detects any semantic file edit", () => {
  const dir = mkdtempSync(join(tmpdir(), "acceptance-digest-"));
  try {
    const venuesRoot = join(dir, "venues");
    const { familyDir: fDir } = writeSyntheticFamily(venuesRoot, SIG_1, { enabled: false, programIds: ["p0"] });
    const d0 = computeFamilySemanticDigest(fDir);

    // Flip activation.enabled from false -> true: digest must stay identical.
    const defPath = join(fDir, `selector-${HEX_1}.json`);
    const def = JSON.parse(readFileSync(defPath, "utf8"));
    def.activation.enabled = true;
    writeFileSync(defPath, JSON.stringify(def, null, 2) + "\n");
    assert.equal(computeFamilySemanticDigest(fDir), d0);

    // Editing any semantic file must change the digest immediately.
    writeFileSync(join(fDir, "discover.mjs"), `export const version = 2;\n`);
    const d1 = computeFamilySemanticDigest(fDir);
    assert.notEqual(d1, d0);

    writeFileSync(join(fDir, "programs", "p0.program.json"), JSON.stringify({ id: "p0", ...makeProgramSpec(0), note: "edited" }) + "\n");
    const d2 = computeFamilySemanticDigest(fDir);
    assert.notEqual(d2, d1);

    writeFileSync(join(fDir, "edge-discovery.json"), JSON.stringify({ version: 2, selector: SEL_1, rules: [] }) + "\n");
    assert.notEqual(computeFamilySemanticDigest(fDir), d2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureIsolatedAcceptanceTables reuses within 7200 blocks and rebuilds after 7200 blocks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acceptance-tables-"));
  try {
    const venuesRoot = join(dir, "venues");
    const acceptanceRoot = join(dir, "acceptance");
    const { programKeysById } = writeSyntheticFamily(venuesRoot, SIG_1, { enabled: true, programIds: ["p0"] });
    const p0Key = programKeysById.get("p0")!;
    const counts = { loads: 0, builds: 0 };
    const provider = buildMockProvider({
      anchorBlock: 22_000_000,
      edges: [makeEdge("e1", SEL_1, POOL_A)],
      quotedProgramKeyByEdgeId: new Map([["e1", p0Key]]),
      txCountsBySelector: new Map([[SEL_1, makeCensus(10, 10)]]),
      counts,
    });

    // Cold build
    const r0 = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_000,
      tableProvider: provider,
      prefixReplayer: async () => ({ passed: true, witnessTxHash: "0x" + "1".repeat(64), preStateExactMatch: true, postVictimBackrunOk: true }),
    });
    assert.equal(counts.builds, 1);
    assert.equal(r0.refreshedTables, true);

    // Exactly +7200 blocks -> reuse
    const r1 = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_000 + ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
      tableProvider: provider,
      prefixReplayer: async () => ({ passed: true, witnessTxHash: "0x" + "1".repeat(64), preStateExactMatch: true, postVictimBackrunOk: true }),
    });
    assert.equal(counts.loads, 1);
    assert.equal(counts.builds, 1);
    assert.equal(r1.reusedTables, true);

    // +7201 blocks -> refresh 7200-block isolated dual tables
    const r2 = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_000 + ACCEPTANCE_REFRESH_INTERVAL_BLOCKS + 1,
      tableProvider: provider,
      prefixReplayer: async () => ({ passed: true, witnessTxHash: "0x" + "1".repeat(64), preStateExactMatch: true, postVictimBackrunOk: true }),
    });
    assert.equal(counts.builds, 2);
    assert.equal(r2.refreshedTables, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runUnifiedProtocolAcceptance enforces Rules 1, 2, 3 with zero exemptions and caches verified 5A+5B proofs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acceptance-rules-"));
  try {
    const venuesRoot = join(dir, "venues");
    const acceptanceRoot = join(dir, "acceptance");
    const f1 = writeSyntheticFamily(venuesRoot, SIG_1, { enabled: true, programIds: ["p0", "p1"] });
    const f2 = writeSyntheticFamily(venuesRoot, SIG_2, { enabled: false, programIds: ["q0"] });
    const p0Key = f1.programKeysById.get("p0")!;
    const p1Key = f1.programKeysById.get("p1")!;
    const q0Key = f2.programKeysById.get("q0")!;

    // Family 1 has exactly 90% valid tx coverage, but only 8/10 quotes and no hits for p1.
    const edgesFail: SqlPriceEdge[] = [
      ...Array.from({ length: 8 }, (_, i) => makeEdge(`f1-${i}`, SEL_1, POOL_A)),
      makeEdge("f1-8", SEL_1, POOL_A, false),
      makeEdge("f1-9", SEL_1, POOL_A, false),
      makeEdge("f2-0", SEL_2, POOL_B),
    ];
    const quotedFail = new Map<string, string>([
      ...Array.from({ length: 8 }, (_, i) => [`f1-${i}`, p0Key] as const),
      ["f2-0", q0Key],
    ]);
    const txCounts = new Map<string, PhysicalSelectorCensusEntry>([
      [SEL_1, makeCensus(18, 25, 5)],
      [SEL_2, makeCensus(10, 10, 0)],
    ]);

    let replayCalls = 0;
    const okReplayer: PrefixReplayerFn = async ({ programId }) => {
      replayCalls += 1;
      return { passed: true, witnessTxHash: `0x${programId === "q0" ? "b" : "a"}`.padEnd(66, "0"), preStateExactMatch: true, postVictimBackrunOk: true };
    };

    // Run with --selector SEL_2 filter -> must still evaluate & persist ALL families!
    const failRun = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_000,
      filterSelectors: [SEL_2],
      tableProvider: buildMockProvider({ anchorBlock: 22_000_000, edges: edgesFail, quotedProgramKeyByEdgeId: quotedFail, txCountsBySelector: txCounts }),
      prefixReplayer: okReplayer,
    });
    assert.equal(failRun.formattedReport.includes(SEL_2), true);
    assert.equal(failRun.formattedReport.includes(SEL_1), false);
    const saved = readAcceptanceReceipt(resolveAcceptanceLayout(acceptanceRoot).receiptFile)!;
    assert.equal(saved.families[SEL_1]!.status, "FAIL");
    assert(saved.families[SEL_1]!.failureReasons.some((r) => r.includes("Rule 2 FAIL")));
    assert(saved.families[SEL_1]!.failureReasons.some((r) => r.includes("0 quoted edges")));
    assert.equal(saved.families[SEL_2]!.status, "PASS");
    assert.equal(replayCalls, 2); // p0 and q0 ran; p1 had 0 quoted edges

    // Bind f1-8 to p1: both coverage gates pass at exactly 90%; p0/q0 proofs are reused.
    const quotedPass = new Map<string, string>(quotedFail);
    quotedPass.set("f1-8", p1Key);
    edgesFail[8] = makeEdge("f1-8", SEL_1, POOL_A);
    const passRun = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_100,
      tableProvider: buildMockProvider({ anchorBlock: 22_000_000, edges: edgesFail, quotedProgramKeyByEdgeId: quotedPass, txCountsBySelector: txCounts }),
      prefixReplayer: okReplayer,
    });
    assert.equal(passRun.receipt.families[SEL_1]!.status, "PASS");
    assert.equal(passRun.receipt.families[SEL_1]!.metrics.txDiscoveryPct, 90);
    assert.equal(passRun.receipt.families[SEL_1]!.metrics.effectiveQuotedPct, 90);
    assert.equal(passRun.receipt.families[SEL_1]!.metrics.allProgramsVerified, true);
    assert.equal(assertProtocolAcceptanceLaunchReady({
      venuesRoot,
      receiptPath: resolveAcceptanceLayout(acceptanceRoot).receiptFile,
      currentHead: 22_000_100,
    }).passed, true);
    assert.equal(replayCalls, 3); // only p1 replayed, p0 and q0 hit backrun-replay-cache!

    // Below 85% valid tx coverage must still fail even when Rules 2 and 3 pass.
    txCounts.set(SEL_1, makeCensus(84, 100, 0, [{ target: POOL_A, count: 16 }]));
    const rule1Fail = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_100,
      tableProvider: buildMockProvider({ anchorBlock: 22_000_000, edges: edgesFail, quotedProgramKeyByEdgeId: quotedPass, txCountsBySelector: txCounts }),
      prefixReplayer: okReplayer,
    });
    assert.equal(rule1Fail.receipt.families[SEL_1]!.status, "FAIL");
    assert(rule1Fail.receipt.families[SEL_1]!.failureReasons.some((r) => r.includes("Rule 1 FAIL")));
    assert.equal(replayCalls, 3); // 5A+5B still cached for identical digest

    // Editing discover.mjs changes family semanticDigest, NOT independent programHash -> 0 re-tests!
    txCounts.set(SEL_1, makeCensus(96, 100, 0));
    writeFileSync(join(f1.familyDir, "discover.mjs"), `export const version = 99;\n`);
    await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_100,
      tableProvider: buildMockProvider({ anchorBlock: 22_000_000, edges: edgesFail, quotedProgramKeyByEdgeId: quotedPass, txCountsBySelector: txCounts }),
      prefixReplayer: okReplayer,
    });
    assert.equal(replayCalls, 3); // p0 and p1 keep identical independent programHash -> 0 re-tests!

    // Editing ONLY p1.program.json invalidates ONLY p1's programHash while keeping p0 cached!
    writeFileSync(
      join(f1.familyDir, "programs", "p1.program.json"),
      JSON.stringify({ id: "p1", ...makeProgramSpec(1), meta: { note: "only-p1-changed" } }, null, 2) + "\n",
    );
    await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_100,
      tableProvider: buildMockProvider({ anchorBlock: 22_000_000, edges: edgesFail, quotedProgramKeyByEdgeId: quotedPass, txCountsBySelector: txCounts }),
      prefixReplayer: okReplayer,
    });
    assert.equal(replayCalls, 4); // ONLY p1 re-verified (+1), p0 and q0 remain cached!
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureReleaseProtocolAcceptance skips clean receipts, auto-reruns on active digest drift or 7200-block expiry, and enforces 1ms launch gate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acceptance-release-"));
  try {
    const venuesRoot = join(dir, "venues");
    const acceptanceRoot = join(dir, "acceptance");
    const f1 = writeSyntheticFamily(venuesRoot, SIG_1, { enabled: true, programIds: ["p0"] });
    const f2 = writeSyntheticFamily(venuesRoot, SIG_2, { enabled: false, programIds: ["q0"] });

    const edges = [makeEdge("e1", SEL_1, POOL_A), makeEdge("e2", SEL_2, POOL_B)];
    const quoted = new Map([["e1", f1.programKeysById.get("p0")!], ["e2", f2.programKeysById.get("q0")!]]);
    const txCounts = new Map<string, PhysicalSelectorCensusEntry>([
      [SEL_1, makeCensus(10, 10)],
      [SEL_2, makeCensus(10, 10)],
    ]);

    let runCount = 0;
    const provider = buildMockProvider({ anchorBlock: 22_000_000, edges, quotedProgramKeyByEdgeId: quoted, txCountsBySelector: txCounts });
    const runAcceptance = async (args: { currentHead: number; forceRefreshTables: boolean }) => {
      runCount += 1;
      await runUnifiedProtocolAcceptance({
        venuesRoot,
        acceptanceRoot,
        currentHead: args.currentHead,
        forceRefreshTables: args.forceRefreshTables,
        tableProvider: provider,
        prefixReplayer: async () => ({ passed: true, witnessTxHash: `0x${"4".repeat(64)}`, preStateExactMatch: true, postVictimBackrunOk: true }),
      });
    };

    // Initial release check auto-runs acceptance because receipt does not exist.
    const res0 = await ensureReleaseProtocolAcceptance({ venuesRoot, acceptanceRoot, currentHead: 22_000_000, runAcceptance });
    assert.equal(res0.reran, true);
    assert.equal(runCount, 1);

    // Editing INACTIVE candidate family does NOT trigger active release rerun!
    writeFileSync(join(f2.familyDir, "discover.mjs"), `export const version = 2;\n`);
    const res1 = await ensureReleaseProtocolAcceptance({ venuesRoot, acceptanceRoot, currentHead: 22_000_500, runAcceptance });
    assert.equal(res1.reran, false);
    assert.equal(runCount, 1);

    // Editing ACTIVE family auto-triggers rerun and produces fresh matching receipt!
    writeFileSync(join(f1.familyDir, "discover.mjs"), `export const version = 2;\n`);
    const res2 = await ensureReleaseProtocolAcceptance({ venuesRoot, acceptanceRoot, currentHead: 22_000_600, runAcceptance });
    assert.equal(res2.reran, true);
    assert.equal(runCount, 2);

    // Within refreshIntervalBlocks (14400 blocks from anchor 22_000_000) -> no rerun
    const withinHead = 22_000_000 + ACCEPTANCE_REFRESH_INTERVAL_BLOCKS;
    const res3 = await ensureReleaseProtocolAcceptance({ venuesRoot, acceptanceRoot, currentHead: withinHead, runAcceptance });
    assert.equal(res3.reran, false);
    assert.equal(runCount, 2);

    // Exceeding refreshIntervalBlocks (14400 blocks from anchor 22_000_000) -> auto-refreshes
    const refreshedHead = 22_000_000 + ACCEPTANCE_REFRESH_INTERVAL_BLOCKS + 1;
    const res4 = await ensureReleaseProtocolAcceptance({ venuesRoot, acceptanceRoot, currentHead: refreshedHead, runAcceptance });
    assert.equal(res4.reran, true);
    assert.equal(runCount, 3);

    // 1ms read-only launcher gate works within ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS (15600) from anchor and throws beyond
    const receiptPath = resolveAcceptanceLayout(acceptanceRoot).receiptFile;
    const latestReceipt = readAcceptanceReceipt(receiptPath)!;
    assert.equal(
      assertProtocolAcceptanceLaunchReady({
        venuesRoot,
        receiptPath,
        currentHead: latestReceipt.tableAnchorBlock + ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
      }).passed,
      true,
    );
    assert.throws(
      () => assertProtocolAcceptanceLaunchReady({ venuesRoot, receiptPath, currentHead: latestReceipt.tableAnchorBlock + ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS + 1 }),
      /expired/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate 3 prioritizes lowest-txIndex witnesses (0 SQL), accepts BlockScan-pass or Backrun-fallback, and throttles/recovers on 429", async () => {
  // 1. Lowest-txIndex witness ranking (0 SQL re-queries)
  const makeTxEdge = (id: string, txSuffix: string): SqlPriceEdge => ({
    ...makeEdge(id, SEL_1, POOL_A, false),
    executionParamEvidence: {
      consensus: "uniform",
      txHash: `0x${txSuffix.padStart(64, "0")}`,
    } as unknown as SqlPriceEdge["executionParamEvidence"],
  });
  const eLate = makeTxEdge("e-late", "88");
  const eMid = makeTxEdge("e-mid", "22");
  const eBlockHead = makeTxEdge("e-head", "01");
  const txIndexCache = new Map<string, number>();
  let lookupCalls = 0;
  const ranked = await rankWitnessCandidatesByTxIndex({
    quotedProgramEdges: [eLate, eMid, eBlockHead],
    txIndexCache,
    lookupTxIndices: async (hashes) => {
      lookupCalls += 1;
      assert.equal(hashes.length, 3);
      return new Map([
        [`0x${"88".padStart(64, "0")}`, 142],
        [`0x${"22".padStart(64, "0")}`, 5],
        [`0x${"01".padStart(64, "0")}`, 0],
      ]);
    },
    maxCandidates: 2,
  });
  assert.equal(lookupCalls, 1);
  assert.deepEqual(
    ranked.map((e) => e.candidateInstanceKey),
    ["e-head", "e-mid"],
    "txIndex=0 witness must be selected first to avoid historical prefix replay",
  );
  // Second call hits in-memory txIndexCache with 0 extra RPC batch calls
  await rankWitnessCandidatesByTxIndex({
    quotedProgramEdges: [eLate, eMid, eBlockHead],
    txIndexCache,
    lookupTxIndices: async () => {
      lookupCalls += 1;
      return new Map();
    },
  });
  assert.equal(lookupCalls, 1);

  // 2. AdaptiveReplayLimiter halves concurrency on 429, retries transparently, and recovers after clean window
  const throttleLog: Array<{ prev: number; next: number }> = [];
  const limiter = new AdaptiveReplayLimiter({
    maxConcurrency: 4,
    initialConcurrency: 4,
    minConcurrency: 1,
    baseBackoffMs: 5,
    maxRateLimitRetries: 3,
    cleanWindowForIncrease: 2,
    onThrottle: ({ prevConcurrency, nextConcurrency }) => {
      throttleLog.push({ prev: prevConcurrency, next: nextConcurrency });
    },
  });
  let attempts429 = 0;
  const recoveredVal = await limiter.run(async () => {
    attempts429 += 1;
    if (attempts429 <= 2) {
      throw new Error("HTTP 429 Too Many Requests: compute units per second exceeded");
    }
    return "ok-after-429";
  });
  assert.equal(recoveredVal, "ok-after-429");
  assert.equal(attempts429, 3);
  assert.deepEqual(throttleLog, [
    { prev: 4, next: 2 },
    { prev: 2, next: 1 },
  ]);
  assert.equal(limiter.currentLimit, 1);
  // Clean streak of 2 -> steps concurrency back up from 1 -> 2
  await limiter.run(async () => "clean-1");
  assert.equal(limiter.currentLimit, 2);

  // 3. End-to-end Gate 3: p0 passes via BlockScan-only (preStateExactMatch=true, postVictimBackrunOk=false),
  //    p1 passes via Backrun-fallback after transient 429 (preStateExactMatch=false, postVictimBackrunOk=true),
  //    plus Stage 0 all-selector-census 3-panel report renders cleanly without gating!
  const dir = mkdtempSync(join(tmpdir(), "acceptance-gate3-opt-"));
  try {
    const venuesRoot = join(dir, "venues");
    const acceptanceRoot = join(dir, "acceptance");
    const f1 = writeSyntheticFamily(venuesRoot, SIG_1, { enabled: true, programIds: ["p0", "p1"] });
    const p0Key = f1.programKeysById.get("p0")!;
    const p1Key = f1.programKeysById.get("p1")!;
    const e0Slow = makeTxEdge("p0-slow", "aa");
    const e0Fast = makeTxEdge("p0-fast", "bb");
    const e1Edge = makeTxEdge("p1-edge", "cc");
    const edges = [e0Slow, e0Fast, e1Edge];
    const quoted = new Map([
      ["p0-slow", p0Key],
      ["p0-fast", p0Key],
      ["p1-edge", p1Key],
    ]);
    const txCounts = new Map<string, PhysicalSelectorCensusEntry>([[SEL_1, makeCensus(10, 10)]]);
    const layout = resolveAcceptanceLayout(acceptanceRoot);
    mkdirSync(layout.edgesDir, { recursive: true });
    writeFileSync(
      layout.allSelectorCensusFile,
      JSON.stringify({
        format: "all-selector-census/v1",
        fromBlock: 26_155_910,
        toBlock: 26_529_148,
        totalDistinctSelectors: 3,
        totalCalls: 160,
        selectors: {
          [SEL_1]: { callCount: 50, txCount: 40 },
          "0xa9059cbb": { callCount: 100, txCount: 80 },
          "0x12345678": { callCount: 10, txCount: 9 },
        },
      }) + "\n",
    );

    let p1Tries = 0;
    const seenFirstEdgeByProg = new Map<string, string>();
    const res = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 26_530_000,
      replayMaxConcurrency: 3,
      replayBaseBackoffMs: 5,
      witnessTxIndexLookup: async () =>
        new Map([
          [`0x${"aa".padStart(64, "0")}`, 95],
          [`0x${"bb".padStart(64, "0")}`, 0],
          [`0x${"cc".padStart(64, "0")}`, 2],
        ]),
      tableProvider: buildMockProvider({
        anchorBlock: 26_530_000,
        edges,
        quotedProgramKeyByEdgeId: quoted,
        txCountsBySelector: txCounts,
      }),
      prefixReplayer: async ({ programId, edge }) => {
        if (!seenFirstEdgeByProg.has(programId)) {
          seenFirstEdgeByProg.set(programId, edge.candidateInstanceKey);
        }
        if (programId === "p0") {
          // BlockScan-only pass (5B skipped)
          return {
            passed: true,
            witnessTxHash: `0x${"bb".padStart(64, "0")}`,
            preStateExactMatch: true,
            postVictimBackrunOk: false,
          };
        }
        p1Tries += 1;
        if (p1Tries === 1) {
          return {
            passed: false,
            witnessTxHash: `0x${"cc".padStart(64, "0")}`,
            preStateExactMatch: false,
            postVictimBackrunOk: false,
            failureReason: "server returned 429 Too Many Requests",
          };
        }
        // Backrun-fallback pass (5A failed, 5B succeeded)
        return {
          passed: true,
          witnessTxHash: `0x${"cc".padStart(64, "0")}`,
          preStateExactMatch: false,
          postVictimBackrunOk: true,
        };
      },
    });

    assert.equal(seenFirstEdgeByProg.get("p0"), "p0-fast", "p0 must pick txIndex=0 edge first");
    assert.equal(p1Tries, 2, "429 failureReason must retry p1 instead of failing");
    assert.equal(res.receipt.families[SEL_1]?.status, "PASS");
    assert.equal(res.receipt.families[SEL_1]?.programs[0]?.preStateExactMatch, true);
    assert.equal(res.receipt.families[SEL_1]?.programs[0]?.postVictimBackrunOk, false);
    assert.equal(res.receipt.families[SEL_1]?.programs[1]?.preStateExactMatch, false);
    assert.equal(res.receipt.families[SEL_1]?.programs[1]?.postVictimBackrunOk, true);
    assert.equal(res.stage0SelectorAnalysis?.topUnadaptedCandidates[0]?.selector, "0x12345678");
    assert.match(res.formattedReport, /0\. 分析 · 全网选型看板/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("acceptance cold-pricing defaults permanently pin startup revert filter ON, maxInputPathHops=4, and high eth_simulateV1 concurrency", () => {
  assert.equal(ACCEPTANCE_STARTUP_REVERT_FILTER_DEFAULT, true);
  assert.equal(resolveAcceptanceStartupRevertFilter({}), true);
  assert.equal(resolveAcceptanceStartupRevertFilter({ SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: "1" }), true);
  assert.equal(resolveAcceptanceStartupRevertFilter({ SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: "0" }), false);
  assert.equal(ACCEPTANCE_MAX_INPUT_PATH_HOPS, 4);
  assert.equal(ACCEPTANCE_PRICE_TRANSPORT_CAPACITY >= 32, true);
  assert.equal(ACCEPTANCE_REFRESH_INTERVAL_BLOCKS, 14400);
  assert.equal(ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS, 15600);
});

test("generic AcceptanceGate pipeline triggers prior gates without hardcoded indices and reconciles cross-family (address, poolId, selector) buckets", async () => {
  // 1. Generic 4-gate chain triggers [0], [0,1], [0,1,2] and cascades secondary fact updates
  const events: string[] = [];
  const facts = createAcceptanceFactStore();
  const makeTestGate = (id: string, onRun?: () => void, onUpd?: () => boolean): AcceptanceGate => ({
    id,
    async run() {
      events.push(`run:${id}`);
      onRun?.();
    },
    async onUpdate() {
      events.push(`upd:${id}`);
      return onUpd ? onUpd() : false;
    },
  });

  let g2Cascaded = false;
  const g1 = makeTestGate("g1");
  const g2 = makeTestGate(
    "g2",
    () => facts.publishQuotedEdges([{ edgeId: "e2", selector: SEL_2, poolAddress: POOL_A, poolId: null, programKey: "pk2" }]),
    () => {
      if (!g2Cascaded && facts.invalidatedPrograms.has(`${SEL_2}:pk2`)) {
        g2Cascaded = true;
        facts.publishQuotedEdges([]); // Withdraw invalidated pool -> bumps quotedPoolsRevision!
        return true;
      }
      return false;
    },
  );
  const g3 = makeTestGate("g3", () => facts.invalidateProgram(SEL_2, "pk2", "replay failed"));
  const g4 = makeTestGate("g4");
  await runAcceptanceGatePipeline([g1, g2, g3, g4], facts);
  assert.deepEqual(events, [
    "run:g1",
    "run:g2",
    "upd:g1",
    "run:g3",
    "upd:g1",
    "upd:g2", // mutates quotedPoolSelectors -> triggers quiescent pass!
    "upd:g1",
    "upd:g2",
    "run:g4",
    "upd:g1",
    "upd:g2",
    "upd:g3",
  ]);

  // 2. End-to-end Gate 2 -> Gate 1 cross-family collision bucket deduction AND Gate 3 failure rollback!
  const dir = mkdtempSync(join(tmpdir(), "accept-v2-reconcile-"));
  try {
    const venuesRoot = join(dir, "venues");
    const acceptanceRoot = join(dir, "acceptance");
    const f1 = writeSyntheticFamily(venuesRoot, SIG_1, { enabled: true, programIds: ["p0"] });
    const f2 = writeSyntheticFamily(venuesRoot, SIG_2, { enabled: true, programIds: ["q0", "q1"] });

    // SEL_1 starts below the minimum (84/100); SEL_2's verified POOL_B quote deducts 8 collisions.
    // The resulting 84/92 = 91.30% passes Gate 1.
    // Meanwhile f2 has q0 (quoted on POOL_B) and q1 (0 quoted edges -> standbyZeroHit = true when f2 passes!).
    const edges = [makeEdge("e1", SEL_1, POOL_A), makeEdge("e2", SEL_2, POOL_B)];
    const quoted = new Map([
      ["e1", f1.programKeysById.get("p0")!],
      ["e2", f2.programKeysById.get("q0")!],
    ]);
    const txCounts = new Map<string, PhysicalSelectorCensusEntry>([
      [
        SEL_1,
        {
          ...makeCensus(84, 100),
          crossFamilyCollisionBuckets: {
            [`${POOL_B}||${SEL_2}`]: 8,
            "0x0000000000000000000000000000000000009999||*": 2, // unadapted contract -> NOT deducted!
          },
        },
      ],
      [SEL_2, makeCensus(98, 100)],
    ]);

    const passRes = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_000,
      tableProvider: buildMockProvider({ anchorBlock: 22_000_000, edges, quotedProgramKeyByEdgeId: quoted, txCountsBySelector: txCounts }),
      prefixReplayer: async () => ({ passed: true, witnessTxHash: `0x${"5".repeat(64)}`, preStateExactMatch: true, postVictimBackrunOk: false }),
    });
    assert.equal(passRes.receipt.families[SEL_1]?.status, "PASS");
    assert.equal(passRes.receipt.families[SEL_1]?.metrics.crossFamilyExcludedTxCount, 8);
    assert.equal(passRes.receipt.families[SEL_1]?.metrics.validSelectorTxCount, 92);
    assert.equal(passRes.receipt.families[SEL_1]?.metrics.txDiscoveryPct, 91.3);
    assert.equal(passRes.receipt.families[SEL_2]?.status, "PASS");
    assert.equal(passRes.receipt.families[SEL_2]?.programs.find((p) => p.programId === "q1")?.standbyZeroHit, true);

    // If SEL_2's q0 fails Gate 3, the deduction is withdrawn and SEL_1 drops back below 85%.
    const acceptanceRootFail = join(dir, "acceptance-fail");
    const failRes = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: acceptanceRootFail,
      currentHead: 22_000_000,
      tableProvider: buildMockProvider({ anchorBlock: 22_000_000, edges, quotedProgramKeyByEdgeId: quoted, txCountsBySelector: txCounts }),
      prefixReplayer: async ({ family }) =>
        family.selector === SEL_2
          ? { passed: false, witnessTxHash: `0x${"6".repeat(64)}`, preStateExactMatch: false, postVictimBackrunOk: false, failureReason: "bad q0" }
          : { passed: true, witnessTxHash: `0x${"5".repeat(64)}`, preStateExactMatch: true, postVictimBackrunOk: false },
    });
    assert.equal(failRes.receipt.families[SEL_2]?.status, "FAIL");
    assert.equal(failRes.receipt.families[SEL_1]?.status, "FAIL");
    assert.equal(failRes.receipt.families[SEL_1]?.metrics.validSelectorTxCount, 100);
    assert.equal(failRes.receipt.families[SEL_1]?.metrics.txDiscoveryPct, 84);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("computeLogBinarySearchSteps & depleted family classification pass acceptance while disabling depleted family in Live runtime", async () => {
  const steps = computeLogBinarySearchSteps(20_000_000_000_000_000n, 1_000_000_000n);
  assert.ok(steps.round1 > 1_000_000_000n && steps.round1 < 20_000_000_000_000_000n);
  assert.equal(steps.round2.length, 2);
  assert.ok(steps.round2[0]! > steps.round1 && steps.round2[1]! < steps.round1);
  assert.equal(steps.round3, 1_000_000_000n);

  const dir = mkdtempSync(join(tmpdir(), "accept-depleted-"));
  try {
    const venuesRoot = join(dir, "venues");
    const acceptanceRoot = join(dir, "acceptance");
    const fActive = writeSyntheticFamily(venuesRoot, SIG_1, { enabled: true, programIds: ["p0"] });
    const fDepleted = writeSyntheticFamily(venuesRoot, SIG_2, { enabled: true, programIds: ["q0"] });

    const edges = [makeEdge("e1", SEL_1, POOL_A), makeEdge("e2", SEL_2, POOL_B)];
    const quoted = new Map([["e1", fActive.programKeysById.get("p0")!]]);
    const txCounts = new Map<string, PhysicalSelectorCensusEntry>([
      [SEL_1, makeCensus(20, 20)],
      [SEL_2, makeCensus(20, 20)],
    ]);
    const shallowClassifier: OnChainClassifier = {
      async classifyTargets(targets) {
        return new Map(targets.map((t) => [t.edge.candidateInstanceKey, { kind: "exclude" as const, reason: "shallow-pool-depth" as const }]));
      },
    };
    const baseProvider = buildMockProvider({ anchorBlock: 22_000_000, edges, quotedProgramKeyByEdgeId: quoted, txCountsBySelector: txCounts });
    const provider: AcceptanceTableProvider = {
      async buildTables(inp) {
        const b = await baseProvider.buildTables(inp);
        return { ...b, classifier: shallowClassifier };
      },
    };

    const res = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_000,
      tableProvider: provider,
      prefixReplayer: async () => ({ passed: true, witnessTxHash: `0x${"7".repeat(64)}`, preStateExactMatch: true, postVictimBackrunOk: false }),
    });
    assert.equal(res.receipt.families[SEL_2]?.status, "PASS");
    assert.equal(res.receipt.families[SEL_2]?.metrics.depletedNoViableDepth, true);
    assert.equal(res.receipt.families[SEL_2]?.programs[0]?.standbyZeroHit, true);

    const layout = resolveAcceptanceLayout(acceptanceRoot);
    mkdirSync(layout.edgesDir, { recursive: true });
    mkdirSync(layout.programBindingsDir, { recursive: true });
    writeFileSync(join(layout.edgesDir, "sql-live-input.json"), "{}\n");

    const liveInputs = resolveUnifiedAcceptanceRuntimeInputs({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_100,
    });
    assert.deepEqual(liveInputs.activeSelectors, [SEL_1]);
    assert.ok(liveInputs.disabledSelectors.includes(SEL_2), "depleted family must be auto-disabled in Live runtime");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shared buildEffectiveMids falls back to secondary disjoint external pool at hops >= 2 and leaves truly isolated tokens unquoted", async () => {
  const APE = "0x4d224452801aced8b2f0aebe155379bb5d594381";
  const FW_APE = "0x000000000000000000000000000000000000f0a1";
  const AIRDROP = "0x000000000000000000000000000000000000a1d0";
  const src = { number: 26500000, hash: `0x${"ab".repeat(32)}`, generation: 1 };
  const mkEdge = (id: string, tokenIn: string, tokenOut: string, resourceKey: string) =>
    Object.freeze({
      canonicalEdgeId: id as any,
      instanceKey: id,
      executionVariantKey: id,
      adapterId: "execution:0x022c0d9f:test",
      target: POOL_A,
      observationTarget: POOL_A,
      stateResourceKey: resourceKey,
      tokenIn: tokenIn.toLowerCase(),
      tokenOut: tokenOut.toLowerCase(),
      slotKind: "swap" as const,
      edgeKind: "swap" as const,
      leavesStandingPosition: false,
      executionVerification: "none" as const,
    });

  const graphEdges = [
    mkEdge("weth-ape", WETH, APE, "pool:dex-weth-ape"),
    mkEdge("weth-usdc", WETH, USDC, "pool:dex-weth-usdc"),
    // Primary hop-2 path to FW_APE uses pool:fewwrap (higher output 1000)
    mkEdge("few-wrap", APE, FW_APE, "pool:fewwrap"),
    // Secondary hop-2 path to FW_APE uses disjoint external DEX pool:dex-usdc-fwape (output 900)
    mkEdge("dex-buy-fwape", USDC, FW_APE, "pool:dex-usdc-fwape"),
    // Target unwrap on pool:fewwrap -> MUST fall back to dex-buy-fwape instead of missing-valuation!
    mkEdge("few-unwrap", FW_APE, APE, "pool:fewwrap"),
    // Isolated token with ONLY self-conflicting pool:airdrop -> MUST stay missing-valuation!
    mkEdge("airdrop-mint", APE, AIRDROP, "pool:airdrop"),
    mkEdge("airdrop-burn", AIRDROP, APE, "pool:airdrop"),
  ];

  const pricing = {
    sourceBlock: src.number,
    sourceBlockHash: src.hash,
    generation: src.generation,
    graph: { edges: graphEdges },
    pricingStateKeyByEdgeKey: new Map(graphEdges.map((e) => [String(e.canonicalEdgeId), e.stateResourceKey])),
    mids: new Map(),
    coverage: { resolvedEdgeKeys: graphEdges.map((e) => String(e.canonicalEdgeId)) },
  };

  const snap = await buildEffectiveMids({
    pricing: pricing as any,
    weth: WETH,
    fixedWethInput: 20_000_000_000_000_000n,
    maxInputPathHops: 6,
    gasCostWei: null,
    enumerationSpreadBps: 0,
    concurrency: 2,
    control: {},
    quote: async ({ edge, amountIn }) => ({
      source: src,
      amountIn,
      amountOut: edge.instanceKey === "few-wrap" ? 1000n : edge.instanceKey === "dex-buy-fwape" ? 900n : amountIn,
    }),
  });

  assert.equal(snap.rows.get("few-unwrap")?.status, "quoted");
  assert.equal(snap.rows.get("few-unwrap")?.amountIn, 900n, "few-unwrap must use secondary disjoint DEX pool at hop 2");
  assert.equal(snap.rows.get("airdrop-burn")?.status, "missing-valuation", "isolated token with no secondary pool stays missing-valuation");
});

test("independent Gate 1 (discoveryHash), Gate 2 (pricingHash), and Gate 3 (programHash) scope incremental re-testing strictly to changed layers and families", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "accept-3hash-test-"));
  try {
    const venuesRoot = join(tmp, "venues");
    const acceptRoot = join(tmp, "accept");
    const fam1 = writeSyntheticFamily(venuesRoot, SIG_1, { enabled: true, programIds: ["prog-a", "prog-b"] });
    const fam2 = writeSyntheticFamily(venuesRoot, SIG_2, { enabled: true, programIds: ["prog-c"] });

    const observedLoadCalls: Array<{
      discoveryChanged: readonly string[];
      pricingChanged: readonly string[];
    }> = [];
    const funnelClassifierCalls: string[][] = [];
    const replayedPrograms: string[] = [];

    const makeDynamicProvider = (): AcceptanceTableProvider => {
      const buildSnapshotBundle = (
        refreshed: boolean,
        reused: boolean,
        layout: ReturnType<typeof resolveAcceptanceLayout>,
        anchorBlock: number,
        families: ReturnType<typeof discoverAdaptedSelectorFamilies>,
      ): AcceptanceTableBundle => {
        const defs = new Map(families.map((f) => [f.selector, loadFamilyDefinitionFromDisk(f)]));
        const edges: SqlPriceEdge[] = [];
        const quotedRows = new Map();
        const rowStatusByEdgeId = new Map<string, string>();
        const txCountsBySelector = new Map<string, PhysicalSelectorCensusEntry>();

        for (const f of families) {
          const execProgs = selectExecutionPrograms(defs.get(f.selector)!);
          txCountsBySelector.set(f.selector, makeCensus(100, 100));
          // 20 quoted edges per program + 1 genuine unquoted gap edge (still 40/41 = 97.56% > 95%!)
          let edgeSeq = 0;
          for (const ep of execProgs) {
            for (let k = 0; k < 20; k++) {
              const id = `${f.selector}-q-${++edgeSeq}`;
              const e = makeEdge(id, f.selector, POOL_A);
              edges.push(e);
              rowStatusByEdgeId.set(id, "quoted");
              quotedRows.set(id, {
                edgeId: id,
                tokenIn: e.tokenIn,
                tokenOut: e.tokenOut,
                poolKey: e.poolAddress,
                amountIn: 20_000_000_000_000_000n,
                amountOut: 50_000_000n,
                amountSpent: 20_000_000_000_000_000n,
                variantId: sqlSourceTemplateVariantId(ep.programKey),
              });
            }
          }
          const gapId = `${f.selector}-unquoted-gap`;
          edges.push(makeEdge(gapId, f.selector, POOL_B));
          rowStatusByEdgeId.set(gapId, "quote-failed");
        }

        return {
          anchorBlock,
          anchorBlockHash: `0x${"7".repeat(64)}`,
          updatedAtMs: Date.now(),
          refreshedTables: refreshed,
          reusedTables: reused,
          edges,
          txCountsBySelector,
          continuation: {
            source: { number: anchorBlock, hash: `0x${"7".repeat(64)}`, generation: anchorBlock },
            maxInputPathHops: 6,
            referenceWethInput: 20_000_000_000_000_000n,
            entryTokens: new Set([WETH]),
            quotedRows,
            rowStatusByEdgeId,
            disabledEdgeIds: new Set(),
            simRejectPools: new Set(),
            startupObservations: new Map(),
          },
          selectorDefinitions: defs,
          programBindings: new SelectorProgramBindingStore({
            cacheFile: layout.programBindingsCacheFile,
            nativeRoot: layout.programBindingsDir,
            loadStaticFiles: true,
          }),
          exclusionStore: new QuotedEdgeExclusionStore({ cacheFile: layout.exclusionsCacheFile }),
          classifier: {
            async classifyTargets(targets) {
              funnelClassifierCalls.push(targets.map((t) => t.edge.selector.toLowerCase()));
              return new Map();
            },
          },
        };
      };

      return {
        async buildTables(input) {
          mkdirSync(input.layout.edgesDir, { recursive: true });
          mkdirSync(input.layout.pricesDir, { recursive: true });
          writeFileSync(join(input.layout.edgesDir, "sql-live-input.json"), "{}");
          writeFileSync(join(input.layout.edgesDir, "selector-tx-counts.json"), "{}");
          writeFileSync(join(input.layout.pricesDir, "current.bin"), "mock");
          const meta: AcceptanceTableMeta = {
            schemaVersion: 1,
            anchorBlock: input.currentHead,
            anchorBlockHash: `0x${"7".repeat(64)}`,
            updatedAtMs: Date.now(),
            familyDigests: Object.fromEntries(input.families.map((f) => [f.selector, f.semanticDigest])),
            familyDiscoveryHashes: Object.fromEntries(input.families.map((f) => [f.selector, f.discoveryHash])),
            familyPricingHashes: Object.fromEntries(input.families.map((f) => [f.selector, f.pricingHash])),
          };
          writeFileSync(input.layout.priceMetaFile, JSON.stringify(meta, null, 2));
          return buildSnapshotBundle(true, false, input.layout, input.currentHead, input.families);
        },
        async loadExistingTables(input) {
          observedLoadCalls.push({
            discoveryChanged: input.discoveryChangedSelectors ?? [],
            pricingChanged: input.pricingChangedSelectors ?? [],
          });
          const meta: AcceptanceTableMeta = {
            ...input.meta,
            updatedAtMs: Date.now(),
            familyDigests: Object.fromEntries(input.families.map((f) => [f.selector, f.semanticDigest])),
            familyDiscoveryHashes: Object.fromEntries(input.families.map((f) => [f.selector, f.discoveryHash])),
            familyPricingHashes: Object.fromEntries(input.families.map((f) => [f.selector, f.pricingHash])),
          };
          writeFileSync(input.layout.priceMetaFile, JSON.stringify(meta, null, 2));
          return buildSnapshotBundle(false, true, input.layout, input.meta.anchorBlock, input.families);
        },
      };
    };

    const replayer: PrefixReplayerFn = async ({ family, programId }) => {
      replayedPrograms.push(`${family.selector}:${programId}`);
      return {
        passed: true,
        witnessTxHash: `0x${"9".repeat(64)}`,
        preStateExactMatch: true,
        postVictimBackrunOk: false,
      };
    };

    // Run 1: Baseline across fam1 (prog-a, prog-b) and fam2 (prog-c)
    const run1 = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: acceptRoot,
      currentHead: 26_500_000,
      tableProvider: makeDynamicProvider(),
      prefixReplayer: replayer,
    });
    assert.equal(run1.receipt.families[SEL_1]?.status, "PASS");
    assert.equal(run1.receipt.families[SEL_2]?.status, "PASS");
    assert.equal(replayedPrograms.length, 3);
    replayedPrograms.length = 0;
    funnelClassifierCalls.length = 0;

    // Run 2: Edit ONLY `prog-b.program.json` in fam1 (no change to edge-discovery.json or discover.mjs!)
    const discBeforeProgEdit = computeFamilyDiscoveryHash(fam1.familyDir);
    const priceBeforeProgEdit = computeFamilyPricingHash(fam1.familyDir);
    writeFileSync(
      join(fam1.familyDir, "programs", "prog-b.program.json"),
      JSON.stringify({ id: "prog-b", ...makeProgramSpec(99) }, null, 2) + "\n",
    );
    writeFileSync(
      join(fam1.familyDir, `selector-${HEX_1}.json`),
      JSON.stringify(
        {
          format: "selector-family/v2",
          selector: SEL_1,
          signature: SIG_1,
          domain: "swap",
          activation: { enabled: true, envKey: `SEARCHER_FAMILY_SELECTOR_${HEX_1.toUpperCase()}_ENABLED` },
          directState: {
            discoveryRuleHash: "a".repeat(64),
            pool: "edge.poolAddress",
            assets: ["edge.tokenIn", "edge.tokenOut"],
            watch: "pool-touch",
            on: ["call-target", "log-emitter", "asset-transfer-endpoint"],
            unclassifiedWatch: "each-block",
          },
          programs: [makeProgramSpec(0), makeProgramSpec(99)],
        },
        null,
        2,
      ) + "\n",
    );
    assert.equal(computeFamilyDiscoveryHash(fam1.familyDir), discBeforeProgEdit, "Gate 1 discoveryHash must NOT change on .program.json edit");
    assert.notEqual(computeFamilyPricingHash(fam1.familyDir), priceBeforeProgEdit, "Gate 2 pricingHash MUST change on .program.json edit");

    await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: acceptRoot,
      currentHead: 26_500_100,
      tableProvider: makeDynamicProvider(),
      prefixReplayer: replayer,
    });
    assert.equal(observedLoadCalls.length, 1);
    assert.deepEqual(observedLoadCalls[0]!.discoveryChanged, [], "Gate 1 must NOT re-scan any family when only .program.json changed");
    assert.deepEqual(observedLoadCalls[0]!.pricingChanged, [SEL_1], "Gate 2 must re-price ONLY SEL_1");
    assert.deepEqual(funnelClassifierCalls, [[SEL_1]], "Gate 2 funnel RPC must probe ONLY SEL_1, skipping unchanged SEL_2");
    assert.deepEqual(replayedPrograms, [`${SEL_1}:prog-b`], "Gate 3 must replay ONLY edited prog-b, skipping sibling prog-a and SEL_2:prog-c");

    replayedPrograms.length = 0;
    funnelClassifierCalls.length = 0;
    observedLoadCalls.length = 0;

    // Run 3: Edit `edge-discovery.json` AND `discover.mjs` in fam1 (programs untouched!)
    const discBeforeEdgeEdit = computeFamilyDiscoveryHash(fam1.familyDir);
    writeFileSync(join(fam1.familyDir, "edge-discovery.json"), JSON.stringify({ version: 2, selector: SEL_1, rules: ["r2"] }) + "\n");
    const discAfterJsonEdit = computeFamilyDiscoveryHash(fam1.familyDir);
    assert.notEqual(discAfterJsonEdit, discBeforeEdgeEdit, "edge-discovery.json edit MUST change Gate 1 discoveryHash");
    writeFileSync(join(fam1.familyDir, "discover.mjs"), `export const version = 2;\n`);
    assert.notEqual(computeFamilyDiscoveryHash(fam1.familyDir), discAfterJsonEdit, "discover.mjs edit MUST also change Gate 1 discoveryHash");

    await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: acceptRoot,
      currentHead: 26_500_200,
      tableProvider: makeDynamicProvider(),
      prefixReplayer: replayer,
    });
    assert.deepEqual(observedLoadCalls[0]!.discoveryChanged, [SEL_1], "Gate 1 scans ONLY SEL_1");
    assert.deepEqual(observedLoadCalls[0]!.pricingChanged, [SEL_1], "Gate 2 re-prices ONLY SEL_1");
    assert.deepEqual(funnelClassifierCalls, [[SEL_1]], "Gate 2 funnel probes ONLY SEL_1");
    assert.deepEqual(replayedPrograms, [], "Gate 3 skips all programs because no .program.json changed");

    replayedPrograms.length = 0;
    funnelClassifierCalls.length = 0;
    observedLoadCalls.length = 0;

    // Run 4: Supplement a brand-new adapted family SEL_3 while SEL_1 and SEL_2 are unchanged
    const sig3 = "function redeem(uint256,address)";
    const fam3 = writeSyntheticFamily(venuesRoot, sig3, { enabled: false, programIds: ["prog-new"] });
    const diffBeforeRun4 = diffAcceptanceWork({
      venuesRoot,
      receipt: readAcceptanceReceipt(resolveAcceptanceLayout(acceptRoot).receiptFile),
      currentHead: 26_500_300,
    });
    assert.deepEqual(diffBeforeRun4.discoveryChangedSelectors, [fam3.selector]);
    assert.deepEqual(diffBeforeRun4.pricingChangedSelectors, [fam3.selector]);

    await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: acceptRoot,
      currentHead: 26_500_300,
      tableProvider: makeDynamicProvider(),
      prefixReplayer: replayer,
    });
    assert.deepEqual(observedLoadCalls[0]!.discoveryChanged, [fam3.selector], "Gate 1 supplements ONLY newly added family");
    assert.deepEqual(observedLoadCalls[0]!.pricingChanged, [fam3.selector], "Gate 2 prices ONLY newly added family");
    assert.deepEqual(funnelClassifierCalls, [[fam3.selector]], "Gate 2 funnel probes ONLY newly added family");
    assert.deepEqual(replayedPrograms, [`${fam3.selector}:prog-new`], "Gate 3 replays ONLY newly added family's program");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("inline credit families discover cleanly, ignore activation.enabled flips in semanticDigest, and load via shared execution definition", async () => {
  const realVenuesRoot = join(process.cwd(), "src/searcher/venues/selector-native");
  const allAdapted = discoverAdaptedSelectorFamilies(realVenuesRoot);
  const creditFamilies = allAdapted.filter((f) => f.domain === "credit");
  assert.deepEqual(
    creditFamilies.map((f) => f.selector),
    ["0x032d2276", "0x10259f26", "0x4b3fd148", "0x4b8a3529", "0x50d8cd4b", "0xa415bcad", "0xf3fef3a3"],
  );
  for (const cf of creditFamilies) {
    const def = loadFamilyDefinitionFromDisk(cf);
    assert.ok(def.programs.length === cf.programIds.length, `${cf.selector} program count matches`);
  }
  const aaveBorrow = creditFamilies.find((f) => f.selector === "0xa415bcad")!;
  assert.ok(aaveBorrow.programIds.length >= 2, "0xa415bcad exposes base and eMode inline credit programs");

  // Copy 0x50d8cd4b into a temp dir and verify flipping activation.enabled preserves semanticDigest
  const tmp = mkdtempSync(join(tmpdir(), "credit-accept-test-"));
  try {
    const famDir = join(tmp, "selector-50d8cd4b-family");
    mkdirSync(famDir, { recursive: true });
    const srcJson = JSON.parse(
      readFileSync(join(realVenuesRoot, "selector-50d8cd4b-family/selector-50d8cd4b.json"), "utf8"),
    );
    writeFileSync(join(famDir, "edge-discovery.json"), readFileSync(join(realVenuesRoot, "selector-50d8cd4b-family/edge-discovery.json")));
    const realMjs50d8 = join(realVenuesRoot, "selector-50d8cd4b-family/discover.mjs");
    if (existsSync(realMjs50d8)) writeFileSync(join(famDir, "discover.mjs"), readFileSync(realMjs50d8));
    writeFileSync(join(famDir, "selector-50d8cd4b.json"), JSON.stringify({ ...srcJson, activation: { enabled: true, envKey: "TEST_ENV" } }, null, 2));
    const digestEnabled = computeFamilySemanticDigest(famDir);
    writeFileSync(join(famDir, "selector-50d8cd4b.json"), JSON.stringify({ ...srcJson, activation: { enabled: false, envKey: "TEST_ENV" } }, null, 2));
    const digestDisabled = computeFamilySemanticDigest(famDir);
    assert.equal(digestEnabled, digestDisabled, "credit semanticDigest must not change when activation.enabled flips");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildEffectiveMids incremental mode wakes deferredSelfResource targets using carried deeper-hop disjoint producers", async () => {
  const MID = "0x000000000000000000000000000000000000aaa1";
  const TOK = "0x000000000000000000000000000000000000bbb2";
  const POOL_C = "0x0000000000000000000000000000000000003003";
  const source = { number: 26_541_689, hash: `0x${"9".repeat(64)}`, generation: 26_541_689 };

  const mkEdge = (id: string, pool: string, tokenIn: string, tokenOut: string): TokenEdge => ({
    canonicalEdgeId: id as CanonicalEdgeId,
    instanceKey: id,
    adapterId: "0xdb006a75",
    target: pool,
    stateResourceKey: pool,
    tokenIn,
    tokenOut,
    slotKind: "swap",
    edgeKind: "swap",
    leavesStandingPosition: false,
  });

  const edgeWethToMid = mkEdge("edge-weth-mid", POOL_C, WETH, MID);
  const edgeMidToTok = mkEdge("edge-mid-tok", POOL_B, MID, TOK);
  const edgeWethToTokSelf = mkEdge("edge-weth-tok-self", POOL_A, WETH, TOK);
  const edgeTokToUsdcSelf = mkEdge("edge-tok-usdc-self", POOL_A, TOK, USDC);
  const graphEdges = Object.freeze([edgeWethToMid, edgeMidToTok, edgeWethToTokSelf, edgeTokToUsdcSelf]);

  const snap1 = await buildEffectiveMids({
    pricing: {
      sourceBlock: source.number,
      sourceBlockHash: source.hash,
      generation: source.generation,
      graph: { edges: graphEdges },
      coverage: { resolvedEdgeKeys: graphEdges.map((e) => e.canonicalEdgeId) },
      mids: new Map(),
      pricingStateKeyByEdgeKey: new Map(graphEdges.map((e) => [e.canonicalEdgeId, e.stateResourceKey!])),
    },
    disabledEdgeIds: new Set(["edge-tok-usdc-self"]),
    weth: WETH,
    fixedWethInput: 20_000_000_000_000_000n,
    maxInputPathHops: 4,
    gasCostWei: null,
    enumerationSpreadBps: 0,
    concurrency: 4,
    control: {},
    quote: async ({ amountIn }) => ({
      source,
      amountIn,
      amountOut: amountIn * 2n,
      pricingMethod: "exact" as const,
    }),
  });

  assert.equal(snap1.rows.get("edge-weth-mid")?.status, "quoted");
  assert.equal(snap1.rows.get("edge-mid-tok")?.status, "quoted");
  assert.equal(snap1.rows.get("edge-weth-tok-self")?.status, "quoted");
  assert.equal(snap1.rows.get("edge-tok-usdc-self")?.status, "disabled-for-run");

  // Incremental run: reuse clean snapshot, force only `edge-tok-usdc-self` fresh via requireFreshEdgeIds.
  // Before fix: `edge-mid-tok` (hops=2) sat in `sameWaveCandidates[2]` while `edge-weth-tok-self` (hops=1)
  // held `references.get(TOK)`, starving `deferredSelfResource` for `edge-tok-usdc-self`.
  const freshCalls: Array<{ edgeId: string; pathIds: string[] }> = [];
  const snap2 = await buildEffectiveMids({
    pricing: {
      sourceBlock: source.number,
      sourceBlockHash: source.hash,
      generation: source.generation,
      graph: { edges: graphEdges },
      coverage: { resolvedEdgeKeys: graphEdges.map((e) => e.canonicalEdgeId) },
      mids: new Map(),
      pricingStateKeyByEdgeKey: new Map(graphEdges.map((e) => [e.canonicalEdgeId, e.stateResourceKey!])),
    },
    previous: snap1,
    touchedStateKeys: new Set(),
    requireFreshEdgeIds: new Set(["edge-tok-usdc-self"]),
    weth: WETH,
    fixedWethInput: 20_000_000_000_000_000n,
    maxInputPathHops: 4,
    gasCostWei: null,
    enumerationSpreadBps: 0,
    concurrency: 4,
    control: {},
    quote: async ({ edge, amountIn, reference }) => {
      freshCalls.push({
        edgeId: String(edge.canonicalEdgeId),
        pathIds: reference.path.map((s) => s.edgeId),
      });
      return {
        source,
        amountIn,
        amountOut: amountIn + 1n,
        pricingMethod: "exact" as const,
      };
    },
  });

  assert.equal(snap2.rows.get("edge-tok-usdc-self")?.status, "quoted");
  assert.deepEqual(freshCalls, [
    { edgeId: "edge-tok-usdc-self", pathIds: ["edge-weth-mid", "edge-mid-tok"] },
  ]);
});

test("Live-Test single-source physics & pricing admission: forward 1-in-1-out soundness gate, split-leg physical veto, Euler V2 0x4b3fd148, and shared Live policy constants", async () => {
  const {
    ERC20_TRANSFER_TOPIC,
    ZERO_ADDRESS,
    classifyPhysicalNonConversionFrame,
    createPhysicalTxContext,
    filterPhysicallyValidDiscoveredEdges,
    verifyDiscoveredEdgePhysical1In1Out,
  } = await import("../live-conversion-physics.mjs");
  const {
    LIVE_SQL_MAX_INPUT_PATH_HOPS,
    LIVE_STARTUP_REVERT_FILTER_DEFAULT,
    resolveLiveSqlInputPathHops,
    resolveLiveStartupRevertFilter,
  } = await import("../live-sql-pricing-admission.js");
  // @ts-expect-error untyped mjs script module
  const { discoverFamilyEventEdges } = await import("../../../../scripts/selector-family-event-discovery.mjs");
  const { discover: eulerDiscover } = await import(
    "../venues/selector-native/selector-4b3fd148-family/discover.mjs"
  );
  const { computeSelectorIncrementalFingerprints } = await import("../sql-incremental-merge.js");

  // Shared Live policy constants and functions are directly aliased by Acceptance
  assert.equal(ACCEPTANCE_MAX_INPUT_PATH_HOPS, LIVE_SQL_MAX_INPUT_PATH_HOPS);
  assert.equal(ACCEPTANCE_STARTUP_REVERT_FILTER_DEFAULT, LIVE_STARTUP_REVERT_FILTER_DEFAULT);
  assert.equal(resolveAcceptanceStartupRevertFilter, resolveLiveStartupRevertFilter);
  assert.equal(resolveLiveSqlInputPathHops({}), LIVE_SQL_MAX_INPUT_PATH_HOPS);

  const thisDir = dirname(fileURLToPath(import.meta.url));
  const venuesRootReal = resolve(thisDir, "../venues/selector-native");
  const eulerRule = JSON.parse(
    readFileSync(join(venuesRootReal, "selector-4b3fd148-family/edge-discovery.json"), "utf8"),
  );

  // Static lint across all adapted selector-*-family/discover.mjs modules:
  // forbid comparing a subtree Transfer log's receipt index against the same frame's custom event index
  // (e.g. `inSubtree(...) && l.idx < bLog.idx`), which silently zeroes discovery when events precede transfers.
  const familyDirs = readdirSync(venuesRootReal).filter((d) => /^selector-[0-9a-f]{8}-family$/.test(d));
  assert.ok(familyDirs.length >= 90);
  for (const fam of familyDirs) {
    const mjsPath = join(venuesRootReal, fam, "discover.mjs");
    if (!existsSync(mjsPath)) continue;
    const src = readFileSync(mjsPath, "utf8");
    assert.equal(
      /(?:inSubtree|subtreeLogs)[\s\S]{0,120}\b\w+\.idx\s*[<>]=?\s*\w+Log\.idx/.test(src),
      false,
      `${fam}/discover.mjs must not hardcode intra-subtree Transfer vs Event log index ordering`,
    );
  }

  const EVC = "0x0c9a3dd6b8f28529d72d7f9ce918d493519ee383";
  const COL_VAULT = "0x313603fa690301b0caeef8069c065862f9162162";
  const DEBT_VAULT = "0x797dd80692c3b2dadabce8e30c07fde5307d48a9";
  const D_TOKEN = "0x071d61491b9f03a1905915e4b3935821dac4667b";
  const USDT = "0xdac17f958d2ee523a22062062994597c13d831ec".slice(0, 42);
  const USDT_ADDR = "0xdac17f958d2ee523a2206206994597c13d831ec7";
  const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const ROUTER = "0x0bf9244f5f50d79497f58564ee3ab77ef38e28a8";
  const ACCOUNT = "0x0e0c281ff05d34729cd764dcfc4fa999b720407c";
  void USDT;
  const DEPOSIT_TOPIC = "0xdcbc1c05240f31ff3ad067ef1ee35ce4997762752e3a095284754544f4c709d7";
  const BORROW_TOPIC = "0xcbc04eca7e9da35cb1393a6135a199ca52e450d5e9251cbd99f7847d33a36750";
  const padAddr = (a: string) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase();
  const padUint = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");

  const colAmt = 965_614_982n;
  const sharesAmt = 846_265_778n;
  const debtAmt = 964_003_990n;

  // Case A: EVC batch with borrow BEFORE deposit (`dLog.idx > bLog.idx`), `Borrow` emitted BEFORE `USDC.Transfer` (`l.idx > bLog.idx`),
  // EVC pass-through wrapper (`colVault.deposit -> EVC.call -> colVault.deposit` + `checkVaultStatus` 0x4b3d1223), AND `receiver = address(0)`!
  const borInputZeroRecv =
    "0x4b3fd148" + debtAmt.toString(16).padStart(64, "0") + "0".repeat(64);
  const depInput =
    "0x6e553f65" + colAmt.toString(16).padStart(64, "0") + "0".repeat(24) + ACCOUNT.slice(2);

  const framesBorrowFirst = [
    { path: "", ok: true, kind: "call", sender: ACCOUNT, target: ROUTER, value: "0", input: "0x12345678" },
    { path: "0", ok: true, kind: "call", sender: ROUTER, target: EVC, value: "0", input: "0x1f8b5215" },
    { path: "0,0", ok: true, kind: "call", sender: EVC, target: DEBT_VAULT, value: "0", input: borInputZeroRecv, output: padUint(debtAmt) },
    { path: "0,0,0", ok: true, kind: "call", sender: DEBT_VAULT, target: D_TOKEN, value: "0", input: "0x40c10f19" },
    { path: "0,0,1", ok: true, kind: "call", sender: DEBT_VAULT, target: USDC, value: "0", input: "0xa9059cbb" },
    { path: "0,1", ok: true, kind: "call", sender: ROUTER, target: COL_VAULT, value: "0", input: depInput },
    { path: "0,1,0", ok: true, kind: "call", sender: COL_VAULT, target: EVC, value: "0", input: "0x1f8b5215" },
    { path: "0,1,0,0", ok: true, kind: "call", sender: EVC, target: COL_VAULT, value: "0", input: depInput },
    { path: "0,1,0,0,0", ok: true, kind: "call", sender: COL_VAULT, target: USDT_ADDR, value: "0", input: "0x23b872dd" },
    { path: "0,1,0,1", ok: true, kind: "call", sender: EVC, target: COL_VAULT, value: "0", input: "0x4b3d1223" },
    // Deferred EVC checkAccountStatus on DEBT_VAULT reading COL_VAULT
    { path: "0,2", ok: true, kind: "staticcall", sender: EVC, target: DEBT_VAULT, value: "0", input: "0xb168c58f" },
    { path: "0,2,0", ok: true, kind: "staticcall", sender: DEBT_VAULT, target: COL_VAULT, value: "0", input: "0x70a08231" },
  ];
  const logsBorrowFirst = [
    // Borrow emitted at idx=10 BEFORE dToken mint (idx=11) and USDC transfer (idx=12)!
    { idx: 10, emitter: DEBT_VAULT, topics: [BORROW_TOPIC, padAddr(ACCOUNT)], data: padUint(debtAmt) },
    { idx: 11, emitter: D_TOKEN, topics: [ERC20_TRANSFER_TOPIC, padAddr(ZERO_ADDRESS), padAddr(ACCOUNT)], data: padUint(debtAmt) },
    { idx: 12, emitter: USDC, topics: [ERC20_TRANSFER_TOPIC, padAddr(DEBT_VAULT), padAddr(ACCOUNT)], data: padUint(debtAmt) },
    // Collateral deposit happens AFTER borrow (idx=20..22), with Deposit emitted at idx=22 right before checkVaultStatus!
    { idx: 20, emitter: USDT_ADDR, topics: [ERC20_TRANSFER_TOPIC, padAddr(ROUTER), padAddr(COL_VAULT)], data: padUint(colAmt) },
    { idx: 21, emitter: COL_VAULT, topics: [ERC20_TRANSFER_TOPIC, padAddr(ZERO_ADDRESS), padAddr(ACCOUNT)], data: padUint(sharesAmt) },
    {
      idx: 22,
      emitter: COL_VAULT,
      topics: [DEPOSIT_TOPIC, padAddr(ROUTER), padAddr(ACCOUNT)],
      data: "0x" + colAmt.toString(16).padStart(64, "0") + sharesAmt.toString(16).padStart(64, "0"),
    },
  ];

  // 1. Reverse completeness gate: even if discover.mjs failed to cover frame "0,0", central Live physics MUST veto exclusion (`null`, NOT `one-sided-outflow-only`)!
  const physCtx = createPhysicalTxContext(framesBorrowFirst, logsBorrowFirst);
  assert.equal(
    classifyPhysicalNonConversionFrame({ path: "0,0" }, physCtx),
    null,
    "Live physics must veto one-sided-outflow-only when debtVault.borrow pairs with coupled colVault.deposit",
  );

  // 2. Fixed Euler V2 discover.mjs discovers exact 1-in-1-out edge on "0,0", and Live forward soundness gate accepts it!
  const discovered = discoverFamilyEventEdges(
    framesBorrowFirst,
    logsBorrowFirst,
    { "0x4b3fd148": eulerRule },
    { "0x4b3fd148": eulerDiscover },
  );
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].callPath, "0,0");
  assert.equal(discovered[0].poolAddress, DEBT_VAULT);
  assert.equal(discovered[0].poolId, "0x000000000000000000000000" + COL_VAULT.slice(2));
  assert.equal(discovered[0].tokenIn, USDT_ADDR);
  assert.equal(discovered[0].tokenOut, USDC);
  assert.equal(discovered[0].amountVenueInRaw, String(colAmt));
  assert.equal(discovered[0].amountReceivedOutRaw, String(debtAmt));
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(discovered[0], physCtx), null);

  // 3. Forward soundness gate in Live (`verifyDiscoveredEdgePhysical1In1Out` / `filterPhysicallyValidDiscoveredEdges`):
  // rejects fabricated edges emitted by a buggy/cheating discover.mjs on same-asset, unmoved-token, or standalone 1-sided borrow calls!
  assert.equal(
    verifyDiscoveredEdgePhysical1In1Out({ ...discovered[0], tokenOut: USDT_ADDR }, physCtx),
    "degenerate-same-asset",
  );
  assert.equal(
    verifyDiscoveredEdgePhysical1In1Out(
      { ...discovered[0], tokenIn: "0x000000000000000000000000000000000000dead" },
      physCtx,
    ),
    "unobserved-token-in-flow",
  );

  // 4. Precision check: standalone borrow + staking into UNCOUPLED external ERC4626 vault (`sUSDe`) must STILL be excluded as `one-sided-outflow-only`,
  // AND any fake edge emitted on that standalone borrow must be rejected by `filterPhysicallyValidDiscoveredEdges`!
  const UNCOUPLED_VAULT = "0x9d39a5de30e57443bff2a8307a4256c8797a3497";
  const framesStandaloneRefinance = framesBorrowFirst.slice(0, 5).concat([
    { path: "1", ok: true, kind: "call", sender: ROUTER, target: UNCOUPLED_VAULT, value: "0", input: depInput },
    { path: "1,0", ok: true, kind: "call", sender: UNCOUPLED_VAULT, target: USDT_ADDR, value: "0", input: "0x23b872dd" },
  ]);
  const logsStandaloneRefinance = logsBorrowFirst.slice(0, 3).concat([
    { idx: 20, emitter: USDT_ADDR, topics: [ERC20_TRANSFER_TOPIC, padAddr(ROUTER), padAddr(UNCOUPLED_VAULT)], data: padUint(colAmt) },
    { idx: 21, emitter: UNCOUPLED_VAULT, topics: [ERC20_TRANSFER_TOPIC, padAddr(ZERO_ADDRESS), padAddr(ACCOUNT)], data: padUint(sharesAmt) },
    {
      idx: 22,
      emitter: UNCOUPLED_VAULT,
      topics: [DEPOSIT_TOPIC, padAddr(ROUTER), padAddr(ACCOUNT)],
      data: "0x" + colAmt.toString(16).padStart(64, "0") + sharesAmt.toString(16).padStart(64, "0"),
    },
  ]);
  const standaloneCtx = createPhysicalTxContext(framesStandaloneRefinance, logsStandaloneRefinance);
  assert.equal(
    classifyPhysicalNonConversionFrame({ path: "0,0" }, standaloneCtx),
    "one-sided-outflow-only",
    "Standalone borrow + uncoupled external vault staking must stay one-sided-outflow-only",
  );
  const filteredBogus = filterPhysicallyValidDiscoveredEdges(
    [discovered[0]],
    framesStandaloneRefinance,
    logsStandaloneRefinance,
  );
  assert.equal(
    filteredBogus.length,
    0,
    "Forward soundness gate must strip fabricated edges on standalone 1-sided borrow txs where colVault had no inflow",
  );

  // 5. Incremental fingerprint tracks live-conversion-physics.mjs, selector-family-event-discovery.mjs, & selector-family-discovery-compose.mjs
  const tmpRepo = mkdtempSync(join(tmpdir(), "inc-fp-sync-"));
  try {
    const famSub = join(tmpRepo, "listener/src/searcher/venues/selector-native/selector-4b3fd148-family");
    mkdirSync(famSub, { recursive: true });
    mkdirSync(join(tmpRepo, "scripts"), { recursive: true });
    writeFileSync(join(famSub, "edge-discovery.json"), JSON.stringify(eulerRule));
    writeFileSync(join(famSub, "discover.mjs"), "export function discover() {}");
    writeFileSync(join(tmpRepo, "listener/src/searcher/live-conversion-physics.mjs"), "// v1");
    writeFileSync(join(tmpRepo, "scripts/selector-family-event-discovery.mjs"), "// r1");
    writeFileSync(join(tmpRepo, "scripts/selector-family-discovery-compose.mjs"), "// c1");
    const eulerDef = loadFamilyDefinitionFromDisk(
      discoverAdaptedSelectorFamilies(venuesRootReal, {}).find((f) => f.selector === "0x4b3fd148")!,
    );
    const fp1 = computeSelectorIncrementalFingerprints([eulerDef], tmpRepo).get("0x4b3fd148")!;
    writeFileSync(join(tmpRepo, "listener/src/searcher/live-conversion-physics.mjs"), "// v2");
    const fp2 = computeSelectorIncrementalFingerprints([eulerDef], tmpRepo).get("0x4b3fd148")!;
    writeFileSync(join(tmpRepo, "scripts/selector-family-event-discovery.mjs"), "// r2");
    const fp3 = computeSelectorIncrementalFingerprints([eulerDef], tmpRepo).get("0x4b3fd148")!;
    writeFileSync(join(tmpRepo, "scripts/selector-family-discovery-compose.mjs"), "// c2");
    const fp4 = computeSelectorIncrementalFingerprints([eulerDef], tmpRepo).get("0x4b3fd148")!;
    assert.notEqual(fp1.discoverySha256, fp2.discoverySha256);
    assert.notEqual(fp2.discoverySha256, fp3.discoverySha256);
    assert.notEqual(fp3.discoverySha256, fp4.discoverySha256);
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("Directed frame physics & Gate 1 credit unwind bucket accounting enforce real-reserve credit pairs, 0xeeee native ETH, protocol share mints, and unidirectional unwind exclusion", async () => {
  const {
    ERC20_TRANSFER_TOPIC,
    NATIVE_ETH_SENTINEL,
    ZERO_ADDRESS,
    classifyPhysicalNonConversionFrameWithFlow,
    createLightweightTxFlowIndex,
    createPhysicalTxContext,
    normalizePhysicalAsset,
    verifyDiscoveredEdgePhysical1In1Out,
  } = await import("../live-conversion-physics.mjs");

  const padAddr = (a: string) => "0x000000000000000000000000" + a.slice(2).toLowerCase();
  const padUint = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");

  const USER = "0x1111111111111111111111111111111111111111";
  const PASSIVE_RECIPIENT = "0x2222222222222222222222222222222222222222";
  const FLUID_VAULT = "0x348ad11db2c90e7fdf8e57420c569f76dbe38a59";
  const FLUID_LIQ = "0x52aa899454998be5b000ad077a46bbe360f4e497";
  const WSTETH = "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0";
  const DEBT_TOKEN = "0x9999999999999999999999999999999999999999";
  const ERC4626_VAULT = "0x9d39a5de30e57443bff2a8307a4256c8797a3497";

  assert.equal(normalizePhysicalAsset(NATIVE_ETH_SENTINEL), ZERO_ADDRESS);

  // 1. Fluid Vault T1 forward deposit+borrow (`wstETH -> 0xeeee...` with passive ETH recipient contract leaf frame + 0x0 debt mint):
  // - `wstETH -> 0xeeee...` passes `verifyDiscoveredEdgePhysical1In1Out`
  // - `wstETH -> DEBT_TOKEN` (0x0 mint) is rejected on `credit` (`0x032d2276`) as `mismatched-conversion-flow`
  // - reversed `0xeeee... -> wstETH` is rejected as `mismatched-conversion-flow`
  const fwdFrames = [
    { path: "", ok: true, kind: "call", sender: USER, target: FLUID_VAULT, value: "0", input: "0x032d2276" },
    { path: "0", ok: true, kind: "call", sender: FLUID_VAULT, target: FLUID_LIQ, value: "0", input: "0x6945b123" },
    { path: "0,0", ok: true, kind: "call", sender: FLUID_LIQ, target: WSTETH, value: "0", input: "0x23b872dd" },
    { path: "0,1", ok: true, kind: "call", sender: FLUID_LIQ, target: PASSIVE_RECIPIENT, value: "500000000000000000", input: "0x" },
    { path: "0,2", ok: true, kind: "call", sender: FLUID_LIQ, target: DEBT_TOKEN, value: "0", input: "0x40c10f19" },
  ];
  const fwdLogs = [
    { idx: 0, emitter: WSTETH, topics: [ERC20_TRANSFER_TOPIC, padAddr(USER), padAddr(FLUID_LIQ)], data: padUint(10n ** 18n) },
    { idx: 1, emitter: DEBT_TOKEN, topics: [ERC20_TRANSFER_TOPIC, padAddr(ZERO_ADDRESS), padAddr(USER)], data: padUint(5n * 10n ** 17n) },
  ];
  const fwdIdx = createLightweightTxFlowIndex(fwdFrames, fwdLogs);
  assert.equal(
    verifyDiscoveredEdgePhysical1In1Out(
      { selector: "0x032d2276", callPath: "", poolAddress: FLUID_VAULT, tokenIn: WSTETH, tokenOut: NATIVE_ETH_SENTINEL },
      fwdIdx,
    ),
    null,
  );
  assert.equal(
    verifyDiscoveredEdgePhysical1In1Out(
      { selector: "0x032d2276", callPath: "", poolAddress: FLUID_VAULT, tokenIn: WSTETH, tokenOut: DEBT_TOKEN },
      fwdIdx,
    ),
    "mismatched-conversion-flow",
  );
  assert.equal(
    verifyDiscoveredEdgePhysical1In1Out(
      { selector: "0x032d2276", callPath: "", poolAddress: FLUID_VAULT, tokenIn: NATIVE_ETH_SENTINEL, tokenOut: WSTETH },
      fwdIdx,
    ),
    "mismatched-conversion-flow",
  );

  // 2. `protocol` domain (`0x6e553f65` ERC-4626 deposit): accepts `WSTETH -> 0x0-minted ERC4626_VAULT` share token,
  // but rejects reversed `ERC4626_VAULT -> WSTETH`!
  const depFrames = [
    { path: "", ok: true, kind: "call", sender: USER, target: ERC4626_VAULT, value: "0", input: "0x6e553f65" },
    { path: "0", ok: true, kind: "call", sender: ERC4626_VAULT, target: WSTETH, value: "0", input: "0x23b872dd" },
  ];
  const depLogs = [
    { idx: 0, emitter: WSTETH, topics: [ERC20_TRANSFER_TOPIC, padAddr(USER), padAddr(ERC4626_VAULT)], data: padUint(10n ** 18n) },
    { idx: 1, emitter: ERC4626_VAULT, topics: [ERC20_TRANSFER_TOPIC, padAddr(ZERO_ADDRESS), padAddr(USER)], data: padUint(9n * 10n ** 17n) },
  ];
  const depIdx = createLightweightTxFlowIndex(depFrames, depLogs);
  assert.equal(
    verifyDiscoveredEdgePhysical1In1Out(
      { selector: "0x6e553f65", callPath: "", poolAddress: ERC4626_VAULT, tokenIn: WSTETH, tokenOut: ERC4626_VAULT },
      depIdx,
    ),
    null,
  );
  assert.equal(
    verifyDiscoveredEdgePhysical1In1Out(
      { selector: "0x6e553f65", callPath: "", poolAddress: ERC4626_VAULT, tokenIn: ERC4626_VAULT, tokenOut: WSTETH },
      depIdx,
    ),
    "mismatched-conversion-flow",
  );

  // 3. Fluid Vault T1 unwind (`repay ETH + withdraw wstETH` accompanied by 0x0 debt burn) extracts clean `ZERO_ADDRESS -> wstETH` flow
  const unwindFrames = [
    { path: "", ok: true, kind: "call", sender: USER, target: FLUID_VAULT, value: "500000000000000000", input: "0x032d2276" },
    { path: "0", ok: true, kind: "call", sender: FLUID_VAULT, target: FLUID_LIQ, value: "500000000000000000", input: "0x6945b123" },
    { path: "0,0", ok: true, kind: "call", sender: FLUID_LIQ, target: DEBT_TOKEN, value: "0", input: "0x79cc6790" },
    { path: "0,1", ok: true, kind: "call", sender: FLUID_LIQ, target: WSTETH, value: "0", input: "0xa9059cbb" },
  ];
  const unwindLogs = [
    { idx: 0, emitter: DEBT_TOKEN, topics: [ERC20_TRANSFER_TOPIC, padAddr(USER), padAddr(ZERO_ADDRESS)], data: padUint(5n * 10n ** 17n) },
    { idx: 1, emitter: WSTETH, topics: [ERC20_TRANSFER_TOPIC, padAddr(FLUID_LIQ), padAddr(USER)], data: padUint(10n ** 18n) },
  ];
  const unwindCtx = createPhysicalTxContext(unwindFrames, unwindLogs);
  const unwindClassified = classifyPhysicalNonConversionFrameWithFlow(
    { path: "" },
    unwindCtx,
    { realReserveOnly: true },
  );
  assert.equal(unwindClassified.reason, null);
  assert.deepEqual(unwindClassified.flow, { assetIn: ZERO_ADDRESS, assetOut: WSTETH });

  // 4. `computeGate1BucketExclusions` enforces unidirectional vault shape, Gate 2 forward verification, and zero double-counting
  const facts = createAcceptanceFactStore();
  const BIDIR_POOL = "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2";
  const OTHER_COL = "0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee";
  facts.publishQuotedEdges([
    { edgeId: "cf1", selector: "0x128acb08", poolAddress: FLUID_VAULT, poolId: null, programKey: "p0" },
  ]);
  facts.publishVerifiedCreditEdges([
    // Fluid unidirectional vault: wstETH -> 0xeeee... verified in Gate 2
    { selector: "0x032d2276", poolAddress: FLUID_VAULT, tokenIn: WSTETH, tokenOut: NATIVE_ETH_SENTINEL, verifiedForward: true },
    // Unverified collateral on same Fluid vault (did NOT pass Gate 2!)
    { selector: "0x032d2276", poolAddress: FLUID_VAULT, tokenIn: OTHER_COL, tokenOut: NATIVE_ETH_SENTINEL, verifiedForward: false },
    // Bidirectional Aave-like pool where only WSTETH -> ETH passed Gate 2, while ETH -> WSTETH was discovered unquoted
    { selector: "0x032d2276", poolAddress: BIDIR_POOL, tokenIn: WSTETH, tokenOut: ZERO_ADDRESS, verifiedForward: true },
    { selector: "0x032d2276", poolAddress: BIDIR_POOL, tokenIn: ZERO_ADDRESS, tokenOut: WSTETH, verifiedForward: false },
  ]);

  const buckets: Record<string, number> = {
    // Covered by cross-family AND unwind -> MUST count ONLY in crossFamilyExcludedTxCount (zero double count!)
    [`${FLUID_VAULT}||*;${FLUID_VAULT}|~flow|${ZERO_ADDRESS}>${WSTETH}`]: 10,
    // Pure unwind on another pool address not in quotedPoolSelectors:
    [`0x0c8c77b7ff4c2af7f6cebbe67350a490e3dd6cb3||*;0x0c8c77b7ff4c2af7f6cebbe67350a490e3dd6cb3|~flow|${WSTETH}>${OTHER_COL}`]: 25,
    // Unverified reverse collateral on Fluid vault (`verifiedForward: false`) -> MUST NOT exclude!
    [`0x0c8c77b7ff4c2af7f6cebbe67350a490e3dd6cb3||*;${FLUID_VAULT}|~flow|${ZERO_ADDRESS}>${OTHER_COL}`]: 99,
    // Bidirectional pool unwind -> MUST NOT exclude!
    [`${BIDIR_POOL}||*;${BIDIR_POOL}|~flow|${ZERO_ADDRESS}>${WSTETH}`]: 50,
  };
  // Also publish verified forward edge `OTHER_COL -> WSTETH` on `0x0c8c...`
  facts.publishVerifiedCreditEdges([
    { selector: "0x032d2276", poolAddress: FLUID_VAULT, tokenIn: WSTETH, tokenOut: NATIVE_ETH_SENTINEL, verifiedForward: true },
    { selector: "0x032d2276", poolAddress: FLUID_VAULT, tokenIn: OTHER_COL, tokenOut: NATIVE_ETH_SENTINEL, verifiedForward: false },
    { selector: "0x032d2276", poolAddress: "0x0c8c77b7ff4c2af7f6cebbe67350a490e3dd6cb3", tokenIn: OTHER_COL, tokenOut: WSTETH, verifiedForward: true },
    { selector: "0x032d2276", poolAddress: BIDIR_POOL, tokenIn: WSTETH, tokenOut: ZERO_ADDRESS, verifiedForward: true },
    { selector: "0x032d2276", poolAddress: BIDIR_POOL, tokenIn: ZERO_ADDRESS, tokenOut: WSTETH, verifiedForward: false },
  ]);

  const exclCredit = computeGate1BucketExclusions(
    "0x032d2276",
    "credit",
    buckets,
    facts.quotedPoolSelectors,
    facts.verifiedCreditPools.get("0x032d2276"),
  );
  assert.deepEqual(exclCredit, {
    crossFamilyExcludedTxCount: 10,
    creditUnwindExcludedTxCount: 25,
  });

  // Non-credit domain never deducts creditUnwindExcludedTxCount
  const exclSwap = computeGate1BucketExclusions(
    "0x032d2276",
    "swap",
    buckets,
    facts.quotedPoolSelectors,
    facts.verifiedCreditPools.get("0x032d2276"),
  );
  assert.deepEqual(exclSwap, {
    crossFamilyExcludedTxCount: 10,
    creditUnwindExcludedTxCount: 0,
  });
});

test("Layer-1 objectiveExcludedEdgeIds unlock credit unwind accounting and deltaNewEdgeIds probes only newly added delta edges", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mev-accept-l1-delta-"));
  try {
    const venuesRoot = join(dir, "venues");
    const acceptanceRoot = join(dir, "acceptance");
    const realVenuesRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../venues/selector-native");
    const famCreditDir = join(venuesRoot, "selector-032d2276-family");
    mkdirSync(famCreditDir, { recursive: true });
    for (const f of ["selector-032d2276.json", "edge-discovery.json", "discover.mjs"]) {
      writeFileSync(join(famCreditDir, f), readFileSync(join(realVenuesRoot, "selector-032d2276-family", f)));
    }

    const fSwap = writeSyntheticFamily(venuesRoot, SIG_1, {
      enabled: true,
      programIds: ["swap-prog"],
    });

    const discovered = discoverAdaptedSelectorFamilies(venuesRoot);
    const fCredit = discovered.find((f) => f.selector === "0x032d2276")!;
    const pKeyCredit = selectExecutionPrograms(loadFamilyDefinitionFromDisk(fCredit))[0]!.programKey;
    const pKeySwap = fSwap.programKeysById.get("swap-prog")!;
    const UNREACHABLE_COL = "0x0000000000000000000000000000000000009999";
    const UNREACHABLE_VAULT = "0x0000000000000000000000000000000000008888";

    // Credit family: 1 quoted edge (WETH -> USDC on POOL_A) + 1 Layer-1 topology-unreachable edge (UNREACHABLE_COL -> USDC on UNREACHABLE_VAULT)
    const eCreditQuoted = makeEdge("c-quoted", fCredit.selector, POOL_A, true);
    const eCreditL1Excl: SqlPriceEdge = {
      ...makeEdge("c-l1-excl", fCredit.selector, UNREACHABLE_VAULT, true),
      tokenIn: UNREACHABLE_COL,
      tokenOut: USDC,
    };

    // Swap family: 25 quoted edges + 1 old unquoted gap edge (96.15% > 95% Gate 2 PASS)
    const swapQuotedEdges = Array.from({ length: 25 }, (_, i) =>
      makeEdge(`s-q-${i}`, fSwap.selector, `0x${(0x3000 + i).toString(16).padStart(40, "0")}`, i === 0),
    );
    const swapOldGapEdge = makeEdge("s-old-gap", fSwap.selector, "0x0000000000000000000000000000000000007777", false);
    const swapDeltaNewEdge = makeEdge("s-delta-new", fSwap.selector, "0x0000000000000000000000000000000000006666", false);

    // Credit Gate 1: 98 covered out of 120, with 20 txs in unwind bucket of UNREACHABLE_VAULT (USDC -> UNREACHABLE_COL).
    // Without Layer-1 objectiveExcludedEdgeIds, valid = 120 -> 98/120 = 81.67% FAIL; with it, valid = 100 -> 98/100 = 98.00% PASS!
    const creditCensus: PhysicalSelectorCensusEntry = {
      ...makeCensus(98, 120, 0),
      crossFamilyCollisionBuckets: {
        [`${UNREACHABLE_VAULT}||*;${UNREACHABLE_VAULT}|~flow|${USDC}>${UNREACHABLE_COL}`]: 20,
      },
    };
    const swapCensus = makeCensus(100, 100, 0);

    const probedBatchHistory: string[][] = [];
    let phase: "initial" | "delta" = "initial";

    const provider: AcceptanceTableProvider = {
      async buildTables(input) {
        mkdirSync(input.layout.edgesDir, { recursive: true });
        mkdirSync(input.layout.pricesDir, { recursive: true });
        writeFileSync(join(input.layout.edgesDir, "sql-live-input.json"), "{}");
        writeFileSync(join(input.layout.edgesDir, "selector-tx-counts.json"), "{}");
        writeFileSync(join(input.layout.pricesDir, "current.bin"), "mock");
        const meta: AcceptanceTableMeta = {
          schemaVersion: 1,
          anchorBlock: input.currentHead,
          anchorBlockHash: `0x${"5".repeat(64)}`,
          updatedAtMs: Date.now(),
          familyDigests: Object.fromEntries(input.families.map((f) => [f.selector, f.semanticDigest])),
          familyDiscoveryHashes: Object.fromEntries(input.families.map((f) => [f.selector, f.discoveryHash])),
          familyPricingHashes: Object.fromEntries(input.families.map((f) => [f.selector, f.pricingHash])),
        };
        writeFileSync(input.layout.priceMetaFile, JSON.stringify(meta, null, 2));
        return makeBundle(true, false, input.layout, input.currentHead, input.families, undefined);
      },
      async loadExistingTables(input) {
        return makeBundle(
          false,
          true,
          input.layout,
          input.meta.anchorBlock,
          input.families,
          phase === "delta" ? new Set([swapDeltaNewEdge.candidateInstanceKey]) : undefined,
        );
      },
    };

    function makeBundle(
      refreshedTables: boolean,
      reusedTables: boolean,
      layout: ReturnType<typeof resolveAcceptanceLayout>,
      anchorBlock: number,
      families: readonly ReturnType<typeof discoverAdaptedSelectorFamilies>[number][],
      deltaNewEdgeIds: ReadonlySet<string> | undefined,
    ): AcceptanceTableBundle {
      const curEdges =
        phase === "delta"
          ? [eCreditQuoted, eCreditL1Excl, ...swapQuotedEdges, swapOldGapEdge, swapDeltaNewEdge]
          : [eCreditQuoted, eCreditL1Excl, ...swapQuotedEdges, swapOldGapEdge];
      const quotedRows = new Map();
      const rowStatusByEdgeId = new Map<string, string>();
      for (const e of curEdges) {
        const pKey =
          e.candidateInstanceKey === eCreditQuoted.candidateInstanceKey
            ? pKeyCredit
            : e.candidateInstanceKey.startsWith("s-q-")
              ? pKeySwap
              : null;
        if (pKey) {
          rowStatusByEdgeId.set(e.candidateInstanceKey, "quoted");
          quotedRows.set(e.candidateInstanceKey, {
            edgeId: e.candidateInstanceKey,
            tokenIn: e.tokenIn,
            tokenOut: e.tokenOut,
            poolKey: e.poolAddress,
            amountIn: 20_000_000_000_000_000n,
            amountOut: 50_000_000n,
            amountSpent: 20_000_000_000_000_000n,
            variantId: sqlSourceTemplateVariantId(pKey),
          });
        } else {
          rowStatusByEdgeId.set(e.candidateInstanceKey, "quote-failed");
        }
      }
      const continuation: OfflineContinuationSnapshot = {
        source: { number: anchorBlock, hash: `0x${"5".repeat(64)}`, generation: anchorBlock },
        maxInputPathHops: 6,
        referenceWethInput: 20_000_000_000_000_000n,
        entryTokens: new Set([WETH]),
        quotedRows,
        rowStatusByEdgeId,
        disabledEdgeIds: new Set(),
        simRejectPools: new Set(),
        startupObservations: new Map(),
      };
      const classifier: OnChainClassifier = {
        async classifyTargets(targets) {
          probedBatchHistory.push(targets.map((t) => t.edge.candidateInstanceKey));
          const m = new Map();
          for (const t of targets) {
            if (t.edge.candidateInstanceKey === swapDeltaNewEdge.candidateInstanceKey) {
              m.set(t.edge.candidateInstanceKey, { kind: "exclude", reason: "zero-executable-output" });
            } else {
              m.set(t.edge.candidateInstanceKey, { kind: "gap", category: "external-call-revert" });
            }
          }
          return m;
        },
      };
      const selectorDefinitions = new Map(families.map((f) => [f.selector, loadFamilyDefinitionFromDisk(f)]));
      return {
        anchorBlock,
        anchorBlockHash: `0x${"5".repeat(64)}`,
        updatedAtMs: Date.now(),
        refreshedTables,
        reusedTables,
        edges: curEdges,
        ...(deltaNewEdgeIds ? { deltaNewEdgeIds } : {}),
        txCountsBySelector: new Map([
          [fCredit.selector, creditCensus],
          [fSwap.selector, swapCensus],
        ]),
        continuation,
        selectorDefinitions,
        programBindings: new SelectorProgramBindingStore({ cacheFile: layout.programBindingsCacheFile }),
        exclusionStore: new QuotedEdgeExclusionStore({ cacheFile: layout.exclusionsCacheFile }),
        classifier,
      };
    }

    const okReplayer: PrefixReplayerFn = async () => ({
      passed: true,
      witnessTxHash: `0x${"a".repeat(63)}1`,
      preStateExactMatch: true,
      postVictimBackrunOk: false,
    });

    // Run 1 (initial build): Layer-1 excluded edge unlocks creditUnwindExcludedTxCount = 20 -> 98.00% PASS!
    const r1 = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 26_500_000,
      tableProvider: provider,
      prefixReplayer: okReplayer,
    });
    assert.equal(r1.receipt.families[fCredit.selector]?.status, "PASS");
    assert.equal(r1.receipt.families[fCredit.selector]?.metrics.creditUnwindExcludedTxCount, 20);
    assert.equal(r1.receipt.families[fCredit.selector]?.metrics.txDiscoveryPct, 98);
    assert.equal(r1.receipt.families[fSwap.selector]?.status, "PASS");
    assert.deepEqual(probedBatchHistory, [["s-old-gap"]]);

    // Run 2 (delta Parquet arrival at same anchor): ONLY `s-delta-new` is probed; `s-old-gap` is NOT re-probed!
    phase = "delta";
    const r2 = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 26_505_000,
      tableProvider: provider,
      prefixReplayer: okReplayer,
    });
    assert.equal(r2.receipt.families[fCredit.selector]?.status, "PASS");
    assert.equal(r2.receipt.families[fSwap.selector]?.status, "PASS");
    assert.deepEqual(probedBatchHistory, [["s-old-gap"], ["s-delta-new"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Acceptance-over-Live runtime unification: retired duplicate builders are absent and LivePricingContinuationStore enforces opt-in cross-identity read", async () => {
  const admissionMod = await import("../live-sql-pricing-admission.js");
  assert.equal("buildLiveSqlEffectiveMidSnapshot" in admissionMod, false);
  assert.equal("createLiveSqlMaterializationSession" in admissionMod, false);

  const runtimeMod = await import("../runtime/live-blockscan-runtime.js");
  assert.equal(typeof runtimeMod.assembleLiveBlockScanRuntime, "function");
  assert.equal(typeof runtimeMod.openStandaloneStageBProbeSession, "function");

  const { LivePricingContinuationStore } = await import("../blockscan-live-continuation.js");
  const dir = mkdtempSync(join(tmpdir(), "cont-cross-id-test-"));
  try {
    const storeDir = join(dir, "continuation");
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const idA = "a".repeat(64);
    const idB = "b".repeat(64);
    const { exportEffectiveMidReplayState } = await import("../blockscan-effective-mid.js");
    const { loadContinuationSnapshotOffline } = await import("../quoted-edge-funnel-gate.js");
    const writer = new LivePricingContinuationStore(storeDir, idA);
    const src = { number: 100, hash: `0x${"1".repeat(64)}`, generation: 100 };
    const testEdge = {
      canonicalEdgeId: "e1",
      instanceKey: "e1",
      adapterId: "fixture",
      target: POOL_A,
      tokenIn: WETH,
      tokenOut: USDC,
      slotKind: "swap",
      edgeKind: "swap",
      leavesStandingPosition: false,
    } as TokenEdge;
    const rawPricing = {
      sourceBlock: src.number,
      sourceBlockHash: src.hash,
      generation: src.generation,
      graph: { edges: [testEdge] },
      coverage: { complete: true, compatible: true, resolvedEdgeKeys: ["e1"] },
      mids: new Map(),
      pricingStateKeyByEdgeKey: new Map([["e1", "e1"]]),
    };
    const snap = await buildEffectiveMids({
      pricing: rawPricing,
      weth: WETH,
      fixedWethInput: 20_000_000_000_000_000n,
      maxInputPathHops: 4,
      gasCostWei: null,
      enumerationSpreadBps: 0,
      concurrency: 1,
      control: {},
      quote: async ({ amountIn }) => ({
        source: src,
        amountIn,
        amountOut: amountIn * 2n,
      }),
    });
    await writer.write({
      version: 1,
      identity: idA,
      pricing: {
        version: 1,
        pricing: { ...rawPricing, effectiveMids: snap },
        raw: rawPricing,
        disabledInstances: [],
        lineage: exportEffectiveMidReplayState(snap),
      },
      startup: { version: 1, rows: [] },
      simRejects: { version: 1, routes: [], pools: [] },
      amounts: { version: 1, headers: [], samples: [] },
    } as never);

    // Production default rejects mismatched identity
    const strictReader = new LivePricingContinuationStore(storeDir, idB);
    await assert.rejects(() => strictReader.read(), /incompatible/);

    // Acceptance opt-in permits cross-identity read while preserving SHA-256 & private permissions
    const crossReader = new LivePricingContinuationStore(storeDir, idB, {
      allowCrossIdentityRead: true,
    });
    const restored = await crossReader.read();
    assert.ok(restored !== null);
    assert.equal(restored.identity, idA);
    assert.equal(restored.pricing.pricing.sourceBlock, src.number);

    // Offline reader extracts both quotedRows and effectiveSnapshot from Live current.bin
    const offline = loadContinuationSnapshotOffline(storeDir, new Map());
    assert.equal(offline.source.number, src.number);
    assert.equal(offline.quotedRows.get("e1")?.amountOut, 40_000_000_000_000_000n);
    assert.ok(offline.effectiveSnapshot !== undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Acceptance isolation negative cases: cache-reuse enforces Ready containment/fail-closed, topology cache never leaks to Live env, and post-warm write errors restore env", async () => {
  const { defaultAcceptanceTableProvider } = await import("./protocol-acceptance-test.js");
  const dir = mkdtempSync(join(tmpdir(), "accept-iso-neg-"));
  const prevTopo = process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE;
  try {
    // 1. [P1 #2] Cache-reuse branch MUST enforce Ready containment and fail-closed on escaping manifest path / bad sha256
    const accRoot = join(dir, "acceptance");
    const outsideDir = join(dir, "outside-live");
    const layout = resolveAcceptanceLayout(accRoot);
    mkdirSync(layout.edgesDir, { recursive: true });
    mkdirSync(layout.pricesDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "fixed-edge-manifest.json"), "{}\n");
    writeFileSync(join(outsideDir, "funding.json"), "{}\n");
    writeFileSync(
      join(layout.edgesDir, "sql-live-input.json"),
      JSON.stringify({
        format: "sql-live-input/v2",
        chainId: 1,
        swaps: {
          manifest: "../../../../outside-live/fixed-edge-manifest.json",
          manifestSha256: "a".repeat(64),
          edgeSha256: "b".repeat(64),
          fromBlock: 100,
          toBlock: 105,
          cutoffHash: "0x" + "1".repeat(64),
          rows: 0,
        },
        funding: {
          path: "../../../../outside-live/funding.json",
          sha256: "c".repeat(64),
        },
      }),
    );
    writeFileSync(join(layout.edgesDir, "selector-tx-counts.json"), "{}\n");

    const dummyMeta: AcceptanceTableMeta = {
      schemaVersion: 1,
      anchorBlock: 105,
      anchorBlockHash: "0x" + "1".repeat(64),
      updatedAtMs: Date.now(),
      familyDigests: {},
    };
    await assert.rejects(
      () =>
        defaultAcceptanceTableProvider.loadExistingTables({
          layout,
          meta: dummyMeta,
          families: [],
          currentHead: 105,
          changedSelectors: [],
          executor: "0x" + "1".repeat(40),
          transactionOrigin: "0x" + "2".repeat(40),
        }),
      /escapes environment ready directory/,
    );

    // Tampered manifestSha256 inside edgesDir must also fail closed (never swallowed by .catch(() => null))
    writeFileSync(
      join(layout.edgesDir, "fixed-edge-manifest.json"),
      JSON.stringify({ format: "ready-fixed-edges/v1", edgeFile: "candidate-instances.ndjson.gz" }),
    );
    writeFileSync(join(layout.edgesDir, "candidate-instances.ndjson.gz"), "");
    writeFileSync(join(layout.edgesDir, "funding.json"), "{}");
    writeFileSync(
      join(layout.edgesDir, "sql-live-input.json"),
      JSON.stringify({
        format: "sql-live-input/v2",
        chainId: 1,
        swaps: {
          manifest: "fixed-edge-manifest.json",
          manifestSha256: "0".repeat(64),
          edgeSha256: "0".repeat(64),
          fromBlock: 100,
          toBlock: 105,
          cutoffHash: "0x" + "1".repeat(64),
          rows: 0,
        },
        funding: {
          path: "funding.json",
          sha256: "0".repeat(64),
        },
      }),
    );
    await assert.rejects(
      () =>
        defaultAcceptanceTableProvider.loadExistingTables({
          layout,
          meta: dummyMeta,
          families: [],
          currentHead: 105,
          changedSelectors: [],
          executor: "0x" + "1".repeat(40),
          transactionOrigin: "0x" + "2".repeat(40),
        }),
    );

    // 2. [P1 #3] Cache-hit Stage B inside runUnifiedProtocolAcceptance pins SEARCHER_SQL_TOPOLOGY_CACHE_FILE
    // strictly inside acceptanceRoot (never inheriting external Live path) and restores it cleanly afterward.
    const liveTopoPath = join(outsideDir, "live-topology-cache.json");
    process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE = liveTopoPath;
    const venuesRoot = join(dir, "venues");
    const accRoot2 = join(dir, "acceptance-stageb");
    const fam = writeSyntheticFamily(venuesRoot, "swapIsoNeg(address,uint256)", {
      enabled: true,
      programIds: ["p1"],
    });
    const famInfo = discoverAdaptedSelectorFamilies(venuesRoot)[0]!;
    let observedTopoInLoad: string | undefined;
    let observedTopoInStageB: string | undefined;
    const expectedAccTopo = join(accRoot2, "tables", "prices", "live-state", "sql-topology-cache.json");
    const mockProvider: AcceptanceTableProvider = {
      async loadExistingTables() {
        throw new Error("unexpected");
      },
      async buildTables(inp) {
        observedTopoInLoad = process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE;
        const edge: SqlPriceEdge = {
          chainId: 1,
          candidateInstanceKey: "e-stageb-1",
          selector: fam.selector,
          poolAddress: POOL_A,
          poolId: null,
          poolNamespace: null,
          tokenIn: WETH,
          tokenOut: USDC,
          tokenInId: null,
          tokenOutId: null,
          observedTxCount: 10,
          lastObservedBlock: inp.currentHead,
          executionParamEvidence: null,
        };
        return {
          anchorBlock: inp.currentHead,
          anchorBlockHash: "0x" + "2".repeat(64),
          updatedAtMs: Date.now(),
          refreshedTables: true,
          reusedTables: false,
          edges: [edge],
          txCountsBySelector: new Map([
            [fam.selector, makeCensus(10, 10)],
          ]),
          continuation: {
            source: { number: inp.currentHead, hash: "0x" + "2".repeat(64), generation: 1 },
            maxInputPathHops: 4,
            referenceWethInput: 20_000_000_000_000_000n,
            entryTokens: new Set([WETH]),
            quotedRows: new Map(),
            startupObservations: new Map(),
            disabledEdgeIds: new Set(),
            simRejectPools: new Set(),
            rowStatusByEdgeId: new Map([["e-stageb-1", "quote-failed"]]),
          },
          selectorDefinitions: new Map([[fam.selector, loadFamilyDefinitionFromDisk(famInfo)]]),
          programBindings: new SelectorProgramBindingStore({ loadStaticFiles: false }),
          exclusionStore: new QuotedEdgeExclusionStore(),
          classifier: {
            async classifyTargets() {
              observedTopoInStageB = process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE;
              return new Map([
                ["e-stageb-1", { kind: "exclude" as const, reason: "shallow-pool-depth" as const, detail: "mock" }],
              ]);
            },
          },
        };
      },
    };
    await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: accRoot2,
      currentHead: 26_500_000,
      tableProvider: mockProvider,
      prefixReplayer: async () => ({
        passed: true,
        witnessTxHash: "0x" + "a".repeat(64),
        preStateExactMatch: true,
        postVictimBackrunOk: false,
      }),
    });
    assert.equal(observedTopoInLoad, expectedAccTopo);
    assert.equal(observedTopoInStageB, expectedAccTopo);
    assert.equal(existsSync(liveTopoPath), false);
    assert.equal(process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE, liveTopoPath);

    // 3. [P2 #4] Structural verification that buildTables and loadExistingTables close warmedLive on post-warm errors
    const accSrc = readFileSync(new URL("./protocol-acceptance-test.ts", import.meta.url), "utf8");
    const closeInCatchMatches = [...accSrc.matchAll(/catch \(err\) \{\s*try \{\s*rpcCtx\?\.destroy\(\);\s*await warmedLive\?\.close\(\)\.catch\(\(\) => \{\}\);\s*\} finally \{\s*restoreTopologyEnv\(\);\s*\}\s*throw err;\s*\}/g)];
    assert.equal(closeInCatchMatches.length, 2, "both loadExistingTables and buildTables must close warmedLive/rpcCtx and restore env on post-warm errors");
  } finally {
    if (prevTopo === undefined) delete process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE;
    else process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE = prevTopo;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Module 1: manifest input fingerprint skips unchanged rebuilds and detects every input/output/env mutation", () => {
  const dir = mkdtempSync(join(tmpdir(), "acc-manifest-fp-"));
  const prevForce = process.env.MEV_ACCEPTANCE_FORCE_MANIFEST_REBUILD;
  try {
    delete process.env.MEV_ACCEPTANCE_FORCE_MANIFEST_REBUILD;
    const writeRel = (rel: string, content: string) => {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    };
    writeRel("package.json", '{"name":"test"}\n');
    writeRel("tsconfig.json", '{"compilerOptions":{}}\n');
    writeRel("src/searcher/build-family-capability-manifest.ts", "export const v = 1;\n");
    writeRel("src/searcher/venues/selector-native/selector-11111111-family/selector-11111111.json", '{"a":1}\n');
    writeRel("src/searcher/venues/custom-dep.ts", "export const dep = 1;\n");
    writeRel(
      "src/searcher/generated/family-capability-shadow.generated.json",
      JSON.stringify({
        complete: true,
        exact: [
          {
            identity: { semanticDependencies: ["src/searcher/venues/custom-dep.ts"] },
            entryRoots: [{ sourceFile: "src/searcher/venues/custom-dep.ts" }],
          },
        ],
        legacy: [],
      }),
    );
    writeRel("src/searcher/generated/production-family-entries.generated.ts", "export const entries = [];\n");

    const fpFile = join(dir, "state", "manifest-input-fingerprint.json");
    assert.equal(shouldRebuildFamilyCapabilityManifest(dir, fpFile), true, "missing fingerprint requires rebuild");

    const saved = saveFamilyCapabilityManifestFingerprint(dir, fpFile);
    assert(saved !== null && saved.fileCount >= 5);
    assert.equal(shouldRebuildFamilyCapabilityManifest(dir, fpFile), false, "unchanged inputs skip rebuild");

    // 1. Force env override always forces rebuild
    process.env.MEV_ACCEPTANCE_FORCE_MANIFEST_REBUILD = "1";
    assert.equal(shouldRebuildFamilyCapabilityManifest(dir, fpFile), true);
    delete process.env.MEV_ACCEPTANCE_FORCE_MANIFEST_REBUILD;
    assert.equal(shouldRebuildFamilyCapabilityManifest(dir, fpFile), false);

    // 2. Editing a tracked semanticDependency triggers rebuild
    writeRel("src/searcher/venues/custom-dep.ts", "export const dep = 2;\n");
    assert.equal(shouldRebuildFamilyCapabilityManifest(dir, fpFile), true);
    assert(saveFamilyCapabilityManifestFingerprint(dir, fpFile) !== null);
    assert.equal(shouldRebuildFamilyCapabilityManifest(dir, fpFile), false);

    // 3. Adding a new file under selector-native triggers rebuild
    writeRel("src/searcher/venues/selector-native/selector-22222222-family/selector-22222222.json", '{"b":2}\n');
    assert.equal(shouldRebuildFamilyCapabilityManifest(dir, fpFile), true);
    assert(saveFamilyCapabilityManifestFingerprint(dir, fpFile) !== null);
    assert.equal(shouldRebuildFamilyCapabilityManifest(dir, fpFile), false);

    // 4. Mutating generated output triggers rebuild
    writeRel("src/searcher/generated/production-family-entries.generated.ts", "export const entries = [1];\n");
    assert.equal(shouldRebuildFamilyCapabilityManifest(dir, fpFile), true);
    assert(saveFamilyCapabilityManifestFingerprint(dir, fpFile) !== null);
    assert.equal(shouldRebuildFamilyCapabilityManifest(dir, fpFile), false);

    // 5. Deleting a tracked semanticDependency returns null fingerprint and forces rebuild
    rmSync(join(dir, "src/searcher/venues/custom-dep.ts"));
    assert.equal(computeFamilyCapabilityManifestInputFingerprint(dir), null);
    assert.equal(shouldRebuildFamilyCapabilityManifest(dir, fpFile), true);
  } finally {
    if (prevForce === undefined) delete process.env.MEV_ACCEPTANCE_FORCE_MANIFEST_REBUILD;
    else process.env.MEV_ACCEPTANCE_FORCE_MANIFEST_REBUILD = prevForce;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Module 2: loadUpstreamWitnessMap caches witness-index.ndjson.gz and touched.json / single-file v2 families propagate through unified computeFamilyBundleSha256", async () => {
  const { computeFamilyBundleSha256 } = await import("../protocol-acceptance-guard-core.mjs");
  const { computeSelectorIncrementalFingerprints } = await import("../sql-incremental-merge.js");
  const dir = mkdtempSync(join(tmpdir(), "acc-mod2-"));
  try {
    const upstreamDir = join(dir, "upstream");
    mkdirSync(upstreamDir, { recursive: true });
    const edgesPath = join(upstreamDir, "edges.json");
    const witnessIdxPath = join(upstreamDir, "witness-index.ndjson.gz");

    writeFileSync(
      edgesPath,
      JSON.stringify([
        {
          selector: SEL_1,
          poolAddress: POOL_A,
          poolId: null,
          tokenIn: WETH,
          tokenOut: USDC,
          example: {
            txHash: "0x" + "1".repeat(64),
            callPath: "0.1",
            amountPayerInRaw: "1000",
            amountReceivedOutRaw: "2000",
            amountPoolOutRaw: "2000",
          },
        },
        {
          selector: SEL_1,
          poolAddress: POOL_B,
          poolId: null,
          tokenIn: WETH,
          tokenOut: USDC,
          example: null,
        },
      ]),
    );

    const expectedKey = `${SEL_1}|${POOL_A}||${WETH}|${USDC}`;
    const first = await loadUpstreamWitnessMap(dir);
    assert.equal(first.size, 1);
    assert.equal(first.get(expectedKey)?.txHash, "0x" + "1".repeat(64));
    assert.equal(first.get(expectedKey)?.amountReceivedOutRaw, "2000");
    assert.equal(existsSync(witnessIdxPath), true, "witness-index.ndjson.gz written on first load");
    const lines = gunzipSync(readFileSync(witnessIdxPath)).toString("utf8").trim().split("\n");
    assert.equal(lines.length, 2, "header + 1 witness entry");

    // Second call uses valid cache identically
    const second = await loadUpstreamWitnessMap(dir);
    assert.deepEqual([...second.entries()], [...first.entries()]);

    // Mutating edges.json invalidates cache and refreshes index
    writeFileSync(
      edgesPath,
      JSON.stringify([
        {
          selector: SEL_1,
          poolAddress: POOL_A,
          poolId: null,
          tokenIn: WETH,
          tokenOut: USDC,
          example: {
            txHash: "0x" + "2".repeat(64),
            callPath: "0.2",
            amountPayerInRaw: "3000",
            amountReceivedOutRaw: "4000",
          },
        },
      ]),
    );
    const future = new Date(Date.now() + 5_000);
    utimesSync(edgesPath, future, future);
    const third = await loadUpstreamWitnessMap(dir);
    assert.equal(third.get(expectedKey)?.txHash, "0x" + "2".repeat(64));
    assert.equal(third.get(expectedKey)?.callPath, "0.2");

    // Unified computeFamilyBundleSha256 covers single-file v2 families (no programs/ dir) AND touched.json across all 3 callers.
    const fakeRepo = join(dir, "repo");
    const venuesDir = join(fakeRepo, "listener/src/searcher/venues/selector-native");
    const singleV2Dir = join(venuesDir, "selector-04e45aaf-family");
    mkdirSync(singleV2Dir, { recursive: true });
    writeFileSync(
      join(singleV2Dir, "selector-04e45aaf.json"),
      JSON.stringify({ format: "selector-family/v2", selector: "0x04e45aaf", domain: "swap", activation: { enabled: true, envKey: "ENV_04E45AAF" } }),
    );
    writeFileSync(join(singleV2Dir, "touched.json"), '{"format":"selector-touched/v1","probes":[]}\n');
    const b0 = computeFamilyBundleSha256("0x04e45aaf", venuesDir);
    assert.equal(computeFamilySemanticDigest(singleV2Dir), b0);
    const p0 = computeFamilyPricingHash(singleV2Dir);
    const mockDef = { selector: "0x04e45aaf", signature: "function exactInputSingle(address)", domain: "swap", programs: [] } as any;
    const fp0 = computeSelectorIncrementalFingerprints([mockDef], fakeRepo).get("0x04e45aaf")!;

    // Mutating touched.json invalidates bundle hash, pricingHash, semanticDigest, AND incremental ledger discoverySha256!
    writeFileSync(join(singleV2Dir, "touched.json"), '{"format":"selector-touched/v1","probes":[{"id":"p1"}]}\n');
    const b1 = computeFamilyBundleSha256("0x04e45aaf", venuesDir);
    assert.notEqual(b1, b0);
    assert.equal(computeFamilySemanticDigest(singleV2Dir), b1);
    assert.notEqual(computeFamilyPricingHash(singleV2Dir), p0);
    const fp1 = computeSelectorIncrementalFingerprints([mockDef], fakeRepo).get("0x04e45aaf")!;
    assert.notEqual(fp1.discoverySha256, fp0.discoverySha256);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Module 4: edge-level delta Gate 2 funnel skips subsets, probes only newly unquoted, and auto-rescues conservative <85% via full re-probe", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acc-mod4-delta-"));
  try {
    const venuesRoot = join(dir, "venues");
    const accRoot = join(dir, "acceptance");
    const fam = writeSyntheticFamily(venuesRoot, "swapDelta(address,uint256)", {
      enabled: true,
      programIds: ["p1"],
    });
    const famInfo = discoverAdaptedSelectorFamilies(venuesRoot)[0]!;
    const famDef = loadFamilyDefinitionFromDisk(famInfo);
    const anchorBlock = 26_579_729;
    const anchorHash = "0x" + "9".repeat(64);
    const allEdgeIds = Array.from({ length: 10 }, (_, i) => `e-delta-${i}`);
    const makeEdges = (): SqlPriceEdge[] =>
      allEdgeIds.map((id, i) => ({
        chainId: 1,
        candidateInstanceKey: id,
        selector: fam.selector,
        poolAddress: `0x${(0x3000 + i).toString(16).padStart(40, "0")}`,
        poolId: null,
        poolNamespace: null,
        tokenIn: WETH,
        tokenOut: USDC,
        tokenInId: null,
        tokenOutId: null,
        observedTxCount: 10,
        lastObservedBlock: anchorBlock,
        executionParamEvidence: null,
      }));

    let activeQuotedIds = new Set<string>(allEdgeIds.slice(0, 8)); // 8 quoted, 2 unquoted (8, 9)
    let reuseMode = false;
    let classifyBatches: string[][] = [];

    const makeBundle = (reused: boolean): AcceptanceTableBundle => {
      const quotedRows = new Map<string, { readonly amountIn: bigint; readonly amountOut: bigint; readonly effectiveMid: number }>();
      const rowStatusByEdgeId = new Map<string, string>();
      for (const id of allEdgeIds) {
        if (activeQuotedIds.has(id)) {
          quotedRows.set(id, { amountIn: 1000n, amountOut: 2000n, effectiveMid: 2 });
          rowStatusByEdgeId.set(id, "quoted");
        } else {
          rowStatusByEdgeId.set(id, "quote-failed");
        }
      }
      return {
        anchorBlock,
        anchorBlockHash: anchorHash,
        updatedAtMs: Date.now(),
        refreshedTables: !reused,
        reusedTables: reused,
        edges: makeEdges(),
        txCountsBySelector: new Map([[fam.selector, makeCensus(10, 10)]]),
        continuation: {
          source: { number: anchorBlock, hash: anchorHash, generation: 1 },
          maxInputPathHops: 4,
          referenceWethInput: 20_000_000_000_000_000n,
          entryTokens: new Set([WETH]),
          quotedRows,
          startupObservations: new Map(),
          disabledEdgeIds: new Set(),
          simRejectPools: new Set(),
          rowStatusByEdgeId,
        },
        selectorDefinitions: new Map([[fam.selector, famDef]]),
        programBindings: new SelectorProgramBindingStore({ loadStaticFiles: false }),
        exclusionStore: new QuotedEdgeExclusionStore(),
        classifier: {
          async classifyTargets(targets) {
            const ids = targets.map((t) => t.edge.candidateInstanceKey).sort();
            classifyBatches.push(ids);
            return new Map(
              ids.map((id) => [
                id,
                { kind: "exclude" as const, reason: "shallow-pool-depth" as const, detail: "mock-shallow" },
              ]),
            );
          },
        },
      };
    };

    const provider: AcceptanceTableProvider = {
      async loadExistingTables() {
        return makeBundle(true);
      },
      async buildTables() {
        return makeBundle(reuseMode);
      },
    };
    const replayer: PrefixReplayerFn = async () => ({
      passed: true,
      witnessTxHash: "0x" + "b".repeat(64),
      preStateExactMatch: true,
      postVictimBackrunOk: false,
    });

    // Run 1: full baseline build (probes e-delta-8 & e-delta-9 -> excluded -> 8/8 = 100% PASS)
    const r1 = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: accRoot,
      currentHead: anchorBlock,
      tableProvider: provider,
      prefixReplayer: replayer,
    });
    assert.equal(r1.receipt.families[fam.selector]!.status, "PASS");
    assert.deepEqual(classifyBatches, [["e-delta-8", "e-delta-9"]]);
    assert.equal(existsSync(join(accRoot, "tables", "prices", "funnel-baseline-state.json.gz")), true);

    // Run 2a: subset unquoted (e-delta-8 recovered to quoted, only old gap e-delta-9 remains) -> 0 probes!
    reuseMode = true;
    classifyBatches = [];
    activeQuotedIds = new Set(allEdgeIds.slice(0, 9));
    const r2a = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: accRoot,
      currentHead: anchorBlock,
      tableProvider: provider,
      prefixReplayer: replayer,
    });
    assert.equal(r2a.receipt.families[fam.selector]!.status, "PASS");
    assert.deepEqual(classifyBatches, [], "subset unquoted skips classifier completely (0 RPC)");

    // Run 2b: 1 newly unquoted edge (e-delta-7) while 8 stay quoted and 1 old gap (e-delta-9) stays unquoted:
    // conservative 8 / (8 + 1 old gap) = 88.89% >= 85% -> probes ONLY newly unquoted e-delta-7!
    classifyBatches = [];
    activeQuotedIds = new Set([...allEdgeIds.slice(0, 7), "e-delta-8"]);
    const r2b = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: accRoot,
      currentHead: anchorBlock,
      tableProvider: provider,
      prefixReplayer: replayer,
    });
    assert.equal(r2b.receipt.families[fam.selector]!.status, "PASS");
    assert.deepEqual(classifyBatches, [["e-delta-7"]], "delta mode probes ONLY newly unquoted edge");

    // Run 2c: conservative accounting dips <85% (6 quoted + 2 old gaps [e-delta-7, e-delta-9] + 2 newly unquoted [e-delta-5, e-delta-6])
    // Delta probes [e-delta-5, e-delta-6] -> excluded -> conservative 6/(6+2) = 75% < 85% -> automatic full family re-probe rescues 6/6 = 100% PASS!
    classifyBatches = [];
    activeQuotedIds = new Set([...allEdgeIds.slice(0, 5), "e-delta-8"]);
    const r2c = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: accRoot,
      currentHead: anchorBlock,
      tableProvider: provider,
      prefixReplayer: replayer,
    });
    assert.equal(r2c.receipt.families[fam.selector]!.status, "PASS", "zero false FAIL: fallback full re-probe rescues PASS");
    assert.equal(r2c.receipt.families[fam.selector]!.metrics.effectiveQuotedPct, 100);
    assert.deepEqual(classifyBatches, [
      ["e-delta-5", "e-delta-6"],
      ["e-delta-7", "e-delta-9"],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Module 6: tryZeroAnvil5AReplay verifies txIndex=0 & disjoint txIndex>0 with zero Anvil and falls back on conflict/mismatch/credit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acc-mod6-fast5a-"));
  const prevDisable = process.env.MEV_ACCEPTANCE_DISABLE_ZERO_ANVIL_5A;
  try {
    delete process.env.MEV_ACCEPTANCE_DISABLE_ZERO_ANVIL_5A;
    const hookAddr = "0x000000000000000000000000000000000000cafe";
    const edge: SqlPriceEdge = {
      chainId: 1,
      candidateInstanceKey: "e-fast5a",
      selector: SEL_1,
      poolAddress: POOL_A,
      poolId: null,
      poolNamespace: null,
      tokenIn: "0x0000000000000000000000000000000000000000", // native ETH in to avoid storage slot discovery
      tokenOut: USDC,
      tokenInId: null,
      tokenOutId: null,
      hookData: "0x" + "0".repeat(24) + hookAddr.slice(2),
      observedTxCount: 5,
      lastObservedBlock: 26579700,
    };

    const watched = extractWatchedAddressesForFast5A(edge);
    assert.equal(watched.has(POOL_A), true);
    assert.equal(watched.has(USDC), true);
    assert.equal(watched.has(hookAddr), true);
    assert.equal(watched.has("0x0000000000000000000000000000000000000000"), false);

    assert.equal(priorBlockReceiptsTouchWatchedAddresses([], 0, watched), false);
    assert.equal(
      priorBlockReceiptsTouchWatchedAddresses(
        [
          { transactionIndex: "0x0", to: POOL_B, logs: [{ address: POOL_B }] },
          { transactionIndex: "0x1", to: POOL_B, logs: [] },
        ],
        2,
        watched,
      ),
      false,
    );
    assert.equal(
      priorBlockReceiptsTouchWatchedAddresses(
        [
          { transactionIndex: "0x0", to: POOL_B, logs: [{ address: hookAddr }] },
          { transactionIndex: "0x1", to: POOL_B, logs: [] },
        ],
        2,
        watched,
      ),
      true,
      "prior receipt touching hookData address forces Anvil fallback",
    );
    assert.equal(
      priorBlockReceiptsTouchWatchedAddresses(
        [{ transactionIndex: "0x0", to: POOL_B, logs: [] }],
        2,
        watched,
      ),
      true,
      "incomplete blockReceipts forces Anvil fallback",
    );

    // Load a real compilable execution program spec for compileSqlTrialLegs
    const venuesRoot = join(dir, "venues");
    const fam = writeSyntheticFamily(venuesRoot, SIG_1, {
      enabled: true,
      programIds: ["p1"],
    });
    const famDir = join(venuesRoot, `selector-${fam.selector.slice(2)}-family`);
    const fastProg = {
      type: "execution",
      resourceValues: { inputs: ["sqlEdge"] },
      routes: {
        directions: [
          {
            id: "wrap",
            enabled: true,
            tokenIn: "$descriptor.tokenIn",
            tokenOut: "$descriptor.tokenOut",
            taxonomy: { slotKind: "protocol", protocolAction: "wrap" },
          },
        ],
        resource: { target: "$descriptor.target" },
      },
      execution: {
        version: 2,
        requireCanonicalSource: true,
        settlement: { directOutput: false },
        protectedAddresses: ["$target", "$route.tokenOut"],
        steps: [
          {
            id: "deposit",
            call: {
              target: "$target",
              signature: "function swap(uint256,uint256) payable",
              value: { runtime: "amountIn" },
              args: [{ runtime: "amountIn" }, 0],
            },
          },
        ],
        effects: [
          { kind: "debit", token: "$route.tokenIn", account: "$executor", equals: { runtime: "amountIn" } },
          { kind: "credit", token: "$route.tokenOut", account: "$executor", minimum: "$minAmountOut" },
        ],
      },
      refreshPolicy: "on-touch",
      sourceRefreshPolicy: "on-touch",
      projection: {
        descriptor: {
          allowNativeToken: true,
          tokenIn: { op: "address", args: ["$sqlEdge.tokenIn"] },
          tokenOut: { op: "address", args: ["$sqlEdge.tokenOut"] },
        },
      },
    };
    const defFile = join(famDir, `selector-${fam.selector.slice(2)}.json`);
    const defJson = JSON.parse(readFileSync(defFile, "utf8")) as Record<string, any>;
    defJson.domain = "protocol";
    defJson.programs = [fastProg];
    writeFileSync(defFile, JSON.stringify(defJson, null, 2) + "\n");
    const famInfo = discoverAdaptedSelectorFamilies(venuesRoot)[0]!;
    const famDef = loadFamilyDefinitionFromDisk(famInfo);
    const progEntry = selectExecutionPrograms(famDef)[0]!;

    const txHash = "0x" + "c".repeat(64);
    const parentHash = "0x" + "d".repeat(64);
    const baseWitnessInput = {
      family: famInfo,
      definition: famDef,
      programEntry: progEntry,
      edge,
      witnessTxHashes: [txHash],
      witnessExample: {
        txHash,
        blockNumber: 26579700,
        amountPayerInRaw: "1000000000000000",
        amountReceivedOutRaw: "5000000",
      },
      executor: "0x000000000000000000000000000000000000e100",
      transactionOrigin: "0x000000000000000000000000000000000000e200",
    };

    const makeRpcSend = (simOut: bigint, blockReceipts: any[]) => async (method: string) => {
      if (method === "eth_getBlockReceipts") return blockReceipts;
      if (method === "eth_simulateV1") {
        return [
          {
            calls: [
              { status: "0x1", returnData: toBeHex(0n, 32) },
              { status: "0x1", returnData: "0x" },
              { status: "0x1", returnData: toBeHex(simOut, 32) },
            ],
          },
        ];
      }
      throw new Error(`unexpected rpc method ${method}`);
    };
    const fakeTx = async () => ({
      hash: txHash,
      from: "0x000000000000000000000000000000000000e300",
      to: POOL_A,
      data: "0x",
      value: 0n,
      nonce: 1,
      blockNumber: 26579700,
      blockHash: "0x" + "e".repeat(64),
    });
    const makeFakeReceipt = (index: number) => async () => ({
      status: 1,
      blockNumber: 26579700,
      blockHash: "0x" + "e".repeat(64),
      index,
      logs: [],
    });
    const fakeBlock = async () => ({
      parentHash,
      timestamp: "0x67000000",
      gasLimit: "0x1c9c380",
      baseFeePerGas: "0x3b9aca00",
    });

    // 1. txIndex === 0 -> passes directly without calling eth_getBlockReceipts
    const resTx0 = await tryZeroAnvil5AReplay({
      witnessInput: baseWitnessInput,
      txHash,
      rpc: {} as any,
      botCode: { code: "0x6000" },
      fetchTx: fakeTx,
      fetchReceipt: makeFakeReceipt(0),
      fetchBlockByNumber: fakeBlock,
      resolveIdentity: async () => undefined,
      rpcSend: makeRpcSend(5_000_000n, []),
    });
    assert.deepEqual(resTx0, {
      passed: true,
      witnessTxHash: txHash,
      preStateExactMatch: true,
      postVictimBackrunOk: false,
    });

    // 2. txIndex === 2 with disjoint prior receipts & exact 0n diff -> passes
    const resTx2 = await tryZeroAnvil5AReplay({
      witnessInput: baseWitnessInput,
      txHash,
      rpc: {} as any,
      botCode: { code: "0x6000" },
      fetchTx: fakeTx,
      fetchReceipt: makeFakeReceipt(2),
      fetchBlockByNumber: fakeBlock,
      resolveIdentity: async () => undefined,
      rpcSend: makeRpcSend(5_000_000n, [
        { transactionIndex: "0x0", to: POOL_B, logs: [] },
        { transactionIndex: "0x1", to: POOL_B, logs: [{ address: POOL_B }] },
      ]),
    });
    assert.equal(resTx2?.passed, true);
    assert.equal(resTx2?.preStateExactMatch, true);

    // 3. txIndex === 2 when prior receipt touches pool -> returns null (Anvil fallback)
    const resConflict = await tryZeroAnvil5AReplay({
      witnessInput: baseWitnessInput,
      txHash,
      rpc: {} as any,
      botCode: { code: "0x6000" },
      fetchTx: fakeTx,
      fetchReceipt: makeFakeReceipt(2),
      fetchBlockByNumber: fakeBlock,
      resolveIdentity: async () => undefined,
      rpcSend: makeRpcSend(5_000_000n, [
        { transactionIndex: "0x0", to: POOL_A, logs: [] },
        { transactionIndex: "0x1", to: POOL_B, logs: [] },
      ]),
    });
    assert.equal(resConflict, null);

    // 4. txIndex === 2 with 1 wei mismatch -> returns null (strict diff5A === 0n)
    const resDiff = await tryZeroAnvil5AReplay({
      witnessInput: baseWitnessInput,
      txHash,
      rpc: {} as any,
      botCode: { code: "0x6000" },
      fetchTx: fakeTx,
      fetchReceipt: makeFakeReceipt(2),
      fetchBlockByNumber: fakeBlock,
      resolveIdentity: async () => undefined,
      rpcSend: makeRpcSend(5_000_001n, [
        { transactionIndex: "0x0", to: POOL_B, logs: [] },
        { transactionIndex: "0x1", to: POOL_B, logs: [] },
      ]),
    });
    assert.equal(resDiff, null);

    // 5. Credit family -> returns null
    const resCredit = await tryZeroAnvil5AReplay({
      witnessInput: { ...baseWitnessInput, family: { ...famInfo, domain: "credit" } },
      txHash,
      rpc: {} as any,
      botCode: { code: "0x6000" },
      fetchTx: fakeTx,
      fetchReceipt: makeFakeReceipt(0),
      fetchBlockByNumber: fakeBlock,
      resolveIdentity: async () => undefined,
      rpcSend: makeRpcSend(5_000_000n, []),
    });
    assert.equal(resCredit, null);

    // 6. Kill switch MEV_ACCEPTANCE_DISABLE_ZERO_ANVIL_5A=1 -> returns null
    process.env.MEV_ACCEPTANCE_DISABLE_ZERO_ANVIL_5A = "1";
    const resDisabled = await tryZeroAnvil5AReplay({
      witnessInput: baseWitnessInput,
      txHash,
      rpc: {} as any,
      botCode: { code: "0x6000" },
      fetchTx: fakeTx,
      fetchReceipt: makeFakeReceipt(0),
      fetchBlockByNumber: fakeBlock,
      resolveIdentity: async () => undefined,
      rpcSend: makeRpcSend(5_000_000n, []),
    });
    assert.equal(resDisabled, null);
  } finally {
    if (prevDisable === undefined) delete process.env.MEV_ACCEPTANCE_DISABLE_ZERO_ANVIL_5A;
    else process.env.MEV_ACCEPTANCE_DISABLE_ZERO_ANVIL_5A = prevDisable;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate 1 Rule 1 rejects non-credit nested wrapper masking when txDiscoveryPct >= 85% but fullyCoveredTxCount < 85% (without breaking credit families)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mev-accept-gate1-nested-"));
  try {
    const venuesRoot = join(dir, "venues");
    const acceptanceFailRoot = join(dir, "acceptance-fail");
    const acceptancePassRoot = join(dir, "acceptance-pass");
    const fSwap = writeSyntheticFamily(venuesRoot, SIG_1, { enabled: true, programIds: ["p0"] });

    // Also include a real credit family whose partial multi-call coverage (<85% fullPct, >=85% txPct) remains valid
    const realVenuesRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../venues/selector-native");
    const famCreditDir = join(venuesRoot, "selector-032d2276-family");
    mkdirSync(famCreditDir, { recursive: true });
    for (const f of ["selector-032d2276.json", "edge-discovery.json", "discover.mjs"]) {
      writeFileSync(join(famCreditDir, f), readFileSync(join(realVenuesRoot, "selector-032d2276-family", f)));
    }
    const fCredit = discoverAdaptedSelectorFamilies(venuesRoot).find((f) => f.selector === "0x032d2276")!;
    const pKeyCredit = selectExecutionPrograms(loadFamilyDefinitionFromDisk(fCredit))[0]!.programKey;
    const pKeySwap = fSwap.programKeysById.get("p0")!;

    const edges = [
      makeEdge("e-swap", fSwap.selector, POOL_A),
      makeEdge("e-credit", fCredit.selector, POOL_B),
    ];
    const quoted = new Map([
      ["e-swap", pKeySwap],
      ["e-credit", pKeyCredit],
    ]);
    const okReplayer: PrefixReplayerFn = async () => ({
      passed: true,
      witnessTxHash: `0x${"7".repeat(64)}`,
      preStateExactMatch: true,
      postVictimBackrunOk: false,
    });

    const failTxCounts = new Map<string, PhysicalSelectorCensusEntry>([
      [
        fSwap.selector,
        {
          ...makeCensus(97, 100),
          rawFullyCoveredTxCount: 47,
          fullyCoveredTxCount: 47,
        },
      ],
      [
        fCredit.selector,
        {
          ...makeCensus(98, 100),
          rawFullyCoveredTxCount: 82,
          fullyCoveredTxCount: 82,
        },
      ],
    ]);
    const failRes = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: acceptanceFailRoot,
      currentHead: 22_000_000,
      tableProvider: buildMockProvider({ anchorBlock: 22_000_000, edges, quotedProgramKeyByEdgeId: quoted, txCountsBySelector: failTxCounts }),
      prefixReplayer: okReplayer,
    });
    assert.equal(failRes.receipt.families[fSwap.selector]?.status, "FAIL");
    assert.ok(
      failRes.receipt.families[fSwap.selector]?.failureReasons.some((r) => r.includes("full-call Tx discovery coverage 47.00% < 85.00%")),
      `expected full-call masking failure, got: ${failRes.receipt.families[fSwap.selector]?.failureReasons.join("; ")}`,
    );
    assert.equal(failRes.receipt.families[fCredit.selector]?.status, "PASS");

    const passTxCounts = new Map<string, PhysicalSelectorCensusEntry>([
      [
        fSwap.selector,
        {
          ...makeCensus(97, 100),
          rawFullyCoveredTxCount: 86,
          fullyCoveredTxCount: 86,
        },
      ],
      failTxCounts.get(fCredit.selector) ? [fCredit.selector, failTxCounts.get(fCredit.selector)!] : [fCredit.selector, makeCensus(98, 100)],
    ]);
    const passRes = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: acceptancePassRoot,
      currentHead: 22_000_000,
      tableProvider: buildMockProvider({ anchorBlock: 22_000_000, edges, quotedProgramKeyByEdgeId: quoted, txCountsBySelector: passTxCounts }),
      prefixReplayer: okReplayer,
    });
    assert.equal(passRes.receipt.families[fSwap.selector]?.status, "PASS");
    assert.equal(passRes.receipt.families[fCredit.selector]?.status, "PASS");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Claim family enters unified acceptance receipt & launch gate without bypass (4-file unified format)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proto-accept-claim-gate-"));
  const venuesRoot = join(dir, "venues");
  const acceptanceRoot = join(dir, "acceptance");
  try {
    const fSwap = writeSyntheticFamily(venuesRoot, "function swap(uint256,uint256,address,bytes)", {
      enabled: true,
      programIds: ["prog-a"],
    });
    const realClaimDir = fileURLToPath(
      new URL("../venues/selector-native/selector-bc25cf77-family/", import.meta.url),
    );
    const claimDir = join(venuesRoot, "selector-bc25cf77-family");
    mkdirSync(join(claimDir, "programs"), { recursive: true });
    for (const rel of [
      "selector-bc25cf77.json",
      "execution.source.json",
      "identity.source.json",
      "edge-discovery.json",
      "programs/v2-skim.program.json",
    ]) {
      writeFileSync(join(claimDir, rel), readFileSync(join(realClaimDir, rel)));
    }

    const pKeySwap = fSwap.programKeysById.get("prog-a")!;
    const edges = [
      makeEdge("e-v2-1", "0x022c0d9f", "0x0000000000000000000000000000000000001001"),
      makeEdge("e-v2-2", "0x022c0d9f", "0x0000000000000000000000000000000000001002"),
    ];
    const quoted = new Map([
      ["e-v2-1", pKeySwap],
      ["e-v2-2", pKeySwap],
    ]);
    const txCounts = new Map<string, PhysicalSelectorCensusEntry>([
      ["0x022c0d9f", makeCensus(100, 100)],
    ]);
    const okReplayer: PrefixReplayerFn = async () => ({
      passed: true,
      witnessTxHash: `0x${"8".repeat(64)}`,
      preStateExactMatch: true,
      postVictimBackrunOk: true,
    });

    const claimPair1 = "0x0000000000000000000000000000000000001001";
    const claimPair2 = "0x0000000000000000000000000000000000001002";
    const tok0 = "0x000000000000000000000000000000000000aaaa";
    const tok1 = "0x000000000000000000000000000000000000bbbb";
    const mkClaimInst = (target: string, tokenOut: string): ClaimInstanceRow => ({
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
      target,
      poolNamespace: null,
      poolId: null,
      tokenOut,
      observations: 2,
      witnesses: [
        {
          blockNumber: 21_999_990,
          blockHash: `0x${"5".repeat(64)}`,
          txHash: `0x${"7".repeat(64)}`,
          transactionIndex: 3,
          traceAddress: "0",
          calldata: "0xbc25cf77" + "0".repeat(24) + "dead".repeat(10),
          recipient: "0x" + "dead".repeat(10),
          amountOutRaw: "5000",
          netClaimRaw: "5000",
          prepaidInRaw: "0",
        },
      ],
    });
    const claimInstances = [mkClaimInst(claimPair1, tok0), mkClaimInst(claimPair2, tok1)];
    const layout = resolveAcceptanceLayout(acceptanceRoot);
    const writtenClaims = await writeClaimInstancesAndManifest({
      outDir: layout.edgesDir,
      instances: claimInstances,
      fromBlock: 21_999_000,
      toBlock: 22_000_000,
      cutoffHash: `0x${"c".repeat(64)}`,
      selectors: ["0xbc25cf77"],
      claimCensus: {
        "0xbc25cf77": {
          censusSchemaVersion: 2,
          selectorTxCount: 120,
          coveredTxCount: 95,
          rawFullyCoveredTxCount: 95,
          fullyCoveredTxCount: 95,
          classifiedExcludedTxCount: 20,
          selectorCallCount: 120,
          preDedupDiscoveredCallCount: 95,
          classifiedExcludedCallCount: 20,
          classifiedExcludedByReason: { "zero-value-movement": 20 },
          uncoveredTargets: [],
        },
      },
    });

    const pairIface = new Interface([
      "function token0() view returns (address)",
      "function token1() view returns (address)",
      "function getReserves() view returns (uint112,uint112,uint32)",
    ]);
    const balIface = new Interface(["function balanceOf(address) view returns (uint256)"]);

    const res = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_000,
      tableProvider: buildMockProvider({
        anchorBlock: 22_000_000,
        edges,
        quotedProgramKeyByEdgeId: quoted,
        txCountsBySelector: txCounts,
      }),
      prefixReplayer: okReplayer,
      claimGate2Transport: {
        async getCodeAtSource({ addresses }) {
          return new Map(addresses.map((a) => [a.toLowerCase(), "0x6001600155"]));
        },
        async batchEthCallAtSource({ calls, source }) {
          const prov = { kind: "revm-strict", fingerprint: "test-claim-gate2" };
          return calls.map((c) => {
            const sel = c.data.slice(0, 10).toLowerCase();
            if (sel === pairIface.getFunction("token0")!.selector.toLowerCase()) {
              return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: pairIface.encodeFunctionResult("token0", [tok0]) };
            }
            if (sel === pairIface.getFunction("token1")!.selector.toLowerCase()) {
              return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: pairIface.encodeFunctionResult("token1", [tok1]) };
            }
            if (sel === pairIface.getFunction("getReserves")!.selector.toLowerCase()) {
              return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: pairIface.encodeFunctionResult("getReserves", [1000n, 2000n, 1]) };
            }
            if (sel === balIface.getFunction("balanceOf")!.selector.toLowerCase()) {
              return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: balIface.encodeFunctionResult("balanceOf", [1000n]) };
            }
            return { id: c.id, ok: false as const, source, failure: "rpc" as const };
          });
        },
      },
      claimGate3Replay: async () => ({
        ok: true,
        mode: "5B",
        naturalSurplus: 5000n,
        actualClaimed: 5000n,
      }),
      claimTraceCall: async () => [],
      claimProbeObservability: async () => ({ observable: true, nonErc20LogCount: 1 }),
    });

    const claimRec = res.receipt.families["0xbc25cf77"];
    assert.ok(claimRec, "0xbc25cf77 claim family must receive an acceptance record");
    assert.equal(claimRec.status, "PASS");
    assert.equal(claimRec.metrics.claimAcceptanceSchemaVersion, CLAIM_ACCEPTANCE_SCHEMA_VERSION);
    assert.equal(claimRec.metrics.txDiscoveryPct, 95);
    assert.equal(claimRec.metrics.fullTxDiscoveryPct, 95);
    assert.equal(claimRec.metrics.effectiveQuotedPct, 100);
    assert.equal(claimRec.metrics.refreshCompletenessOk, true);
    assert.equal(claimRec.metrics.allProgramsVerified, true);
    assert.equal(claimRec.metrics.discoveredEdges, 2, "must count independent claim-instances rows");
    assert.equal(claimRec.programs.length, 1);
    assert.equal(claimRec.programs[0]?.programId, "v2-skim");
    assert.equal(claimRec.semanticDigest, computeFamilySemanticDigest(claimDir));
    assert.equal(res.receipt.claimBindings?.sourceClaimsSha256, writtenClaims.claimSha256);
    assert.equal(res.receipt.claimTouchBindings?.boundClaimCount, 2);

    // Runtime inputs & launch gate accept PASS claim family with matching semanticDigest and sealed Claim tables
    mkdirSync(layout.edgesDir, { recursive: true });
    mkdirSync(layout.programBindingsDir, { recursive: true });
    writeFileSync(join(layout.edgesDir, "sql-live-input.json"), JSON.stringify({ format: "sql-live-input/v2" }) + "\n");
    const runtimeOk = resolveUnifiedAcceptanceRuntimeInputs({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_010,
      enforcement: "enforce",
    });
    assert.equal(runtimeOk.familyEnv["SEARCHER_FAMILY_SELECTOR_BC25CF77_ENABLED"], "1");
    assert.deepEqual(runtimeOk.claimSelectors, ["0xbc25cf77"]);
    assert.equal(runtimeOk.claimBindingsSha256, res.receipt.claimBindings?.sha256);
    assert.equal(runtimeOk.claimTouchBindingsSha256, res.receipt.claimTouchBindings?.sha256);

    // Modifying programs/v2-skim.program.json invalidates semanticDigest -> NO bypass in enforce mode!
    const progPath = join(claimDir, "programs/v2-skim.program.json");
    const progJson = JSON.parse(readFileSync(progPath, "utf8")) as Record<string, unknown>;
    writeFileSync(progPath, JSON.stringify({ ...progJson, refreshPolicy: "on-touch" }, null, 2) + "\n");
    const runtimeAfterDrift = resolveUnifiedAcceptanceRuntimeInputs({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_010,
      enforcement: "enforce",
    });
    assert.equal(
      runtimeAfterDrift.familyEnv["SEARCHER_FAMILY_SELECTOR_BC25CF77_ENABLED"],
      "0",
      "claim family MUST be disabled when semanticDigest drifts (no launch-gate bypass)",
    );
    assert.deepEqual(runtimeAfterDrift.claimSelectors, []);
    assert.throws(
      () =>
        assertProtocolAcceptanceLaunchReady({
          venuesRoot,
          receiptPath: layout.receiptFile,
          currentHead: 22_000_010,
          environment: {
            SEARCHER_FAMILY_SELECTOR_022C0D9F_ENABLED: "1",
            SEARCHER_FAMILY_SELECTOR_BC25CF77_ENABLED: "1",
          },
          enforcement: "enforce",
        }),
      /0xbc25cf77: semanticDigest changed/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate 3 Gap 1: verify5BOutputConservation rejects dust/mismatch outputs and tryZeroAnvil5AReplay falls back to scaled donor transfer", async () => {
  // 1. Pure verify5BOutputConservation unit assertions
  assert.equal(
    verify5BOutputConservation({
      outDelta: 0n,
      effectiveAmountIn: 1_000_000n,
      isReverse: false,
    }).ok,
    false,
  );
  const creditMismatch = verify5BOutputConservation({
    outDelta: 999_000n,
    effectiveAmountIn: 1_000_000n,
    isReverse: false,
    expectedCreditOut: 1_000_000n,
  });
  assert.equal(creditMismatch.ok, false);
  if (!creditMismatch.ok) {
    assert.match(creditMismatch.reason, /credit 5B amountOut mismatch/);
  }
  assert.equal(
    verify5BOutputConservation({
      outDelta: 999_998n,
      effectiveAmountIn: 1_000_000n,
      isReverse: false,
      expectedCreditOut: 1_000_000n,
    }).ok,
    true,
  );
  assert.equal(
    verify5BOutputConservation({
      outDelta: 22_842_714n,
      effectiveAmountIn: 1_000_000n,
      isReverse: false,
      expectedCreditOut: 22_844_891n,
      expectedCreditLowerTolerance: (22_844_891n * 16n) / 10_000n,
    }).ok,
    true,
  );
  const dustReject = verify5BOutputConservation({
    outDelta: 1n,
    effectiveAmountIn: 1_000_000_000_000_000_000n,
    isReverse: false,
    cachedAmounts: { amountIn: 1_000_000_000_000_000_000n, amountOut: 2_000_000_000n },
  });
  assert.equal(dustReject.ok, false);
  if (!dustReject.ok) {
    assert.match(dustReject.reason, /5B output conservation failed/);
  }
  assert.equal(
    verify5BOutputConservation({
      outDelta: 200_000_000n,
      effectiveAmountIn: 1_000_000_000_000_000_000n,
      isReverse: false,
      cachedAmounts: { amountIn: 1_000_000_000_000_000_000n, amountOut: 2_000_000_000n },
    }).ok,
    false,
  );
  assert.equal(
    verify5BOutputConservation({
      outDelta: 1_900_000_000n,
      effectiveAmountIn: 1_000_000_000_000_000_000n,
      isReverse: false,
      cachedAmounts: { amountIn: 1_000_000_000_000_000_000n, amountOut: 2_000_000_000n },
    }).ok,
    true,
  );

  // 2. tryResolve5AScaledDonorTransfer + tryZeroAnvil5AReplay donor fallback when NodeInputFunding fails on scaled token
  const dir = mkdtempSync(join(tmpdir(), "gate3-gap1-donor-"));
  const prevDisable = process.env.MEV_ACCEPTANCE_DISABLE_ZERO_ANVIL_5A;
  delete process.env.MEV_ACCEPTANCE_DISABLE_ZERO_ANVIL_5A;
  try {
    const venuesRoot = join(dir, "venues");
    const fam = writeSyntheticFamily(venuesRoot, SIG_1, { enabled: true, programIds: ["p1"] });
    const famDir = join(venuesRoot, `selector-${fam.selector.slice(2)}-family`);
    const defFile = join(famDir, `selector-${fam.selector.slice(2)}.json`);
    const defJson = JSON.parse(readFileSync(defFile, "utf8")) as Record<string, any>;
    const fastProg = {
      type: "execution",
      resourceValues: { inputs: ["sqlEdge"] },
      routes: {
        directions: [
          {
            id: "swap",
            enabled: true,
            tokenIn: "$descriptor.tokenIn",
            tokenOut: "$descriptor.tokenOut",
            taxonomy: { slotKind: "swap" },
          },
        ],
        resource: { target: "$descriptor.target" },
      },
      execution: {
        version: 2,
        requireCanonicalSource: true,
        settlement: { directOutput: false },
        protectedAddresses: ["$target", "$route.tokenOut"],
        steps: [
          {
            id: "swap",
            call: {
              target: "$target",
              signature: "function swap(uint256,uint256)",
              args: [{ runtime: "amountIn" }, 0],
            },
          },
        ],
        effects: [
          { kind: "debit", token: "$route.tokenIn", account: "$executor", equals: { runtime: "amountIn" } },
          { kind: "credit", token: "$route.tokenOut", account: "$executor", minimum: "$minAmountOut" },
        ],
      },
      refreshPolicy: "on-touch",
      sourceRefreshPolicy: "on-touch",
      projection: {
        descriptor: {
          allowNativeToken: true,
          tokenIn: { op: "address", args: ["$sqlEdge.tokenIn"] },
          tokenOut: { op: "address", args: ["$sqlEdge.tokenOut"] },
        },
      },
    };
    defJson.domain = "protocol";
    defJson.programs = [fastProg];
    writeFileSync(defFile, JSON.stringify(defJson, null, 2) + "\n");
    const famInfo = discoverAdaptedSelectorFamilies(venuesRoot)[0]!;
    const famDef = loadFamilyDefinitionFromDisk(famInfo);
    const progEntry = selectExecutionPrograms(famDef)[0]!;

    const REBASE_TOKEN = "0x35fa164735182de50811e8e2e824cfb9b6118ac2";
    const DONOR_POOL = "0x0000000000000000000000000000000000007777";
    const TX_FROM = "0x000000000000000000000000000000000000e300";
    const edge: SqlPriceEdge = {
      chainId: 1,
      candidateInstanceKey: "edge-rebase-5a",
      selector: fam.selector,
      poolAddress: POOL_A,
      poolNamespace: null,
      poolId: null,
      tokenIn: REBASE_TOKEN,
      tokenOut: WETH,
      tokenInId: null,
      tokenOutId: null,
    };
    const otherPoolEdge: SqlPriceEdge = {
      ...edge,
      candidateInstanceKey: "edge-donor-pool",
      poolAddress: DONOR_POOL,
      tokenIn: USDC,
      tokenOut: REBASE_TOKEN,
    };

    const simPayloads: any[] = [];
    const amountIn = 1_000_000n;
    const fundedInMinus1Wei = 999_999n;
    const expectedScaledOut = (5_000_000n * fundedInMinus1Wei) / amountIn;
    const rpcSend = async (method: string, params: readonly unknown[]) => {
      if (method === "eth_getStorageAt") return toBeHex(0n, 32);
      if (method === "eth_call") return toBeHex(0n, 32);
      if (method === "debug_traceCall") return {}; // Force NodeInputFunding unsupported balance layout
      if (method === "eth_simulateV1") {
        const req = params[0] as { blockStateCalls: Array<{ calls: Array<{ from: string; to: string; data: string }> }> };
        const calls = req.blockStateCalls[0]!.calls;
        simPayloads.push(calls);
        // Donor probe from TX_FROM -> insufficient balance (0 delta)
        if (calls.length === 3 && calls[1]!.from.toLowerCase() === TX_FROM) {
          return [{ calls: [{ status: "0x1", returnData: toBeHex(0n, 32) }, { status: "0x0", returnData: "0x" }, { status: "0x1", returnData: toBeHex(0n, 32) }] }];
        }
        // Donor probe from DONOR_POOL -> rebasing 1-wei rounded transfer succeeds
        if (calls.length === 3 && calls[1]!.from.toLowerCase() === DONOR_POOL) {
          return [{ calls: [{ status: "0x1", returnData: toBeHex(0n, 32) }, { status: "0x1", returnData: toBeHex(1n, 32) }, { status: "0x1", returnData: toBeHex(fundedInMinus1Wei, 32) }] }];
        }
        // Actual 5A execution with prefix transfer call + pre/bot/post
        if (calls.length === 4) {
          return [{
            calls: [
              { status: "0x1", returnData: toBeHex(1n, 32) },
              { status: "0x1", returnData: toBeHex(0n, 32) },
              { status: "0x1", returnData: "0x" },
              { status: "0x1", returnData: toBeHex(expectedScaledOut - 1n, 32) },
            ],
          }];
        }
      }
      throw new Error(`unexpected rpc ${method}`);
    };

    const txHash = "0x" + "f".repeat(64);
    const parentHash = "0x" + "e".repeat(64);
    const res = await tryZeroAnvil5AReplay({
      witnessInput: {
        family: famInfo,
        definition: famDef,
        programEntry: progEntry,
        programId: "p1",
        edge,
        allEdges: [edge, otherPoolEdge],
        continuation: {
          source: { number: 26579699, hash: parentHash, generation: 1 },
          maxInputPathHops: 4,
          referenceWethInput: 20_000_000_000_000_000n,
          entryTokens: new Set([WETH]),
          quotedRows: new Map(),
          rowStatusByEdgeId: new Map(),
          disabledEdgeIds: new Set(),
          simRejectPools: new Set(),
          startupObservations: new Map(),
        },
        witnessExample: {
          txHash,
          callPath: "",
          amountPayerInRaw: amountIn.toString(),
          amountReceivedOutRaw: "5000000",
        },
        executor: "0x000000000000000000000000000000000000e100",
        transactionOrigin: "0x000000000000000000000000000000000000e200",
      },
      txHash,
      rpc: {} as any,
      botCode: { code: "0x6000" },
      fundingCache: undefined,
      fetchTx: async () => ({
        hash: txHash,
        from: TX_FROM,
        to: POOL_A,
        data: "0x",
        value: 0n,
        nonce: 1,
        blockNumber: 26579700,
        blockHash: "0x" + "a".repeat(64),
      }),
      fetchReceipt: async () => ({
        status: 1,
        blockNumber: 26579700,
        blockHash: "0x" + "a".repeat(64),
        index: 0,
        logs: [],
      }),
      fetchBlockByNumber: async () => ({
        parentHash,
        timestamp: "0x67000000",
        gasLimit: "0x1c9c380",
        baseFeePerGas: "0x3b9aca00",
      }),
      resolveIdentity: async () => undefined,
      rpcSend,
    });
    assert.deepEqual(res, {
      passed: true,
      witnessTxHash: txHash,
      preStateExactMatch: true,
      postVictimBackrunOk: false,
    });
    assert.equal(simPayloads.length, 3, "must probe tx.from, then DONOR_POOL, then execute 4-call prefixed 5A simulation");
    assert.equal(simPayloads[2]![0]!.from.toLowerCase(), DONOR_POOL);
  } finally {
    if (prevDisable === undefined) delete process.env.MEV_ACCEPTANCE_DISABLE_ZERO_ANVIL_5A;
    else process.env.MEV_ACCEPTANCE_DISABLE_ZERO_ANVIL_5A = prevDisable;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate 3 Gap 2: partitionProgramEdgesIntoVerificationBranches verifies all direction branches of one program", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate3-gap2-branches-"));
  try {
    const venuesRoot = join(dir, "venues");
    const accFail = join(dir, "acc-fail");
    const accPass = join(dir, "acc-pass");
    const fam = writeSyntheticFamily(venuesRoot, SIG_1, { enabled: true, programIds: ["p0"] });
    const famDir = join(venuesRoot, `selector-${fam.selector.slice(2)}-family`);
    const defPath = join(famDir, `selector-${fam.selector.slice(2)}.json`);
    const defJson = JSON.parse(readFileSync(defPath, "utf8")) as Record<string, any>;
    // Reuse 2 valid independentIdentity entries so partitioner splits ascending vs descending directions
    const realV3Def = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../venues/selector-native/selector-128acb08-family/selector-128acb08.json", import.meta.url)),
        "utf8",
      ),
    ) as { programs: Array<Record<string, unknown>> };
    const realIdentities = realV3Def.programs.filter((p) => p.type === "independentIdentity");
    assert.equal(realIdentities.length, 2);
    defJson.programs = [...realIdentities, ...defJson.programs];
    writeFileSync(defPath, JSON.stringify(defJson, null, 2) + "\n");
    const famInfo = discoverAdaptedSelectorFamilies(venuesRoot)[0]!;
    const famDef = loadFamilyDefinitionFromDisk(famInfo);
    const execEntry = selectExecutionPrograms(famDef)[0]!;
    const p0Key = execEntry.programKey;

    const eAsc: SqlPriceEdge = { ...makeEdge("e-asc", SEL_1, POOL_A), tokenIn: USDC, tokenOut: WETH };
    const eDesc: SqlPriceEdge = { ...makeEdge("e-desc", SEL_1, POOL_A), tokenIn: WETH, tokenOut: USDC };
    const eNat: SqlPriceEdge = {
      ...makeEdge("e-nat", SEL_1, POOL_B),
      tokenIn: "0x0000000000000000000000000000000000000000",
      tokenOut: WETH,
    };

    const parts = partitionProgramEdgesIntoVerificationBranches(famDef, execEntry, [eAsc, eDesc, eNat]);
    assert.deepEqual(
      parts.map((p) => p.branchId),
      ["erc20->erc20:asc", "erc20->erc20:desc", "nat->erc20:asc"],
    );

    const txCounts = new Map<string, PhysicalSelectorCensusEntry>([[SEL_1, makeCensus(10, 10)]]);
    // 1. Failing second branch (eDesc) must FAIL the entire program & family!
    const failRes = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: accFail,
      currentHead: 22_000_000,
      tableProvider: buildMockProvider({
        anchorBlock: 22_000_000,
        edges: [eAsc, eDesc],
        quotedProgramKeyByEdgeId: new Map([
          ["e-asc", p0Key],
          ["e-desc", p0Key],
        ]),
        txCountsBySelector: txCounts,
      }),
      prefixReplayer: async ({ edge }) =>
        edge.candidateInstanceKey === "e-asc"
          ? { passed: true, witnessTxHash: `0x${"1".repeat(64)}`, preStateExactMatch: true, postVictimBackrunOk: false }
          : { passed: false, witnessTxHash: `0x${"2".repeat(64)}`, preStateExactMatch: false, postVictimBackrunOk: false, failureReason: "bad reverse dir" },
    });
    assert.equal(failRes.receipt.families[SEL_1]?.status, "FAIL");
    assert.equal(failRes.receipt.families[SEL_1]?.programs[0]?.backrunReplayOk, false);
    assert.match(failRes.receipt.families[SEL_1]?.programs[0]?.failureReason ?? "", /branch \[erc20->erc20:desc\] bad reverse dir/);

    // 2. Both branches pass -> cached with verifiedBranchIds; unchanged rerun skips replay; new branch triggers re-replay!
    let calls = 0;
    const passProvider = buildMockProvider({
      anchorBlock: 22_000_000,
      edges: [eAsc, eDesc],
      quotedProgramKeyByEdgeId: new Map([
        ["e-asc", p0Key],
        ["e-desc", p0Key],
      ]),
      txCountsBySelector: txCounts,
    });
    const okReplayer: PrefixReplayerFn = async () => {
      calls++;
      return { passed: true, witnessTxHash: `0x${"3".repeat(64)}`, preStateExactMatch: true, postVictimBackrunOk: false };
    };
    const passRes = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: accPass,
      currentHead: 22_000_000,
      tableProvider: passProvider,
      prefixReplayer: okReplayer,
    });
    assert.equal(passRes.receipt.families[SEL_1]?.status, "PASS");
    assert.equal(calls, 2, "must verify both asc and desc branches");

    await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: accPass,
      currentHead: 22_000_010,
      tableProvider: passProvider,
      prefixReplayer: okReplayer,
    });
    assert.equal(calls, 2, "cached verifiedBranchIds covers both branches -> 0 replays");

    // Introduce 3rd branch (nat->erc20:asc) -> missing from cached verifiedBranchIds -> must replay!
    await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: accPass,
      currentHead: 22_000_010,
      tableProvider: buildMockProvider({
        anchorBlock: 22_000_000,
        edges: [eAsc, eDesc, eNat],
        quotedProgramKeyByEdgeId: new Map([
          ["e-asc", p0Key],
          ["e-desc", p0Key],
          ["e-nat", p0Key],
        ]),
        txCountsBySelector: txCounts,
      }),
      prefixReplayer: okReplayer,
    });
    assert.equal(calls, 5, "new untested branch invalidates branch cache coverage and verifies all 3 branches");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate 3 Gap 3: 0-quoted program is challenged when unquoted non-excluded gap edges exist", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate3-gap3-zero-hit-"));
  try {
    const venuesRoot = join(dir, "venues");
    const fam = writeSyntheticFamily(venuesRoot, SIG_1, { enabled: true, programIds: ["q0", "q1"] });
    const q0Key = fam.programKeysById.get("q0")!;
    const edges = Array.from({ length: 10 }, (_, i) => makeEdge(`e-${i}`, SEL_1, POOL_A));
    const quoted9 = new Map(Array.from({ length: 9 }, (_, i) => [`e-${i}`, q0Key] as const));
    const txCounts = new Map<string, PhysicalSelectorCensusEntry>([[SEL_1, makeCensus(10, 10)]]);

    // Case A: q0 passes 9/10 (90% >= 85%), e-9 is an unquoted non-excluded gap edge, and q1 fails on e-9 -> MUST FAIL!
    const failRes = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: join(dir, "acc-fail"),
      currentHead: 22_000_000,
      tableProvider: buildMockProvider({
        anchorBlock: 22_000_000,
        edges,
        quotedProgramKeyByEdgeId: quoted9,
        txCountsBySelector: txCounts,
      }),
      prefixReplayer: async ({ programId }) =>
        programId === "q0"
          ? { passed: true, witnessTxHash: `0x${"4".repeat(64)}`, preStateExactMatch: true, postVictimBackrunOk: false }
          : { passed: false, witnessTxHash: `0x${"5".repeat(64)}`, preStateExactMatch: false, postVictimBackrunOk: false, failureReason: "broken variant q1" },
    });
    assert.equal(failRes.receipt.families[SEL_1]?.status, "FAIL");
    const q1FailRec = failRes.receipt.families[SEL_1]?.programs.find((p) => p.programId === "q1");
    assert.equal(q1FailRec?.quotedEdges, 0);
    assert.equal(q1FailRec?.backrunReplayOk, false);
    assert.equal(q1FailRec?.standbyZeroHit, false);
    assert.match(q1FailRec?.failureReason ?? "", /zero-hit program q1 failed witness verification/);
    assert.ok(
      failRes.receipt.families[SEL_1]?.failureReasons.some((r) => /Rule 3 FAIL: zero-hit program q1 failed witness verification/.test(r)),
    );

    // Case B: q1 passes challenge on gap edge e-9 -> standbyZeroHit=true, backrunReplayOk=true, family PASS!
    const passRes = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: join(dir, "acc-pass"),
      currentHead: 22_000_000,
      tableProvider: buildMockProvider({
        anchorBlock: 22_000_000,
        edges,
        quotedProgramKeyByEdgeId: quoted9,
        txCountsBySelector: txCounts,
      }),
      prefixReplayer: async ({ programId }) => ({
        passed: true,
        witnessTxHash: `0x${(programId === "q0" ? "6" : "7").repeat(64)}`,
        preStateExactMatch: true,
        postVictimBackrunOk: false,
      }),
    });
    assert.equal(passRes.receipt.families[SEL_1]?.status, "PASS");
    const q1PassRec = passRes.receipt.families[SEL_1]?.programs.find((p) => p.programId === "q1");
    assert.equal(q1PassRec?.quotedEdges, 0);
    assert.equal(q1PassRec?.backrunReplayOk, true);
    assert.equal(q1PassRec?.standbyZeroHit, true);

    // Case C: e-9 is objectively excluded -> 0 unquoted gap edges -> q1 stays pure standby (no replay call)!
    let replayPrograms: string[] = [];
    const standbyRes = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot: join(dir, "acc-standby"),
      currentHead: 22_000_000,
      tableProvider: buildMockProvider({
        anchorBlock: 22_000_000,
        edges,
        quotedProgramKeyByEdgeId: quoted9,
        txCountsBySelector: txCounts,
        excludedEdges: new Set(["e-9"]),
      }),
      prefixReplayer: async ({ programId }) => {
        replayPrograms.push(programId);
        return { passed: true, witnessTxHash: `0x${"8".repeat(64)}`, preStateExactMatch: true, postVictimBackrunOk: false };
      },
    });
    assert.equal(standbyRes.receipt.families[SEL_1]?.status, "PASS");
    assert.deepEqual(replayPrograms, ["q0"]);
    const q1Standby = standbyRes.receipt.families[SEL_1]?.programs.find((p) => p.programId === "q1");
    assert.equal(q1Standby?.standbyZeroHit, true);
    assert.equal(q1Standby?.backrunReplayOk, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("oracleTouch PropAMM family with 100% pool-inactive-at-anchor edges passes acceptance and remains enabled with standby programs in Live runtime", async () => {
  const dir = mkdtempSync(join(tmpdir(), "accept-propamm-standby-"));
  try {
    const venuesRoot = join(dir, "venues");
    const acceptanceRoot = join(dir, "acceptance");
    const sigStatic = "function staticDepletedSwap(uint256,uint256)";
    const selStatic = FunctionFragment.from(sigStatic).selector.toLowerCase();
    const sigOracle = "function propAmmSwap(address,address,uint256)";
    const selOracle = FunctionFragment.from(sigOracle).selector.toLowerCase();

    const fActive = writeSyntheticFamily(venuesRoot, SIG_1, { enabled: true, programIds: ["p0"] });
    writeSyntheticFamily(venuesRoot, sigStatic, { enabled: true, programIds: ["s0"] });
    const fOracle = writeSyntheticFamily(venuesRoot, sigOracle, { enabled: true, programIds: ["prop0"] });

    // Add declarative oracleTouch metadata to the PropAMM family definition (matching compiled touched.json output)
    const oracleDefPath = join(fOracle.familyDir, `selector-${selOracle.slice(2)}.json`);
    const oracleDefRaw = JSON.parse(readFileSync(oracleDefPath, "utf8"));
    oracleDefRaw.directState.on = ["call-target", "log-emitter", "asset-transfer-endpoint", "oracle"];
    oracleDefRaw.oracleTouch = {
      format: "selector-touched/v1",
      probes: [
        {
          id: "prop-amm-oracle",
          kind: "oracle-getters",
          rootCalls: [{ to: "$pool", call: "function oracle() view returns (address)" }],
        },
      ],
    };
    writeFileSync(oracleDefPath, JSON.stringify(oracleDefRaw, null, 2) + "\n");

    const propPool = "0x0000000000000000000000000000000000003003";
    const edges = [
      makeEdge("e-active", SEL_1, POOL_A),
      makeEdge("e-static", selStatic, POOL_B),
      makeEdge("e-propamm", selOracle, propPool),
    ];
    const quoted = new Map([["e-active", fActive.programKeysById.get("p0")!]]);
    const txCounts = new Map<string, PhysicalSelectorCensusEntry>([
      [
        SEL_1,
        {
          ...makeCensus(100, 82),
          crossFamilyCollisionBuckets: {
            [`${propPool}||${selOracle}`]: 10,
            [`${POOL_B}||${selStatic}`]: 5,
          },
        },
      ],
      [selStatic, makeCensus(20, 20)],
      [selOracle, makeCensus(20, 20)],
    ]);
    const inactiveClassifier: OnChainClassifier = {
      async classifyTargets(targets) {
        return new Map(
          targets.map((t) => [
            t.edge.candidateInstanceKey,
            t.edge.selector === selOracle
              ? ({ kind: "exclude", reason: "pool-inactive-at-anchor" } as const)
              : ({ kind: "exclude", reason: "shallow-pool-depth" } as const),
          ]),
        );
      },
    };
    const baseProvider = buildMockProvider({
      anchorBlock: 22_000_000,
      edges,
      quotedProgramKeyByEdgeId: quoted,
      txCountsBySelector: txCounts,
    });
    const provider: AcceptanceTableProvider = {
      async buildTables(inp) {
        const b = await baseProvider.buildTables(inp);
        return { ...b, classifier: inactiveClassifier };
      },
    };

    const res = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_000,
      tableProvider: provider,
      prefixReplayer: async () => ({
        passed: true,
        witnessTxHash: `0x${"9".repeat(64)}`,
        preStateExactMatch: false,
        postVictimBackrunOk: true,
      }),
    });
    assert.equal(res.receipt.families[selOracle]?.status, "PASS");
    assert.ok(
      res.receipt.capabilityFingerprints?.capabilities.compiler &&
        res.receipt.capabilityFingerprints?.capabilities.pricing,
      "runUnifiedProtocolAcceptance must natively stamp verified compiler & pricing capabilityFingerprints onto receipt",
    );
    assert.equal(
      res.receipt.capabilityFingerprints?.capabilities.sizing,
      undefined,
      "cold-start protocol acceptance must NOT falsely stamp unverified sizing capability",
    );
    assert.equal(res.receipt.families[selOracle]?.metrics.depletedNoViableDepth, true);
    assert.equal(res.receipt.families[SEL_1]?.status, "PASS");
    assert.equal(
      res.receipt.families[SEL_1]?.metrics.crossFamilyExcludedTxCount,
      10,
      "Gate-2-verified oracleTouch standby PropAMM pool must satisfy cross-family exclusion while non-oracleTouch depleted static pool must not",
    );

    const layout = resolveAcceptanceLayout(acceptanceRoot);
    mkdirSync(layout.edgesDir, { recursive: true });
    mkdirSync(layout.programBindingsDir, { recursive: true });
    writeFileSync(join(layout.edgesDir, "sql-live-input.json"), "{}\n");

    const liveInputs = resolveUnifiedAcceptanceRuntimeInputs({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_050,
    });
    assert.ok(
      liveInputs.activeSelectors.includes(selOracle),
      "oracleTouch PropAMM family with 100% pool-inactive-at-anchor edges must remain active for builder-state-stream / mempool",
    );
    assert.deepEqual(liveInputs.standbyProgramsBySelector[selOracle], ["prop0"]);
    assert.ok(
      liveInputs.disabledSelectors.includes(selStatic),
      "non-oracleTouch depleted static AMM family must remain auto-disabled",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
