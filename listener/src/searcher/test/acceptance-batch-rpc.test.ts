import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keccak256 } from "ethers";
import {
  ACCEPTANCE_BATCH_HARNESS_ADDRESS,
  MULTICALL3_ADDRESS,
  batchCheckCodePresence,
  batchMulticall3Aggregate3,
  batchReadExtCodeHashes,
  buildBatchTraceDispatcherCode,
  buildImmutableHistoricalRpcCacheKey,
  isEmptyExtCodeHash,
  runRevertIsolatedBatchTrace,
  startHistoricalRpcCachingProxy,
  type AcceptanceJsonRpcFn,
} from "../simulator/acceptance-batch-rpc.js";
import { verifyDynamicTouchBindingChecks } from "../parquet-edge-touch-bindings.js";
import { triageCompetitorTx, type BlockRpcCache } from "../competitor-triage.js";
import { resolveVerifiedOfflineTraceProbeCalls } from "../sql-oracle-touch-dependencies.js";
import { rankWitnessCandidatesByTxIndex, type UpstreamWitnessExample } from "./protocol-acceptance-test.js";
import type { SelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function startLocalAnvil(): Promise<{ url: string; rpc: AcceptanceJsonRpcFn; stop: () => Promise<void> }> {
  const port = await findFreePort();
  const proc = spawn("anvil", ["--host", "127.0.0.1", "--port", String(port), "--silent"], {
    stdio: "ignore",
  });
  const url = `http://127.0.0.1:${port}`;
  const rpc: AcceptanceJsonRpcFn = async (method, params) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (body.error) throw new Error(`${method} error: ${body.error.message ?? JSON.stringify(body.error)}`);
    return body.result;
  };
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try {
      await rpc("eth_chainId", []);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 80));
    }
  }
  return {
    url,
    rpc,
    stop: async () => {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 100));
    },
  };
}

test("real Anvil EVM: BatchExtCodeSize and BatchExtCodeHash match eth_getCode bit-for-bit in 1 eth_call", async () => {
  const anvil = await startLocalAnvil();
  try {
    const c1 = "0x000000000000000000000000000000000000c001";
    const c2 = "0x000000000000000000000000000000000000c002";
    const eoa1 = "0x000000000000000000000000000000000000e001";
    const eoa2 = "0x000000000000000000000000000000000000e002";
    const code1 = "0x600160005260206000f3";
    const code2 = "0x602a60005260206000f3";
    await anvil.rpc("anvil_setCode", [c1, code1]);
    await anvil.rpc("anvil_setCode", [c2, code2]);
    // Give eoa1 ETH balance so it exists as a non-empty EOA with 0 code
    await anvil.rpc("anvil_setBalance", [eoa1, "0xde0b6b3a7640000"]);

    let rpcCount = 0;
    const countedRpc: AcceptanceJsonRpcFn = (m, p) => {
      rpcCount++;
      return anvil.rpc(m, p);
    };

    const presence = await batchCheckCodePresence({
      rpc: countedRpc,
      addresses: [c1, eoa1, c2, eoa2, c1], // includes duplicate c1
      blockTag: "latest",
    });
    assert.equal(rpcCount, 1, "all unique addresses checked in 1 eth_call");
    assert.equal(presence.get(c1), true);
    assert.equal(presence.get(c2), true);
    assert.equal(presence.get(eoa1), false);
    assert.equal(presence.get(eoa2), false);

    rpcCount = 0;
    const hashes = await batchReadExtCodeHashes({
      rpc: countedRpc,
      addresses: [c1, eoa1, c2, eoa2],
      blockTag: "latest",
    });
    assert.equal(rpcCount, 1, "all unique addresses hashed in 1 eth_call");
    assert.equal(hashes.get(c1), keccak256(code1).toLowerCase());
    assert.equal(hashes.get(c2), keccak256(code2).toLowerCase());
    assert.equal(isEmptyExtCodeHash(hashes.get(eoa1)!), true);
    assert.equal(isEmptyExtCodeHash(hashes.get(eoa2)!), true);
    assert.equal(isEmptyExtCodeHash(hashes.get(c1)!), false);
  } finally {
    await anvil.stop();
  }
});

test("real Anvil EVM: revert-isolated BatchTrace preserves msg.sender/tx.origin, callback stub, and state rollback", async () => {
  const anvil = await startLocalAnvil();
  try {
    const poolMgr = "0x000000000000000000000000000000000000444c";
    const oracle1 = "0x000000000000000000000000000000000000aa01";
    const oracle2 = "0x000000000000000000000000000000000000aa02";
    const hook1 = "0x000000000000000000000000000000000000bb01";
    const hook2 = "0x000000000000000000000000000000000000bb02";

    // Oracle contracts: simple return 32 bytes (0x00..01)
    await anvil.rpc("anvil_setCode", [oracle1, "0x600160005260206000f3"]);
    await anvil.rpc("anvil_setCode", [oracle2, "0x600260005260206000f3"]);

    // Hook1 bytecode:
    // 1. Assert CALLER == poolMgr AND ORIGIN == poolMgr (else revert)
    // 2. SSTORE(0, 99) (mutates persistent storage — must roll back before Hook2!)
    // 3. CALL(poolMgr, 0x11223344) -> asserts returndatasize == 64 (from 0x60406000f3 stub!)
    // 4. STATICCALL(oracle1, 0xdeadbeef) -> records external oracle1 touch!
    // 5. STOP
    const buildHookBytecode = (oracleHexNo0x: string, mutateSharedTarget?: string) => {
      const ops: number[] = [];
      const pushAddr = (a: string) => {
        ops.push(0x73, ...Buffer.from(a.slice(2), "hex"));
      };
      // require(caller == poolMgr)
      ops.push(0x33);
      pushAddr(poolMgr);
      ops.push(0x14, 0x60, 0x20, 0x57, 0x60, 0x00, 0x60, 0x00, 0xfd); // JUMPI offset computed cleanly below
      void ops;
      // Write explicit hex cleanly:
      const pm = poolMgr.slice(2);
      const orc = oracleHexNo0x;
      // Offset map:
      // 0x00: 33 (CALLER)
      // 0x01: 73 <20 bytes pm> (PUSH20 pm) -> ends 0x16
      // 0x16: 14 (EQ)
      // 0x17: 32 (ORIGIN)
      // 0x18: 73 <20 bytes pm> -> ends 0x2d
      // 0x2d: 14 (EQ)
      // 0x2e: 16 (AND)
      // 0x2f: 60 36 (PUSH1 0x36)
      // 0x31: 57 (JUMPI -> 0x36)
      // 0x32: 60 00 60 00 fd (REVERT) -> Wait: 5 bytes! 0x32,33,34,35,36 -> so JUMPDEST is at 0x37!
      const parts: string[] = [
        "33", `73${pm}`, "14",
        "32", `73${pm}`, "14",
        "16",
        "6037", "57",
        "60006000fd",
        "5b", // 0x37: ok!
      ];
      if (mutateSharedTarget) {
        // SSTORE(0, 99) on self
        parts.push("6063600055");
      }
      // Callback into poolMgr: CALL(gas, poolMgr, 0, 0, 0, 0, 0x40) -> check returndatasize == 0x40
      parts.push(
        "6040", "6000", "6000", "6000", "6000", `73${pm}`, "5a", "f1", "50",
        "3d", "6040", "14", "15", // !(returndatasize == 64)
        "6000", "6000", "51", "50", // noop
      );
      // Actually if returndatasize != 64, don't call oracle (simple: put oracle call ONLY if ok! Wait: just skip jump arithmetic by branching via invalid? Better: if (rds != 64) REVERT!)
      // Let's keep it super clean with a tiny inline jump:
      void parts;
      const b: number[] = [];
      const emitHex = (h: string) => {
        for (let i = 0; i < h.length; i += 2) b.push(parseInt(h.slice(i, i + 2), 16));
      };
      const labels = new Map<string, number>();
      const refs: Array<[number, string]> = [];
      const jumpi = (lbl: string) => {
        b.push(0x61, 0, 0);
        refs.push([b.length - 2, lbl]);
        b.push(0x57);
      };
      const label = (lbl: string) => {
        labels.set(lbl, b.length);
        b.push(0x5b);
      };
      // Check CALLER == poolMgr && ORIGIN == poolMgr
      emitHex(`3373${pm}143273${pm}1416`);
      jumpi("authOk");
      emitHex("60006000fd");
      label("authOk");
      if (mutateSharedTarget) {
        // SSTORE(0, 99) — proves state rolls back
        emitHex("6063600055");
      } else {
        // Read SLOAD(0) — revert if non-zero (proves rollback if same contract called twice!)
        emitHex("60005415");
        jumpi("slotZero");
        emitHex("60006000fd");
        label("slotZero");
      }
      // Callback to poolMgr and assert returndatasize == 0x40
      emitHex(`6040600060006000600073${pm}5af1503d604014`);
      jumpi("cbOk");
      emitHex("60006000fd");
      label("cbOk");
      // STATICCALL(oracle, 0xdeadbeef)
      emitHex(`63deadbeef60e01b600052602060006004600073${orc}5afa5000`);
      for (const [pos, lbl] of refs) {
        const dest = labels.get(lbl)!;
        b[pos] = (dest >> 8) & 0xff;
        b[pos + 1] = dest & 0xff;
      }
      return `0x${Buffer.from(b).toString("hex")}`;
    };

    // Deploy hook1 (mutates slot 0 AND calls oracle1) and hook2 (requires slot 0 == 0 AND calls oracle2)
    // Even better: deploy ONE contract `hook1` that checks SLOAD(0) == 0 THEN sets SSTORE(0, 99) AND calls oracle1,
    // and invoke hook1 TWICE in the same batch! The 2nd call ONLY reaches oracle1 if the 1st call's SSTORE(0, 99) rolled back!
    const buildSelfCheckHook = (orcNo0x: string) => {
      const pm = poolMgr.slice(2);
      const b: number[] = [];
      const emitHex = (h: string) => {
        for (let i = 0; i < h.length; i += 2) b.push(parseInt(h.slice(i, i + 2), 16));
      };
      const labels = new Map<string, number>();
      const refs: Array<[number, string]> = [];
      const jumpi = (lbl: string) => {
        b.push(0x61, 0, 0);
        refs.push([b.length - 2, lbl]);
        b.push(0x57);
      };
      const label = (lbl: string) => {
        labels.set(lbl, b.length);
        b.push(0x5b);
      };
      // Check CALLER == poolMgr && ORIGIN == poolMgr
      emitHex(`3373${pm}143273${pm}1416`);
      jumpi("authOk");
      emitHex("60006000fd");
      label("authOk");
      // Check SLOAD(0) == 0, then SSTORE(0, 99)
      emitHex("60005415");
      jumpi("cleanSlot");
      emitHex("60006000fd");
      label("cleanSlot");
      emitHex("6063600055");
      // Callback into poolMgr and assert returndatasize == 0x40
      emitHex(`6040600060006000600073${pm}5af1503d604014`);
      jumpi("cbOk");
      emitHex("60006000fd");
      label("cbOk");
      // STATICCALL(oracle, 0xdeadbeef)
      emitHex(`63deadbeef60e01b600052602060006004600073${orcNo0x}5afa5000`);
      for (const [pos, lbl] of refs) {
        const dest = labels.get(lbl)!;
        b[pos] = (dest >> 8) & 0xff;
        b[pos + 1] = dest & 0xff;
      }
      return `0x${Buffer.from(b).toString("hex")}`;
    };

    void buildHookBytecode;
    await anvil.rpc("anvil_setCode", [hook1, buildSelfCheckHook(oracle1.slice(2))]);
    await anvil.rpc("anvil_setCode", [hook2, buildSelfCheckHook(oracle2.slice(2))]);

    let traceRpcCalls = 0;
    const countedRpc: AcceptanceJsonRpcFn = (m, p) => {
      traceRpcCalls++;
      return anvil.rpc(m, p);
    };

    // Pack 3 calls (hook1 dir0, hook1 dir1, hook2 dir0) into ONE debug_traceCall!
    const results = await runRevertIsolatedBatchTrace({
      rpc: countedRpc,
      blockTag: "latest",
      from: poolMgr,
      callbackStubCode: "0x60406000f3",
      items: [
        { to: hook1, data: "0x11111111", gasCap: 2_000_000n, stateOverrides: { [hook1]: { balance: "0xde0b6b3a7640000" } } },
        { to: hook1, data: "0x22222222", gasCap: 2_000_000n, stateOverrides: { [hook1]: { balance: "0xde0b6b3a7640000" } } },
        { to: hook2, data: "0x33333333", gasCap: 2_000_000n, stateOverrides: { [hook2]: { balance: "0xde0b6b3a7640000" } } },
      ],
    });

    assert.equal(traceRpcCalls, 1, "all 3 probes ran inside 1 single debug_traceCall");
    assert.equal(results.length, 3);
    for (let i = 0; i < 3; i++) {
      assert.ok(results[i], `item ${i} must return valid trace`);
      assert.equal(results[i].error, undefined, `item ${i} must succeed (auth, rollback, callback stub all matched)`);
    }
    const childTargets = (trace: any): string[] =>
      (Array.isArray(trace?.calls) ? trace.calls : []).map((c: any) => String(c.to).toLowerCase());
    assert.deepEqual(childTargets(results[0]), [poolMgr, oracle1]);
    assert.deepEqual(childTargets(results[1]), [poolMgr, oracle1]); // 2nd call to hook1 ALSO saw clean slot 0!
    assert.deepEqual(childTargets(results[2]), [poolMgr, oracle2]);

    // Verify collision guard: if hook1 calls oracle1 and another item owns a private stateOverride on oracle1,
    // item 0 must be nulled out for standalone re-run!
    const collided = await runRevertIsolatedBatchTrace({
      rpc: anvil.rpc,
      blockTag: "latest",
      from: poolMgr,
      callbackStubCode: "0x60406000f3",
      items: [
        { to: hook1, data: "0x11111111", gasCap: 2_000_000n },
        { to: hook2, data: "0x33333333", gasCap: 2_000_000n, stateOverrides: { [oracle1]: { balance: "0x1" } } },
      ],
    });
    assert.equal(collided[0], null, "item touching another item's private stateOverride must fall back to standalone");
    assert.ok(collided[1], "unaffected item still succeeds");
  } finally {
    await anvil.stop();
  }
});

test("batchMulticall3Aggregate3 chunks and decodes results cleanly", async () => {
  const seenCalls: number[] = [];
  const mockRpc: AcceptanceJsonRpcFn = async (method, params) => {
    assert.equal(method, "eth_call");
    const tx = params[0] as { to: string; data: string };
    assert.equal(tx.to.toLowerCase(), MULTICALL3_ADDRESS.toLowerCase());
    // Decode via ethers Interface inline
    const { Interface } = await import("ethers");
    const iface = new Interface([
      "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)",
    ]);
    const [calls] = iface.decodeFunctionData("aggregate3", tx.data) as unknown as [
      Array<{ target: string; allowFailure: boolean; callData: string }>,
    ];
    seenCalls.push(calls.length);
    return iface.encodeFunctionResult("aggregate3", [
      calls.map((c, idx) => ({
        success: idx % 2 === 0,
        returnData: c.callData,
      })),
    ]);
  };
  const items = Array.from({ length: 5 }, (_, i) => ({
    target: `0x${(i + 1).toString(16).padStart(40, "0")}`,
    callData: `0x0000000${i}`,
  }));
  const res = await batchMulticall3Aggregate3({
    rpc: mockRpc,
    calls: items,
    blockTag: "0x100",
    chunkSize: 3,
  });
  assert.deepEqual(seenCalls, [3, 2]);
  assert.equal(res.length, 5);
  assert.equal(res[0]!.success, true);
  assert.equal(res[0]!.returnData, "0x00000000");
  assert.equal(res[1]!.success, false);
  assert.equal(res[4]!.returnData, "0x00000004");
  assert.ok(ACCEPTANCE_BATCH_HARNESS_ADDRESS.startsWith("0x"));
  assert.ok(buildBatchTraceDispatcherCode("0x60406000f3").startsWith("0x"));
});

test("Gate 1 Parquet transactionIndex pre-seeds rankWitnessCandidatesByTxIndex with 0 RPC calls", async () => {
  const mkEdge = (id: string, pool: string): SqlPriceEdge =>
    ({
      candidateInstanceKey: id,
      selector: "0x128acb08",
      poolAddress: pool,
      poolId: null,
      tokenIn: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
      tokenOut: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    }) as unknown as SqlPriceEdge;
  const e1 = mkEdge("e1", "0x0000000000000000000000000000000000001001");
  const e2 = mkEdge("e2", "0x0000000000000000000000000000000000001002");
  const keyOf = (e: SqlPriceEdge) =>
    `${e.selector}|${e.poolAddress}||${e.tokenIn}|${e.tokenOut}`;
  const upstreamWitnesses = new Map<string, UpstreamWitnessExample>([
    [keyOf(e1), { txHash: "0x" + "11".repeat(32), callPath: "0", blockNumber: 26656500, transactionIndex: 42 }],
    [keyOf(e2), { txHash: "0x" + "22".repeat(32), callPath: "0", blockNumber: 26656501, transactionIndex: 0 }],
  ]);
  let rpcLookups = 0;
  const txIndexCache = new Map<string, number>();
  const ranked = await rankWitnessCandidatesByTxIndex({
    quotedProgramEdges: [e1, e2],
    upstreamWitnesses,
    txIndexCache,
    lookupTxIndices: async () => {
      rpcLookups++;
      return new Map();
    },
  });
  assert.equal(rpcLookups, 0, "must issue 0 eth_getTransactionByHash RPCs when Parquet supplied transactionIndex");
  assert.equal(ranked[0]?.candidateInstanceKey, "e2", "txIndex=0 must rank ahead of txIndex=42");
  assert.equal(txIndexCache.get("0x" + "22".repeat(32)), 0);
  assert.equal(txIndexCache.get("0x" + "11".repeat(32)), 42);
});

test("real Anvil EVM: resolveVerifiedOfflineTraceProbeCalls batches 2 groups (4 calls) into 1 debug_traceCall and reuses per-group cache", async () => {
  const anvil = await startLocalAnvil();
  const cacheDir = mkdtempSync(join(tmpdir(), "trace-probe-batch-"));
  const proxyServer = await (async () => {
    const { createServer } = await import("node:http");
    let traceCalls = 0;
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(bodyStr);
      if (parsed.method === "debug_traceCall") traceCalls++;
      const up = await fetch(anvil.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: bodyStr,
      });
      res.writeHead(up.status, { "Content-Type": "application/json" });
      res.end(await up.text());
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    return {
      url: `http://127.0.0.1:${port}`,
      getTraceCalls: () => traceCalls,
      resetCount: () => {
        traceCalls = 0;
      },
      close: () => new Promise<void>((r) => srv.close(() => r())),
    };
  })();
  try {
    const poolMgr = "0x000000000000000000000000000000000000444c";
    const oracle1 = "0x000000000000000000000000000000000000aa11";
    const oracle2 = "0x000000000000000000000000000000000000aa22";
    const oracle3 = "0x000000000000000000000000000000000000aa33";
    const hook1 = "0x000000000000000000000000000000000000bb08"; // bit 0x0008 set
    const hook2 = "0x000000000000000000000000000000000000bc08";
    const hook3 = "0x000000000000000000000000000000000000bd08";
    await anvil.rpc("anvil_setCode", [oracle1, "0x600160005260206000f3"]);
    await anvil.rpc("anvil_setCode", [oracle2, "0x600260005260206000f3"]);
    await anvil.rpc("anvil_setCode", [oracle3, "0x600360005260206000f3"]);
    const mkSimpleHook = (orc: string) =>
      `0x63deadbeef60e01b600052602060006004600073${orc.slice(2)}5afa5000`;
    await anvil.rpc("anvil_setCode", [hook1, mkSimpleHook(oracle1)]);
    await anvil.rpc("anvil_setCode", [hook2, mkSimpleHook(oracle2)]);
    await anvil.rpc("anvil_setCode", [hook3, mkSimpleHook(oracle3)]);

    const latestBlk = (await anvil.rpc("eth_getBlockByNumber", ["latest", false])) as { number: string; hash: string };
    const anchorBlock = Number(BigInt(latestBlk.number));
    const anchorBlockHash = latestBlk.hash.toLowerCase();

    const def = {
      touchedScopes: {
        traceProbes: [
          {
            id: "test-hook-probe",
            to: "$descriptor.poolKey.hooks",
            from: "$pool",
            gas: "0x100000",
            stateOverrides: [
              { address: "$pool", code: "0x60406000f3" },
              { address: "$to", balance: "0xde0b6b3a7640000" },
            ],
            calls: [
              { call: "function probe(bool)", args: [true] },
              { call: "function probe(bool)", args: [false] },
            ],
            excludeAddresses: ["$pool"],
            includeTargetInTouches: true,
          },
        ],
      },
    } as unknown as Pick<SelectorNativeExecutionDefinition, "touchedScopes" | "oracleTouch">;
    const definitions = new Map([["0x48c89491", def]]);
    const mkTraceEdge = (key: string, hook: string) =>
      ({
        candidateInstanceKey: key,
        selector: "0x48c89491",
        poolAddress: poolMgr,
        tokenIn: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
        tokenOut: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
        executionParamEvidence: {
          consensus: "uniform",
          recipes: [{ observed: [{ key: "descriptor.poolKey.hooks", value: hook }] }],
        },
      }) as any;

    const r1 = await resolveVerifiedOfflineTraceProbeCalls({
      rpcUrl: proxyServer.url,
      anchorBlock,
      anchorBlockHash,
      cacheDir,
      edges: [mkTraceEdge("edge1", hook1), mkTraceEdge("edge2", hook2)],
      definitions,
    });
    assert.equal(r1.unverifiedEdgeKeys.size, 0);
    assert.equal(proxyServer.getTraceCalls(), 1, "2 groups (4 directional calls) must execute in 1 batched debug_traceCall");
    assert.ok(r1.tracedCallsByEdge.get("edge1")?.some((c) => c.target === oracle1));
    assert.ok(r1.tracedCallsByEdge.get("edge2")?.some((c) => c.target === oracle2));

    // Incremental run on same anchor adding 1 new edge3: edge1 & edge2 MUST hit per-group cache (only edge3 probed!).
    proxyServer.resetCount();
    const r2 = await resolveVerifiedOfflineTraceProbeCalls({
      rpcUrl: proxyServer.url,
      anchorBlock,
      anchorBlockHash,
      cacheDir,
      edges: [mkTraceEdge("edge1", hook1), mkTraceEdge("edge2", hook2), mkTraceEdge("edge3", hook3)],
      definitions,
    });
    assert.equal(r2.unverifiedEdgeKeys.size, 0);
    assert.equal(proxyServer.getTraceCalls(), 2, "only the 1 new group (2 directional calls) should hit RPC; first 2 groups cached");
    assert.ok(r2.tracedCallsByEdge.get("edge1")?.some((c) => c.target === oracle1));
    assert.ok(r2.tracedCallsByEdge.get("edge2")?.some((c) => c.target === oracle2));
    assert.ok(r2.tracedCallsByEdge.get("edge3")?.some((c) => c.target === oracle3));
  } finally {
    await proxyServer.close();
    await anvil.stop();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("Wave 4: startHistoricalRpcCachingProxy caches immutable reads, pre-seeds blocks, coalesces misses, and never caches mutable/error calls", async () => {
  const { createServer } = await import("node:http");
  const upstreamCalls: Array<{ method: string; params: unknown[] }> = [];
  let blockNumCounter = 100;
  let shouldErrorOnce = true;

  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const handleOne = (item: any) => {
          upstreamCalls.push({ method: item.method, params: item.params ?? [] });
          if (item.method === "eth_chainId") return { jsonrpc: "2.0", id: item.id, result: "0x1" };
          if (item.method === "eth_blockNumber") {
            blockNumCounter++;
            return { jsonrpc: "2.0", id: item.id, result: `0x${blockNumCounter.toString(16)}` };
          }
          if (item.method === "eth_call") {
            const tag = item.params?.[1];
            if (tag === "latest") {
              return { jsonrpc: "2.0", id: item.id, result: `0x${blockNumCounter.toString(16).padStart(64, "0")}` };
            }
            if (shouldErrorOnce && item.params?.[0]?.data === "0xdeadbeef") {
              shouldErrorOnce = false;
              return { jsonrpc: "2.0", id: item.id, error: { code: -32000, message: "transient" } };
            }
            return { jsonrpc: "2.0", id: item.id, result: `0x${"42".padStart(64, "0")}` };
          }
          if (item.method === "eth_getCode") {
            return { jsonrpc: "2.0", id: item.id, result: "0x6001" };
          }
          return { jsonrpc: "2.0", id: item.id, result: null };
        };
        if (!Array.isArray(body) && body?.method === "eth_getCode") {
          await new Promise((r) => setTimeout(r, 25));
        }
        const reply = Array.isArray(body) ? body.map(handleOne) : handleOne(body);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
      })();
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as net.AddressInfo).port;
  const upstreamUrl = `http://127.0.0.1:${upstreamPort}`;

  const txHashA = `0x${"a".repeat(64)}`;
  const blockHash200 = `0x${"2".repeat(64)}`;
  const initialBlockCache = new Map([
    [
      200,
      {
        block: {
          number: "0xc8",
          hash: blockHash200,
          transactions: [{ hash: txHashA, blockHash: blockHash200, from: `0x${"1".repeat(40)}` }],
        },
        receipts: [{ transactionHash: txHashA, blockHash: blockHash200, blockNumber: "0xc8", status: "0x1" }],
      },
    ],
  ]);

  const proxy = await startHistoricalRpcCachingProxy({
    upstreamRpcUrl: upstreamUrl,
    initialBlockCache,
  });
  const postProxy = async (payload: unknown): Promise<any> => {
    const res = await fetch(proxy.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    return res.json();
  };

  try {
    // 1. Pre-seeded block, header-only block, receipts, tx, receipt all incur 0 upstream calls!
    const preSeedBatch = await postProxy([
      { jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["0xc8", true] },
      { jsonrpc: "2.0", id: 2, method: "eth_getBlockByNumber", params: ["0xc8", false] },
      { jsonrpc: "2.0", id: 3, method: "eth_getBlockReceipts", params: ["0xc8"] },
      { jsonrpc: "2.0", id: 4, method: "eth_getTransactionByHash", params: [txHashA] },
      { jsonrpc: "2.0", id: 5, method: "eth_getTransactionReceipt", params: [txHashA] },
    ]);
    assert.equal(upstreamCalls.length, 0, "all 5 pre-seeded historical reads must hit cache with 0 upstream RPCs");
    assert.equal(preSeedBatch[0].result.hash, blockHash200);
    assert.deepEqual(preSeedBatch[1].result.transactions, [txHashA]);
    assert.equal(preSeedBatch[4].result.status, "0x1");

    // 2. Concurrent identical immutable misses coalesce into 1 upstream call; repeat hits cache!
    const addr = `0x${"3".repeat(40)}`;
    const [r1, r2] = await Promise.all([
      postProxy({ jsonrpc: "2.0", id: 10, method: "eth_getCode", params: [addr, "0xc8"] }),
      postProxy({ jsonrpc: "2.0", id: 11, method: "eth_getCode", params: [addr.toUpperCase(), "0x00c8"] }),
    ]);
    assert.equal(r1.result, "0x6001");
    assert.equal(r2.result, "0x6001");
    assert.equal(upstreamCalls.length, 1, "concurrent identical normalized immutable calls must coalesce");
    const r3 = await postProxy({ jsonrpc: "2.0", id: 12, method: "eth_getCode", params: [addr, "0xc8"] });
    assert.equal(r3.result, "0x6001");
    assert.equal(upstreamCalls.length, 1, "cached eth_getCode must not re-hit upstream");

    // 3. Mutable tags ("latest", eth_blockNumber) are NEVER cached.
    assert.equal(buildImmutableHistoricalRpcCacheKey("eth_call", [{ to: addr, data: "0x" }, "latest"]), null);
    assert.equal(buildImmutableHistoricalRpcCacheKey("eth_blockNumber", []), null);
    const bn1 = await postProxy({ jsonrpc: "2.0", id: 20, method: "eth_blockNumber", params: [] });
    const bn2 = await postProxy({ jsonrpc: "2.0", id: 21, method: "eth_blockNumber", params: [] });
    assert.notEqual(bn1.result, bn2.result, "mutable eth_blockNumber must never be cached");

    // 4. Errors are NEVER cached — retry succeeds and then caches.
    const pinnedBlockHashSpec = { blockHash: blockHash200, requireCanonical: true };
    const errRes = await postProxy({
      jsonrpc: "2.0",
      id: 30,
      method: "eth_call",
      params: [{ to: addr, data: "0xdeadbeef" }, pinnedBlockHashSpec],
    });
    assert.ok(errRes.error, "first call returns upstream transient error");
    const okRes = await postProxy({
      jsonrpc: "2.0",
      id: 31,
      method: "eth_call",
      params: [{ to: addr, data: "0xdeadbeef" }, pinnedBlockHashSpec],
    });
    assert.equal(okRes.result, `0x${"42".padStart(64, "0")}`, "retry after uncached error must succeed");
    const beforeHitCalls = upstreamCalls.length;
    const okRes2 = await postProxy({
      jsonrpc: "2.0",
      id: 32,
      method: "eth_call",
      params: [{ to: addr, data: "0xdeadbeef" }, pinnedBlockHashSpec],
    });
    assert.equal(okRes2.result, okRes.result);
    assert.equal(upstreamCalls.length, beforeHitCalls, "subsequent pinned eth_call must hit cache");

    const stats = proxy.stats();
    assert.ok(stats.hits >= 7);
    assert.ok(stats.coalesced >= 1);
    assert.ok(stats.uncacheable >= 2);
  } finally {
    await proxy.close();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("Wave 4: verifyDynamicTouchBindingChecks batches N pairs into 1 Multicall3 eth_call with clean fallback", async () => {
  const { Interface } = await import("ethers");
  const mc3Iface = new Interface([
    "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)",
  ]);
  const wordOk = `0x${"1".repeat(64)}`;
  const wordWrong = `0x${"2".repeat(64)}`;
  const checks = new Map([
    [
      "edge-ok",
      [
        { contract: "0x0000000000000000000000000000000000001001", calldata: "0x11111111", expectedWord: wordOk },
        { contract: "0x0000000000000000000000000000000000001002", calldata: "0x22222222", expectedWord: wordOk },
      ],
    ],
    [
      "edge-bad",
      [
        { contract: "0x0000000000000000000000000000000000001003", calldata: "0x33333333", expectedWord: wordOk },
      ],
    ],
    [
      "edge-revert",
      [
        { contract: "0x0000000000000000000000000000000000001004", calldata: "0x44444444", expectedWord: wordOk },
      ],
    ],
  ]);

  let rpcCalls = 0;
  let individualCalls = 0;
  const res = await verifyDynamicTouchBindingChecks({
    bindingChecksByEdgeKey: checks,
    call: async () => {
      individualCalls++;
      return wordOk;
    },
    rpcCall: async (method, params) => {
      rpcCalls++;
      assert.equal(method, "eth_call");
      const tx = params[0] as { to: string; data: string };
      assert.equal(tx.to.toLowerCase(), MULTICALL3_ADDRESS.toLowerCase());
      const [calls] = mc3Iface.decodeFunctionData("aggregate3", tx.data) as unknown as [
        Array<{ target: string; callData: string }>,
      ];
      return mc3Iface.encodeFunctionResult("aggregate3", [
        calls.map((c) => {
          const t = c.target.toLowerCase();
          if (t.endsWith("1003")) return { success: true, returnData: wordWrong };
          if (t.endsWith("1004")) return { success: false, returnData: "0x" };
          return { success: true, returnData: wordOk };
        }),
      ]);
    },
  });

  assert.equal(rpcCalls, 1, "all 4 unique dynamic touch checks must execute in 1 Multicall3 eth_call");
  assert.equal(individualCalls, 0, "individual call fallback must not run when Multicall3 succeeds");
  assert.equal(res.checkedPairs, 4);
  assert.deepEqual([...res.mismatchedEdgeKeys].sort(), ["edge-bad", "edge-revert"]);

  // Fallback path when Multicall3 throws:
  const fbRes = await verifyDynamicTouchBindingChecks({
    bindingChecksByEdgeKey: checks,
    call: async (to) => {
      individualCalls++;
      if (to.endsWith("1003")) return wordWrong;
      if (to.endsWith("1004")) throw new Error("reverted");
      return wordOk;
    },
    rpcCall: async () => {
      throw new Error("multicall3 unavailable");
    },
  });
  assert.equal(individualCalls, 4);
  assert.deepEqual([...fbRes.mismatchedEdgeKeys].sort(), ["edge-bad", "edge-revert"]);
});

test("Wave 4: applyReplayStartupEnvFromPackage sets offline CU defaults without leaking into Live settings", async () => {
  const pkg = await import("../production-startup-package.mjs");
  const liveSettings = pkg.buildSealedLiveSettings();
  assert.equal(liveSettings.SEARCHER_STARTUP_BATCH_BULK_MODE, undefined, "Live must never enable offline bulk mode");
  assert.equal(liveSettings.SEARCHER_ACCEPTANCE_SKIP_CANONICAL_FENCE, undefined, "Live must never skip canonical fence");

  const emptyVenues = mkdtempSync(join(tmpdir(), "wave4-venues-"));
  try {
    const replayEnv: Record<string, string | undefined> = {};
    pkg.applyReplayStartupEnvFromPackage({
      env: replayEnv,
      venuesRoot: emptyVenues,
      acceptanceRoot: emptyVenues,
    });
    assert.equal(replayEnv.SEARCHER_STARTUP_BATCH_BULK_MODE, "1");
    assert.equal(replayEnv.SEARCHER_ACCEPTANCE_SKIP_CANONICAL_FENCE, "1");
    assert.equal(replayEnv.SEARCHER_PINNED_QUOTE_MULTICALL3_CHUNK_SIZE, "200");
    assert.equal(replayEnv.SEARCHER_BLOCKSCAN_STARTUP_RPC_BATCH_SIZE, "400");
    assert.equal(replayEnv.SEARCHER_NODE_FUNDING_PROCESS_SLOT_CACHE, "1");

    // Explicit caller override wins:
    const customReplayEnv: Record<string, string | undefined> = { SEARCHER_STARTUP_BATCH_BULK_MODE: "0" };
    pkg.applyReplayStartupEnvFromPackage({
      env: customReplayEnv,
      venuesRoot: emptyVenues,
      acceptanceRoot: emptyVenues,
    });
    assert.equal(customReplayEnv.SEARCHER_STARTUP_BATCH_BULK_MODE, "0");
  } finally {
    rmSync(emptyVenues, { recursive: true, force: true });
  }
});

test("Wave 4: triageCompetitorTx skips causal sim on non-closed cycle, uses block-cached trace_block, and avoids topSim at txIndex=0", async () => {
  const tx0 = `0x${"a".repeat(64)}`;
  const tx1 = `0x${"b".repeat(64)}`;
  const fromAddr = "0x000000000000000000000000000000000000f001";
  const toAddr = "0x000000000000000000000000000000000000b001";
  const miner = "0x0000000000000000000000000000000000009999";
  const blockNum = 26_000_100;
  const blockHex = `0x${blockNum.toString(16)}`;
  const blockHash = `0x${"c".repeat(64)}`;

  const blockCache: BlockRpcCache = new Map([
    [
      blockNum,
      {
        block: {
          number: blockHex,
          hash: blockHash,
          parentHash: `0x${"d".repeat(64)}`,
          timestamp: "0x67000000",
          baseFeePerGas: "0x3b9aca00",
          mixHash: `0x${"e".repeat(64)}`,
          miner,
          transactions: [
            { hash: tx0, from: fromAddr, to: toAddr, gas: "0x5208", value: "0x0", input: "0x12345678" },
            { hash: tx1, from: fromAddr, to: toAddr, gas: "0x5208", value: "0x0", input: "0x12345678" },
          ],
        },
        receipts: [
          {
            transactionHash: tx0,
            transactionIndex: "0x0",
            blockNumber: blockHex,
            from: fromAddr,
            to: toAddr,
            status: "0x1",
            gasUsed: "0x5208",
            effectiveGasPrice: "0x3b9aca00",
            logs: [
              {
                address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
                topics: [
                  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
                  `0x${"0".repeat(24)}0000000000000000000000000000000000007777`,
                  `0x${"0".repeat(24)}${toAddr.slice(2)}`,
                ],
                data: `0x${(10n ** 15n).toString(16).padStart(64, "0")}`,
              },
            ],
          },
          {
            transactionHash: tx1,
            transactionIndex: "0x1",
            blockNumber: blockHex,
            from: fromAddr,
            to: toAddr,
            status: "0x1",
            gasUsed: "0x5208",
            effectiveGasPrice: "0x3b9aca00",
            logs: [],
          },
        ],
      },
    ],
  ]);

  const methodsCalled: string[] = [];
  const mockRpcCall = async (method: string, _params: unknown[]) => {
    methodsCalled.push(method);
    if (method === "trace_block") {
      return [
        {
          transactionHash: tx0,
          type: "call",
          traceAddress: [],
          action: { callType: "call", from: fromAddr, to: toAddr, value: "0x0", input: "0x12345678" },
          result: { output: "0x" },
        },
        {
          transactionHash: tx1,
          type: "call",
          traceAddress: [],
          action: { callType: "call", from: fromAddr, to: toAddr, value: "0x0", input: "0x12345678" },
          result: { output: "0x" },
        },
      ];
    }
    throw new Error(`Unexpected RPC method in Wave 4 triage test: ${method}`);
  };

  // Both txs have 0 conversion legs (`cycleClosed=false`). With `skipCausalIfNotClosedCycle: true`
  // and `preferBlockTrace: true`, BOTH triage calls share 1 single `trace_block` and issue 0 `eth_simulateV1`!
  const rec0 = await triageCompetitorTx({
    rpcUrl: "http://127.0.0.1:1",
    txHash: tx0,
    blockCache,
    rpcCall: mockRpcCall,
    skipCausalIfNotClosedCycle: true,
    preferBlockTrace: true,
  });
  const rec1 = await triageCompetitorTx({
    rpcUrl: "http://127.0.0.1:1",
    txHash: tx1,
    blockCache,
    rpcCall: mockRpcCall,
    skipCausalIfNotClosedCycle: true,
    preferBlockTrace: true,
  });
  assert.equal(rec0.cycleClosed, false);
  assert.equal(rec1.cycleClosed, false);
  assert.deepEqual(methodsCalled, ["trace_block"], "2 txs in same block must call trace_block ONCE and 0 eth_simulateV1");

  // Without skipCausalIfNotClosedCycle, txIndex === 0 ALSO avoids calling top-of-block eth_simulateV1!
  const rec0Full = await triageCompetitorTx({
    rpcUrl: "http://127.0.0.1:1",
    txHash: tx0,
    blockCache,
    rpcCall: mockRpcCall,
    preferBlockTrace: true,
  });
  assert.equal(rec0Full.strategyKind, "BLOCKSCAN");
  assert.deepEqual(methodsCalled, ["trace_block"], "txIndex=0 must reuse canonical execution with 0 eth_simulateV1");
});

test("createStartupNodeSimulation bisects failing multi-item envelopes instead of dropping innocent peers", async () => {
  const { createStartupNodeSimulation } = await import("../blockscan-startup-node-simulation.js");
  const { RethTransportScheduler } = await import("../reth-transport-scheduler.js");
  const { EthSimulateV1Simulator } = await import("../simulator/eth-simulate-v1.js");

  const executor = "0x1111111111111111111111111111111111111111";
  const txOrigin = "0x2222222222222222222222222222222222222222";
  const blockHash = "0x" + "aa".repeat(32);
  const header = {
    number: 26_677_000,
    hash: blockHash,
    parentHash: "0x" + "bb".repeat(32),
    timestamp: 1_797_830_000,
    baseFeePerGas: 1_000_000_000n,
    gasLimit: 60_000_000n,
    gasUsed: 15_000_000n,
  };
  const source = { number: header.number, hash: blockHash, generation: 1 };

  const batchSizesSeen: number[] = [];
  const origBatch = EthSimulateV1Simulator.prototype.simulateStartupPrefixBatch;
  const origSingle = EthSimulateV1Simulator.prototype.simulateStartupPrefix;
  EthSimulateV1Simulator.prototype.simulateStartupPrefixBatch = async function (inputs) {
    batchSizesSeen.push(inputs.length);
    // Simulate Alchemy HTTP-200 JSON-RPC -32000 execution timeout whenever the batch contains
    // poison amount 999n (and > 1 item) — must bisect cleanly until only 999n fails standalone!
    if (inputs.some((x) => x.amount === 999n)) {
      throw new Error("execution aborted (timeout = 10s)");
    }
    return inputs.map((x) => ({
      kind: "success" as const,
      returnData: "0x01",
      gasUsed: 50_000n,
      targetBlock: header.number + 1,
      scriptHash: `0x${x.amount.toString(16).padStart(64, "0")}`,
      inputFundingMode: "native-prefix" as const,
      receipts: [],
    }));
  };
  EthSimulateV1Simulator.prototype.simulateStartupPrefix = async function (inp) {
    if (inp.amount === 999n) throw new Error("poison single item");
    return {
      kind: "success" as const,
      returnData: "0x01",
      gasUsed: 50_000n,
      targetBlock: header.number + 1,
      scriptHash: `0x${inp.amount.toString(16).padStart(64, "0")}`,
      inputFundingMode: "native-prefix" as const,
      receipts: [],
    };
  };

  try {
    const scheduler = new RethTransportScheduler({ capacity: 8, producerReserved: 4 });
    const nodeSim = createStartupNodeSimulation({
      rpcUrl: "http://127.0.0.1:1",
      chainId: 1n,
      executor,
      transactionOrigin: txOrigin,
      scheduler,
      getVerifiedHeader: () => header,
    });
    const ac = new AbortController();
    const amounts = [1n, 2n, 3n, 999n, 5n, 6n, 7n, 8n];
    const settled = await Promise.allSettled(
      amounts.map((amount) =>
        nodeSim({
          source,
          control: { signal: ac.signal, deadlineAtMs: Date.now() + 15_000 },
          callerAuthority: { executor, transactionOrigin: txOrigin },
          amount,
          legs: [{ tokenIn: executor, tokenOut: txOrigin, program: "0x05" }],
          maxInputPathHops: 1,
        }),
      ),
    );
    const okCount = settled.filter((r) => r.status === "fulfilled").length;
    const failIndices = settled.map((r, i) => (r.status === "rejected" ? i : -1)).filter((i) => i >= 0);
    assert.equal(okCount, 7, "all 7 innocent peers must survive envelope bisection");
    assert.deepEqual(failIndices, [3], "only the single poison item should fail");
    assert.ok(batchSizesSeen.includes(8) && batchSizesSeen.includes(4), `expected 8->4 bisection, saw ${batchSizesSeen}`);
  } finally {
    EthSimulateV1Simulator.prototype.simulateStartupPrefixBatch = origBatch;
    EthSimulateV1Simulator.prototype.simulateStartupPrefix = origSingle;
  }
});

test("createStartupNodeSimulation loopback tuning packs steady-state batches to 20/call and bypasses remote 200 req/s pacer", async () => {
  const { createStartupNodeSimulation } = await import("../blockscan-startup-node-simulation.js");
  const { EthSimulateV1Simulator } = await import("../simulator/eth-simulate-v1.js");
  const { RethTransportScheduler } = await import("../reth-transport-scheduler.js");

  const prevHotItems = process.env.SEARCHER_STARTUP_BATCH_HOT_ITEMS_PER_CALL;
  const prevHotCalls = process.env.SEARCHER_STARTUP_BATCH_HOT_CALLS_PER_SIM;
  process.env.SEARCHER_STARTUP_BATCH_HOT_ITEMS_PER_CALL = "4";
  process.env.SEARCHER_STARTUP_BATCH_HOT_CALLS_PER_SIM = "1";

  const executor = "0x1111111111111111111111111111111111111111";
  const txOrigin = "0x2222222222222222222222222222222222222222";
  const blockHash = "0x" + "cc".repeat(32);
  const header = {
    number: 26_690_100,
    hash: blockHash,
    parentHash: "0x" + "dd".repeat(32),
    timestamp: 1_797_940_000,
    baseFeePerGas: 1_000_000_000n,
    gasLimit: 60_000_000n,
    gasUsed: 15_000_000n,
    transactionHashes: [],
  };
  const source = { number: header.number, hash: blockHash, generation: 1 };

  const observedBatchSizes: number[] = [];
  const origBatch = EthSimulateV1Simulator.prototype.simulateStartupPrefixBatch;
  EthSimulateV1Simulator.prototype.simulateStartupPrefixBatch = async function (inputs) {
    observedBatchSizes.push(inputs.length);
    return inputs.map((x) => ({
      kind: "success" as const,
      returnData: "0x01",
      gasUsed: 50_000n,
      targetBlock: header.number + 1,
      scriptHash: `0x${x.amount.toString(16).padStart(64, "0")}`,
      inputFundingMode: "native-prefix" as const,
      receipts: [],
    }));
  };

  try {
    const scheduler = new RethTransportScheduler({ capacity: 32, producerReserved: 16 });
    const nodeSim = createStartupNodeSimulation({
      rpcUrl: "http://127.0.0.1:8545",
      chainId: 1n,
      executor,
      transactionOrigin: txOrigin,
      scheduler,
      getVerifiedHeader: () => header,
    });
    const ac = new AbortController();
    const res = await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        nodeSim({
          source,
          steadyState: true,
          control: { signal: ac.signal, deadlineAtMs: Date.now() + 15_000 },
          callerAuthority: { executor, transactionOrigin: txOrigin },
          amount: BigInt(1000 + i),
          legs: [{ tokenIn: executor, tokenOut: txOrigin, program: "0x05" }],
          maxInputPathHops: 1,
        }),
      ),
    );
    assert.equal(res.length, 60);
    assert(res.every((r) => r.kind === "success"));
    // Even with Alchemy HOT_ITEMS_PER_CALL=4, loopback steady-state packs 20 items/envelope -> 3 RPCs (not 15)
    assert.deepEqual(observedBatchSizes.sort((a, b) => a - b), [20, 20, 20]);
    assert.equal(nodeSim.stats().simulations, 3);
  } finally {
    EthSimulateV1Simulator.prototype.simulateStartupPrefixBatch = origBatch;
    if (prevHotItems === undefined) delete process.env.SEARCHER_STARTUP_BATCH_HOT_ITEMS_PER_CALL;
    else process.env.SEARCHER_STARTUP_BATCH_HOT_ITEMS_PER_CALL = prevHotItems;
    if (prevHotCalls === undefined) delete process.env.SEARCHER_STARTUP_BATCH_HOT_CALLS_PER_SIM;
    else process.env.SEARCHER_STARTUP_BATCH_HOT_CALLS_PER_SIM = prevHotCalls;
  }
});
