import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { RuntimeAmountProgram, runtimeProgramScript } from "../../adapters/runtime-amount-program.js";
import { loadBotVmRuntimeCode, loadBotVmV3RuntimeCode } from "../../shared/executor/botvm-executor.js";
import type { EffectiveMidRow } from "../blockscan-effective-mid.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";
import {
  DEFAULT_BUILDER_ENDPOINTS,
  DEFAULT_STATE_STREAM_BUILDER_NAMES,
  DEFAULT_TITAN_EU_STREAM_BUILDER_NAMES,
  TITAN_EU_BUILDER_ENDPOINT,
  shapeBuilderBundleWirePayload,
} from "../../submitter.js";
import { BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import type { BackrunBlockHeader, BackrunPendingTxEvent } from "../backrun/types.js";
import {
  VictimOverlayEvaluator,
  type BackrunEvaluatedWave,
  type BackrunRouteCompiler,
  type PublicPammOverlaySnapshotView,
} from "../backrun/victim-evaluator.js";
import {
  assertStateStreamBundleRevertSafe,
  BuilderBundleExecutor,
  buildSafeBuilderBundlePayload,
  buildSafeStateStreamBundlePayload,
  DEFAULT_PROPAMM_BUILDER_HTTP_TIMEOUT_MS,
  encodeBuilderWireReplacementUuid,
  resolveConfiguredBuilderEndpoints,
} from "../execution/builder-bundle-channel.js";
import {
  BuilderStateStreamSource,
  DEFAULT_BOMBORA_FEE_RECIPIENT,
  DEFAULT_BUILDER_STATE_STREAM_URL,
  DEFAULT_DUAL_BUILDER_STATE_STREAM_URLS,
  DEFAULT_STATE_STREAM_VENUE_TTL_MS,
  DEFAULT_TITAN_EU_STATE_STREAM_URL,
  DEFAULT_TITAN_FEE_RECIPIENT,
  deriveStreamName,
  normalizeAssetPairKey,
  normalizeStreamTimestampMs,
  parseStateStreamJsonLossless,
  type BuilderStateStreamKeepaliveEvent,
  type BuilderStateStreamSnapshot,
  type BuilderStateStreamWebSocketLike,
} from "../orderflow/builder-state-stream-source.js";
import {
  backrunLatencyFields,
  createBackrunVictimRuntime,
  createPinnedOwnerStateReader,
  PropAmmBlockQuoteCache,
} from "../runtime/backrun-victim-runtime.js";
import { ethSimulateV1AmountFeeBasis } from "../simulator/eth-simulate-v1.js";
import type { TokenEdge } from "../planner/token-graph.js";
import {
  LatestWinsStateStreamRunner,
  LIVE_STATE_STREAM_FRAMES_SCHEMA,
  LiveStateStreamFrameRecorder,
  parseBuilderStateStreamTriggerEnv,
  startBuilderStateStreamTrigger,
} from "../runtime/builder-state-stream-trigger.js";
import {
  parseRecordedLiveStateStreamFramesJsonl,
  replayHistoricalStateStream,
} from "../backrun/state-stream-historical-replay.js";
import {
  parseBackrunTriggerConfig,
  parsePublicMempoolPammOverlayMode,
  parsePublicMempoolTriggerEnv,
} from "../runtime/public-mempool-backrun-trigger.js";
import {
  buildEthSimulateV1ExecutionInput,
  EthSimulateV1Simulator,
  validateEthSimulateV1ExecutionInput,
} from "../simulator/eth-simulate-v1.js";
import {
  computeStateDiffDigest,
  mergeExternalStateDiffWithInternal,
  normalizeStateDiffWord,
  sanitizeExternalStateOverrides,
  validateSanitizedStateDiffOverrides,
  type SanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";

const E18 = 10n ** 18n;
const EXECUTOR = "0xfF09D458a414F624Ad2B9D6277e8b5f0AcB0d4aB".toLowerCase();
const OWNER = "0x1111111111111111111111111111111111111111";
const ORACLE_DA7 = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
const ORACLE_FERMI = "0x10e1a2b600000000000000000000000000000001";
const POOL_TEMPEST = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
const POOL_STELAXIS = "0x77047af6cd8f7f84d96a020a2833d24916b75fde";
const POOL_UNI = "0x3333333333333333333333333333333333333333";
const POOL_BASE_BACK = "0x4444444444444444444444444444444444444444";
const MISSING_CREDIT_MARKER = "/nonexistent-state-stream-credit-marker.json";

const SAMPLE_HEAD: BackrunBlockHeader = {
  number: 26_606_000,
  hash: "0x" + "ab".repeat(32),
  parentHash: "0x" + "cd".repeat(32),
  timestamp: Math.floor(Date.now() / 1_000) - 2,
  baseFeePerGas: 100_000_000n,
  gasLimit: 36_000_000n,
  gasUsed: 18_000_000n,
};

function makeSwapEdge(id: string, pool: string, tokenIn: string, tokenOut: string): TokenEdge {
  return Object.freeze({
    id,
    canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
    instanceKey: `${pool.toLowerCase()}:0x9908fc8b`,
    adapterId: "selector-9908fc8b",
    target: pool.toLowerCase(),
    tokenIn: tokenIn.toLowerCase(),
    tokenOut: tokenOut.toLowerCase(),
    slotKind: "swap" as const,
    ...deriveEdgeTaxonomy("swap"),
  }) as unknown as TokenEdge;
}

function makePricingPublication(
  blockNumber: number,
  blockHash: string,
  edges: readonly TokenEdge[],
  quotes: ReadonlyArray<readonly [string, bigint, bigint]>,
) {
  const src = { number: blockNumber, hash: blockHash, generation: blockNumber };
  const byId = new Map(edges.map((e) => [e.canonicalEdgeId as string, e]));
  const rows = new Map<string, EffectiveMidRow>();
  for (const [edgeId, amountIn, amountOut] of quotes) {
    const e = byId.get(edgeId)!;
    rows.set(edgeId, {
      edgeId,
      status: "quoted",
      effectiveMid: Number(amountOut) / Number(amountIn),
      amountIn,
      amountOut,
      instanceKey: (e as unknown as { instanceKey?: string }).instanceKey ?? e.target.toLowerCase(),
      tokenIn: e.tokenIn,
      tokenOut: e.tokenOut,
    } as EffectiveMidRow);
  }
  return {
    graph: { edges },
    sourceBlock: src.number,
    sourceBlockHash: src.hash,
    generation: src.generation,
    effectiveMids: { source: src, reference: "default" as const, referenceWethInput: 1n, complete: true, wallMs: 0, rows },
  };
}

function encodeMockSolverBatchResults(
  entries: ReadonlyArray<{ readonly ok: boolean; readonly gasUsed: bigint; readonly preBal: bigint; readonly postBal: bigint }>,
): string {
  const packU256 = (v: bigint) => v.toString(16).padStart(64, "0");
  const magic = 0xba7c1001n;
  let body = packU256(BigInt(entries.length));
  for (const e of entries) {
    const item =
      packU256(magic) +
      packU256(e.ok ? 1n : 0n) +
      packU256(e.gasUsed) +
      packU256(e.preBal) +
      packU256(e.postBal) +
      packU256(0n);
    body += packU256(BigInt(item.length / 2)) + item;
  }
  return "0x" + body;
}

test("state-diff-override: 63->64 hex left-pad, strips non-stateDiff fields, blocks precompiles/WETH/protected, and internal always wins", () => {
  const shortSlot63 = "0x50337d9d0cdba36a57f44d67a71544d80968ce2a2d15ba4fd11dec3d71e43fa"; // 63 hex chars (leading zero stripped)
  assert.equal(shortSlot63.length, 2 + 63);
  assert.equal(
    normalizeStateDiffWord(shortSlot63),
    "0x050337d9d0cdba36a57f44d67a71544d80968ce2a2d15ba4fd11dec3d71e43fa",
  );
  assert.equal(normalizeStateDiffWord("0x1"), "0x" + "0".repeat(63) + "1");
  assert.equal(normalizeStateDiffWord("0x" + "a".repeat(65)), null);
  assert.equal(normalizeStateDiffWord("not-hex"), null);

  const sanitized = sanitizeExternalStateOverrides(
    {
      // Real Bombora precompile + EOA updater noise
      "0x0000000000000000000000000000000000000001": { balance: "0x31aae3b3", nonce: "0x0", stateDiff: { "0x0": "0x1" } },
      "0x00000000000000000000000000000000000000ff": { stateDiff: { "0x0": "0x1" } },
      "0xd5a685edcb60df0126fd895e9931948f2ca871dc": { balance: "0x7c07", nonce: "0xdd5" },
      // WETH and protected executor/owner must be rejected
      [ADDR.WETH]: { stateDiff: { "0x0": "0x1" } },
      [EXECUTOR]: { code: "0x6000", stateDiff: { "0x0": "0x1" } },
      [OWNER]: { balance: "0x1", stateDiff: { "0x0": "0x1" } },
      // Valid oracle with forbidden sibling fields (`state`, `balance`, `nonce`, `code`) + 63-char slot + invalid slot
      [ORACLE_DA7.toUpperCase().replace("0X", "0x")]: {
        balance: "0x0",
        nonce: "0x1",
        code: "0xdead",
        state: { "0x0": "0x999" },
        stateDiff: {
          [shortSlot63]: "0xABC",
          "0xbad_slot": "0x1",
        },
      },
    },
    [EXECUTOR, OWNER],
  );

  assert.equal(sanitized.addressCount, 1);
  assert.equal(sanitized.slotCount, 1);
  assert.equal(sanitized.droppedAccounts, 6);
  assert.equal(sanitized.droppedNonStateDiffFields, 6); // 2 on EOA + 4 on ORACLE_DA7
  assert.equal(sanitized.droppedSlots, 1);
  assert.deepEqual(sanitized.stateDiff, {
    [ORACLE_DA7]: {
      "0x050337d9d0cdba36a57f44d67a71544d80968ce2a2d15ba4fd11dec3d71e43fa":
        "0x0000000000000000000000000000000000000000000000000000000000000abc",
    },
  });

  // Merge order: external emits ONLY `{ stateDiff }`, internal always wins even if address appears in external
  const merged = mergeExternalStateDiffWithInternal(
    {
      [ORACLE_DA7]: { ["0x" + "0".repeat(64)]: "0x" + "0".repeat(63) + "7" },
      [OWNER]: { ["0x" + "0".repeat(64)]: "0x" + "0".repeat(63) + "9" },
    },
    {
      [OWNER]: { balance: "0x1234" },
      [EXECUTOR]: { code: "0x6001" },
    },
    [EXECUTOR],
  );
  assert.deepEqual(merged[OWNER], { balance: "0x1234" });
  assert.deepEqual(merged[EXECUTOR], { code: "0x6001" });
  assert.deepEqual(merged[ORACLE_DA7], {
    stateDiff: { ["0x" + "0".repeat(64)]: "0x" + "0".repeat(63) + "7" },
  });
  assert.equal("state" in (merged[ORACLE_DA7] as Record<string, unknown>), false);

  // Deterministic digest independent of object key order
  const d1 = computeStateDiffDigest({
    [ORACLE_FERMI]: { ["0x" + "2".repeat(64)]: "0x" + "b".repeat(64) },
    [ORACLE_DA7]: { ["0x" + "1".repeat(64)]: "0x" + "a".repeat(64) },
  });
  const d2 = computeStateDiffDigest({
    [ORACLE_DA7]: { ["0x" + "1".repeat(64)]: "0x" + "a".repeat(64) },
    [ORACLE_FERMI]: { ["0x" + "2".repeat(64)]: "0x" + "b".repeat(64) },
  });
  assert.equal(d1, d2);
  assert.equal(computeStateDiffDigest(undefined), "none");
  assert.equal(computeStateDiffDigest({}), "none");

  assert.throws(
    () => validateSanitizedStateDiffOverrides({ [OWNER]: { ["0x" + "0".repeat(64)]: "0x" + "1".repeat(64) } }, [OWNER]),
    /protected stateDiff collision/,
  );
  assert.throws(
    () => validateSanitizedStateDiffOverrides({ [ORACLE_DA7]: {} }),
    /empty stateDiff slot map/,
  );
});

test("EthSimulateV1Simulator: Schema 11/12 validation, 2ms batch groupKey isolation, startup template isolation, and Wave 2 static lowering stateDiff preservation", async () => {
  const runtimeImg = loadBotVmRuntimeCode(OWNER);
  const diffA: SanitizedStateDiffOverrides = {
    [ORACLE_DA7]: { ["0x" + "1".repeat(64)]: "0x" + "a".repeat(64) },
  };
  const diffB: SanitizedStateDiffOverrides = {
    [ORACLE_DA7]: { ["0x" + "1".repeat(64)]: "0x" + "b".repeat(64) },
  };
  const source = { number: SAMPLE_HEAD.number, hash: SAMPLE_HEAD.hash, generation: SAMPLE_HEAD.number };
  const header = { ...SAMPLE_HEAD, transactionHashes: [] };

  // 1. Schema 11 (execute) & 12 (raw) build + round-trip validateEthSimulateV1ExecutionInput
  const rawSafeScriptHex = ethers.hexlify(
    runtimeProgramScript(new RuntimeAmountProgram().constant(1, 10n).bytes(), 20n),
  );
  const abiInput = buildEthSimulateV1ExecutionInput({
    source,
    header,
    executor: EXECUTOR,
    owner: OWNER,
    profitToken: ADDR.WETH,
    scriptHex: rawSafeScriptHex,
    executorRuntimeCode: runtimeImg,
    extraStateDiffOverrides: diffA,
  });
  assert.equal(abiInput.schemaVersion, 11);
  assert.deepEqual(
    (abiInput.simulateParams[0].blockStateCalls[0].stateOverrides as Record<string, unknown>)[ORACLE_DA7],
    { stateDiff: diffA[ORACLE_DA7] },
  );
  const roundTripAbi = validateEthSimulateV1ExecutionInput(JSON.parse(JSON.stringify(abiInput)));
  assert.equal(roundTripAbi.schemaVersion, 11);

  const rawInput = buildEthSimulateV1ExecutionInput({
    source,
    header,
    executor: EXECUTOR,
    owner: OWNER,
    profitToken: ADDR.WETH,
    scriptHex: rawSafeScriptHex,
    executorRuntimeCode: runtimeImg,
    executionEntry: "raw",
    extraStateDiffOverrides: diffA,
  });
  assert.equal(rawInput.schemaVersion, 12);
  const roundTripRaw = validateEthSimulateV1ExecutionInput(JSON.parse(JSON.stringify(rawInput)));
  assert.equal(roundTripRaw.schemaVersion, 12);

  // Tampering extraStateDiffOverrides fails validation fail-closed
  const tampered = JSON.parse(JSON.stringify(abiInput));
  tampered.extraStateDiffOverrides[ORACLE_DA7]["0x" + "1".repeat(64)] = "0x" + "f".repeat(64);
  assert.throws(() => validateEthSimulateV1ExecutionInput(tampered), /invalid final simulation execution input/);

  // 2. Mock local HTTP RPC server testing 2ms batch groupKey isolation + Wave 2 lowering preservation
  const balanceTag = ethers.keccak256(ethers.toUtf8Bytes("mev.static-balance-observer.result.v3"));
  const obsReturn = (bal: bigint) => balanceTag + bal.toString(16).padStart(64, "0");
  const seenSimRequests: Array<{ method: string; stateOverrides: Record<string, unknown>; callCount: number }> = [];

  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (body.method === "eth_call") {
        // Warm allowance query -> return MaxUint256
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x" + "f".repeat(64) }));
        return;
      }
      if (body.method === "debug_traceCall") {
        const opts = body.params?.[2] ?? {};
        seenSimRequests.push({
          method: "debug_traceCall",
          stateOverrides: opts.stateOverrides ?? {},
          callCount: 1,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { type: "CALL", from: OWNER, to: EXECUTOR, calls: [] } }));
        return;
      }

      const blockCall = body.params[0].blockStateCalls[0];
      const calls: Array<{ data: string; to?: string }> = blockCall.calls;
      const stateOverrides = (blockCall.stateOverrides ?? {}) as Record<string, unknown>;
      seenSimRequests.push({ method: "eth_simulateV1", stateOverrides, callCount: calls.length });

      // Standalone execution: [preObs, mainCall, postObs] (3 calls, 0 prefixCalls)
      if (calls.length === 3) {
        const hasDiffA =
          (stateOverrides[ORACLE_DA7] as { stateDiff?: Record<string, string> } | undefined)?.stateDiff?.[
            "0x" + "1".repeat(64)
          ] === "0x" + "a".repeat(64);
        const botData = calls[1]!.data;
        const isLowered = botData.toLowerCase().startsWith("0x061cf194") || botData.length < 800;
        const botGas = isLowered ? 135_000n : 255_000n;
        const preWeth = 2_000_000_000_000_000_000n;
        const grossProfit = hasDiffA ? 150_000_000_000_000n : 0n;
        const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
        const padAddr = (a: string) => "0x" + a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
        const padU256 = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");
        const logs = hasDiffA
          ? [
              { address: ADDR.WETH, topics: [transferTopic, padAddr(EXECUTOR), padAddr(POOL_UNI)], data: padU256(E18) },
              { address: ADDR.USDC, topics: [transferTopic, padAddr(POOL_UNI), padAddr(EXECUTOR)], data: padU256(3_000_000_000n) },
              { address: ADDR.USDC, topics: [transferTopic, padAddr(EXECUTOR), padAddr(POOL_TEMPEST)], data: padU256(3_000_000_000n) },
              { address: ADDR.WETH, topics: [transferTopic, padAddr(POOL_TEMPEST), padAddr(EXECUTOR)], data: padU256(E18 + grossProfit) },
            ]
          : [];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: [
              {
                number: "0x" + (SAMPLE_HEAD.number + 1).toString(16),
                timestamp: "0x" + (SAMPLE_HEAD.timestamp + 12).toString(16),
                gasLimit: "0x" + SAMPLE_HEAD.gasLimit.toString(16),
                baseFeePerGas: "0x" + SAMPLE_HEAD.baseFeePerGas.toString(16),
                parentHash: SAMPLE_HEAD.hash,
                calls: [
                  { status: "0x1", gasUsed: "0x8000", returnData: obsReturn(preWeth) },
                  {
                    status: hasDiffA ? "0x1" : "0x0",
                    gasUsed: "0x" + botGas.toString(16),
                    returnData: "0x",
                    ...(hasDiffA ? { logs } : { error: { code: 3, message: "execution reverted" } }),
                  },
                  { status: "0x1", gasUsed: "0x8000", returnData: obsReturn(preWeth + grossProfit) },
                ],
              },
            ],
          }),
        );
        return;
      }

      // StartupPrefixBatch calls (BatchProbe owner code sends calls to OWNER with encodeStartupBatchCalldata)
      if (calls.length >= 1 && calls[0]!.to?.toLowerCase() === OWNER && !calls[0]!.data.startsWith("0x061cf194")) {
        const isStartup = Boolean(
          (stateOverrides[OWNER] as { code?: string } | undefined)?.code &&
            Object.keys(stateOverrides).some((k) => {
              const lc = k.toLowerCase();
              return lc !== OWNER && lc !== EXECUTOR && lc !== ORACLE_DA7;
            }),
        );
        if (isStartup) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: [
                {
                  number: "0x" + (SAMPLE_HEAD.number + 1).toString(16),
                  timestamp: "0x" + (SAMPLE_HEAD.timestamp + 12).toString(16),
                  gasLimit: "0x" + SAMPLE_HEAD.gasLimit.toString(16),
                  baseFeePerGas: "0x" + SAMPLE_HEAD.baseFeePerGas.toString(16),
                  parentHash: SAMPLE_HEAD.hash,
                  calls: calls.map(() => ({
                    status: "0x1",
                    gasUsed: "0x40000",
                    returnData: "0x",
                  })),
                },
              ],
            }),
          );
          return;
        }
      }

      // Coalesced SolverBatchProbe calls (0 prefixCalls): return 2 successful items per batch call
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: [
            {
              number: "0x" + (SAMPLE_HEAD.number + 1).toString(16),
              timestamp: "0x" + (SAMPLE_HEAD.timestamp + 12).toString(16),
              gasLimit: "0x" + SAMPLE_HEAD.gasLimit.toString(16),
              baseFeePerGas: "0x" + SAMPLE_HEAD.baseFeePerGas.toString(16),
              parentHash: SAMPLE_HEAD.hash,
              calls: calls.map(() => ({
                status: "0x1",
                gasUsed: "0x40000",
                returnData: encodeMockSolverBatchResults([
                  { ok: true, gasUsed: 255_000n, preBal: 2n * E18, postBal: 2n * E18 + 150_000_000_000_000n },
                  { ok: true, gasUsed: 255_000n, preBal: 2n * E18, postBal: 2n * E18 + 150_000_000_000_000n },
                ]),
              })),
            },
          ],
        }),
      );
    });
  });

  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const sim = new EthSimulateV1Simulator(
    `http://127.0.0.1:${port}`,
    EXECUTOR,
    OWNER,
    loadBotVmV3RuntimeCode(OWNER),
    true,
    undefined,
    { solverBatchProbe: true, staticLowering: true },
  );

  try {
    const { concatBytes, uint24ToBytes, uint256ToBytes } = await import("../../encoder.js");
    const abi = ethers.AbiCoder.defaultAbiCoder();
    const templateBytes = ethers.getBytes("0x38ed1739" + abi.encode(["uint256", "address"], [0n, EXECUTOR]).slice(2));
    const mkProg = (tokIn: string, pool: string) =>
      ethers.hexlify(
        concatBytes(
          Uint8Array.of(1),
          Uint8Array.of(4),
          ethers.getBytes(tokIn),
          ethers.getBytes(pool),
          Uint8Array.of(0),
          uint256ToBytes(ethers.MaxUint256),
          Uint8Array.of(1),
          ethers.getBytes(pool),
          Uint8Array.of(0, 255, 0, 0, 0, 0, 0, 0, 1),
          uint24ToBytes(4),
          Uint8Array.of(0),
          uint24ToBytes(templateBytes.length),
          templateBytes,
        ),
      );
    const flowPlan = {
      root: {
        adapterId: "runtime-amount-flow",
        target: EXECUTOR,
        tokenIn: ADDR.WETH,
        tokenOut: ADDR.WETH,
        amount: E18,
        params: {
          legs: JSON.stringify([
            { tokenIn: ADDR.WETH, tokenOut: ADDR.USDC, program: mkProg(ADDR.WETH, POOL_UNI) },
            { tokenIn: ADDR.USDC, tokenOut: ADDR.WETH, program: mkProg(ADDR.USDC, POOL_TEMPEST) },
          ]),
          quoteToleranceRawUnits: 0n,
          minimumReturn: E18 + 1n,
        },
        children: [],
      },
      netProfit: 0n,
      profitToken: ADDR.WETH,
      flashAmount: E18,
      templateName: "test-state-stream-flow",
    };

    const flowPlan2 = {
      ...flowPlan,
      flashAmount: 2n * E18,
      root: {
        ...flowPlan.root,
        amount: 2n * E18,
        params: {
          ...flowPlan.root.params,
          minimumReturn: 2n * E18 + 1n,
        },
      },
    };

    // P0: 2ms concurrent calls with diffA vs diffB MUST split into 2 separate RPC envelopes (never cross-talk!)
    const [a1, a2, b1, b2] = await Promise.all([
      sim.simulate(flowPlan, { source, header, captureAmountEvidence: true, extraStateDiffOverrides: diffA, signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 }),
      sim.simulate(flowPlan2, { source, header, captureAmountEvidence: true, extraStateDiffOverrides: diffA, signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 }),
      sim.simulate(flowPlan, { source, header, captureAmountEvidence: true, extraStateDiffOverrides: diffB, signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 }),
      sim.simulate(flowPlan2, { source, header, captureAmountEvidence: true, extraStateDiffOverrides: diffB, signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 }),
    ]);
    assert.equal(a1.success, true);
    assert.equal(a2.success, true);
    assert.equal(b1.success, true);
    assert.equal(b2.success, true);
    assert.equal(seenSimRequests.length, 2, "diffA and diffB must NEVER coalesce into one RPC envelope");
    const seenVals = new Set(
      seenSimRequests.map(
        (r) =>
          (r.stateOverrides[ORACLE_DA7] as { stateDiff?: Record<string, string> } | undefined)?.stateDiff?.[
            "0x" + "1".repeat(64)
          ],
      ),
    );
    assert.deepEqual(seenVals, new Set(["0x" + "a".repeat(64), "0x" + "b".repeat(64)]));

    // P0: Wave 2 tryLowerProfitablePlan MUST forward extraStateDiffOverrides (mock returns revert without diffA!)
    seenSimRequests.length = 0;
    const unlowered = await sim.simulate(flowPlan, {
      source,
      header,
      captureAmountEvidence: false,
      extraStateDiffOverrides: diffA,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
    });
    assert.equal(unlowered.success, true);
    assert.equal(unlowered.gasUsed, 255_000n);

    const lowered = await sim.tryLowerProfitablePlan(flowPlan, unlowered, {
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
    });
    assert.notEqual(lowered, unlowered, "Wave 2 static lowering must succeed using preserved extraStateDiffOverrides");
    assert.equal(lowered.gasUsed, 135_000n);
    // Confirm lowered re-verification RPC carried diffA
    const loweredReverify = seenSimRequests.filter((r) => r.method === "eth_simulateV1").at(-1)!;
    assert.equal(
      (loweredReverify.stateOverrides[ORACLE_DA7] as { stateDiff?: Record<string, string> } | undefined)?.stateDiff?.[
        "0x" + "1".repeat(64)
      ],
      "0x" + "a".repeat(64),
    );

    // P0: simulateStartupPrefixBatch sequential calls with diffA then diffB must NOT cross-contaminate via cachedStartupTemplate
    seenSimRequests.length = 0;
    const startupInput = {
      amount: 20_000_000_000_000_000n,
      legs: [{ tokenIn: ADDR.WETH, tokenOut: ADDR.USDC, program: mkProg(ADDR.WETH, POOL_UNI) }],
    };
    await sim.simulateStartupPrefixBatch(
      [startupInput, startupInput],
      { source, header, prefixCalls: [], extraStateDiffOverrides: diffA },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 },
    ).catch(() => {});
    const seenStartupA = seenSimRequests.filter((r) => r.method === "eth_simulateV1")[0];
    assert.ok(seenStartupA, "first startup prefix batch RPC must execute");
    assert.equal(
      (seenStartupA.stateOverrides[ORACLE_DA7] as { stateDiff?: Record<string, string> } | undefined)?.stateDiff?.[
        "0x" + "1".repeat(64)
      ],
      "0x" + "a".repeat(64),
    );

    seenSimRequests.length = 0;
    await sim.simulateStartupPrefixBatch(
      [startupInput, startupInput],
      { source, header, prefixCalls: [], extraStateDiffOverrides: diffB },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 },
    ).catch(() => {});
    const seenStartupB = seenSimRequests.filter((r) => r.method === "eth_simulateV1")[0];
    assert.ok(seenStartupB, "second startup prefix batch RPC must execute");
    assert.equal(
      (seenStartupB.stateOverrides[ORACLE_DA7] as { stateDiff?: Record<string, string> } | undefined)?.stateDiff?.[
        "0x" + "1".repeat(64)
      ],
      "0x" + "b".repeat(64),
    );
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("BuilderStateStreamSource + LatestWinsStateStreamRunner: slot-level deep merge on shared 0xda7afeed, ns timestamps, TTL eviction, dedup, Latest-Wins coalescing & block-flip guards", async () => {
  const nowMs = 1_796_985_000_000;
  assert.equal(normalizeStreamTimestampMs(1_796_985_000_123_000_000, 0), 1_796_985_000_123);
  assert.equal(normalizeStreamTimestampMs("1796985000123000000", 0), 1_796_985_000_123);
  assert.equal(normalizeStreamTimestampMs(1_796_985_000_123_000, 0), 1_796_985_000_123);
  assert.equal(normalizeStreamTimestampMs(1_796_985_000, 0), 1_796_985_000_000);

  const src = new BuilderStateStreamSource({
    wsUrl: DEFAULT_BUILDER_STATE_STREAM_URL,
    venueTtlMs: 24_000,
    protectedAddresses: [OWNER, EXECUTOR],
  });
  assert.equal(src.streamName, "bombora");

  const shortStelaxisSlot = "0x50337d9d0cdba36a57f44d67a71544d80968ce2a2d15ba4fd11dec3d71e43fa";
  const tempestSlot = "0xeb9c89dd3051d2e143879a0f0c69617153ad0a4e3df124697b89630ffe0527b0";

  // Frame 1: Tempest + Stelaxis BOTH write different slots to the SAME 0xda7afeed contract + EOA + precompile 0x01
  const snap1 = src.ingestMessage(
    {
      venues: [
        {
          timestamp: nowMs * 1_000_000,
          pricedAddresses: [POOL_TEMPEST],
          stateOverride: {
            "0xd5a685edcb60df0126fd895e9931948f2ca871dc": { balance: "0x7c07", nonce: "0xdd5" },
            [ORACLE_DA7]: { balance: "0x0", nonce: "0x1", stateDiff: { [tempestSlot]: "0x1111" } },
          },
        },
        {
          timestamp: nowMs * 1_000_000,
          pricedAddresses: [POOL_STELAXIS],
          stateOverride: {
            "0x0000000000000000000000000000000000000001": { balance: "0x31aae3", nonce: "0x0" },
            [ORACLE_DA7]: { balance: "0x0", nonce: "0x1", stateDiff: { [shortStelaxisSlot]: "0x2222" } },
          },
        },
      ],
    },
    nowMs,
  );
  assert.ok(snap1);
  assert.equal(snap1.activeVenueCount, 2);
  assert.equal(snap1.slotCount, 2, "Tempest and Stelaxis slots on shared 0xda7afeed MUST coexist via slot-level deep merge");
  assert.equal(snap1.mergedStateDiff[ORACLE_DA7]?.[tempestSlot], "0x" + "0".repeat(60) + "1111");
  assert.equal(
    snap1.mergedStateDiff[ORACLE_DA7]?.["0x050337d9d0cdba36a57f44d67a71544d80968ce2a2d15ba4fd11dec3d71e43fa"],
    "0x" + "0".repeat(60) + "2222",
  );
  assert.equal(snap1.mergedStateDiff["0x0000000000000000000000000000000000000001"], undefined);

  // Duplicate unchanged frame is dropped
  const dup = src.ingestMessage(
    {
      venues: [
        {
          timestamp: (nowMs + 100) * 1_000_000,
          pricedAddresses: [POOL_TEMPEST],
          stateOverride: { [ORACLE_DA7]: { stateDiff: { [tempestSlot]: "0x1111" } } },
        },
      ],
    },
    nowMs + 100,
  );
  assert.equal(dup, null);
  assert.equal(src.duplicateFramesDropped, 1);

  // Stale venue (> 24s old) dropped
  const stale = src.ingestMessage(
    {
      venues: [
        {
          timestamp: (nowMs - 30_000) * 1_000_000,
          pricedAddresses: [POOL_UNI],
          stateOverride: { [ORACLE_FERMI]: { stateDiff: { "0x0": "0x1" } } },
        },
      ],
    },
    nowMs + 200,
  );
  assert.equal(stale, null);
  assert.equal(src.staleVenuesDropped, 1);

  // Advance +25s: Tempest expires, Stelaxis refreshes -> only Stelaxis survives
  const snap2 = src.ingestMessage(
    {
      venues: [
        {
          timestamp: (nowMs + 25_000) * 1_000_000,
          pricedAddresses: [POOL_STELAXIS],
          stateOverride: { [ORACLE_DA7]: { stateDiff: { [shortStelaxisSlot]: "0x3333" } } },
        },
      ],
    },
    nowMs + 25_000,
  );
  assert.ok(snap2);
  assert.equal(snap2.activeVenueCount, 1);
  assert.equal(snap2.slotCount, 1);
  assert.equal(src.expiredVenuesEvicted, 1);
  assert.equal(snap2.mergedStateDiff[ORACLE_DA7]?.[tempestSlot], undefined);

  // Latest-Wins coalescing: frames 2 & 3 arriving while frame 1 is in flight get dropped; only frame 1 & frame 4 run!
  const evaluatedSeqs: number[] = [];
  let releaseFirst!: () => void;
  const firstInFlight = new Promise<void>((r) => {
    releaseFirst = r;
  });
  let headRef: BackrunBlockHeader = { ...SAMPLE_HEAD };
  let overlayBlockRef = SAMPLE_HEAD.number;
  const wavesOut: BackrunEvaluatedWave[] = [];
  let clock = nowMs + 150;
  const latency: string[] = [];

  const runner = new LatestWinsStateStreamRunner({
    victimRuntime: {
      currentHead: () => headRef,
      graph: {
        get currentSourceBlock() {
          return overlayBlockRef;
        },
        quotedEdgeCount: 100,
        standbyEdgeCount: 2,
      },
      resolveStateStreamEdges: () => ({
        pricedEdgeIds: ["edge-1"],
        stateDiffEdgeIds: [],
        skippedBlockMismatch: false,
      }),
      evaluateStateOverride: async (input) => {
        evaluatedSeqs.push(input.snapshotSeq);
        if (input.snapshotSeq === 1) {
          await firstInFlight;
        }
        await input.onWaveReady?.({
          wave: 1,
          victimTxHash: ethers.id(`sig:${input.snapshotSeq}`),
          targetBlock: input.head!.number + 1,
          replacementUuid: `state-stream:bombora:${input.head!.number + 1}`,
          edgeIds: ["edge-1"],
          amountInWeth: E18,
          executeCalldataHex: "0x05",
          sweepCalldataHex: "0x05",
          expectedGrossProfitWeth: 200_000_000_000_000n,
          expectedBaseGasCostWei: 20_000_000_000_000n,
          coinbaseBidWei: 150_000_000_000_000n,
          expectedNetProfitWei: 30_000_000_000_000n,
          gasUsed: 200_000n,
          nextBaseFeePerGas: 100_000_000n,
          evalMs: 5,
        });
        return {
          victimTxHash: ethers.id(`sig:${input.snapshotSeq}`),
          outcome: "profitable_opportunity",
          targetBlock: input.head!.number + 1,
          timingsMs: { total: 5 },
        };
      },
    },
    evalTimeoutMs: 180,
    maxProbeEdges: 128,
    nowMs: () => clock,
    onReport: (_, report, times) => { latency.push(backrunLatencyFields(report, times)); },
    onWave: async (w) => {
      wavesOut.push(w);
    },
  });

  const mkSnap = (seq: number): BuilderStateStreamSnapshot => ({ ...snap2, seq });
  runner.enqueue(mkSnap(1));
  runner.enqueue(mkSnap(2));
  runner.enqueue(mkSnap(3));
  clock += 10;
  runner.enqueue(mkSnap(4));
  clock += 20;
  releaseFirst();
  await new Promise((r) => setTimeout(r, 30));

  assert.deepEqual(evaluatedSeqs, [1, 4], "intermediate frames 2 & 3 must be dropped under Latest-Wins");
  assert.equal(runner.coalescedReplaced, 2);
  assert.equal(wavesOut.length, 2);
  assert.ok(latency[1]!.includes(`queuedAtMs=${clock - 20} evalStartedAtMs=${clock} queueMs=20 firstWaveReadyAtMs=${clock}`));

  // Head-vs-overlay block mismatch drops cleanly without calling evaluateStateOverride
  overlayBlockRef = SAMPLE_HEAD.number - 1;
  runner.enqueue(mkSnap(5));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(runner.blockMismatchDropped, 1);
  assert.deepEqual(evaluatedSeqs, [1, 4]);

  // Post-eval block flip drops stale wave before onWave
  overlayBlockRef = SAMPLE_HEAD.number;
  let releaseFlip!: () => void;
  const flipGate = new Promise<void>((r) => {
    releaseFlip = r;
  });
  const flipRunner = new LatestWinsStateStreamRunner({
    victimRuntime: {
      currentHead: () => headRef,
      graph: {
        get currentSourceBlock() {
          return overlayBlockRef;
        },
        quotedEdgeCount: 100,
        standbyEdgeCount: 2,
      },
      resolveStateStreamEdges: () => ({ pricedEdgeIds: ["edge-1"], stateDiffEdgeIds: [], skippedBlockMismatch: false }),
      evaluateStateOverride: async (input) => {
        await flipGate;
        await input.onWaveReady?.({
          wave: 1,
          victimTxHash: ethers.id("stale-wave"),
          targetBlock: input.head!.number + 1,
          replacementUuid: `state-stream:bombora:${input.head!.number + 1}`,
          edgeIds: ["edge-1"],
          amountInWeth: E18,
          executeCalldataHex: "0x05",
          sweepCalldataHex: "0x05",
          expectedGrossProfitWeth: 200_000_000_000_000n,
          expectedBaseGasCostWei: 20_000_000_000_000n,
          coinbaseBidWei: 150_000_000_000_000n,
          expectedNetProfitWei: 30_000_000_000_000n,
          gasUsed: 200_000n,
          nextBaseFeePerGas: 100_000_000n,
          evalMs: 5,
        });
        return { victimTxHash: ethers.id("stale-wave"), outcome: "profitable_opportunity", targetBlock: input.head!.number + 1, timingsMs: { total: 5 } };
      },
    },
    evalTimeoutMs: 180,
    maxProbeEdges: 128,
    nowMs: () => nowMs + 150,
    onWave: async () => {
      throw new Error("stale pre-block-flip wave must NOT be dispatched");
    },
  });
  flipRunner.enqueue(mkSnap(6));
  headRef = { ...SAMPLE_HEAD, number: SAMPLE_HEAD.number + 1 };
  releaseFlip();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(flipRunner.staleBlockPostEvalDropped, 1);
  runner.stop();
  flipRunner.stop();
});

test("BackrunOverlayGraph.ensureStandbySlots wakes unquoted PropAMM edges lock-free (0 Rust edits) and preserves standby slots across demotion", () => {
  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const eUniWethToUsdc = makeSwapEdge("uni-weth-usdc", POOL_UNI, ADDR.WETH, ADDR.USDC);
  const eBaseUsdcToWeth = makeSwapEdge("base-usdc-weth", POOL_BASE_BACK, ADDR.USDC, ADDR.WETH);
  const ePropUsdcToWeth = makeSwapEdge("prop-tempest-usdc-weth", POOL_TEMPEST, ADDR.USDC, ADDR.WETH);

  const edges = Object.freeze([eUniWethToUsdc, eBaseUsdcToWeth, ePropUsdcToWeth]);
  const mkSnap = (block: number, includePropQuote: boolean) =>
    makePricingPublication(block, "0x" + block.toString(16).padStart(64, "0"), edges, [
      [eUniWethToUsdc.canonicalEdgeId as string, E18, 3_000_000_000n],
      [eBaseUsdcToWeth.canonicalEdgeId as string, 3_000_000_000n, 999_000_000_000_000_000n],
      ...(includePropQuote
        ? ([[ePropUsdcToWeth.canonicalEdgeId as string, 3_000_000_000n, 998_000_000_000_000_000n]] as const)
        : []),
    ]);

  // Base block N: PropAMM edge has NO base quote (reverts SP without stateDiff)
  graph.applyPricing(mkSnap(100, false) as never);
  assert.equal(graph.quotedEdgeCount, 2);
  assert.equal(graph.getQuote(ePropUsdcToWeth.id), undefined);

  // Without ensureStandbySlots: unquoted edge has no Rust slot -> 0 cycles
  const beforeStandby = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: ePropUsdcToWeth.id, amountIn: 3_000_000_000n, amountOut: 1_020_000_000_000_000_000n }],
    { fundingTokens: [ADDR.WETH], maxHops: 4, minSpreadBps: 5, onlyImprovedSignals: true, requireOverlayEdge: true },
  );
  assert.equal(beforeStandby.candidates.length, 0);

  // Allocate standby slot -> base quotedEdgeCount remains 2 (invisible to base DFS), overlay wakes it up immediately!
  const allocated = graph.ensureStandbySlots([ePropUsdcToWeth.id]);
  assert.equal(allocated, 1);
  assert.equal(graph.quotedEdgeCount, 2);
  assert.equal(graph.standbyEdgeCount, 1);

  const afterStandby = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: ePropUsdcToWeth.id, amountIn: 3_000_000_000n, amountOut: 1_020_000_000_000_000_000n }],
    { fundingTokens: [ADDR.WETH], maxHops: 4, minSpreadBps: 5, onlyImprovedSignals: true, requireOverlayEdge: true },
  );
  assert.ok(afterStandby.candidates.length >= 1, "standby PropAMM edge must wake up in lock-free Rust overlay DFS");
  assert.ok(
    afterStandby.candidates[0]!.edgeIds.includes(ePropUsdcToWeth.id),
    "cycle must include the awakened standby PropAMM edge",
  );
  assert.ok(afterStandby.candidates[0]!.spreadBps >= 190);

  // Verify standby slot survives quote-present -> quote-removed demotion across blocks
  graph.applyPricing(mkSnap(101, true) as never);
  assert.equal(graph.quotedEdgeCount, 3);
  graph.applyPricing(mkSnap(102, false) as never);
  assert.equal(graph.quotedEdgeCount, 2);
  const afterDemote = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: ePropUsdcToWeth.id, amountIn: 3_000_000_000n, amountOut: 1_030_000_000_000_000_000n }],
    { fundingTokens: [ADDR.WETH], maxHops: 4, minSpreadBps: 5, onlyImprovedSignals: true, requireOverlayEdge: true },
  );
  assert.ok(afterDemote.candidates.length >= 1, "demoted standby slot must stay pinned and wake up on overlay");
});

test("VictimOverlayEvaluator.evaluateStateOverride skips Round 1, injects stateDiff with prefixCalls=[], wakes standby edge, and emits deterministic per-block replacementUuid", async () => {
  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const eUniWethToUsdc = makeSwapEdge("uni-weth-usdc", POOL_UNI, ADDR.WETH, ADDR.USDC);
  const eBaseUsdcToWeth = makeSwapEdge("base-usdc-weth", POOL_BASE_BACK, ADDR.USDC, ADDR.WETH);
  const ePropUsdcToWeth = makeSwapEdge("prop-tempest-usdc-weth", POOL_TEMPEST, ADDR.USDC, ADDR.WETH);
  graph.applyPricing(
    makePricingPublication(
      SAMPLE_HEAD.number,
      SAMPLE_HEAD.hash,
      Object.freeze([eUniWethToUsdc, eBaseUsdcToWeth, ePropUsdcToWeth]),
      [
        [eUniWethToUsdc.canonicalEdgeId as string, E18, 3_000_000_000n],
        [eBaseUsdcToWeth.canonicalEdgeId as string, 3_000_000_000n, 999_000_000_000_000_000n],
      ],
    ) as never,
  );

  const stateDiff: SanitizedStateDiffOverrides = {
    [ORACLE_DA7]: { ["0x" + "1".repeat(64)]: "0x" + "a".repeat(64) },
  };
  let seenR2PrefixLen = -1;
  let seenR2StateDiff: SanitizedStateDiffOverrides | undefined;
  let seenR3BatchPrefixLen = -1;
  let seenR3BatchStateDiff: SanitizedStateDiffOverrides | undefined;
  let seenFinalStateDiff: SanitizedStateDiffOverrides | undefined;
  let rawRpcCalls = 0;

  const mockSimulator = {
    simulateStartupPrefixBatch: async (
      inputs: readonly unknown[],
      ctx: { prefixCalls?: readonly unknown[]; extraStateDiffOverrides?: SanitizedStateDiffOverrides },
    ) => {
      seenR2PrefixLen = ctx.prefixCalls?.length ?? 0;
      seenR2StateDiff = ctx.extraStateDiffOverrides;
      return inputs.map(() => ({
        kind: "success" as const,
        returnData: "0x",
        gasUsed: 120_000n,
        targetBlock: SAMPLE_HEAD.number + 1,
        scriptHash: "0x" + "11".repeat(32),
        inputFundingMode: "native-prefix" as const,
        receipts: [{ amountIn: 3_000_000_000n, amountOut: 1_020_000_000_000_000_000n }],
      }));
    },
    simulateBatch: async (
      plans: readonly unknown[],
      ctx: { prefixCalls?: readonly unknown[]; extraStateDiffOverrides?: SanitizedStateDiffOverrides },
    ) => {
      seenR3BatchPrefixLen = ctx.prefixCalls?.length ?? 0;
      seenR3BatchStateDiff = ctx.extraStateDiffOverrides;
      return plans.map(() => ({
        success: true,
        profitToken: ADDR.WETH,
        preProfitTokenBalance: 2n * E18,
        grossProfit: 500_000_000_000_000n,
        netProfit: 500_000_000_000_000n,
        gasUsed: 200_000n,
        calldata: "0x061cf19405",
        scriptHex: "0x05",
      }));
    },
    simulate: async (
      _plan: unknown,
      ctx: { prefixCalls?: readonly unknown[]; extraStateDiffOverrides?: SanitizedStateDiffOverrides },
    ) => {
      seenFinalStateDiff = ctx.extraStateDiffOverrides;
      return {
        success: true,
        profitToken: ADDR.WETH,
        preProfitTokenBalance: 2n * E18,
        grossProfit: 500_000_000_000_000n,
        netProfit: 500_000_000_000_000n,
        gasUsed: 200_000n,
        calldata: "0x061cf19405",
        scriptHex: "0x05",
      };
    },
    tryLowerProfitablePlan: async (_plan: unknown, original: unknown) => original,
  };

  const mockCompiler: BackrunRouteCompiler = {
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    preferRawEntry: true,
    supportedFundingTokens: [ADDR.WETH],
    simulator: mockSimulator as unknown as EthSimulateV1Simulator,
    compileStartupPrefixInput: () => ({ amount: 20_000_000_000_000_000n, legs: [] }),
    resolveCycleFlashRotations: (edgeIds) => [
      {
        rotatedEdgeIds: edgeIds,
        flashToken: ADDR.WETH,
        maxFlashAmount: 10n * E18,
        maxFlashAmountWeth: 10n * E18,
      },
    ],
    compileCycleExecution: ({ edgeIds, amountInWeth }) => ({
      executeCalldataHex: "0x061cf19405",
      profitToken: ADDR.WETH,
      rotatedEdgeIds: edgeIds,
      maxFlashAmount: 10n * E18,
      maxFlashAmountWeth: 10n * E18,
      plan: {
        root: { adapterId: "mock", target: EXECUTOR, tokenIn: ADDR.WETH, tokenOut: ADDR.WETH, amount: amountInWeth, params: {}, children: [] },
        netProfit: 0n,
        profitToken: ADDR.WETH,
        flashAmount: amountInWeth,
        templateName: "mock",
      },
    }),
  };

  const evaluator = new VictimOverlayEvaluator({
    getOwnerAvailableEthWei: () => 100n * 10n ** 18n,
    rpc: {
      postSingle: async () => {
        rawRpcCalls++;
        throw new Error("Round 1 RPC must NOT be called in evaluateStateOverride");
      },
      postBatch: async () => {
        rawRpcCalls++;
        throw new Error("Round 1 batch RPC must NOT be called in evaluateStateOverride");
      },
    },
    graph,
    classifyVictimLogs: () => ({ triggeredEdgeIds: [], directPhysicalEdgeIds: [], dependencyEdgeIds: [] }),
    standingMarkerPath: MISSING_CREDIT_MARKER,
    routeCompiler: mockCompiler,
    enableWave2Refine: false,
  });

  const emittedWaves: BackrunEvaluatedWave[] = [];
  const report = await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 42,
    head: SAMPLE_HEAD,
    stateDiff,
    pricedEdgeIds: [ePropUsdcToWeth.id],
    onWaveReady: (w) => {
      emittedWaves.push(w);
    },
  });

  assert.equal(rawRpcCalls, 0, "evaluateStateOverride must skip Round 1 entirely");
  assert.equal(report.timingsMs.round1, 0);
  assert.equal(seenR2PrefixLen, 0);
  assert.deepEqual(seenR2StateDiff, stateDiff);
  assert.equal(seenR3BatchPrefixLen, 0);
  assert.deepEqual(seenR3BatchStateDiff, stateDiff);
  assert.deepEqual(seenFinalStateDiff, stateDiff);
  assert.equal(report.outcome, "profitable_opportunity");
  assert.equal(graph.standbyEdgeCount, 1);
  assert.equal(emittedWaves.length, 1);
  assert.equal(emittedWaves[0]!.replacementUuid, `state-stream:bombora:${SAMPLE_HEAD.number + 1}`);
  assert.ok(emittedWaves[0]!.edgeIds.includes(ePropUsdcToWeth.id));
});

test("BuilderBundleExecutor state-stream-atomic: 1-tx hard lock, forbids revertingTxHashes/allowOurTxRevert, bid-step replacement, BuilderNet authSigner, and preserves 2-tx victim lock", async () => {
  // 1. Submitter catalog includes verified PropAMM builders with exact authSigner flags
  const byName = new Map(DEFAULT_BUILDER_ENDPOINTS.map((b) => [b.name, b]));
  assert.equal(byName.get("buildernet")?.authSigner, true);
  assert.equal(byName.get("quasar")?.authSigner, false);
  assert.equal(byName.get("eureka")?.authSigner, false);
  const propBuilders = resolveConfiguredBuilderEndpoints(DEFAULT_STATE_STREAM_BUILDER_NAMES);
  assert.deepEqual(
    propBuilders.map((b) => b.name),
    ["bombora", "titan", "buildernet", "quasar", "eureka"],
  );

  // 2. Payload safety locks
  const ourWallet = new ethers.Wallet("0x" + "22".repeat(32));
  const rawArb = await ourWallet.signTransaction({
    type: 2,
    chainId: 1,
    to: EXECUTOR,
    value: 0n,
    gasLimit: 250_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 0n,
    nonce: 7,
    data: "0x061cf19405",
  });
  const arbHash = ethers.keccak256(rawArb).toLowerCase();

  const { payload, arbTxHash } = buildSafeStateStreamBundlePayload({
    signedArbRawTx: rawArb,
    targetBlock: 200,
    replacementUuid: "state-stream:bombora:200",
  });
  assert.equal(arbTxHash, arbHash);
  assert.equal(payload.txs.length, 1);
  assert.equal(payload.revertingTxHashes, undefined);

  assert.throws(
    () =>
      buildSafeStateStreamBundlePayload({
        signedArbRawTx: rawArb,
        targetBlock: 200,
        allowOurTxRevert: true as never,
      }),
    /allowOurTxRevert=true is strictly forbidden/,
  );
  assert.throws(
    () =>
      assertStateStreamBundleRevertSafe(
        { txs: [rawArb], blockNumber: "0xc8", revertingTxHashes: [arbHash] },
        arbHash,
      ),
    /revertingTxHashes MUST be undefined/,
  );
  assert.throws(
    () => assertStateStreamBundleRevertSafe({ txs: [rawArb, rawArb], blockNumber: "0xc8" }, arbHash),
    /must contain exactly 1 tx/,
  );

  // Original 2-tx victim-backrun lock stays 100% intact
  assert.throws(
    () =>
      buildSafeBuilderBundlePayload({
        victimTxHash: arbHash,
        victimRawSignedTx: "",
        signedBackrunRawTx: rawArb,
        targetBlock: 200,
      }),
    /refuses submission without victimRawSignedTx/,
  );

  // Constructor refuses allowOurTxRevert=true on state-stream-atomic
  assert.throws(
    () =>
      new BuilderBundleExecutor({
        bundleMode: "state-stream-atomic",
        builderNames: DEFAULT_STATE_STREAM_BUILDER_NAMES,
        allowOurTxRevert: true,
      }),
    /state-stream-atomic mode forbids allowOurTxRevert=true/,
  );

  // 3. Dry-run bid-step replacement & cross-mode fail-closed
  const dryExec = new BuilderBundleExecutor({
    bundleMode: "state-stream-atomic",
    builderNames: DEFAULT_STATE_STREAM_BUILDER_NAMES,
    dryRun: true,
    stateStreamMinBidStepBps: 500, // +5%
    stateStreamMinBidStepWei: 5_000_000_000_000n,
  });

  await assert.rejects(
    () =>
      dryExec.submitBackrun({
        victimTxHash: arbHash,
        victimRawSignedTx: rawArb,
        signedBackrunRawTx: rawArb,
        targetBlock: 200,
        replacementUuid: "x",
        expectedGrossProfitWeth: 200_000_000_000_000n,
        expectedBaseGasCostWei: 20_000_000_000_000n,
        coinbaseBidWei: 100_000_000_000_000n,
        expectedNetProfitWei: 80_000_000_000_000n,
        gasUsed: 200_000n,
        edgeIds: ["e1"],
        amountInWeth: E18,
        wave: 1,
        evalMs: 5,
      }),
    /requires bundleMode=victim-backrun/,
  );

  const mkReq = (targetBlock: number, bid: bigint) => ({
    signalId: ethers.id(`sig:${targetBlock}:${bid}`),
    signedArbRawTx: "0x",
    targetBlock,
    replacementUuid: `state-stream:bombora:${targetBlock}`,
    expectedGrossProfitWeth: bid + 50_000_000_000_000n,
    expectedBaseGasCostWei: 20_000_000_000_000n,
    coinbaseBidWei: bid,
    expectedNetProfitWei: 30_000_000_000_000n,
    gasUsed: 200_000n,
    edgeIds: ["e1"],
    amountInWeth: E18,
    wave: 1 as const,
    evalMs: 6,
  });

  const r1 = await dryExec.submitStateStreamBundle(mkReq(200, 100_000_000_000_000n));
  assert.equal(r1.accepted, true);
  assert.equal(r1.bundleOrder?.length, 1);
  assert.deepEqual(r1.revertingTxHashes, []);

  // +2% bid is below +5% step -> rejected
  const r2 = await dryExec.submitStateStreamBundle(mkReq(200, 102_000_000_000_000n));
  assert.equal(r2.accepted, false);
  assert.equal(r2.rejectedReason, "state_stream_bid_below_step_threshold");

  // +6% bid exceeds +5% step -> accepted replacement with same deterministic replacementUuid
  const r3 = await dryExec.submitStateStreamBundle(mkReq(200, 106_000_000_000_000n));
  assert.equal(r3.accepted, true);

  // Next block resets bid floor
  const r4 = await dryExec.submitStateStreamBundle(mkReq(201, 50_000_000_000_000n));
  assert.equal(r4.accepted, true);

  // 4. Live mode with permit: 1-tx fan-out to all 5 PropAMM builders, BuilderNet gets X-Flashbots-Signature, StandingGuard blocks credit
  const prevPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevId = process.env.SEARCHER_LIVE_SESSION_ID;
  const permitDir = mkdtempSync(join(process.cwd(), ".state-stream-permit-test."));
  const permitPath = join(permitDir, "permit.json");
  const shadowPath = join(permitDir, "state-stream-shadow.jsonl");
  try {
    chmodSync(permitDir, 0o700);
    const now = Date.now();
    writeFileSync(
      permitPath,
      JSON.stringify({
        schemaVersion: 1,
        runId: "test-state-stream-1",
        mode: "backrun",
        profitMode: "positive-ev",
        wallet: ourWallet.address,
        executor: EXECUTOR,
        chainId: 1,
        status: "active",
        firstTargetBlock: 200,
        lastTargetBlock: 210,
        maxBlocks: 11,
        startedAtMs: now - 1000,
        deadlineAtMs: now + 60_000,
        validUntilMs: now + 20_000,
        baselineBalanceWei: "100000000000000000",
        minimumBalanceWei: "80000000000000000",
        maxWalletWei: "200000000000000000",
      }),
      { mode: 0o600 },
    );
    chmodSync(permitPath, 0o600);
    process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
    process.env.SEARCHER_LIVE_SESSION_ID = "test-state-stream-1";

    const sent: Array<{ url: string; headers: Record<string, string>; body: { method: string; params: Array<Record<string, unknown>> } }> = [];
    const mockFetch: typeof fetch = async (url, init) => {
      sent.push({
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: "0x" + "ee".repeat(32) } }),
        { status: 200 },
      );
    };

    const liveExec = new BuilderBundleExecutor({
      bundleMode: "state-stream-atomic",
      builderNames: DEFAULT_STATE_STREAM_BUILDER_NAMES,
      fetch: mockFetch,
      dryRun: false,
      allowLiveSubmission: true,
      shadowLogPath: shadowPath,
      signerPrivateKey: ourWallet.privateKey,
      executorAddress: EXECUTOR,
      creditLiveMarkerPath: MISSING_CREDIT_MARKER,
      resolveEdgeForStandingGuard: (id) =>
        id === "credit-edge"
          ? { leavesStandingPosition: true, slotKind: "lend" }
          : { leavesStandingPosition: false, slotKind: "swap" },
      getOwnerNonce: async () => 7,
      getOwnerBalanceWei: async () => 100_000_000_000_000_000n,
    });

    // StandingGuard blocks unauthorized standing position before hitting builders
    const creditReject = await liveExec.submitStateStreamWave({
      wave: 1,
      victimTxHash: ethers.id("credit-sig"),
      targetBlock: 200,
      replacementUuid: "state-stream:bombora:200",
      edgeIds: ["credit-edge"],
      amountInWeth: E18,
      executeCalldataHex: "0x061cf19405",
      sweepCalldataHex: "0x061cf19405",
      expectedGrossProfitWeth: 500_000_000_000_000n,
      expectedBaseGasCostWei: 20_000_000_000_000n,
      coinbaseBidWei: 400_000_000_000_000n,
      expectedNetProfitWei: 80_000_000_000_000n,
      gasUsed: 200_000n,
      nextBaseFeePerGas: 100_000_000n,
      evalMs: 7,
    });
    assert.equal(creditReject.accepted, false);
    assert.equal(sent.length, 0);

    // Valid atomic swap wave sends 1-tx bundle to all 5 PropAMM builders
    const swapWave: BackrunEvaluatedWave = {
      wave: 1,
      victimTxHash: ethers.id("swap-sig"),
      targetBlock: 200,
      replacementUuid: "state-stream:bombora:200",
      edgeIds: ["swap-edge"],
      amountInWeth: E18,
      executeCalldataHex: "0x061cf19405",
      sweepCalldataHex: "0x061cf19405",
      expectedGrossProfitWeth: 500_000_000_000_000n,
      expectedBaseGasCostWei: 20_000_000_000_000n,
      coinbaseBidWei: 400_000_000_000_000n,
      expectedNetProfitWei: 80_000_000_000_000n,
      gasUsed: 200_000n,
      nextBaseFeePerGas: 100_000_000n,
      evalMs: 7,
    };
    await assert.rejects(liveExec.submitStateStreamWave(swapWave, { streamName: "titan-eu-2" }), /region disagree/);
    assert.equal(sent.length, 0);
    const liveOk = await liveExec.submitStateStreamWave(swapWave);
    assert.equal(liveOk.accepted, true);
    assert.equal(sent.length, 5);
    for (const req of sent) {
      assert.equal(req.body.method, "eth_sendBundle");
      const bundleParam = req.body.params[0]!;
      assert.equal((bundleParam.txs as string[]).length, 1);
      assert.equal("revertingTxHashes" in bundleParam, false);
      assert.equal(
        bundleParam.replacementUuid,
        encodeBuilderWireReplacementUuid("state-stream:bombora:200", "state-stream"),
      );
      if (req.url.includes("buildernet")) {
        assert.ok(req.headers["X-Flashbots-Signature"], "BuilderNet must receive X-Flashbots-Signature");
      } else {
        assert.equal(req.headers["X-Flashbots-Signature"], undefined);
      }
    }
    const shadowLines = readFileSync(shadowPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(shadowLines.length, 1);
    assert.equal(shadowLines[0].bundleMode, "state-stream-atomic");
    assert.equal(shadowLines[0].txCount, 1);
    assert.deepEqual(shadowLines[0].revertingTxHashes, []);
    assert.ok(shadowLines[0].enqueuedAtMs <= shadowLines[0].firstSendStartedAtMs);
    assert.ok(shadowLines[0].firstSendStartedAtMs <= shadowLines[0].summaryCompletedAtMs);

    const initial = sent.splice(0);
    assert.equal(await liveExec.cancelStateStreamBundle(swapWave.replacementUuid), true);
    const cancellations = sent.splice(0);
    assert.ok(cancellations.length > 0);
    for (const req of cancellations) {
      assert.equal(req.body.method, "eth_cancelBundle");
      assert.equal(req.body.params[0]!.replacementUuid,
        initial.find(s => s.url === req.url)!.body.params[0]!.replacementUuid);
    }
    assert.equal((await liveExec.submitStateStreamWave(swapWave)).accepted, true);
    assert.equal(sent.length, initial.length);
    for (const req of sent) {
      assert.equal(req.body.params[0]!.replacementUuid,
        encodeBuilderWireReplacementUuid(swapWave.replacementUuid + "#c1", "state-stream"));
    }
    assert.equal(await liveExec.cancelExpiredBundles(200), 1);
    for (const req of sent.slice(initial.length)) {
      assert.equal(req.body.method, "eth_cancelBundle");
      assert.equal(req.body.params[0]!.replacementUuid, sent[0]!.body.params[0]!.replacementUuid);
    }
  } finally {
    if (prevPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = prevPath;
    if (prevId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = prevId;
    rmSync(permitDir, { recursive: true, force: true });
  }
});

test("parseBackrunTriggerConfig & parseBuilderStateStreamTriggerEnv: all valid combinations, defaults, and rejection of duplicates/unknowns", () => {
  assert.deepEqual(parseBackrunTriggerConfig(undefined), {
    mode: "off",
    mevBlocker: false,
    publicMempool: false,
    builderStateStream: false,
    servo: false,
    mevShare: false,
  });
  assert.deepEqual(parseBackrunTriggerConfig("builder-state-stream"), {
    mode: "builder-state-stream",
    mevBlocker: false,
    publicMempool: false,
    builderStateStream: true,
    servo: false,
    mevShare: false,
  });
  assert.deepEqual(parseBackrunTriggerConfig("builder-state-stream,mev-blocker"), {
    mode: "mev-blocker,builder-state-stream",
    mevBlocker: true,
    publicMempool: false,
    builderStateStream: true,
    servo: false,
    mevShare: false,
  });
  assert.deepEqual(parseBackrunTriggerConfig("public-mempool,builder-state-stream,mev-blocker"), {
    mode: "mev-blocker,public-mempool,builder-state-stream",
    mevBlocker: true,
    publicMempool: true,
    builderStateStream: true,
    servo: false,
    mevShare: false,
  });
  assert.deepEqual(parseBackrunTriggerConfig("servo,public-mempool,builder-state-stream,mev-blocker"), {
    mode: "mev-blocker,public-mempool,builder-state-stream,servo",
    mevBlocker: true,
    publicMempool: true,
    builderStateStream: true,
    servo: true,
    mevShare: false,
  });
  assert.throws(() => parseBackrunTriggerConfig("builder-state-stream,builder-state-stream"), /duplicate/);
  assert.throws(() => parseBackrunTriggerConfig("ofa"), /SEARCHER_BACKRUN_TRIGGER/);

  const defaults = parseBuilderStateStreamTriggerEnv({ env: {} });
  assert.equal(defaults.wsUrl, DEFAULT_BUILDER_STATE_STREAM_URL);
  assert.equal(defaults.liveRequested, false);
  assert.equal(defaults.evalTimeoutMs, 280);
  assert.equal(defaults.maxProbeEdges, 400);
  assert.equal(defaults.slotCutoffGraceMs, 3_500);
  assert.equal(defaults.maxReplacementsPerBlock, 64);
  assert.equal(defaults.venueTtlMs, DEFAULT_STATE_STREAM_VENUE_TTL_MS);
  assert.equal(defaults.venueTtlMs, 1_500);
  assert.deepEqual(
    defaults.builders.map((b) => b.name),
    ["bombora", "titan", "buildernet", "quasar", "eureka"],
  );
  assert.equal(
    parseBuilderStateStreamTriggerEnv({ env: { SEARCHER_BUILDER_STATE_STREAM_LIVE: "1" } }).liveRequested,
    true,
  );
  assert.equal(
    parseBuilderStateStreamTriggerEnv({ env: { SEARCHER_STATE_STREAM_FEE_RECIPIENT: "none" } }).feeRecipient,
    null,
  );
});

test("Commit 2: Bombora v2 protocol (1,1,0,1 sequence, lossless 27-digit pairSequences, WS disconnect reset, slot conflict quarantine, keepalive renewal, and deferred graph catchup)", async () => {
  const nowMs = 1_797_217_000_000;
  const quoteA = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
  const quoteB = "0x77047af6cd8f7f84d96a020a2833d24916b75fde";
  const poolA = "0x111111111111111111111111111111111111111a";
  const poolB = "0x222222222222222222222222222222222222222b";
  const poolC = "0x333333333333333333333333333333333333333c";
  const poolD = "0x444444444444444444444444444444444444444d";
  const slot1 = "0x" + "11".repeat(32);
  const slot2 = "0x" + "22".repeat(32);

  // 1. Lossless 27-digit pairSequences (...082 vs ...083) & Bombora { token_1, token_2 } normalization
  const rawFrame082 = `{"venues":[{"maker":"Tempest","quoteAddress":"${quoteA}","blockNumber":200,"slot":1000,"timestamp":1797217000000000000,"pricedAddresses":["${poolA}","${poolB}"],"assetPairs":[{"token_1":"${ADDR.WETH}","token_2":"${ADDR.USDC}"}],"pairSequences":[292677664786954232379998082],"stateOverride":{"${ORACLE_DA7}":{"stateDiff":{"${slot1}":"0x10"}}}}]}`;
  const rawFrame083 = `{"venues":[{"maker":"Tempest","quoteAddress":"${quoteA}","blockNumber":200,"slot":1000,"timestamp":1797217000100000000,"pricedAddresses":["${poolA}","${poolC}"],"assetPairs":[{"token_1":"${ADDR.USDC}","token_2":"${ADDR.WETH}"}],"pairSequences":[292677664786954232379998083],"stateOverride":{"${ORACLE_DA7}":{"stateDiff":{"${slot1}":"0x20"}}}}]}`;
  const decoded082 = parseStateStreamJsonLossless(rawFrame082) as { venues: Array<{ pairSequences: bigint[] }> };
  const decoded083 = parseStateStreamJsonLossless(rawFrame083) as { venues: Array<{ pairSequences: bigint[] }> };
  assert.equal(decoded082.venues[0]!.pairSequences[0], 292677664786954232379998082n);
  assert.equal(decoded083.venues[0]!.pairSequences[0], 292677664786954232379998083n);
  assert.notEqual(decoded082.venues[0]!.pairSequences[0], decoded083.venues[0]!.pairSequences[0]);
  assert.equal(
    normalizeAssetPairKey({ token_1: ADDR.WETH, token_2: ADDR.USDC }),
    normalizeAssetPairKey({ token_1: ADDR.USDC, token_2: ADDR.WETH }),
  );

  // 2. Sequence [A,B] -> [A,C] -> maker=null -> next block [D] MUST yield activeVenueCount = 1, 1, 0, 1!
  const src = new BuilderStateStreamSource({
    wsUrl: DEFAULT_BUILDER_STATE_STREAM_URL,
    strictWireProtocol: true,
    protectedAddresses: [OWNER, EXECUTOR],
  });
  assert.equal(src.feeRecipient, DEFAULT_BOMBORA_FEE_RECIPIENT);

  const s1 = src.ingestMessage(rawFrame082, nowMs)!;
  assert.equal(s1.activeVenueCount, 1);
  assert.equal(s1.hasTrustedMetadata, true);
  assert.deepEqual(s1.pricedAddresses, [poolA, poolB]);

  // Out-of-order lower sequence (...081 < ...082) is rejected!
  const rawFrame081Stale = `{"venues":[{"maker":"Tempest","quoteAddress":"${quoteA}","blockNumber":200,"slot":1000,"timestamp":1797217000050000000,"pricedAddresses":["${poolA}"],"assetPairs":[{"token_1":"${ADDR.WETH}","token_2":"${ADDR.USDC}"}],"pairSequences":[292677664786954232379998081],"stateOverride":{"${ORACLE_DA7}":{"stateDiff":{"${slot1}":"0x99"}}}}]}`;
  assert.equal(src.ingestMessage(rawFrame081Stale, nowMs + 50), null);
  assert.equal(src.outOfOrderVenuesDropped, 1);

  const s2 = src.ingestMessage(rawFrame083, nowMs + 100)!;
  assert.equal(s2.activeVenueCount, 1);
  assert.deepEqual(s2.pricedAddresses, [poolA, poolC]);
  assert.deepEqual(s2.withdrawnAddresses, [poolB], "shrunk pricedAddress poolB must be marked withdrawn");

  // Authoritative maker: null withdrawal on last venue emits activeVenueCount = 0 empty state!
  const s3 = src.ingestMessage(
    `{"venues":[{"maker":null,"quoteAddress":"${quoteA}","blockNumber":200}]}`,
    nowMs + 200,
  )!;
  assert.ok(s3, "withdrawal of the last active venue MUST emit empty state snapshot");
  assert.equal(s3.activeVenueCount, 0);
  assert.equal(s3.slotCount, 0);
  assert.equal(s3.withdrawnAddresses.includes(poolA), true);
  assert.equal(s3.withdrawnAddresses.includes(poolC), true);

  // Next block 201 with D -> activeVenueCount = 1, AND same stateDiff across blocks is NOT dedup-dropped!
  const rawBlock201 = `{"venues":[{"maker":"Stelaxis","quoteAddress":"${quoteB}","blockNumber":201,"slot":1001,"timestamp":1797217000300000000,"pricedAddresses":["${poolD}"],"stateOverride":{"${ORACLE_DA7}":{"stateDiff":{"${slot1}":"0x20"}}}}]}`;
  const s4 = src.ingestMessage(rawBlock201, nowMs + 300)!;
  assert.equal(s4.activeVenueCount, 1);
  assert.equal(s4.targetBlock, 201);
  assert.deepEqual(s4.pricedAddresses, [poolD]);

  // Same exact price re-sent on block 202 MUST emit (dedup key includes targetBlock!)
  const rawBlock202SamePrice = `{"venues":[{"maker":"Stelaxis","quoteAddress":"${quoteB}","blockNumber":202,"slot":1002,"timestamp":1797217000400000000,"pricedAddresses":["${poolD}"],"stateOverride":{"${ORACLE_DA7}":{"stateDiff":{"${slot1}":"0x20"}}}}]}`;
  const s5 = src.ingestMessage(rawBlock202SamePrice, nowMs + 400);
  assert.ok(s5, "identical price on a new targetBlock must never be dropped as duplicate");
  assert.equal(s5.targetBlock, 202);

  // Keepalive-only frame (same price & block 202, newer timestamp) fires onKeepalive without emitting snapshot!
  const keepalives: BuilderStateStreamKeepaliveEvent[] = [];
  src.onKeepalive((ev) => keepalives.push(ev));
  const rawBlock202Keepalive = `{"venues":[{"maker":"Stelaxis","quoteAddress":"${quoteB}","blockNumber":202,"slot":1002,"timestamp":1797217000500000000,"pricedAddresses":["${poolD}"],"stateOverride":{"${ORACLE_DA7}":{"stateDiff":{"${slot1}":"0x20"}}}}]}`;
  assert.equal(src.ingestMessage(rawBlock202Keepalive, nowMs + 500), null);
  assert.equal(keepalives.length, 1);
  assert.equal(keepalives[0]!.earliestExpiresAtMs, nowMs + 500 + 1_500);

  // 3. Cross-venue same-slot value conflict MUST quarantine both conflicting venues (never silently merge!)
  const rawConflict = JSON.stringify({
    venues: [
      {
        maker: "Tempest",
        quoteAddress: quoteA,
        blockNumber: 203,
        timestamp: (nowMs + 600) * 1_000_000,
        pricedAddresses: [poolA],
        stateOverride: { [ORACLE_DA7]: { stateDiff: { [slot1]: "0xaaaa" } } },
      },
      {
        maker: "Stelaxis",
        quoteAddress: quoteB,
        blockNumber: 203,
        timestamp: (nowMs + 600) * 1_000_000,
        pricedAddresses: [poolB],
        stateOverride: { [ORACLE_DA7]: { stateDiff: { [slot1]: "0xbbbb" } } }, // same slot1, different value!
      },
    ],
  });
  const conflictSnap = src.ingestMessage(rawConflict, nowMs + 600)!;
  assert.equal(conflictSnap.activeVenueCount, 0, "conflicting shared-slot venues must both be quarantined");
  assert.equal(src.slotConflictsQuarantined, 2);

  // 4. WS disconnect (`onclose`) immediately clears active table and bumps connectionEpoch
  let mockWs: BuilderStateStreamWebSocketLike | null = null;
  const wsSrc = new BuilderStateStreamSource({
    wsUrl: DEFAULT_BUILDER_STATE_STREAM_URL,
    strictWireProtocol: true,
    reconnectBaseMs: 60_000,
    webSocketFactory: () => {
      mockWs = { readyState: 1, onopen: null, onmessage: null, onerror: null, onclose: null, close() {} };
      return mockWs;
    },
  });
  const wsSnapshots: BuilderStateStreamSnapshot[] = [];
  wsSrc.onSnapshot((sn) => wsSnapshots.push(sn));
  await wsSrc.start();
  mockWs!.onopen?.({});
  const epoch1 = wsSrc.currentConnectionEpoch();
  const liveTsNs = (BigInt(Date.now()) * 1_000_000n).toString();
  mockWs!.onmessage?.({
    data: `{"venues":[{"maker":"Tempest","quoteAddress":"${quoteA}","blockNumber":204,"timestamp":${liveTsNs},"pricedAddresses":["${poolA}"],"stateOverride":{"${ORACLE_DA7}":{"stateDiff":{"${slot2}":"0x55"}}}}]}`,
  });
  assert.equal(wsSnapshots.at(-1)?.activeVenueCount, 1);
  mockWs!.onclose?.({});
  assert.equal(wsSrc.currentConnectionEpoch(), epoch1 + 1);
  assert.equal(wsSrc.latestSnapshot(), null);
  assert.equal(wsSnapshots.at(-1)?.activeVenueCount, 0, "WS disconnect must emit empty withdrawal snapshot");
  await wsSrc.stop();

  // 5. Graph catch-up rescheduling (`deferredSnapshot` -> `notifyCanonicalHeadReady`) & expired skip
  let headCur: BackrunBlockHeader | undefined = { ...SAMPLE_HEAD, number: 204 };
  let graphBlockCur = 204;
  let deferClockMs = nowMs;
  const wokenSeqs: number[] = [];
  const deferRunner = new LatestWinsStateStreamRunner({
    victimRuntime: {
      currentHead: () => headCur,
      graph: {
        get currentSourceBlock() {
          return graphBlockCur;
        },
        quotedEdgeCount: 10,
        standbyEdgeCount: 1,
      },
      resolveStateStreamEdges: () => ({ pricedEdgeIds: ["e1"], stateDiffEdgeIds: [], skippedBlockMismatch: false }),
      evaluateStateOverride: async (inp) => {
        wokenSeqs.push(inp.snapshotSeq);
        return { victimTxHash: "0x" + "01".repeat(32), outcome: "no_overlay_cycles", targetBlock: inp.head!.number + 1, timingsMs: { total: 1 } };
      },
    },
    evalTimeoutMs: 100,
    maxProbeEdges: 32,
    nowMs: () => deferClockMs,
    onWave: async () => {},
  });
  // Next-block frame (targetBlock = 206) arrives while head & graph are still at 204!
  deferRunner.enqueue({
    ...s4,
    seq: 77,
    targetBlock: 206,
    earliestExpiresAtMs: nowMs + 2_000,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(wokenSeqs, []);
  assert.equal(deferRunner.deferredForCatchup, 1);

  // Head + graph catch up to 205 -> wakes immediately while fresh!
  headCur = { ...SAMPLE_HEAD, number: 205 };
  graphBlockCur = 205;
  deferClockMs = nowMs + 1_000;
  deferRunner.notifyCanonicalHeadReady(deferClockMs);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(wokenSeqs, [77]);
  assert.equal(deferRunner.deferredWakeups, 1);

  // Another frame (targetBlock = 207) arrives early, then expires BEFORE head reaches 206 -> skipped!
  deferRunner.enqueue({
    ...s4,
    seq: 88,
    targetBlock: 207,
    earliestExpiresAtMs: nowMs + 1_500,
  });
  headCur = { ...SAMPLE_HEAD, number: 206 };
  graphBlockCur = 206;
  deferClockMs = nowMs + 1_600;
  deferRunner.notifyCanonicalHeadReady(deferClockMs); // past earliestExpiresAtMs!
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(wokenSeqs, [77]);
  assert.equal(deferRunner.expiredDeferredDropped, 1);

  // Graph catches up just before a fresh snapshot, before its head notification.
  deferRunner.enqueue({ ...s4, seq: 89, targetBlock: 208, receivedAtMs: deferClockMs, earliestExpiresAtMs: nowMs + 3_000 });
  headCur = { ...SAMPLE_HEAD, number: 207 };
  graphBlockCur = 207;
  deferRunner.enqueue({ ...s4, seq: 90, targetBlock: 208, receivedAtMs: deferClockMs, earliestExpiresAtMs: nowMs + 3_000 });
  deferRunner.notifyCanonicalHeadReady(deferClockMs);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(wokenSeqs, [77, 90], "an older deferred snapshot cannot jump back into the queue");

  deferRunner.enqueue({ ...s4, seq: 91, targetBlock: 209, receivedAtMs: deferClockMs, earliestExpiresAtMs: nowMs + 3_000 });
  headCur = { ...SAMPLE_HEAD, number: 208 };
  graphBlockCur = 208;
  deferRunner.enqueue({ ...s4, seq: 92, targetBlock: 209, receivedAtMs: deferClockMs, earliestExpiresAtMs: deferClockMs });
  deferRunner.notifyCanonicalHeadReady(deferClockMs);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(wokenSeqs, [77, 90, 91], "expired replacement cannot evict a still usable deferred frame");
});

test("priced edges use their own venue slots on a shared registry while diff-only edges track all writers", () => {
  const now = SAMPLE_HEAD.timestamp * 1_000;
  const blockNumber = SAMPLE_HEAD.number + 1;
  const src = new BuilderStateStreamSource({ strictWireProtocol: true });
  const cache = new PropAmmBlockQuoteCache();
  const expand = (ids: Iterable<string>) => new Set(ids);
  const edges = new Map([
    [POOL_TEMPEST, ["a", "both"]],
    [POOL_STELAXIS, ["b", "both"]],
    [POOL_UNI, ["direct"]],
    [ORACLE_DA7, ["a", "b", "fallback"]],
  ]);
  const prepare = (snapshot: BuilderStateStreamSnapshot) => {
    const plan = cache.prepareSnapshot({
      snapshot,
      head: SAMPLE_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: (addresses) => ({
        edgeIds: addresses.flatMap((a) => edges.get(a) ?? []),
        skippedBlockMismatch: false,
      }),
    });
    assert.equal(plan.status, "ready");
    return plan;
  };
  const a = {
    maker: "A", quoteAddress: POOL_TEMPEST, blockNumber, timestamp: now,
    pricedAddresses: [POOL_TEMPEST, POOL_UNI],
    stateOverride: { [ORACLE_DA7]: { stateDiff: { "0x01": "0x10" } } },
  };
  const b = (value: string) => ({
    maker: "B", quoteAddress: POOL_STELAXIS, blockNumber, timestamp: now,
    pricedAddresses: [POOL_STELAXIS],
    stateOverride: {
      [ORACLE_DA7]: { stateDiff: { "0x02": value } },
      // A direct pool write must invalidate its probe without changing its owner.
      [POOL_UNI]: { stateDiff: { "0x03": value } },
    },
  });
  const first = prepare(src.ingestMessage({ venues: [a, b("0x20")] }, now)!);
  const keyA = `quote:${POOL_TEMPEST}`;
  const keyB = `quote:${POOL_STELAXIS}`;
  assert.deepEqual(first.venueKeysByEdgeId.get("a"), new Set([keyA]));
  assert.deepEqual(first.venueKeysByEdgeId.get("b"), new Set([keyB]));
  assert.deepEqual(first.venueKeysByEdgeId.get("direct"), new Set([keyA]));
  assert.deepEqual(first.venueKeysByEdgeId.get("both"), new Set([keyA, keyB]));
  assert.deepEqual(first.venueKeysByEdgeId.get("fallback"), new Set([keyA, keyB]));
  const ids = [...first.dirtyPricedEdgeIds, ...first.dirtyStateDiffEdgeIds];
  cache.commitMeasurement(first, {
    quotes: ids.map((edgeId) => ({ edgeId, amountIn: 10n, amountOut: 20n })),
    attemptedEdgeIds: ids, failedEdgeIds: [], deferredEdgeIds: [], cappedEdgeIds: [], round2Ms: 1,
  }, expand, now);
  const next = prepare(src.ingestMessage({ venues: [b("0x21")] }, now + 100)!);
  assert.deepEqual(next.preCachedQuotes.map((q) => q.edgeId), ["a"]);
  assert.deepEqual(next.dirtyPricedEdgeIds, ["b", "both", "direct"]);
  assert.deepEqual(next.dirtyStateDiffEdgeIds, ["fallback"]);
  const withdrawal = src.ingestMessage({
    venues: [{ maker: null, quoteAddress: POOL_STELAXIS, blockNumber }],
  }, now + 200)!;
  const after = prepare(withdrawal);
  assert.deepEqual(after.preCachedQuotes.map((q) => q.edgeId), ["a"]);
  assert.ok(after.disabledEdgeIds.includes("b"));
});

test("Commit 2: PropAmmBlockQuoteCache incremental R2 (X->Y coalesced, last withdraw clear, cap retry, 0-probe unchanged, disabled base-quote mask, and batch getSavedInput evidence)", async () => {
  const nowMs = 1_797_217_500_000;
  const cache = new PropAmmBlockQuoteCache();
  const poolX = "0x111111111111111111111111111111111111111a";
  const poolY = "0x222222222222222222222222222222222222222b";
  const poolZ = "0x333333333333333333333333333333333333333c";
  const oracleX = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
  const oracleY = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2";
  const oracleZ = "0xccccccccccccccccccccccccccccccccccccccc3";
  const slot0 = "0x" + "01".repeat(32);

  const edgeMap: Record<string, string[]> = {
    [poolX]: ["edgeX"],
    [oracleX]: ["edgeX"],
    [poolY]: ["edgeY"],
    [oracleY]: ["edgeY"],
    [poolZ]: ["edgeZ"],
    [oracleZ]: ["edgeZ"],
  };
  const expand = (ids: Iterable<string>) => {
    const s = new Set<string>();
    for (const id of ids) {
      s.add(id);
      if (id === "edgeX") s.add("edgeX_rev");
    }
    return s;
  };
  const resolveAddrs = (addrs: readonly string[]) => {
    const out: string[] = [];
    for (const a of addrs) {
      for (const e of edgeMap[a.toLowerCase()] ?? []) {
        if (!out.includes(e)) out.push(e);
      }
    }
    return { edgeIds: out, skippedBlockMismatch: false };
  };

  const src = new BuilderStateStreamSource({
    wsUrl: DEFAULT_BUILDER_STATE_STREAM_URL,
    strictWireProtocol: true,
  });
  const head: BackrunBlockHeader = { ...SAMPLE_HEAD, number: 300 };

  // Step 0: Initial frame with X=1, Y=1, Z=1, but R2 budget caps Z (`cappedEdgeIds: ["edgeZ"]`)
  const snap0 = src.ingestMessage(
    JSON.stringify({
      venues: [
        { maker: "MX", quoteAddress: poolX, blockNumber: 301, timestamp: nowMs * 1_000_000, pricedAddresses: [poolX], stateOverride: { [oracleX]: { stateDiff: { [slot0]: "0x01" } } } },
        { maker: "MY", quoteAddress: poolY, blockNumber: 301, timestamp: nowMs * 1_000_000, pricedAddresses: [poolY], stateOverride: { [oracleY]: { stateDiff: { [slot0]: "0x01" } } } },
        { maker: "MZ", quoteAddress: poolZ, blockNumber: 301, timestamp: nowMs * 1_000_000, pricedAddresses: [poolZ], stateOverride: { [oracleZ]: { stateDiff: { [slot0]: "0x01" } } } },
      ],
    }),
    nowMs,
  )!;
  const plan0 = cache.prepareSnapshot({ snapshot: snap0, head, graphGeneration: 300, expandRelatedEdgeIds: expand, resolveEdgesForAddresses: resolveAddrs });
  assert.equal(plan0.status, "ready");
  if (plan0.status !== "ready") throw new Error("expected ready");
  assert.deepEqual(plan0.dirtyPricedEdgeIds, ["edgeX", "edgeY", "edgeZ"]);
  cache.commitMeasurement(
    plan0,
    {
      quotes: [
        { edgeId: "edgeX", amountIn: 100n, amountOut: 110n },
        { edgeId: "edgeY", amountIn: 100n, amountOut: 120n },
      ],
      attemptedEdgeIds: ["edgeX", "edgeY"],
      failedEdgeIds: [],
      deferredEdgeIds: [],
      cappedEdgeIds: ["edgeZ"], // Z was capped!
      round2Ms: 3,
    },
    expand,
    nowMs,
  );
  // Capped edgeZ must be masked in disabledEdgeIds until measured!
  const ov0 = cache.getFreshOverlay(head, 300, { nowMs: nowMs + 10 })!;
  assert.equal(ov0.quotes.length, 2);
  assert.equal(ov0.disabledEdgeIds.includes("edgeZ"), true);

  // Step 1: Capped edgeZ retries automatically on next prepare when X & Y are unchanged (0 probes for X & Y)!
  const planRetryZ = cache.prepareSnapshot({ snapshot: snap0, head, graphGeneration: 300, expandRelatedEdgeIds: expand, resolveEdgesForAddresses: resolveAddrs });
  assert.equal(planRetryZ.status, "ready");
  if (planRetryZ.status !== "ready") throw new Error("expected ready");
  assert.deepEqual(planRetryZ.dirtyPricedEdgeIds, ["edgeZ"], "only capped edgeZ should be probed; unchanged X & Y hit cache!");
  assert.equal(planRetryZ.preCachedQuotes.length, 2);
  cache.commitMeasurement(
    planRetryZ,
    {
      quotes: [{ edgeId: "edgeZ", amountIn: 100n, amountOut: 130n }],
      attemptedEdgeIds: ["edgeZ"],
      failedEdgeIds: [],
      deferredEdgeIds: [],
      cappedEdgeIds: [],
      round2Ms: 1,
    },
    expand,
    nowMs + 20,
  );

  // Step 2: Completely unchanged prepare -> 0 new R2 probes!
  const planUnchanged = cache.prepareSnapshot({ snapshot: snap0, head, graphGeneration: 300, expandRelatedEdgeIds: expand, resolveEdgesForAddresses: resolveAddrs });
  assert.equal(planUnchanged.status, "ready");
  if (planUnchanged.status !== "ready") throw new Error("expected ready");
  assert.deepEqual(planUnchanged.dirtyPricedEdgeIds, []);
  assert.equal(planUnchanged.preCachedQuotes.length, 3);

  // Step 3: Change X in snap1 (SKIPPED by Latest-Wins solver!), then change Y in snap2 -> prepare(snap2) MUST detect BOTH X and Y dirty!
  const _snap1Skipped = src.ingestMessage(
    JSON.stringify({
      venues: [
        { maker: "MX", quoteAddress: poolX, blockNumber: 301, timestamp: (nowMs + 100) * 1_000_000, pricedAddresses: [poolX], stateOverride: { [oracleX]: { stateDiff: { [slot0]: "0x02" } } } },
      ],
    }),
    nowMs + 100,
  )!;
  const snap2AfterSkip = src.ingestMessage(
    JSON.stringify({
      venues: [
        { maker: "MY", quoteAddress: poolY, blockNumber: 301, timestamp: (nowMs + 200) * 1_000_000, pricedAddresses: [poolY], stateOverride: { [oracleY]: { stateDiff: { [slot0]: "0x02" } } } },
      ],
    }),
    nowMs + 200,
  )!;
  const planAfterSkip = cache.prepareSnapshot({ snapshot: snap2AfterSkip, head, graphGeneration: 300, expandRelatedEdgeIds: expand, resolveEdgesForAddresses: resolveAddrs });
  assert.equal(planAfterSkip.status, "ready");
  if (planAfterSkip.status !== "ready") throw new Error("expected ready");
  assert.deepEqual(
    [...planAfterSkip.dirtyPricedEdgeIds].sort(),
    ["edgeX", "edgeY"],
    "coalesced X update MUST still be detected dirty alongside Y while Z stays cached",
  );
  assert.deepEqual(planAfterSkip.preCachedQuotes.map((q) => q.edgeId), ["edgeZ"]);

  // Step 4: Withdraw X (`maker: null`) -> X and its reverse sibling `edgeX_rev` are added to disabledEdgeIds!
  const snapWithdrawX = src.ingestMessage(
    JSON.stringify({ venues: [{ maker: null, quoteAddress: poolX, blockNumber: 301 }] }),
    nowMs + 300,
  )!;
  const planWithdrawX = cache.prepareSnapshot({ snapshot: snapWithdrawX, head, graphGeneration: 300, expandRelatedEdgeIds: expand, resolveEdgesForAddresses: resolveAddrs });
  assert.equal(planWithdrawX.status, "ready");
  if (planWithdrawX.status !== "ready") throw new Error("expected ready");
  assert.equal(planWithdrawX.disabledEdgeIds.includes("edgeX"), true);
  assert.equal(planWithdrawX.disabledEdgeIds.includes("edgeX_rev"), true);

  // Step 5: Withdraw remaining Y & Z -> published overlay clears to null!
  const snapClearAll = src.ingestMessage(
    JSON.stringify({
      venues: [
        { maker: null, quoteAddress: poolY, blockNumber: 301 },
        { maker: null, quoteAddress: poolZ, blockNumber: 301 },
      ],
    }),
    nowMs + 400,
  )!;
  const planEmpty = cache.prepareSnapshot({ snapshot: snapClearAll, head, graphGeneration: 300, expandRelatedEdgeIds: expand, resolveEdgesForAddresses: resolveAddrs });
  assert.equal(planEmpty.status, "empty_cleared");
  assert.equal(cache.getFreshOverlay(head, 300, { nowMs: nowMs + 410 }), null);

  // Step 6: BackrunOverlayGraph disabledOverlayEdgeIds prevents borrowing stale base-graph quotes,
  // AND onlyImprovedSignals=false keeps continuous active PropAMM pools!
  const eProp = makeSwapEdge("prop:weth->usdc", POOL_TEMPEST, ADDR.WETH, ADDR.USDC);
  const eDex = makeSwapEdge("dex:usdc->weth", POOL_UNI, ADDR.USDC, ADDR.WETH);
  const g = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  // Block N base graph had prop=105 USDC, dex=1.0 WETH per 102 USDC
  g.applyPricing(
    makePricingPublication(300, SAMPLE_HEAD.hash, [eProp, eDex], [
      ["prop:weth->usdc", E18, 105_000_000n],
      ["dex:usdc->weth", 102_000_000n, E18],
    ]),
  );
  // In block N+1, prop slightly worsened from 105 -> 104 USDC (improved === false vs stale block-N 105!),
  // yet 104 -> 102 is STILL profitable (+196 bps)! With onlyImprovedSignals=false, it MUST be found!
  const resContinuous = g.enumerateWithPostVictimOverlay(
    [{ edgeId: "prop:weth->usdc", amountIn: E18, amountOut: 104_000_000n }],
    { onlyImprovedSignals: false, requireOverlayEdge: true },
  );
  assert.equal(resContinuous.candidates.length, 1, "onlyImprovedSignals=false must keep profitable continuous active PropAMM pool");

  // Conversely, if prop withdrew (`disabledOverlayEdgeIds: ["prop:weth->usdc"]`) and dex updated,
  // enumeration MUST NOT fall back to prop's stale block-N 105 USDC quote in quotesById!
  const resMasked = g.enumerateWithPostVictimOverlay(
    [{ edgeId: "dex:usdc->weth", amountIn: 101_000_000n, amountOut: E18 }],
    { disabledOverlayEdgeIds: ["prop:weth->usdc"], requireOverlayEdge: true },
  );
  assert.equal(resMasked.candidates.length, 0, "disabledOverlayEdgeIds must block fallback to stale base-graph quote");

  // Step 7: EthSimulateV1Simulator batch getSavedInput preserves extraStateDiffOverrides AND blockFeeRecipient!
  const runtimeImg = loadBotVmRuntimeCode(OWNER);
  const diffFee: SanitizedStateDiffOverrides = {
    [ORACLE_DA7]: { [slot0]: "0x" + "c".repeat(64) },
  };
  let seenFeeRecipient: string | undefined;
  const balanceTag = ethers.keccak256(ethers.toUtf8Bytes("mev.static-balance-observer.result.v3"));
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const blockCall = body.params[0].blockStateCalls[0];
      seenFeeRecipient = blockCall.blockOverrides?.feeRecipient;
      const calls: Array<{ data: string }> = blockCall.calls;
      if (calls.length === 3) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: [{
            number: blockCall.blockOverrides.number,
            timestamp: blockCall.blockOverrides.time,
            gasLimit: blockCall.blockOverrides.gasLimit,
            baseFeePerGas: blockCall.blockOverrides.baseFeePerGas,
            parentHash: SAMPLE_HEAD.hash,
            calls: [
              { status: "0x1", gasUsed: "0x8000", returnData: balanceTag + "0".repeat(64), logs: [] },
              { status: "0x1", gasUsed: "0x20000", returnData: "0x", logs: [] },
              { status: "0x1", gasUsed: "0x8000", returnData: balanceTag + (10n ** 15n).toString(16).padStart(64, "0"), logs: [] },
            ],
          }],
        }));
        return;
      }
      const batchRet = encodeMockSolverBatchResults([
        { ok: true, gasUsed: 150_000n, preBal: 0n, postBal: 10n ** 15n },
        { ok: true, gasUsed: 150_000n, preBal: 0n, postBal: 10n ** 15n },
      ]);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: [{
          number: blockCall.blockOverrides.number,
          timestamp: blockCall.blockOverrides.time,
          gasLimit: blockCall.blockOverrides.gasLimit,
          baseFeePerGas: blockCall.blockOverrides.baseFeePerGas,
          parentHash: SAMPLE_HEAD.hash,
          calls: calls.map(() => ({ status: "0x1", gasUsed: "0x50000", returnData: batchRet, logs: [] })),
        }],
      }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const sim = new EthSimulateV1Simulator(`http://127.0.0.1:${port}`, EXECUTOR, OWNER, runtimeImg, true, undefined, {
    solverBatchProbe: true,
    staticLowering: false,
  });
  try {
    const { concatBytes, uint24ToBytes, uint256ToBytes } = await import("../../encoder.js");
    const abi = ethers.AbiCoder.defaultAbiCoder();
    const templateBytes = ethers.getBytes("0x38ed1739" + abi.encode(["uint256", "address"], [0n, EXECUTOR]).slice(2));
    const mkProg = (tokIn: string, pool: string) =>
      ethers.hexlify(
        concatBytes(
          Uint8Array.of(1),
          Uint8Array.of(4),
          ethers.getBytes(tokIn),
          ethers.getBytes(pool),
          Uint8Array.of(0),
          uint256ToBytes(ethers.MaxUint256),
          Uint8Array.of(1),
          ethers.getBytes(pool),
          Uint8Array.of(0, 255, 0, 0, 0, 0, 0, 0, 1),
          uint24ToBytes(4),
          Uint8Array.of(0),
          uint24ToBytes(templateBytes.length),
          templateBytes,
        ),
      );
    const dummyPlan = {
      root: {
        adapterId: "runtime-amount-flow",
        target: EXECUTOR,
        tokenIn: ADDR.WETH,
        tokenOut: ADDR.WETH,
        amount: E18,
        params: {
          legs: JSON.stringify([
            { tokenIn: ADDR.WETH, tokenOut: ADDR.USDC, program: mkProg(ADDR.WETH, POOL_UNI) },
            { tokenIn: ADDR.USDC, tokenOut: ADDR.WETH, program: mkProg(ADDR.USDC, POOL_TEMPEST) },
          ]),
          quoteToleranceRawUnits: 0n,
          minimumReturn: E18 + 1n,
        },
        children: [],
      },
      netProfit: 10n ** 15n,
      profitToken: ADDR.WETH,
      flashAmount: E18,
      templateName: "batch-saved-input-test",
    };
    const src300 = { number: SAMPLE_HEAD.number, hash: SAMPLE_HEAD.hash, generation: SAMPLE_HEAD.number };
    const hdr300 = { ...SAMPLE_HEAD, transactionHashes: [] };
    const [r1, r2] = await sim.simulateBatch([dummyPlan, dummyPlan], {
      source: src300,
      header: hdr300,
      captureAmountEvidence: true,
      extraStateDiffOverrides: diffFee,
      blockFeeRecipient: DEFAULT_BOMBORA_FEE_RECIPIENT,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
    });
    assert.equal(r1!.success, true);
    assert.equal(r2!.success, true);
    assert.equal(seenFeeRecipient, DEFAULT_BOMBORA_FEE_RECIPIENT);
    assert.ok(ethSimulateV1AmountFeeBasis(r1, src300), "batched getSavedInput must produce valid authenticated fee basis");
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("Commit 3 replacement lanes: RFC-4122 wire UUID domain isolation, same-signal +1%/+4% & dual Wave 2 upgrades, endpoint isolation, out-of-order coalescing, HTTP timeout unknown order, dequeue re-verification, cancel bid-floor release, and unauthorized live fail-closed", async () => {
  // 1. Wire UUID format & disjoint domain namespaces (`public-a`, `public-b-pamm`, `state-stream`)
  const logical = "0x" + "11".repeat(32) + ":200";
  const uA = encodeBuilderWireReplacementUuid(logical, "public-a");
  const uB = encodeBuilderWireReplacementUuid(logical, "public-b-pamm");
  const uS = encodeBuilderWireReplacementUuid(logical, "state-stream");
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  assert.match(uA, uuidRe);
  assert.match(uB, uuidRe);
  assert.match(uS, uuidRe);
  assert.equal(new Set([uA, uB, uS]).size, 3, "A, B, and state-stream wire UUIDs must be strictly disjoint");
  assert.equal(encodeBuilderWireReplacementUuid(logical, "state-stream"), uS, "deterministic across send and cancel");

  // 2. Same-signal strict upgrade (+1%, +4%, and two Wave 2 revisions) vs cross-signal +5% step, plus cancel bid-floor release
  const dryExec = new BuilderBundleExecutor({
    bundleMode: "state-stream-atomic",
    builderNames: "bombora,titan",
    dryRun: true,
    stateStreamMinBidStepBps: 500, // +5%
    stateStreamMinBidStepWei: 5_000_000_000_000n,
  });
  const sigA = ethers.id("same-signal-A");
  const sigB = ethers.id("other-signal-B");
  const mkDry = (signalId: string, bid: bigint, wave: 1 | 2) => ({
    signalId,
    signedArbRawTx: "0x",
    targetBlock: 500,
    replacementUuid: "state-stream:bombora:500",
    expectedGrossProfitWeth: bid + 50_000_000_000_000n,
    expectedBaseGasCostWei: 20_000_000_000_000n,
    coinbaseBidWei: bid,
    expectedNetProfitWei: 30_000_000_000_000n,
    gasUsed: 200_000n,
    edgeIds: ["e1"],
    amountInWeth: E18,
    wave,
    evalMs: 4,
  });

  const base100 = await dryExec.submitStateStreamBundle(mkDry(sigA, 100_000_000_000_000n, 1));
  assert.equal(base100.accepted, true);
  // Same signal +1% (Wave 2 static lowering) -> ACCEPTED!
  const samePlus1 = await dryExec.submitStateStreamBundle(mkDry(sigA, 101_000_000_000_000n, 2));
  assert.equal(samePlus1.accepted, true);
  // Same signal +4% (second Wave 2 amount refinement, monotonic revision > prior revision) -> ACCEPTED!
  const samePlus4 = await dryExec.submitStateStreamBundle(mkDry(sigA, 104_000_000_000_000n, 2));
  assert.equal(samePlus4.accepted, true);
  assert.ok((samePlus4.revision ?? 0) > (samePlus1.revision ?? 0));
  // Same signal equal or lower bid -> REJECTED (`non_improving_replacement_bid`)
  const sameFlat = await dryExec.submitStateStreamBundle(mkDry(sigA, 104_000_000_000_000n, 2));
  assert.equal(sameFlat.accepted, false);
  assert.equal(sameFlat.rejectedReason, "non_improving_replacement_bid");
  // Different signal +2% (< +5% step) -> REJECTED (`state_stream_bid_below_step_threshold`)
  const otherPlus2 = await dryExec.submitStateStreamBundle(mkDry(sigB, 106_000_000_000_000n, 1));
  assert.equal(otherPlus2.accepted, false);
  assert.equal(otherPlus2.rejectedReason, "state_stream_bid_below_step_threshold");
  // Cancel releases bid floor -> lower-bid rebuild (60 < 104) SUCCEEDS!
  assert.equal(await dryExec.cancelStateStreamBundle("state-stream:bombora:500"), true);
  const rebuildLower = await dryExec.submitStateStreamBundle(mkDry(sigB, 60_000_000_000_000n, 1));
  assert.equal(rebuildLower.accepted, true);

  // 3. Live non-blocking per-(builder, wireUuid) single-flight lanes:
  //    endpoint isolation + coalescing + slow low-bid failure cannot roll back newer revision + HTTP timeout + dequeue check + cancel pending purge
  const wallet = new ethers.Wallet("0x" + "55".repeat(32));
  const mkRawArb = async (nonce: number, dataSuffix: string) =>
    wallet.signTransaction({
      type: 2,
      chainId: 1,
      to: EXECUTOR,
      value: 0n,
      gasLimit: 250_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 0n,
      nonce,
      data: `0x061cf194${dataSuffix}`,
    });
  const raw1 = await mkRawArb(1, "01");
  const raw2 = await mkRawArb(1, "02");
  const raw3 = await mkRawArb(1, "03");
  const raw4 = await mkRawArb(1, "04");
  const raw5 = await mkRawArb(1, "05");

  const prevPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevId = process.env.SEARCHER_LIVE_SESSION_ID;
  const permitDir = mkdtempSync(join(process.cwd(), ".commit3-lanes-test."));
  const permitPath = join(permitDir, "permit.json");
  try {
    chmodSync(permitDir, 0o700);
    const now = Date.now();
    writeFileSync(
      permitPath,
      JSON.stringify({
        schemaVersion: 1,
        runId: "commit3-lane-run",
        mode: "backrun",
        profitMode: "positive-ev",
        wallet: wallet.address,
        executor: EXECUTOR,
        chainId: 1,
        status: "active",
        firstTargetBlock: 600,
        lastTargetBlock: 610,
        maxBlocks: 11,
        startedAtMs: now - 1000,
        deadlineAtMs: now + 60_000,
        validUntilMs: now + 20_000,
        baselineBalanceWei: "100000000000000000",
        minimumBalanceWei: "80000000000000000",
        maxWalletWei: "200000000000000000",
      }),
      { mode: 0o600 },
    );
    chmodSync(permitPath, 0o600);
    process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
    process.env.SEARCHER_LIVE_SESSION_ID = "commit3-lane-run";

    let head = { number: 599, hash: "0x" + "a9".repeat(32) };
    const wireLog: Array<{ builder: string; txHash: string; wireUuid: string }> = [];
    const cancelWireLog: Array<{ builder: string; wireUuid: string }> = [];
    const titanGates: Array<() => void> = [];
    let holdBombora: (() => void) | undefined;
    let pauseBombora = false;
    let failNextTitan = true;
    let timeoutNextBombora = false;

    const laneExec = new BuilderBundleExecutor({
      bundleMode: "state-stream-atomic",
      builderNames: "bombora,titan",
      dryRun: false,
      allowLiveSubmission: true,
      signerPrivateKey: wallet.privateKey,
      executorAddress: EXECUTOR,
      creditLiveMarkerPath: MISSING_CREDIT_MARKER,
      stateStreamMaxSameSnapshotUpgrades: 8,
      getCurrentHead: () => head,
      transport: {
        async sendToBuilder(builder, bundle, _w, _s, obs) {
          obs.beforeSend?.();
          wireLog.push({
            builder: builder.name,
            txHash: obs.txHash,
            wireUuid: bundle.replacementUuid ?? "",
          });
          if (builder.name === "bombora" && pauseBombora) await new Promise<void>(resolve => { holdBombora = resolve; });
          if (builder.name === "bombora" && timeoutNextBombora) {
            timeoutNextBombora = false;
            const err = new Error("request timed out");
            err.name = "TimeoutError";
            throw err;
          }
          if (builder.name === "titan") {
            await new Promise<void>((r) => titanGates.push(r));
            if (failNextTitan) {
              failNextTitan = false;
              return { builder: "titan", accepted: false, error: "http_502" };
            }
          }
          return { builder: builder.name, accepted: true, bundleHash: `0x${"cc".repeat(32)}` };
        },
        async cancelAtBuilder(builder, wireUuid) {
          cancelWireLog.push({ builder: builder.name, wireUuid });
          return true;
        },
      },
    });

    const mkLiveReq = (rawTx: string, bid: bigint, guard?: () => string | null) => ({
      signalId: sigA,
      signedArbRawTx: rawTx,
      targetBlock: 600,
      originHeadNumber: 599,
      parentBlockHash: head.hash,
      replacementUuid: "state-stream:bombora:600",
      expectedGrossProfitWeth: bid + 50_000_000_000_000n,
      expectedBaseGasCostWei: 20_000_000_000_000n,
      coinbaseBidWei: bid,
      expectedNetProfitWei: 30_000_000_000_000n,
      gasUsed: 200_000n,
      edgeIds: ["e1"],
      amountInWeth: E18,
      wave: 2 as const,
      evalMs: 3,
      ...(guard ? { dequeueGuard: guard } : {}),
    });

    // Enqueue rev 1 (non-blocking!): bombora finishes immediately while titan holds rev 1 open!
    const q1 = await laneExec.enqueueStateStreamBundle(mkLiveReq(raw1, 100_000_000_000_000n));
    assert.equal(q1.accepted, true);
    assert.equal(q1.queued, true);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(titanGates.length, 1, "titan has rev 1 in-flight");

    // Endpoint isolation + coalescing: enqueue rev 2 (+1%) and rev 3 (+4%) while titan is STILL stuck on rev 1!
    const q2 = await laneExec.enqueueStateStreamBundle(mkLiveReq(raw2, 101_000_000_000_000n));
    const q3 = await laneExec.enqueueStateStreamBundle(mkLiveReq(raw3, 104_000_000_000_000n));
    assert.equal(q2.accepted, true);
    assert.equal(q3.accepted, true);
    await new Promise((r) => setTimeout(r, 5));

    // Bombora already received rev 1, rev 2, AND rev 3 without waiting for slow titan!
    const bomboraSends = wireLog.filter((w) => w.builder === "bombora");
    assert.equal(bomboraSends.length, 3, "fast bombora endpoint must not be blocked by slow titan");
    // Meanwhile titan has ONLY sent rev 1 so far (rev 2 was coalesced into rev 3 in titan's pending slot)!
    assert.equal(wireLog.filter((w) => w.builder === "titan").length, 1);
    assert.equal(laneExec.coalescedPendingCount, 1);

    // Release titan rev 1 (which returns accepted=false!):
    // rev 1 failing on titan MUST NOT roll back active bid floor (104), and titan immediately dequeues rev 3 (skipping coalesced rev 2)!
    titanGates.shift()!();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(titanGates.length, 1, "titan dequeued rev 3 directly after rev 1");
    const titanSends = wireLog.filter((w) => w.builder === "titan");
    assert.equal(titanSends.length, 2);
    assert.equal(titanSends[1]!.txHash, ethers.keccak256(raw3).toLowerCase(), "titan skipped superseded rev 2 and sent rev 3 in strict order");
    titanGates.shift()!();
    await laneExec.flushDeliveries();

    // Verify bid floor is STILL 104 (not rolled back by titan's rev 1 failure): bidding 102 is rejected!
    const below104 = await laneExec.enqueueStateStreamBundle(mkLiveReq(raw4, 102_000_000_000_000n));
    assert.equal(below104.accepted, false);
    assert.equal(below104.rejectedReason, "non_improving_replacement_bid");

    // HTTP timeout records remoteOrderUnknownCount
    timeoutNextBombora = true;
    const pTimeout = laneExec.submitStateStreamBundle(mkLiveReq(raw4, 108_000_000_000_000n));
    await new Promise((r) => setTimeout(r, 5));
    titanGates.shift()!();
    const resTimeout = await pTimeout;
    assert.equal(resTimeout.accepted, true);
    assert.deepEqual(resTimeout.remoteOrderUnknownEndpoints, ["bombora"]);
    assert.equal(laneExec.remoteOrderUnknownCount, 1);

    // Dequeue re-verification + cancel pending purge: hold titan in-flight on rev A, queue rev B with expiring guard -> dropped at dequeue (0 wire send)!
    let guardDisconnected = false;
    void laneExec.enqueueStateStreamBundle(mkLiveReq(raw4, 110_000_000_000_000n));
    await new Promise((r) => setTimeout(r, 5));
    void laneExec.enqueueStateStreamBundle(
      mkLiveReq(raw5, 112_000_000_000_000n, () => (guardDisconnected ? "stream_disconnected" : null)),
    );
    guardDisconnected = true;
    const titanCountBefore = wireLog.filter((w) => w.builder === "titan").length;
    titanGates.shift()!();
    await laneExec.flushDeliveries();
    assert.equal(
      wireLog.filter((w) => w.builder === "titan").length,
      titanCountBefore,
      "disconnected/expired queued item must be dropped at dequeue with 0 wire sends",
    );
    assert.ok(laneExec.dequeueDroppedCount >= 1);

    // Cancel sends the EXACT SAME RFC-4122 wireUuid as eth_sendBundle!
    const expectedWire600 = encodeBuilderWireReplacementUuid("state-stream:bombora:600", "state-stream");
    assert.equal(bomboraSends[0]!.wireUuid, expectedWire600);
    await laneExec.cancelStateStreamBundle("state-stream:bombora:600");
    assert.deepEqual(
      cancelWireLog.map((c) => `${c.builder}:${c.wireUuid}`),
      [`bombora:${expectedWire600}`, `titan:${expectedWire600}`],
    );

    pauseBombora = true;
    const reopened = await laneExec.enqueueStateStreamBundle(mkLiveReq(raw5, 112_000_000_000_000n));
    assert.ok(reopened.accepted);
    const secondWire = wireLog.at(-1)!.wireUuid;
    assert.notEqual(secondWire, expectedWire600);
    assert.equal(reopened.wireReplacementUuid, secondWire);
    assert.equal(await laneExec.cancelExpiredBundles(600), 1);
    assert.deepEqual(cancelWireLog.slice(2).map(c => c.wireUuid), [secondWire, secondWire]);
    holdBombora!();
    titanGates.shift()!();
    await laneExec.flushDeliveries();
    assert.equal(await laneExec.cancelStateStreamBundle("state-stream:bombora:600"), false);

    // 4. Unauthorized live safety: missing SEARCHER_BACKRUN_ALLOW_LIVE=1 refuses startup before opening WS (0 signatures, 0 sends)
    let wsOpened = 0;
    await assert.rejects(
      () =>
        startBuilderStateStreamTrigger({
          runtime: {} as never,
          provider: {} as never,
          rpcUrl: "http://127.0.0.1:8545",
          executorAddress: EXECUTOR,
          ownerAddress: wallet.address,
          signerPrivateKey: wallet.privateKey,
          dryRun: false,
          env: {
            SEARCHER_BUILDER_STATE_STREAM_LIVE: "1",
            SEARCHER_LIVE_SESSION_PATH: permitPath,
            SEARCHER_LIVE_SESSION_ID: "commit3-lane-run",
            // SEARCHER_BACKRUN_ALLOW_LIVE intentionally omitted!
          },
          webSocketFactory: () => {
            wsOpened++;
            throw new Error("must not open WS");
          },
        }),
      /requires SEARCHER_BACKRUN_ALLOW_LIVE=1/,
    );
    assert.equal(wsOpened, 0);
  } finally {
    if (prevPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = prevPath;
    if (prevId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = prevId;
    rmSync(permitDir, { recursive: true, force: true });
  }
});

test("Commit 4 dual-bucket A/B & Rust dual-role mask: 32+1 retention, 0 extra R1/R2 RPCs, A no-cycle B has-cycle, B-first then A upgrades, strict dual-dominance, A timeout drop, victim/R2 conflict exclusion, private source isolation, and same-nonce distinct-UUID span=1 5-builder B delivery", async () => {
  // 0. parsePublicMempoolPammOverlayMode gating rules
  assert.equal(parsePublicMempoolPammOverlayMode({}), "off");
  assert.equal(parsePublicMempoolPammOverlayMode({ SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM: "0" }), "off");
  assert.equal(
    parsePublicMempoolPammOverlayMode({
      SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE: "shadow",
      SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM: "0",
    }),
    "shadow",
  );
  assert.equal(
    parsePublicMempoolPammOverlayMode({
      SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE: "live",
      SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM: "0",
    }),
    "shadow",
  );
  assert.equal(
    parsePublicMempoolPammOverlayMode({
      SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE: "live",
      SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM: "1",
    }),
    "live",
  );
  assert.throws(() =>
    parsePublicMempoolPammOverlayMode({ SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE: "invalid" }),
  );

  // 1. JS -> Native Rust 32+1 dual-role retention via BackrunOverlayGraph.enumerateWithPostVictimOverlay:
  //    32 higher-spread pure-victim cycles + 1 pure-PropAMM cycle MUST NOT evict the 33rd [victim + PropAMM] hybrid cycle!
  const g33 = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const victimBuyEdge = makeSwapEdge("v-buy", POOL_UNI, ADDR.WETH, ADDR.USDC);
  const pureVictimSells = Array.from({ length: 32 }, (_, idx) =>
    makeSwapEdge(
      `base-sell-${idx}`,
      `0x${(0x9000 + idx).toString(16).padStart(40, "0")}`,
      ADDR.USDC,
      ADDR.WETH,
    ),
  );
  const propSellEdge = makeSwapEdge("prop-sell-33", POOL_TEMPEST, ADDR.USDC, ADDR.WETH);
  const propBuyOnlyEdge = makeSwapEdge(
    "prop-buy-only",
    "0x" + "88".repeat(20),
    ADDR.WETH,
    ADDR.USDC,
  );
  const all33Edges = Object.freeze([victimBuyEdge, ...pureVictimSells, propSellEdge, propBuyOnlyEdge]);
  const base33Quotes: Array<readonly [string, bigint, bigint]> = [
    [victimBuyEdge.canonicalEdgeId as string, E18, 2_700_000_000n],
    ...pureVictimSells.map(
      (e, idx) =>
        [
          e.canonicalEdgeId as string,
          3_000_000_000n,
          // Rates 1.50 down to 1.19 ETH per 3000 USDC (all far higher than PropAMM's 1.01 ETH!)
          BigInt(150 - idx) * 10_000_000_000_000_000n,
        ] as const,
    ),
  ];
  g33.applyPricing(makePricingPublication(SAMPLE_HEAD.number, SAMPLE_HEAD.hash, all33Edges, base33Quotes) as never);
  g33.ensureStandbySlots([propSellEdge.id, propBuyOnlyEdge.id]);

  const active33 = [{ edgeId: victimBuyEdge.id, amountIn: E18, amountOut: 3_300_000_000n }];
  const passive33 = [
    { edgeId: propSellEdge.id, amountIn: 3_000_000_000n, amountOut: 1_000_000_000_000_000_000n }, // +1000 bps with victimBuy
    { edgeId: propBuyOnlyEdge.id, amountIn: E18, amountOut: 3_900_000_000n }, // pure PropAMM +3000 bps without victim!
  ];

  const enumA33 = g33.enumerateWithPostVictimOverlay(active33, {
    fundingTokens: [ADDR.WETH],
    maxHops: 4,
    minSpreadBps: 5,
    maxCandidates: 4,
    requireOverlayEdge: true,
  });
  assert.equal(enumA33.candidates.length, 4);
  assert.ok(enumA33.candidates.every((c) => !c.edgeIds.includes(propSellEdge.id)));

  const enumB33 = g33.enumerateWithPostVictimOverlay(active33, {
    fundingTokens: [ADDR.WETH],
    passiveOverlayQuotes: passive33,
    maxHops: 4,
    minSpreadBps: 5,
    maxCandidates: 4,
    requireOverlayEdge: true,
    requirePassiveEdge: true,
  });
  assert.equal(enumB33.candidates.length, 1, "Rust pre-cap dual-role filter must retain the 33rd [victim + PropAMM] cycle");
  assert.deepEqual(enumB33.candidates[0]!.edgeIds, [victimBuyEdge.id, propSellEdge.id]);
  assert.equal(enumB33.rejectedWithoutOverlayEdge, 0);
  assert.equal(enumB33.rejectedWithoutPassiveEdge, 0);

  // 2. Full Dual-Bucket A/B evaluator + live 8-builder A (span=2) & 5-builder B (span=1) execution matrix
  const victimWallet = new ethers.Wallet("0x" + "61".repeat(32));
  const ourWallet = new ethers.Wallet("0x" + "62".repeat(32));
  const rawVictim = await victimWallet.signTransaction({
    type: 2,
    chainId: 1,
    to: POOL_UNI,
    value: 0n,
    gasLimit: 200_000n,
    maxFeePerGas: 5_000_000_000n,
    maxPriorityFeePerGas: 100_000_000n,
    nonce: 0,
    data: "0x128acb08",
  });
  const parsedVictim = ethers.Transaction.from(rawVictim);
  const mkVictimEvent = (source: BackrunPendingTxEvent["source"] = "public-mempool"): BackrunPendingTxEvent => ({
    source,
    receivedAtMs: Date.now(),
    hash: parsedVictim.hash!.toLowerCase(),
    from: victimWallet.address.toLowerCase(),
    to: POOL_UNI,
    data: "0x128acb08",
    value: "0x0",
    gas: "0x30d40",
    nonce: "0x0",
    maxFeePerGas: "0x12a05f200",
    maxPriorityFeePerGas: "0x5f5e100",
    type: "0x2",
    rawSignedTx: rawVictim,
  });

  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const eVictim = makeSwapEdge("v-uni", POOL_UNI, ADDR.WETH, ADDR.USDC);
  const eBaseExit = makeSwapEdge("base-exit", POOL_BASE_BACK, ADDR.USDC, ADDR.WETH);
  const ePropExit = makeSwapEdge("prop-exit", POOL_TEMPEST, ADDR.USDC, ADDR.WETH);
  const setBaseExitRate = (usdcOutWeth: bigint) => {
    graph.applyPricing(
      makePricingPublication(
        SAMPLE_HEAD.number,
        SAMPLE_HEAD.hash,
        Object.freeze([eVictim, eBaseExit, ePropExit]),
        [
          [eVictim.canonicalEdgeId as string, E18, 2_900_000_000n],
          ...(usdcOutWeth > 0n ? [[eBaseExit.canonicalEdgeId as string, 3_000_000_000n, usdcOutWeth] as const] : []),
        ],
      ) as never,
    );
  };
  setBaseExitRate(990_000_000_000_000_000n);

  const propDiff: SanitizedStateDiffOverrides = {
    [ORACLE_DA7]: { ["0x" + "22".repeat(32)]: "0x" + "bb".repeat(32) },
  };
  const mkOverlay = (overrides: Partial<PublicPammOverlaySnapshotView> = {}): PublicPammOverlaySnapshotView => ({
    streamName: "bombora",
    connectionEpoch: 1,
    snapshotSeq: 9,
    headNumber: SAMPLE_HEAD.number,
    headHash: SAMPLE_HEAD.hash.toLowerCase(),
    targetBlock: SAMPLE_HEAD.number + 1,
    targetSlot: 12_000_001,
    graphGeneration: SAMPLE_HEAD.number,
    feeRecipient: DEFAULT_BOMBORA_FEE_RECIPIENT,
    hasTrustedMetadata: true,
    stateDiffDigest: computeStateDiffDigest(propDiff),
    mergedStateDiff: propDiff,
    quotes: [{ edgeId: ePropExit.id, amountIn: 3_000_000_000n, amountOut: 1_050_000_000_000_000_000n }],
    disabledEdgeIds: [],
    publishedAtMs: Date.now(),
    earliestExpiresAtMs: Date.now() + 2_000,
    ...overrides,
  });

  // Configurable mock Round 1 / Round 2 / Round 3 profits & delays for Bucket A vs Bucket B
  let r1Count = 0;
  let r2Count = 0;
  let aCoarseGross = 300_000_000_000_000n;
  let aFinalGross = 300_000_000_000_000n;
  let aRefineGross = 0n;
  let aRefineDelayMs = 0;
  let aFinalDelayMs = 0;
  let bGross = 600_000_000_000_000n;
  let bGas = 200_000n;
  let aGas = 200_000n;
  let customImpact = {
    triggeredEdgeIds: [eVictim.id],
    directPhysicalEdgeIds: [eVictim.id],
    dependencyEdgeIds: [] as string[],
    rawTouchedEdgeIds: [eVictim.id],
    rawTouchedPoolKeys: [eVictim.poolId ?? POOL_UNI],
    rawTouchedAddresses: [POOL_UNI],
  };
  let claimStubWave: BackrunEvaluatedWave | null = null;

  const mockSim = {
    simulateStartupPrefixBatch: async (inputs: readonly unknown[]) => {
      r2Count++;
      return inputs.map(() => ({
        kind: "success" as const,
        returnData: "0x",
        gasUsed: 100_000n,
        targetBlock: SAMPLE_HEAD.number + 1,
        scriptHash: "0x" + "11".repeat(32),
        inputFundingMode: "native-prefix" as const,
        receipts: [{ amountIn: E18, amountOut: 3_200_000_000n }],
      }));
    },
    simulateBatch: async (
      plans: ReadonlyArray<{ templateName?: string; flashAmount?: bigint }>,
      ctx: { extraStateDiffOverrides?: SanitizedStateDiffOverrides; signal?: AbortSignal },
    ) => {
      const isB = Boolean(ctx.extraStateDiffOverrides);
      if (!isB && aRefineDelayMs > 0 && plans.length === 4) {
        await new Promise((r) => setTimeout(r, aRefineDelayMs));
      }
      ctx.signal?.throwIfAborted();
      return plans.map((p) => {
        const isRefine = !isB && plans.length === 4;
        const gross = isB ? bGross : isRefine && aRefineGross > 0n ? aRefineGross : aCoarseGross;
        const gas = isB ? bGas : aGas;
        return {
          success: gross > 0n,
          profitToken: ADDR.WETH,
          preProfitTokenBalance: 2n * E18,
          grossProfit: gross,
          netProfit: gross,
          gasUsed: gas,
          calldata: isB ? "0x061cf194bb" : `0x061cf194aa${(p.flashAmount ?? 0n) > E18 ? "02" : "01"}`,
          scriptHex: "0x05",
        };
      });
    },
    simulate: async (
      plan: { flashAmount?: bigint },
      ctx: { extraStateDiffOverrides?: SanitizedStateDiffOverrides; signal?: AbortSignal },
    ) => {
      const isB = Boolean(ctx.extraStateDiffOverrides);
      if (!isB && aFinalDelayMs > 0) {
        await new Promise((r) => setTimeout(r, aFinalDelayMs));
      }
      ctx.signal?.throwIfAborted();
      const isRefinedCall = !isB && aRefineGross > 0n && (plan.flashAmount ?? 0n) !== 10_000_000_000_000_000n;
      const gross = isB ? bGross : isRefinedCall ? aRefineGross : aFinalGross;
      const gas = isB ? bGas : aGas;
      return {
        success: gross > 0n,
        profitToken: ADDR.WETH,
        preProfitTokenBalance: 2n * E18,
        grossProfit: gross,
        netProfit: gross,
        gasUsed: gas,
        calldata: isB ? "0x061cf194bb" : isRefinedCall ? "0x061cf194aa02" : "0x061cf194aa01",
        scriptHex: "0x05",
      };
    },
    tryLowerProfitablePlan: async (_plan: unknown, original: unknown) => original,
  };

  const makeEval = (budgetMs = 450, enableRefine = true) =>
    new VictimOverlayEvaluator({
      getOwnerAvailableEthWei: () => 100n * 10n ** 18n,
      rpc: {
        postBatch: async () => {
          r1Count++;
          return [
            { id: 1, result: [{ calls: [{ status: "0x1", logs: [{ address: POOL_UNI, topics: [], data: "0x" }] }] }] },
            { id: 2, result: "0x0" },
          ];
        },
        postSingle: async () => ({ id: 1, result: [] }),
      },
      graph,
      classifyVictimLogs: () => customImpact,
      standingMarkerPath: MISSING_CREDIT_MARKER,
      evalBudgetMs: budgetMs,
      round3bTailBudgetMs: Math.min(120, budgetMs),
      enableWave2Refine: enableRefine,
      onVictimLogsClaimCheck: async () => claimStubWave,
      routeCompiler: {
        executorAddress: EXECUTOR,
        ownerAddress: ourWallet.address.toLowerCase(),
        preferRawEntry: true,
        supportedFundingTokens: [ADDR.WETH],
        // The offline signer has no tipper provider. Model the native executor explicitly.
        nativeCoinbaseSweepSupported: true,
        fastV3SweepSupported: true,
        simulator: mockSim as unknown as EthSimulateV1Simulator,
        compileStartupPrefixInput: () => ({ amount: 20_000_000_000_000_000n, legs: [] }),
        resolveCycleFlashRotations: (edgeIds) => [
          { rotatedEdgeIds: edgeIds, flashToken: ADDR.WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
        ],
        compileCycleExecution: ({ edgeIds, amountInWeth }) => ({
          executeCalldataHex: edgeIds.includes(ePropExit.id) ? "0x061cf194bb" : "0x061cf194aa",
          profitToken: ADDR.WETH,
          rotatedEdgeIds: edgeIds,
          maxFlashAmount: 10n * E18,
          maxFlashAmountWeth: 10n * E18,
          plan: {
            root: { adapterId: "mock", target: EXECUTOR, tokenIn: ADDR.WETH, tokenOut: ADDR.WETH, amount: amountInWeth, params: {}, children: [] },
            netProfit: 0n,
            profitToken: ADDR.WETH,
            flashAmount: amountInWeth,
            templateName: edgeIds.includes(ePropExit.id) ? "b-plan" : "a-plan",
          },
        }),
      },
    });

  // 2A. Baseline equivalence ("A 与关闭 B 的基线同输入同结果") + 0 extra R1/R2 RPCs + A callback never waits on slow B
  const evalBase = makeEval(450, false);
  r1Count = 0;
  r2Count = 0;
  const wavesOff: BackrunEvaluatedWave[] = [];
  const repOff = await evalBase.evaluate({
    tx: mkVictimEvent("public-mempool"),
    head: SAMPLE_HEAD,
    onWaveReady: (w) => {
      wavesOff.push(w);
    },
  });
  assert.equal(r1Count, 1);
  assert.equal(r2Count, 1);
  assert.equal(wavesOff.length, 1);

  r1Count = 0;
  r2Count = 0;
  let aCallbackAt = 0;
  let bCallbackFinishedAt = 0;
  const wavesOnA: BackrunEvaluatedWave[] = [];
  const wavesOnB: BackrunEvaluatedWave[] = [];
  const repOn = await evalBase.evaluate({
    tx: mkVictimEvent("public-mempool"),
    head: SAMPLE_HEAD,
    onWaveReady: (w) => {
      aCallbackAt = performance.now();
      wavesOnA.push(w);
    },
    publicBucketB: {
      getFreshOverlay: () => mkOverlay(),
      onBucketBWaveReady: async (w) => {
        await new Promise((r) => setTimeout(r, 25)); // Slow B delivery
        bCallbackFinishedAt = performance.now();
        wavesOnB.push(w);
      },
    },
  });
  assert.equal(r1Count, 1, "Bucket B must issue 0 extra Round 1 RPCs");
  assert.equal(r2Count, 1, "Bucket B must issue 0 extra Round 2 RPCs");
  assert.equal(repOn.outcome, repOff.outcome);
  assert.equal(wavesOnA[0]!.coinbaseBidWei, wavesOff[0]!.coinbaseBidWei);
  assert.equal(wavesOnA[0]!.expectedNetProfitWei, wavesOff[0]!.expectedNetProfitWei);
  assert.ok(aCallbackAt > 0 && aCallbackAt < bCallbackFinishedAt, "Bucket A callback must fire before slow Bucket B delivery");
  assert.equal(repOn.bucketB?.decision, "submitted_dual_dominant");
  assert.equal(wavesOnB.length, 1);
  assert.equal(wavesOnA[0]!.decisionId, wavesOnB[0]!.decisionId, "shared decisionId across A and B");

  // 2B. "A 无环而 B 有环" (Fork before empty return!) + Claim winner does NOT pollute A/B comparison
  setBaseExitRate(0n); // Base exit unquoted -> Bucket A has 0 cycles!
  claimStubWave = {
    ...wavesOnA[0]!,
    coinbaseBidWei: 9_000_000_000_000_000n,
    expectedNetProfitWei: 9_000_000_000_000_000n, // Huge dry-run claim winner MUST NOT block B!
  };
  const bWhenANoCycle: BackrunEvaluatedWave[] = [];
  const repANoCycle = await evalBase.evaluate({
    tx: mkVictimEvent("public-mempool"),
    head: SAMPLE_HEAD,
    publicBucketB: {
      getFreshOverlay: () => mkOverlay(),
      onBucketBWaveReady: (w) => {
        bWhenANoCycle.push(w);
      },
    },
  });
  assert.equal(repANoCycle.overlayCandidatesCount, 0, "Bucket A had 0 cycles");
  assert.equal(repANoCycle.bucketB?.decision, "submitted_a_no_solution");
  assert.equal(bWhenANoCycle.length, 1, "Bucket B closes hybrid cycle via PropAMM when A has 0 cycles");
  claimStubWave = null;
  setBaseExitRate(990_000_000_000_000_000n);

  // 2C. "B 先完成，A 后续升价": A Wave 1 = 300e12, B finishes = 600e12 while A is refining, then A Wave 2 upgrades to 800e12 -> B DROPPED!
  aCoarseGross = 300_000_000_000_000n;
  aFinalGross = 300_000_000_000_000n;
  aRefineGross = 800_000_000_000_000n;
  aRefineDelayMs = 30;
  bGross = 600_000_000_000_000n;
  const evalRefine = makeEval(450, true);
  const bUpgradeDropped: BackrunEvaluatedWave[] = [];
  const aUpgradedWaves: BackrunEvaluatedWave[] = [];
  const repBFirstThenAUpgrades = await evalRefine.evaluate({
    tx: mkVictimEvent("public-mempool"),
    head: SAMPLE_HEAD,
    onWaveReady: (w) => {
      aUpgradedWaves.push(w);
    },
    publicBucketB: {
      getFreshOverlay: () => mkOverlay(),
      onBucketBWaveReady: (w) => {
        bUpgradeDropped.push(w);
      },
    },
  });
  assert.equal(aUpgradedWaves.length, 2, "A emitted Wave 1 then upgraded Wave 2");
  assert.equal(repBFirstThenAUpgrades.bucketB?.decision, "dropped_not_strictly_dominant_over_a");
  assert.equal(bUpgradeDropped.length, 0, "B must wait for A's Wave 2 upgrade and drop when A surpasses B");
  aRefineGross = 0n;
  aRefineDelayMs = 0;

  // 2D. "B 任一指标相等或更差": equal gross/bid/net -> REJECTED!
  aCoarseGross = 600_000_000_000_000n;
  aFinalGross = 600_000_000_000_000n;
  bGross = 600_000_000_000_000n;
  const bEqualDropped: BackrunEvaluatedWave[] = [];
  const repEqual = await evalBase.evaluate({
    tx: mkVictimEvent("public-mempool"),
    head: SAMPLE_HEAD,
    publicBucketB: {
      getFreshOverlay: () => mkOverlay(),
      onBucketBWaveReady: (w) => {
        bEqualDropped.push(w);
      },
    },
  });
  assert.equal(repEqual.bucketB?.decision, "dropped_not_strictly_dominant_over_a");
  assert.equal(bEqualDropped.length, 0);

  // 2E. "A 超时": A stalls past budget -> B MUST NOT treat A timeout as "no solution" and MUST DROP B!
  aFinalDelayMs = 120;
  const evalShort = makeEval(35, false);
  bGross = 900_000_000_000_000n;
  const bOnATimeout: BackrunEvaluatedWave[] = [];
  const repATimeout = await evalShort.evaluate({
    tx: mkVictimEvent("public-mempool"),
    head: SAMPLE_HEAD,
    publicBucketB: {
      getFreshOverlay: () => mkOverlay({ earliestExpiresAtMs: Date.now() + 30 }),
      onBucketBWaveReady: (w) => {
        bOnATimeout.push(w);
      },
    },
  });
  assert.equal(repATimeout.bucketB?.decision, "dropped_a_timeout_or_unresolved");
  assert.equal(bOnATimeout.length, 0, "A timeout must never authorize B as A-no-solution");
  aFinalDelayMs = 0;
  aCoarseGross = 300_000_000_000_000n;
  aFinalGross = 300_000_000_000_000n;

  // 2F. Victim touches shared PropAMM pool or stateDiff address -> B excludes/skips cleanly
  customImpact = {
    triggeredEdgeIds: [eVictim.id],
    directPhysicalEdgeIds: [eVictim.id],
    dependencyEdgeIds: [],
    rawTouchedEdgeIds: [eVictim.id, ePropExit.id], // Unfiltered standby touch on PropAMM pool!
    rawTouchedPoolKeys: [eVictim.poolId ?? POOL_UNI, ePropExit.poolId ?? POOL_TEMPEST],
    rawTouchedAddresses: [POOL_UNI, POOL_TEMPEST],
  };
  const repPoolConflict = await evalBase.evaluate({
    tx: mkVictimEvent("public-mempool"),
    head: SAMPLE_HEAD,
    publicBucketB: {
      getFreshOverlay: () => mkOverlay(),
      onBucketBWaveReady: () => {
        throw new Error("must not emit B on shared pool touch conflict");
      },
    },
  });
  assert.equal(repPoolConflict.bucketB?.decision, "skipped_no_unconflicted_passive_quotes");

  customImpact = {
    triggeredEdgeIds: [eVictim.id],
    directPhysicalEdgeIds: [eVictim.id],
    dependencyEdgeIds: [],
    rawTouchedEdgeIds: [eVictim.id],
    rawTouchedPoolKeys: [eVictim.poolId ?? POOL_UNI],
    rawTouchedAddresses: [POOL_UNI, ORACLE_DA7], // Victim log touched stateDiff contract!
  };
  const repOrderConflict = await evalBase.evaluate({
    tx: mkVictimEvent("public-mempool"),
    head: SAMPLE_HEAD,
    publicBucketB: {
      getFreshOverlay: () => mkOverlay(),
      onBucketBWaveReady: () => {
        throw new Error("must not emit B on stateDiff order conflict");
      },
    },
  });
  assert.equal(repOrderConflict.bucketB?.decision, "skipped_victim_state_diff_order_conflict");
  customImpact = {
    triggeredEdgeIds: [eVictim.id],
    directPhysicalEdgeIds: [eVictim.id],
    dependencyEdgeIds: [],
    rawTouchedEdgeIds: [eVictim.id],
    rawTouchedPoolKeys: [eVictim.poolId ?? POOL_UNI],
    rawTouchedAddresses: [POOL_UNI],
  };

  // 2G. MEV Blocker & SERVO Bucket B compliant-stream isolation:
  //     - Titan-EU-exclusive stream MUST NEVER be overlaid on MEV Blocker or SERVO.
  //     - Compliant multi-builder stream (`bombora`) IS allowed and preserves victimSource!
  const mevTitanWaves: BackrunEvaluatedWave[] = [];
  const repMevTitan = await evalBase.evaluate({
    tx: mkVictimEvent("mev-blocker"),
    head: SAMPLE_HEAD,
    publicBucketB: {
      getFreshOverlay: () => mkOverlay({ streamName: "titan-eu" }),
      onBucketBWaveReady: (w) => {
        mevTitanWaves.push(w);
        throw new Error("MEV Blocker must NEVER overlay Titan-EU-exclusive stream");
      },
    },
  });
  assert.equal(mevTitanWaves.length, 0, "MEV Blocker must never submit Titan-EU Bucket B wave");
  assert.equal(repMevTitan.bucketB?.decision, "skipped_no_fresh_overlay");

  const mevBomboraWaves: BackrunEvaluatedWave[] = [];
  const repMevBombora = await evalBase.evaluate({
    tx: mkVictimEvent("mev-blocker"),
    head: SAMPLE_HEAD,
    publicBucketB: {
      getFreshOverlay: () => mkOverlay({ streamName: "bombora" }),
      onBucketBWaveReady: (w) => {
        mevBomboraWaves.push(w);
        return true;
      },
    },
  });
  assert.equal(mevBomboraWaves.length, 1, "MEV Blocker must evaluate compliant Bombora Bucket B");
  assert.equal(mevBomboraWaves[0]!.victimSource, "mev-blocker");
  assert.equal(repMevBombora.bucketB?.decision, "submitted_dual_dominant");

  // 2H. Live end-to-end A (8-builder, span=2) + B (5-builder, span=1, allowOurTxRevert=false):
  //     verifies SAME frozen nonce, DISTINCT RFC-4122 wire UUIDs, B strictly N+1 (1 block only), 2-tx [victim, txB], 0 revertingTxHashes!
  const prevPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevId = process.env.SEARCHER_LIVE_SESSION_ID;
  const permitDir = mkdtempSync(join(process.cwd(), ".commit4-ab-live-test."));
  const permitPath = join(permitDir, "permit.json");
  const shadowA = join(permitDir, "backrun-builder-shadow.jsonl");
  const shadowB = join(permitDir, "backrun-pamm-overlay-shadow.jsonl");
  try {
    chmodSync(permitDir, 0o700);
    const now = Date.now();
    writeFileSync(
      permitPath,
      JSON.stringify({
        schemaVersion: 1,
        runId: "commit4-ab-run",
        mode: "backrun",
        profitMode: "positive-ev",
        wallet: ourWallet.address,
        executor: EXECUTOR,
        chainId: 1,
        status: "active",
        firstTargetBlock: SAMPLE_HEAD.number + 1,
        lastTargetBlock: SAMPLE_HEAD.number + 5,
        maxBlocks: 5,
        startedAtMs: now - 1000,
        deadlineAtMs: now + 60_000,
        validUntilMs: now + 20_000,
        baselineBalanceWei: "100000000000000000",
        minimumBalanceWei: "80000000000000000",
        maxWalletWei: "200000000000000000",
      }),
      { mode: 0o600 },
    );
    chmodSync(permitPath, 0o600);
    process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
    process.env.SEARCHER_LIVE_SESSION_ID = "commit4-ab-run";

    const cancelledA: string[] = [];
    const sentA: Array<{ builder: string; blockNumber: string; wireUuid: string; txs: readonly string[]; reverting?: readonly string[] }> = [];
    const sentB: Array<{ builder: string; blockNumber: string; wireUuid: string; txs: readonly string[]; reverting?: readonly string[] }> = [];
    let nonceReads = 0;
    const sharedFrozenNonce = async (_addr: string, pinnedHash?: string) => {
      assert.equal(pinnedHash, SAMPLE_HEAD.hash.toLowerCase());
      nonceReads++;
      return 42;
    };

    const execA = new BuilderBundleExecutor({
      bundleMode: "victim-backrun",
      replacementDomain: "public-a",
      builders: DEFAULT_BUILDER_ENDPOINTS, // 13 public builders (incl. Builder+ / btcs)
      targetBlockSpan: 2, // A covers N+1 and N+2
      allowOurTxRevert: true,
      dryRun: false,
      allowLiveSubmission: true,
      shadowLogPath: shadowA,
      signerPrivateKey: ourWallet.privateKey,
      executorAddress: EXECUTOR,
      creditLiveMarkerPath: MISSING_CREDIT_MARKER,
      getCurrentHead: () => SAMPLE_HEAD,
      getOwnerNonce: sharedFrozenNonce,
      getOwnerBalanceWei: async () => 100_000_000_000_000_000n,
      transport: {
        async cancelAtBuilder(b, uuid) {
          if (b.name === "btcs") cancelledA.push(uuid);
          return true;
        },
        async sendToBuilder(b, bundle) {
          sentA.push({
            builder: b.name,
            blockNumber: bundle.blockNumber,
            wireUuid: bundle.replacementUuid ?? "",
            txs: bundle.txs,
            reverting: bundle.revertingTxHashes,
          });
          return { builder: b.name, accepted: true, bundleHash: "0x" + "aa".repeat(32) };
        },
      },
    });

    const execB = new BuilderBundleExecutor({
      bundleMode: "victim-backrun",
      replacementDomain: "public-b-pamm",
      builderNames: DEFAULT_STATE_STREAM_BUILDER_NAMES, // 5 PropAMM builders only
      targetBlockSpan: 1, // Hard-locked N+1 only!
      allowOurTxRevert: false, // Hard-locked 0 revertingTxHashes!
      dryRun: false,
      allowLiveSubmission: true,
      shadowLogPath: shadowB,
      signerPrivateKey: ourWallet.privateKey,
      executorAddress: EXECUTOR,
      creditLiveMarkerPath: MISSING_CREDIT_MARKER,
      getCurrentHead: () => SAMPLE_HEAD,
      getOwnerNonce: sharedFrozenNonce,
      getOwnerBalanceWei: async () => 100_000_000_000_000_000n,
      transport: {
        async sendToBuilder(b, bundle) {
          sentB.push({
            builder: b.name,
            blockNumber: bundle.blockNumber,
            wireUuid: bundle.replacementUuid ?? "",
            txs: bundle.txs,
            reverting: bundle.revertingTxHashes,
          });
          return { builder: b.name, accepted: true, bundleHash: "0x" + "bb".repeat(32) };
        },
      },
    });

    const repLiveAB = await evalBase.evaluate({
      tx: mkVictimEvent("public-mempool"),
      head: SAMPLE_HEAD,
      onWaveReady: async (w) => execA.enqueueEvaluatedWave(w, rawVictim),
      publicBucketB: {
        getFreshOverlay: () => mkOverlay(),
        onBucketBWaveReady: async (w, ctx) =>
          execB.enqueueEvaluatedWave(w, rawVictim, { dequeueGuard: ctx.checkOverlayStillValid }),
      },
    });
    await execA.flushDeliveries();
    await execB.flushDeliveries();

    assert.equal(repLiveAB.bucketB?.decision, "submitted_dual_dominant");
    // A sent to 14 builders * 2 blocks (N+1 & N+2) = 28 requests
    assert.equal(sentA.length, DEFAULT_BUILDER_ENDPOINTS.length * 2);
    // B sent to all Bombora PropAMM builders * 1 block (strictly N+1 only!)
    assert.equal(sentB.length, DEFAULT_STATE_STREAM_BUILDER_NAMES.length);
    const expectedHexBlockN1 = `0x${(SAMPLE_HEAD.number + 1).toString(16)}`;
    for (const reqB of sentB) {
      assert.equal(reqB.blockNumber, expectedHexBlockN1, "Bucket B must NEVER target N+2");
      assert.equal(reqB.txs.length, 2, "Bucket B must be a 2-tx [victim, txB] bundle");
      assert.equal(reqB.txs[0], rawVictim);
      assert.equal(reqB.reverting, undefined, "Bucket B must NEVER include revertingTxHashes");
    }
    const txA = ethers.Transaction.from(sentA[0]!.txs[1]!);
    const txB = ethers.Transaction.from(sentB[0]!.txs[1]!);
    assert.equal(txA.nonce, 42);
    assert.equal(txB.nonce, 42, "Bucket A and Bucket B must compete on the exact same frozen owner nonce");
    assert.notEqual(txA.hash, txB.hash);
    assert.notEqual(sentA[0]!.wireUuid, sentB[0]!.wireUuid, "Bucket A and Bucket B must use disjoint wire replacement UUIDs");

    const logA = JSON.parse(readFileSync(shadowA, "utf8").trim().split("\n")[0]!);
    const logB = JSON.parse(readFileSync(shadowB, "utf8").trim().split("\n")[0]!);
    assert.equal(logA.decisionId, logB.decisionId);
    assert.equal(logA.bucket, "public-a");
    assert.equal(logB.bucket, "public-b-pamm");
    const wave = repLiveAB.winningWave!;
    const sent = sentA.filter(r => r.builder === "btcs");
    assert.deepEqual(sent.map(r => r.wireUuid).sort(), [1, 2].map(offset =>
      encodeBuilderWireReplacementUuid(`${wave.victimTxHash}:${SAMPLE_HEAD.number + offset}`, "public-a"),
    ).sort());
    assert.equal(await execA.cancelExpiredBundles(SAMPLE_HEAD.number, "0x" + "42".repeat(32)), 2);
    assert.deepEqual(cancelledA.sort(), sent.map(r => r.wireUuid).sort());
    await execA.enqueueEvaluatedWave(wave, rawVictim);
    await execA.flushDeliveries();
    const reopened = sentA.slice(DEFAULT_BUILDER_ENDPOINTS.length * 2).filter(r => r.builder === "btcs");
    assert.equal(reopened.length, 2);
    assert.ok(reopened.every(r => !cancelledA.includes(r.wireUuid)));
  } finally {
    if (prevPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = prevPath;
    if (prevId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = prevId;
    rmSync(permitDir, { recursive: true, force: true });
  }
});

test("PropAMM builder HTTP timeout defaults to 350ms on state-stream & public-b-pamm, preserves 5s default on public-a, and aborts hung endpoint fast", async () => {
  assert.equal(DEFAULT_PROPAMM_BUILDER_HTTP_TIMEOUT_MS, 350);

  const execPublicA = new BuilderBundleExecutor({ replacementDomain: "public-a" });
  const execBucketB = new BuilderBundleExecutor({ replacementDomain: "public-b-pamm" });
  const eu = new BuilderBundleExecutor({ replacementDomain: "public-b-pamm:titan-eu" });
  assert.equal(eu.httpTimeoutMs, 350);
  assert.deepEqual(eu.builders.map(b => b.name), ["titan-eu"]);
  assert.throws(() => new BuilderBundleExecutor({ replacementDomain: "public-b-pamm:titan-eu", builderNames: ["bombora"] }));
  assert.throws(() => new BuilderBundleExecutor({ replacementDomain: "public-b-pamm", builderNames: ["titan-eu"] }));
  const execStateStream = new BuilderBundleExecutor({ bundleMode: "state-stream-atomic" });
  assert.equal(execPublicA.httpTimeoutMs, undefined, "public-a keeps 5s block-level default");
  assert.equal(execBucketB.httpTimeoutMs, 350, "public-b-pamm defaults to 350ms");
  assert.equal(execStateStream.httpTimeoutMs, 350, "state-stream defaults to 350ms");

  const ssEnvDefault = parseBuilderStateStreamTriggerEnv({ env: {} });
  assert.equal(ssEnvDefault.httpTimeoutMs, 350);
  const ssEnvCustom = parseBuilderStateStreamTriggerEnv({
    env: { SEARCHER_STATE_STREAM_HTTP_TIMEOUT_MS: "280" },
  });
  assert.equal(ssEnvCustom.httpTimeoutMs, 280);

  const pmEnvDefault = parsePublicMempoolTriggerEnv({
    env: {},
    rpcUrl: "http://127.0.0.1:8545",
  });
  assert.equal(pmEnvDefault.pammOverlayHttpTimeoutMs, 350);
  const pmEnvCustom = parsePublicMempoolTriggerEnv({
    env: { SEARCHER_STATE_STREAM_HTTP_TIMEOUT_MS: "300" },
    rpcUrl: "http://127.0.0.1:8545",
  });
  assert.equal(pmEnvCustom.pammOverlayHttpTimeoutMs, 300);

  // Verify real fetch AbortSignal cuts off a stalled builder endpoint fast instead of blocking lane for 5,000ms
  const wallet = ethers.Wallet.createRandom();
  const permitDir = mkdtempSync("/tmp/propamm-http-timeout-");
  const permitPath = join(permitDir, "session.json");
  const sessionId = "propamm-http-timeout-session";
  const now = Date.now();
  chmodSync(permitDir, 0o700);
  writeFileSync(
    permitPath,
    JSON.stringify({
      schemaVersion: 1,
      runId: sessionId,
      mode: "backrun",
      profitMode: "positive-ev",
      wallet: wallet.address,
      executor: EXECUTOR,
      chainId: 1,
      status: "active",
      firstTargetBlock: SAMPLE_HEAD.number + 1,
      lastTargetBlock: SAMPLE_HEAD.number + 5,
      maxBlocks: 5,
      startedAtMs: now - 1000,
      deadlineAtMs: now + 60_000,
      validUntilMs: now + 20_000,
      baselineBalanceWei: "100000000000000000",
      minimumBalanceWei: "80000000000000000",
      maxWalletWei: "200000000000000000",
    }),
    { mode: 0o600 },
  );
  chmodSync(permitPath, 0o600);
  const prevPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevId = process.env.SEARCHER_LIVE_SESSION_ID;
  process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
  process.env.SEARCHER_LIVE_SESSION_ID = sessionId;

  try {
    let abortedQuickly = false;
    const hungFetch: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          abortedQuickly = true;
          reject(sig.reason ?? new DOMException("The operation was aborted.", "AbortError"));
          return;
        }
        sig?.addEventListener(
          "abort",
          () => {
            abortedQuickly = true;
            reject(sig.reason ?? new DOMException("The operation was aborted.", "AbortError"));
          },
          { once: true },
        );
      });

    const fastTimeoutExec = new BuilderBundleExecutor({
      bundleMode: "state-stream-atomic",
      builderNames: ["bombora"],
      httpTimeoutMs: 60,
      dryRun: false,
      allowLiveSubmission: true,
      signerPrivateKey: wallet.privateKey,
      executorAddress: EXECUTOR,
      creditLiveMarkerPath: MISSING_CREDIT_MARKER,
      resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false, slotKind: "swap" }),
      getOwnerNonce: async () => 7,
      getOwnerBalanceWei: async () => 100_000_000_000_000_000n,
      fetch: hungFetch,
    });

    const t0 = performance.now();
    const wave: BackrunEvaluatedWave = {
      wave: 1,
      victimTxHash: "0x" + "77".repeat(32),
      targetBlock: SAMPLE_HEAD.number + 1,
      replacementUuid: `state-stream:bombora:${SAMPLE_HEAD.number + 1}`,
      edgeIds: ["prop-timeout-edge"],
      amountInWeth: 20_000_000_000_000_000n,
      profitToken: ADDR.WETH,
      expectedGrossProfitRaw: 300_000_000_000_000n,
      bribeMode: "coinbase-transfer",
      maxPriorityFeePerGas: 0n,
      fastV3SweepSupported: true,
      executeCalldataHex: "0x061cf194",
      sweepCalldataHex: "0x061cf194",
      expectedGrossProfitWeth: 300_000_000_000_000n,
      expectedBaseGasCostWei: 20_000_000_000_000n,
      coinbaseBidWei: 250_000_000_000_000n,
      expectedNetProfitWei: 30_000_000_000_000n,
      gasUsed: 200_000n,
      nextBaseFeePerGas: 100_000_000n,
      evalMs: 4,
    };
    const res = await fastTimeoutExec.submitStateStreamWave(wave);
    const elapsedMs = performance.now() - t0;
    assert.equal(abortedQuickly, true, "hung builder fetch must abort on httpTimeoutMs");
    assert.ok(elapsedMs < 500, `hung builder fetch must release lane well below 5000ms (took ${elapsedMs.toFixed(1)}ms)`);
    assert.equal(res.accepted, false);
    assert.equal(fastTimeoutExec.remoteOrderUnknownCount, 1);
  } finally {
    if (prevPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = prevPath;
    if (prevId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = prevId;
    rmSync(permitDir, { recursive: true, force: true });
  }
});

test("shared backrun owner prefetch coalesces reads, isolates reorgs and retries a failed warm-up once", async () => {
  const parent = SAMPLE_HEAD.hash;
  const reorg = "0x" + "ee".repeat(32);
  let current = parent;
  const calls: string[] = [];
  let rejectWarm!: (reason: Error) => void;
  const warm = new Promise<string>((_, reject) => { rejectWarm = reject; });
  const reader = createPinnedOwnerStateReader({
    provider: {
      async send(method, params) {
        const tag = (params as string[])[1]!;
        calls.push(tag);
        if (tag === parent && calls.length === 1) return warm;
        if (method === "eth_getTransactionCount") return tag === parent ? "0x10" : "0x11";
        return tag === parent ? "0x20" : "0x21";
      },
    },
    ownerAddress: OWNER,
    getCurrentHead: () => ({ ...SAMPLE_HEAD, hash: current }),
  });
  reader.prefetch("latest");
  reader.prefetch(parent);
  reader.prefetch(parent);
  assert.deepEqual(calls, [parent, parent]);
  const waves = Promise.all([reader.read(), reader.read(parent), reader.read(parent)]);
  current = reorg;
  reader.prefetch(reorg);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(reader.latestCachedBalanceWei(), null);
  assert.equal((await reader.read()).nonce, 17);
  rejectWarm(new Error("speculative read failed"));
  const [publicWave, apiWave, streamWave] = await waves;
  assert.equal(publicWave.nonce, 16);
  assert.equal(apiWave, publicWave);
  assert.equal(streamWave, publicWave);
  assert.equal(reader.latestCachedBalanceWei(), 33n);
  assert.deepEqual(calls, [parent, parent, reorg, reorg, parent, parent]);
});

test("Dual isolated streams (Bombora US Fermi + Titan EU Goliath): 0 cross-stream stateDiff mixing, per-stream cache & disconnect isolation, shared frozen nonce, distinct wire UUIDs, and direct eu.rpc.titanbuilder.xyz routing (1-tx + Bucket B)", async () => {
  // 1. Default env & endpoint catalog checks
  assert.equal(DEFAULT_BUILDER_ENDPOINTS.length, 14, "DEFAULT_BUILDER_ENDPOINTS has 14 public builders for public-a");
  assert.equal(resolveConfiguredBuilderEndpoints().length, 14);
  for (const expected of [
    { name: "zeus", url: "https://rpc.zeusbuilder.xyz", authSigner: true, supportsCancel: true },
    {
      name: "ethgas",
      url: "https://originator.orderflow.ethgas.com/v1",
      authSigner: false,
      supportsCancel: false,
      supportsReplacementUuid: false,
      supportsRevertingTxHashes: false,
    },
    { name: "ultrasound", url: "https://builder-rpc-us.ultrasound.money", authSigner: false, supportsCancel: true },
    {
      name: "vbuilder",
      url: "https://rpc.vbuilder.xyz",
      authSigner: false,
      supportsCancel: false,
      supportsReplacementUuid: false,
    },
    { name: "boba", url: "https://boba-builder.com/searcher/bundle", authSigner: false, supportsCancel: false },
  ] as const) {
    assert.deepEqual(resolveConfiguredBuilderEndpoints(expected.name), [expected]);
    assert.ok(!DEFAULT_STATE_STREAM_BUILDER_NAMES.includes(expected.name));
    assert.ok(!DEFAULT_TITAN_EU_STREAM_BUILDER_NAMES.includes(expected.name));
  }
  const ethgasEp = resolveConfiguredBuilderEndpoints("ethgas")[0]!;
  const vbuilderEp = resolveConfiguredBuilderEndpoints("vbuilder")[0]!;
  const bobaEp = resolveConfiguredBuilderEndpoints("boba")[0]!;
  const samplePayload = {
    txs: ["0x02f800"],
    blockNumber: "0x100",
    replacementUuid: "00000000-0000-4000-8000-000000000001",
  };
  assert.deepEqual(shapeBuilderBundleWirePayload(ethgasEp, samplePayload), {
    txs: ["0x02f800"],
    blockNumber: "0x100",
  });
  assert.deepEqual(shapeBuilderBundleWirePayload(vbuilderEp, { ...samplePayload, revertingTxHashes: ["0x" + "11".repeat(32)] }), {
    txs: ["0x02f800"],
    blockNumber: "0x100",
    revertingTxHashes: ["0x" + "11".repeat(32)],
  });
  assert.equal(
    shapeBuilderBundleWirePayload(ethgasEp, { ...samplePayload, revertingTxHashes: ["0x" + "11".repeat(32)] }),
    null,
    "ethgas must fail closed rather than strip non-empty revertingTxHashes",
  );
  assert.deepEqual(shapeBuilderBundleWirePayload(bobaEp, samplePayload), samplePayload);
  assert.ok(
    DEFAULT_BUILDER_ENDPOINTS.some((b) => b.name === "btcs" && b.url === "https://rpc.btcs.com" && b.supportsCancel === true),
    "Builder+ (btcs) must be included in DEFAULT_BUILDER_ENDPOINTS",
  );
  assert.ok(!DEFAULT_STATE_STREAM_BUILDER_NAMES.includes("btcs"), "btcs must stay isolated from Bombora state-stream");
  assert.ok(!DEFAULT_TITAN_EU_STREAM_BUILDER_NAMES.includes("btcs"), "btcs must stay isolated from Titan EU state-stream");
  assert.deepEqual(parsePublicMempoolTriggerEnv({ rpcUrl: "http://127.0.0.1:8545", env: { SEARCHER_PUBLIC_MEMPOOL_BUILDERS: "btcs" } })
    .builders.map(b => [b.name, b.authSigner]), [["btcs", false]]);
  for (const env of [
    { SEARCHER_STATE_STREAM_TITAN_EU_BUILDERS: "titan-eu,btcs" },
    { SEARCHER_STATE_STREAM_BUILDERS: "titan-eu" },
    { SEARCHER_STATE_STREAM_BUILDERS: "btcs" },
  ]) {
    assert.throws(() => parseBuilderStateStreamTriggerEnv({ env }), /unknown builder/);
    assert.throws(() => parsePublicMempoolTriggerEnv({ rpcUrl: "http://127.0.0.1:8545", env }), /unknown builder/);
  }
  assert.throws(() => parsePublicMempoolTriggerEnv({ rpcUrl: "http://127.0.0.1:8545", env: { SEARCHER_PUBLIC_MEMPOOL_PAMM_BUILDERS: "btcs" } }));
  assert.throws(() => parsePublicMempoolTriggerEnv({ rpcUrl: "http://127.0.0.1:8545", env: { SEARCHER_PUBLIC_MEMPOOL_TITAN_EU_PAMM_BUILDERS: "titan" } }));
  const resolvedTitanEu = resolveConfiguredBuilderEndpoints(["titan-eu"]);
  assert.equal(resolvedTitanEu.length, 1);
  assert.deepEqual(resolvedTitanEu[0], TITAN_EU_BUILDER_ENDPOINT);
  assert.equal(TITAN_EU_BUILDER_ENDPOINT.url, "https://eu.rpc.titanbuilder.xyz");

  assert.equal(deriveStreamName(DEFAULT_BUILDER_STATE_STREAM_URL), "bombora");
  assert.equal(deriveStreamName(DEFAULT_TITAN_EU_STATE_STREAM_URL), "titan-eu");
  assert.equal(deriveStreamName("wss://us.data.titanbuilder.xyz/ws/pamm_quote_stream_v2"), "titan-us");
  assert.equal(deriveStreamName("wss://ap.data.titanbuilder.xyz/ws/pamm_quote_stream_v2"), "titan-ap");

  const defaultSettings = parseBuilderStateStreamTriggerEnv({ env: {} });
  assert.deepEqual(defaultSettings.wsUrls, DEFAULT_DUAL_BUILDER_STATE_STREAM_URLS);
  assert.equal(defaultSettings.streams.length, 2);
  assert.equal(defaultSettings.streams[0]!.streamName, "bombora");
  assert.equal(defaultSettings.streams[0]!.wsUrl, DEFAULT_BUILDER_STATE_STREAM_URL);
  assert.equal(defaultSettings.streams[0]!.httpTimeoutMs, 350);
  assert.deepEqual(
    defaultSettings.streams[0]!.builders.map((b) => b.name),
    [...DEFAULT_STATE_STREAM_BUILDER_NAMES],
  );
  assert.equal(defaultSettings.streams[1]!.streamName, "titan-eu");
  assert.equal(defaultSettings.streams[1]!.wsUrl, DEFAULT_TITAN_EU_STATE_STREAM_URL);
  assert.equal(defaultSettings.streams[1]!.httpTimeoutMs, 400);
  assert.deepEqual(
    defaultSettings.streams[1]!.builders.map((b) => b.name),
    [...DEFAULT_TITAN_EU_STREAM_BUILDER_NAMES],
  );

  // Shorthand alias & duplicate URL rejection
  const aliasSettings = parseBuilderStateStreamTriggerEnv({
    env: { SEARCHER_BUILDER_STATE_STREAM_URLS: "bombora, titan-eu" },
  });
  assert.deepEqual(aliasSettings.wsUrls, DEFAULT_DUAL_BUILDER_STATE_STREAM_URLS);
  assert.throws(
    () =>
      parseBuilderStateStreamTriggerEnv({
        env: { SEARCHER_BUILDER_STATE_STREAM_URLS: "bombora, wss://us-rpc.bombora.build/ws/pamm_quote_stream_v2" },
      }),
    /duplicate state-stream WebSocket URL/,
  );

  const srcBombora = new BuilderStateStreamSource({ wsUrl: DEFAULT_BUILDER_STATE_STREAM_URL });
  const srcTitanEu = new BuilderStateStreamSource({ wsUrl: DEFAULT_TITAN_EU_STATE_STREAM_URL });
  assert.equal(srcBombora.feeRecipient, DEFAULT_BOMBORA_FEE_RECIPIENT);
  assert.equal(srcTitanEu.feeRecipient, DEFAULT_TITAN_FEE_RECIPIENT);

  // 2. End-to-end dual-stream startBuilderStateStreamTrigger: Fermi on Bombora US + Goliath on Titan EU
  const POOL_FERMI = "0xf6d5b2fefec7b420d9990b95790adfd3d4c4f977";
  const POOL_GOLIATH = "0x4367985a63063fc970b009c6e599e9225181f551";
  const SLOT_FERMI = "0x" + "f1".repeat(32);
  const SLOT_GOLIATH = "0x" + "e2".repeat(32);
  const VAL_FERMI = "0x" + "0".repeat(62) + "aa";
  const VAL_GOLIATH = "0x" + "0".repeat(62) + "bb";

  const eFermiBuy = makeSwapEdge("fermi-buy", POOL_FERMI, ADDR.WETH, ADDR.USDC);
  const eGoliathBuy = makeSwapEdge("goliath-buy", POOL_GOLIATH, ADDR.WETH, ADDR.USDC);
  const eOnchainSell = makeSwapEdge("onchain-sell", POOL_BASE_BACK, ADDR.USDC, ADDR.WETH);
  const eVictimBuy = makeSwapEdge("victim-buy", POOL_UNI, ADDR.WETH, ADDR.USDC);
  const eGoliathExit = makeSwapEdge("goliath-exit", POOL_GOLIATH, ADDR.USDC, ADDR.WETH);
  const eFermiExit = makeSwapEdge("fermi-exit", POOL_FERMI, ADDR.USDC, ADDR.WETH);

  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  graph.applyPricing(
    makePricingPublication(
      SAMPLE_HEAD.number,
      SAMPLE_HEAD.hash,
      [eFermiBuy, eGoliathBuy, eOnchainSell, eVictimBuy, eGoliathExit, eFermiExit],
      [
        // Fermi & Goliath start unquoted on standby; only on-chain pools are quoted in base graph!
        [eOnchainSell.id, 3_000_000_000n, E18],
        [eVictimBuy.id, E18, 2_980_000_000n],
      ],
    ),
  );
  assert.equal(graph.quotedEdgeCount, 2, "only 2 on-chain edges quoted initially; Fermi & Goliath unquoted");
  assert.equal(graph.standbyEdgeCount, 0, "0 standby slots allocated before first PropAMM frame");

  const bomboraCache = new PropAmmBlockQuoteCache();
  const titanEuCache = new PropAmmBlockQuoteCache();
  const observedSimDiffs: Array<{ streamTag: string; diffKeys: string[]; feeRecipient?: string }> = [];

  const ourWallet = ethers.Wallet.createRandom();
  const mockSim = {
    simulateStartupPrefixBatch: async (
      inputs: ReadonlyArray<{ readonly edgeId?: string }>,
      ctx: { extraStateDiffOverrides?: SanitizedStateDiffOverrides; blockFeeRecipient?: string },
    ) => {
      const slots = Object.keys(ctx.extraStateDiffOverrides?.[ORACLE_DA7] ?? {});
      // CRITICAL INVARIANT: a single R2 batch MUST NEVER contain both Fermi and Goliath slots!
      assert.equal(
        slots.includes(SLOT_FERMI) && slots.includes(SLOT_GOLIATH),
        false,
        "CROSS-STREAM MIXING VIOLATION in Round 2!",
      );
      observedSimDiffs.push({
        streamTag: slots.includes(SLOT_GOLIATH) ? "titan-eu-r2" : "bombora-r2",
        diffKeys: slots,
        feeRecipient: ctx.blockFeeRecipient,
      });
      const isTitan = slots.includes(SLOT_GOLIATH);
      return inputs.map((inp) => {
        const isExit = typeof inp.edgeId === "string" && inp.edgeId.endsWith("-exit");
        return {
          kind: "success" as const,
          returnData: "0x",
          gasUsed: 95_000n,
          targetBlock: SAMPLE_HEAD.number + 1,
          scriptHash: "0x" + "22".repeat(32),
          inputFundingMode: "native-prefix" as const,
          receipts: [
            isExit
              ? {
                  amountIn: 3_000_000_000n,
                  amountOut: isTitan ? 1_100_000_000_000_000_000n : 1_050_000_000_000_000_000n,
                }
              : {
                  amountIn: E18,
                  amountOut: isTitan ? 3_300_000_000n : 3_200_000_000n,
                },
          ],
        };
      });
    },
    simulateBatch: async (
      plans: ReadonlyArray<{ templateName?: string }>,
      ctx: { extraStateDiffOverrides?: SanitizedStateDiffOverrides; blockFeeRecipient?: string },
    ) => {
      const slots = Object.keys(ctx.extraStateDiffOverrides?.[ORACLE_DA7] ?? {});
      assert.equal(
        slots.includes(SLOT_FERMI) && slots.includes(SLOT_GOLIATH),
        false,
        "CROSS-STREAM MIXING VIOLATION in Round 3a!",
      );
      const isTitan = slots.includes(SLOT_GOLIATH);
      const isBombora = slots.includes(SLOT_FERMI);
      if (isTitan || isBombora) {
        observedSimDiffs.push({
          streamTag: isTitan ? "titan-eu-r3a" : "bombora-r3a",
          diffKeys: slots,
          feeRecipient: ctx.blockFeeRecipient,
        });
      }
      const gross = isTitan ? 900_000_000_000_000n : isBombora ? 600_000_000_000_000n : 250_000_000_000_000n;
      return plans.map(() => ({
        success: true,
        profitToken: ADDR.WETH,
        preProfitTokenBalance: 2n * E18,
        grossProfit: gross,
        netProfit: gross,
        gasUsed: 150_000n,
        calldata: isTitan ? "0x061cf194ee" : isBombora ? "0x061cf194bb" : "0x061cf194aa",
        scriptHex: "0x05",
      }));
    },
    simulate: async (
      _plan: unknown,
      ctx: { extraStateDiffOverrides?: SanitizedStateDiffOverrides; blockFeeRecipient?: string },
    ) => {
      const slots = Object.keys(ctx.extraStateDiffOverrides?.[ORACLE_DA7] ?? {});
      assert.equal(
        slots.includes(SLOT_FERMI) && slots.includes(SLOT_GOLIATH),
        false,
        "CROSS-STREAM MIXING VIOLATION in Round 3b!",
      );
      const isTitan = slots.includes(SLOT_GOLIATH);
      const isBombora = slots.includes(SLOT_FERMI);
      const gross = isTitan ? 900_000_000_000_000n : isBombora ? 600_000_000_000_000n : 250_000_000_000_000n;
      return {
        success: true,
        profitToken: ADDR.WETH,
        preProfitTokenBalance: 2n * E18,
        grossProfit: gross,
        netProfit: gross,
        gasUsed: 150_000n,
        calldata: isTitan ? "0x061cf194ee" : isBombora ? "0x061cf194bb" : "0x061cf194aa",
        scriptHex: "0x05",
      };
    },
    tryLowerProfitablePlan: async (_plan: unknown, original: unknown) => original,
  };

  const evaluator = new VictimOverlayEvaluator({
    getOwnerAvailableEthWei: () => 100n * 10n ** 18n,
    rpc: {
      postBatch: async () => [
        { id: 1, result: [{ calls: [{ status: "0x1", logs: [{ address: POOL_UNI, topics: [], data: "0x" }] }] }] },
        { id: 2, result: "0x0" },
      ],
      postSingle: async () => ({ id: 1, result: [] }),
    },
    graph,
    classifyVictimLogs: () => ({
      triggeredEdgeIds: [eVictimBuy.id],
      directPhysicalEdgeIds: [eVictimBuy.id],
      dependencyEdgeIds: [],
      rawTouchedEdgeIds: [eVictimBuy.id],
      rawTouchedPoolKeys: [POOL_UNI],
      rawTouchedAddresses: [POOL_UNI],
    }),
    standingMarkerPath: MISSING_CREDIT_MARKER,
    enableWave2Refine: false,
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: ourWallet.address.toLowerCase(),
      preferRawEntry: true,
      supportedFundingTokens: [ADDR.WETH],
      // The offline signer has no tipper provider. Model the native executor explicitly.
      nativeCoinbaseSweepSupported: true,
      fastV3SweepSupported: true,
      simulator: mockSim as unknown as EthSimulateV1Simulator,
      compileStartupPrefixInput: (eid) => ({ amount: 20_000_000_000_000_000n, legs: [], edgeId: eid } as never),
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: ADDR.WETH, maxFlashAmount: 5n * E18, maxFlashAmountWeth: 5n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountInWeth }) => ({
        executeCalldataHex: edgeIds.some((id) => id.startsWith("goliath"))
          ? "0x061cf194ee"
          : edgeIds.some((id) => id.startsWith("fermi"))
            ? "0x061cf194bb"
            : "0x061cf194aa",
        profitToken: ADDR.WETH,
        rotatedEdgeIds: edgeIds,
        maxFlashAmount: 5n * E18,
        maxFlashAmountWeth: 5n * E18,
        plan: {
          root: { adapterId: "mock", target: EXECUTOR, tokenIn: ADDR.WETH, tokenOut: ADDR.WETH, amount: amountInWeth, params: {}, children: [] },
          netProfit: 0n,
          profitToken: ADDR.WETH,
          flashAmount: amountInWeth,
          templateName: "dual-stream-plan",
        },
      }),
    },
  });

  const resolveAddrEdges = (addrs: readonly string[]) => {
    const out: string[] = [];
    for (const a of addrs.map((x) => x.toLowerCase())) {
      if (a === POOL_FERMI) out.push(eFermiBuy.id, eFermiExit.id);
      if (a === POOL_GOLIATH) out.push(eGoliathBuy.id, eGoliathExit.id);
    }
    return { edgeIds: out, skippedBlockMismatch: false };
  };

  // Shared mock BackrunVictimRuntime with per-stream isolated caches
  const caches = new Map<string, PropAmmBlockQuoteCache>([
    ["bombora", bomboraCache],
    ["titan-eu", titanEuCache],
  ]);
  const sharedVictimRuntime = {
    graph,
    rpc: { postSingle: async () => ({ id: 1 }), postBatch: async () => [] },
    propAmmCache: bomboraCache,
    getPropAmmCacheForStream: (s: string) => caches.get(s)! ?? bomboraCache,
    currentHead: () => SAMPLE_HEAD,
    timeline: () => ({
      observedHeadNumber: SAMPLE_HEAD.number,
      observedHeadHash: SAMPLE_HEAD.hash,
      pricedHeadNumber: SAMPLE_HEAD.number,
      pricedHeadHash: SAMPLE_HEAD.hash,
      graphSourceBlock: SAMPLE_HEAD.number,
      graphSourceHash: SAMPLE_HEAD.hash,
      graphGeneration: SAMPLE_HEAD.number,
      lastHeaderWaitMs: 0,
    }),
    onHeadResolved: () => () => {},
    ready: async () => SAMPLE_HEAD,
    settled: async () => {},
    evaluate: (inp: Parameters<VictimOverlayEvaluator["evaluate"]>[0]) => evaluator.evaluate(inp),
    resolveStateStreamEdges: (inp: { pricedAddresses: readonly string[]; stateDiffAddresses: readonly string[] }) => ({
      pricedEdgeIds: resolveAddrEdges(inp.pricedAddresses).edgeIds,
      stateDiffEdgeIds: [],
      skippedBlockMismatch: false,
    }),
    evaluateStateOverride: (inp: Parameters<VictimOverlayEvaluator["evaluateStateOverride"]>[0]) =>
      evaluator.evaluateStateOverride(inp),
    evaluateStateStreamSnapshot: async (inp: {
      snapshot: BuilderStateStreamSnapshot;
      evalBudgetMs?: number;
      maxProbeEdges?: number;
      onWaveReady?: (w: BackrunEvaluatedWave) => Promise<void> | void;
      signal?: AbortSignal;
    }) => {
      const c = caches.get(inp.snapshot.streamName)!;
      const plan = c.prepareSnapshot({
        snapshot: inp.snapshot,
        head: SAMPLE_HEAD,
        graphGeneration: SAMPLE_HEAD.number,
        expandRelatedEdgeIds: (ids) => new Set(ids),
        resolveEdgesForAddresses: (addrs) => resolveAddrEdges(addrs),
      });
      if (plan.status !== "ready") {
        return {
          victimTxHash: "0x" + "00".repeat(32),
          outcome: "no_impacted_pools" as const,
          targetBlock: SAMPLE_HEAD.number + 1,
          timingsMs: { total: 0, round1: 0 },
        };
      }
      return evaluator.evaluateStateOverride({
        streamName: inp.snapshot.streamName,
        snapshotSeq: inp.snapshot.seq,
        head: SAMPLE_HEAD,
        stateDiff: inp.snapshot.mergedStateDiff,
        pricedEdgeIds: plan.dirtyPricedEdgeIds,
        stateDiffEdgeIds: plan.dirtyStateDiffEdgeIds,
        preCachedQuotes: plan.preCachedQuotes,
        disabledOverlayEdgeIds: plan.disabledEdgeIds,
        ...(inp.snapshot.feeRecipient ? { blockFeeRecipient: inp.snapshot.feeRecipient } : {}),
        onRound2Measured: (m) => {
          c.commitMeasurement(plan, m, (ids) => new Set(ids));
        },
        ...(inp.onWaveReady ? { onWaveReady: inp.onWaveReady } : {}),
        ...(inp.signal ? { signal: inp.signal } : {}),
      });
    },
    applyPropAmmKeepalive: (ev: BuilderStateStreamKeepaliveEvent) => {
      caches.get(ev.streamName)?.applyKeepalive(ev);
    },
    clearPropAmmOverlay: (streamName?: string) => {
      if (streamName) caches.get(streamName)?.clear();
      else for (const c of caches.values()) c.clear();
    },
    getFreshBlockPropAmmOverlay: (h: BackrunBlockHeader) =>
      bomboraCache.getFreshOverlay(h, SAMPLE_HEAD.number) ?? titanEuCache.getFreshOverlay(h, SAMPLE_HEAD.number),
    getFreshBlockPropAmmOverlays: (h: BackrunBlockHeader) =>
      [bomboraCache.getFreshOverlay(h, SAMPLE_HEAD.number), titanEuCache.getFreshOverlay(h, SAMPLE_HEAD.number)].filter(
        (x): x is NonNullable<typeof x> => x !== null,
      ),
    shutdown: async () => {},
  };

  const permitDir = mkdtempSync("/tmp/dual-stream-live-test-");
  const permitPath = join(permitDir, "permit.json");
  const shadowPath = join(permitDir, "state-stream-shadow.jsonl");
  const prevPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevId = process.env.SEARCHER_LIVE_SESSION_ID;
  chmodSync(permitDir, 0o700);
  const nowMs = Date.now();
  writeFileSync(
    permitPath,
    JSON.stringify({
      schemaVersion: 1,
      runId: "dual-stream-run",
      mode: "backrun",
      profitMode: "positive-ev",
      wallet: ourWallet.address,
      executor: EXECUTOR,
      chainId: 1,
      status: "active",
      firstTargetBlock: SAMPLE_HEAD.number + 1,
      lastTargetBlock: SAMPLE_HEAD.number + 5,
      maxBlocks: 5,
      startedAtMs: nowMs - 1000,
      deadlineAtMs: nowMs + 60_000,
      validUntilMs: nowMs + 20_000,
      baselineBalanceWei: "100000000000000000",
      minimumBalanceWei: "80000000000000000",
      maxWalletWei: "200000000000000000",
    }),
    { mode: 0o600 },
  );
  chmodSync(permitPath, 0o600);
  process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
  process.env.SEARCHER_LIVE_SESSION_ID = "dual-stream-run";

  let rpcNonceCalls = 0;
  const sharedOwnerReader = createPinnedOwnerStateReader({
    provider: {
      send: async (method: string) => {
        if (method === "eth_getTransactionCount") {
          rpcNonceCalls++;
          return "0x55"; // nonce 85
        }
        return "0x16345785d8a0000"; // 0.1 ETH
      },
    },
    ownerAddress: ourWallet.address,
    getCurrentHead: () => SAMPLE_HEAD,
  });

  const socketsByUrl = new Map<string, BuilderStateStreamWebSocketLike & { emitFrame(data: string): void; triggerClose(): void }>();
  const wireDeliveries: Array<{ builder: string; url: string; wireUuid: string; nonce: number; calldata: string }> = [];

  let triggerHandle: Awaited<ReturnType<typeof startBuilderStateStreamTrigger>> | undefined;
  try {
    triggerHandle = await startBuilderStateStreamTrigger({
      runtime: {} as never,
      provider: {} as never,
      rpcUrl: "http://127.0.0.1:8545",
      executorAddress: EXECUTOR,
      ownerAddress: ourWallet.address,
      signerPrivateKey: ourWallet.privateKey,
      dryRun: false,
      env: {
        SEARCHER_LIVE_SESSION_PATH: permitPath,
        SEARCHER_LIVE_SESSION_ID: "dual-stream-run",
        SEARCHER_BACKRUN_ALLOW_LIVE: "1",
        SEARCHER_BUILDER_STATE_STREAM_LIVE: "1",
        SEARCHER_STATE_STREAM_SHADOW_LOG: shadowPath,
        SEARCHER_CREDIT_LIVE_MARKER_PATH: MISSING_CREDIT_MARKER,
        // Intentionally omit SEARCHER_BUILDER_STATE_STREAM_URL(S) so default dual-stream activates!
      },
      sharedVictimRuntime: sharedVictimRuntime as never,
      sharedOwnerStateReader: sharedOwnerReader,
      webSocketFactory: (url) => {
        const sock = {
          readyState: 1,
          onopen: null as ((ev: unknown) => void) | null,
          onmessage: null as ((ev: { data: unknown }) => void) | null,
          onerror: null as ((ev: unknown) => void) | null,
          onclose: null as ((ev: unknown) => void) | null,
          close() {
            this.readyState = 3;
          },
          emitFrame(data: string) {
            this.onmessage?.({ data });
          },
          triggerClose() {
            this.readyState = 3;
            this.onclose?.({});
          },
        };
        socketsByUrl.set(url, sock);
        queueMicrotask(() => sock.onopen?.({}));
        return sock;
      },
      builderTransport: {
        async sendToBuilder(builder, bundle) {
          const parsedTx = ethers.Transaction.from(bundle.txs[0]!);
          wireDeliveries.push({
            builder: builder.name,
            url: builder.url,
            wireUuid: bundle.replacementUuid ?? "",
            nonce: parsedTx.nonce,
            calldata: parsedTx.data,
          });
          return { builder: builder.name, accepted: true, bundleHash: "0x" + "dd".repeat(32) };
        },
      },
    });

    await new Promise((r) => setTimeout(r, 15));
    assert.equal(socketsByUrl.size, 2, "must open both Bombora US and Titan EU WebSockets concurrently");
    const bomboraSock = socketsByUrl.get(DEFAULT_BUILDER_STATE_STREAM_URL)!;
    const titanEuSock = socketsByUrl.get(DEFAULT_TITAN_EU_STATE_STREAM_URL)!;
    assert.ok(bomboraSock && titanEuSock);

    const frameTsNs = BigInt(Date.now()) * 1_000_000n;
    const fermiFrame = JSON.stringify({
      venues: [
        {
          maker: "Fermi",
          quoteAddress: POOL_FERMI,
          blockNumber: SAMPLE_HEAD.number + 1,
          slot: 12_345_678,
          timestamp: frameTsNs.toString(),
          pricedAddresses: [POOL_FERMI],
          assetPairs: [{ token_1: ADDR.WETH, token_2: ADDR.USDC }],
          pairSequences: [101],
          stateOverride: { [ORACLE_DA7]: { stateDiff: { [SLOT_FERMI]: VAL_FERMI } } },
        },
      ],
    });
    const goliathFrame = JSON.stringify({
      venues: [
        {
          maker: "Goliath",
          quoteAddress: POOL_GOLIATH,
          blockNumber: SAMPLE_HEAD.number + 1,
          slot: 12_345_678,
          timestamp: frameTsNs.toString(),
          pricedAddresses: [POOL_GOLIATH],
          assetPairs: [{ token_1: ADDR.WETH, token_2: ADDR.USDC }],
          pairSequences: [202],
          stateOverride: { [ORACLE_DA7]: { stateDiff: { [SLOT_GOLIATH]: VAL_GOLIATH } } },
        },
      ],
    });

    // Push Fermi on Bombora US and Goliath on Titan EU concurrently!
    bomboraSock.emitFrame(fermiFrame);
    titanEuSock.emitFrame(goliathFrame);

    for (let i = 0; i < 40 && wireDeliveries.length < 6; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    // Bombora US sends Fermi 1-tx bundle to the 5 US PropAMM builders; Titan EU sends Goliath 1-tx bundle ONLY to titan-eu!
    const fermiSends = wireDeliveries.filter((d) => d.builder !== "titan-eu");
    const goliathSends = wireDeliveries.filter((d) => d.builder === "titan-eu");
    assert.equal(fermiSends.length, 5, "Fermi on Bombora US must go to the 5 US PropAMM builders");
    assert.deepEqual(
      fermiSends.map((s) => s.builder).sort(),
      [...DEFAULT_STATE_STREAM_BUILDER_NAMES].sort(),
    );
    assert.equal(goliathSends.length, 1, "Goliath on Titan EU must go exclusively to eu.rpc.titanbuilder.xyz");
    assert.equal(goliathSends[0]!.url, "https://eu.rpc.titanbuilder.xyz");
    assert.ok(graph.standbyEdgeCount >= 2, "ensureStandbySlots woke unquoted Fermi & Goliath edges");

    // Both streams share the single frozen (owner, headHash) nonce (1 RPC read total) & use distinct wire replacement UUIDs!
    assert.equal(rpcNonceCalls, 1, "PinnedOwnerStateReader must read owner nonce once across both streams");
    assert.equal(fermiSends[0]!.nonce, 85);
    assert.equal(goliathSends[0]!.nonce, 85);
    assert.equal(
      fermiSends[0]!.wireUuid,
      encodeBuilderWireReplacementUuid(`state-stream:bombora:${SAMPLE_HEAD.number + 1}`, "state-stream"),
    );
    assert.equal(
      goliathSends[0]!.wireUuid,
      encodeBuilderWireReplacementUuid(`state-stream:titan-eu:${SAMPLE_HEAD.number + 1}`, "state-stream"),
    );
    assert.notEqual(fermiSends[0]!.wireUuid, goliathSends[0]!.wireUuid);

    // Verify per-stream feeRecipients & zero stateDiff mixing across all simulation calls
    for (const obs of observedSimDiffs) {
      if (obs.streamTag.startsWith("bombora")) {
        assert.deepEqual(obs.diffKeys, [SLOT_FERMI]);
        assert.equal(obs.feeRecipient, DEFAULT_BOMBORA_FEE_RECIPIENT);
      } else {
        assert.deepEqual(obs.diffKeys, [SLOT_GOLIATH]);
        assert.equal(obs.feeRecipient, DEFAULT_TITAN_FEE_RECIPIENT);
      }
    }

    // 3. Bucket B multi-stream evaluation: evaluates Bombora and Titan EU overlays separately (0 mixing!) and picks higher-bid Goliath (`titan-eu`)
    const victimSigner = ethers.Wallet.createRandom();
    const rawVictimTx = await victimSigner.signTransaction({
      type: 2,
      chainId: 1,
      nonce: 0,
      to: POOL_UNI,
      data: "0x12345678",
      value: 0n,
      gasLimit: 200_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 100_000_000n,
    });
    const parsedVictim = ethers.Transaction.from(rawVictimTx);
    const victimEvent: BackrunPendingTxEvent = {
      source: "public-mempool",
      receivedAtMs: Date.now(),
      hash: parsedVictim.hash!.toLowerCase(),
      from: victimSigner.address.toLowerCase(),
      to: POOL_UNI,
      data: "0x12345678",
      value: "0x0",
      gas: "0x30d40",
      nonce: "0x0",
      maxFeePerGas: "0x77359400",
      maxPriorityFeePerGas: "0x5f5e100",
      type: "0x2",
      rawSignedTx: rawVictimTx,
    };

    const activeOverlays = sharedVictimRuntime.getFreshBlockPropAmmOverlays(SAMPLE_HEAD);
    assert.equal(activeOverlays.length, 2, "both Bombora and Titan EU overlays are independently fresh");

    let winningBStream = "";
    let stillValidErr: string | null = "not-checked";
    const repDualB = await evaluator.evaluate({
      tx: victimEvent,
      head: SAMPLE_HEAD,
      publicBucketB: {
        getFreshOverlay: (h) => sharedVictimRuntime.getFreshBlockPropAmmOverlay(h),
        getFreshOverlays: (h) => sharedVictimRuntime.getFreshBlockPropAmmOverlays(h),
        onBucketBWaveReady: (_wave, ctx) => {
          winningBStream = ctx.overlay.streamName;
          stillValidErr = ctx.checkOverlayStillValid();
        },
      },
    });
    assert.equal(repDualB.bucketB?.decision, "submitted_dual_dominant");
    assert.equal(winningBStream, "titan-eu", "Goliath on titan-eu beat Fermi on bombora without mixing stateDiff");
    assert.equal(stillValidErr, null, "checkOverlayStillValid must validate against titan-eu's own overlay");

    // 4. Per-stream disconnect isolation: disconnecting Titan EU clears ONLY titan-eu cache while Bombora's Fermi overlay stays live!
    titanEuSock.triggerClose();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(titanEuCache.getFreshOverlay(SAMPLE_HEAD, SAMPLE_HEAD.number), null, "titan-eu cache cleared on disconnect");
    assert.notEqual(
      bomboraCache.getFreshOverlay(SAMPLE_HEAD, SAMPLE_HEAD.number),
      null,
      "bombora Fermi overlay must remain untouched when titan-eu disconnects",
    );

    const m = triggerHandle.metrics() as { activeStreamCount: number; streams: Record<string, unknown> };
    assert.equal(m.activeStreamCount, 2);
    assert.ok("bombora" in m.streams && "titan-eu" in m.streams);
  } finally {
    await triggerHandle?.stop().catch(() => {});
    if (prevPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = prevPath;
    if (prevId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = prevId;
    rmSync(permitDir, { recursive: true, force: true });
  }
});

test("Async off-thread Rust overlay DFS matches sync parity, chunked prewarm warms hubs, and state-stream runner preserves Round 3b tail budget", async () => {
  // 1. Verify async off-thread Rust enumerateWithPostVictimOverlayAsync matches sync bit-for-bit
  //    and supports concurrent parallel calls (bombora + titan-eu) without locking errors.
  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const poolBase = "0x3333333333333333333333333333333333333331";
  const poolPamm = "0x3333333333333333333333333333333333333332";
  const poolMid = "0x3333333333333333333333333333333333333333";
  const TOK_A = "0x4444444444444444444444444444444444444441";
  const TOK_B = "0x4444444444444444444444444444444444444442";
  const eWethToA = makeSwapEdge("weth-a", poolBase, ADDR.WETH, TOK_A);
  const eAToWeth = makeSwapEdge("a-weth", poolBase, TOK_A, ADDR.WETH);
  const eAToB = makeSwapEdge("a-b", poolMid, TOK_A, TOK_B);
  const eBToA = makeSwapEdge("b-a", poolMid, TOK_B, TOK_A);
  const eBToWeth = makeSwapEdge("b-weth", poolPamm, TOK_B, ADDR.WETH);
  const eWethToB = makeSwapEdge("weth-b", poolPamm, ADDR.WETH, TOK_B);

  const idWethToA = eWethToA.id;
  const idAToWeth = eAToWeth.id;
  const idAToB = eAToB.id;
  const idBToA = eBToA.id;
  const idBToWeth = eBToWeth.id;
  const idWethToB = eWethToB.id;

  const allEdges = [eWethToA, eAToWeth, eAToB, eBToA, eBToWeth, eWethToB];
  graph.applyPricing(
    makePricingPublication(
      300,
      "0x" + "33".repeat(32),
      allEdges,
      [
        [idWethToA, E18, E18],
        [idAToWeth, E18, 999_000_000_000_000_000n],
        [idAToB, E18, E18],
        [idBToA, E18, 999_000_000_000_000_000n],
        [idWethToB, E18, 999_000_000_000_000_000n],
      ],
    ),
  );
  graph.ensureStandbySlots([idBToWeth]);

  const warmed = await graph.prewarmEndpointSignals(4);
  assert.ok(warmed >= 1, "chunked prewarmEndpointSignals must warm hub tokens");

  const overlayQuote = [{ edgeId: idBToWeth, amountIn: 1_000_000_000_000_000_000n, amountOut: 1_015_000_000_000_000_000n }];
  const syncRes = graph.enumerateWithPostVictimOverlay(overlayQuote, {
    maxHops: 6,
    minSpreadBps: 2,
    maxCandidates: 8,
    requireOverlayEdge: true,
  });
  const [asyncRes1, asyncRes2] = await Promise.all([
    graph.enumerateWithPostVictimOverlayAsync(overlayQuote, {
      maxHops: 6,
      minSpreadBps: 2,
      maxCandidates: 8,
      requireOverlayEdge: true,
    }),
    graph.enumerateWithPostVictimOverlayAsync(overlayQuote, {
      maxHops: 6,
      minSpreadBps: 2,
      maxCandidates: 8,
      requireOverlayEdge: true,
    }),
  ]);
  assert.ok(syncRes.candidates.length >= 1, "sync enumeration must find the 3-hop PropAMM cycle");
  assert.deepEqual(
    asyncRes1.candidates.map((c) => ({ edgeIds: c.edgeIds, spreadNum: c.spreadNum, spreadDen: c.spreadDen })),
    syncRes.candidates.map((c) => ({ edgeIds: c.edgeIds, spreadNum: c.spreadNum, spreadDen: c.spreadDen })),
    "async off-thread Rust DFS must match sync bit-for-bit",
  );
  assert.deepEqual(
    asyncRes2.candidates.map((c) => ({ edgeIds: c.edgeIds, spreadNum: c.spreadNum, spreadDen: c.spreadDen })),
    syncRes.candidates.map((c) => ({ edgeIds: c.edgeIds, spreadNum: c.spreadNum, spreadDen: c.spreadDen })),
    "concurrent second async off-thread Rust DFS must match sync bit-for-bit",
  );

  // 2. Verify LatestWinsStateStreamRunner anchors hard budget strictly to `receivedAtMs + evalTimeoutMs`:
  //    - Queue wait deducts directly from `evalBudgetMs`
  //    - Outer failsafe timer aborts promptly right past `receivedAtMs + evalTimeoutMs` (NO +350ms tail padding!)
  //    - Frames arriving >= `evalTimeoutMs` ago are dropped pre-eval (`budgetExpiredPreEvalDropped`)
  let seenEvalBudgetMs = 0;
  let signalAbortedAt130ms = false;
  let emittedWaves = 0;
  const hardBudgetNow = Date.now();
  const tailRunner = new LatestWinsStateStreamRunner({
    victimRuntime: {
      currentHead: () => SAMPLE_HEAD,
      graph: { currentSourceBlock: SAMPLE_HEAD.number, quotedEdgeCount: 10, standbyEdgeCount: 1 },
      resolveStateStreamEdges: () => ({ pricedEdgeIds: [idBToWeth], stateDiffEdgeIds: [], skippedBlockMismatch: false }),
      evaluateStateOverride: async (inp) => {
        seenEvalBudgetMs = inp.evalBudgetMs ?? 0;
        await new Promise((r) => setTimeout(r, 130));
        signalAbortedAt130ms = Boolean(inp.signal?.aborted);
        return {
          victimTxHash: ethers.id("tail-wave"),
          outcome: signalAbortedAt130ms ? "deadline_or_aborted" : "profitable_opportunity",
          targetBlock: SAMPLE_HEAD.number + 1,
          timingsMs: { total: 130, round2: 30, enumerate: 15, round3a: 45, round3b: 40 },
        };
      },
    },
    evalTimeoutMs: 100,
    maxProbeEdges: 32,
    onWave: async () => {
      emittedWaves++;
    },
  });
  // Frame arrived 25ms ago -> inner budget must be ~75ms (<= 80ms) and outer timer MUST abort before 130ms!
  tailRunner.enqueue({
    streamName: "bombora",
    connectionEpoch: 1,
    seq: 901,
    targetBlock: SAMPLE_HEAD.number + 1,
    targetSlot: 1,
    activeVenueCount: 1,
    slotCount: 1,
    receivedAtMs: hardBudgetNow - 25,
    earliestExpiresAtMs: hardBudgetNow + 2_000,
    hasTrustedMetadata: true,
    mergedStateDiff: { [poolPamm]: { ["0x" + "00".repeat(32)]: "0x" + "01".repeat(32) } },
    pricedAddresses: [poolPamm],
    stateDiffAddresses: [poolPamm],
    withdrawnAddresses: [],
    conflictingAddresses: [],
    venues: [],
  });
  await new Promise((r) => setTimeout(r, 180));
  assert.ok(seenEvalBudgetMs > 0 && seenEvalBudgetMs <= 80, `expected queue-adjusted evalBudgetMs <= 80ms, got ${seenEvalBudgetMs}`);
  assert.equal(signalAbortedAt130ms, true, "outer hard timer must abort promptly past receivedAtMs + evalTimeoutMs (no +350ms padding)");
  assert.equal(emittedWaves, 0);

  // Frame whose `receivedAtMs + evalTimeoutMs` already passed MUST drop pre-eval without calling evaluator!
  tailRunner.enqueue({
    streamName: "bombora",
    connectionEpoch: 1,
    seq: 902,
    targetBlock: SAMPLE_HEAD.number + 1,
    targetSlot: 1,
    activeVenueCount: 1,
    slotCount: 1,
    receivedAtMs: Date.now() - 120,
    earliestExpiresAtMs: Date.now() + 2_000,
    hasTrustedMetadata: true,
    mergedStateDiff: { [poolPamm]: { ["0x" + "00".repeat(32)]: "0x" + "02".repeat(32) } },
    pricedAddresses: [poolPamm],
    stateDiffAddresses: [poolPamm],
    withdrawnAddresses: [],
    conflictingAddresses: [],
    venues: [],
  });
  await new Promise((r) => setTimeout(r, 20));
  tailRunner.stop();
  assert.equal(tailRunner.budgetExpiredPreEvalDropped, 1, "frame past receivedAtMs + evalTimeoutMs must drop pre-eval");
  assert.equal(tailRunner.evaluatedCount, 1, "expired pre-eval frame must not invoke evaluator");
});

test("LIVE-MODE P0 regression: EthSimulateV1Simulator with chainExecutorRuntimeCode (dryRun=false) forwards diagnosticKey so tryLowerProfitablePlan succeeds 100% AND Builder channels dispatch lowered Wave 1 directly", async () => {
  const runtimeImg = loadBotVmV3RuntimeCode(OWNER);
  const diffLive = sanitizeExternalStateOverrides(
    { [ORACLE_DA7]: { stateDiff: { ["0x" + "1".repeat(64)]: "0x" + "a".repeat(64) } } },
    [],
  ).stateDiff;
  const source = { number: SAMPLE_HEAD.number, hash: SAMPLE_HEAD.hash, generation: 1 };
  const header = {
    number: SAMPLE_HEAD.number,
    hash: SAMPLE_HEAD.hash,
    parentHash: SAMPLE_HEAD.parentHash,
    timestamp: SAMPLE_HEAD.timestamp,
    baseFeePerGas: SAMPLE_HEAD.baseFeePerGas,
    gasUsed: SAMPLE_HEAD.gasUsed,
    gasLimit: SAMPLE_HEAD.gasLimit,
    transactionHashes: [] as readonly string[],
  };
  const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const padAddr = (a: string) => "0x" + a.toLowerCase().slice(2).padStart(64, "0");
  const padU256 = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");
  const BALANCE_TAG = ethers.keccak256(ethers.toUtf8Bytes("mev.static-balance-observer.result.v3"));

  let reverifyCalls = 0;
  let sawDiagnosticSlotOnReverify = false;
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params: unknown[] };
      if (body.method === "eth_call") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x" + "f".repeat(64) }));
        return;
      }
      const p0 = body.params[0] as {
        blockStateCalls: Array<{
          blockOverrides: Record<string, string>;
          stateOverrides: Record<string, { code?: string; stateDiff?: Record<string, string> }>;
          calls: Array<{ data?: string }>;
        }>;
      };
      const bsc = p0.blockStateCalls[0]!;
      const botData = bsc.calls[1]?.data ?? "0x";
      const isLowered = botData.length < 700;
      if (isLowered) {
        reverifyCalls++;
        const execOverride = bsc.stateOverrides[EXECUTOR.toLowerCase()];
        // Live mode MUST NOT override executor code, and MUST carry diagnosticKey in executor stateDiff!
        assert.equal(execOverride?.code, undefined, "live chainExecutorRuntimeCode must never override executor bytecode");
        sawDiagnosticSlotOnReverify = Boolean(execOverride?.stateDiff && Object.keys(execOverride.stateDiff).length === 1);
      }
      const preRet = BALANCE_TAG + padU256(2n * E18).slice(2);
      const postRet = BALANCE_TAG + padU256(2n * E18 + 300_000_000_000_000n).slice(2);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: [{
          number: bsc.blockOverrides.number,
          timestamp: bsc.blockOverrides.time,
          gasLimit: bsc.blockOverrides.gasLimit ?? "0x1c9c380",
          baseFeePerGas: bsc.blockOverrides.baseFeePerGas,
          parentHash: SAMPLE_HEAD.hash,
          calls: [
            { status: "0x1", returnData: preRet, gasUsed: "0x5208", logs: [] },
            {
              status: "0x1",
              returnData: "0x",
              gasUsed: isLowered ? "0x20f58" : "0x3e418", // 135,000 lowered vs 255,000 raw
              logs: [
                { address: ADDR.WETH, topics: [transferTopic, padAddr(EXECUTOR), padAddr(POOL_UNI)], data: padU256(E18) },
                { address: ADDR.USDC, topics: [transferTopic, padAddr(POOL_UNI), padAddr(EXECUTOR)], data: padU256(3000_000_000n) },
                { address: ADDR.USDC, topics: [transferTopic, padAddr(EXECUTOR), padAddr(POOL_TEMPEST)], data: padU256(3000_000_000n) },
                { address: ADDR.WETH, topics: [transferTopic, padAddr(POOL_TEMPEST), padAddr(EXECUTOR)], data: padU256(E18 + 300_000_000_000_000n) },
              ],
            },
            { status: "0x1", returnData: postRet, gasUsed: "0x5208", logs: [] },
          ],
        }],
      }));
    });
  });

  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  // Exact LIVE-mode constructor: executorRuntimeCode=undefined, chainExecutorRuntimeCode=runtimeImg!
  const liveSim = new EthSimulateV1Simulator(
    `http://127.0.0.1:${port}`,
    EXECUTOR,
    OWNER,
    undefined,
    true,
    runtimeImg,
    { solverBatchProbe: true, staticLowering: true },
  );

  try {
    const { concatBytes, uint24ToBytes, uint256ToBytes } = await import("../../encoder.js");
    const abi = ethers.AbiCoder.defaultAbiCoder();
    const templateBytes = ethers.getBytes("0x38ed1739" + abi.encode(["uint256", "address"], [0n, EXECUTOR]).slice(2));
    const mkProg = (tokIn: string, pool: string) =>
      ethers.hexlify(
        concatBytes(
          Uint8Array.of(1),
          Uint8Array.of(4),
          ethers.getBytes(tokIn),
          ethers.getBytes(pool),
          Uint8Array.of(0),
          uint256ToBytes(ethers.MaxUint256),
          Uint8Array.of(1),
          ethers.getBytes(pool),
          Uint8Array.of(0, 255, 0, 0, 0, 0, 0, 0, 1),
          uint24ToBytes(4),
          Uint8Array.of(0),
          uint24ToBytes(templateBytes.length),
          templateBytes,
        ),
      );
    const flowPlan = {
      root: {
        adapterId: "runtime-amount-flow",
        target: EXECUTOR,
        tokenIn: ADDR.WETH,
        tokenOut: ADDR.WETH,
        amount: E18,
        params: {
          legs: JSON.stringify([
            { tokenIn: ADDR.WETH, tokenOut: ADDR.USDC, program: mkProg(ADDR.WETH, POOL_UNI) },
            { tokenIn: ADDR.USDC, tokenOut: ADDR.WETH, program: mkProg(ADDR.USDC, POOL_TEMPEST) },
          ]),
          quoteToleranceRawUnits: 0n,
          minimumReturn: E18 + 1n,
        },
        children: [],
      },
      netProfit: 0n,
      profitToken: ADDR.WETH,
      flashAmount: E18,
      templateName: "test-live-mode-lowering",
    };

    // 1. Live-mode BlockScan (no stateDiff, schemaVersion=8)
    const rawBlockScan = await liveSim.simulate(flowPlan, {
      source,
      header,
      captureAmountEvidence: false,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
    });
    assert.equal(rawBlockScan.gasUsed, 255_000n);
    const loweredBlockScan = await liveSim.tryLowerProfitablePlan(flowPlan, rawBlockScan, {
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
    });
    assert.notEqual(loweredBlockScan, rawBlockScan, "live-mode BlockScan lowering must NOT throw on chainExecutorRuntimeCode");
    assert.equal(loweredBlockScan.gasUsed, 135_000n);
    assert.equal(sawDiagnosticSlotOnReverify, true);

    // 2. Live-mode State-Stream (with extraStateDiffOverrides, schemaVersion=12)
    const rawStateStream = await liveSim.simulate(flowPlan, {
      source,
      header,
      captureAmountEvidence: false,
      extraStateDiffOverrides: diffLive,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
    });
    const loweredStateStream = await liveSim.tryLowerProfitablePlan(flowPlan, rawStateStream, {
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
    });
    assert.notEqual(loweredStateStream, rawStateStream, "live-mode state-stream lowering must succeed with chainExecutorRuntimeCode");
    assert.equal(loweredStateStream.gasUsed, 135_000n);
    assert.equal(reverifyCalls, 2);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }

  // 3. Builder-channel lower-first: state-stream dispatches ONLY 1 lowered Wave 1 (never sends bloated unlowered Wave 1!)
  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const eUni = makeSwapEdge("uni-weth-usdc", POOL_UNI, ADDR.WETH, ADDR.USDC);
  const eBase = makeSwapEdge("base-usdc-weth", POOL_BASE_BACK, ADDR.USDC, ADDR.WETH);
  const ePamm = makeSwapEdge("pamm-usdc-weth", POOL_TEMPEST, ADDR.USDC, ADDR.WETH);
  graph.applyPricing(
    makePricingPublication(
      SAMPLE_HEAD.number,
      SAMPLE_HEAD.hash,
      Object.freeze([eUni, eBase, ePamm]),
      [
        [eUni.canonicalEdgeId as string, E18, 3_000_000_000n],
        [eBase.canonicalEdgeId as string, 3_000_000_000n, 999_000_000_000_000_000n],
      ],
    ) as never,
  );
  graph.ensureStandbySlots([ePamm.id]);

  const dispatchedWaves: BackrunEvaluatedWave[] = [];
  let loweringShouldTimeout = false;
  const dispatchOrder: string[] = [];
  const fakeSim = {
    simulateStartupPrefixBatch: async (inputs: readonly unknown[]) =>
      inputs.map(() => ({
        kind: "success" as const,
        returnData: "0x",
        gasUsed: 120_000n,
        targetBlock: SAMPLE_HEAD.number + 1,
        scriptHash: "0x" + "11".repeat(32),
        inputFundingMode: "native-prefix" as const,
        receipts: [{ amountIn: 3_000_000_000n, amountOut: 1_020_000_000_000_000_000n }],
      })),
    simulateBatch: async (plans: readonly unknown[]) => {
      dispatchOrder.push("batch");
      return plans.map(() => ({
        success: true,
        profitToken: ADDR.WETH,
        preProfitTokenBalance: 2n * E18,
        grossProfit: 500_000_000_000_000n,
        netProfit: 500_000_000_000_000n,
        gasUsed: 900_000n,
        calldata: "0x061cf19405",
        scriptHex: "0x05",
      }));
    },
    simulate: async () => ({
      success: true,
      profitToken: ADDR.WETH,
      preProfitTokenBalance: 2n * E18,
      grossProfit: 500_000_000_000_000n,
      netProfit: 500_000_000_000_000n,
      gasUsed: 900_000n,
      calldata: "0x061cf19405",
      scriptHex: "0x05",
    }),
    tryLowerProfitablePlan: async (_plan: unknown, orig: Record<string, unknown>) => {
      if (loweringShouldTimeout) throw new Error("lowering sub-deadline exceeded");
      return {
        ...orig,
        gasUsed: 450_000n,
        calldata: "0x061cf19405",
        scriptHex: "0x05",
      };
    },
  };
  const evaluator = new VictimOverlayEvaluator({
    getOwnerAvailableEthWei: () => 100n * 10n ** 18n,
    graph,
    rpc: { postSingle: async () => ({ id: 1, result: [] }), postBatch: async () => [] },
    classifyVictimLogs: () => ({ pools: [], tokenEdges: [] }),
    standingMarkerPath: "/nonexistent/credit-live.marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executorRuntimeCode: runtimeImg.code,
      preferRawEntry: true,
      nativeCoinbaseSweepSupported: true,
      fastV3SweepSupported: true,
      supportedFundingTokens: [ADDR.WETH],
      simulator: fakeSim as unknown as EthSimulateV1Simulator,
      compileStartupPrefixInput: () => ({ amount: 3_000_000_000n, legs: [] }),
      resolveCycleFlashRotations: (edgeIds) => [
        {
          rotatedEdgeIds: edgeIds,
          flashToken: ADDR.WETH,
          maxFlashAmount: 10n * E18,
          maxFlashAmountWeth: 10n * E18,
        },
      ],
      compileCycleExecution: ({ edgeIds, amountInWeth, amountIn }) => ({
        executeCalldataHex: "0x061cf19405",
        profitToken: ADDR.WETH,
        rotatedEdgeIds: edgeIds,
        plan: { root: { adapterId: "runtime-amount-flow", target: EXECUTOR, amount: amountIn ?? amountInWeth, params: {}, children: [] }, netProfit: 0n, profitToken: ADDR.WETH, flashAmount: amountIn ?? amountInWeth, templateName: "t" },
      }),
    },
    coarseGridWeth: [E18],
    enableWave2Refine: true,
    evalBudgetMs: 500,
    round3bTailBudgetMs: 300,
  });

  // 3a. Fat arb with spare budget (>= 90ms): state-stream dispatches Wave 1 IMMEDIATELY after 1-RTT r3a batch,
  //     and upgrades via lowered Wave 2 (higher bid, <500k gas) within hard deadline!
  const report = await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head: { ...SAMPLE_HEAD, baseFeePerGas: 300_000_000n },
    stateDiff: diffLive,
    pricedEdgeIds: ["pamm-usdc-weth"],
    onWaveReady: (w) => {
      dispatchOrder.push(w.wave === 1 ? "first-wave" : "wave2");
      dispatchedWaves.push(w);
    },
  });
  assert.equal(report.outcome, "profitable_opportunity");
  // Astra Fix #3: coarse lowering runs FIRST after Wave 1 and skips redundant refineBatch once lowered Wave 2 dispatches.
  assert.deepEqual(dispatchOrder, ["batch", "first-wave", "wave2"]);
  assert.deepEqual(report.diagnostics?.coarseAmountsByCycle, [1]);
  assert.equal(report.diagnostics?.coarseWinnerEnumRank, 1);
  assert.equal(dispatchedWaves.length, 2, "1-RTT Wave 1 fires immediately after batch, then lowered Wave 2 upgrades bid when >=90ms remain");
  assert.equal(dispatchedWaves[0]!.wave, 1);
  assert.equal(dispatchedWaves[1]!.wave, 2);
  assert.ok(dispatchedWaves[1]!.gasUsed < 500_000n, `expected lowered Wave 2 gas (<500k), got ${dispatchedWaves[1]!.gasUsed}`);
  assert.ok(dispatchedWaves[1]!.coinbaseBidWei > dispatchedWaves[0]!.coinbaseBidWei);

  // 3a-tight: Tight budget (< 90ms remaining after r3a): state-stream MUST skip r3b completely (0 simulate/lower calls)
  //           and emit 1-RTT Wave 1 directly from simulateBatch with conservative calldata+cold gas padding!
  dispatchedWaves.length = 0;
  let tightSimulateCalls = 0;
  let tightLowerCalls = 0;
  let tightBatchCalls = 0;
  const tightSim = {
    ...fakeSim,
    simulateBatch: async (plans: readonly unknown[]) => {
      tightBatchCalls++;
      return fakeSim.simulateBatch(plans);
    },
    simulate: async () => {
      tightSimulateCalls++;
      return fakeSim.simulate();
    },
    tryLowerProfitablePlan: async (plan: unknown, orig: Record<string, unknown>) => {
      tightLowerCalls++;
      return fakeSim.tryLowerProfitablePlan(plan, orig);
    },
  };
  const tightEvaluator = new VictimOverlayEvaluator({
    getOwnerAvailableEthWei: () => 100n * 10n ** 18n,
    graph,
    rpc: { postSingle: async () => ({ id: 1, result: [] }), postBatch: async () => [] },
    classifyVictimLogs: () => ({ pools: [], tokenEdges: [] }),
    standingMarkerPath: "/nonexistent/credit-live.marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executorRuntimeCode: runtimeImg.code,
      preferRawEntry: true,
      nativeCoinbaseSweepSupported: true,
      fastV3SweepSupported: true,
      supportedFundingTokens: [ADDR.WETH],
      simulator: tightSim as unknown as EthSimulateV1Simulator,
      compileStartupPrefixInput: () => ({ amount: 3_000_000_000n, legs: [] }),
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: ADDR.WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountInWeth, amountIn }) => ({
        executeCalldataHex: "0x061cf19405",
        profitToken: ADDR.WETH,
        rotatedEdgeIds: edgeIds,
        plan: { root: { adapterId: "runtime-amount-flow", target: EXECUTOR, amount: amountIn ?? amountInWeth, params: {}, children: [] }, netProfit: 0n, profitToken: ADDR.WETH, flashAmount: amountIn ?? amountInWeth, templateName: "t" },
      }),
    },
    coarseGridWeth: [E18],
    enableWave2Refine: true,
    evalBudgetMs: 70, // < 90ms -> must skip r3b completely without tail-budget extension!
    round3bTailBudgetMs: 300,
  });
  const tightReport = await tightEvaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 99,
    head: { ...SAMPLE_HEAD, baseFeePerGas: 300_000_000n },
    stateDiff: diffLive,
    pricedEdgeIds: ["pamm-usdc-weth"],
    onWaveReady: (w) => {
      dispatchedWaves.push(w);
    },
  });
  assert.equal(tightReport.outcome, "profitable_opportunity");
  assert.equal(tightBatchCalls, 1, "tight state-stream must execute exactly 1 Round-3 batch RTT");
  assert.equal(tightSimulateCalls, 0, "remaining < 90ms must skip serial simulate() and never extend tail budget");
  assert.equal(tightLowerCalls, 0, "remaining < 90ms must skip tryLowerProfitablePlan()");
  assert.equal(dispatchedWaves.length, 1);
  assert.equal(dispatchedWaves[0]!.wave, 1);
  assert.ok(dispatchedWaves[0]!.gasUsed > 900_000n, "batch-direct Wave 1 must apply conservative standalone calldata+cold gas padding");

  // 3b. Thin-margin arb (raw 900k * 0.8 gwei = 0.00072 ETH > 0.0005 ETH gross -> negative raw EV,
  //     lowered 450k * 0.8 gwei = 0.00036 ETH < 0.0005 ETH gross -> rescued as Wave 1 when >= 90ms remain!)
  dispatchedWaves.length = 0;
  const rescueReport = await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 2,
    head: { ...SAMPLE_HEAD, baseFeePerGas: 800_000_000n },
    stateDiff: diffLive,
    pricedEdgeIds: ["pamm-usdc-weth"],
    onWaveReady: (w) => {
      dispatchedWaves.push(w);
    },
  });
  assert.equal(rescueReport.outcome, "profitable_opportunity");
  assert.equal(dispatchedWaves.length, 1);
  assert.ok(dispatchedWaves[0]!.gasUsed < 500_000n);

  // 3c. Lowering sub-timeout fallback: Wave 1 already dispatched cleanly in 1 RTT!
  dispatchedWaves.length = 0;
  loweringShouldTimeout = true;
  const fallbackReport = await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 3,
    head: { ...SAMPLE_HEAD, baseFeePerGas: 300_000_000n },
    stateDiff: diffLive,
    pricedEdgeIds: ["pamm-usdc-weth"],
    onWaveReady: (w) => {
      dispatchedWaves.push(w);
    },
  });
  assert.equal(fallbackReport.outcome, "profitable_opportunity");
  assert.equal(dispatchedWaves.length, 1);
  assert.ok(dispatchedWaves[0]!.gasUsed >= 900_000n, "must fall back to unlowered Wave 1 on lowering sub-timeout");
});

test("BuilderBundleExecutor rotates wire replacementUuid generation after eth_cancelBundle so reopened logical slots are never tombstoned by BTCS", async () => {
  const cancelledWireUuids: Array<{ builder: string; wireUuid: string }> = [];
  const sentWireUuids: Array<{ builder: string; wireUuid: string }> = [];
  const ourWallet = new ethers.Wallet("0x" + "55".repeat(32));
  const victimWallet = new ethers.Wallet("0x" + "66".repeat(32));
  const rawVictim = await victimWallet.signTransaction({
    type: 2,
    chainId: 1,
    nonce: 7,
    to: "0x" + "77".repeat(20),
    data: "0x12345678",
    gasLimit: 150_000n,
    maxFeePerGas: 3_000_000_000n,
    maxPriorityFeePerGas: 100_000_000n,
  });
  const victimHash = ethers.keccak256(rawVictim).toLowerCase();
  const signedBackrun1 = await ourWallet.signTransaction({
    type: 2,
    chainId: 1,
    nonce: 1,
    to: EXECUTOR,
    data: "0x1234",
    gasLimit: 200_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 0n,
  });
  const signedBackrun2 = await ourWallet.signTransaction({
    type: 2,
    chainId: 1,
    nonce: 1,
    to: EXECUTOR,
    data: "0x123456",
    gasLimit: 200_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 0n,
  });

  const exec = new BuilderBundleExecutor({
    bundleMode: "victim-backrun",
    replacementDomain: "public-a",
    builderNames: ["btcs", "titan"],
    dryRun: false,
    allowLiveSubmission: true,
    signerPrivateKey: ourWallet.privateKey,
    executorAddress: EXECUTOR,
    creditLiveMarkerPath: MISSING_CREDIT_MARKER,
    getCurrentHead: () => SAMPLE_HEAD,
    transport: {
      async sendToBuilder(builder, bundle) {
        sentWireUuids.push({ builder: builder.name, wireUuid: bundle.replacementUuid ?? "" });
        return { builder: builder.name, accepted: true, bundleHash: "0x" + "cc".repeat(32) };
      },
      async cancelAtBuilder(builder, wireUuid) {
        cancelledWireUuids.push({ builder: builder.name, wireUuid });
        return true;
      },
    },
  });

  const logicalSlot = `${victimHash}:${SAMPLE_HEAD.number + 1}`;
  const sub1 = await exec.submitBackrun({
    victimTxHash: victimHash,
    victimRawSignedTx: rawVictim,
    signedBackrunRawTx: signedBackrun1,
    targetBlock: SAMPLE_HEAD.number + 1,
    replacementUuid: logicalSlot,
    parentBlockHash: SAMPLE_HEAD.hash,
    originHeadNumber: SAMPLE_HEAD.number,
    victimSource: "public-mempool",
    prefixTxCount: 1,
    expectedGrossProfitWeth: 500_000_000_000_000n,
    expectedBaseGasCostWei: 100_000_000_000_000n,
    coinbaseBidWei: 350_000_000_000_000n,
    expectedNetProfitWei: 50_000_000_000_000n,
    gasUsed: 200_000n,
    edgeIds: ["e1", "e2"],
    amountInWeth: 100_000_000_000_000_000n,
    wave: 1,
    evalMs: 12,
  });
  assert.equal(sub1.accepted, true);
  const firstWireUuid = sub1.wireReplacementUuid!;
  assert.ok(firstWireUuid.length === 36);

  const cancelOk = await exec.cancelBackrun(logicalSlot);
  assert.equal(cancelOk, true);
  assert.deepEqual(
    cancelledWireUuids.map((c) => `${c.builder}:${c.wireUuid}`).sort(),
    [`btcs:${firstWireUuid}`, `titan:${firstWireUuid}`],
  );

  const sub2 = await exec.submitBackrun({
    victimTxHash: victimHash,
    victimRawSignedTx: rawVictim,
    signedBackrunRawTx: signedBackrun2,
    targetBlock: SAMPLE_HEAD.number + 1,
    replacementUuid: logicalSlot,
    parentBlockHash: SAMPLE_HEAD.hash,
    originHeadNumber: SAMPLE_HEAD.number,
    victimSource: "public-mempool",
    prefixTxCount: 1,
    expectedGrossProfitWeth: 600_000_000_000_000n,
    expectedBaseGasCostWei: 100_000_000_000_000n,
    coinbaseBidWei: 450_000_000_000_000n,
    expectedNetProfitWei: 50_000_000_000_000n,
    gasUsed: 200_000n,
    edgeIds: ["e1", "e2"],
    amountInWeth: 100_000_000_000_000_000n,
    wave: 2,
    evalMs: 18,
  });
  assert.equal(sub2.accepted, true);
  assert.notEqual(sub2.wireReplacementUuid, firstWireUuid, "reopened slot after cancel must derive a fresh wire UUID");
});

test("Astra Fix #1: strict (epoch,seq,wave) ordering, pinned-venue authoritative invalidation (Route A 980 protected vs block 26640894 downward reprice 4863->4545), equal-bid gas cut, anti-churn cap, explicit withdrawal cancel & delayed-ACK anti-resurrection, and public-atomic parity", async () => {
  const venueA = "quote:0x000000000000000000000000000000000000aaa1";
  const venueB = "quote:0x000000000000000000000000000000000000bbb2";
  const dryExec = new BuilderBundleExecutor({
    bundleMode: "state-stream-atomic",
    builderNames: "bombora,titan",
    dryRun: true,
    stateStreamMinBidStepBps: 500, // 5%
    stateStreamMinBidStepWei: 5_000_000_000_000n,
    stateStreamMaxReplacementsPerBlock: 4,
    stateStreamMaxSameSnapshotUpgrades: 1,
  });

  const mkReq = (overrides: Partial<Parameters<BuilderBundleExecutor["submitStateStreamBundle"]>[0]> & {
    signalId: string;
    coinbaseBidWei: bigint;
    wave: 1 | 2;
  }) => {
    const baseGas = overrides.expectedBaseGasCostWei ?? 20_000_000_000_000n;
    const net = overrides.expectedNetProfitWei ?? 30_000_000_000_000n;
    const gross = overrides.expectedGrossProfitWeth ?? overrides.coinbaseBidWei + baseGas + net;
    return {
      signedArbRawTx: "0x",
      targetBlock: 26_640_894,
      replacementUuid: "state-stream:bombora:26640894",
      streamName: "bombora",
      expectedGrossProfitWeth: gross,
      expectedBaseGasCostWei: baseGas,
      expectedNetProfitWei: net,
      gasUsed: 439_106n,
      edgeIds: ["e1"],
      amountInWeth: E18,
      evalMs: 12,
      ...overrides,
    };
  };

  // 1. Submit Route A on seq=10, epoch=1, pinned to venueA=digA1, bid=4,863 uETH, gas=439,106
  const sig10 = ethers.id("b26640894:seq10");
  const r10 = await dryExec.submitStateStreamBundle(
    mkReq({
      signalId: sig10,
      connectionEpoch: 1,
      snapshotSeq: 10,
      coinbaseBidWei: 4_863_000_000_000_000n,
      expectedBaseGasCostWei: 25_000_000_000_000n,
      gasUsed: 439_106n,
      pinnedVenueDigests: { [venueA]: "digA1" },
      currentVenueDigests: { [venueA]: "digA1", [venueB]: "digB1" },
      wave: 1,
    }),
  );
  assert.equal(r10.accepted, true);

  // 2. Older snapshotSeq (seq=9) and older epoch (epoch=0) MUST be rejected as stale_state_stream_snapshot
  const staleSeq = await dryExec.submitStateStreamBundle(
    mkReq({
      signalId: ethers.id("b26640894:seq9"),
      connectionEpoch: 1,
      snapshotSeq: 9,
      coinbaseBidWei: 9_000_000_000_000_000n,
      pinnedVenueDigests: { [venueA]: "digA0" },
      currentVenueDigests: { [venueA]: "digA0" },
      wave: 2,
    }),
  );
  assert.equal(staleSeq.accepted, false);
  assert.equal(staleSeq.rejectedReason, "stale_state_stream_snapshot");

  const staleEpoch = await dryExec.submitStateStreamBundle(
    mkReq({
      signalId: ethers.id("b26640894:epoch0"),
      connectionEpoch: 0,
      snapshotSeq: 99,
      coinbaseBidWei: 9_000_000_000_000_000n,
      wave: 1,
    }),
  );
  assert.equal(staleEpoch.accepted, false);
  assert.equal(staleEpoch.rejectedReason, "stale_state_stream_snapshot");

  // 3. Same-snapshot equal bid + trivial 100 gas diff -> rejected; material gas cut (439k -> 204k) -> accepted ONCE; 2nd upgrade hits cap
  const trivialGas = await dryExec.submitStateStreamBundle(
    mkReq({
      signalId: sig10,
      connectionEpoch: 1,
      snapshotSeq: 10,
      coinbaseBidWei: 4_863_000_000_000_000n,
      expectedBaseGasCostWei: 25_000_000_000_000n,
      gasUsed: 439_006n,
      pinnedVenueDigests: { [venueA]: "digA1" },
      currentVenueDigests: { [venueA]: "digA1", [venueB]: "digB1" },
      wave: 2,
    }),
  );
  assert.equal(trivialGas.accepted, false);
  assert.equal(trivialGas.rejectedReason, "non_improving_replacement_bid");

  const loweredSameBid = await dryExec.submitStateStreamBundle(
    mkReq({
      signalId: sig10,
      connectionEpoch: 1,
      snapshotSeq: 10,
      coinbaseBidWei: 4_863_000_000_000_000n,
      expectedBaseGasCostWei: 12_000_000_000_000n,
      gasUsed: 204_249n,
      pinnedVenueDigests: { [venueA]: "digA1" },
      currentVenueDigests: { [venueA]: "digA1", [venueB]: "digB1" },
      wave: 2,
    }),
  );
  assert.equal(loweredSameBid.accepted, true, "equal bid with material 53% gas cut must be accepted");

  const secondSameSnapUpgrade = await dryExec.submitStateStreamBundle(
    mkReq({
      signalId: sig10,
      connectionEpoch: 1,
      snapshotSeq: 10,
      coinbaseBidWei: 4_864_000_000_000_000n,
      expectedBaseGasCostWei: 12_000_000_000_000n,
      gasUsed: 200_000n,
      pinnedVenueDigests: { [venueA]: "digA1" },
      currentVenueDigests: { [venueA]: "digA1", [venueB]: "digB1" },
      wave: 2,
    }),
  );
  assert.equal(secondSameSnapUpgrade.accepted, false);
  assert.equal(secondSameSnapUpgrade.rejectedReason, "state_stream_same_snapshot_upgrade_limit");

  // 4. Astra Route A vs Route B counterexample: unrelated venueB mutates while venueA stays digA1 -> Route B (bid=2,950 uETH) MUST NOT downgrade valid Route A (4,863 uETH)!
  const unrelatedRouteB = await dryExec.submitStateStreamBundle(
    mkReq({
      signalId: ethers.id("b26640894:seq11:routeB"),
      connectionEpoch: 1,
      snapshotSeq: 11,
      coinbaseBidWei: 2_950_000_000_000_000n,
      pinnedVenueDigests: { [venueB]: "digB2" },
      currentVenueDigests: { [venueA]: "digA1", [venueB]: "digB2" },
      wave: 1,
    }),
  );
  assert.equal(unrelatedRouteB.accepted, false, "unrelated venue mutation must never downgrade still-valid Route A");
  assert.equal(unrelatedRouteB.rejectedReason, "state_stream_bid_below_step_threshold");

  // 5. Block 26640894 downward reprice: venueA mutates (digA1 -> digA2) -> 4,545 uETH (-6.5%) ACCEPTED!
  const mutatedDownward = await dryExec.submitStateStreamBundle(
    mkReq({
      signalId: ethers.id("b26640894:seq12:reprice"),
      connectionEpoch: 1,
      snapshotSeq: 12,
      coinbaseBidWei: 4_545_000_000_000_000n,
      expectedBaseGasCostWei: 12_000_000_000_000n,
      gasUsed: 204_249n,
      pinnedVenueDigests: { [venueA]: "digA2" },
      currentVenueDigests: { [venueA]: "digA2", [venueB]: "digB2" },
      wave: 1,
    }),
  );
  assert.equal(mutatedDownward.accepted, true, "mutated pinned venue must allow downward reprice (4863 -> 4545 uETH)");

  // 6. Anti-churn per-block replacement cap (max=4; currently at count=1)
  for (let i = 0; i < 3; i++) {
    const dig = `digA${3 + i}`;
    const bid = 4_000_000_000_000_000n - BigInt(i) * 500_000_000_000_000n;
    const res = await dryExec.submitStateStreamBundle(
      mkReq({
        signalId: ethers.id(`b26640894:cap:${i}`),
        connectionEpoch: 1,
        snapshotSeq: 13 + i,
        coinbaseBidWei: bid,
        pinnedVenueDigests: { [venueA]: dig },
        currentVenueDigests: { [venueA]: dig },
        wave: 1,
      }),
    );
    assert.equal(res.accepted, true, `replacement #${i + 2} within per-block cap must succeed`);
  }
  const overCap = await dryExec.submitStateStreamBundle(
    mkReq({
      signalId: ethers.id("b26640894:cap:overflow"),
      connectionEpoch: 1,
      snapshotSeq: 16,
      coinbaseBidWei: 2_000_000_000_000_000n,
      pinnedVenueDigests: { [venueA]: "digA99" },
      currentVenueDigests: { [venueA]: "digA99" },
      wave: 1,
    }),
  );
  assert.equal(overCap.accepted, false);
  assert.equal(overCap.rejectedReason, "state_stream_replacement_cap_reached");

  // 7. Live mode: (a) downward reprice passes checkTaskBeforeDequeue on SAME wireUuid,
  //    (b) explicit withdrawal invalidation dispatches cancelAtBuilder, retains ordering, blocks delayed ACK resurrection & older waves, and allows fresh lower wave on fresh wireUuid
  const liveWallet = new ethers.Wallet("0x" + "66".repeat(32));
  const signArb = async (nonce: number, suffix: string) =>
    liveWallet.signTransaction({
      type: 2,
      chainId: 1,
      to: EXECUTOR,
      value: 0n,
      gasLimit: 250_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 0n,
      nonce,
      data: `0x061cf194${suffix}`,
    });
  const rawA = await signArb(1, "aa");
  const rawB = await signArb(1, "bb");
  const rawC = await signArb(1, "cc");
  const rawD = await signArb(1, "dd");

  const prevPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevId = process.env.SEARCHER_LIVE_SESSION_ID;
  const permitDir = mkdtempSync(join(process.cwd(), ".astra-fix1-test."));
  const permitPath = join(permitDir, "permit.json");
  try {
    chmodSync(permitDir, 0o700);
    const now = Date.now();
    writeFileSync(
      permitPath,
      JSON.stringify({
        schemaVersion: 1,
        runId: "astra-fix1-run",
        mode: "backrun",
        profitMode: "positive-ev",
        wallet: liveWallet.address,
        executor: EXECUTOR,
        chainId: 1,
        status: "active",
        firstTargetBlock: 26_640_894,
        lastTargetBlock: 26_640_900,
        maxBlocks: 7,
        startedAtMs: now - 1000,
        deadlineAtMs: now + 60_000,
        validUntilMs: now + 20_000,
        baselineBalanceWei: "100000000000000000",
        minimumBalanceWei: "80000000000000000",
        maxWalletWei: "200000000000000000",
      }),
      { mode: 0o600 },
    );
    chmodSync(permitPath, 0o600);
    process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
    process.env.SEARCHER_LIVE_SESSION_ID = "astra-fix1-run";

    const sentBundles: Array<{ wireUuid: string; txHash: string }> = [];
    const cancelledUuids: string[] = [];
    let holdSendResolve: (() => void) | undefined;
    let holdNextSend = false;

    const liveExec = new BuilderBundleExecutor({
      bundleMode: "state-stream-atomic",
      builderNames: "bombora",
      dryRun: false,
      allowLiveSubmission: true,
      signerPrivateKey: liveWallet.privateKey,
      executorAddress: EXECUTOR,
      creditLiveMarkerPath: MISSING_CREDIT_MARKER,
      stateStreamMinBidStepBps: 500,
      stateStreamMinBidStepWei: 5_000_000_000_000n,
      transport: {
        async sendToBuilder(builder, bundle, _w, _s, obs) {
          obs.beforeSend?.();
          obs.onDispatch?.();
          sentBundles.push({ wireUuid: bundle.replacementUuid ?? "", txHash: obs.txHash });
          if (holdNextSend) {
            holdNextSend = false;
            await new Promise<void>((r) => { holdSendResolve = r; });
          }
          return { builder: builder.name, accepted: true, bundleHash: "0x" + "ab".repeat(32) };
        },
        async cancelAtBuilder(_builder, wireUuid) {
          cancelledUuids.push(wireUuid);
          return true;
        },
      },
    });

    // (a) Initial live submission + downward reprice after venueA mutates MUST reuse same wireUuid and deliver on wire (not dropped by checkTaskBeforeDequeue)
    const live1 = await liveExec.submitStateStreamBundle(
      mkReq({
        signalId: ethers.id("live:seq1"),
        signedArbRawTx: rawA,
        connectionEpoch: 1,
        snapshotSeq: 1,
        coinbaseBidWei: 4_863_000_000_000_000n,
        pinnedVenueDigests: { [venueA]: "dig1" },
        currentVenueDigests: { [venueA]: "dig1" },
        wave: 1,
      }),
    );
    assert.equal(live1.accepted, true);
    const live2 = await liveExec.submitStateStreamBundle(
      mkReq({
        signalId: ethers.id("live:seq2"),
        signedArbRawTx: rawB,
        connectionEpoch: 1,
        snapshotSeq: 2,
        coinbaseBidWei: 4_545_000_000_000_000n,
        gasUsed: 204_249n,
        pinnedVenueDigests: { [venueA]: "dig2" },
        currentVenueDigests: { [venueA]: "dig2" },
        wave: 1,
      }),
    );
    assert.equal(live2.accepted, true, "live downward reprice must pass checkTaskBeforeDequeue and deliver on wire");
    assert.equal(live2.wireReplacementUuid, live1.wireReplacementUuid, "in-place reprice must preserve builder replacementUuid");
    assert.equal(sentBundles.length, 2);

    // (b) Hold rev 3 in-flight, trigger explicit withdrawal invalidation -> remote cancel fires,
    //     then delayed ACK resolves -> older seq=3 Wave 2 STILL rejected, fresh seq=4 lower bid succeeds on fresh wireUuid!
    holdNextSend = true;
    const live3Promise = liveExec.submitStateStreamBundle(
      mkReq({
        signalId: ethers.id("live:seq3"),
        signedArbRawTx: rawC,
        connectionEpoch: 1,
        snapshotSeq: 3,
        coinbaseBidWei: 4_100_000_000_000_000n,
        pinnedVenueDigests: { [venueA]: "dig3" },
        currentVenueDigests: { [venueA]: "dig3" },
        wave: 1,
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    const invalidated = await liveExec.invalidateActiveStateStreamBundleIfNeeded((active) =>
      active.pinnedVenueDigests && active.pinnedVenueDigests[venueA] ? "quote_withdrawn" : null,
    );
    assert.equal(invalidated, true);
    assert.equal(cancelledUuids.length, 1);
    assert.equal(cancelledUuids[0], live1.wireReplacementUuid);

    // Resolve delayed ACK from rev 3 AFTER invalidation
    holdSendResolve?.();
    await live3Promise;

    // Older Wave 2 from invalidated seq=3 MUST be rejected (no resurrection!)
    const staleAfterInvalidate = await liveExec.submitStateStreamBundle(
      mkReq({
        signalId: ethers.id("live:seq3"),
        signedArbRawTx: rawD,
        connectionEpoch: 1,
        snapshotSeq: 3,
        coinbaseBidWei: 9_000_000_000_000_000n,
        pinnedVenueDigests: { [venueA]: "dig3" },
        currentVenueDigests: { [venueA]: "dig3" },
        wave: 2,
      }),
    );
    assert.equal(staleAfterInvalidate.accepted, false);
    assert.equal(staleAfterInvalidate.rejectedReason, "stale_state_stream_snapshot");

    // Newer fresh seq=4 with LOWER bid (1,200 uETH < dead 4,100 uETH) MUST succeed on fresh rotated wireUuid!
    const freshAfterInvalidate = await liveExec.submitStateStreamBundle(
      mkReq({
        signalId: ethers.id("live:seq4"),
        signedArbRawTx: rawD,
        connectionEpoch: 1,
        snapshotSeq: 4,
        coinbaseBidWei: 1_200_000_000_000_000n,
        pinnedVenueDigests: { [venueA]: "dig4" },
        currentVenueDigests: { [venueA]: "dig4" },
        wave: 1,
      }),
    );
    assert.equal(freshAfterInvalidate.accepted, true, "fresh post-invalidation revision must not inherit dead high-water bid");
    assert.notEqual(freshAfterInvalidate.wireReplacementUuid, live1.wireReplacementUuid);
  } finally {
    if (prevPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = prevPath;
    if (prevId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = prevId;
    rmSync(permitDir, { recursive: true, force: true });
  }

  // 8. `public-atomic` parity: preserves strict upward +step policy even when venue digests differ
  const publicExec = new BuilderBundleExecutor({
    bundleMode: "public-atomic",
    builderNames: "titan",
    dryRun: true,
    stateStreamMinBidStepBps: 500,
    stateStreamMinBidStepWei: 5_000_000_000_000n,
  });
  const pubWaveBase = {
    victimTxHash: ethers.id("pub:1"),
    victimSource: "public-atomic" as const,
    prefixTxCount: 0,
    targetBlock: 26_640_894,
    replacementUuid: "public-atomic:26640894",
    edgeIds: ["e1"],
    amountInWeth: E18,
    profitToken: ADDR.WETH,
    expectedGrossProfitWeth: 5_000_000_000_000_000n,
    expectedBaseGasCostWei: 100_000_000_000_000n,
    coinbaseBidWei: 4_800_000_000_000_000n,
    expectedNetProfitWei: 100_000_000_000_000n,
    gasUsed: 250_000n,
    bribeMode: "coinbase-transfer" as const,
    executeCalldataHex: "0x061cf19405",
    wave: 1 as const,
    evalMs: 10,
    checkQuoteValidity: () => null,
  };
  const pub1 = await publicExec.submitStateStreamWave(pubWaveBase as never, {
    pinnedVenueDigests: { [venueA]: "d1" },
    currentVenueDigests: { [venueA]: "d1" },
  });
  assert.equal(pub1.accepted, true);
  const pub2 = await publicExec.submitStateStreamWave(
    {
      ...pubWaveBase,
      victimTxHash: ethers.id("pub:2"),
      coinbaseBidWei: 4_000_000_000_000_000n,
      expectedGrossProfitWeth: 4_200_000_000_000_000n,
    } as never,
    {
      pinnedVenueDigests: { [venueA]: "d2" },
      currentVenueDigests: { [venueA]: "d2" },
    },
  );
  assert.equal(pub2.accepted, false, "public-atomic must retain monotonic upward-step replacement policy");
  assert.equal(pub2.rejectedReason, "state_stream_bid_below_step_threshold");
});

test("Astra Fix #3: State-Stream Wave 2 prioritizes coarse Tier-1 lowering BEFORE refineBatch inside 280ms hard budget and falls back to refineBatch only when lowering does not dispatch", async () => {
  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const eUniWethToUsdc = makeSwapEdge("fix3-uni-weth-usdc", POOL_UNI, ADDR.WETH, ADDR.USDC);
  const eBaseUsdcToWeth = makeSwapEdge("fix3-base-usdc-weth", POOL_BASE_BACK, ADDR.USDC, ADDR.WETH);
  const ePropUsdcToWeth = makeSwapEdge("fix3-prop-usdc-weth", POOL_TEMPEST, ADDR.USDC, ADDR.WETH);
  graph.applyPricing(
    makePricingPublication(
      SAMPLE_HEAD.number,
      SAMPLE_HEAD.hash,
      Object.freeze([eUniWethToUsdc, eBaseUsdcToWeth, ePropUsdcToWeth]),
      [
        [eUniWethToUsdc.canonicalEdgeId as string, E18, 3_000_000_000n],
        [eBaseUsdcToWeth.canonicalEdgeId as string, 3_000_000_000n, 999_000_000_000_000_000n],
      ],
    ) as never,
  );
  const stateDiff: SanitizedStateDiffOverrides = {
    [ORACLE_DA7]: { ["0x" + "2".repeat(64)]: "0x" + "b".repeat(64) },
  };

  // Case A: lowering succeeds (439k -> 204k gas) -> coarse standalone + lowering runs FIRST, refineBatch skipped!
  const callOrderA: string[] = [];
  let batchCallsA = 0;
  const mockCompilerA: BackrunRouteCompiler = {
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    preferRawEntry: true,
    supportedFundingTokens: [ADDR.WETH],
    simulator: {
      simulateStartupPrefixBatch: async (inputs: readonly unknown[]) =>
        inputs.map(() => ({
          kind: "success" as const,
          returnData: "0x",
          gasUsed: 120_000n,
          targetBlock: SAMPLE_HEAD.number + 1,
          scriptHash: "0x" + "11".repeat(32),
          inputFundingMode: "native-prefix" as const,
          receipts: [{ amountIn: 3_000_000_000n, amountOut: 1_020_000_000_000_000_000n }],
        })),
      simulateBatch: async (plans: readonly unknown[]) => {
        batchCallsA++;
        callOrderA.push(batchCallsA === 1 ? "coarseBatch" : "refineBatch");
        return plans.map(() => ({
          success: true,
          profitToken: ADDR.WETH,
          preProfitTokenBalance: 2n * E18,
          grossProfit: 5_000_000_000_000_000n,
          netProfit: 5_000_000_000_000_000n,
          gasUsed: 439_106n,
          calldata: "0x061cf19405",
          scriptHex: "0x05",
        }));
      },
      simulate: async () => {
        callOrderA.push("standalone");
        return {
          success: true,
          profitToken: ADDR.WETH,
          preProfitTokenBalance: 2n * E18,
          grossProfit: 5_000_000_000_000_000n,
          netProfit: 5_000_000_000_000_000n,
          gasUsed: 439_106n,
          calldata: "0x061cf19405",
          scriptHex: "0x05",
        };
      },
      tryLowerProfitablePlan: async (_plan: unknown, original: Record<string, unknown>) => {
        callOrderA.push("lower");
        return {
          ...original,
          gasUsed: 204_249n,
          lowered: true,
          loweringReceipt: {
            mode: "single-lowered",
            originalGasUsed: 439_106n,
            loweredGasUsed: 204_249n,
            savedGas: 234_857n,
          },
        };
      },
    } as unknown as EthSimulateV1Simulator,
    compileStartupPrefixInput: () => ({ amount: 20_000_000_000_000_000n, legs: [] }),
    resolveCycleFlashRotations: (edgeIds) => [
      { rotatedEdgeIds: edgeIds, flashToken: ADDR.WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
    ],
    compileCycleExecution: ({ edgeIds, amountInWeth }) => ({
      executeCalldataHex: "0x061cf19405",
      profitToken: ADDR.WETH,
      rotatedEdgeIds: edgeIds,
      maxFlashAmount: 10n * E18,
      maxFlashAmountWeth: 10n * E18,
      plan: {
        root: { adapterId: "mock", target: EXECUTOR, tokenIn: ADDR.WETH, tokenOut: ADDR.WETH, amount: amountInWeth, params: {}, children: [] },
        netProfit: 0n,
        profitToken: ADDR.WETH,
        flashAmount: amountInWeth,
        templateName: "mock",
      },
    }),
  };

  const evaluatorA = new VictimOverlayEvaluator({
    getOwnerAvailableEthWei: () => 100n * 10n ** 18n,
    rpc: {
      postSingle: async () => { throw new Error("unexpected R1"); },
      postBatch: async () => { throw new Error("unexpected R1"); },
    },
    graph,
    classifyVictimLogs: () => ({ triggeredEdgeIds: [], directPhysicalEdgeIds: [], dependencyEdgeIds: [] }),
    standingMarkerPath: MISSING_CREDIT_MARKER,
    routeCompiler: mockCompilerA,
    enableWave2Refine: true,
  });

  const wavesA: BackrunEvaluatedWave[] = [];
  const reportA = await evaluatorA.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 101,
    head: SAMPLE_HEAD,
    stateDiff,
    pricedEdgeIds: [ePropUsdcToWeth.id],
    evalBudgetMs: 280,
    onWaveReady: (w) => { wavesA.push(w); },
  });
  assert.equal(reportA.outcome, "profitable_opportunity");
  assert.deepEqual(callOrderA, ["coarseBatch", "standalone", "lower"], "coarse lowering MUST run first and skip redundant refineBatch once lowered Wave 2 dispatches");
  assert.equal(wavesA.length, 2);
  assert.equal(wavesA[0]!.wave, 1);
  assert.equal(wavesA[1]!.wave, 2);
  assert.ok(
    wavesA[1]!.gasUsed < wavesA[0]!.gasUsed - 200_000n,
    `expected lowered Wave 2 gas (${wavesA[1]!.gasUsed}) to save >200k over Wave 1 (${wavesA[0]!.gasUsed})`,
  );
  assert.ok(wavesA[1]!.coinbaseBidWei >= wavesA[0]!.coinbaseBidWei);

  // Case B: lowering cannot lower (returns original unlowered) -> falls back to refineBatch when >= 90ms remain
  const callOrderB: string[] = [];
  let batchCallsB = 0;
  const mockCompilerB: BackrunRouteCompiler = {
    ...mockCompilerA,
    simulator: {
      ...(mockCompilerA.simulator as unknown as Record<string, unknown>),
      simulateBatch: async (plans: readonly unknown[]) => {
        batchCallsB++;
        callOrderB.push(batchCallsB === 1 ? "coarseBatch" : "refineBatch");
        const gross = batchCallsB === 1 ? 5_000_000_000_000_000n : 6_200_000_000_000_000n;
        return plans.map(() => ({
          success: true,
          profitToken: ADDR.WETH,
          preProfitTokenBalance: 2n * E18,
          grossProfit: gross,
          netProfit: gross,
          gasUsed: 400_000n,
          calldata: "0x061cf19405",
          scriptHex: "0x05",
        }));
      },
      simulate: async () => {
        callOrderB.push("standalone");
        return {
          success: true,
          profitToken: ADDR.WETH,
          preProfitTokenBalance: 2n * E18,
          grossProfit: 5_000_000_000_000_000n,
          netProfit: 5_000_000_000_000_000n,
          gasUsed: 400_000n,
          calldata: "0x061cf19405",
          scriptHex: "0x05",
        };
      },
      tryLowerProfitablePlan: async (_plan: unknown, original: unknown) => {
        callOrderB.push("lower");
        return original; // not lowered
      },
    } as unknown as EthSimulateV1Simulator,
  };
  const evaluatorB = new VictimOverlayEvaluator({
    getOwnerAvailableEthWei: () => 100n * 10n ** 18n,
    rpc: {
      postSingle: async () => { throw new Error("unexpected R1"); },
      postBatch: async () => { throw new Error("unexpected R1"); },
    },
    graph,
    classifyVictimLogs: () => ({ triggeredEdgeIds: [], directPhysicalEdgeIds: [], dependencyEdgeIds: [] }),
    standingMarkerPath: MISSING_CREDIT_MARKER,
    routeCompiler: mockCompilerB,
    enableWave2Refine: true,
  });
  const wavesB: BackrunEvaluatedWave[] = [];
  await evaluatorB.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 102,
    head: SAMPLE_HEAD,
    stateDiff,
    pricedEdgeIds: [ePropUsdcToWeth.id],
    evalBudgetMs: 280,
    onWaveReady: (w) => { wavesB.push(w); },
  });
  assert.deepEqual(callOrderB, ["coarseBatch", "standalone", "lower", "refineBatch"], "refineBatch must run as fallback after unlowered coarse check when >= 90ms remain");
  assert.equal(wavesB.length, 2);
  assert.equal(wavesB[1]!.wave, 2);
  assert.ok(wavesB[1]!.coinbaseBidWei > wavesB[0]!.coinbaseBidWei);
});

test("default live State-Stream frame recording env config: enabled by default sibling to shadow log and supports opt-out/overrides", () => {
  const defaultCfg = parseBuilderStateStreamTriggerEnv({
    env: {
      SEARCHER_STATE_STREAM_SHADOW_LOG: "/tmp/live-run-x/state-stream-shadow.jsonl",
    },
  });
  assert.equal(defaultCfg.recordFrames, true);
  assert.equal(defaultCfg.framesLogPath, "/tmp/live-run-x/state-stream-frames.jsonl");
  assert.equal(defaultCfg.framesMaxPerBlock, 0);
  assert.equal(defaultCfg.framesMaxBytes, 32 * 1024 * 1024);

  const backrunSiblingCfg = parseBuilderStateStreamTriggerEnv({
    env: {
      SEARCHER_BACKRUN_SHADOW_LOG: "/tmp/live-run-y/backrun-shadow.jsonl",
    },
  });
  assert.equal(backrunSiblingCfg.recordFrames, true);
  assert.equal(backrunSiblingCfg.framesLogPath, "/tmp/live-run-y/state-stream-frames.jsonl");

  const optOutCfg = parseBuilderStateStreamTriggerEnv({
    env: {
      SEARCHER_STATE_STREAM_SHADOW_LOG: "/tmp/live-run-x/state-stream-shadow.jsonl",
      SEARCHER_STATE_STREAM_RECORD_FRAMES: "0",
    },
  });
  assert.equal(optOutCfg.recordFrames, false);
  assert.equal(optOutCfg.framesLogPath, null);

  const customCfg = parseBuilderStateStreamTriggerEnv({
    env: {
      SEARCHER_STATE_STREAM_FRAMES_LOG: "/tmp/custom/frames.jsonl",
      SEARCHER_STATE_STREAM_FRAMES_MAX_PER_BLOCK: "6",
      SEARCHER_STATE_STREAM_FRAMES_MAX_BYTES: "2048",
    },
  });
  assert.equal(customCfg.recordFrames, true);
  assert.equal(customCfg.framesLogPath, "/tmp/custom/frames.jsonl");
  assert.equal(customCfg.framesMaxPerBlock, 6);
  assert.equal(customCfg.framesMaxBytes, 2048);
});

test("LiveStateStreamFrameRecorder -> parseRecordedLiveStateStreamFramesJsonl -> replayHistoricalStateStream round-trip with lowering metrics, dedup, caps, future-frame buffering, and secret-free wsUrl omission", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ss-frames-rt-"));
  const framesPath = join(dir, "nested", "state-stream-frames.jsonl");
  try {
    const recorder = new LiveStateStreamFrameRecorder({
      filePath: framesPath,
      maxFramesPerBlock: 2,
      maxTotalBytes: 256 * 1024,
    });
    recorder.setStreamPolicy("titan-eu", {
      evalTimeoutMs: 280,
      maxProbeEdges: 60,
      slotCutoffGraceMs: 1200,
      minNetProfitWei: "1000000000000",
      minBidStepBps: 500,
      minBidStepWei: "5000000000000",
      maxReplacementsPerBlock: 24,
      maxSameSnapshotUpgrades: 1,
      requireTrustedMetadataForWave: true,
    });

    // Lazy creation: setting policy alone must NOT touch disk.
    assert.equal(existsSync(framesPath), false);

    const headN: BackrunBlockHeader = {
      ...SAMPLE_HEAD,
      number: 26_654_487,
      hash: "0x" + "11".repeat(32),
      timestamp: Math.floor(Date.now() / 1000) - 2,
    };
    const headNext: BackrunBlockHeader = {
      ...headN,
      number: 26_654_488,
      hash: "0x" + "22".repeat(32),
      parentHash: headN.hash,
      timestamp: headN.timestamp + 12,
    };

    const makeSnap = (
      seq: number,
      targetBlock: number,
      slotValHex: string | null,
      receivedAtMs: number,
    ): BuilderStateStreamSnapshot => {
      const mergedStateDiff: SanitizedStateDiffOverrides =
        slotValHex === null
          ? Object.freeze({})
          : Object.freeze({
              [ORACLE_DA7]: Object.freeze({
                ["0x" + "0".repeat(63) + "1"]: "0x" + slotValHex.padStart(64, "0"),
              }),
            });
      const digest = computeStateDiffDigest(mergedStateDiff);
      const active = slotValHex !== null;
      return Object.freeze({
        streamName: "titan-eu",
        wsUrl: "wss://secret-host.example/ws?apiKey=SUPER_SECRET_TOKEN_123",
        connectionEpoch: 1,
        seq,
        targetBlock,
        targetSlot: null,
        feeRecipient: DEFAULT_TITAN_FEE_RECIPIENT,
        hasTrustedMetadata: active,
        receivedAtMs,
        earliestExpiresAtMs: receivedAtMs + 1500,
        activeVenueCount: active ? 1 : 0,
        venues: active
          ? Object.freeze([
              Object.freeze({
                venueKey: "titan-eu:goliath",
                quoteAddress: POOL_TEMPEST,
                maker: "goliath",
                pricedAddresses: Object.freeze([POOL_TEMPEST]),
                stateDiffAddresses: Object.freeze([ORACLE_DA7]),
                stateDiff: mergedStateDiff,
                inputDigest: digest,
                updatedAtMs: receivedAtMs,
                expiresAtMs: receivedAtMs + 1500,
              }),
            ])
          : Object.freeze([]),
        pricedAddresses: active ? Object.freeze([POOL_TEMPEST]) : Object.freeze([]),
        stateDiffAddresses: active ? Object.freeze([ORACLE_DA7]) : Object.freeze([]),
        withdrawnAddresses: active ? Object.freeze([]) : Object.freeze([POOL_TEMPEST]),
        conflictingAddresses: Object.freeze([]),
        mergedStateDiff,
        stateDiffDigest: digest,
        slotCount: active ? 1 : 0,
        venueInputDigests: active ? Object.freeze({ "titan-eu:goliath": digest }) : Object.freeze({}),
      });
    };

    const baseTs = headN.timestamp * 1000 + 2_000;
    // Frame 1: active
    assert.equal(recorder.recordSnapshot({ streamName: "titan-eu", snap: makeSnap(1, 26_654_488, "a", baseTs), parentHead: headN }), true);
    // Frame 2: duplicate business key (streamName, connectionEpoch, seq=1) -> dropped (P0-08A strict business-key dedup)
    assert.equal(recorder.recordSnapshot({ streamName: "titan-eu", snap: makeSnap(1, 26_654_488, "a", baseTs + 50), parentHead: headN }), false);
    // Frame 3: changed active -> recorded (hits maxFramesPerBlock=2)
    assert.equal(recorder.recordSnapshot({ streamName: "titan-eu", snap: makeSnap(3, 26_654_488, "b", baseTs + 100), parentHead: headN }), true);
    // Frame 4: 3rd active frame -> dropped by block cap
    assert.equal(recorder.recordSnapshot({ streamName: "titan-eu", snap: makeSnap(4, 26_654_488, "c", baseTs + 150), parentHead: headN }), false);
    // Frame 5: withdrawal transition after active -> allowed via +1 withdrawal slot!
    assert.equal(recorder.recordSnapshot({ streamName: "titan-eu", snap: makeSnap(5, 26_654_488, null, baseTs + 400), parentHead: headN }), true);
    // Frame 6: early next-block frame arriving while head is still headN (targetBlock = headN + 2) -> buffered
    assert.equal(recorder.recordSnapshot({ streamName: "titan-eu", snap: makeSnap(6, 26_654_489, "d", baseTs + 11_900), parentHead: headN }), true);
    assert.equal(recorder.metrics().bufferedFutureFrames, 1);

    // Canonical head advances to headNext -> flushes buffered frame 6 with exact headNext hash!
    recorder.onCanonicalHead(headNext);
    await recorder.close();

    const m = recorder.metrics();
    assert.equal(m.recordedPolicies, 1);
    assert.equal(m.recordedFrames, 4); // seq 1, 3, 5 (block 26654488) + seq 6 (block 26654489)
    assert.equal(m.droppedDuplicate, 1);
    assert.equal(m.droppedBlockCap, 1);
    assert.equal(m.writeErrors, 0);

    const rawOnDisk = readFileSync(framesPath, "utf8");
    assert.ok(rawOnDisk.includes(LIVE_STATE_STREAM_FRAMES_SCHEMA));
    assert.ok(!rawOnDisk.includes("SUPER_SECRET_TOKEN_123"), "wsUrl/tokens MUST never be persisted into state-stream-frames.jsonl");

    // Append a malformed trailing line to simulate process crash mid-write -> parser must tolerate it.
    const parsed = parseRecordedLiveStateStreamFramesJsonl(rawOnDisk + '{"type":"frame","truncated":');
    assert.equal(parsed.stats.policyLines, 1);
    assert.equal(parsed.stats.parsedFrames, 4);
    assert.equal(parsed.stats.malformedLines, 1);
    assert.equal(parsed.stats.blocksCovered, 2);
    assert.equal(parsed.bundles.length, 2);

    const b488 = parsed.bundlesByBlock.get(26_654_488)![0]!;
    assert.equal(b488.parentBlock, 26_654_487);
    assert.equal(b488.parentBlockHash, headN.hash);
    assert.equal(b488.streamName, "titan-eu");
    assert.equal(b488.policy?.evalTimeoutMs, 280);
    assert.deepEqual(b488.frames.map((f) => f.seq), [1, 3, 5]);

    const b489 = parsed.bundlesByBlock.get(26_654_489)![0]!;
    assert.equal(b489.parentBlock, 26_654_488);
    assert.equal(b489.parentBlockHash, headNext.hash);
    assert.deepEqual(b489.frames.map((f) => f.seq), [6]);

    // Replay b488 through production replayHistoricalStateStream and verify lowering + timing metrics!
    const fakeVictimRuntime = {
      currentHead: () => headN,
      graph: {
        currentSourceBlock: headN.number,
        currentSourceBlockHash: headN.hash,
        currentSourceGeneration: headN.number,
        quotedEdgeCount: 2,
        standbyEdgeCount: 0,
      },
      resolveStateStreamEdges: () => ({
        pricedEdgeIds: ["edge-pamm-1"],
        stateDiffEdgeIds: ["edge-pamm-1"],
        skippedBlockMismatch: false,
      }),
      evaluateStateOverride: async (evalInput: {
        readonly snapshotSeq: number;
        readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<void> | void;
      }) => {
        if (evalInput.snapshotSeq === 1) {
          await evalInput.onWaveReady?.({
            wave: 1,
            victimTxHash: "0x" + "aa".repeat(32),
            targetBlock: 26_654_488,
            replacementUuid: "rep-1",
            edgeIds: ["edge-pamm-1", "edge-back-2"],
            amountInWeth: E18,
            profitToken: ADDR.WETH,
            bribeMode: "coinbase-transfer",
            loweredMode: undefined,
            executeCalldataHex: "0x061cf194",
            sweepCalldataHex: "0x",
            expectedGrossProfitWeth: 500_000_000_000_000n,
            expectedBaseGasCostWei: 80_000_000_000_000n,
            coinbaseBidWei: 380_000_000_000_000n,
            expectedNetProfitWei: 40_000_000_000_000n,
            gasUsed: 800_000n,
            nextBaseFeePerGas: 100_000_000n,
            evalMs: 112.4,
          });
          await evalInput.onWaveReady?.({
            wave: 2,
            victimTxHash: "0x" + "aa".repeat(32),
            targetBlock: 26_654_488,
            replacementUuid: "rep-1",
            edgeIds: ["edge-pamm-1", "edge-back-2"],
            amountInWeth: E18,
            profitToken: ADDR.WETH,
            bribeMode: "coinbase-transfer",
            loweredMode: "symbolic(2/2)",
            loweredSavedGas: 520_000n,
            executeCalldataHex: "0x061cf194",
            sweepCalldataHex: "0x",
            expectedGrossProfitWeth: 500_000_000_000_000n,
            expectedBaseGasCostWei: 28_000_000_000_000n,
            coinbaseBidWei: 430_000_000_000_000n,
            expectedNetProfitWei: 42_000_000_000_000n,
            gasUsed: 280_000n,
            nextBaseFeePerGas: 100_000_000n,
            evalMs: 215.7,
          });
        }
        return {
          outcome: evalInput.snapshotSeq === 1 ? ("profitable_opportunity" as const) : ("no_overlay_cycles" as const),
          targetBlock: 26_654_488,
          overlayCandidatesCount: evalInput.snapshotSeq === 1 ? 3 : 0,
          probedEdgesCount: 2,
          timingsMs: { total: 215.7 },
          diagnostics: {
            cyclesTested: 1,
            trialsSimulated: 4,
            bestGrossWeth: evalInput.snapshotSeq === 1 ? 500_000_000_000_000n : 0n,
            bestGasUsed: evalInput.snapshotSeq === 1 ? 280_000n : 0n,
          },
        };
      },
    };

    const replayRes = await replayHistoricalStateStream({
      bundle: b488,
      victimRuntime: fakeVictimRuntime as never,
      replayMode: "production",
    });
    assert.equal(replayRes.replayable, true);
    assert.equal(replayRes.effectivePolicy.policySource, "recorded-bundle");
    assert.equal(replayRes.withdrawnFrameCount, 1);
    assert.equal(replayRes.wavesDispatched, 2);
    assert.equal(replayRes.loweredWaveCount, 1);
    assert.equal(replayRes.bestLoweredMode, "symbolic(2/2)");
    assert.equal(replayRes.bestBidWei, "430000000000000");
    assert.equal(replayRes.bestGasUsed, "280000");
    assert.equal(replayRes.maxWaveEvalMs, 215.7);
    assert.equal(replayRes.waves[0]!.loweredMode, null);
    assert.equal(replayRes.waves[1]!.loweredMode, "symbolic(2/2)");
    assert.equal(replayRes.waves[1]!.loweredSavedGas, "520000");
    assert.equal(replayRes.waves[1]!.evalMs, 215.7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LatestWinsStateStreamRunner: preemptMicroBurstMs aborts incomplete early burst frame once without livelocking and preempts on targetBlock advance", async () => {
  let clock = 1_797_602_377_000;
  let headRef: BackrunBlockHeader = { ...SAMPLE_HEAD, number: 500 };
  const startedSeqs: number[] = [];
  const abortedSeqs: number[] = [];
  const completedSeqs: number[] = [];
  const signals = new Map<number, AbortSignal>();
  const resolvers = new Map<number, () => void>();

  const runner = new LatestWinsStateStreamRunner({
    victimRuntime: {
      currentHead: () => headRef,
      graph: {
        get currentSourceBlock() {
          return headRef.number;
        },
        quotedEdgeCount: 100,
        standbyEdgeCount: 0,
      },
      resolveStateStreamEdges: () => ({
        pricedEdgeIds: ["edge-burst"],
        stateDiffEdgeIds: [],
        skippedBlockMismatch: false,
      }),
      evaluateStateOverride: async (input) => {
        startedSeqs.push(input.snapshotSeq);
        if (input.signal) signals.set(input.snapshotSeq, input.signal);
        await new Promise<void>((resolve) => {
          resolvers.set(input.snapshotSeq, resolve);
          input.signal?.addEventListener("abort", () => {
            abortedSeqs.push(input.snapshotSeq);
            resolve();
          }, { once: true });
        });
        if (!input.signal?.aborted) {
          completedSeqs.push(input.snapshotSeq);
        }
        return {
          victimTxHash: ethers.id(`burst:${input.snapshotSeq}`),
          outcome: input.signal?.aborted ? ("deadline_or_aborted" as const) : ("no_overlay_cycles" as const),
          targetBlock: input.head.number + 1,
          timingsMs: { total: 10 },
        };
      },
    },
    evalTimeoutMs: 280,
    maxProbeEdges: 60,
    preemptMicroBurstMs: 25,
    nowMs: () => clock,
    onWave: async () => {},
  });

  const mkBurstSnap = (seq: number, targetBlock: number): BuilderStateStreamSnapshot => ({
    streamName: "titan-eu",
    wsUrl: DEFAULT_TITAN_EU_STATE_STREAM_URL,
    connectionEpoch: 1,
    seq,
    targetBlock,
    targetSlot: 1000,
    hasTrustedMetadata: true,
    receivedAtMs: clock,
    earliestExpiresAtMs: clock + 1500,
    activeVenueCount: 1,
    venues: [],
    pricedAddresses: [POOL_TEMPEST],
    stateDiffAddresses: [],
    withdrawnAddresses: [],
    conflictingAddresses: [],
    mergedStateDiff: {},
    stateDiffDigest: `dig-${seq}`,
    slotCount: 1,
  });

  // seq=1 starts at T+0ms; seq=2 arrives at T+2ms (within 25ms burst window) -> preempts seq=1!
  runner.enqueue(mkBurstSnap(1, 501));
  await new Promise((r) => setTimeout(r, 5));
  clock += 2;
  runner.enqueue(mkBurstSnap(2, 501));
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(abortedSeqs, [1], "early incomplete burst frame seq=1 must be preempted immediately");
  assert.equal(runner.preemptedInFlight, 1);

  // seq=3 arrives 3ms after seq=2 started -> consecutiveBurstPreemptions cap (1) prevents livelock!
  clock += 3;
  runner.enqueue(mkBurstSnap(3, 501));
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(abortedSeqs, [1], "seq=2 must NOT be preempted so continuous micro-bursts never livelock");
  resolvers.get(2)?.();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(completedSeqs, [2]);

  // Once seq=2 completes normally, seq=3 drains; advancing targetBlock to 502 preempts seq=3 immediately!
  assert.equal(startedSeqs.includes(3), true);
  clock += 40;
  headRef = { ...SAMPLE_HEAD, number: 501 };
  runner.enqueue(mkBurstSnap(4, 502));
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(abortedSeqs, [1, 3], "next-block snapshot must immediately preempt stale-block in-flight frame");
  resolvers.get(4)?.();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(completedSeqs, [2, 4]);
});
