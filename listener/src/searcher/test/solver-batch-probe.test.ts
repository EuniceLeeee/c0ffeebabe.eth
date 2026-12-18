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
import { loadBotVmRuntimeCode, loadBotVmV3RuntimeCode } from "../../shared/executor/botvm-executor.js";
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
  decodeSolverBatchReturnData,
  encodeSolverBatchCalldata,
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
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
});
