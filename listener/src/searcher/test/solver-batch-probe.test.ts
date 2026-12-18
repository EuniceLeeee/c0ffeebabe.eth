import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import { keccak256 } from "ethers";
import { erc20TransferAdapter } from "../../adapters/erc20.js";
import { register } from "../../adapters/registry.js";
import { RuntimeAmountProgram, runtimeAmountFlowAdapter } from "../../adapters/runtime-amount-program.js";
import { compilePlan } from "../../shared/compiler/compiler.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import {
  buildExecuteCalldata,
  loadBotVmRuntimeCode,
  loadBotVmV3RuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import { encodeCall } from "../../shared/compiler/encoder.js";
import { selectRefinementBatch } from "../simulator/sim-amount-search.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { ResolvedPlan } from "../solver/solver.js";
import { directRevertedRuntimeHop, HOP_DIAGNOSTIC_SLOT } from "../simulator/direct-revert-hop.js";
import {
  buildEthSimulateV1ExecutionInput,
  ethSimulateV1AmountFeeBasis,
  EthSimulateV1Simulator,
} from "../simulator/eth-simulate-v1.js";
import {
  buildSolverBatchItem,
  buildSolverBatchOwnerCode,
  buildSolverParametricItem,
  decodeSolverBatchReturnData,
  decodeSolverParametricBatchReturnData,
  encodeSolverBatchCalldata,
  encodeSolverParametricBatchCalldata,
  SOLVER_BATCH_ITEM_GAS_CAP,
} from "../simulator/solver-batch-probe.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";

const addr = (c: string) => "0x" + c.repeat(40);
const hash = (c: string) => "0x" + c.repeat(64);
const word = (n: bigint) => "0x" + n.toString(16).padStart(64, "0");
const hex = (n: bigint | number) => "0x" + n.toString(16);
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

register(erc20TransferAdapter);
register(runtimeAmountFlowAdapter);

test("SolverBatchProbe decodes full uint256 balances and keeps revert bytes inside their own frame", () => {
  const words = (...values: bigint[]) => values.map(v => word(v).slice(2)).join("");
  const balance = (1n << 255n) + 17n;
  const payload = word(2n) +
    words(195n, 0xba7c1001n, 0n, SOLVER_BATCH_ITEM_GAS_CAP, balance, 0n, 3n) + "00ff01" +
    words(192n, 0xba7c1001n, 1n, 180_000n, balance, balance + 3n, 0n);
  const [failed, success] = decodeSolverBatchReturnData(payload, 2);
  assert.equal(failed!.returnData, "0x00ff01");
  assert.equal(failed!.nearGasCap, true);
  assert.equal(success!.preBalance, balance);
  assert.equal(success!.postBalance, balance + 3n);
  assert.throws(() => decodeSolverBatchReturnData(payload.slice(0, -2), 2), /truncated/);
  assert.throws(() => decodeSolverBatchReturnData(payload.replace(words(195n), words(194n)), 2), /revert payload/);
});

test("SolverBatchProbe executes isolated child-frame BotVM trials in one eth_simulateV1 with exact profit, rollback, and hop attribution", async () => {
  const child = spawn(
    "anvil",
    [
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--accounts",
      "0",
      "--no-mining",
      "--hardfork",
      "cancun",
      "--gas-limit",
      "60000000",
      "--base-fee",
      "1000000000",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  let spawnError: Error | undefined;
  child.stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    output += String(chunk);
  });
  child.on("error", (err) => {
    spawnError = err;
  });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));

  try {
    const deadline = Date.now() + 5_000;
    while (!/Listening on 127\.0\.0\.1:\d+/.test(output)) {
      if (spawnError) throw spawnError;
      assert(child.exitCode === null && Date.now() < deadline, "local Anvil failed to start");
      await delay(10);
    }
    const endpoint = `http://${output.match(/Listening on (127\.0\.0\.1:\d+)/)![1]}`;
    const rpc = async (method: string, params: unknown[]): Promise<any> => {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(5_000),
      });
      const body = (await response.json()) as { result?: unknown; error?: unknown };
      assert.equal(body.error, undefined, `local EVM ${method} failed: ${JSON.stringify(body.error)}`);
      return body.result;
    };

    const owner = addr("1");
    const executor = addr("2");
    const token = addr("3");
    const failingPool = addr("7");
    const otherToken = addr("8");
    const brokenToken = addr("9");
    const loadedRuntime = loadBotVmRuntimeCode(owner);

    // Token contract:
    // - balanceOf(address) (0x70a08231): returns slot[0]
    // - transfer(address,uint256) (any other selector): adds arg2 (calldataload(0x24)) to slot[0] and returns true!
    const buildTokenCode = () => {
      const balanceBody = "60005460005260206000f3";
      const transferBody = "60005460243501600055600160005260206000f3";
      const branch = "60003560e01c6370a0823114";
      const dest = branch.length / 2 + 3 + transferBody.length / 2;
      return `0x${branch}60${dest.toString(16).padStart(2, "0")}57${transferBody}5b${balanceBody}`;
    };

    await rpc("anvil_setCode", [executor, loadedRuntime.code]);
    await rpc("anvil_setCode", [token, buildTokenCode()]);
    await rpc("anvil_setStorageAt", [token, word(0n), word(1000n)]);
    await rpc("anvil_setCode", [otherToken, buildTokenCode()]);
    await rpc("anvil_setCode", [failingPool, "0x60006000fd"]);
    // Broken token returns 0 bytes on balanceOf
    await rpc("anvil_setCode", [brokenToken, "0x60006000f3"]);

    const block = await rpc("eth_getBlockByNumber", ["latest", false]);
    const localHeader: BlockScanObservedHeader = {
      number: Number(BigInt(block.number)),
      hash: block.hash,
      parentHash: block.parentHash,
      timestamp: Number(BigInt(block.timestamp)),
      baseFeePerGas: BigInt(block.baseFeePerGas),
      gasUsed: BigInt(block.gasUsed),
      gasLimit: BigInt(block.gasLimit),
      transactionHashes: [],
    };
    const localSource = { number: localHeader.number, hash: localHeader.hash, generation: 1 };
    const diagKey = hash("d");

    // Trial 0: adds +25 profit
    const planProfit25: ResolvedPlan = {
      root: {
        adapterId: "erc20-transfer",
        target: token,
        tokenIn: token,
        tokenOut: token,
        amount: 25n,
        params: { to: owner },
        children: [],
      },
      flashAmount: 100n,
      profitToken: token,
      templateName: "profit-25",
      netProfit: 0n,
    };

    // Trial 1: adds +90 profit (verifies Trial 0's +25 storage write was 100% rolled back!)
    const planProfit90: ResolvedPlan = {
      ...planProfit25,
      root: { ...planProfit25.root, amount: 90n },
      flashAmount: 200n,
    };

    // Trial 2: reverts on hop 0 with authenticated HOP_DIAGNOSTIC_SLOT
    const failedEdge: TokenEdge = {
      target: failingPool,
      tokenIn: token,
      tokenOut: otherToken,
      adapterId: "univ2-swap",
      slotKind: "swap",
      edgeKind: "swap",
      leavesStandingPosition: false,
    };
    const failedEdges = [failedEdge, { ...failedEdge, tokenIn: otherToken, tokenOut: token }];
    const planRevertHop0: ResolvedPlan = {
      flashAmount: 100n,
      profitToken: token,
      templateName: "revert-hop-0",
      netProfit: 0n,
      root: {
        adapterId: "runtime-amount-flow",
        target: executor,
        tokenIn: token,
        tokenOut: token,
        amount: 100n,
        params: {
          minimumReturn: 100n,
          legs: JSON.stringify(
            failedEdges.map((edge) => ({
              tokenIn: edge.tokenIn,
              tokenOut: edge.tokenOut,
              program: bytesToHex(new RuntimeAmountProgram().call(failingPool, "0x12345678").bytes()),
            })),
          ),
        },
        children: [],
      },
    };

    // Trial 3: broken observer token -> status "observer-failed" without breaking Trial 4!
    const planBrokenObserver: ResolvedPlan = {
      ...planProfit25,
      profitToken: brokenToken,
    };

    // Trial 4: adds +7 profit right after broken observer & revert
    const planProfit7: ResolvedPlan = {
      ...planProfit25,
      root: { ...planProfit25.root, amount: 7n },
      flashAmount: 50n,
    };

    const plans = [planProfit25, planProfit90, planRevertHop0, planBrokenObserver, planProfit7];
    const inputs = plans.map((p) =>
      buildEthSimulateV1ExecutionInput({
        source: localSource,
        header: localHeader,
        executor,
        owner,
        profitToken: p.profitToken,
        scriptHex: bytesToHex(compilePlan(p.root, executor)),
        chainExecutorRuntimeCode: loadedRuntime,
        diagnosticKey: diagKey,
      }),
    );
    const batchItems = inputs.map((inp) => {
      const item = buildSolverBatchItem(inp.profitToken, inp.calldata);
      assert(item !== null);
      return item;
    });

    const baseBlock = inputs[0]!.simulateParams[0].blockStateCalls[0];
    const batchParams = [
      {
        ...inputs[0]!.simulateParams[0],
        blockStateCalls: [
          {
            ...baseBlock,
            stateOverrides: {
              [owner]: {
                balance: hex(10_000n * 10n ** 18n),
                code: buildSolverBatchOwnerCode(executor),
              },
              [executor]: {
                stateDiff: { [HOP_DIAGNOSTIC_SLOT]: diagKey },
              },
            },
            calls: [
              {
                from: owner,
                to: owner,
                data: encodeSolverBatchCalldata(batchItems, SOLVER_BATCH_ITEM_GAS_CAP),
                value: "0x0",
                gas: hex(0x1000000n),
                gasPrice: baseBlock.blockOverrides.baseFeePerGas,
              },
            ],
          },
        ],
      },
      inputs[0]!.simulateParams[1],
    ];

    const simRes = await rpc("eth_simulateV1", batchParams);
    assert.equal(simRes[0].calls.length, 1);
    assert.equal(simRes[0].calls[0].status, "0x1");

    const decoded = decodeSolverBatchReturnData(
      simRes[0].calls[0].returnData,
      batchItems.length,
      SOLVER_BATCH_ITEM_GAS_CAP,
    );
    assert.equal(decoded.length, 5);

    // Trial 0: pre=1000, post=1025 => grossProfit = 25
    assert.equal(decoded[0]!.status, "success");
    assert.equal(decoded[0]!.preBalance, 1000n);
    assert.equal(decoded[0]!.postBalance, 1025n);
    assert.equal(decoded[0]!.postBalance - decoded[0]!.preBalance, 25n);
    assert(decoded[0]!.gasUsed > 0n);

    // Trial 1: pre MUST still be 1000 (rollback worked!), post=1090 => grossProfit = 90
    assert.equal(decoded[1]!.status, "success");
    assert.equal(decoded[1]!.preBalance, 1000n);
    assert.equal(decoded[1]!.postBalance, 1090n);
    assert.equal(decoded[1]!.postBalance - decoded[1]!.preBalance, 90n);

    // Trial 2: reverted on hop 0 with authenticated RuntimeHopFailed proof!
    assert.equal(decoded[2]!.status, "revert");
    assert.equal(decoded[2]!.preBalance, 1000n);
    assert.equal(decoded[2]!.nearGasCap, false);
    const hop = directRevertedRuntimeHop(planRevertHop0, failedEdges, {
      executionInput: inputs[2]!,
      returnData: decoded[2]!.returnData,
      errorData: decoded[2]!.returnData,
      gasUsed: decoded[2]!.gasUsed.toString(),
    });
    assert.deepEqual(
      hop ? { hopIndex: hop.hopIndex, callTarget: hop.callTarget } : null,
      { hopIndex: 0, callTarget: failingPool },
    );

    // Trial 3: broken observer flagged for standalone fallback without breaking batch
    assert.equal(decoded[3]!.status, "observer-failed");

    // Trial 4: pre=1000, post=1007 => grossProfit = 7
    assert.equal(decoded[4]!.status, "success");
    assert.equal(decoded[4]!.preBalance, 1000n);
    assert.equal(decoded[4]!.postBalance, 1007n);

    // Verify zero chain state mutation
    assert.equal(await rpc("eth_getStorageAt", [token, word(0n), "latest"]), word(1000n));

    // End-to-end EthSimulateV1Simulator({ solverBatchProbe: true }) coalescing check
    let wireSimCalls = 0;
    const relay = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (payload.method === "eth_simulateV1") wireSimCalls++;
      const upstream = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = (await upstream.json()) as any;
      // Normalize Anvil 1.7.1's 0x0 parentHash on eth_simulateV1 to the pinned blockHash
      if (payload.method === "eth_simulateV1" && Array.isArray(body?.result) && body.result[0]) {
        body.result[0].parentHash = payload.params[1].blockHash;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
    try {
      const relayAddr = relay.address();
      assert(relayAddr && typeof relayAddr === "object");
      const relayUrl = `http://127.0.0.1:${relayAddr.port}`;
      const sim = new EthSimulateV1Simulator(
        relayUrl,
        executor,
        owner,
        undefined,
        false,
        loadBotVmV3RuntimeCode(owner),
        { solverBatchProbe: true },
      );
      const makeCtx = () => ({
        source: localSource,
        header: localHeader,
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
        captureAmountEvidence: true,
      });

      // 4 concurrent coarse-grid/multi-route trials -> coalesced into 1 single eth_simulateV1 RPC!
      const [r0, r1, r2, r4] = await Promise.all([
        sim.simulate(planProfit25, makeCtx()),
        sim.simulate(planProfit90, makeCtx()),
        sim.simulate(planRevertHop0, makeCtx()),
        sim.simulate(planProfit7, makeCtx()),
      ]);
      assert.equal(wireSimCalls, 1, "4 concurrent Solver trials must coalesce into 1 eth_simulateV1 RPC");
      assert.equal(r0.success, true);
      assert.equal(r0.netProfit, 25n);
      assert.equal(r1.success, true);
      assert.equal(r1.netProfit, 90n);
      assert.equal(r4.success, true);
      assert.equal(r4.netProfit, 7n);
      assert.equal(r2.success, false);
      assert.equal(r2.failure?.code, "TRANSACTION_REVERTED");
      assert(r2.revertEvidence);
      assert.deepEqual(
        directRevertedRuntimeHop(planRevertHop0, failedEdges, r2.revertEvidence)?.hopIndex ?? null,
        0,
      );

      // Fee basis is preserved from the checked batch block, while S5 reuse returns null so finalists get exact standalone gas
      const winner90 = { ...planProfit90, netProfit: r1.netProfit };
      assert(ethSimulateV1AmountFeeBasis(r1, localSource) !== null);
      assert.equal(sim.reuseAmountSimulation(winner90, makeCtx(), r1), null);

      // Single-trial call still takes standalone path and populates full S5 reuse
      const singleRes = await sim.simulate(planProfit25, makeCtx());
      assert.equal(wireSimCalls, 2);
      const winner25 = { ...planProfit25, netProfit: singleRes.netProfit };
      assert.equal(sim.reuseAmountSimulation(winner25, makeCtx(), singleRes)?.netProfit, 25n);
    } finally {
      relay.closeAllConnections();
      await new Promise<void>((r) => relay.close(() => r()));
    }

    // -------------------------------------------------------------------------
    // Parametric 1-RTT Coarse + 4-Point Parabolic Fine Search (`0xba7c2000`)
    // Verifies 4/4 exact probe parity against `selectRefinementBatch` across:
    //   A. 3-point interior parabola (off-grid peak at 180,000)
    //   B. 2-point zero-anchored AMM parabola (off-grid peak at 45,000)
    //   C. 1-point positive wide AMM bracket (off-grid peak at 22,500 = 0.0225x)
    //   D. 0-positive early exit (6 coarse + 0 fine = 6 trialsRun)
    // All 4 candidate cycles packed into 1 single eth_simulateV1 RPC!
    // -------------------------------------------------------------------------
    // Concave quadratic mock pool+token:
    // - `0x70a08231` balanceOf(address): returns slot[0]
    // - any other selector(uint256 x): reads P = slot[1]; if x < 2*P, adds x*(2*P - x)/1000 to slot[0], else reverts!
    const buildQuadraticTokenCode = (): string => {
      // calldata[0..4] == 0x70a08231 -> JUMPI balance
      // x = calldataload(0x04); twoP = sload(1) * 2; if !(x < twoP) revert;
      // prof = (x * (twoP - x)) / 1000; sstore(0, sload(0) + prof); return 1;
      // Byte-counted assembly:
      // 00: 5f 35 60 e0 1c 63 70a08231 14 60 32 57   (14B: 0..13)
      // 14: 60 04 35                                 (3B:  14..16) -> [x]
      // 17: 60 01 54 60 02 02                        (6B:  17..22) -> [twoP, x]
      // 23: 81 81 11 60 21 57 5f 5f fd               (9B:  23..31) -> if twoP > x jump 0x21 (33), else revert! (Wait: 0..31 is 32B, so JUMPDEST is at 32 = 0x20!)
      const hexOps =
        "5f3560e01c6370a0823114603357" + // 0..13 (14B) -> jump to 0x33 (51) for balanceOf
        "600435" +                        // 14..16 (3B): [x]
        "600154600202" +                  // 17..22 (6B): [twoP, x]
        "8181116020575f5ffd" +            // 23..31 (9B): dup2(x), dup2(twoP), GT(twoP > x) -> jump 0x20 (32)
        "5b" +                            // 32 (0x20): [twoP, x]
        "819003" +                        // 33..35 (3B): dup2(x), swap1 -> [twoP, x, x] -> sub -> [twoP - x, x]
        "026103e89004" +                  // 36..41 (6B): mul -> [x*(twoP-x)], push2 1000, swap1, div -> [prof]
        "5f54015f55" +                    // 42..46 (5B): sstore(0, sload(0) + prof)
        "60015f5260205ff3" +              // 47..54? Wait: 47+8=55! Let's fix balanceOf dest to 0x37 (55)!
        "5b5f545f5260205ff3";             // 55..63 (9B): balanceOf
      return "0x" + hexOps.replace("603357", "603757");
    };

    const quadCode = buildQuadraticTokenCode();
    const tok3Pt = addr("a");
    const tok2Pt = addr("b");
    const tok1Pt = addr("c");
    const tok0Pt = addr("d");
    const initBal = 1_000_000_000n;
    const coarseGrid = [10_000n, 60_000n, 350_000n, 2_000_000n, 11_000_000n, 64_000_000n];
    const maxFlash = 64_000_000n;

    for (const [tAddr, peak] of [
      [tok3Pt, 180_000n],
      [tok2Pt, 45_000n],
      [tok1Pt, 22_500n],
      [tok0Pt, 2_000n],
    ] as const) {
      await rpc("anvil_setCode", [tAddr, quadCode]);
      await rpc("anvil_setStorageAt", [tAddr, word(0n), word(initBal)]);
      await rpc("anvil_setStorageAt", [tAddr, word(1n), word(peak)]);
    }

    const buildTemplateForToken = (tAddr: string) => {
      // BotVM 0x00 CALL to `tAddr` with payload `[0x11111111:4][uint256(0):32]`
      const payload = Buffer.alloc(36, 0);
      payload.writeUInt32BE(0x11111111, 0);
      const script = encodeCall(tAddr, payload);
      const cd = buildExecuteCalldata(script);
      // Locate the trailing 32-byte zero argument inside `buildExecuteCalldata(script)` -> patchOffset16 is last16 bytes of that word
      const cdBytes = Buffer.from(cd.slice(2), "hex");
      const selIdx = cdBytes.indexOf(Buffer.from("11111111", "hex"));
      assert(selIdx >= 0);
      const patchOffset16 = selIdx + 4 + 16;
      const item = buildSolverParametricItem({
        profitToken: tAddr,
        maxAmountIn: maxFlash,
        patchOffsets16: [patchOffset16],
        coarseAmounts: coarseGrid,
        fineCount: 4,
        templateCalldataHex: cd,
      });
      assert(item !== null);
      return item;
    };

    const paramItems = [tok3Pt, tok2Pt, tok1Pt, tok0Pt].map(buildTemplateForToken);
    const paramSimRes = await rpc("eth_simulateV1", [
      {
        ...inputs[0]!.simulateParams[0],
        blockStateCalls: [
          {
            ...baseBlock,
            stateOverrides: {
              [owner]: {
                balance: hex(10_000n * 10n ** 18n),
                code: buildSolverBatchOwnerCode(executor),
              },
            },
            calls: [
              {
                from: owner,
                to: owner,
                data: encodeSolverParametricBatchCalldata(paramItems, SOLVER_BATCH_ITEM_GAS_CAP),
                value: "0x0",
                gas: hex(0x1000000n),
                gasPrice: baseBlock.blockOverrides.baseFeePerGas,
              },
            ],
          },
        ],
      },
      inputs[0]!.simulateParams[1],
    ]);
    assert.equal(paramSimRes[0].calls[0].status, "0x1");
    const paramDecoded = decodeSolverParametricBatchReturnData(
      paramSimRes[0].calls[0].returnData,
      paramItems.length,
    );
    assert.equal(paramDecoded.length, 4);

    const expectedProbesForPeak = (peak: bigint) => {
      const prof = (x: bigint) => (x < 2n * peak ? (x * (2n * peak - x)) / 1000n : 0n);
      const samples = coarseGrid.map((amount) => ({ amount, profit: prof(amount) }));
      let bestIdx = 0;
      let bestP = 0n;
      for (let i = 0; i < samples.length; i++) {
        if (samples[i]!.profit > bestP) {
          bestP = samples[i]!.profit;
          bestIdx = i;
        }
      }
      const curBest = coarseGrid[bestIdx]!;
      const curLo = bestIdx > 0 ? coarseGrid[bestIdx - 1]! : curBest / 3n;
      const rawHi = bestIdx + 1 < coarseGrid.length ? coarseGrid[bestIdx + 1]! : curBest * 3n;
      const curHi = rawHi > maxFlash ? maxFlash : rawHi;
      return selectRefinementBatch({
        curLo,
        curHi,
        curBest,
        count: 4,
        evaluated: new Set(coarseGrid),
        samples,
      }).points;
    };

    // A: 3-point interior parabola -> 4/4 probe parity & vertex 179,999 (~180,000, +80% over coarse 18M -> 32.4M)!
    const probes180 = expectedProbesForPeak(180_000n);
    assert.equal(paramDecoded[0]!.status, "success");
    assert.equal(paramDecoded[0]!.trialsRun, 10);
    assert.deepEqual(paramDecoded[0]!.fineProbes, probes180);
    assert.equal(paramDecoded[0]!.bestAmount, probes180[0]!);
    assert.equal(paramDecoded[0]!.postBalance - paramDecoded[0]!.preBalance, 32_399_999n);

    // B: 2-point zero-anchored AMM parabola -> 4/4 probe parity & vertex 44,999 (~45,000)!
    const probes45 = expectedProbesForPeak(45_000n);
    assert.equal(paramDecoded[1]!.status, "success");
    assert.equal(paramDecoded[1]!.trialsRun, 10);
    assert.deepEqual(paramDecoded[1]!.fineProbes, probes45);
    assert.equal(paramDecoded[1]!.bestAmount, probes45[0]!);
    assert.equal(paramDecoded[1]!.postBalance - paramDecoded[1]!.preBalance, 2_024_999n);

    // C: 1-point positive wide AMM bracket -> 4/4 probe parity & off-grid peak 22,500 discovered!
    assert.equal(paramDecoded[2]!.status, "success");
    assert.equal(paramDecoded[2]!.trialsRun, 10);
    assert.deepEqual(paramDecoded[2]!.fineProbes, expectedProbesForPeak(22_500n));
    assert.equal(paramDecoded[2]!.bestAmount, 22_500n);
    assert.equal(paramDecoded[2]!.postBalance - paramDecoded[2]!.preBalance, 506_250n);

    // D: 0-positive coarse points -> early exit after 6 coarse trials (0 fine probes wasted!)
    assert.equal(paramDecoded[3]!.status, "revert");
    assert.equal(paramDecoded[3]!.trialsRun, 6);
    assert.deepEqual(paramDecoded[3]!.fineProbes, []);
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
});
