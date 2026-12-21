import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import {
  createGzipJsonRpcProvider,
  createGzipRpcFetchRequest,
  isGzipRpcRequestsEnabled,
  isLoopbackRpcUrl,
  prepareGzipJsonRpcBuffer,
  prepareGzipJsonRpcFetchInit,
  shouldGzipRpcUrl,
} from "../../shared/rpc/gzip-json-rpc-provider.js";
import { postJsonRpc, type JsonRpcHttpTiming } from "../../shared/state/state-backend.js";
import { JsonRpcBlockScanStateReadBackend } from "../blockscan-state-read-backend.js";

test("isLoopbackRpcUrl classifies local vs external endpoints", () => {
  assert.equal(isLoopbackRpcUrl("http://127.0.0.1:8545"), true);
  assert.equal(isLoopbackRpcUrl("http://localhost:8545"), true);
  assert.equal(isLoopbackRpcUrl("http://[::1]:8545"), true);
  assert.equal(isLoopbackRpcUrl("http://0.0.0.0:8545"), true);
  assert.equal(isLoopbackRpcUrl("https://eth-mainnet.g.alchemy.com/v2/key"), false);
  assert.equal(isLoopbackRpcUrl("https://rpc.example.com"), false);
});

test("isGzipRpcRequestsEnabled defaults true and respects env override", () => {
  assert.equal(isGzipRpcRequestsEnabled({}), true);
  assert.equal(isGzipRpcRequestsEnabled({ SEARCHER_RPC_GZIP_REQUESTS: "1" }), true);
  assert.equal(isGzipRpcRequestsEnabled({ SEARCHER_RPC_GZIP_REQUESTS: "true" }), true);
  assert.equal(isGzipRpcRequestsEnabled({ SEARCHER_RPC_GZIP_REQUESTS: "0" }), false);
  assert.equal(isGzipRpcRequestsEnabled({ SEARCHER_RPC_GZIP_REQUESTS: "false" }), false);
  assert.throws(() => isGzipRpcRequestsEnabled({ SEARCHER_RPC_GZIP_REQUESTS: "maybe" }));
  assert.equal(
    shouldGzipRpcUrl("https://eth-mainnet.g.alchemy.com/v2/k", { SEARCHER_RPC_GZIP_REQUESTS: "0" }),
    false,
  );
  assert.equal(
    shouldGzipRpcUrl("http://127.0.0.1:8545", { SEARCHER_RPC_GZIP_REQUESTS: "1" }),
    false,
  );
});

test("prepareGzipJsonRpcFetchInit compresses large external JSON-RPC bodies and skips small/loopback", () => {
  const smallBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] });
  const extUrl = "https://eth-mainnet.g.alchemy.com/v2/demo";
  const small = prepareGzipJsonRpcFetchInit(extUrl, smallBody);
  assert.equal(small.compressed, false);
  assert.equal(small.headers["content-encoding"], undefined);
  assert.equal(small.body, smallBody);

  // Realistic ~50 KB varied hex bytecode stateOverrides payload (4-8x compressibility, like real BotVM)
  const realisticBytecode =
    "0x" +
    Array.from({ length: 3000 }, (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0") + "6040525f").join("");
  const largeBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "eth_simulateV1",
    params: [{ stateOverrides: { "0x1234": { code: realisticBytecode } } }],
  });
  const large = prepareGzipJsonRpcFetchInit(extUrl, largeBody);
  assert.equal(large.compressed, true);
  assert.equal(large.headers["content-encoding"], "gzip");
  assert.ok(large.body instanceof Uint8Array);
  assert.ok(large.body.byteLength < largeBody.length * 0.5);
  assert.equal(gunzipSync(large.body).toString("utf8"), largeBody);

  // Zip-bomb guard: >25x compression ratio (e.g. massive zero-padded ABI) skips gzip to avoid Alchemy HTTP 400
  const zipBombBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    method: "eth_simulateV1",
    params: [{ data: "0x" + "00".repeat(50_000) }],
  });
  const zipBomb = prepareGzipJsonRpcFetchInit(extUrl, zipBombBody);
  assert.equal(zipBomb.compressed, false);
  assert.equal(zipBomb.headers["content-encoding"], undefined);

  const localLarge = prepareGzipJsonRpcFetchInit("http://127.0.0.1:8545", largeBody);
  assert.equal(localLarge.compressed, false);
  assert.equal(localLarge.headers["content-encoding"], undefined);

  const disabledLarge = prepareGzipJsonRpcFetchInit(extUrl, largeBody, undefined, {
    env: { SEARCHER_RPC_GZIP_REQUESTS: "0" },
  });
  assert.equal(disabledLarge.compressed, false);
});

test("createGzipRpcFetchRequest preflightFunc survives clone() and avoids double compression", async () => {
  const req = createGzipRpcFetchRequest("https://eth-mainnet.g.alchemy.com/v2/demo");
  assert.equal(typeof req.preflightFunc, "function");

  const cloned = req.clone();
  assert.equal(typeof cloned.preflightFunc, "function");
  const largeJson = JSON.stringify({
    jsonrpc: "2.0",
    id: 7,
    method: "eth_simulateV1",
    params: [{ code: "0x" + Array.from({ length: 1200 }, (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0") + "ab12").join("") }],
  });
  cloned.body = Buffer.from(largeJson, "utf8");
  const afterFirst = await cloned.preflightFunc!(cloned);
  assert.equal(afterFirst.getHeader("content-encoding"), "gzip");
  assert.ok(afterFirst.body !== null);
  const compressedLen = afterFirst.body.byteLength;
  assert.ok(compressedLen < largeJson.length * 0.6);
  assert.equal(gunzipSync(afterFirst.body).toString("utf8"), largeJson);

  // Calling preflightFunc a second time must not double-compress.
  const afterSecond = await afterFirst.preflightFunc!(afterFirst);
  assert.equal(afterSecond.body!.byteLength, compressedLen);
});

test("createGzipJsonRpcProvider skips gzip on local loopback HTTP server", async () => {
  const seenEncodings: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    seenEncodings.push(req.headers["content-encoding"]);
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const reply = (item: { id: number; method: string }) => ({
        jsonrpc: "2.0",
        id: item.id,
        result: item.method === "eth_chainId" ? "0x1" : "0x1234",
      });
      const out = Array.isArray(parsed) ? parsed.map(reply) : reply(parsed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const provider = createGzipJsonRpcProvider(`http://127.0.0.1:${addr.port}`, 1, {
    staticNetwork: true,
    cacheTimeout: -1,
  });
  try {
    const res = await provider.send("eth_simulateV1", [{ data: "0x" + "aa".repeat(2000) }]);
    assert.equal(res, "0x1234");
    assert.ok(seenEncodings.length >= 1);
    assert.ok(seenEncodings.every((enc) => enc === undefined));
  } finally {
    provider.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("prepareGzipJsonRpcBuffer returns gzipped Buffer for large external JSON-RPC and raw Buffer for small/loopback", () => {
  const extUrl = "https://eth-mainnet.g.alchemy.com/v2/demo";
  const largeBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "eth_simulateV1",
    params: [{ stateOverrides: { "0x1234": { code: "0x" + Array.from({ length: 3000 }, (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0") + "6040525f").join("") } } }],
  });

  const gz = prepareGzipJsonRpcBuffer(extUrl, largeBody);
  assert.equal(gz.compressed, true);
  assert.ok(Buffer.isBuffer(gz.body));
  assert.equal(gz.rawBytes, Buffer.byteLength(largeBody, "utf8"));
  assert.ok(gz.body.byteLength < gz.rawBytes * 0.5);
  assert.equal(gunzipSync(gz.body).toString("utf8"), largeBody);

  const local = prepareGzipJsonRpcBuffer("http://127.0.0.1:8545", largeBody);
  assert.equal(local.compressed, false);
  assert.equal(local.body.toString("utf8"), largeBody);

  const disabled = prepareGzipJsonRpcBuffer(extUrl, largeBody, {
    env: { SEARCHER_RPC_GZIP_REQUESTS: "0" },
  });
  assert.equal(disabled.compressed, false);
  assert.equal(disabled.body.toString("utf8"), largeBody);
});

test("postJsonRpc skips gzip on loopback server and preserves exact wire requestBytes timing", async () => {
  const seenEncodings: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    seenEncodings.push(req.headers["content-encoding"]);
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: "0x1" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const payload = {
    jsonrpc: "2.0" as const,
    id: 42,
    method: "eth_simulateV1",
    params: [{ data: "0x" + "ab".repeat(2500) }],
  };
  let timing: JsonRpcHttpTiming | undefined;
  try {
    const res = await postJsonRpc(
      `http://127.0.0.1:${addr.port}`,
      payload,
      AbortSignal.timeout(5_000),
      (t) => { timing = t; },
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { jsonrpc: "2.0", id: 42, result: "0x1" });
    assert.deepEqual(seenEncodings, [undefined]);
    assert.equal(timing?.requestBytes, Buffer.byteLength(JSON.stringify(payload), "utf8"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("JsonRpcBlockScanStateReadBackend compresses large external RPC batches with gzip when enabled", async () => {
  const sourceBlockHash = "0x" + "11".repeat(32);
  const observed: Array<{ method: string; encoding: string | undefined; wireBytes: number; decodedLen: number }> = [];
  const fakeFetch: typeof fetch = (async (_url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const encoding = headers["content-encoding"];
    const rawBuf =
      typeof init?.body === "string"
        ? Buffer.from(init.body, "utf8")
        : Buffer.from(init?.body as Uint8Array);
    const jsonText = encoding === "gzip" ? gunzipSync(rawBuf).toString("utf8") : rawBuf.toString("utf8");
    const parsed = JSON.parse(jsonText) as Array<{ id: number; method: string }>;
    observed.push({
      method: parsed[0]?.method ?? "",
      encoding,
      wireBytes: rawBuf.byteLength,
      decodedLen: jsonText.length,
    });
    return new Response(
      JSON.stringify(
        parsed.map((item) => ({
          jsonrpc: "2.0",
          id: item.id,
          result: item.method === "eth_getBlockByNumber" ? { hash: sourceBlockHash } : "0x1234",
        })),
      ),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const extBackend = new JsonRpcBlockScanStateReadBackend("https://eth-mainnet.g.alchemy.com/v2/demo", {
    maxBatchSize: 50,
    multicallMode: "rpc-batch",
    fetchImpl: fakeFetch,
    gzipRequests: true,
  });
  const reads = Array.from({ length: 20 }, (_, i) => ({
    id: `r-${i}`,
    sourceBlock: 26_000_000,
    sourceBlockHash,
    to: "0x" + String(i + 1).padStart(40, "0"),
    data: "0x70a08231" + "00".repeat(64),
    transport: "rpc-batch" as const,
  }));
  const results = await extBackend.readBatch("effective-mid", reads, {
    sourceBlock: 26_000_000,
    sourceBlockHash,
    sourceGeneration: 1,
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(results.length, 20);
  assert.ok(results.every((r) => r.ok && r.data === "0x1234"));
  const extCallBatch = observed.find((x) => x.method === "eth_call");
  assert.ok(extCallBatch, "expected external eth_call batch");
  assert.equal(extCallBatch.encoding, "gzip");
  assert.ok(extCallBatch.wireBytes < extCallBatch.decodedLen * 0.35);

  const localBackend = new JsonRpcBlockScanStateReadBackend("http://127.0.0.1:8545", {
    maxBatchSize: 50,
    multicallMode: "rpc-batch",
    fetchImpl: fakeFetch,
    gzipRequests: true,
  });
  await localBackend.readBatch("effective-mid", reads, {
    sourceBlock: 26_000_000,
    sourceBlockHash,
    sourceGeneration: 1,
    signal: AbortSignal.timeout(5_000),
  });
  const callBatches = observed.filter((x) => x.method === "eth_call");
  assert.equal(callBatches.length, 2);
  assert.equal(callBatches[1]!.encoding, undefined);
});
