//! Wave R2 Track 3 (Stage 6.5.2) Integration Tests:
//! Live-First Synchronized 3-Entrypoint `BlockFeed` (`LiveBlockFeed`, `ReplayBlockFeed`, `AcceptBlockFeed`).
//!
//! 0 Alchemy CU: all live network tests run against real local `127.0.0.1:0` TCP mock servers
//! (Beacon SSE + EL JSON-RPC + Reth WS `newHeads`), and offline replay tests run against real
//! `input-journal.zst` files (zero legacy `headers.jsonl` or SQLite replay loaders).

#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alloy_primitives::B256;
use futures_util::{SinkExt, StreamExt};
use mev_contracts::{
    AsyncInputJournalWriter, BlockEvent, BlockFeed, BlockFeedSource, BlockHeaderSummary,
    InputJournalHeader, InputJournalRecord, InputJournalRecordKind, InputJournalSource,
    RebasedWall1xClock, ReplayTimingMode, RuntimeClock, SystemClock, VirtualClock,
};
use mev_streams::block_feed::{
    AcceptBlockFeed, BlockFeedError, LiveBlockFeed, LiveBlockFeedConfig, ReplayBlockFeed,
    ReplayBlockFeedOptions,
};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, Notify};
use tokio_tungstenite::tungstenite::protocol::Message;

const SEALED_ACCEPTANCE_DIR: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-sealed-acceptance";

fn make_header(number: u64, hash_byte: u8, parent_byte: u8, slot: Option<u64>) -> BlockHeaderSummary {
    BlockHeaderSummary {
        number,
        hash: B256::repeat_byte(hash_byte),
        parent_hash: B256::repeat_byte(parent_byte),
        timestamp_sec: 1_798_200_000 + number * 12,
        base_fee_per_gas_wei: 12_500_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        slot,
    }
}

fn header_to_rpc_json(h: &BlockHeaderSummary) -> Value {
    json!({
        "number": format!("0x{:x}", h.number),
        "hash": format!("{:#x}", h.hash),
        "parentHash": format!("{:#x}", h.parent_hash),
        "timestamp": format!("0x{:x}", h.timestamp_sec),
        "baseFeePerGas": format!("0x{:x}", h.base_fee_per_gas_wei),
        "gasLimit": format!("0x{:x}", h.gas_limit),
        "gasUsed": format!("0x{:x}", h.gas_used),
    })
}

/// Reads an HTTP/1.1 request from a loopback TCP socket and returns `(request_line, body_bytes)`.
async fn read_http_request(socket: &mut tokio::net::TcpStream) -> Option<(String, Vec<u8>)> {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 1024];
    let header_end;
    loop {
        let n = socket.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
    }

    let head_str = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let request_line = head_str.lines().next().unwrap_or_default().to_string();
    let mut content_len: usize = 0;
    for line in head_str.lines().skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse::<usize>().unwrap_or(0);
            }
        }
    }

    while buf.len() < header_end + content_len {
        let n = socket.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let body = buf[header_end..buf.len().min(header_end + content_len)].to_vec();
    Some((request_line, body))
}

/// Spawns a local loopback mock EL JSON-RPC server answering `eth_getBlockByHash` & `eth_getBlockByNumber`.
async fn spawn_mock_el_rpc(
    headers_by_hash: Arc<Mutex<HashMap<B256, BlockHeaderSummary>>>,
    latest: Arc<Mutex<Option<BlockHeaderSummary>>>,
) -> (String, Arc<AtomicU64>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock el rpc");
    let addr = listener.local_addr().expect("local addr");
    let calls = Arc::new(AtomicU64::new(0));
    let calls_c = Arc::clone(&calls);

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let by_hash = Arc::clone(&headers_by_hash);
            let latest_c = Arc::clone(&latest);
            let calls_inner = Arc::clone(&calls_c);
            tokio::spawn(async move {
                let Some((_req_line, body)) = read_http_request(&mut socket).await else {
                    return;
                };
                calls_inner.fetch_add(1, Ordering::Relaxed);
                let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let id = req.get("id").cloned().unwrap_or(json!(1));
                let method = req.get("method").and_then(Value::as_str).unwrap_or("");
                let result = match method {
                    "eth_getBlockByHash" => {
                        let hash_str = req
                            .get("params")
                            .and_then(|p| p.get(0))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let parsed = hash_str
                            .strip_prefix("0x")
                            .and_then(|h| hex::decode(h).ok())
                            .filter(|b| b.len() == 32)
                            .map(|b| B256::from_slice(&b));
                        let found = parsed.and_then(|h| {
                            by_hash
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .get(&h)
                                .cloned()
                        });
                        match found {
                            Some(hdr) => header_to_rpc_json(&hdr),
                            None => Value::Null,
                        }
                    }
                    "eth_getBlockByNumber" => {
                        let tag = req
                            .get("params")
                            .and_then(|p| p.get(0))
                            .and_then(Value::as_str)
                            .unwrap_or("latest");
                        let found = if tag == "latest" {
                            latest_c.lock().unwrap_or_else(|e| e.into_inner()).clone()
                        } else if let Some(hex_num) = tag.strip_prefix("0x") {
                            u64::from_str_radix(hex_num, 16).ok().and_then(|num| {
                                by_hash
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .values()
                                    .find(|h| h.number == num)
                                    .cloned()
                            })
                        } else {
                            None
                        };
                        match found {
                            Some(hdr) => header_to_rpc_json(&hdr),
                            None => Value::Null,
                        }
                    }
                    _ => Value::Null,
                };
                let resp_body = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": result,
                })
                .to_string();
                let http_resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                let _ = socket.write_all(http_resp.as_bytes()).await;
                let _ = socket.flush().await;
            });
        }
    });

    (format!("http://{addr}"), calls, handle)
}

/// Spawns a local loopback mock Beacon SSE server that broadcasts `event: head` SSE frames to connected clients.
async fn spawn_mock_beacon_sse() -> (
    String,
    broadcast::Sender<String>,
    Arc<AtomicUsize>,
    Arc<Notify>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock beacon sse");
    let addr = listener.local_addr().expect("local addr");
    let (tx, _rx) = broadcast::channel::<String>(64);
    let tx_clone = tx.clone();
    let conn_count = Arc::new(AtomicUsize::new(0));
    let conn_count_c = Arc::clone(&conn_count);
    let connected_notify = Arc::new(Notify::new());
    let connected_notify_c = Arc::clone(&connected_notify);

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let mut rx = tx_clone.subscribe();
            let cc = Arc::clone(&conn_count_c);
            let notify = Arc::clone(&connected_notify_c);
            tokio::spawn(async move {
                let Some((req_line, _)) = read_http_request(&mut socket).await else {
                    return;
                };
                if !req_line.contains("/eth/v1/events?topics=head") {
                    let _ = socket
                        .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                    return;
                }
                let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
                if socket.write_all(header.as_bytes()).await.is_err() || socket.flush().await.is_err() {
                    return;
                }
                cc.fetch_add(1, Ordering::SeqCst);
                notify.notify_waiters();

                while let Ok(frame) = rx.recv().await {
                    if frame == "__CLOSE__" {
                        break;
                    }
                    if socket.write_all(frame.as_bytes()).await.is_err()
                        || socket.flush().await.is_err()
                    {
                        break;
                    }
                }
            });
        }
    });

    (format!("http://{addr}"), tx, conn_count, connected_notify, handle)
}

/// Spawns a local loopback mock Reth WS `newHeads` server that broadcasts subscribed headers.
async fn spawn_mock_ws_new_heads() -> (
    String,
    broadcast::Sender<Value>,
    Arc<AtomicUsize>,
    Arc<Notify>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock ws");
    let addr = listener.local_addr().expect("local addr");
    let (tx, _rx) = broadcast::channel::<Value>(64);
    let tx_clone = tx.clone();
    let conn_count = Arc::new(AtomicUsize::new(0));
    let conn_count_c = Arc::clone(&conn_count);
    let sub_notify = Arc::new(Notify::new());
    let sub_notify_c = Arc::clone(&sub_notify);

    let handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let _ = stream.set_nodelay(true);
            let mut rx = tx_clone.subscribe();
            let cc = Arc::clone(&conn_count_c);
            let notify = Arc::clone(&sub_notify_c);
            tokio::spawn(async move {
                let Ok(ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let (mut write, mut read) = ws.split();

                // Expect eth_subscribe(["newHeads"])
                let Some(Ok(Message::Text(txt))) = read.next().await else {
                    return;
                };
                let parsed: Value = serde_json::from_str(txt.as_str()).unwrap_or(Value::Null);
                if parsed.get("method").and_then(Value::as_str) != Some("eth_subscribe") {
                    return;
                }
                let sub_id = "0xsub01";
                let ack = json!({"jsonrpc": "2.0", "id": 1, "result": sub_id});
                if write.send(Message::Text(ack.to_string().into())).await.is_err() {
                    return;
                }
                let _ = write.flush().await;
                cc.fetch_add(1, Ordering::SeqCst);
                notify.notify_waiters();

                loop {
                    tokio::select! {
                        biased;
                        incoming = read.next() => match incoming {
                            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                            _ => {}
                        },
                        hdr = rx.recv() => match hdr {
                            Ok(val) => {
                                let notif = json!({
                                    "jsonrpc": "2.0",
                                    "method": "eth_subscription",
                                    "params": {
                                        "subscription": sub_id,
                                        "result": val,
                                    }
                                });
                                if write.send(Message::Text(notif.to_string().into())).await.is_err()
                                    || write.flush().await.is_err()
                                {
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                }
            });
        }
    });

    (format!("ws://{addr}"), tx, conn_count, sub_notify, handle)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_beacon_sse_and_ws_new_heads_race_dedup_first_arrival_wins() {
    let h1 = make_header(26_708_700, 0xa1, 0xa0, Some(11_000_001));
    let h2 = make_header(26_708_701, 0xa2, 0xa1, Some(11_000_002));

    let map = Arc::new(Mutex::new(HashMap::from([
        (h1.hash, h1.clone()),
        (h2.hash, h2.clone()),
    ])));
    let latest = Arc::new(Mutex::new(Some(h1.clone())));
    let (el_url, el_calls, el_handle) = spawn_mock_el_rpc(map, latest).await;
    let (beacon_url, beacon_tx, _beacon_conns, beacon_ready, beacon_handle) =
        spawn_mock_beacon_sse().await;
    let (ws_url, ws_tx, _ws_conns, ws_ready, ws_handle) = spawn_mock_ws_new_heads().await;

    let clock = Arc::new(VirtualClock::new(1_798_200_500_000));
    let cfg = LiveBlockFeedConfig {
        beacon_sse_url: Some(beacon_url),
        reth_ws_url: Some(ws_url),
        el_rpc_url: Some(el_url),
        reconnect_base_ms: 25,
        reconnect_max_ms: 200,
        handshake_timeout_ms: 2_000,
        el_rpc_timeout_ms: 2_000,
        ws_head_watchdog_ms: 0,
        custom_tls_ca_pem: None,
        channel_capacity: 64,
        ..LiveBlockFeedConfig::default()
    };
    let mut feed = LiveBlockFeed::with_config(cfg, Arc::clone(&clock) as Arc<dyn RuntimeClock>);
    feed.start().expect("start live block feed");

    // Wait for both transports to connect concurrently
    tokio::time::timeout(Duration::from_secs(3), async {
        while !feed.metrics().beacon_connected {
            beacon_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        while !feed.metrics().ws_connected {
            ws_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("both beacon SSE and WS newHeads connected");

    // Race #1: Beacon SSE arrives FIRST -> fetches EL header via eth_getBlockByHash -> wins!
    let sse_frame_1 = format!(
        "event: head\ndata: {{\"slot\":\"11000001\",\"block\":\"{:#x}\",\"execution_optimistic\":false}}\n\n",
        h1.hash
    );
    let _ = beacon_tx.send(sse_frame_1);

    let ev1 = tokio::time::timeout(Duration::from_secs(3), feed.next_event(clock.as_ref()))
        .await
        .expect("ev1 timeout")
        .expect("ev1 present");
    match ev1 {
        BlockEvent::NewHead {
            header,
            source,
            execution_epoch,
            received_at_ms,
        } => {
            assert_eq!(header.number, h1.number);
            assert_eq!(header.hash, h1.hash);
            assert_eq!(header.slot, Some(11_000_001));
            assert_eq!(source, BlockFeedSource::BeaconSse);
            assert_eq!(execution_epoch, 1);
            assert_eq!(received_at_ms, 1_798_200_500_000);
        }
        other => panic!("expected BeaconSse NewHead, got {other:?}"),
    }
    assert!(el_calls.load(Ordering::Relaxed) >= 1, "Beacon SSE must have called eth_getBlockByHash");

    // Now WS `newHeads` emits the EXACT SAME block (h1) -> must be deduplicated!
    let _ = ws_tx.send(header_to_rpc_json(&h1));
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(feed.metrics().tracker.duplicates_dropped, 1);
    assert_eq!(feed.current_execution_epoch(), 1);

    // Race #2: WS `newHeads` arrives FIRST for h2 -> wins! Then Beacon SSE emits h2 -> deduplicated!
    clock.advance_ms(12_000);
    let _ = ws_tx.send(header_to_rpc_json(&h2));

    let ev2 = tokio::time::timeout(Duration::from_secs(3), feed.next_event(clock.as_ref()))
        .await
        .expect("ev2 timeout")
        .expect("ev2 present");
    match ev2 {
        BlockEvent::NewHead {
            header,
            source,
            execution_epoch,
            received_at_ms,
        } => {
            assert_eq!(header.number, h2.number);
            assert_eq!(header.hash, h2.hash);
            assert_eq!(source, BlockFeedSource::RethNewHeads);
            assert_eq!(execution_epoch, 2);
            assert_eq!(received_at_ms, 1_798_200_512_000);
        }
        other => panic!("expected RethNewHeads NewHead, got {other:?}"),
    }

    let sse_frame_2 = format!(
        "event: head\ndata: {{\"slot\":\"11000002\",\"block\":\"{:#x}\",\"execution_optimistic\":false}}\n\n",
        h2.hash
    );
    let _ = beacon_tx.send(sse_frame_2);
    tokio::time::sleep(Duration::from_millis(60)).await;

    // Verify ZERO extra event was emitted for duplicate h2.
    let no_dup = tokio::time::timeout(Duration::from_millis(80), feed.next_event(clock.as_ref())).await;
    assert!(no_dup.is_err(), "duplicate h2 must NOT emit a second NewHead");

    let metrics = feed.metrics();
    assert_eq!(metrics.tracker.new_heads_emitted, 2);
    assert_eq!(metrics.tracker.duplicates_dropped, 2);
    assert_eq!(metrics.tracker.beacon_wins, 1);
    assert_eq!(metrics.tracker.reth_ws_wins, 1);

    feed.shutdown();
    el_handle.abort();
    beacon_handle.abort();
    ws_handle.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_same_height_reorg_and_parent_hash_discontinuity_emit_immediate_reorg() {
    let h100_a = make_header(100, 0xaa, 0x99, Some(1000));
    let h100_b = make_header(100, 0xbb, 0x99, Some(1000)); // same-height reorg Hash-A -> Hash-B
    let h101_fork = make_header(101, 0xdd, 0xcc, Some(1001)); // parent_hash 0xcc != 0xbb
    let h102_ok = make_header(102, 0xee, 0xdd, Some(1002)); // canonical extension off 0xdd

    let map = Arc::new(Mutex::new(HashMap::from([
        (h100_a.hash, h100_a.clone()),
        (h100_b.hash, h100_b.clone()),
        (h101_fork.hash, h101_fork.clone()),
        (h102_ok.hash, h102_ok.clone()),
    ])));
    let latest = Arc::new(Mutex::new(Some(h100_a.clone())));
    let (el_url, _el_calls, el_handle) = spawn_mock_el_rpc(map, latest).await;
    let (beacon_url, beacon_tx, _bc, beacon_ready, beacon_handle) = spawn_mock_beacon_sse().await;
    let (ws_url, ws_tx, _wc, ws_ready, ws_handle) = spawn_mock_ws_new_heads().await;

    let clock = Arc::new(VirtualClock::new(1_798_300_000_000));
    let cfg = LiveBlockFeedConfig {
        beacon_sse_url: Some(beacon_url),
        reth_ws_url: Some(ws_url),
        el_rpc_url: Some(el_url),
        reconnect_base_ms: 25,
        reconnect_max_ms: 200,
        handshake_timeout_ms: 2_000,
        el_rpc_timeout_ms: 2_000,
        ws_head_watchdog_ms: 0,
        custom_tls_ca_pem: None,
        channel_capacity: 64,
        ..LiveBlockFeedConfig::default()
    };
    let mut feed = LiveBlockFeed::with_config(cfg, Arc::clone(&clock) as Arc<dyn RuntimeClock>);
    feed.start().expect("start feed");

    tokio::time::timeout(Duration::from_secs(3), async {
        while !feed.metrics().beacon_connected {
            beacon_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        while !feed.metrics().ws_connected {
            ws_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("connected");

    // 1. Initial block 100 (Hash-A) via WS
    let _ = ws_tx.send(header_to_rpc_json(&h100_a));
    let ev1 = tokio::time::timeout(Duration::from_secs(2), feed.next_event(clock.as_ref()))
        .await
        .expect("ev1")
        .expect("some");
    assert!(matches!(
        ev1,
        BlockEvent::NewHead { header, execution_epoch: 1, .. } if header.hash == h100_a.hash
    ));

    // 2. Same-height Reorg (Hash-A -> Hash-B) via WS
    clock.advance_ms(500);
    let _ = ws_tx.send(header_to_rpc_json(&h100_b));
    let ev2 = tokio::time::timeout(Duration::from_secs(2), feed.next_event(clock.as_ref()))
        .await
        .expect("ev2")
        .expect("some");
    match ev2 {
        BlockEvent::Reorg {
            old_head_hash,
            new_head,
            source,
            execution_epoch,
            received_at_ms,
        } => {
            assert_eq!(old_head_hash, h100_a.hash);
            assert_eq!(new_head.number, 100);
            assert_eq!(new_head.hash, h100_b.hash);
            assert_eq!(source, BlockFeedSource::RethNewHeads);
            assert_eq!(execution_epoch, 2);
            assert_eq!(received_at_ms, 1_798_300_000_500);
        }
        other => panic!("expected same-height Reorg, got {other:?}"),
    }

    // 3. Fork parent-hash mismatch (height 101, parent 0xcc != 0xbb) via Beacon SSE
    clock.advance_ms(11_500);
    let _ = beacon_tx.send(format!(
        "event: head\ndata: {{\"slot\":\"1001\",\"block\":\"{:#x}\"}}\n\n",
        h101_fork.hash
    ));
    let ev3 = tokio::time::timeout(Duration::from_secs(2), feed.next_event(clock.as_ref()))
        .await
        .expect("ev3")
        .expect("some");
    match ev3 {
        BlockEvent::Reorg {
            old_head_hash,
            new_head,
            source,
            execution_epoch,
            ..
        } => {
            assert_eq!(old_head_hash, h100_b.hash);
            assert_eq!(new_head.number, 101);
            assert_eq!(new_head.hash, h101_fork.hash);
            assert_eq!(new_head.parent_hash, B256::repeat_byte(0xcc));
            assert_eq!(source, BlockFeedSource::BeaconSse);
            assert_eq!(execution_epoch, 3);
        }
        other => panic!("expected parent-hash discontinuity Reorg, got {other:?}"),
    }

    // 4. Subsequent canonical extension 102 (parent 0xdd == last) -> NewHead
    clock.advance_ms(12_000);
    let _ = ws_tx.send(header_to_rpc_json(&h102_ok));
    let ev4 = tokio::time::timeout(Duration::from_secs(2), feed.next_event(clock.as_ref()))
        .await
        .expect("ev4")
        .expect("some");
    assert!(matches!(
        ev4,
        BlockEvent::NewHead { header, execution_epoch: 4, .. } if header.number == 102 && header.hash == h102_ok.hash
    ));

    assert_eq!(feed.current_execution_epoch(), 4);
    assert_eq!(feed.metrics().tracker.reorgs_emitted, 2);

    feed.shutdown();
    el_handle.abort();
    beacon_handle.abort();
    ws_handle.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_disconnect_and_exponential_backoff_reconnect_both_beacon_sse_and_ws() {
    // 1. Custom flaky Beacon SSE server:
    //    attempt 1: sends h200 inline and drops connection immediately
    //    attempt 2: responds HTTP 503 (triggers backoff doubling: 20ms -> 40ms!)
    //    attempt 3: stays open and sends h201 inline
    let h200 = make_header(200, 0x20, 0x1f, Some(2000));
    let h201 = make_header(201, 0x21, 0x20, Some(2001));
    let beacon_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind flaky beacon");
    let beacon_addr = beacon_listener.local_addr().expect("addr");
    let beacon_attempts = Arc::new(AtomicUsize::new(0));
    let beacon_attempts_c = Arc::clone(&beacon_attempts);
    let h200_c = h200.clone();
    let h201_c = h201.clone();
    let beacon_srv = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = beacon_listener.accept().await else {
                break;
            };
            let attempt = beacon_attempts_c.fetch_add(1, Ordering::SeqCst) + 1;
            let h200_s = h200_c.clone();
            let h201_s = h201_c.clone();
            tokio::spawn(async move {
                let Some(_) = read_http_request(&mut socket).await else {
                    return;
                };
                if attempt == 1 {
                    let body = format!(
                        "event: head\ndata: {}\n\n",
                        json!({
                            "slot": "2000",
                            "block": format!("{:#x}", h200_s.hash),
                            "header": header_to_rpc_json(&h200_s),
                        })
                    );
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{body}"
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                    let _ = socket.flush().await;
                    // Immediately drop TCP stream -> triggers reconnect #1 (backoff = 20ms)
                } else if attempt == 2 {
                    // Reject with 503 -> triggers reconnect #2 with doubled backoff (40ms)!
                    let _ = socket
                        .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                    let _ = socket.flush().await;
                } else {
                    let body = format!(
                        "event: head\ndata: {}\n\n",
                        json!({
                            "slot": "2001",
                            "block": format!("{:#x}", h201_s.hash),
                            "header": header_to_rpc_json(&h201_s),
                        })
                    );
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{body}"
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                    let _ = socket.flush().await;
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            });
        }
    });

    // 2. Custom flaky WS `newHeads` server:
    //    attempt 1: subscribes, sends h300, closes socket
    //    attempt 2: accepts TCP and immediately drops before WS handshake (forces backoff doubling!)
    //    attempt 3: subscribes, sends h301, stays open
    let h300 = make_header(300, 0x30, 0x2f, None);
    let h301 = make_header(301, 0x31, 0x30, None);
    let ws_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind flaky ws");
    let ws_addr = ws_listener.local_addr().expect("addr");
    let ws_attempts = Arc::new(AtomicUsize::new(0));
    let ws_attempts_c = Arc::clone(&ws_attempts);
    let h300_c = h300.clone();
    let h301_c = h301.clone();
    let ws_srv = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = ws_listener.accept().await else {
                break;
            };
            let attempt = ws_attempts_c.fetch_add(1, Ordering::SeqCst) + 1;
            let h300_s = h300_c.clone();
            let h301_s = h301_c.clone();
            tokio::spawn(async move {
                if attempt == 2 {
                    drop(stream); // Immediate handshake failure -> backoff doubles!
                    return;
                }
                let Ok(ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let (mut write, mut read) = ws.split();
                let Some(Ok(Message::Text(_))) = read.next().await else {
                    return;
                };
                let sub_id = format!("0xsub{attempt}");
                let _ = write
                    .send(Message::Text(
                        json!({"jsonrpc":"2.0","id":1,"result": sub_id}).to_string().into(),
                    ))
                    .await;
                let hdr = if attempt == 1 { h300_s } else { h301_s };
                let notif = json!({
                    "jsonrpc": "2.0",
                    "method": "eth_subscription",
                    "params": { "subscription": sub_id, "result": header_to_rpc_json(&hdr) }
                });
                let _ = write.send(Message::Text(notif.to_string().into())).await;
                let _ = write.flush().await;
                if attempt == 1 {
                    let _ = write.send(Message::Close(None)).await;
                    let _ = write.flush().await;
                } else {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            });
        }
    });

    // Test Beacon SSE reconnect + exponential backoff
    let clock = Arc::new(SystemClock);
    let mut beacon_feed = LiveBlockFeed::with_config(
        LiveBlockFeedConfig {
            beacon_sse_url: Some(format!("http://{beacon_addr}")),
            reth_ws_url: None,
            el_rpc_url: None,
            reconnect_base_ms: 20,
            reconnect_max_ms: 200,
            handshake_timeout_ms: 1_000,
            el_rpc_timeout_ms: 1_000,
            ws_head_watchdog_ms: 0,
            custom_tls_ca_pem: None,
            channel_capacity: 32,
            ..LiveBlockFeedConfig::default()
        },
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
    );
    let b_ev1 = tokio::time::timeout(Duration::from_secs(3), beacon_feed.next_event(clock.as_ref()))
        .await
        .expect("b_ev1")
        .expect("some");
    let b_ev2 = tokio::time::timeout(Duration::from_secs(3), beacon_feed.next_event(clock.as_ref()))
        .await
        .expect("b_ev2")
        .expect("some");
    assert!(matches!(b_ev1, BlockEvent::NewHead { header, .. } if header.number == 200));
    assert!(matches!(b_ev2, BlockEvent::NewHead { header, .. } if header.number == 201));
    let bm = beacon_feed.metrics();
    assert!(bm.beacon_connects >= 2, "expected >=2 beacon connects, got {bm:?}");
    assert!(bm.beacon_reconnects >= 2, "expected >=2 beacon reconnects, got {bm:?}");
    assert!(
        bm.last_beacon_backoff_ms >= 40,
        "expected exponential backoff >= 40ms (doubled from 20ms), got {}",
        bm.last_beacon_backoff_ms
    );
    beacon_feed.shutdown();

    // Test WS `newHeads` reconnect + exponential backoff
    let mut ws_feed = LiveBlockFeed::with_config(
        LiveBlockFeedConfig {
            beacon_sse_url: None,
            reth_ws_url: Some(format!("ws://{ws_addr}")),
            el_rpc_url: None,
            reconnect_base_ms: 20,
            reconnect_max_ms: 200,
            handshake_timeout_ms: 1_000,
            el_rpc_timeout_ms: 1_000,
            ws_head_watchdog_ms: 0,
            custom_tls_ca_pem: None,
            channel_capacity: 32,
            ..LiveBlockFeedConfig::default()
        },
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
    );
    let w_ev1 = tokio::time::timeout(Duration::from_secs(3), ws_feed.next_event(clock.as_ref()))
        .await
        .expect("w_ev1")
        .expect("some");
    let w_ev2 = tokio::time::timeout(Duration::from_secs(3), ws_feed.next_event(clock.as_ref()))
        .await
        .expect("w_ev2")
        .expect("some");
    assert!(matches!(w_ev1, BlockEvent::NewHead { header, .. } if header.number == 300));
    assert!(matches!(w_ev2, BlockEvent::NewHead { header, .. } if header.number == 301));
    let wm = ws_feed.metrics();
    assert!(wm.ws_connects >= 2, "expected >=2 ws connects, got {wm:?}");
    assert!(wm.ws_reconnects >= 2, "expected >=2 ws reconnects, got {wm:?}");
    assert!(
        wm.last_ws_backoff_ms >= 40,
        "expected WS exponential backoff >= 40ms (doubled from 20ms), got {}",
        wm.last_ws_backoff_ms
    );
    ws_feed.shutdown();

    beacon_srv.abort();
    ws_srv.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_ws_rfc6455_ping_pong_under_5ms_and_never_resets_business_watchdog_r16_r26() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind ping ws");
    let addr = listener.local_addr().expect("addr");
    let ping_rtts_us = Arc::new(Mutex::new(Vec::<u64>::new()));
    let ping_rtts_c = Arc::clone(&ping_rtts_us);
    let server_conns = Arc::new(AtomicUsize::new(0));
    let server_conns_c = Arc::clone(&server_conns);

    let srv = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let _ = stream.set_nodelay(true);
            let conn_idx = server_conns_c.fetch_add(1, Ordering::SeqCst) + 1;
            let rtts = Arc::clone(&ping_rtts_c);
            tokio::spawn(async move {
                let Ok(ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let (mut write, mut read) = ws.split();
                let Some(Ok(Message::Text(_))) = read.next().await else {
                    return;
                };
                let _ = write
                    .send(Message::Text(
                        json!({"jsonrpc":"2.0","id":1,"result":"0xpingSub"}).to_string().into(),
                    ))
                    .await;
                let _ = write.flush().await;

                if conn_idx == 1 {
                    // Blast 35 RFC 6455 Ping frames interleaved with bursts of non-head noise frames
                    // to verify < 5 ms Ping->Pong under load, NEVER sending a business `newHeads`
                    // frame so the 180ms business head watchdog MUST trip!
                    for i in 0u32..35 {
                        for j in 0u32..5 {
                            let _ = write
                                .send(Message::Text(
                                    json!({"jsonrpc":"2.0","method":"eth_noop","params":{"n": i * 5 + j}})
                                        .to_string()
                                        .into(),
                                ))
                                .await;
                        }
                        let payload = format!("ping-{i:02}").into_bytes();
                        let t0 = Instant::now();
                        if write.send(Message::Ping(payload.clone().into())).await.is_err()
                            || write.flush().await.is_err()
                        {
                            break;
                        }

                        // Wait for matching Pong (or Close once watchdog trips!)
                        let mut got_pong = false;
                        while let Some(msg) = read.next().await {
                            match msg {
                                Ok(Message::Pong(p)) if p.as_ref() == payload.as_slice() => {
                                    let rtt_us =
                                        u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX);
                                    rtts.lock().unwrap_or_else(|e| e.into_inner()).push(rtt_us);
                                    got_pong = true;
                                    break;
                                }
                                Ok(Message::Pong(_)) => {}
                                Ok(Message::Close(_)) | Err(_) => return,
                                _ => {}
                            }
                        }
                        if !got_pong {
                            return;
                        }
                        tokio::time::sleep(Duration::from_millis(4)).await;
                    }
                    // Keep sending pings until the client's business watchdog closes the socket
                    loop {
                        if write.send(Message::Ping(b"keep-pinging".to_vec().into())).await.is_err()
                            || write.flush().await.is_err()
                        {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(8)).await;
                    }
                } else {
                    // Reconnected after watchdog trip: send a real head to confirm recovery!
                    let h = make_header(400, 0x40, 0x3f, None);
                    let notif = json!({
                        "jsonrpc": "2.0",
                        "method": "eth_subscription",
                        "params": { "subscription": "0xpingSub", "result": header_to_rpc_json(&h) }
                    });
                    let _ = write.send(Message::Text(notif.to_string().into())).await;
                    let _ = write.flush().await;
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            });
        }
    });

    let clock = Arc::new(SystemClock);
    let mut feed = LiveBlockFeed::with_config(
        LiveBlockFeedConfig {
            beacon_sse_url: None,
            reth_ws_url: Some(format!("ws://{addr}")),
            el_rpc_url: None,
            reconnect_base_ms: 20,
            reconnect_max_ms: 100,
            handshake_timeout_ms: 2_000,
            el_rpc_timeout_ms: 1_000,
            ws_head_watchdog_ms: 180, // MUST trip even though server sends Pings every 4ms under load!
            custom_tls_ca_pem: None,
            channel_capacity: 32,
            ..LiveBlockFeedConfig::default()
        },
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
    );

    // Waiting for the reconnected block proves the watchdog tripped during Ping flood & reconnected!
    let ev = tokio::time::timeout(Duration::from_secs(4), feed.next_event(clock.as_ref()))
        .await
        .expect("reconnected head timeout")
        .expect("head event");
    assert!(matches!(ev, BlockEvent::NewHead { header, .. } if header.number == 400));

    let m = feed.metrics();
    assert!(
        m.ws_pings_received >= 10 && m.ws_pongs_sent >= 10,
        "expected >=10 RFC 6455 Ping->Pong exchanges before watchdog trip, got {m:?}"
    );
    assert!(
        m.ws_watchdog_trips >= 1,
        "R-16 VIOLATION: Ping frames must NOT reset business head watchdog! metrics={m:?}"
    );
    assert!(
        m.ws_connects >= 2,
        "expected reconnect after watchdog trip, got {m:?}"
    );
    assert!(
        m.max_ws_pong_latency_us < 5_000,
        "R-26 VIOLATION: client Ping->Pong flush took {} us (>= 5000 us)",
        m.max_ws_pong_latency_us
    );

    let rtts = ping_rtts_us.lock().unwrap_or_else(|e| e.into_inner()).clone();
    assert!(rtts.len() >= 10, "server expected >=10 Pong RTT samples, got {}", rtts.len());
    let mut sorted = rtts.clone();
    sorted.sort_unstable();
    let p95 = sorted[(sorted.len() * 95) / 100];
    assert!(
        p95 < 5_000,
        "R-26 VIOLATION: server-observed Ping->Pong P95 RTT {} us >= 5000 us (all={sorted:?})",
        p95
    );

    feed.shutdown();

    // Verify R-16: watchdog_ms == 0 disables watchdog even when VirtualClock jumps 10 hours!
    let (ws_url2, _ws_tx2, _wc2, ws_ready2, ws_handle2) = spawn_mock_ws_new_heads().await;
    let vclock = Arc::new(VirtualClock::new(1_798_400_000_000));
    let mut feed_no_wd = LiveBlockFeed::with_config(
        LiveBlockFeedConfig {
            beacon_sse_url: None,
            reth_ws_url: Some(ws_url2),
            el_rpc_url: None,
            reconnect_base_ms: 20,
            reconnect_max_ms: 100,
            handshake_timeout_ms: 2_000,
            el_rpc_timeout_ms: 1_000,
            ws_head_watchdog_ms: 0,
            custom_tls_ca_pem: None,
            channel_capacity: 16,
            ..LiveBlockFeedConfig::default()
        },
        Arc::clone(&vclock) as Arc<dyn RuntimeClock>,
    );
    feed_no_wd.start().expect("start no_wd");
    tokio::time::timeout(Duration::from_secs(2), async {
        while !feed_no_wd.metrics().ws_connected {
            ws_ready2.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("connected no_wd");
    vclock.advance_ms(36_000_000); // +10 hours
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(feed_no_wd.metrics().ws_watchdog_trips, 0);
    assert!(feed_no_wd.metrics().ws_connected);

    feed_no_wd.shutdown();
    srv.abort();
    ws_handle2.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_graceful_cancellation_via_shutdown_signal() {
    let (beacon_url, _btx, _bc, beacon_ready, beacon_handle) = spawn_mock_beacon_sse().await;
    let (ws_url, ws_tx, _wc, ws_ready, ws_handle) = spawn_mock_ws_new_heads().await;
    let clock = Arc::new(VirtualClock::new(1_798_500_000_000));

    let mut feed = LiveBlockFeed::with_config(
        LiveBlockFeedConfig {
            beacon_sse_url: Some(beacon_url),
            reth_ws_url: Some(ws_url),
            el_rpc_url: None,
            reconnect_base_ms: 25,
            reconnect_max_ms: 100,
            handshake_timeout_ms: 2_000,
            el_rpc_timeout_ms: 1_000,
            ws_head_watchdog_ms: 0,
            custom_tls_ca_pem: None,
            channel_capacity: 32,
            ..LiveBlockFeedConfig::default()
        },
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
    );
    let shutdown_handle = feed.shutdown_handle();
    feed.start().expect("start");

    tokio::time::timeout(Duration::from_secs(2), async {
        while !feed.metrics().beacon_connected {
            beacon_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        while !feed.metrics().ws_connected {
            ws_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("both connected");

    // Deliver 1 block first
    let h = make_header(500, 0x50, 0x4f, None);
    let _ = ws_tx.send(header_to_rpc_json(&h));
    let ev1 = tokio::time::timeout(Duration::from_secs(2), feed.next_event(clock.as_ref()))
        .await
        .expect("ev1")
        .expect("some");
    assert!(matches!(ev1, BlockEvent::NewHead { header, .. } if header.number == 500));

    // Trigger shutdown from another task while `next_event()` is actively blocked!
    let t0 = Instant::now();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(25)).await;
        shutdown_handle.shutdown();
    });

    let ev_end = tokio::time::timeout(Duration::from_secs(2), feed.next_event(clock.as_ref()))
        .await
        .expect("shutdown wakeup")
        .expect("EndOfStream");
    assert!(
        t0.elapsed() < Duration::from_millis(500),
        "cancellation took too long: {:?}",
        t0.elapsed()
    );
    assert!(matches!(
        ev_end,
        BlockEvent::EndOfStream { ref reason } if reason == "live_feed_shutdown"
    ));

    // Subsequent call returns None cleanly
    assert!(feed.next_event(clock.as_ref()).await.is_none());

    // Wait briefly for worker tasks to mark disconnected
    tokio::time::sleep(Duration::from_millis(30)).await;
    let m = feed.metrics();
    assert!(!m.beacon_connected);
    assert!(!m.ws_connected);

    beacon_handle.abort();
    ws_handle.abort();
}

#[tokio::test]
async fn replay_input_journal_roundtrip_via_live_tap_and_loopback_reth_rpc() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "mev-stage2-input-journal-block-feed-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).expect("mkdir");
    let journal_path = tmp_dir.join("input-journal.zst");

    let h1 = make_header(26_800_100, 0x21, 0x20, Some(12_100_100));
    let h2 = make_header(26_800_101, 0x22, 0x21, Some(12_100_101));
    let h3 = make_header(26_800_102, 0x23, 0x22, Some(12_100_102));

    let map = Arc::new(Mutex::new(HashMap::from([
        (h1.hash, h1.clone()),
        (h2.hash, h2.clone()),
        (h3.hash, h3.clone()),
    ])));
    let latest = Arc::new(Mutex::new(Some(h3.clone())));
    let (el_url, _calls, el_handle) = spawn_mock_el_rpc(map, latest).await;
    let (ws_url, ws_tx, _wc, ws_ready, ws_handle) = spawn_mock_ws_new_heads().await;

    let live_clock = Arc::new(VirtualClock::new(1_798_500_000_000));
    let writer = Arc::new(
        AsyncInputJournalWriter::open_default(
            &journal_path,
            InputJournalHeader::new(
                "stage2-live-tap",
                1,
                "deadbeef",
                "rel",
                "cfg",
                "ready",
                1_798_500_000_000,
                &[],
                Vec::new(),
            ),
        )
        .expect("open input journal"),
    );

    // 1. LiveBlockFeed records raw WS newHeads + HeadArrival into input-journal.zst.
    let mut live_feed = LiveBlockFeed::with_config(
        LiveBlockFeedConfig {
            reth_ws_url: Some(ws_url),
            input_journal: Some(Arc::clone(&writer)),
            ..LiveBlockFeedConfig::default()
        },
        Arc::clone(&live_clock) as Arc<dyn RuntimeClock>,
    );
    live_feed.start().expect("start live");
    tokio::time::timeout(Duration::from_secs(2), async {
        while !live_feed.metrics().ws_connected {
            ws_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("ws connected");

    for (idx, hdr) in [&h1, &h2, &h3].iter().enumerate() {
        live_clock.set_unix_ms(1_798_500_000_100 + (idx as u64) * 500);
        let _ = ws_tx.send(header_to_rpc_json(hdr));
        let ev = tokio::time::timeout(Duration::from_secs(2), live_feed.next_event(live_clock.as_ref()))
            .await
            .expect("live head timeout")
            .expect("live head");
        assert!(matches!(ev, BlockEvent::NewHead { ref header, .. } if header.number == hdr.number));
    }
    live_feed.shutdown();
    writer.flush_and_close().expect("flush input journal");

    // 2. ReplayBlockFeed::from_input_journal fetches canonical headers from loopback Reth RPC
    //    and restores exact recorded arrival wall_ms while advancing deterministic VirtualClock!
    let replay_clock = Arc::new(VirtualClock::new(1_798_500_000_000));
    let mut replay_feed = ReplayBlockFeed::from_input_journal(
        &journal_path,
        &el_url,
        ReplayBlockFeedOptions {
            expected_first_parent_hash: Some(h1.parent_hash),
            ..ReplayBlockFeedOptions::default()
        },
    )
    .await
    .expect("load ReplayBlockFeed from input-journal.zst + mock Reth RPC")
    .with_deterministic_clock(Arc::clone(&replay_clock));
    assert_eq!(replay_feed.remaining_headers(), 3);

    let mut replayed = Vec::new();
    let mut saw_eos = false;
    while let Some(ev) = replay_feed.next_event(replay_clock.as_ref()).await {
        match ev {
            BlockEvent::NewHead {
                header,
                source,
                execution_epoch,
                received_at_ms,
            } => {
                assert_eq!(source, BlockFeedSource::ReplayDisk);
                assert_eq!(execution_epoch, (replayed.len() + 1) as u64);
                assert_eq!(replay_clock.now_unix_ms(), received_at_ms);
                replayed.push((header, received_at_ms));
            }
            BlockEvent::EndOfStream { reason } => {
                assert_eq!(reason, "replay_blocks_exhausted");
                saw_eos = true;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert!(saw_eos);
    assert_eq!(replayed.len(), 3);
    assert_eq!(replayed[0].0.number, h1.number);
    assert_eq!(replayed[0].0.hash, h1.hash);
    assert_eq!(replayed[0].1, 1_798_500_000_100);
    assert_eq!(replayed[1].0.number, h2.number);
    assert_eq!(replayed[1].1, 1_798_500_000_600);
    assert_eq!(replayed[2].0.number, h3.number);
    assert_eq!(replayed[2].1, 1_798_500_001_100);

    // Non-loopback Reth RPC must fail closed (0 Alchemy CU invariant).
    let non_local_err = ReplayBlockFeed::from_input_journal(
        &journal_path,
        "https://eth-mainnet.g.alchemy.com/v2/secret",
        ReplayBlockFeedOptions::default(),
    )
    .await
    .err()
    .expect("must reject non-loopback Reth RPC");
    assert!(matches!(non_local_err, BlockFeedError::NonLoopbackRpcRejected(_)));

    ws_handle.abort();
    el_handle.abort();
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn replay_input_journal_from_to_block_window_and_fetcher_parity() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "mev-stage2-input-journal-window-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).expect("mkdir");
    let journal_path = tmp_dir.join("input-journal.zst");

    let headers: Vec<BlockHeaderSummary> = (0..5u64)
        .map(|i| make_header(26_810_000 + i, 0x30 + i as u8, 0x2f + i as u8, None))
        .collect();
    let writer = AsyncInputJournalWriter::open_default(
        &journal_path,
        InputJournalHeader::new(
            "stage2-window",
            1,
            "sha",
            "rel",
            "cfg",
            "ready",
            1_798_600_000_000,
            &[],
            Vec::new(),
        ),
    )
    .expect("open journal");
    for (idx, h) in headers.iter().enumerate() {
        writer.try_record(InputJournalRecord {
            mono_ns: (idx as u64 + 1) * 10_000_000,
            wall_ms: 1_798_600_000_000 + (idx as u64 + 1) * 100,
            source: InputJournalSource::BlockHeadArrival,
            kind: InputJournalRecordKind::HeadArrival {
                block_number: h.number,
                block_hash: h.hash,
                parent_hash: h.parent_hash,
                timestamp: h.timestamp_sec,
            },
            payload: Vec::new(),
        });
    }
    writer.flush_and_close().expect("flush");

    let lookup: HashMap<(u64, B256), BlockHeaderSummary> = headers
        .iter()
        .map(|h| ((h.number, h.hash), h.clone()))
        .collect();
    let clock = VirtualClock::new(1_798_600_000_000);
    let mut feed = ReplayBlockFeed::from_input_journal_with_fetcher(
        &journal_path,
        ReplayBlockFeedOptions {
            from_block: Some(26_810_001),
            to_block: Some(26_810_003),
            expected_first_parent_hash: Some(headers[0].hash),
            ..ReplayBlockFeedOptions::default()
        },
        |num, hash| {
            lookup
                .get(&(num, hash))
                .cloned()
                .ok_or(BlockFeedError::MissingBlock { block_number: num })
        },
    )
    .expect("windowed journal feed");
    assert_eq!(feed.remaining_headers(), 3);

    let mut nums = Vec::new();
    while let Some(ev) = feed.next_event(&clock).await {
        if let BlockEvent::NewHead { header, .. } = ev {
            nums.push(header.number);
        }
    }
    assert_eq!(nums, vec![26_810_001, 26_810_002, 26_810_003]);
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn replay_parent_chain_fail_closed_synthetic_reorg_and_timing_modes() {
    let h1 = make_header(10, 0x10, 0x09, None);
    let h2_broken = make_header(11, 0x11, 0xff, None); // broken parent_hash (0xff != 0x10)

    // 1. Fail-closed on broken parent chain by default
    let err = ReplayBlockFeed::from_headers_with_options(
        vec![h1.clone(), h2_broken.clone()],
        ReplayBlockFeedOptions::default(),
    )
    .err()
    .expect("broken chain must fail closed");
    assert!(matches!(
        err,
        BlockFeedError::BrokenParentChain {
            prev_number: 10,
            curr_number: 11,
            ..
        }
    ));

    // 2. Explicit synthetic reorg injection emits BlockEvent::Reorg
    let h1_same_reorg = make_header(10, 0x1a, 0x09, None);
    let mut reorg_feed = ReplayBlockFeed::from_headers_with_options(
        vec![h1.clone(), h1_same_reorg.clone(), h2_broken.clone()],
        ReplayBlockFeedOptions {
            validate_parent_chain: false,
            allow_synthetic_reorgs: true,
            timing_mode: ReplayTimingMode::EventOverlap,
            ..ReplayBlockFeedOptions::default()
        },
    )
    .expect("synthetic reorg feed");
    let vclock = VirtualClock::new(1_798_600_000_000);
    let e1 = reorg_feed.next_event(&vclock).await.expect("e1");
    let e2 = reorg_feed.next_event(&vclock).await.expect("e2");
    let e3 = reorg_feed.next_event(&vclock).await.expect("e3");
    let e4 = reorg_feed.next_event(&vclock).await.expect("e4");
    assert!(matches!(e1, BlockEvent::NewHead { header, execution_epoch: 1, .. } if header.hash == h1.hash));
    assert!(matches!(e2, BlockEvent::Reorg { old_head_hash, new_head, execution_epoch: 2, .. } if old_head_hash == h1.hash && new_head.hash == h1_same_reorg.hash));
    assert!(matches!(e3, BlockEvent::Reorg { old_head_hash, new_head, execution_epoch: 3, .. } if old_head_hash == h1_same_reorg.hash && new_head.hash == h2_broken.hash));
    assert!(matches!(e4, BlockEvent::EndOfStream { .. }));
    assert!(reorg_feed.next_event(&vclock).await.is_none());

    // 3. Wall1x pacing via injected RebasedWall1xClock with tight max_gap_ms = 20ms
    let h20 = make_header(20, 0x20, 0x1f, None);
    let h21 = make_header(21, 0x21, 0x20, None);
    let h22 = make_header(22, 0x22, 0x21, None);
    let mut wall_feed = ReplayBlockFeed::from_headers_with_options(
        vec![h20.clone(), h21, h22],
        ReplayBlockFeedOptions {
            timing_mode: ReplayTimingMode::Wall1x,
            max_gap_ms: 20,
            ..ReplayBlockFeedOptions::default()
        },
    )
    .expect("wall1x feed");
    let rebased = RebasedWall1xClock::new(h20.timestamp_sec * 1_000, 20);
    let t0 = Instant::now();
    let mut ts_list = Vec::new();
    while let Some(ev) = wall_feed.next_event(&rebased).await {
        if let BlockEvent::NewHead { received_at_ms, .. } = ev {
            ts_list.push(received_at_ms);
        }
    }
    let elapsed = t0.elapsed();
    assert_eq!(ts_list.len(), 3);
    assert!(ts_list[1] > ts_list[0] && ts_list[2] > ts_list[1]);
    assert!(
        elapsed >= Duration::from_millis(35),
        "Wall1x should pace >= 2*20ms (~40ms), got {elapsed:?}"
    );
}

#[tokio::test]
async fn accept_block_feed_sealed_metadata_header_json_and_local_rpc_zero_alchemy_cu() {
    let clock = VirtualClock::new(1_798_700_000_000);

    // 1. From Stage 0 `package-a-sealed-acceptance/` metadata (when present on host)
    if Path::new(SEALED_ACCEPTANCE_DIR).is_dir() {
        let mut sealed_feed = AcceptBlockFeed::from_sealed_acceptance_dir(SEALED_ACCEPTANCE_DIR)
            .expect("load sealed acceptance anchor");
        let expected_sealed_hash: B256 =
            "0xf4d61361229d84736b7ee1cb94dcc5068b1c79b8d5b81f7a4ca62d24a6bc9784"
                .parse()
                .expect("hash");
        assert_eq!(sealed_feed.anchor().map(|a| a.number), Some(26_656_516));
        assert_eq!(
            sealed_feed.anchor().map(|a| a.hash),
            Some(expected_sealed_hash)
        );
        let ev1 = sealed_feed.next_event(&clock).await.expect("anchor head");
        assert!(matches!(
            ev1,
            BlockEvent::NewHead {
                ref header,
                source: BlockFeedSource::AcceptAnchor,
                execution_epoch: 1,
                received_at_ms: 1_798_700_000_000,
            } if header.number == 26_656_516 && header.hash == expected_sealed_hash
        ));
        let ev2 = sealed_feed.next_event(&clock).await.expect("eos");
        assert!(matches!(
            ev2,
            BlockEvent::EndOfStream { ref reason } if reason == "accept_anchor_completed"
        ));
        assert!(sealed_feed.next_event(&clock).await.is_none());
    }

    // 2. From standalone header JSON file (self-contained temp file, zero sqlite)
    let hdr_file = std::env::temp_dir().join(format!(
        "mev-stage2-accept-hdr-{}.json",
        std::process::id()
    ));
    let json_hdr = make_header(26_711_799, 0x88, 0x87, None);
    std::fs::write(&hdr_file, header_to_rpc_json(&json_hdr).to_string()).expect("write hdr json");
    let mut json_accept =
        AcceptBlockFeed::from_header_json_file(&hdr_file).expect("header json file");
    let jev = json_accept.next_event(&clock).await.expect("json head");
    assert!(matches!(
        jev,
        BlockEvent::NewHead { ref header, .. } if header.number == 26_711_799 && header.hash == json_hdr.hash
    ));
    assert!(matches!(
        json_accept.next_event(&clock).await,
        Some(BlockEvent::EndOfStream { .. })
    ));
    let _ = std::fs::remove_file(&hdr_file);

    // 3. From loopback mock Reth RPC (and fail-closed rejection of non-loopback / Alchemy RPC!)
    let err = AcceptBlockFeed::from_local_reth_rpc(
        "https://eth-mainnet.g.alchemy.com/v2/secret_key",
        Some(26_708_786),
    )
    .await
    .err()
    .expect("must reject non-loopback Alchemy URL");
    assert!(matches!(err, BlockFeedError::NonLoopbackRpcRejected(_)));
    assert!(
        !err.to_string().contains("secret_key"),
        "error message must scrub credentials: {err}"
    );

    let anchor_h = make_header(26_711_900, 0x99, 0x98, None);
    let map = Arc::new(Mutex::new(HashMap::from([(anchor_h.hash, anchor_h.clone())])));
    let latest = Arc::new(Mutex::new(Some(anchor_h.clone())));
    let (rpc_url, _calls, rpc_handle) = spawn_mock_el_rpc(map, latest).await;

    let mut rpc_accept = AcceptBlockFeed::from_local_reth_rpc(&rpc_url, Some(26_711_900))
        .await
        .expect("load from loopback mock reth rpc");
    let rev = rpc_accept.next_event(&clock).await.expect("rpc head");
    assert!(matches!(
        rev,
        BlockEvent::NewHead { ref header, source: BlockFeedSource::AcceptAnchor, .. }
            if header.number == 26_711_900 && header.hash == anchor_h.hash
    ));
    assert!(matches!(
        rpc_accept.next_event(&clock).await,
        Some(BlockEvent::EndOfStream { .. })
    ));
    rpc_handle.abort();

    // 4. Optional live local Reth RPC (`http://127.0.0.1:8545`, 0 Alchemy CU) check if reachable
    if tokio::net::TcpStream::connect("127.0.0.1:8545").await.is_ok() {
        let mut live_local = AcceptBlockFeed::from_local_reth_rpc("http://127.0.0.1:8545", None)
            .await
            .expect("local Reth 127.0.0.1:8545 latest anchor");
        let ev = live_local.next_event(&clock).await.expect("local reth head");
        assert!(matches!(
            ev,
            BlockEvent::NewHead { ref header, source: BlockFeedSource::AcceptAnchor, .. }
                if header.number > 26_000_000 && header.hash != B256::ZERO
        ));
        assert!(matches!(
            live_local.next_event(&clock).await,
            Some(BlockEvent::EndOfStream { .. })
        ));
    }
}

#[tokio::test]
async fn all_three_block_feeds_share_dyn_trait_object_and_rustls_client() {
    // Verify pure-Rust rustls Beacon SSE client builds cleanly (zero OpenSSL)
    let _client = LiveBlockFeed::build_beacon_sse_client().expect("build rustls client");

    let clock = VirtualClock::new(1_798_800_000_000);
    let h = make_header(777, 0x77, 0x76, None);

    let mut live = LiveBlockFeed::new("", "");
    live.push_event(BlockEvent::NewHead {
        header: h.clone(),
        source: BlockFeedSource::BeaconSse,
        execution_epoch: 1,
        received_at_ms: clock.now_unix_ms(),
    });

    let feeds: Vec<Box<dyn BlockFeed>> = vec![
        Box::new(live),
        Box::new(ReplayBlockFeed::from_headers(vec![h.clone()])),
        Box::new(AcceptBlockFeed::new(h.clone())),
    ];

    for mut feed in feeds {
        let ep_before = feed.current_execution_epoch();
        let ev = feed.next_event(&clock).await.expect("first event");
        assert!(matches!(ev, BlockEvent::NewHead { header, .. } if header.number == 777));
        let ep_inv = feed.invalidate_context("test_cutover", &clock);
        assert!(ep_inv > ep_before);
        assert_eq!(feed.current_execution_epoch(), ep_inv);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn e2e6_p0_07_full_queue_dual_source_no_loss_and_concurrent_monotonic_ordering() {
    let h100 = make_header(26_709_000, 0xb0, 0xaf, Some(12_000_000));
    let h101 = make_header(26_709_001, 0xb1, 0xb0, Some(12_000_001));
    let h102 = make_header(26_709_002, 0xb2, 0xb1, Some(12_000_002));
    let h103 = make_header(26_709_003, 0xb3, 0xb2, Some(12_000_003));
    let h104 = make_header(26_709_004, 0xb4, 0xb3, Some(12_000_004));

    let map = Arc::new(Mutex::new(HashMap::from([
        (h100.hash, h100.clone()),
        (h101.hash, h101.clone()),
        (h102.hash, h102.clone()),
        (h103.hash, h103.clone()),
        (h104.hash, h104.clone()),
    ])));
    let latest = Arc::new(Mutex::new(Some(h100.clone())));
    let (el_url, _el_calls, el_handle) = spawn_mock_el_rpc(map, latest).await;
    let (beacon_url, beacon_tx, _bc, beacon_ready, beacon_handle) = spawn_mock_beacon_sse().await;
    let (ws_url, ws_tx, _wc, ws_ready, ws_handle) = spawn_mock_ws_new_heads().await;

    let clock = Arc::new(VirtualClock::new(1_798_900_000_000));
    // Deliberately tiny bounded capacity=2 to deterministically trigger full-queue backpressure!
    let cfg = LiveBlockFeedConfig {
        beacon_sse_url: Some(beacon_url),
        reth_ws_url: Some(ws_url),
        el_rpc_url: Some(el_url),
        reconnect_base_ms: 25,
        reconnect_max_ms: 200,
        handshake_timeout_ms: 2_000,
        el_rpc_timeout_ms: 2_000,
        ws_head_watchdog_ms: 0,
        custom_tls_ca_pem: None,
        channel_capacity: 2,
        ..LiveBlockFeedConfig::default()
    };
    let mut feed = LiveBlockFeed::with_config(cfg, Arc::clone(&clock) as Arc<dyn RuntimeClock>);
    feed.start().expect("start live block feed");

    tokio::time::timeout(Duration::from_secs(3), async {
        while !feed.metrics().beacon_connected {
            beacon_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        while !feed.metrics().ws_connected {
            ws_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("both transports connected");

    // Step 1: Consumer is PAUSED! Fill the bounded queue (capacity=2) with h100 and h101 via WS.
    let _ = ws_tx.send(header_to_rpc_json(&h100));
    let _ = ws_tx.send(header_to_rpc_json(&h101));
    tokio::time::timeout(Duration::from_secs(2), async {
        while feed.metrics().tracker.new_heads_emitted < 2 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("queue filled with 2 heads");
    assert_eq!(feed.canonical_head().map(|h| h.number), Some(h101.number));
    assert!(!feed.catch_up_required());

    // Step 2: With queue FULL and consumer still PAUSED, Beacon SSE emits H = h102,
    //         and then Reth WS ALSO emits H = h102!
    let _ = beacon_tx.send(format!(
        "event: head\ndata: {{\"slot\":\"12000002\",\"block\":\"{:#x}\"}}\n\n",
        h102.hash
    ));
    tokio::time::timeout(Duration::from_secs(2), async {
        while feed.metrics().delivery_backpressure_deferrals < 1 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("Beacon SSE deferral observed");
    // P0-07: tracker MUST NOT have prematurely marked h102 as delivered/seen!
    assert_eq!(feed.canonical_head().map(|h| h.number), Some(h101.number));
    assert!(feed.catch_up_required());

    // Second source (Reth WS) now emits H = h102 while queue is STILL full!
    let _ = ws_tx.send(header_to_rpc_json(&h102));
    tokio::time::timeout(Duration::from_secs(2), async {
        while feed.metrics().ws_heads_received < 3 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("Reth WS h102 received");

    // Step 3: Consumer RESUMES and drains! MUST receive h100, h101, AND h102 (ZERO loss, ZERO dup)!
    let mut got_numbers = Vec::new();
    let mut got_epochs = Vec::new();
    for _ in 0..3 {
        let ev = tokio::time::timeout(Duration::from_secs(2), feed.next_event(clock.as_ref()))
            .await
            .expect("drain event timeout")
            .expect("expected event");
        match ev {
            BlockEvent::NewHead {
                header,
                execution_epoch,
                ..
            } => {
                got_numbers.push(header.number);
                got_epochs.push(execution_epoch);
            }
            other => panic!("expected NewHead, got {other:?}"),
        }
    }
    assert_eq!(
        got_numbers,
        vec![h100.number, h101.number, h102.number],
        "P0-07 VIOLATION: H (h102) was lost under full-queue backpressure!"
    );
    assert_eq!(got_epochs, vec![1, 2, 3]);

    // Verify no duplicate h102 was emitted.
    let no_dup = tokio::time::timeout(Duration::from_millis(60), feed.next_event(clock.as_ref())).await;
    assert!(no_dup.is_err(), "h102 must NOT be delivered twice");

    // Step 4: Concurrent H (h103 via Beacon SSE) and H+1 (h104 via Reth WS) race ->
    // MUST NEVER deliver out of order (never h104 followed by h103)!
    let _ = beacon_tx.send(format!(
        "event: head\ndata: {{\"slot\":\"12000003\",\"block\":\"{:#x}\"}}\n\n",
        h103.hash
    ));
    let _ = ws_tx.send(header_to_rpc_json(&h104));

    let mut race_events = Vec::new();
    let first = tokio::time::timeout(Duration::from_secs(2), feed.next_event(clock.as_ref()))
        .await
        .expect("race first event")
        .expect("some");
    race_events.push(first);
    if let Ok(Some(second)) =
        tokio::time::timeout(Duration::from_millis(120), feed.next_event(clock.as_ref())).await
    {
        race_events.push(second);
    }

    let mut prev_num = h102.number;
    let mut prev_ep = 3u64;
    for ev in &race_events {
        let (num, ep) = match ev {
            BlockEvent::NewHead {
                header,
                execution_epoch,
                ..
            } => (header.number, *execution_epoch),
            BlockEvent::Reorg {
                new_head,
                execution_epoch,
                ..
            } => (new_head.number, *execution_epoch),
            other => panic!("unexpected race event: {other:?}"),
        };
        assert!(
            num > prev_num,
            "P0-07 VIOLATION: out-of-order concurrent H/H+1 delivery ({num} after {prev_num})!"
        );
        assert!(ep > prev_ep);
        prev_num = num;
        prev_ep = ep;
    }
    assert_eq!(prev_num, h104.number);

    feed.shutdown();
    el_handle.abort();
    beacon_handle.abort();
    ws_handle.abort();
}

#[tokio::test]
async fn n01_replay_block_feed_cancel_safe_across_all_three_timing_modes() {
    // Astra N01 exact counterexample #1: single-block EventOverlap cancelled mid-yield_now()
    // MUST NOT drop block H!
    let single_h = make_header(26_708_900, 0xaa, 0xa9, Some(12_000_900));
    let mut single_feed = ReplayBlockFeed::from_headers_with_options(
        vec![single_h.clone()],
        ReplayBlockFeedOptions {
            timing_mode: ReplayTimingMode::EventOverlap,
            event_overlap_delay_ms: 0,
            ..ReplayBlockFeedOptions::default()
        },
    )
    .expect("single-block EventOverlap feed");
    let vclock = VirtualClock::new(1_798_950_000_000);
    let cancelled_single = tokio::select! {
        biased;
        ev = single_feed.next_event(&vclock) => {
            panic!("EventOverlap next_event should yield once before completing, got {ev:?}");
        }
        _ = std::future::ready(()) => true,
    };
    assert!(cancelled_single, "must cancel pending EventOverlap next_event mid-yield");
    assert_eq!(
        single_feed.remaining_headers(),
        1,
        "N01 VIOLATION: cancelled EventOverlap next_event consumed header H!"
    );
    let recovered = single_feed
        .next_event(&vclock)
        .await
        .expect("H must still be delivered after mid-await cancel");
    assert!(
        matches!(recovered, BlockEvent::NewHead { ref header, execution_epoch: 1, .. } if header.hash == single_h.hash),
        "expected H after cancel recovery, got {recovered:?}"
    );
    assert!(matches!(
        single_feed.next_event(&vclock).await,
        Some(BlockEvent::EndOfStream { .. })
    ));

    // Astra N01 full multi-block cancel-safety verification across ALL 3 ReplayTimingModes:
    // Sequential, EventOverlap (yield_now + sleep), and Wall1x (sleep).
    let h0 = make_header(26_709_100, 0x10, 0x0f, Some(12_001_100));
    let h1 = make_header(26_709_101, 0x11, 0x10, Some(12_001_101));
    let h2 = make_header(26_709_102, 0x12, 0x11, Some(12_001_102));
    let expected_numbers = vec![h0.number, h1.number, h2.number];
    let expected_hashes = vec![h0.hash, h1.hash, h2.hash];

    let scenarios: Vec<(&str, ReplayBlockFeedOptions, bool)> = vec![
        (
            "Sequential",
            ReplayBlockFeedOptions {
                timing_mode: ReplayTimingMode::Sequential,
                ..ReplayBlockFeedOptions::default()
            },
            false,
        ),
        (
            "EventOverlap-yield",
            ReplayBlockFeedOptions {
                timing_mode: ReplayTimingMode::EventOverlap,
                event_overlap_delay_ms: 0,
                ..ReplayBlockFeedOptions::default()
            },
            true,
        ),
        (
            "EventOverlap-sleep",
            ReplayBlockFeedOptions {
                timing_mode: ReplayTimingMode::EventOverlap,
                event_overlap_delay_ms: 15,
                ..ReplayBlockFeedOptions::default()
            },
            true,
        ),
        (
            "Wall1x",
            ReplayBlockFeedOptions {
                timing_mode: ReplayTimingMode::Wall1x,
                max_gap_ms: 25,
                ..ReplayBlockFeedOptions::default()
            },
            true,
        ),
    ];

    for (label, opts, expect_mid_await_cancel) in scenarios {
        let mut feed = ReplayBlockFeed::from_headers_with_options(
            vec![h0.clone(), h1.clone(), h2.clone()],
            opts,
        )
        .expect("construct replay feed");
        let wall_clock = RebasedWall1xClock::new(h0.timestamp_sec * 1_000, 25);
        let clock: &dyn RuntimeClock = if label == "Wall1x" {
            &wall_clock
        } else {
            &vclock
        };

        let mut delivered_numbers = Vec::new();
        let mut delivered_hashes = Vec::new();
        let mut delivered_epochs = Vec::new();
        let mut saw_eos = false;
        let mut cancel_hits = 0usize;

        while !saw_eos {
            // Deliberately race next_event() against an immediately-ready future BEFORE each
            // real delivery attempt:
            // - For Sequential: ready branch first drops the unpolled next_event future;
            // - For EventOverlap / Wall1x: next_event branch first polls INTO yield_now/sleep
            //   (Poll::Pending), then ready(()) wins and cancels it MID-AWAIT!
            if label == "Sequential" {
                tokio::select! {
                    biased;
                    _ = std::future::ready(()) => {
                        cancel_hits += 1;
                    }
                    ev = feed.next_event(clock) => {
                        if let Some(BlockEvent::NewHead { header, execution_epoch, .. }) = ev {
                            delivered_numbers.push(header.number);
                            delivered_hashes.push(header.hash);
                            delivered_epochs.push(execution_epoch);
                        }
                    }
                }
            } else {
                tokio::select! {
                    biased;
                    ev = feed.next_event(clock) => {
                        match ev {
                            Some(BlockEvent::NewHead { header, execution_epoch, .. }) => {
                                delivered_numbers.push(header.number);
                                delivered_hashes.push(header.hash);
                                delivered_epochs.push(execution_epoch);
                                continue;
                            }
                            Some(BlockEvent::EndOfStream { .. }) => {
                                saw_eos = true;
                                continue;
                            }
                            other => panic!("{label}: unexpected event {other:?}"),
                        }
                    }
                    _ = std::future::ready(()) => {
                        cancel_hits += 1;
                    }
                }
            }

            // Now actually await completion of the same head!
            match feed.next_event(clock).await {
                Some(BlockEvent::NewHead {
                    header,
                    execution_epoch,
                    ..
                }) => {
                    delivered_numbers.push(header.number);
                    delivered_hashes.push(header.hash);
                    delivered_epochs.push(execution_epoch);
                }
                Some(BlockEvent::EndOfStream { .. }) => {
                    saw_eos = true;
                }
                other => panic!("{label}: unexpected post-cancel event {other:?}"),
            }
        }

        if expect_mid_await_cancel {
            assert!(
                cancel_hits >= 2,
                "{label}: test must actually exercise mid-await cancellations (got {cancel_hits})"
            );
        }
        assert_eq!(
            delivered_numbers, expected_numbers,
            "N01 VIOLATION ({label}): dropped or reordered blocks under cancellation!"
        );
        assert_eq!(delivered_hashes, expected_hashes);
        assert_eq!(delivered_epochs, vec![1, 2, 3]);
        assert!(feed.next_event(clock).await.is_none());
    }
}
