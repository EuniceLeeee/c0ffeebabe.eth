import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fetchOptionalTxReceipt,
  resolveShadowVictimWinner,
  triageCompetitorTx,
  type BlockRpcCache,
} from "../competitor-triage.js";

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const addr = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;
const txHash = (n: number): string => `0x${n.toString(16).padStart(64, "0")}`;
const padTopicAddr = (a: string): string => `0x000000000000000000000000${a.slice(2).toLowerCase()}`;
const wordHex = (n: bigint): string => `0x${n.toString(16).padStart(64, "0")}`;

function buildSyntheticSilentPropAmmBlock(totalPriorTxs = 40) {
  const blockNumber = 26_627_420;
  const blockHex = `0x${blockNumber.toString(16)}`;
  const blockHash = "0x" + "aa".repeat(32);
  const miner = addr(0xc01b);
  const maker0 = addr(0xfeed00);
  const maker1 = addr(0xfeed01);
  const oracleAddr = "0xda7afeed00000000000000000000000000000000";
  const compEoa = addr(0xb07e0a);
  const compBot = addr(0xb07c0de);
  const propPool = addr(0x990801);
  const dexPool = addr(0x022c01);
  const sharedProxySlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
  const sharedImplVal = wordHex(0x1111n);
  const quoteSlot0 = wordHex(0xa001n);
  const quoteSlot1 = wordHex(0xa002n);

  const transactions: any[] = [];
  const receipts: any[] = [];
  const prestateEntries: any[] = [];

  for (let i = 0; i < totalPriorTxs; i++) {
    const h = txHash(0x1000 + i);
    const sender = i === 0 ? maker0 : i === 1 ? maker1 : addr(0x5000 + i);
    const to = i <= 1 ? oracleAddr : addr(0x6000 + i);
    transactions.push({
      hash: h,
      from: sender,
      to,
      gas: "0x7a120",
      value: "0x0",
      input: i <= 1 ? "0xda7afeed0001" : "0x12345678",
      transactionIndex: `0x${i.toString(16)}`,
    });
    receipts.push({
      transactionHash: h,
      transactionIndex: `0x${i.toString(16)}`,
      blockNumber: blockHex,
      blockHash,
      from: sender,
      to,
      status: "0x1",
      gasUsed: "0x8000",
      effectiveGasPrice: "0x3b9aca00",
      logs: [], // 0 logs on maker feed txs AND noisy unrelated txs!
    });

    if (i === 0) {
      // tx_0 mutates quoteSlot0 from 0x0 -> 0x100 (and reads sharedProxySlot without changing it)
      prestateEntries.push({
        txHash: h,
        result: {
          [oracleAddr]: {
            storage: {
              [sharedProxySlot]: sharedImplVal,
              [quoteSlot0]: wordHex(0n),
            },
          },
        },
      });
    } else if (i === 1) {
      // tx_1 mutates quoteSlot1 from 0x0 -> 0x200 (and reads sharedProxySlot without changing it)
      prestateEntries.push({
        txHash: h,
        result: {
          [oracleAddr]: {
            storage: {
              [sharedProxySlot]: sharedImplVal,
              [quoteSlot1]: wordHex(0n),
            },
          },
        },
      });
    } else {
      // Noisy unrelated txs ALL read sharedProxySlot (same pre-value!) + write unrelated slots
      prestateEntries.push({
        txHash: h,
        result: {
          [oracleAddr]: {
            storage: {
              [sharedProxySlot]: sharedImplVal,
            },
          },
          [to]: {
            storage: {
              [wordHex(BigInt(i))]: wordHex(1n),
            },
          },
        },
      });
    }
  }

  // Competitor arb tx at index `totalPriorTxs`: reads quoteSlot0 (now 0x100), quoteSlot1 (now 0x200), and sharedProxySlot (unchanged!)
  const compIdx = totalPriorTxs;
  const compHash = txHash(0x9999);
  const compLogs = [
    {
      address: WETH,
      topics: [TRANSFER_TOPIC, padTopicAddr(compBot), padTopicAddr(propPool)],
      data: wordHex(1_000_000_000_000_000_000n),
    },
    {
      address: WETH,
      topics: [TRANSFER_TOPIC, padTopicAddr(dexPool), padTopicAddr(compBot)],
      data: wordHex(1_050_000_000_000_000_000n),
    },
  ];
  transactions.push({
    hash: compHash,
    from: compEoa,
    to: compBot,
    gas: "0xf4240",
    value: "0x0",
    input: "0xdeadbeef",
    transactionIndex: `0x${compIdx.toString(16)}`,
  });
  receipts.push({
    transactionHash: compHash,
    transactionIndex: `0x${compIdx.toString(16)}`,
    blockNumber: blockHex,
    blockHash,
    from: compEoa,
    to: compBot,
    status: "0x1",
    gasUsed: "0x30d40",
    effectiveGasPrice: "0x3b9aca00",
    logs: compLogs,
  });
  prestateEntries.push({
    txHash: compHash,
    result: {
      [oracleAddr]: {
        storage: {
          [sharedProxySlot]: sharedImplVal,
          [quoteSlot0]: wordHex(0x100n),
          [quoteSlot1]: wordHex(0x200n),
        },
      },
    },
  });

  const block = {
    number: blockHex,
    hash: blockHash,
    parentHash: "0x" + "99".repeat(32),
    timestamp: "0x67000000",
    baseFeePerGas: "0x3b9aca00",
    mixHash: "0x" + "55".repeat(32),
    miner,
    transactions,
  };

  const parityTrace = [
    {
      type: "call",
      traceAddress: [],
      action: { callType: "call", from: compEoa, to: compBot, input: "0xdeadbeef", value: "0x0", gas: "0xf4240" },
      result: { gasUsed: "0x30d40", output: "0x" },
    },
  ];

  return {
    blockNumber,
    block,
    receipts,
    prestateEntries,
    compHash,
    compIdx,
    compLogs,
    maker0,
    maker1,
    oracleAddr,
    parityTrace,
  };
}

test("triageCompetitorTx resolves silent 0-log PropAMM maker feeds in O(1) via prestate write-read intersection and skips eth_getTransactionReceipt on cached block", async () => {
  const fixture = buildSyntheticSilentPropAmmBlock(40);
  const blockCache: BlockRpcCache = new Map([
    [fixture.blockNumber, Object.freeze({ block: fixture.block, receipts: fixture.receipts })],
  ]);

  let singleReceiptRpcCalls = 0;
  let prestateBlockRpcCalls = 0;
  const simCallBatches: number[] = [];

  const rec = await triageCompetitorTx({
    rpcUrl: "http://127.0.0.1:1",
    txHash: fixture.compHash,
    blockCache,
    rpcCall: async (method, params) => {
      if (method === "eth_getTransactionReceipt") {
        singleReceiptRpcCalls++;
        throw new Error("eth_getTransactionReceipt must not be called when blockCache holds block receipts");
      }
      if (method === "trace_transaction") {
        return fixture.parityTrace;
      }
      if (method === "debug_traceBlockByNumber") {
        prestateBlockRpcCalls++;
        assert.deepEqual(params[1], { tracer: "prestateTracer", tracerConfig: { diffMode: false } });
        return fixture.prestateEntries;
      }
      if (method === "eth_simulateV1") {
        const calls: any[] = (params[0] as any)?.blockStateCalls?.[0]?.calls ?? [];
        simCallBatches.push(calls.length);
        const hasFeed0 = calls.some(
          (c) => String(c.from).toLowerCase() === fixture.maker0 && String(c.to).toLowerCase() === fixture.oracleAddr,
        );
        const hasFeed1 = calls.some(
          (c) => String(c.from).toLowerCase() === fixture.maker1 && String(c.to).toLowerCase() === fixture.oracleAddr,
        );
        const results = calls.map((_, idx) => {
          const isComp = idx === calls.length - 1;
          if (!isComp) return { status: "0x1", logs: [] };
          return hasFeed0 && hasFeed1
            ? { status: "0x1", logs: fixture.compLogs }
            : { status: "0x0", logs: [] };
        });
        return [{ calls: results }];
      }
      throw new Error(`unexpected RPC method: ${method}`);
    },
  });

  assert.equal(singleReceiptRpcCalls, 0, "must reuse receipt from blockCache without eth_getTransactionReceipt");
  assert.equal(prestateBlockRpcCalls, 1, "must fetch block prestate trace once");
  assert.equal(rec.strategyKind, "BACKRUN");
  assert.equal(rec.causalMethod, "prestate-write-intersection");
  assert.equal(rec.prefixMode, "sparse-transitive");
  assert.deepEqual(rec.prefixTxIndices, [0, 1], "must ignore 38 noisy shared-SLOAD txs and pick exact [0, 1] feed slice");
  assert.equal(rec.victimTxIndex, 1);
  assert.ok(
    Math.max(...simCallBatches) <= 3,
    `expected sparse 3-call simulation [tx_0, tx_1, compTx] instead of 41-tx full-prefix binary search, got batches=${JSON.stringify(simCallBatches)}`,
  );
});

test("triageCompetitorTx falls back cleanly to prefix-binary-search when block trace RPC is unsupported", async () => {
  const fixture = buildSyntheticSilentPropAmmBlock(12);
  const blockCache: BlockRpcCache = new Map([
    [fixture.blockNumber, Object.freeze({ block: fixture.block, receipts: fixture.receipts })],
  ]);

  const rec = await triageCompetitorTx({
    rpcUrl: "http://127.0.0.1:1",
    txHash: fixture.compHash,
    blockCache,
    rpcCall: async (method, params) => {
      if (method === "trace_transaction") return fixture.parityTrace;
      if (method === "debug_traceBlockByNumber" || method === "trace_replayBlockTransactions") {
        throw new Error("method not supported");
      }
      if (method === "eth_simulateV1") {
        const calls: any[] = (params[0] as any)?.blockStateCalls?.[0]?.calls ?? [];
        const hasFeed0 = calls.some(
          (c) => String(c.from).toLowerCase() === fixture.maker0 && String(c.to).toLowerCase() === fixture.oracleAddr,
        );
        const hasFeed1 = calls.some(
          (c) => String(c.from).toLowerCase() === fixture.maker1 && String(c.to).toLowerCase() === fixture.oracleAddr,
        );
        return [
          {
            calls: calls.map((_, idx) =>
              idx === calls.length - 1
                ? hasFeed0 && hasFeed1
                  ? { status: "0x1", logs: fixture.compLogs }
                  : { status: "0x0", logs: [] }
                : { status: "0x1", logs: [] },
            ),
          },
        ];
      }
      throw new Error(`unexpected RPC method: ${method}`);
    },
  });

  assert.equal(rec.strategyKind, "BACKRUN");
  assert.equal(rec.causalMethod, "prefix-binary-search");
  assert.equal(rec.prefixMode, "full-prefix-fallback");
  assert.equal(rec.victimTxIndex, 1);
});

test("fetchOptionalTxReceipt and resolveShadowVictimWinner reuse blockCache receipts with zero eth_getTransactionReceipt calls", async () => {
  const fixture = buildSyntheticSilentPropAmmBlock(4);
  const blockCache: BlockRpcCache = new Map([
    [fixture.blockNumber, Object.freeze({ block: fixture.block, receipts: fixture.receipts })],
  ]);

  const cachedReceipt = await fetchOptionalTxReceipt("http://127.0.0.1:1", fixture.compHash, blockCache);
  assert.ok(cachedReceipt);
  assert.equal(Number(BigInt(cachedReceipt.blockNumber)), fixture.blockNumber);
  assert.equal(Number(cachedReceipt.transactionIndex), fixture.compIdx);

  let receiptRpcCount = 0;
  const stage0 = await resolveShadowVictimWinner({
    rpcUrl: "http://127.0.0.1:1",
    victimTxHash: fixture.receipts[1]!.transactionHash,
    shadowEdgeIds: ["prop-edge-1"],
    readyInputPath: "/mock/ready.json",
    botvmAddress: addr(0xdead01),
    botvmOwner: addr(0xdead02),
    blockCache,
    rpcCall: async (method) => {
      if (method === "eth_getTransactionReceipt") receiptRpcCount++;
      throw new Error(`no RPC expected when blockCache is warm, got ${method}`);
    },
    classifyPhysicalEdges: async ({ logs }) => (logs.length > 0 ? ["prop-edge-1"] : []),
  });

  assert.equal(receiptRpcCount, 0);
  assert.equal(stage0.status, "CANDIDATES");
  assert.equal(stage0.candidates.length, 1);
  assert.equal(stage0.candidates[0]!.txHash, fixture.compHash);
});
