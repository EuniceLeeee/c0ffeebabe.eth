import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { AbiCoder, Interface, keccak256, toUtf8Bytes } from "ethers";
import { compileTouchedSource } from "../build-selector-execution-source.js";
import {
  loadVerifiedTouchBindingsTableSync,
  mergeRule43IntoAuditReport,
  resolveEdgeGroundTruthFromSubtrees,
  TOUCH_BINDINGS_FORMAT,
  TOUCH_BINDINGS_SCHEMA_VERSION,
  TOUCH_BINDINGS_SEMANTICS,
  writeTouchBindingsTableAtomic,
  type Rule4AuditReport,
} from "../parquet-edge-touch-bindings.js";
import { mergeClaimRule43IntoAuditResult, type ClaimRule4AuditResult } from "../claim/claim-touch-bindings.js";
import {
  CLAIM_TOUCH_BINDINGS_FORMAT,
  CLAIM_TOUCH_BINDINGS_SCHEMA_VERSION,
  CLAIM_TOUCH_BINDINGS_SEMANTICS,
  loadVerifiedClaimTouchBindingsTableSync,
  writeClaimTouchBindingsTableSync,
} from "../sql-claim-tables.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import { buildSqlPoolLegResolverFromActivity } from "../sql-pool-leg-resolver.js";
import {
  isEvmExecutionRevertError,
  resolveSqlOracleTouchDependencies,
  resolveVerifiedOfflineOracleTouchFacts,
} from "../sql-oracle-touch-dependencies.js";
import {
  compileFamilyTouchedScope,
  computeTouchedEngineFingerprint,
} from "../venues/production-pool-log-scopes.js";
import type { SelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";

const abi = AbiCoder.defaultAbiCoder();
const TOKEN_A = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TOKEN_B = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const SHARED_CONTRACT = "0x1234567890abcdef1234567890abcdef12345678";
const POOL_1 = "0x2222222222222222222222222222222222222222";
const POOL_2 = "0x3333333333333333333333333333333333333333";
const FEED_CONTRACT = "0x4444444444444444444444444444444444444444";

function makeVirtualDef(
  selector: string,
  signature: string,
  touchedJson: Record<string, unknown>,
): SelectorNativeExecutionDefinition {
  const compiled = compileTouchedSource(touchedJson, { selector });
  return Object.freeze({
    format: "selector-family/v2",
    selector,
    signature,
    domain: "swap",
    ...(compiled.oracleTouch ? { oracleTouch: compiled.oracleTouch as any } : {}),
    ...(compiled.touchedScopes ? { touchedScopes: compiled.touchedScopes as any } : {}),
    programs: [],
    unsupportedReason: "virtual-test-family",
  });
}

function makeEdge(input: {
  selector: string;
  poolAddress: string;
  poolId?: string | null;
  tokenIn?: string;
  tokenOut?: string;
}): SqlPriceEdge {
  const base = {
    chainId: 1 as const,
    selector: input.selector.toLowerCase(),
    poolAddress: input.poolAddress.toLowerCase(),
    poolNamespace: input.poolId ? "contract-pool-id" : null,
    poolId: input.poolId ?? null,
    tokenIn: (input.tokenIn ?? TOKEN_A).toLowerCase(),
    tokenInId: null,
    tokenOut: (input.tokenOut ?? TOKEN_B).toLowerCase(),
    tokenOutId: null,
  };
  return { ...base, candidateInstanceKey: sqlDirectionId(base) };
}

test("Batch 2 C1: per-selector touched.json isolation prevents cross-family bleed on the same shared contract", () => {
  const sharedTopic = keccak256(toUtf8Bytes("VirtualEvent(bytes32,uint256)")).toLowerCase();
  const poolIdA = "0x" + "aa".repeat(32);
  const poolIdB = "0x" + "bb".repeat(32);

  // Family A declares SHARED_CONTRACT as non-price-external ignoring sharedTopic.
  const defA = makeVirtualDef("0x11111111", "function virtualSwapA(uint256)", {
    format: "selector-touched/v1",
    selector: "0x11111111",
    logScopes: [
      {
        address: SHARED_CONTRACT,
        scopeKind: "non-price-external",
        rules: [{ kind: "ignore", topics: [sharedTopic] }],
      },
    ],
  });
  // Family B declares the EXACT SAME SHARED_CONTRACT as pool-id-bytes32 waking topicIndex=1!
  const defB = makeVirtualDef("0x22222222", "function virtualSwapB(uint256)", {
    format: "selector-touched/v1",
    selector: "0x22222222",
    logScopes: [
      {
        address: SHARED_CONTRACT,
        scopeKind: "pool-id-bytes32",
        idFormat: "keccak-bytes32",
        rules: [{ kind: "topic-bytes32", topicIndex: 1, topics: [sharedTopic] }],
      },
    ],
  });

  const scopeA = compileFamilyTouchedScope(defA);
  const scopeB = compileFamilyTouchedScope(defB);
  assert.deepEqual(
    scopeA.poolLogScopes({ address: SHARED_CONTRACT, topics: [sharedTopic, poolIdA], data: "0x" }),
    [],
  );
  assert.deepEqual(
    scopeB.poolLogScopes({ address: SHARED_CONTRACT, topics: [sharedTopic, poolIdA], data: "0x" }),
    [poolIdA],
  );

  const edgeA = makeEdge({ selector: "0x11111111", poolAddress: POOL_1 });
  const edgeB1 = makeEdge({ selector: "0x22222222", poolAddress: POOL_2 });
  const edgeB2 = makeEdge({ selector: "0x22222222", poolAddress: POOL_2, tokenIn: TOKEN_B, tokenOut: TOKEN_A });

  const { resolver } = buildSqlPoolLegResolverFromActivity({
    edges: [edgeA, edgeB1, edgeB2],
    primaryPoolActivity: new Map([
      [edgeA.candidateInstanceKey, { on: ["call-target", "log-emitter"], assets: [TOKEN_A, TOKEN_B] }],
      [edgeB1.candidateInstanceKey, { on: ["call-target", "log-emitter"], assets: [TOKEN_A, TOKEN_B] }],
      [edgeB2.candidateInstanceKey, { on: ["call-target", "log-emitter"], assets: [TOKEN_B, TOKEN_A] }],
    ]),
    extraPoolTouches: new Map([
      [
        edgeA.candidateInstanceKey,
        [{ poolAddress: SHARED_CONTRACT, poolId: null, activity: { on: ["log-emitter"], assets: [] } }],
      ],
      [
        edgeB1.candidateInstanceKey,
        [{ poolAddress: SHARED_CONTRACT, poolId: poolIdA, activity: { on: ["pool-id-event"], assets: [] } }],
      ],
      [
        edgeB2.candidateInstanceKey,
        [{ poolAddress: SHARED_CONTRACT, poolId: poolIdB, activity: { on: ["pool-id-event"], assets: [] } }],
      ],
    ]),
    poolLogScopes: scopeA.poolLogScopes,
    familyPoolLogScopes: new Map([
      ["0x11111111", scopeA.poolLogScopes],
      ["0x22222222", scopeB.poolLogScopes],
    ]),
  });

  const hits = resolver(
    { kind: "log", address: SHARED_CONTRACT, topics: [sharedTopic, poolIdA], data: "0x" },
    { number: 1, hash: "0x" + "00".repeat(32) },
  );
  assert.deepEqual(
    hits,
    [edgeB1.candidateInstanceKey],
    "Family A must ignore sharedTopic while Family B wakes ONLY poolIdA (not edgeA, not edgeB2)",
  );
});

test("Batch 2 C1: virtual family externalCallFilters & generic routeDecoders execute with zero central TS edits", async () => {
  const virtualInvSel = "0xabcdef01";
  const def = makeVirtualDef("0x33333333", "function virtualSwapC(uint256)", {
    format: "selector-touched/v1",
    selector: "0x33333333",
    externalCallFilters: {
      sameBlockInvariantReadSelectors: [virtualInvSel],
    },
    probes: [
      {
        id: "generic-word-route",
        kind: "swap-route-info",
        call: "function routeOf(address, address) view returns (address router, bytes data)",
        args: ["$tokenIn", "$tokenOut"],
        routeDecoders: [
          {
            kind: "word-address",
            selectors: ["0x99887766"],
            wordIndex: 0,
            excludeEdgeAddresses: true,
          },
        ],
      },
    ],
  });
  const familyScope = compileFamilyTouchedScope(def);
  const edge = makeEdge({ selector: "0x33333333", poolAddress: POOL_1 });

  // Subtree calling FEED_CONTRACT purely via virtualInvSel must be skipped by family's own externalCallFilters
  const gt = resolveEdgeGroundTruthFromSubtrees({
    edge,
    subtrees: [
      {
        txHash: "0x" + "11".repeat(32),
        blockNumber: 100,
        txFrom: POOL_2,
        rootPath: "0",
        poolAddr: POOL_1,
        rootTo: POOL_1,
        rootSelector: "0x33333333",
        rootInputHead: "0x33333333",
        externalCalls: [
          { target: FEED_CONTRACT, kind: "staticcall", sel: virtualInvSel, inputHead: virtualInvSel, sender: POOL_1 },
        ],
        settledTokens: [TOKEN_A, TOKEN_B],
        subtreeLogs: [],
      },
    ],
    externalContractFacts: new Map([
      [FEED_CONTRACT, { address: FEED_CONTRACT, logCount: 10, nonErc20LogCount: 10, distinctTransferTokens: 0, sampleLog: null }],
    ]),
    leafWriteFacts: new Map(),
    poolLogScopes: familyScope.poolLogScopes,
    scopedSingletonAddresses: new Set(),
    assetScopedAddresses: new Set(),
    familyScope,
  });
  assert.equal(gt.touches.length, 0, "virtual family's declared sameBlockInvariantReadSelectors must suppress FEED_CONTRACT");

  // Generic routeDecoder (`word-address`) extracts POOL_2 without any protocol-specific TS
  const innerCalldata = "0x99887766" + abi.encode(["address"], [POOL_2]).slice(2);
  const encodedRoute = abi.encode(["address", "bytes"], [SHARED_CONTRACT, innerCalldata]);
  const oracleDeps = await resolveSqlOracleTouchDependencies({
    edges: [edge],
    declarationsBySelector: new Map([["0x33333333", def.oracleTouch!]]),
    call: async () => encodedRoute,
  });
  const addrs = (oracleDeps.get(edge.candidateInstanceKey) ?? []).map((t) => t.poolAddress).sort();
  assert.deepEqual(addrs, [SHARED_CONTRACT, POOL_2].sort());
});

test("Batch 2 C2: Oracle RPC distinguishes EVM revert (graceful null) from transient HTTP/429/timeout (fail-closed, no cache poison)", async () => {
  assert.equal(isEvmExecutionRevertError(Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION" })), true);
  assert.equal(isEvmExecutionRevertError(Object.assign(new Error("execution reverted"), { rpcCode: 3 })), true);
  assert.equal(isEvmExecutionRevertError(Object.assign(new Error("EVM error: InvalidFEOpcode"), { rpcCode: -32003 })), true);
  assert.equal(isEvmExecutionRevertError(new Error("EVM error: InvalidFEOpcode")), true);
  assert.equal(isEvmExecutionRevertError(new Error("oracle fact RPC HTTP 429")), false);
  assert.equal(isEvmExecutionRevertError(Object.assign(new Error("Too Many Requests"), { rpcCode: -32005 })), false);
  assert.equal(isEvmExecutionRevertError(new Error("header not found")), false);
  assert.equal(isEvmExecutionRevertError(new Error("socket hang up")), false);

  const def = makeVirtualDef("0x44444444", "function virtualSwapD(uint256)", {
    format: "selector-touched/v1",
    selector: "0x44444444",
    probes: [
      {
        id: "getter-probe",
        kind: "oracle-getters",
        rootCalls: [
          { to: "$pool", call: "function primaryFeed() view returns (address)" },
          { to: "$pool", call: "function optionalFeed() view returns (address)" },
        ],
      },
    ],
  });
  const edge = makeEdge({ selector: "0x44444444", poolAddress: POOL_1 });
  const primarySel = new Interface(["function primaryFeed() view returns (address)"]).getFunction("primaryFeed")!.selector.toLowerCase();
  const optionalSel = new Interface(["function optionalFeed() view returns (address)"]).getFunction("optionalFeed")!.selector.toLowerCase();

  // 1. Transient HTTP 429 must RETHROW (fail-closed)
  await assert.rejects(
    () =>
      resolveSqlOracleTouchDependencies({
        edges: [edge],
        declarationsBySelector: new Map([["0x44444444", def.oracleTouch!]]),
        call: async () => {
          throw new Error("oracle fact RPC HTTP 429 rate limit exceeded");
        },
      }),
    /429/,
  );

  // 2. Subsequent healthy call where optionalFeed reverts with CALL_EXCEPTION succeeds and resolves primaryFeed
  const resolved = await resolveSqlOracleTouchDependencies({
    edges: [edge],
    declarationsBySelector: new Map([["0x44444444", def.oracleTouch!]]),
    call: async (_to, data) => {
      if (data.toLowerCase().startsWith(primarySel)) {
        return abi.encode(["address"], [FEED_CONTRACT]);
      }
      if (data.toLowerCase().startsWith(optionalSel)) {
        throw Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION" });
      }
      throw new Error("unexpected selector");
    },
  });
  assert.deepEqual(
    (resolved.get(edge.candidateInstanceKey) ?? []).map((t) => t.poolAddress),
    [FEED_CONTRACT],
  );

  // 3. Offline HTTP helper retries transient 429 with backoff, deduplicates sibling edges, and fails closed on exhaustion.
  const origFetch = globalThis.fetch;
  const cacheDir1 = mkdtempSync(join(tmpdir(), "oracle-429-ok-"));
  const cacheDir2 = mkdtempSync(join(tmpdir(), "oracle-429-fail-"));
  try {
    const revEdge = makeEdge({ selector: "0x44444444", poolAddress: POOL_1, tokenIn: TOKEN_B, tokenOut: TOKEN_A });
    let primaryHits = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as { params?: Array<{ data?: string }> };
      const callData = String(payload.params?.[0]?.data ?? "").toLowerCase();
      if (callData.startsWith(primarySel)) {
        primaryHits += 1;
        if (primaryHits === 1) {
          return new Response("rate limit", { status: 429, headers: { "retry-after": "0" } });
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: abi.encode(["address"], [FEED_CONTRACT]) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const recovered = await resolveVerifiedOfflineOracleTouchFacts({
      rpcUrl: "http://127.0.0.1:0/mock-rpc",
      anchorBlock: 26641268,
      anchorBlockHash: "0x" + "11".repeat(32),
      cacheDir: cacheDir1,
      edges: [edge, revEdge],
      definitions: new Map([["0x44444444", def]]),
      maxRpcAttempts: 4,
      retryBaseDelayMs: 5,
    });
    assert.deepEqual([...(recovered.get(edge.candidateInstanceKey) ?? [])], [FEED_CONTRACT]);
    assert.deepEqual([...(recovered.get(revEdge.candidateInstanceKey) ?? [])], [FEED_CONTRACT]);
    assert.equal(primaryHits, 2, "must retry once on 429 and deduplicate sibling edge probes");
    assert.equal(existsSync(join(cacheDir1, "verified-oracle-touch-facts.json")), true);

    globalThis.fetch = (async () => new Response("rate limit", { status: 429 })) as typeof fetch;
    await assert.rejects(
      () =>
        resolveVerifiedOfflineOracleTouchFacts({
          rpcUrl: "http://127.0.0.1:0/mock-rpc",
          anchorBlock: 26641268,
          anchorBlockHash: "0x" + "22".repeat(32),
          cacheDir: cacheDir2,
          edges: [edge],
          definitions: new Map([["0x44444444", def]]),
          maxRpcAttempts: 3,
          retryBaseDelayMs: 5,
        }),
      /oracle fact RPC HTTP 429/,
    );
    assert.equal(
      existsSync(join(cacheDir2, "verified-oracle-touch-facts.json")),
      false,
      "exhausted 429 must fail closed without writing cache",
    );
  } finally {
    globalThis.fetch = origFetch;
    rmSync(cacheDir1, { recursive: true, force: true });
    rmSync(cacheDir2, { recursive: true, force: true });
  }
});

test("Batch 2 C3: strict Touch v2 rejects legacy v1 and header-bumped v1 tables for both Edge and Claim tables", () => {
  const dir = mkdtempSync(join(tmpdir(), "touch-v2-batch2-"));
  try {
    const edge = makeEdge({ selector: "0x128acb08", poolAddress: POOL_1 });
    const srcSha = "a".repeat(64);
    const validPath = join(dir, "valid-v2.ndjson.gz");
    const written = writeTouchBindingsTableAtomic({
      filePath: validPath,
      sourceEdgesSha256: srcSha,
      fromBlock: 100,
      toBlock: 200,
      edges: [edge],
      touchesByEdgeKey: new Map(),
      resourceKeysByEdgeKey: new Map(),
    });
    assert.equal(written.header.format, TOUCH_BINDINGS_FORMAT);
    assert.equal(written.header.schemaVersion, TOUCH_BINDINGS_SCHEMA_VERSION);
    assert.equal(written.header.bindingSemantics, TOUCH_BINDINGS_SEMANTICS);
    assert.match(written.header.engineFingerprint, /^[a-f0-9]{64}$/);
    const loaded = loadVerifiedTouchBindingsTableSync(validPath, written.sha256, {
      enforceSourceEdgesSha256: srcSha,
      enforceEngineFingerprint: computeTouchedEngineFingerprint(),
    });
    assert.equal(loaded.header.schemaVersion, 2);

    // 1. Legacy v1 table (even with matching SHA) must be rejected!
    const v1Gz = zlib.gzipSync(
      Buffer.from(
        JSON.stringify({
          format: "parquet-edge-touch-bindings/v1",
          schemaVersion: 1,
          sourceEdgesSha256: srcSha,
          fromBlock: 100,
          toBlock: 200,
          rowCount: 1,
          boundEdgeCount: 0,
          totalExtraTouches: 0,
          totalExtraResourceKeys: 0,
        }) +
          "\n" +
          JSON.stringify({ k: edge.candidateInstanceKey }) +
          "\n",
      ),
    );
    const v1Path = join(dir, "legacy-v1.ndjson.gz");
    writeFileSync(v1Path, v1Gz);
    const v1Sha = createHash("sha256").update(v1Gz).digest("hex");
    assert.throws(() => loadVerifiedTouchBindingsTableSync(v1Path, v1Sha), /v1 tables are rejected|unexpected touch bindings format/);

    // 2. Tampered header-bumped v1 table (v2 header fields faked, but row lacks v: 2) must be rejected!
    const bumpedGz = zlib.gzipSync(
      Buffer.from(
        JSON.stringify({
          format: TOUCH_BINDINGS_FORMAT,
          schemaVersion: 2,
          bindingSemantics: TOUCH_BINDINGS_SEMANTICS,
          engineFingerprint: computeTouchedEngineFingerprint(),
          touchedDigestBySelector: {},
          sourceEdgesSha256: srcSha,
          fromBlock: 100,
          toBlock: 200,
          rowCount: 1,
          boundEdgeCount: 0,
          totalExtraTouches: 0,
          totalExtraResourceKeys: 0,
        }) +
          "\n" +
          JSON.stringify({ k: edge.candidateInstanceKey }) +
          "\n",
      ),
    );
    const bumpedPath = join(dir, "bumped-v1.ndjson.gz");
    writeFileSync(bumpedPath, bumpedGz);
    const bumpedSha = createHash("sha256").update(bumpedGz).digest("hex");
    assert.throws(() => loadVerifiedTouchBindingsTableSync(bumpedPath, bumpedSha), /legacy\/unversioned touch binding row rejected/);

    // 3. Claim Touch v2 valid + v1 rejection + header-bumped rejection
    const claimPath = join(dir, "claim-v2.ndjson.gz");
    const claimWritten = writeClaimTouchBindingsTableSync(claimPath, {
      sourceClaimsSha256: "b".repeat(64),
      sourceClaimBindingsSha256: "c".repeat(64),
      fromBlock: 100,
      toBlock: 200,
      rows: [
        {
          claimInstanceKey: "claim-edge:v1:" + "d".repeat(64),
          selector: "0xbc25cf77",
          target: POOL_1,
          tokenOut: TOKEN_A,
          actionGroupKey: `v2-skim:${POOL_1}`,
          touches: [],
          resourceKeys: [POOL_1],
          quarantined: false,
        },
      ],
    });
    assert.equal(claimWritten.header.format, CLAIM_TOUCH_BINDINGS_FORMAT);
    assert.equal(claimWritten.header.schemaVersion, CLAIM_TOUCH_BINDINGS_SCHEMA_VERSION);
    assert.equal(claimWritten.header.bindingSemantics, CLAIM_TOUCH_BINDINGS_SEMANTICS);
    const claimLoaded = loadVerifiedClaimTouchBindingsTableSync(claimPath, claimWritten.sha256, {
      enforceEngineFingerprint: computeTouchedEngineFingerprint(),
    });
    assert.equal(claimLoaded.header.schemaVersion, 2);

    const claimV1Gz = zlib.gzipSync(
      Buffer.from(
        JSON.stringify({
          format: "claim-touch-bindings/v1",
          schemaVersion: 1,
          sourceClaimsSha256: "b".repeat(64),
          sourceClaimBindingsSha256: "c".repeat(64),
          fromBlock: 100,
          toBlock: 200,
          rowCount: 1,
          boundClaimCount: 1,
          quarantinedClaimCount: 0,
          totalExtraTouches: 0,
          totalExtraResourceKeys: 1,
        }) +
          "\n" +
          JSON.stringify({
            claimInstanceKey: "claim-edge:v1:" + "d".repeat(64),
            selector: "0xbc25cf77",
            target: POOL_1,
            tokenOut: TOKEN_A,
            actionGroupKey: `v2-skim:${POOL_1}`,
            touches: [],
            resourceKeys: [POOL_1],
            quarantined: false,
          }) +
          "\n",
      ),
    );
    const claimV1Path = join(dir, "claim-v1.ndjson.gz");
    writeFileSync(claimV1Path, claimV1Gz);
    const claimV1Sha = createHash("sha256").update(claimV1Gz).digest("hex");
    assert.throws(() => loadVerifiedClaimTouchBindingsTableSync(claimV1Path, claimV1Sha), /v1 tables are rejected|invalid claim-touch-bindings format/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Batch 2 C4: Gate 4.3 preserves PASS | FAIL | INCONCLUSIVE | NOT_EXECUTED across both Edge and Claim merges", () => {
  const baseEdgeReport: Rule4AuditReport = {
    passed: true,
    familyResults: new Map([
      [
        "0x128acb08",
        {
          selector: "0x128acb08",
          passed: true,
          auditedEdges: 5,
          failureReasons: [],
          failedProgramKeys: new Map(),
        },
      ],
    ]),
    globalSingletonViolations: [],
  };

  // 1. Edge INCONCLUSIVE -> passed=false, rule43Status="INCONCLUSIVE"
  const incEdge = mergeRule43IntoAuditReport(baseEdgeReport, [
    {
      contractAddress: SHARED_CONTRACT,
      selector: "0x128acb08",
      totalPhysicalPools: 4,
      evaluatedPools: 1,
      changedPools: 0,
      changeRatio: 0,
      sampledTxCount: 1,
      bestTxHash: null,
      status: "INCONCLUSIVE",
      passed: false,
    },
  ]);
  assert.equal(incEdge.passed, false);
  assert.equal(incEdge.rule43Status, "INCONCLUSIVE");
  assert.equal(incEdge.familyResults.get("0x128acb08")?.passed, false);
  assert.equal(incEdge.familyResults.get("0x128acb08")?.rule43Status, "INCONCLUSIVE");

  // 2. Edge FAIL + INCONCLUSIVE -> FAIL dominates
  const failDomEdge = mergeRule43IntoAuditReport(baseEdgeReport, [
    {
      contractAddress: SHARED_CONTRACT,
      selector: "0x128acb08",
      totalPhysicalPools: 4,
      evaluatedPools: 1,
      changedPools: 0,
      changeRatio: 0,
      sampledTxCount: 1,
      bestTxHash: null,
      status: "INCONCLUSIVE",
      passed: false,
    },
    {
      contractAddress: FEED_CONTRACT,
      selector: "0x128acb08",
      totalPhysicalPools: 6,
      evaluatedPools: 4,
      changedPools: 0,
      changeRatio: 0,
      sampledTxCount: 2,
      bestTxHash: "0x" + "22".repeat(32),
      status: "FAIL",
      passed: false,
    },
  ]);
  assert.equal(failDomEdge.passed, false);
  assert.equal(failDomEdge.rule43Status, "FAIL");
  assert.equal(failDomEdge.familyResults.get("0x128acb08")?.rule43Status, "FAIL");

  // 3. Edge NOT_EXECUTED when targets existed but 0 outcomes returned
  const notExecEdge = mergeRule43IntoAuditReport(baseEdgeReport, [], {
    expectedTargetCount: 2,
    expectedSelectors: ["0x128acb08"],
  });
  assert.equal(notExecEdge.passed, false);
  assert.equal(notExecEdge.rule43Status, "NOT_EXECUTED");
  assert.equal(notExecEdge.familyResults.get("0x128acb08")?.passed, false);

  // 4. Edge PASS
  const passEdge = mergeRule43IntoAuditReport(baseEdgeReport, [
    {
      contractAddress: SHARED_CONTRACT,
      selector: "0x128acb08",
      totalPhysicalPools: 4,
      evaluatedPools: 4,
      changedPools: 4,
      changeRatio: 1,
      sampledTxCount: 1,
      bestTxHash: "0x" + "33".repeat(32),
      status: "PASS",
      passed: true,
    },
  ]);
  assert.equal(passEdge.passed, true);
  assert.equal(passEdge.rule43Status, "PASS");
  assert.equal(passEdge.familyResults.get("0x128acb08")?.rule43Status, "PASS");

  // 5. Claim INCONCLUSIVE, FAIL > INCONCLUSIVE, NOT_EXECUTED, PASS
  const baseClaim: ClaimRule4AuditResult = {
    passed: true,
    auditedInstances: 3,
    trackableInstances: 3,
    quarantinedKeys: [],
    trackablePct: 100,
    precursorFixtureVerified: true,
    failureReasons: [],
  };
  const incClaim = mergeClaimRule43IntoAuditResult(baseClaim, [
    {
      contractAddress: SHARED_CONTRACT,
      selector: "0xbc25cf77",
      totalTargets: 3,
      evaluatedTargets: 0,
      changedTargets: 0,
      changeRatio: null,
      sampledTxCount: 0,
      bestTxHash: null,
      status: "INCONCLUSIVE",
      passed: false,
    },
  ]);
  assert.equal(incClaim.passed, false);
  assert.equal(incClaim.rule43Status, "INCONCLUSIVE");

  const notExecClaim = mergeClaimRule43IntoAuditResult(baseClaim, [], { expectedTargetCount: 1 });
  assert.equal(notExecClaim.passed, false);
  assert.equal(notExecClaim.rule43Status, "NOT_EXECUTED");

  const passClaim = mergeClaimRule43IntoAuditResult(baseClaim, [
    {
      contractAddress: SHARED_CONTRACT,
      selector: "0xbc25cf77",
      totalTargets: 3,
      evaluatedTargets: 3,
      changedTargets: 3,
      changeRatio: 1,
      sampledTxCount: 1,
      bestTxHash: "0x" + "44".repeat(32),
      status: "PASS",
      passed: true,
    },
  ]);
  assert.equal(passClaim.passed, true);
  assert.equal(passClaim.rule43Status, "PASS");
});
