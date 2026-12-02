import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FunctionFragment } from "ethers";
import {
  ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
  ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
  assertProtocolAcceptanceLaunchReady,
  computeFamilySemanticDigest,
  discoverAdaptedSelectorFamilies,
  readAcceptanceReceipt,
  resolveAcceptanceLayout,
} from "../protocol-acceptance-receipt.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import type { OfflineContinuationSnapshot, OnChainClassifier } from "../quoted-edge-funnel-gate.js";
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
  loadFamilyDefinitionFromDisk,
  rankWitnessCandidatesByTxIndex,
  resolveAcceptanceStartupRevertFilter,
  runUnifiedProtocolAcceptance,
  type AcceptanceTableBundle,
  type AcceptanceTableMeta,
  type AcceptanceTableProvider,
  type PrefixReplayerFn,
} from "./protocol-acceptance-test.js";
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

    // Family 1 has 19/20 valid tx after physical exclusion, 19/20 quoted (95.0% <= 95% -> FAIL Rule 2), plus p1 has 0 quoted edges (-> FAIL Rule 3)!
    const edgesFail: SqlPriceEdge[] = [
      ...Array.from({ length: 19 }, (_, i) => makeEdge(`f1-${i}`, SEL_1, POOL_A)),
      makeEdge("f1-19", SEL_1, POOL_A, false),
      makeEdge("f2-0", SEL_2, POOL_B),
    ];
    const quotedFail = new Map<string, string>([
      ...Array.from({ length: 19 }, (_, i) => [`f1-${i}`, p0Key] as const),
      ["f2-0", q0Key],
    ]);
    const txCounts = new Map<string, PhysicalSelectorCensusEntry>([
      [SEL_1, makeCensus(19, 25, 5)],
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

    // Now fix f1-19 to bind p1 (>95% effective quoted AND both p0 and p1 alive). Next run reuses cached p0/q0 and runs p1!
    const quotedPass = new Map<string, string>(quotedFail);
    quotedPass.set("f1-19", p1Key);
    edgesFail[19] = makeEdge("f1-19", SEL_1, POOL_A);
    const passRun = await runUnifiedProtocolAcceptance({
      venuesRoot,
      acceptanceRoot,
      currentHead: 22_000_100,
      tableProvider: buildMockProvider({ anchorBlock: 22_000_000, edges: edgesFail, quotedProgramKeyByEdgeId: quotedPass, txCountsBySelector: txCounts }),
      prefixReplayer: okReplayer,
    });
    assert.equal(passRun.receipt.families[SEL_1]!.status, "PASS");
    assert.equal(passRun.receipt.families[SEL_1]!.metrics.allProgramsVerified, true);
    assert.equal(replayCalls, 3); // only p1 replayed, p0 and q0 hit backrun-replay-cache!

    // Rule 1 check: valid tx coverage < 95% must FAIL even when Rule 2 & Rule 3 pass.
    txCounts.set(SEL_1, makeCensus(94, 100, 0, [{ target: POOL_A, count: 6 }]));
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

    // Within 7200 blocks -> no rerun
    const res3 = await ensureReleaseProtocolAcceptance({ venuesRoot, acceptanceRoot, currentHead: 22_007_200, runAcceptance });
    assert.equal(res3.reran, false);
    assert.equal(runCount, 2);

    // Exceeding 7200 blocks -> auto-refreshes
    const res4 = await ensureReleaseProtocolAcceptance({ venuesRoot, acceptanceRoot, currentHead: 22_007_801, runAcceptance });
    assert.equal(res4.reran, true);
    assert.equal(runCount, 3);

    // 1ms read-only launcher gate works within 8400 blocks and throws beyond 8400
    const receiptPath = resolveAcceptanceLayout(acceptanceRoot).receiptFile;
    assert.equal(
      assertProtocolAcceptanceLaunchReady({
        venuesRoot,
        receiptPath,
        currentHead: 22_007_801 + ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
      }).passed,
      true,
    );
    assert.throws(
      () => assertProtocolAcceptanceLaunchReady({ venuesRoot, receiptPath, currentHead: 22_007_801 + ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS + 1 }),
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

test("acceptance cold-pricing defaults permanently pin startup revert filter ON, maxInputPathHops=6, and high eth_simulateV1 concurrency", () => {
  assert.equal(ACCEPTANCE_STARTUP_REVERT_FILTER_DEFAULT, true);
  assert.equal(resolveAcceptanceStartupRevertFilter({}), true);
  assert.equal(resolveAcceptanceStartupRevertFilter({ SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: "1" }), true);
  assert.equal(resolveAcceptanceStartupRevertFilter({ SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: "0" }), false);
  assert.equal(ACCEPTANCE_MAX_INPUT_PATH_HOPS, 6);
  assert.equal(ACCEPTANCE_PRICE_TRANSPORT_CAPACITY >= 32, true);
});
