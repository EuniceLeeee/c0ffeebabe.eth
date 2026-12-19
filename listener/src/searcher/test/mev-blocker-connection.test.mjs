import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { MevBlockerWsCollector } from "../orderflow/mev-blocker-source.ts";

async function fixture(t, options = {}) {
  const server = createServer();
  const peers = new WebSocketServer({ noServer: true });
  const logs = [];
  let upgrade = 0;
  server.on("upgrade", (req, socket, head) => {
    if (++upgrade === options.stallUpgrade) {
      t.after(() => socket.destroy());
      return;
    }
    if (options.refuse) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    peers.handleUpgrade(req, socket, head, (peer) => peers.emit("connection", peer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const collector = new MevBlockerWsCollector({
    wsUrl: `ws://127.0.0.1:${server.address().port}`,
    allowLocalhostForTests: true,
    apiKey: "test-only-credential",
    rpcTimeoutMs: 150,
    idlePingMs: options.idlePingMs,
    pongTimeoutMs: 100,
    reconnectBaseMs: 15,
    onLog: (_, line) => logs.push(line),
  });
  t.after(async () => {
    await collector.stop();
    for (const peer of peers.clients) peer.terminate();
    peers.close();
    server.close();
    assert.doesNotMatch(logs.join("\n"), /test-only-credential|private-reason/);
  });
  async function subscription() {
    const [peer] = await once(peers, "connection");
    const [body] = await once(peer, "message");
    const { method, id } = JSON.parse(String(body));
    assert.equal(method, "eth_subscribe");
    return { peer, ack: () => peer.send(JSON.stringify({ id, result: "test-sub" })) };
  }
  return { collector, subscription, logs };
}

test("MEV Blocker requires subscription ACK and keeps a healthy stream on a single RPC timeout", { timeout: 4000 }, async (t) => {
  const { collector, subscription, logs } = await fixture(t);
  const peerReady = subscription();
  const started = collector.start();
  const { peer, ack } = await peerReady;
  const beforeAck = collector.isConnected();
  const earlyCancel = collector.cancelBundleOverWs("test");
  ack();
  await started;
  assert.equal(beforeAck, false);
  assert.equal(await earlyCancel, false);
  assert.equal(collector.isConnected(), true);
  const request = once(peer, "message");
  const timeout = assert.rejects(collector.cancelBundleOverWs("test"), /timeout/);
  await request;
  peer.send(JSON.stringify({ method: "eth_subscription", params: { result: {
    hash: "0x" + "01".repeat(32), from: "0x" + "12".repeat(20),
  } } }));
  await timeout;
  assert.equal(collector.txEventsReceived, 1);
  assert.equal(collector.isConnected(), true);
  assert.equal(collector.reconnectCount, 0);
  assert.equal(logs.some((l) => l.includes("phase=stream")), false);
});

test("MEV Blocker distinguishes HTTP upgrade rejection from a subscribed socket failure", { timeout: 4000 }, async (t) => {
  const { collector, logs } = await fixture(t, { refuse: true });
  await assert.rejects(collector.start(), /closed/);
  assert.match(logs.join("\n"), /phase=handshake .*http=503/);
});

test("MEV Blocker records an established TCP reset and resubscribes", { timeout: 4000 }, async (t) => {
  const { collector, subscription, logs } = await fixture(t);
  const first = subscription();
  const started = collector.start();
  const { peer, ack } = await first;
  ack();
  await started;
  const pong = once(peer, "pong");
  peer.ping();
  await pong;
  const next = subscription();
  peer._socket.resetAndDestroy();
  const second = await next;
  assert.match(logs.join("\n"), /phase=stream .*code=1006 .*transport=ECONNRESET/);
  assert.match(logs.join("\n"), /lastPingAgoMs=\d+/);
  assert.equal(collector.isConnected(), false);
  second.ack();
  const cancel = once(second.peer, "message");
  await t.waitFor(() => assert.ok(collector.isConnected()));
  const result = collector.cancelBundleOverWs("test");
  const [body] = await cancel;
  second.peer.send(JSON.stringify({ id: JSON.parse(String(body)).id, result: true }));
  assert.equal(await result, true);
});

test("MEV Blocker backs off across failed subscriptions and resets only after ACK", { timeout: 4000 }, async (t) => {
  const { collector, subscription, logs } = await fixture(t);
  const first = subscription();
  const failed = assert.rejects(collector.start(), /timeout/);
  await first;
  const second = subscription();
  await failed;
  await second;
  const { peer, ack } = await subscription();
  assert.equal(logs.filter((l) => l.includes("phase=subscribe") && l.includes("local=subscribe_timeout")).length, 2);
  assert.match(logs.join("\n"), /attempt=2/);
  ack();
  await t.waitFor(() => assert.ok(collector.isConnected()));
  const next = subscription();
  peer.close(1000, "private-reason");
  await next;
  assert.match(logs.join("\n"), /phase=stream .*code=1000 .*local=none/);
  assert.match(logs.at(-1), /attempt=1/);
});

test("a silent failed resubscription cannot block recovery or invalidate a newer subscription", { timeout: 4000 }, async (t) => {
  const { collector, subscription } = await fixture(t);
  const first = subscription();
  const started = collector.start();
  const { peer, ack } = await first;
  ack();
  await started;
  const retry = subscription();
  peer.close();
  const stale = await retry;
  stale.peer.pause(); // Never acknowledge the subscription or the closing handshake.
  const current = await subscription();
  current.ack();
  await t.waitFor(() => assert.ok(collector.isConnected()));
  const request = once(current.peer, "message");
  const result = collector.cancelBundleOverWs("test");
  const [body] = await request;
  if (stale.peer.readyState !== stale.peer.CLOSED) {
    const closed = once(stale.peer, "close");
    stale.peer.terminate();
    await closed;
  }
  current.peer.send(JSON.stringify({ id: JSON.parse(String(body)).id, result: true }));
  assert.equal(await result, true);
  assert.equal(collector.isConnected(), true);
  assert.equal(collector.reconnectCount, 2);
});

test("MEV Blocker recovery bounds a stalled HTTP upgrade before the subscription", { timeout: 2500 }, async (t) => {
  const { collector, subscription, logs } = await fixture(t, { stallUpgrade: 2 });
  const first = subscription();
  const started = collector.start();
  const { peer, ack } = await first;
  ack();
  await started;
  const retry = subscription();
  peer.close();
  const current = await retry;
  current.ack();
  await t.waitFor(() => assert.ok(collector.isConnected()));
  assert.match(logs.join("\n"), /phase=handshake .*local=handshake_timeout/);
  assert.equal(collector.reconnectCount, 2);
});

test("MEV Blocker keeps an idle responsive peer, replaces a silent peer without probing via RPC", { timeout: 3000 }, async (t) => {
  const { collector, subscription, logs } = await fixture(t, { idlePingMs: 80 });
  const first = subscription();
  const started = collector.start();
  const { peer, ack } = await first;
  const messages = [];
  peer.on("message", m => messages.push(String(m)));
  const ping = once(peer, "ping");
  ack();
  await started;
  await ping;
  await once(peer, "ping"); // The first Pong preserved this subscription.
  assert.equal(collector.reconnectCount, 0);
  peer.pause();
  const next = await subscription();
  next.ack();
  await t.waitFor(() => assert.ok(collector.isConnected()));
  assert.equal(collector.reconnectCount, 1);
  assert.deepEqual(messages, []);
  assert.match(logs.join("\n"), /phase=stream .*local=pong_timeout/);
});

test("a queued subscription ACK survives a local event loop stall beyond the timeout", { timeout: 3000 }, async (t) => {
  const { collector, subscription } = await fixture(t);
  const first = subscription();
  const started = collector.start();
  const { ack } = await first;
  ack();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  await started;
  assert.equal(collector.isConnected(), true);
  assert.equal(collector.reconnectCount, 0);
});

test("a busy local event loop must drain an already sent Pong before declaring a disconnect", { timeout: 3000 }, async (t) => {
  const { collector, subscription } = await fixture(t, { idlePingMs: 80 });
  const first = subscription();
  const started = collector.start();
  const { peer, ack } = await first;
  let probes = 0;
  peer.on("ping", () => {
    // ws sends its Pong before emitting ping. Simulate a long synchronous price pass.
    if (++probes === 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  });
  ack();
  await started;
  await t.waitFor(() => assert.ok(probes >= 2 || collector.reconnectCount > 0));
  assert.equal(collector.reconnectCount, 0);
  assert.equal(collector.isConnected(), true);
});
