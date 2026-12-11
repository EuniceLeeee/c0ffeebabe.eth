import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { FunctionFragment, Interface } from "ethers";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import {
  DryRunBundleRouter,
  type BundleRouter,
  type BundleSubmission,
} from "../execution/bundle-router.js";
import { createFinalSimulationWorkRuntime } from "../final-simulation-work-runtime.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { ProfitTokenValuation } from "../profit-token-valuation.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import {
  assertIsolatedRuntimeDirs,
  maybeSubmitBlockScanAtomic,
  resolveBlockScanAtomicPolicy,
  serializeBigIntJson,
  serializeDryRunSubmission,
} from "../runtime/live-blockscan-runtime.js";
import {
  importReadyPackageToIsolatedDir,
  verifyReadyPackage,
} from "../runtime/sql-ready-builder.js";
import type { SimulationResult } from "../simulator/botvm-simulator.js";
import type { ResolvedPlan } from "../solver/solver.js";
import { sqlSelectorModules } from "../sql-edge-live-producer.js";
import { isEnabledSqlExecutionLeg } from "../sql-execution-selectors.js";
import { sealSqlLiveInput } from "../sql-live-input-cli.js";
import {
  assertReadyInputContainedInRoot,
  initializeSqlLiveProducer,
} from "../sql-live-intake.js";
import { loadLiveSqlTables } from "../sql-live-tables.js";
import { selectorAssetOfferKey } from "../venues/selector-execution-keys.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import { selectorFundingInstanceKey } from "../venues/selector-native-funding-definition.js";

const HASH = "0x" + "12".repeat(32);
const OTHER_HASH = "0x" + "34".repeat(32);
const CUTOFF_HASH = "0x" + "ab".repeat(32);
const HEAD_HASH = "0x" + "bc".repeat(32);
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TIMESTAMP = 1_800_000_000;
const BYTES = "0x1234";

function addr(hexChar: string): string {
  return "0x" + hexChar.repeat(40);
}

function sha256Hex(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

test("assertIsolatedRuntimeDirs enforces disjoint absolute ready/logs/state directories", async () => {
  const base = await mkdtemp(join(tmpdir(), "isolated-dirs-"));
  const readyDir = join(base, "ready");
  const logsDir = join(base, "logs");
  const stateDir = join(base, "state");

  const verified = assertIsolatedRuntimeDirs({ readyDir, logsDir, stateDir });
  assert.equal(verified.readyDir, readyDir);
  assert.equal(verified.logsDir, logsDir);
  assert.equal(verified.stateDir, stateDir);

  assert.throws(
    () => assertIsolatedRuntimeDirs({ readyDir: "relative/ready", logsDir, stateDir }),
    /readyDir must be an absolute path/,
  );
  assert.throws(
    () => assertIsolatedRuntimeDirs({ readyDir, logsDir: readyDir, stateDir }),
    /must not overlap/,
  );
  assert.throws(
    () => assertIsolatedRuntimeDirs({ readyDir, logsDir: join(readyDir, "nested"), stateDir }),
    /must not overlap/,
  );
  assert.throws(
    () => assertIsolatedRuntimeDirs({ readyDir, logsDir, stateDir: join(logsDir, "sub") }),
    /must not overlap/,
  );
});

test("DryRunBundleRouter enforces production economics only when enforceProductionEconomics is true", async () => {
  const diagnosticBundle: BundleSubmission = {
    victimTxHash: "",
    mode: "standalone",
    backrunCalldata: BYTES,
    targetBlock: 101,
    expectedProfit: 0n,
  };

  const legacyRouter = new DryRunBundleRouter();
  const legacyRes = await legacyRouter.submit(diagnosticBundle);
  assert.equal(legacyRes.length, 1);
  assert.equal(legacyRes[0]!.builder, "dry-run");
  assert.equal(legacyRouter.submissions.length, 1);

  const strictRouter = new DryRunBundleRouter(addr("9"), 12_000_000, true);
  const missingGasRes = await strictRouter.submit(diagnosticBundle);
  assert.equal(missingGasRes.length, 1);
  assert.equal(missingGasRes[0]!.builder, "economics-reject");
  assert.equal(missingGasRes[0]!.accepted, false);
  assert.equal(missingGasRes[0]!.error, "missing_measured_gas");
  assert.equal(strictRouter.submissions.length, 0);

  const positiveBundle: BundleSubmission = {
    victimTxHash: "",
    mode: "standalone",
    profitMode: "positive-ev",
    profitToken: WETH,
    backrunCalldata: BYTES,
    targetBlock: 101,
    expectedProfit: 5_000n,
    expectedProfitEth: 5_000n,
    bribeBps: 5_000,
    bribeWei: 1_500n,
    maxBaseFeePerGas: 10n,
    gasUsed: 100n,
    safety: {
      leavesStandingPosition: false,
      authorized: true,
    },
  };
  const okRes = await strictRouter.submit(positiveBundle);
  assert.equal(okRes.length, 1);
  assert.equal(okRes[0]!.builder, "dry-run");
  assert.equal(okRes[0]!.accepted, false);
  assert.equal(okRes[0]!.error, "dry-run-unsigned");
  assert.equal(strictRouter.submissions.length, 1);
});

test("serializeBigIntJson and serializeDryRunSubmission produce BigInt-safe deterministic JSON", () => {
  const bundle: BundleSubmission = {
    victimTxHash: "",
    mode: "standalone",
    profitMode: "positive-ev",
    profitToken: WETH,
    backrunCalldata: BYTES,
    targetBlock: 26543462,
    expectedProfit: 123_456_789_012_345_678_901n,
    expectedProfitEth: 123_456_789_012_345_678_901n,
    bribeBps: 9_000,
    bribeWei: 100_000_000_000_000_000_000n,
    maxBaseFeePerGas: 15_000_000_000n,
    gasUsed: 210_000n,
    safety: { leavesStandingPosition: false, authorized: true },
  };
  const serialized = serializeDryRunSubmission(bundle, addr("4"));
  const jsonText = serializeBigIntJson({
    nestedBigInt: 999_999_999_999_999_999_999n,
    submission: serialized,
  });
  const parsed = JSON.parse(jsonText) as {
    nestedBigInt: string;
    submission: ReturnType<typeof serializeDryRunSubmission>;
  };
  assert.equal(parsed.nestedBigInt, "999999999999999999999");
  assert.equal(parsed.submission.targetBlock, 26543462);
  assert.equal(parsed.submission.expectedProfit, "123456789012345678901");
  assert.equal(parsed.submission.gasUsed, "210000");
  assert.match(parsed.submission.submissionId, /^0x[0-9a-f]{64}$/);
  assert.equal(parsed.submission.calldataSha256, sha256Hex(Buffer.from([0x12, 0x34])));
});

function buildAtomicFixture(
  t: TestContext,
  options: {
    dryRunRecordOnly?: boolean;
    blockScanSubmit?: boolean;
    bundleRouter?: BundleRouter;
    seedEdges?: TokenEdge[];
    leavesStandingPosition?: boolean;
  } = {},
) {
  const controller = new AbortController();
  const baseFee = 10n;
  const source = Object.freeze({ number: 100, hash: HASH, generation: 1 });
  const parent = {
    number: 100,
    hash: HASH,
    timestamp: TIMESTAMP,
    baseFeePerGas: baseFee,
    gasUsed: 30_000_000n,
    gasLimit: 60_000_000n,
  };
  const rawHeader = {
    number: "0x64",
    hash: HASH,
    parentHash: OTHER_HASH,
    stateRoot: OTHER_HASH,
    timestamp: "0x" + TIMESTAMP.toString(16),
    baseFeePerGas: "0x" + baseFee.toString(16),
    gasUsed: "0x1c9c380",
    gasLimit: "0x3938700",
    transactions: [],
  };
  const resolved: ResolvedPlan = {
    root: {
      adapterId: "pipeline-fixture",
      target: WETH,
      tokenIn: WETH,
      tokenOut: WETH,
      amount: 1_000_000n,
      params: { bytes: BYTES },
      children: [],
    },
    flashAmount: 1_000_000n,
    profitToken: WETH,
    netProfit: 100_000n,
    templateName: "pipeline-fixture",
  };
  const sim: SimulationResult = {
    success: true,
    netProfit: 100_000n,
    grossProfit: 100_000n,
    profitToken: WETH,
    gasUsed: 100n,
    calldata: BYTES,
    scriptHex: BYTES,
  };
  const runtime = createFinalSimulationWorkRuntime<null, ResolvedPlan, SimulationResult>({
    reservedResources: [{ id: "isolation-test-final-sim", value: null }],
    runner: {
      async simulate() {
        return sim;
      },
    },
    generationFence: {
      assertCurrent(g, s) {
        assert.equal(g, source.generation);
        assert.deepEqual(s, source);
      },
    },
    planIdentity: {
      bytesHex: (plan) => plan.root.params.bytes as string,
      resultBytesHex: (result) => result.scriptHex,
    },
    parentSignal: controller.signal,
    timeoutMs: 20_000,
    maxQueued: 1,
  });
  t.after(() => runtime.close());

  const valuation: ProfitTokenValuation = {
    source,
    canValue: () => true,
    valueInEth: (_token, amount) => amount,
  };
  const provider = {
    async send(method: string, rpcParams: unknown[]) {
      assert.equal(method, "eth_getBlockByNumber");
      assert.equal(rpcParams[0], "0x64");
      return rawHeader;
    },
    async getBlock(tag: number | "latest") {
      assert.equal(tag, source.number);
      return parent;
    },
  };

  let offers = 0;
  const dryRunRouter = new DryRunBundleRouter(addr("4"), 12_000_000, true);
  const bundleRouter = options.bundleRouter ?? dryRunRouter;

  const run = () =>
    maybeSubmitBlockScanAtomic({
      historicalReadOnly: true,
      dryRunRecordOnly: options.dryRunRecordOnly,
      config: {
        ...resolveBlockScanAtomicPolicy({
          SEARCHER_BLOCKSCAN_PROFIT_MODE: "positive-ev",
          SEARCHER_EV_GATE: "1",
          SEARCHER_BRIBE_BPS: "5000",
        }),
        dryRun: true,
        blockScanSubmit: options.blockScanSubmit ?? false,
        finalVerifyFloorBps: 0n,
      },
      provider: provider as unknown as Parameters<typeof maybeSubmitBlockScanAtomic>[0]["provider"],
      finalSimulationRuntime: runtime,
      sourceGeneration: 1,
      sourceBlock: 100,
      sourceBlockHash: HASH,
      opp: {
        kind: "block-scan-arb",
        sourceBlock: 100,
        stateBlock: 100,
        seedEdges: options.seedEdges ?? [],
        flashToken: WETH,
        affectedTokens: [],
        cycleId: "isolation-fixture",
        cycleFingerprint: "isolation-fixture",
        leavesStandingPosition: options.leavesStandingPosition ?? false,
        searchSeed: { startToken: WETH, searchCenter: 1_000_000n, maxInput: 1_000_000n },
      },
      resolved,
      bundleRouter,
      submissionCoordinator: {
        offer() {
          offers++;
          return { admit: true };
        },
      },
      ring: "isolation-fixture",
      protoRing: false,
      plans: 1,
      passDeadlineAtMs: Date.now() + 20_000,
      simRejects: new BlockScanSimRejectCache(),
      profitTokenValuation: valuation,
      signal: controller.signal,
      collectBlindAudit: false,
      strategyVersions: {
        strategy_view_version: "isolation-fixture",
        blockscan_view_hash: HASH,
      },
    });

  return {
    run,
    offers: () => offers,
    dryRunRouter,
  };
}

test("maybeSubmitBlockScanAtomic dryRunRecordOnly preserves standingGuard before coordinator.offer and records unsigned dry-run submissions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "standing-marker-"));
  const prevMarker = process.env.SEARCHER_CREDIT_LIVE_MARKER_PATH;
  process.env.SEARCHER_CREDIT_LIVE_MARKER_PATH = join(dir, "nonexistent-credit-marker");
  t.after(() => {
    if (prevMarker === undefined) delete process.env.SEARCHER_CREDIT_LIVE_MARKER_PATH;
    else process.env.SEARCHER_CREDIT_LIVE_MARKER_PATH = prevMarker;
  });

  const creditEdge: TokenEdge = {
    adapterId: "aave-v3",
    target: addr("7"),
    tokenIn: USDC,
    tokenOut: WETH,
    slotKind: "lend",
    edgeKind: "credit",
    leavesStandingPosition: true,
  };

  // 1. Unauthorized standing position MUST reject BEFORE submissionCoordinator.offer()
  const unauthorized = buildAtomicFixture(t, {
    dryRunRecordOnly: true,
    seedEdges: [creditEdge],
    leavesStandingPosition: true,
  });
  const unauthRes = await unauthorized.run();
  assert.equal(unauthRes.decision, "standing_position_unauthorized");
  assert.equal(unauthRes.submitted, false);
  assert.equal(unauthorized.offers(), 0);
  assert.equal(unauthorized.dryRunRouter.submissions.length, 0);

  // 2. Clean atomic route runs coordinator.offer() -> DryRunBundleRouter.submit() and returns "dry_run"
  const authorized = buildAtomicFixture(t, {
    dryRunRecordOnly: true,
  });
  const authRes = await authorized.run();
  assert.equal(authRes.decision, "dry_run");
  assert.equal(authRes.submitted, false);
  assert.equal(authorized.offers(), 1);
  assert.equal(authorized.dryRunRouter.submissions.length, 1);
  assert.equal(authorized.dryRunRouter.submissions[0]!.targetBlock, 101);
  assert.equal(authorized.dryRunRouter.submissions[0]!.expectedProfit, 100_000n);

  // 3. Non-DryRunBundleRouter fails closed immediately when dryRunRecordOnly=true
  let fakeSubmits = 0;
  const nonDryRouterFixture = buildAtomicFixture(t, {
    dryRunRecordOnly: true,
    bundleRouter: {
      async submit() {
        fakeSubmits++;
        return [{ builder: "fake", accepted: false, backrunTxHash: HASH }];
      },
    },
  });
  await assert.rejects(
    nonDryRouterFixture.run(),
    /dry-run record-only mode requires DryRunBundleRouter with submission disabled/,
  );
  assert.equal(nonDryRouterFixture.offers(), 0);
  assert.equal(fakeSubmits, 0);
});

async function makeCanonicalReadyPackage(toBlock = 105) {
  const dir = await mkdtemp(join(tmpdir(), "canonical-ready-"));
  const m = sqlSelectorModules.get("0x128acb08")!;
  assert(isEnabledSqlExecutionLeg(m));
  const ev = {
    consensus: "uniform",
    definitionSha256: sha256Hex(JSON.stringify(m.definition)),
    txHash: HEAD_HASH,
    callPath: "",
    innerSwapPath: null,
    recipes: compileSqlExecutionParamPlan(m.definition).recipes.map(({ index, requirements }) => ({
      index,
      missing: [],
      observed: requirements.flatMap((r) =>
        r.sources.some((s) => s.kind === "direction-asset")
          ? [{ key: r.key, kind: "direction-asset", value: r.key === "descriptor.token0" ? USDC : WETH }]
          : [],
      ),
    })),
  };
  const pool = addr("3");
  const coords = ["1", "0x128acb08", pool, null, null, WETH, null, USDC, null];
  const record = {
    candidateInstanceKey: "candidate-edge:v1:" + sha256Hex(JSON.stringify(coords)),
    chainId: 1,
    selector: "0x128acb08",
    poolAddress: pool,
    poolId: null,
    poolNamespace: null,
    tokenIn: WETH,
    tokenOut: USDC,
    tokenInId: null,
    tokenOutId: null,
    executionParamEvidence: ev,
  };
  const ndjsonBytes = Buffer.from(JSON.stringify(record) + "\n", "utf8");
  const gzBytes = gzipSync(ndjsonBytes);
  const edgeFile = "candidate-instances.ndjson.gz";
  await writeFile(join(dir, edgeFile), gzBytes);

  const manifestPath = join(dir, "fixed-edge-manifest.json");
  const fundingPath = join(dir, "funding.json");
  const inputPath = join(dir, "sql-live-input.json");
  await writeFile(
    manifestPath,
    JSON.stringify({
      format: "ready-fixed-edges/v1",
      edgeSha256: sha256Hex(gzBytes),
      cutoffHash: CUTOFF_HASH,
      fromBlock: 100,
      toBlock,
      rows: 1,
      edgeFile,
    }),
  );

  const sig = "function flashLoan(address,uint256,bytes)";
  const abi = new Interface([sig]);
  const sel = FunctionFragment.from(sig).selector;
  const providerAddr = addr("8");
  const row = {
    offerKey: selectorAssetOfferKey(
      selectorFundingInstanceKey({
        chainId: 1,
        provider: providerAddr,
        asset: WETH,
        selector: sel,
        signature: sig,
      }),
      { address: WETH },
    ),
    provider: providerAddr,
    selector: sel,
    asset: WETH,
    input: abi.encodeFunctionData(sel, [WETH, 1, "0x"]),
    callback: FunctionFragment.from("function onMorphoFlashLoan(uint256,bytes)").selector,
    block_number: toBlock,
    block_hash: CUTOFF_HASH,
    tx_hash: HEAD_HASH,
    transaction_index: 0,
    trace_address: "",
    callback_path: "0",
    observations: 1,
  };
  await writeFile(
    fundingPath,
    JSON.stringify({
      format: "sql-live-funding/v1",
      chainId: 1,
      window: { fromBlock: 100, toBlock, headHash: CUTOFF_HASH },
      sourceCoverage: {
        firstBlock: "100",
        lastBlock: String(toBlock),
        head: CUTOFF_HASH,
        transactions: "1",
        distinctTx: "1",
        activeHashes: String(toBlock - 100 + 1),
        missingTraces: "0",
      },
      rows: [row],
      failures: [],
    }),
  );

  const receipt = await sealSqlLiveInput({
    manifest: manifestPath,
    funding: fundingPath,
    out: inputPath,
  });
  return { dir, inputPath, sha256: receipt.sha256, toBlock };
}

test("importReadyPackageToIsolatedDir copies into exclusive ready dir and enforces strictMaxToBlock", async () => {
  const src = await makeCanonicalReadyPackage(105);
  const verifiedSrc = await verifyReadyPackage(src.dir);
  assert.equal(verifiedSrc.toBlock, 105);
  assert.equal(verifiedSrc.edgeRows, 1);

  const runRoot = await mkdtemp(join(tmpdir(), "replay-run-"));
  const readyRoot = join(runRoot, "ready");
  await mkdir(readyRoot, { recursive: true });

  await assert.rejects(
    importReadyPackageToIsolatedDir({
      sourceReadyDir: src.dir,
      targetReadyRoot: readyRoot,
      subDirName: "strict-fail",
      strictMaxToBlock: 102,
    }),
    /exceeds strict cutoff 102/,
  );

  const imported = await importReadyPackageToIsolatedDir({
    sourceReadyDir: src.dir,
    targetReadyRoot: readyRoot,
    subDirName: "package",
  });
  assert.notEqual(imported.readyDir, src.dir);
  assert.equal(imported.readyDir, join(readyRoot, "package"));
  assert.equal(imported.inputSha256, src.sha256);

  await assert.rejects(
    importReadyPackageToIsolatedDir({
      sourceReadyDir: src.dir,
      targetReadyRoot: readyRoot,
      subDirName: "package",
    }),
    /EEXIST/,
  );
});

test("initializeSqlLiveProducer gates allowDiscoveryWindowAfterAnchor strictly on non-submitting dry-run", async () => {
  const pkg = await makeCanonicalReadyPackage(105);
  const identity = { executor: addr("1"), transactionOrigin: addr("2") };
  const blob = loadBotVmRuntimeCode(identity.transactionOrigin).code;
  const headersQueried: string[] = [];
  const provider = {
    async send(method: string, params: unknown[]) {
      if (method === "eth_chainId") return "0x1";
      assert.equal(method, "eth_getBlockByNumber");
      const tag = String(params[0]);
      headersQueried.push(tag);
      return {
        number: tag,
        hash: tag === "0x69" ? CUTOFF_HASH : HEAD_HASH,
      };
    },
  };
  const baseInput = {
    currentHead: 102,
    expectedHeadHash: HEAD_HASH,
    rpcUrl: "http://127.0.0.1:1",
    executionIdentity: identity,
    configuredRuntimeCode: blob,
    signal: new AbortController().signal,
    provider,
  };
  const lockedEnv = {
    SEARCHER_DRY_RUN: "1",
    SEARCHER_SUBMIT: "0",
    SEARCHER_BLOCKSCAN_SUBMIT: "0",
    SEARCHER_SQL_LIVE_INPUT_PATH: pkg.inputPath,
    SEARCHER_SQL_LIVE_INPUT_SHA256: pkg.sha256,
  };

  // 1. Default (production live) rejects manifest.toBlock (105) > currentHead (102)
  await assert.rejects(
    initializeSqlLiveProducer({
      ...baseInput,
      scheduler: new RethTransportScheduler({ capacity: 4, producerReserved: 1 }),
      env: lockedEnv,
    }),
    /SQL discovery window is ahead of the startup source/,
  );

  // 2. allowDiscoveryWindowAfterAnchor=true rejects if submitting env is enabled
  await assert.rejects(
    initializeSqlLiveProducer({
      ...baseInput,
      allowDiscoveryWindowAfterAnchor: true,
      scheduler: new RethTransportScheduler({ capacity: 4, producerReserved: 1 }),
      env: { ...lockedEnv, SEARCHER_BLOCKSCAN_SUBMIT: "1" },
    }),
    /SQL future-window override is non-submitting dry-run only/,
  );

  // 3. allowDiscoveryWindowAfterAnchor=true succeeds under dry-run lock and still checks both 0x69 and 0x66 hashes
  headersQueried.length = 0;
  const initialized = await initializeSqlLiveProducer({
    ...baseInput,
    allowDiscoveryWindowAfterAnchor: true,
    scheduler: new RethTransportScheduler({ capacity: 4, producerReserved: 1 }),
    env: lockedEnv,
  });
  assert.equal(initialized.lineage.cutoffNumber, 102);
  assert.equal(initialized.lineage.appliedThroughHash, HEAD_HASH);
  assert.deepEqual(headersQueried, ["0x69", "0x66", "0x69", "0x66"]);
});

test("assertReadyInputContainedInRoot and initializeSqlLiveProducer reject cross-environment relative, absolute, and symlink escapes with zero RPC", async () => {
  const otherEnv = await makeCanonicalReadyPackage(101);
  const myEnvRoot = await mkdtemp(join(tmpdir(), "my-env-"));
  const myReadyRoot = join(myEnvRoot, "ready");
  const myPkgDir = join(myReadyRoot, "pkg");
  await mkdir(myPkgDir, { recursive: true });

  const origInputRaw = JSON.parse(await readFile(otherEnv.inputPath, "utf8")) as Record<string, any>;

  // 1. Absolute path escape inside swaps.manifest -> rejected before any RPC
  const absEscapeInput = join(myPkgDir, "abs-escape.json");
  const absDoc = {
    ...origInputRaw,
    swaps: {
      ...origInputRaw.swaps,
      manifest: join(otherEnv.dir, "fixed-edge-manifest.json"),
    },
    funding: {
      ...origInputRaw.funding,
      path: join(otherEnv.dir, "funding.json"),
    },
  };
  const absText = JSON.stringify(absDoc) + "\n";
  await writeFile(absEscapeInput, absText);

  assert.throws(
    () => assertReadyInputContainedInRoot(absEscapeInput, myReadyRoot),
    /escapes environment ready directory/,
  );
  await assert.rejects(
    verifyReadyPackage(absEscapeInput, { readyRoot: myReadyRoot }),
    /escapes environment ready directory/,
  );

  let rpcCalls = 0;
  await assert.rejects(
    initializeSqlLiveProducer({
      currentHead: 102,
      expectedHeadHash: HEAD_HASH,
      rpcUrl: "http://127.0.0.1:1",
      executionIdentity: { executor: addr("1"), transactionOrigin: addr("2") },
      signal: new AbortController().signal,
      scheduler: new RethTransportScheduler({ capacity: 4, producerReserved: 1 }),
      readyRoot: myReadyRoot,
      provider: {
        async send() {
          rpcCalls++;
          return null;
        },
      },
      env: {
        SEARCHER_SQL_LIVE_INPUT_PATH: absEscapeInput,
        SEARCHER_SQL_LIVE_INPUT_SHA256: sha256Hex(absText),
      },
    }),
    /escapes environment ready directory/,
  );
  assert.equal(rpcCalls, 0);

  // 2. Symlink inside myReadyRoot pointing outside to otherEnv -> rejected via realpathSync
  const symPkgDir = join(myReadyRoot, "sym-pkg");
  await mkdir(symPkgDir, { recursive: true });
  await writeFile(join(symPkgDir, "sql-live-input.json"), await readFile(otherEnv.inputPath));
  await writeFile(
    join(symPkgDir, "fixed-edge-manifest.json"),
    await readFile(join(otherEnv.dir, "fixed-edge-manifest.json")),
  );
  await writeFile(
    join(symPkgDir, "candidate-instances.ndjson.gz"),
    await readFile(join(otherEnv.dir, "candidate-instances.ndjson.gz")),
  );
  await symlink(join(otherEnv.dir, "funding.json"), join(symPkgDir, "funding.json"));

  assert.throws(
    () => assertReadyInputContainedInRoot(join(symPkgDir, "sql-live-input.json"), myReadyRoot),
    /symlink escapes environment ready directory/,
  );
});

test("importReadyPackageToIsolatedDir rewrites externally referenced source packages into self-contained local packages that survive deleting the source environment", async () => {
  const baseSource = await makeCanonicalReadyPackage(101);
  const splitRoot = await mkdtemp(join(tmpdir(), "split-source-env-"));
  const splitEntryDir = join(splitRoot, "entry");
  const splitDataDir = join(splitRoot, "external-data");
  await mkdir(splitEntryDir, { recursive: true });
  await mkdir(splitDataDir, { recursive: true });

  // Place edge & funding files in external-data/, and reference them via absolute & ../ paths
  const extEdgePath = join(splitDataDir, "raw-edges.ndjson.gz");
  const extFundingPath = join(splitDataDir, "shared-funding.json");
  const extManifestPath = join(splitDataDir, "ext-manifest.json");
  await writeFile(extEdgePath, await readFile(join(baseSource.dir, "candidate-instances.ndjson.gz")));
  await writeFile(extFundingPath, await readFile(join(baseSource.dir, "funding.json")));

  const baseManifest = JSON.parse(
    await readFile(join(baseSource.dir, "fixed-edge-manifest.json"), "utf8"),
  ) as Record<string, any>;
  const extManifestBytes = Buffer.from(
    JSON.stringify({
      ...baseManifest,
      edgeFile: extEdgePath, // absolute external path!
    }) + "\n",
    "utf8",
  );
  await writeFile(extManifestPath, extManifestBytes);

  const origInput = JSON.parse(await readFile(baseSource.inputPath, "utf8")) as Record<string, any>;
  const splitInputPath = join(splitEntryDir, "sql-live-input.json");
  const splitInputBytes = Buffer.from(
    JSON.stringify({
      ...origInput,
      swaps: {
        ...origInput.swaps,
        manifest: extManifestPath, // absolute external path!
        manifestSha256: sha256Hex(extManifestBytes),
      },
      funding: {
        ...origInput.funding,
        path: "../external-data/shared-funding.json", // parent-escaping relative path!
      },
    }) + "\n",
    "utf8",
  );
  await writeFile(splitInputPath, splitInputBytes);

  // Importing into an isolated target environment rewrites & re-seals locally
  const isolatedEnv = await mkdtemp(join(tmpdir(), "isolated-target-env-"));
  const targetReadyRoot = join(isolatedEnv, "ready");
  const imported = await importReadyPackageToIsolatedDir({
    sourceReadyDir: splitInputPath,
    targetReadyRoot,
    subDirName: "local-pkg",
  });

  // Delete BOTH original source directories completely!
  await rm(baseSource.dir, { recursive: true, force: true });
  await rm(splitRoot, { recursive: true, force: true });

  // Verify the imported package STILL passes containment & loads 100% offline without source files!
  const reVerified = await verifyReadyPackage(imported.readyDir, { readyRoot: targetReadyRoot });
  assert.equal(reVerified.inputSha256, imported.inputSha256);
  assert.equal(reVerified.edgeRows, 1);
  assert.equal(reVerified.fundingOffers, 1);
  const loadedAfterDelete = await loadLiveSqlTables(imported.inputPath, imported.inputSha256);
  assert.equal(loadedAfterDelete.edges.length, 1);
  assert.equal(loadedAfterDelete.fundingAssets.length, 1);
});

test("Test 4: L0 mismatch fails closed with exit code 78 and L1-changed mid-warm failure preserves prior current.bin byte-for-byte", async () => {
  const { createServer } = await import("node:http");
  const { chmod } = await import("node:fs/promises");
  const { JsonRpcProvider, VoidSigner, getAddress } = await import("ethers");
  const { buildEffectiveMids, exportEffectiveMidReplayState } = await import("../blockscan-effective-mid.js");
  const {
    ContinuationMismatchError,
    EXIT_CONTINUATION_MISMATCH,
    LivePricingContinuationStore,
  } = await import("../blockscan-live-continuation.js");
  const { createBundleRouter } = await import("../execution/bundle-router.js");
  const { SubmissionCoordinator } = await import("../execution/submission-coordinator.js");
  const { initEvents } = await import("../events.js");
  const { TemplatePlanner } = await import("../planner/planner.js");
  const { createProfitTokenValuation } = await import("../profit-token-valuation.js");
  const { assembleLiveBlockScanRuntime, computeLiveEngineIdentity } = await import("../runtime/live-blockscan-runtime.js");

  const pkg = await makeCanonicalReadyPackage(105);
  const runRoot = await mkdtemp(join(tmpdir(), "price-warm-atomic-"));
  const logsDir = join(runRoot, "logs");
  const stateDir = join(runRoot, "state");
  const continuationDir = join(stateDir, "continuation");
  const startupCacheDir = join(stateDir, "startup-cache");
  await mkdir(logsDir, { recursive: true, mode: 0o700 });
  await mkdir(continuationDir, { recursive: true, mode: 0o700 });
  await mkdir(startupCacheDir, { recursive: true, mode: 0o700 });
  await chmod(continuationDir, 0o700);

  const executor = getAddress(addr("1"));
  const owner = getAddress(addr("2"));
  const botCode = loadBotVmRuntimeCode(owner).code;
  const anchorBlock = 105;
  const anchorHex = "0x" + anchorBlock.toString(16);
  const parentHash = "0x" + "55".repeat(32);
  let failWarmBlockRead = false;

  const rpcServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const handleOne = (item: { id: unknown; method: string; params?: unknown[] }) => {
        if (item.method === "eth_chainId") return { jsonrpc: "2.0", id: item.id, result: "0x1" };
        if (item.method === "eth_getCode") return { jsonrpc: "2.0", id: item.id, result: botCode };
        if (item.method === "eth_call") return { jsonrpc: "2.0", id: item.id, result: "0x" };
        if (item.method === "eth_getBlockByNumber") {
          if (failWarmBlockRead) {
            return { jsonrpc: "2.0", id: item.id, error: { code: -32000, message: "simulated warm block read failure" } };
          }
          return {
            jsonrpc: "2.0",
            id: item.id,
            result: {
              number: anchorHex,
              hash: CUTOFF_HASH,
              parentHash,
              nonce: "0x0000000000000000",
              sha3Uncles: HASH,
              logsBloom: "0x" + "00".repeat(256),
              transactionsRoot: HASH,
              stateRoot: HASH,
              receiptsRoot: HASH,
              miner: addr("0"),
              difficulty: "0x0",
              extraData: "0x",
              timestamp: "0x" + TIMESTAMP.toString(16),
              baseFeePerGas: "0x3b9aca00",
              gasUsed: "0x1000",
              gasLimit: "0x1c9c380",
              transactions: [],
              withdrawals: [],
            },
          };
        }
        return { jsonrpc: "2.0", id: item.id, result: "0x" };
      };
      const out = Array.isArray(body) ? body.map(handleOne) : handleOne(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((resolveListen) => rpcServer.listen(0, "127.0.0.1", resolveListen));
  const rpcPort = (rpcServer.address() as { port: number }).port;
  const rpcUrl = `http://127.0.0.1:${rpcPort}`;

  const prevFinalSim = process.env.SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD;
  process.env.SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD = "eth_simulateV1";
  const provider = new JsonRpcProvider(rpcUrl, 1, { staticNetwork: true });
  let runtime: Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>> | undefined;
  try {
    const loadedTables = await loadLiveSqlTables(pkg.inputPath, pkg.sha256);
    const sqlEdge = loadedTables.edges[0]!;
    const mockTokenEdge = {
      canonicalEdgeId: sqlEdge.candidateInstanceKey,
      instanceKey: sqlEdge.candidateInstanceKey,
      adapterId: "fixture",
      target: sqlEdge.poolAddress,
      tokenIn: sqlEdge.tokenIn,
      tokenOut: sqlEdge.tokenOut,
      slotKind: "swap",
      edgeKind: "swap",
      leavesStandingPosition: false,
    } as unknown as TokenEdge;
    const oldSrc = { number: anchorBlock, hash: CUTOFF_HASH, generation: 1 };
    const oldRawPricing = {
      sourceBlock: anchorBlock,
      sourceBlockHash: CUTOFF_HASH,
      generation: 1,
      graph: { edges: [mockTokenEdge], sourceBlock: anchorBlock, sourceBlockHash: CUTOFF_HASH, generation: 1 },
      coverage: { complete: true, compatible: true, resolvedEdgeKeys: [sqlEdge.candidateInstanceKey] },
      mids: new Map(),
      pricingStateKeyByEdgeKey: new Map([[sqlEdge.candidateInstanceKey, sqlEdge.candidateInstanceKey]]),
    };
    const oldEffective = await buildEffectiveMids({
      pricing: oldRawPricing,
      weth: WETH,
      fixedWethInput: 20_000_000_000_000_000n,
      maxInputPathHops: 4,
      gasCostWei: null,
      enumerationSpreadBps: 0,
      concurrency: 1,
      control: {},
      quote: async ({ amountIn }) => ({
        source: oldSrc,
        amountIn,
        amountOut: amountIn * 2n,
      }),
    });

    const runEnv: NodeJS.ProcessEnv = {
      ...process.env,
      SEARCHER_DRY_RUN: "1",
      SEARCHER_SUBMIT: "0",
      SEARCHER_BLOCKSCAN_SUBMIT: "0",
      SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE: "1",
      SEARCHER_ENABLE_BLOCK_SCAN: "1",
      SEARCHER_LIVE_BACKEND: "rpc",
      SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD: "eth_simulateV1",
      SEARCHER_BLOCKSCAN_ACTIVITY_MODE: "logs",
      SEARCHER_READY_ROOT: pkg.dir,
      SEARCHER_SQL_LIVE_INPUT_PATH: pkg.inputPath,
      SEARCHER_SQL_LIVE_INPUT_SHA256: pkg.sha256,
      SEARCHER_DISCOVERY_TO_BLOCK: String(anchorBlock),
      SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR: continuationDir,
      SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: "1",
      SEARCHER_BLOCKSCAN_STARTUP_CACHE_DIR: startupCacheDir,
      SEARCHER_SQL_TOPOLOGY_CACHE_FILE: join(stateDir, "sql-topology-cache.json"),
      SEARCHER_EVENTS_PATH: join(logsDir, "events.jsonl"),
      SEARCHER_BLOCKSCAN_ROUTE_EVENTS_PATH: join(logsDir, "routes.jsonl"),
      SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH: join(logsDir, "sim-reverts.jsonl"),
      SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY: "2",
      SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY: "2",
      SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY: "4",
    };

    const wallet = new VoidSigner(owner, provider);
    const atomicPolicy = resolveBlockScanAtomicPolicy(runEnv);
    const makeAssembleInput = () => ({
      env: runEnv,
      dirs: { readyDir: pkg.dir, logsDir, stateDir },
      provider,
      rpcUrl,
      botvmAddress: executor,
      walletAddress: owner,
      defaultGasUsed: 12_000_000,
      atomicPolicy,
      profitTokenValuation: createProfitTokenValuation(),
      sharedPlanner: new TemplatePlanner(),
      bundleRouter: createBundleRouter({
        dryRun: true,
        enforceDryRunEconomics: true,
        wallet,
        provider,
        botvmAddress: executor,
        defaultGasUsed: 12_000_000,
        bribePaymentMode: atomicPolicy.bribePaymentMode,
      }),
      submissionCoordinator: new SubmissionCoordinator({ blockscanPreemptMarginBps: 0 }),
      eventContext: initEvents(join(logsDir, "events.jsonl")),
      runtimeAbort: new AbortController(),
      requestRuntimeStop: {
        fatal() {},
        installDrain() {},
        shutdown() {},
        fail() {},
      },
      onSimulationFatal() {},
      isShuttingDown: () => false,
      discoveryAnchorBlock: anchorBlock,
      allowDiscoveryWindowAfterAnchor: true,
      historicalReadOnly: true,
      dryRunRecordOnly: true,
      priceWarmOnly: true,
      admitCandidateSelectors: true,
      forceRefreshSelectors: new Set([sqlEdge.selector.toLowerCase()]),
    });

    // Sub-case A: L0 mismatch fails closed with ContinuationMismatchError (exitCode === 78) and keeps current.bin intact.
    const mismatchedL0 = "c".repeat(64);
    await new LivePricingContinuationStore(continuationDir, mismatchedL0).write({
      version: 1,
      identity: mismatchedL0,
      edgePricingDigests: new Map([[sqlEdge.candidateInstanceKey, "stale-digest"]]),
      pricing: {
        version: 1,
        pricing: { ...oldRawPricing, effectiveMids: oldEffective },
        raw: oldRawPricing,
        disabledInstances: [],
        lineage: exportEffectiveMidReplayState(oldEffective),
      },
      startup: { version: 1, rows: [] },
      simRejects: { version: 1, routes: [], pools: [] },
      amounts: { version: 1, headers: [], samples: [] },
    } as never);
    const mismatchBeforeBytes = await readFile(join(continuationDir, "current.bin"));
    await assert.rejects(
      () => assembleLiveBlockScanRuntime(makeAssembleInput()),
      (err: unknown) => err instanceof ContinuationMismatchError && err.exitCode === EXIT_CONTINUATION_MISMATCH && err.exitCode === 78,
    );
    assert.deepEqual(await readFile(join(continuationDir, "current.bin")), mismatchBeforeBytes);

    // Sub-case B: L0 matches, L1 differs -> warm() fails mid-catchup -> shutdown() MUST NOT rotate or corrupt current.bin!
    await rm(continuationDir, { recursive: true, force: true });
    await mkdir(continuationDir, { recursive: true, mode: 0o700 });
    await chmod(continuationDir, 0o700);
    const matchingL0 = await computeLiveEngineIdentity({
      env: runEnv,
      botvmAddress: executor,
      walletAddress: owner,
    });
    await new LivePricingContinuationStore(continuationDir, matchingL0).write({
      version: 1,
      identity: matchingL0,
      edgePricingDigests: new Map([[sqlEdge.candidateInstanceKey, "old-l1-digest"]]),
      pricing: {
        version: 1,
        pricing: { ...oldRawPricing, effectiveMids: oldEffective },
        raw: oldRawPricing,
        disabledInstances: [],
        lineage: exportEffectiveMidReplayState(oldEffective),
      },
      startup: { version: 1, rows: [] },
      simRejects: { version: 1, routes: [], pools: [] },
      amounts: { version: 1, headers: [], samples: [] },
    } as never);
    const beforeBytes = await readFile(join(continuationDir, "current.bin"));

    runtime = await assembleLiveBlockScanRuntime(makeAssembleInput());
    failWarmBlockRead = true;
    await assert.rejects(() => runtime!.warm(anchorBlock));
    await runtime.shutdown();

    const afterBytes = await readFile(join(continuationDir, "current.bin"));
    assert.deepEqual(afterBytes, beforeBytes, "mid-catchup crash must leave current.bin byte-for-byte intact");
    const stillPrior = await new LivePricingContinuationStore(continuationDir, matchingL0).read();
    assert.ok(stillPrior !== null);
    assert.equal(stillPrior.identity, matchingL0);
    assert.deepEqual([...(stillPrior.edgePricingDigests ?? [])], [[sqlEdge.candidateInstanceKey, "old-l1-digest"]]);
    assert.equal(stillPrior.pricing.pricing.sourceBlock, anchorBlock);
  } finally {
    await runtime?.shutdown().catch(() => {});
    provider.destroy();
    await new Promise<void>((resolveClose) => rpcServer.close(() => resolveClose()));
    if (prevFinalSim === undefined) delete process.env.SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD;
    else process.env.SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD = prevFinalSim;
    await rm(runRoot, { recursive: true, force: true });
    await rm(pkg.dir, { recursive: true, force: true });
  }
});

test("live-dryrun-replay-cli imports startup config only and accesses Live exclusively via controlled readonly snapshot exporter", async () => {
  const cliSource = await readFile(
    new URL("../live-dryrun-replay-cli.ts", import.meta.url),
    "utf8",
  );
  const clientSource = await readFile(
    new URL("../runtime/live-snapshot-client.ts", import.meta.url),
    "utf8",
  );
  // Config/policy import MUST remain intact.
  assert.match(cliSource, /\bapplyReplayStartupEnvFromPackage\b/);
  assert.match(cliSource, /\bresolveSealedPackageFamilyActivation\b/);
  assert.match(cliSource, /\bresolveDisabledSelectorEnvOverrides\b/);

  // Runtime data stores (edges, price-continuation, bindings/topology caches from Live/DryRun/Acceptance) MUST NEVER be directly opened by replay.
  assert.doesNotMatch(cliSource, /\bresolvePreferredStartupPackageBinding\b/);
  assert.doesNotMatch(cliSource, /\bseedStartupPackageBindingsAndCaches\b/);
  assert.doesNotMatch(cliSource, /\bacceptanceLayout\b/);
  assert.doesNotMatch(cliSource, /unified-dryrun-runs/);
  assert.doesNotMatch(cliSource, /manual-live/);
  // Live snapshot client must only invoke the controlled read-only exporter, never open /opt/mev-cloud/manual-live directly.
  assert.match(clientSource, /\/usr\/local\/libexec\/mev-export-live-snapshot/);
  assert.doesNotMatch(clientSource, /manual-live/);
});
