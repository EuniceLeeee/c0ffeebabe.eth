import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { RuntimeAmountProgram, runtimeProgramScript } from "../../adapters/runtime-amount-program.js";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import type { EffectiveMidRow } from "../blockscan-effective-mid.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";
import {
  DEFAULT_BUILDER_ENDPOINTS,
  DEFAULT_STATE_STREAM_BUILDER_NAMES,
} from "../../submitter.js";
import { BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import type { BackrunBlockHeader } from "../backrun/types.js";
import { VictimOverlayEvaluator, type BackrunEvaluatedWave, type BackrunRouteCompiler } from "../backrun/victim-evaluator.js";
import {
  assertStateStreamBundleRevertSafe,
  BuilderBundleExecutor,
  buildSafeBuilderBundlePayload,
  buildSafeStateStreamBundlePayload,
  resolveConfiguredBuilderEndpoints,
} from "../execution/builder-bundle-channel.js";
import {
  BuilderStateStreamSource,
  DEFAULT_BUILDER_STATE_STREAM_URL,
  normalizeStreamTimestampMs,
  type BuilderStateStreamSnapshot,
} from "../orderflow/builder-state-stream-source.js";
import type { TokenEdge } from "../planner/token-graph.js";
import {
  LatestWinsStateStreamRunner,
  parseBuilderStateStreamTriggerEnv,
} from "../runtime/builder-state-stream-trigger.js";
import { parseBackrunTriggerConfig } from "../runtime/public-mempool-backrun-trigger.js";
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
  timestamp: 1_796_985_000,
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
    runtimeImg,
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

    // P0: 2ms concurrent calls with diffA vs diffB MUST split into 2 separate RPC envelopes (never cross-talk!)
    const [a1, a2, b1, b2] = await Promise.all([
      sim.simulate(flowPlan, { source, header, captureAmountEvidence: true, extraStateDiffOverrides: diffA, signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 }),
      sim.simulate(flowPlan, { source, header, captureAmountEvidence: true, extraStateDiffOverrides: diffA, signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 }),
      sim.simulate(flowPlan, { source, header, captureAmountEvidence: true, extraStateDiffOverrides: diffB, signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 }),
      sim.simulate(flowPlan, { source, header, captureAmountEvidence: true, extraStateDiffOverrides: diffB, signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 }),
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
    onWave: async (w) => {
      wavesOut.push(w);
    },
  });

  const mkSnap = (seq: number): BuilderStateStreamSnapshot => ({ ...snap2, seq });
  runner.enqueue(mkSnap(1));
  runner.enqueue(mkSnap(2));
  runner.enqueue(mkSnap(3));
  runner.enqueue(mkSnap(4));
  releaseFirst();
  await new Promise((r) => setTimeout(r, 30));

  assert.deepEqual(evaluatedSeqs, [1, 4], "intermediate frames 2 & 3 must be dropped under Latest-Wins");
  assert.equal(runner.coalescedReplaced, 2);
  assert.equal(wavesOut.length, 2);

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
    const liveOk = await liveExec.submitStateStreamWave({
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
    });
    assert.equal(liveOk.accepted, true);
    assert.equal(sent.length, 5);
    for (const req of sent) {
      assert.equal(req.body.method, "eth_sendBundle");
      const bundleParam = req.body.params[0]!;
      assert.equal((bundleParam.txs as string[]).length, 1);
      assert.equal("revertingTxHashes" in bundleParam, false);
      assert.equal(bundleParam.replacementUuid, "state-stream:bombora:200");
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
  });
  assert.deepEqual(parseBackrunTriggerConfig("builder-state-stream"), {
    mode: "builder-state-stream",
    mevBlocker: false,
    publicMempool: false,
    builderStateStream: true,
  });
  assert.deepEqual(parseBackrunTriggerConfig("builder-state-stream,mev-blocker"), {
    mode: "mev-blocker,builder-state-stream",
    mevBlocker: true,
    publicMempool: false,
    builderStateStream: true,
  });
  assert.deepEqual(parseBackrunTriggerConfig("public-mempool,builder-state-stream,mev-blocker"), {
    mode: "mev-blocker,public-mempool,builder-state-stream",
    mevBlocker: true,
    publicMempool: true,
    builderStateStream: true,
  });
  assert.throws(() => parseBackrunTriggerConfig("builder-state-stream,builder-state-stream"), /duplicate/);
  assert.throws(() => parseBackrunTriggerConfig("ofa"), /SEARCHER_BACKRUN_TRIGGER/);

  const defaults = parseBuilderStateStreamTriggerEnv({ env: {} });
  assert.equal(defaults.wsUrl, DEFAULT_BUILDER_STATE_STREAM_URL);
  assert.equal(defaults.liveRequested, false);
  assert.equal(defaults.evalTimeoutMs, 180);
  assert.equal(defaults.venueTtlMs, 24_000);
  assert.deepEqual(
    defaults.builders.map((b) => b.name),
    ["bombora", "titan", "buildernet", "quasar", "eureka"],
  );
  assert.equal(
    parseBuilderStateStreamTriggerEnv({ env: { SEARCHER_BUILDER_STATE_STREAM_LIVE: "1" } }).liveRequested,
    true,
  );
});
