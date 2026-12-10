import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import {
  createGzipJsonRpcProvider,
  createGzipRpcFetchRequest,
  isGzipRpcRequestsEnabled,
  isLoopbackRpcUrl,
  prepareGzipJsonRpcFetchInit,
  shouldGzipRpcUrl,
} from "../../shared/rpc/gzip-json-rpc-provider.js";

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

  // Realistic ~50 KB hex bytecode stateOverrides payload
  const largeBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "eth_simulateV1",
    params: [{ stateOverrides: { "0x1234": { code: "0x" + "60806040525f80fd".repeat(3000) } } }],
  });
  const large = prepareGzipJsonRpcFetchInit(extUrl, largeBody);
  assert.equal(large.compressed, true);
  assert.equal(large.headers["content-encoding"], "gzip");
  assert.ok(large.body instanceof Uint8Array);
  assert.ok(large.body.byteLength < largeBody.length * 0.25);
  assert.equal(gunzipSync(large.body).toString("utf8"), largeBody);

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
    params: [{ code: "0x" + "ab12cd34".repeat(1500) }],
  });
  cloned.body = Buffer.from(largeJson, "utf8");
  const afterFirst = await cloned.preflightFunc!(cloned);
  assert.equal(afterFirst.getHeader("content-encoding"), "gzip");
  assert.ok(afterFirst.body !== null);
  const compressedLen = afterFirst.body.byteLength;
  assert.ok(compressedLen < largeJson.length * 0.25);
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
