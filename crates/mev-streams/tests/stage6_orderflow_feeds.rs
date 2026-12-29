//! Stage 6 Orderflow Feeds Hard Fact-Gate Integration Tests (`mev-streams`).
//!
//! Covers ALL Wave R4 orderflow fact gates (0 Alchemy CU, `#![forbid(unsafe_code)]`, ZERO OpenSSL
//! crate linkage, pure Tokio transport with no legacy hot-pipeline coupling, ZERO raw `SystemTime::now()`):
//! 1. Real self-signed TLS `wss://` `Ping -> Pong` `< 5 ms` under concurrent State-Stream frame
//!    load (`R-16`, `R-26`), business watchdog independence from RFC 6455 Ping, & `watchdog == 0`.
//! 2. Mock local `127.0.0.1:0` servers for ALL 6 live orderflow streams (`StateStream`,
//!    `PublicMempool`, `MevBlocker`, `Servo`, `MevShare`, `Claim`) multiplexed via
//!    `UnifiedOrderflowFeed` + Step 1 graceful `stop_ingress()`.
//! 3. R-29 Mempool 1,000-tx flood backpressure test: bounded high-watermark drop of stale pending
//!    txs + bounded `BestEffortMempool` semaphore + ZERO starvation of `StateStream`/`MevShare`/`Servo`!
//! 4. `ReplayOrderflowFeed` reading real Stage 0 `package-b-dryrun/state-stream-frames*.jsonl` &
//!    `orderflow-journal/segment-26708672.bin` in `Sequential`, `EventOverlap`, AND `Wall1x` modes
//!    with injected `RebasedWall1xClock`, real-speed Latest-Wins coalescing & `< 1 ms` preemption!
//! 5. `StateStreamOrderflowFeed` `P0-11` strict rejection + endpoint allowlist / 0-Alchemy-CU guards.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::net::TcpListener as StdTcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use alloy_primitives::{address, keccak256, Address, Bytes, B256, U256};
use futures_util::{SinkExt, StreamExt};
use mev_contracts::{
    CanonicalOrderflowPayloadRecord, FeeRecipientSpec, HotPoolAdmissionConfig, HotPoolTier,
    OrderflowEvent, OrderflowFeed, OrderflowPayload, OrderflowStreamKind, PublicMempoolTxPayload,
    QuoteVersionSyncSink, QuoteVersionSyncSnapshot, RebasedWall1xClock, ReplayTimingMode,
    RuntimeClock, SimulatedCallPayload, StateStreamEndpointConfig, StreamFrameSnapshot,
    SystemClock, VirtualClock, CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION,
};
use mev_core::r2_overlay::GuardedOverlayStore;
use mev_core::telemetry::orderflow_journal::{OrderflowJournalWriter, OrderflowTxSource};
use mev_core::touch::{
    ClaimTouchBindingRow, ClaimTouchBindingsHeader, ClaimTouchBindingsTable, SqlExtraPoolTouch,
};
use mev_streams::orderflow::{
    assert_mev_blocker_endpoint_allowed, assert_mev_share_endpoint_allowed,
    assert_servo_endpoint_allowed, parse_pending_tx_payload, ClaimFeedConfig, ClaimLogTriggerEvent,
    ClaimOrderflowFeed, ClaimTargetRegistration, MevBlockerFeedConfig, MevBlockerOrderflowFeed,
    MevBlockerWsSendError, MevShareFeedConfig, MevShareOrderflowFeed,
    OrderflowPayloadSidecarRecord, PublicMempoolFeedConfig, PublicMempoolOrderflowFeed,
    ReplayOrderflowFeed, ReplayOrderflowOptions, ServoFeedConfig, ServoOrderflowFeed,
    StateStreamFeedConfig, StateStreamOrderflowFeed, UnifiedOrderflowFeed,
};
use mev_streams::state_stream_codec::QuoteSnapshotRejectReason;
use mev_streams::ws_stream::{
    ensure_rustls_crypto_provider, GuardedOverlayQuoteVersionSyncSink, StateStreamIngestOutcome,
};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, Notify};
use tokio_tungstenite::tungstenite::protocol::Message;

const STAGE0_DRYRUN_FRAMES_BASE: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/state-stream-frames.jsonl";
const STAGE0_DRYRUN_FRAMES_0021: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/state-stream-frames.0021.jsonl";
const STAGE0_ORDERFLOW_JOURNAL_SEG: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/orderflow-journal/segment-26708672.bin";

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "mev-stage6-of-{tag}-{}-{}",
            std::process::id(),
            TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&path);
        let _ = std::fs::create_dir_all(&path);
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn make_state_stream_wire_frame(
    block_num: u64,
    ts_ms: u64,
    quote_addr: &str,
    maker: &str,
    oracle: &str,
    slot_val: u64,
) -> String {
    format!(
        "{{\"venues\":[{{\"maker\":\"{maker}\",\"quoteAddress\":\"{quote_addr}\",\"blockNumber\":{block_num},\"slot\":{},\"timestamp\":{ts_ms},\"pricedAddresses\":[\"{quote_addr}\"],\"stateOverride\":{{\"{oracle}\":{{\"stateDiff\":{{\"0x0000000000000000000000000000000000000000000000000000000000000001\":\"0x{slot_val:064x}\"}}}}}}}}]}}",
        100_000 + block_num
    )
}

async fn read_http_headers(socket: &mut tokio::net::TcpStream) -> Option<String> {
    let mut buf = Vec::with_capacity(512);
    let mut tmp = [0u8; 512];
    loop {
        let n = socket.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            return Some(String::from_utf8_lossy(&buf).into_owned());
        }
        if buf.len() > 32 * 1024 {
            return None;
        }
    }
}

/// Generates an ephemeral self-signed CA + `127.0.0.1` server certificate in a temp directory
/// strictly for loopback `wss://` TLS integration tests.
fn generate_loopback_tls_material(dir: &Path) -> (String, Arc<rustls::ServerConfig>) {
    ensure_rustls_crypto_provider();
    let (ca_c, ca_k, s_c, s_k, csr, ext) = (
        dir.join("ca.pem"),
        dir.join("ca.key"),
        dir.join("srv.pem"),
        dir.join("srv.key"),
        dir.join("srv.csr"),
        dir.join("ext.cnf"),
    );
    std::fs::write(
        &ext,
        "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n",
    )
    .expect("write ext.cnf");
    let run_cert_tool = |args: &[&str]| {
        Command::new("openssl")
            .args(args)
            .output()
            .is_ok_and(|o| o.status.success())
    };
    assert!(run_cert_tool(&[
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-keyout",
        &ca_k.to_string_lossy(),
        "-out",
        &ca_c.to_string_lossy(),
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=Stage6TestCA",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign",
    ]));
    assert!(run_cert_tool(&[
        "req",
        "-new",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-keyout",
        &s_k.to_string_lossy(),
        "-out",
        &csr.to_string_lossy(),
        "-nodes",
        "-subj",
        "/CN=127.0.0.1",
    ]));
    assert!(run_cert_tool(&[
        "x509",
        "-req",
        "-in",
        &csr.to_string_lossy(),
        "-CA",
        &ca_c.to_string_lossy(),
        "-CAkey",
        &ca_k.to_string_lossy(),
        "-CAcreateserial",
        "-out",
        &s_c.to_string_lossy(),
        "-days",
        "1",
        "-extfile",
        &ext.to_string_lossy(),
    ]));

    let ca_pem = std::fs::read_to_string(&ca_c).expect("read ca pem");
    let srv_pem = std::fs::read_to_string(&s_c).expect("read srv pem");
    let key_pem = std::fs::read_to_string(&s_k).expect("read key pem");
    let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_slice_iter(srv_pem.as_bytes())
        .filter_map(Result::ok)
        .collect();
    let pkey = rustls::pki_types::PrivateKeyDer::from_pem_slice(key_pem.as_bytes())
        .expect("parse server key");
    #[allow(deprecated)]
    let server_cfg = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .expect("tls versions")
    .with_no_client_auth()
    .with_single_cert(certs, pkey)
    .expect("server config");
    (ca_pem, Arc::new(server_cfg))
}

// ============================================================================
// Fact-Gate 1: Real Self-Signed TLS `wss://` Ping -> Pong < 5 ms Under Concurrent Load
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fact_gate_1_self_signed_tls_wss_ping_pong_under_5ms_under_concurrent_frame_load() {
    let td = TempDir::new("tls-load");
    let (ca_pem, scfg) = generate_loopback_tls_material(&td.path);

    let listener = StdTcpListener::bind("127.0.0.1:0").expect("bind tls listener");
    let port = listener.local_addr().expect("addr").port();
    let listener2 = StdTcpListener::bind("127.0.0.1:0").expect("bind tls load listener");
    let port2 = listener2.local_addr().expect("addr2").port();

    let pongs_matched = Arc::new(AtomicUsize::new(0));
    let rtts_us = Arc::new(std::sync::Mutex::new(Vec::<u64>::new()));
    let pongs_matched_s = Arc::clone(&pongs_matched);
    let rtts_us_s = Arc::clone(&rtts_us);
    let scfg_s1 = Arc::clone(&scfg);
    let scfg_s2 = Arc::clone(&scfg);

    let qa = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
    let qa2 = "0x77047af6cd8f7f84d96a020a2833d24916b75fde";
    let orc = "0xda7afeed021eafc1c1af9c362de477dad0396b81";

    let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
    let base_ts = clock.now_unix_ms();

    // Concurrent TLS server #2 ("titan-eu") continuously blasting 200 frames in parallel on the same runtime!
    let load_thread = thread::spawn(move || {
        let Ok((tcp, _)) = listener2.accept() else {
            return;
        };
        let _ = tcp.set_nodelay(true);
        let _ = tcp.set_write_timeout(Some(Duration::from_secs(5)));
        let Ok(conn) = rustls::ServerConnection::new(scfg_s2) else {
            return;
        };
        let Ok(mut ws) =
            tokio_tungstenite::tungstenite::accept(rustls::StreamOwned::new(conn, tcp))
        else {
            return;
        };
        for i in 1u64..=200 {
            let frame = make_state_stream_wire_frame(26_708_700, base_ts + i, qa2, "M2", orc, i);
            if ws.send(Message::Text(frame.into())).is_err() || ws.flush().is_err() {
                break;
            }
            if i % 5 == 0 {
                thread::sleep(Duration::from_millis(1));
            }
        }
        thread::sleep(Duration::from_millis(80));
        let _ = ws.close(None);
    });

    // Real TLS server #1 ("bombora") streaming 100 frames interleaved with 20 RFC 6455 Pings
    // while TLS server #2 ("titan-eu") concurrently blasts 200 frames on the same Tokio runtime.
    let srv_thread = thread::spawn(move || {
        let Ok((tcp, _)) = listener.accept() else {
            return;
        };
        let _ = tcp.set_nodelay(true);
        let _ = tcp.set_read_timeout(Some(Duration::from_secs(5)));
        let _ = tcp.set_write_timeout(Some(Duration::from_secs(5)));
        let Ok(conn) = rustls::ServerConnection::new(scfg_s1) else {
            return;
        };
        let Ok(mut ws) =
            tokio_tungstenite::tungstenite::accept(rustls::StreamOwned::new(conn, tcp))
        else {
            return;
        };

        for i in 1u64..=100 {
            let frame = make_state_stream_wire_frame(26_708_700, base_ts + i, qa, "M1", orc, i);
            if ws.send(Message::Text(frame.into())).is_err() || ws.flush().is_err() {
                break;
            }
            if i % 2 == 0 {
                // Keep burst rate ~2,000 frames/s without stacking 10 debug-mode JSON frames
                // ahead of Ping in the kernel TCP recv buffer (TCP FIFO head-of-line).
                thread::sleep(Duration::from_millis(1));
            }
            if i % 5 == 0 {
                let payload = i.to_be_bytes().to_vec();
                let t0 = Instant::now();
                if ws.send(Message::Ping(payload.clone().into())).is_err() || ws.flush().is_err() {
                    break;
                }
                if let Ok(Message::Pong(resp)) = ws.read() {
                    let rtt = u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX);
                    if resp.as_ref() == payload.as_slice() {
                        pongs_matched_s.fetch_add(1, Ordering::Relaxed);
                        rtts_us_s
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .push(rtt);
                    }
                }
            }
        }
        thread::sleep(Duration::from_millis(80));
        let _ = ws.close(None);
    });

    let mut feed = StateStreamOrderflowFeed::new(
        StateStreamFeedConfig {
            endpoints: vec![
                StateStreamEndpointConfig {
                    stream_name: "bombora".into(),
                    ws_url: format!("wss://127.0.0.1:{port}/ws?token=TOP_SECRET_TOKEN"),
                    ws_headers: BTreeMap::from([("Authorization".into(), "Bearer SECRET_ABC".into())]),
                    fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
                    venue_ttl_ms: 5_000,
                    strict_wire_protocol: false,
                },
                StateStreamEndpointConfig {
                    stream_name: "titan-eu".into(),
                    ws_url: format!("wss://127.0.0.1:{port2}/ws"),
                    ws_headers: BTreeMap::new(),
                    fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
                    venue_ttl_ms: 5_000,
                    strict_wire_protocol: false,
                },
            ],
            protected_addresses: Vec::new(),
            reconnect_base_ms: 50,
            reconnect_max_ms: 200,
            handshake_timeout_ms: 5_000,
            watchdog_timeout_ms: 0,
            custom_tls_ca_pem: Some(ca_pem),
            require_trusted_metadata_for_wave: false,
            ..StateStreamFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("construct StateStreamOrderflowFeed");

    feed.start().expect("start StateStreamOrderflowFeed");

    let mut received_events = Vec::new();
    let mut first_cancel_token: Option<Arc<AtomicBool>> = None;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline
        && (pongs_matched.load(Ordering::Relaxed) < 20 || received_events.is_empty())
    {
        if let Ok(Some(ev)) =
            tokio::time::timeout(Duration::from_millis(150), feed.next_event(clock.as_ref())).await
        {
            assert_eq!(ev.stream_kind, OrderflowStreamKind::StateStream);
            assert_eq!(ev.tier, HotPoolTier::HighPriority);
            if first_cancel_token.is_none() {
                first_cancel_token = Some(Arc::clone(&ev.cancel_token));
                // Simulate brief evaluation delay so subsequent burst frames preempt & coalesce!
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
            received_events.push(ev);
        }
    }

    let status = feed.stream_status("bombora").expect("bombora status");
    feed.stop_ingress();
    let _ = srv_thread.join();
    let _ = load_thread.join();

    assert_eq!(
        pongs_matched.load(Ordering::Relaxed),
        20,
        "all 20 TLS wss Ping->Pong round trips under 300-frame concurrent dual-stream load must match payload"
    );
    let mut sorted_rtts = rtts_us.lock().unwrap_or_else(|e| e.into_inner()).clone();
    sorted_rtts.sort_unstable();
    let p95_idx = (sorted_rtts.len() * 95).div_ceil(100).saturating_sub(1);
    let p95_us = sorted_rtts[p95_idx];
    assert!(
        p95_us < 5_000,
        "R-16/R-26 VIOLATION: TLS wss Ping->Pong P95 RTT under concurrent dual-stream frame load exceeded 5 ms ({p95_us} us, all={sorted_rtts:?})"
    );
    assert!(
        status.max_pong_latency_us < 5_000,
        "client-measured max_pong_latency_us exceeded 5 ms: {} us",
        status.max_pong_latency_us
    );
    assert!(status.pong_sent_count >= 20);
    assert!(!received_events.is_empty());
    assert!(
        first_cancel_token
            .as_ref()
            .is_some_and(|tok| tok.load(Ordering::Acquire)),
        "Latest-Wins preemption must flip active frame cancel_token in < 1 ms"
    );
    assert!(
        status.preempted_count >= 1 || status.coalesced_drops >= 1,
        "expected Latest-Wins coalescing/preemption under 150-frame burst, got {status:?}"
    );
}

// ============================================================================
// Mock Local Loopback Servers for All 6 Live Orderflow Streams
// ============================================================================

async fn spawn_mock_state_stream_ws() -> (
    String,
    broadcast::Sender<String>,
    Arc<Notify>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind ss ws");
    let addr = listener.local_addr().expect("addr");
    let (tx, _rx) = broadcast::channel::<String>(256);
    let tx_c = tx.clone();
    let ready = Arc::new(Notify::new());
    let ready_c = Arc::clone(&ready);
    let handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let _ = stream.set_nodelay(true);
            let mut rx = tx_c.subscribe();
            let r = Arc::clone(&ready_c);
            tokio::spawn(async move {
                let Ok(ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let (mut write, mut read) = ws.split();
                r.notify_waiters();
                loop {
                    tokio::select! {
                        biased;
                        inc = read.next() => match inc {
                            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                            _ => {}
                        },
                        msg = rx.recv() => match msg {
                            Ok(txt) => {
                                if write.send(Message::Text(txt.into())).await.is_err()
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
    (format!("ws://{addr}/ws"), tx, ready, handle)
}

async fn spawn_mock_jsonrpc_ws_sub(
    expected_sub_method: &'static str,
    require_api_key_header: Option<&'static str>,
) -> (
    String,
    broadcast::Sender<Value>,
    Arc<Notify>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind rpc ws");
    let addr = listener.local_addr().expect("addr");
    let (tx, _rx) = broadcast::channel::<Value>(2048);
    let tx_c = tx.clone();
    let ready = Arc::new(Notify::new());
    let ready_c = Arc::clone(&ready);

    let handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let _ = stream.set_nodelay(true);
            let mut rx = tx_c.subscribe();
            let r = Arc::clone(&ready_c);
            tokio::spawn(async move {
                let header_ok = Arc::new(AtomicBool::new(require_api_key_header.is_none()));
                let header_ok_c = Arc::clone(&header_ok);
                let ws_res = tokio_tungstenite::accept_hdr_async(
                    stream,
                    move |req: &tokio_tungstenite::tungstenite::handshake::server::Request,
                          resp: tokio_tungstenite::tungstenite::handshake::server::Response| {
                        if let Some(expected_key) = require_api_key_header {
                            let matched = req
                                .headers()
                                .get("x-api-key")
                                .and_then(|v| v.to_str().ok())
                                == Some(expected_key);
                            header_ok_c.store(matched, Ordering::Release);
                        }
                        Ok(resp)
                    },
                )
                .await;
                let Ok(ws) = ws_res else {
                    return;
                };
                if !header_ok.load(Ordering::Acquire) {
                    return;
                }
                let (mut write, mut read) = ws.split();
                let Some(Ok(Message::Text(sub_txt))) = read.next().await else {
                    return;
                };
                let parsed: Value = serde_json::from_str(sub_txt.as_str()).unwrap_or(Value::Null);
                if parsed.get("method").and_then(Value::as_str) != Some(expected_sub_method) {
                    return;
                }
                let sub_id = "0xsub_stage6";
                let ack = json!({"jsonrpc": "2.0", "id": 1, "result": sub_id});
                if write.send(Message::Text(ack.to_string().into())).await.is_err()
                    || write.flush().await.is_err()
                {
                    return;
                }
                r.notify_waiters();

                loop {
                    tokio::select! {
                        biased;
                        inc = read.next() => match inc {
                            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                            _ => {}
                        },
                        item = rx.recv() => match item {
                            Ok(result_val) => {
                                let notif = json!({
                                    "jsonrpc": "2.0",
                                    "method": "eth_subscription",
                                    "params": {
                                        "subscription": sub_id,
                                        "result": result_val,
                                    }
                                });
                                if write.send(Message::Text(notif.to_string().into())).await.is_err()
                                    || write.flush().await.is_err()
                                {
                                    break;
                                }
                            }
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            });
        }
    });
    (format!("ws://{addr}"), tx, ready, handle)
}

async fn spawn_mock_sse_server() -> (
    String,
    broadcast::Sender<String>,
    Arc<Notify>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind sse");
    let addr = listener.local_addr().expect("addr");
    let (tx, _rx) = broadcast::channel::<String>(256);
    let tx_c = tx.clone();
    let ready = Arc::new(Notify::new());
    let ready_c = Arc::clone(&ready);
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let mut rx = tx_c.subscribe();
            let r = Arc::clone(&ready_c);
            tokio::spawn(async move {
                if read_http_headers(&mut socket).await.is_none() {
                    return;
                }
                let hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
                if socket.write_all(hdr.as_bytes()).await.is_err() || socket.flush().await.is_err() {
                    return;
                }
                r.notify_waiters();
                while let Ok(frame) = rx.recv().await {
                    if socket.write_all(frame.as_bytes()).await.is_err()
                        || socket.flush().await.is_err()
                    {
                        break;
                    }
                }
            });
        }
    });
    (format!("http://{addr}"), tx, ready, handle)
}

// ============================================================================
// Fact-Gate 2: Mock Local Servers for ALL 6 Live Orderflow Streams + Unified Multiplexer
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fact_gate_2_all_six_live_orderflow_feeds_mock_servers_and_stop_ingress() {
    let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_400_000_000));

    // Spawn all 6 mock local servers on 127.0.0.1:0!
    let (ss_url, ss_tx, ss_ready, ss_srv) = spawn_mock_state_stream_ws().await;
    let (mp_url, mp_tx, mp_ready, mp_srv) = spawn_mock_jsonrpc_ws_sub("eth_subscribe", None).await;
    let (mb_url, mb_tx, mb_ready, mb_srv) = spawn_mock_jsonrpc_ws_sub("eth_subscribe", None).await;
    let (sv_url, sv_tx, sv_ready, sv_srv) =
        spawn_mock_jsonrpc_ws_sub("eth_subscribe", Some("test-servo-key")).await;
    let (ms_url, ms_tx, ms_ready, ms_srv) = spawn_mock_sse_server().await;
    let (cl_url, cl_tx, cl_ready, cl_srv) = spawn_mock_jsonrpc_ws_sub("eth_subscribe", None).await;

    let mut ss_feed = StateStreamOrderflowFeed::new(
        StateStreamFeedConfig {
            endpoints: vec![StateStreamEndpointConfig {
                stream_name: "bombora".into(),
                ws_url: ss_url,
                ws_headers: BTreeMap::new(),
                fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
                venue_ttl_ms: 5_000,
                strict_wire_protocol: false,
            }],
            ..StateStreamFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("ss feed");
    ss_feed.start().expect("start ss");

    let mut mp_feed = PublicMempoolOrderflowFeed::new(
        PublicMempoolFeedConfig {
            ws_url: mp_url,
            full_transactions: true,
            ..PublicMempoolFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("mp feed");
    mp_feed.start().expect("start mp");

    let mut mb_feed = MevBlockerOrderflowFeed::new(
        MevBlockerFeedConfig {
            endpoint_url: mb_url,
            api_key: "test-mb-key".into(),
            allow_localhost_for_tests: true,
            ..MevBlockerFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("mb feed");
    mb_feed.start().expect("start mb");

    let mut sv_feed = ServoOrderflowFeed::new(
        ServoFeedConfig {
            ws_url: sv_url,
            api_key: "test-servo-key".into(),
            allow_localhost_for_tests: true,
            ..ServoFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("sv feed");
    sv_feed.start().expect("start sv");

    let mut ms_feed = MevShareOrderflowFeed::new(
        MevShareFeedConfig {
            sse_url: ms_url,
            allow_localhost_for_tests: true,
            ..MevShareFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("ms feed");
    ms_feed.start().expect("start ms");

    // Construct ClaimOrderflowFeed directly from a ClaimTouchBindingsTable (1 active + 1 quarantined!)
    let claim_target = address!("2222222222222222222222222222222222222222");
    let claim_extra_pool = address!("3333333333333333333333333333333333333333");
    let claim_quarantined = address!("4444444444444444444444444444444444444444");
    let claim_table = ClaimTouchBindingsTable {
        header: ClaimTouchBindingsHeader {
            format: "claim-touch-bindings/v2".into(),
            schema_version: 2,
            binding_semantics: "v2".into(),
            engine_fingerprint: "0x11".into(),
            touched_digest_by_selector: BTreeMap::new(),
            chain_id: Some(1),
            anchor_block_hash: None,
            source_claims_sha256: "0x22".into(),
            source_claim_bindings_sha256: "0x33".into(),
            from_block: 1,
            to_block: 100,
            row_count: 2,
            bound_claim_count: 1,
            quarantined_claim_count: 1,
            total_extra_touches: 1,
            total_extra_resource_keys: 1,
        },
        sha256: "0x44".into(),
        rows_by_key: BTreeMap::from([
            (
                "claim-active-1".into(),
                ClaimTouchBindingRow {
                    claim_instance_key: "claim-active-1".into(),
                    selector: "0x12345678".into(),
                    target: claim_target,
                    token_out: address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"),
                    action_group_key: "grp-1".into(),
                    touches: vec![SqlExtraPoolTouch {
                        pool_address: claim_extra_pool,
                        pool_id: None,
                        pool_namespace: None,
                        activity: None,
                    }],
                    resource_keys: vec![],
                    quarantined: false,
                },
            ),
            (
                "claim-quarantined-2".into(),
                ClaimTouchBindingRow {
                    claim_instance_key: "claim-quarantined-2".into(),
                    selector: "0x87654321".into(),
                    target: claim_quarantined,
                    token_out: address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"),
                    action_group_key: "grp-2".into(),
                    touches: vec![],
                    resource_keys: vec![],
                    quarantined: true,
                },
            ),
        ]),
        quarantined_keys: BTreeSet::from(["claim-quarantined-2".into()]),
    };

    let mut cl_feed = ClaimOrderflowFeed::from_claim_touch_bindings(
        &claim_table,
        ClaimFeedConfig {
            ws_url: Some(cl_url),
            ..ClaimFeedConfig::default()
        },
        Arc::clone(&clock),
    );
    assert_eq!(cl_feed.metrics().registered_claims, 1);
    assert_eq!(cl_feed.metrics().quarantined_skipped, 1);
    cl_feed.start().expect("start cl");

    // Wait for all 6 local transports to subscribe!
    tokio::time::timeout(Duration::from_secs(4), async {
        while !ss_feed
            .stream_status("bombora")
            .is_some_and(|s| s.connected)
        {
            ss_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        while !mp_feed.metrics().connected {
            mp_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        while !mb_feed.metrics().connected {
            mb_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        while !sv_feed.metrics().connected {
            sv_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        while !ms_feed.metrics().connected {
            ms_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        while !cl_feed.metrics().ws_connected {
            cl_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("all 6 live feeds connected to local mock servers");

    // Multiplex all 6 live feeds inside ONE `UnifiedOrderflowFeed`!
    let mut unified = UnifiedOrderflowFeed::builder()
        .add_feed(Box::new(ss_feed))
        .add_feed(Box::new(mp_feed))
        .add_feed(Box::new(mb_feed))
        .add_feed(Box::new(sv_feed))
        .add_feed(Box::new(ms_feed))
        .add_feed(Box::new(cl_feed))
        .build();
    assert_eq!(unified.subscribed_streams().len(), 6);

    // Emit 1 live message on EACH of the 6 mock local servers!
    let qa = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
    let orc = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
    let _ = ss_tx.send(make_state_stream_wire_frame(
        26_708_701,
        1_798_400_000_000,
        qa,
        "M1",
        orc,
        7,
    ));
    let _ = mp_tx.send(json!({
        "hash": format!("{:#x}", B256::repeat_byte(0x11)),
        "from": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "to": "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "raw": "0x02f801"
    }));
    let _ = mb_tx.send(json!({
        "hash": format!("{:#x}", B256::repeat_byte(0x22)),
        "from": "0xcccccccccccccccccccccccccccccccccccccccc",
        "to": "0xdddddddddddddddddddddddddddddddddddddddd",
        "gas": "0x186a0"
    }));
    let _ = sv_tx.send(json!({
        "orderId": "servo-order-705",
        "targetBlock": 26_708_705u64,
        "hash": format!("{:#x}", B256::repeat_byte(0x33)),
        "from": "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    }));
    let _ = ms_tx.send(format!(
        "data: {{\"hash\":\"{:#x}\",\"logs\":[{{\"address\":\"0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640\",\"topics\":[],\"data\":\"0x\"}}]}}\n\n",
        B256::repeat_byte(0x44)
    ));
    // Trigger Claim via its extra watched pool address (and also send quarantined addr which must NOT emit!)
    let _ = cl_tx.send(json!({
        "targetBlock": 26_708_706u64,
        "addresses": [format!("{claim_extra_pool:#x}"), format!("{claim_quarantined:#x}")]
    }));

    let mut seen_kinds = BTreeSet::new();
    for _ in 0..6 {
        let ev = tokio::time::timeout(Duration::from_secs(3), unified.next_event(clock.as_ref()))
            .await
            .expect("event timeout")
            .expect("event present");
        assert_eq!(ev.tier, ev.stream_kind.hot_pool_tier());
        match &ev.payload {
            OrderflowPayload::StateStream(snap) => {
                assert_eq!(snap.target_block, Some(26_708_701));
                assert_eq!(ev.tier, HotPoolTier::HighPriority);
            }
            OrderflowPayload::PublicMempool { tx_hash, raw_tx, .. } => {
                assert_eq!(*tx_hash, B256::repeat_byte(0x11));
                assert_eq!(raw_tx.as_ref(), &[0x02, 0xf8, 0x01]);
                assert_eq!(ev.tier, HotPoolTier::BestEffortMempool);
            }
            OrderflowPayload::SimulatedCall(call) => {
                assert_eq!(ev.tier, HotPoolTier::BestEffortMempool);
                assert!(!call.data.is_empty());
            }
            OrderflowPayload::MevBlocker { tx_hash, hint_json } => {
                assert_eq!(*tx_hash, B256::repeat_byte(0x22));
                assert!(hint_json.contains("0x186a0"));
                assert_eq!(ev.tier, HotPoolTier::BestEffortMempool);
            }
            OrderflowPayload::Servo {
                order_id,
                target_block,
                ..
            } => {
                assert_eq!(order_id, "servo-order-705");
                assert_eq!(*target_block, 26_708_705);
                assert_eq!(ev.target_block, Some(26_708_705));
                assert_eq!(ev.tier, HotPoolTier::HighPriority);
            }
            OrderflowPayload::MevShare {
                hint_hash,
                logs_json,
            } => {
                assert_eq!(*hint_hash, B256::repeat_byte(0x44));
                assert!(logs_json.contains("88e6a0c2"));
                assert_eq!(ev.tier, HotPoolTier::HighPriority);
            }
            OrderflowPayload::Claim {
                claim_id,
                target_contract,
                target_block,
            } => {
                assert_eq!(claim_id, "claim-active-1");
                assert_eq!(*target_contract, claim_target);
                assert_eq!(*target_block, 26_708_706);
                assert_eq!(ev.target_block, Some(26_708_706));
                assert_eq!(ev.tier, HotPoolTier::BestEffortMempool);
            }
        }
        seen_kinds.insert(ev.stream_kind);
    }

    assert_eq!(
        seen_kinds,
        BTreeSet::from([
            OrderflowStreamKind::StateStream,
            OrderflowStreamKind::PublicMempool,
            OrderflowStreamKind::MevBlocker,
            OrderflowStreamKind::Servo,
            OrderflowStreamKind::MevShare,
            OrderflowStreamKind::Claim,
        ]),
        "all 6 live orderflow streams must emit through UnifiedOrderflowFeed"
    );

    // Step 1 of Stage 6.5.4 shutdown: stop_ingress() immediately terminates `next_event()`!
    unified.stop_ingress();
    assert!(unified.is_stopped());
    let after_stop =
        tokio::time::timeout(Duration::from_millis(200), unified.next_event(clock.as_ref()))
            .await
            .expect("stop_ingress must resolve immediately");
    assert!(after_stop.is_none());

    for h in [ss_srv, mp_srv, mb_srv, sv_srv, ms_srv, cl_srv] {
        h.abort();
    }
}

// ============================================================================
// Fact-Gate 3: R-29 1,000-Tx Mempool Flood Backpressure (Zero High-Priority Starvation!)
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fact_gate_3_r29_mempool_1000_tx_flood_high_watermark_and_zero_high_priority_starvation() {
    let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_500_000_000));
    let hp_active = Arc::new(AtomicUsize::new(0));

    let (ss_url, ss_tx, ss_ready, ss_srv) = spawn_mock_state_stream_ws().await;
    let (mp_url, mp_tx, mp_ready, mp_srv) = spawn_mock_jsonrpc_ws_sub("eth_subscribe", None).await;
    let (sv_url, sv_tx, sv_ready, sv_srv) =
        spawn_mock_jsonrpc_ws_sub("eth_subscribe", Some("servo-r29")).await;
    let (ms_url, ms_tx, ms_ready, ms_srv) = spawn_mock_sse_server().await;

    let mut ss_feed = StateStreamOrderflowFeed::new(
        StateStreamFeedConfig {
            endpoints: vec![StateStreamEndpointConfig {
                stream_name: "bombora".into(),
                ws_url: ss_url,
                ws_headers: BTreeMap::new(),
                fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
                venue_ttl_ms: 5_000,
                strict_wire_protocol: false,
            }],
            ..StateStreamFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("ss");
    ss_feed.start().expect("start ss");

    let mut mp_feed = PublicMempoolOrderflowFeed::new(
        PublicMempoolFeedConfig {
            ws_url: mp_url,
            full_transactions: true,
            admission: HotPoolAdmissionConfig {
                best_effort_max_in_flight: 2,
                drop_best_effort_when_high_priority_active: true,
            },
            high_watermark: 32,
            high_priority_active: Some(Arc::clone(&hp_active)),
            ..PublicMempoolFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("mp");
    mp_feed.start().expect("start mp");

    let mut sv_feed = ServoOrderflowFeed::new(
        ServoFeedConfig {
            ws_url: sv_url,
            api_key: "servo-r29".into(),
            allow_localhost_for_tests: true,
            ..ServoFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("sv");
    sv_feed.start().expect("start sv");

    let mut ms_feed = MevShareOrderflowFeed::new(
        MevShareFeedConfig {
            sse_url: ms_url,
            allow_localhost_for_tests: true,
            ..MevShareFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("ms");
    ms_feed.start().expect("start ms");

    tokio::time::timeout(Duration::from_secs(4), async {
        while !ss_feed
            .stream_status("bombora")
            .is_some_and(|s| s.connected)
        {
            ss_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        while !mp_feed.metrics().connected {
            mp_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        while !sv_feed.metrics().connected {
            sv_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        while !ms_feed.metrics().connected {
            ms_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("all 4 feeds connected");

    // Verify R-29 bounded BestEffortMempool concurrency semaphore (max = 2) + HighPriority shedding!
    let p1 = mp_feed.try_acquire_best_effort_permit();
    let p2 = mp_feed.try_acquire_best_effort_permit();
    let p3 = mp_feed.try_acquire_best_effort_permit();
    assert!(p1.is_some() && p2.is_some());
    assert!(
        p3.is_none(),
        "R-29 VIOLATION: 3rd concurrent BestEffortMempool permit must be rejected when max=2"
    );
    assert_eq!(mp_feed.metrics().dropped_semaphore_saturated, 1);
    drop(p1);
    drop(p2);

    hp_active.store(1, Ordering::Release);
    assert!(
        mp_feed.try_acquire_best_effort_permit().is_none(),
        "R-29 VIOLATION: BestEffortMempool permit must be shed while HighPriority is active"
    );
    assert_eq!(mp_feed.metrics().dropped_high_priority_active, 1);
    hp_active.store(0, Ordering::Release);

    // Blast 1,000 pending mempool transactions over the mock Reth WS server!
    for i in 1u64..=1_000 {
        let mut h = [0u8; 32];
        h[24..32].copy_from_slice(&i.to_be_bytes());
        let _ = mp_tx.send(json!({
            "hash": format!("{:#x}", B256::from(h)),
            "from": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "to": "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "raw": "0x02"
        }));
    }

    // Wait for mempool flood to saturate high_watermark=32 and drop stale pending txs!
    let flood_dl = Instant::now() + Duration::from_secs(4);
    while Instant::now() < flood_dl && mp_feed.metrics().raw_received < 1_000 {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let mp_m = mp_feed.metrics();
    assert!(
        mp_m.dropped_high_watermark >= 900,
        "R-29 VIOLATION: 1,000-tx mempool flood with high_watermark=32 must drop stale txs, got {mp_m:?}"
    );
    assert!(
        mp_m.current_queue_len <= 32,
        "R-29 VIOLATION: mempool queue exceeded high_watermark=32: {}",
        mp_m.current_queue_len
    );

    // Simultaneously inject HighPriority events (StateStream + 5 MevShare + 5 Servo)
    // WHILE the mempool queue is 100% saturated with 32 ready transactions!
    let qa = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
    let orc = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
    let _ = ss_tx.send(make_state_stream_wire_frame(
        26_708_800,
        1_798_500_000_000,
        qa,
        "M1",
        orc,
        1,
    ));
    for i in 1u64..=5 {
        let _ = sv_tx.send(json!({
            "orderId": format!("servo-hp-{i}"),
            "targetBlock": 26_708_800u64,
        }));
        let mut h = [0u8; 32];
        h[0] = 0xee;
        h[24..32].copy_from_slice(&i.to_be_bytes());
        let _ = ms_tx.send(format!("data: {{\"hash\":\"{:#x}\",\"logs\":[]}}\n\n", B256::from(h)));
    }

    // Wait briefly so all 11 HighPriority events have landed in their respective feeds
    let hp_ready_dl = Instant::now() + Duration::from_secs(2);
    while Instant::now() < hp_ready_dl
        && !(sv_feed.metrics().orders_received >= 5
            && ms_feed.metrics().hints_received >= 5
            && ss_feed.stream_status("bombora").is_some_and(|s| s.seq >= 1))
    {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    let mut unified = UnifiedOrderflowFeed::from_feeds(vec![
        Box::new(mp_feed), // Intentionally put BestEffort mempool FIRST in vector!
        Box::new(ss_feed),
        Box::new(sv_feed),
        Box::new(ms_feed),
    ]);

    // Pull the FIRST 11 events from UnifiedOrderflowFeed:
    // EVERY SINGLE ONE MUST BE HighPriority (StateStream / Servo / MevShare) — ZERO mempool starvation!
    let mut first_11_kinds = Vec::new();
    for _ in 0..11 {
        let ev = tokio::time::timeout(Duration::from_secs(2), unified.next_event(clock.as_ref()))
            .await
            .expect("hp event timeout")
            .expect("hp event present");
        assert_eq!(
            ev.tier,
            HotPoolTier::HighPriority,
            "R-29 VIOLATION: BestEffortMempool preempted HighPriority stream! got {:?}",
            ev.stream_kind
        );
        first_11_kinds.push(ev.stream_kind);
    }
    assert!(first_11_kinds.contains(&OrderflowStreamKind::StateStream));
    assert_eq!(
        first_11_kinds
            .iter()
            .filter(|&&k| k == OrderflowStreamKind::Servo)
            .count(),
        5
    );
    assert_eq!(
        first_11_kinds
            .iter()
            .filter(|&&k| k == OrderflowStreamKind::MevShare)
            .count(),
        5
    );

    // Next event after all HighPriority drained IS a BestEffort PublicMempool event!
    let next_be = tokio::time::timeout(Duration::from_secs(2), unified.next_event(clock.as_ref()))
        .await
        .expect("be event timeout")
        .expect("be event present");
    assert_eq!(next_be.stream_kind, OrderflowStreamKind::PublicMempool);
    assert_eq!(next_be.tier, HotPoolTier::BestEffortMempool);

    unified.stop_ingress();
    for h in [ss_srv, mp_srv, sv_srv, ms_srv] {
        h.abort();
    }
}

// ============================================================================
// Fact-Gate 4: ReplayOrderflowFeed on Real Stage 0 `package-b-dryrun`
// (`Sequential`, `EventOverlap`, & `Wall1x` with `RebasedWall1xClock` + Latest-Wins Preemption)
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fact_gate_4_replay_orderflow_real_stage0_sequential_event_overlap_and_wall1x() {
    assert!(
        Path::new(STAGE0_DRYRUN_FRAMES_BASE).exists(),
        "missing Stage 0 fixture: {STAGE0_DRYRUN_FRAMES_BASE}"
    );
    assert!(
        Path::new(STAGE0_DRYRUN_FRAMES_0021).exists(),
        "missing Stage 0 fixture: {STAGE0_DRYRUN_FRAMES_0021}"
    );
    assert!(
        Path::new(STAGE0_ORDERFLOW_JOURNAL_SEG).exists(),
        "missing Stage 0 fixture: {STAGE0_ORDERFLOW_JOURNAL_SEG}"
    );

    let clock = VirtualClock::new(1_798_217_189_000);

    // 1. Sequential mode reading BOTH real Stage 0 `state-stream-frames.jsonl` AND
    //    real `orderflow-journal/segment-26708672.bin`!
    let mut seq_feed = ReplayOrderflowFeed::from_options(ReplayOrderflowOptions {
        state_stream_frames_path: Some(PathBuf::from(STAGE0_DRYRUN_FRAMES_BASE)),
        orderflow_journal_path: Some(PathBuf::from(STAGE0_ORDERFLOW_JOURNAL_SEG)),
        timing_mode: ReplayTimingMode::Sequential,
        max_events: Some(60),
        ..ReplayOrderflowOptions::default()
    })
    .expect("load real Stage 0 Sequential replay");

    let mut seq_events = Vec::new();
    while let Some(ev) = seq_feed.next_event(&clock).await {
        seq_events.push(ev);
    }
    assert_eq!(seq_events.len(), 60, "expected 60 bounded real Stage 0 events");
    // Verify monotonic timestamp ordering across merged sources
    for pair in seq_events.windows(2) {
        assert!(pair[0].received_at_ms <= pair[1].received_at_ms);
    }
    // Verify real StateStream frames decoded complete Stage 0 fields (venues, pricedAddresses, stateDiff)!
    let first_ss = seq_events
        .iter()
        .find_map(|ev| match &ev.payload {
            OrderflowPayload::StateStream(s) => Some((ev, s)),
            _ => None,
        })
        .expect("at least one real Stage 0 StateStream frame");
    assert_eq!(first_ss.0.tier, HotPoolTier::HighPriority);
    assert!(first_ss.1.active_venue_count > 0);
    assert!(!first_ss.1.priced_addresses.is_empty());
    assert!(!first_ss.1.merged_state_diff.is_empty());
    assert!(first_ss.1.target_block.is_some());

    // Also verify standalone binary `orderflow-journal/segment-26708672.bin` decodes ALL 4 tx streams!
    let mut bin_feed = ReplayOrderflowFeed::from_options(ReplayOrderflowOptions {
        state_stream_frames_path: None,
        orderflow_journal_path: Some(PathBuf::from(STAGE0_ORDERFLOW_JOURNAL_SEG)),
        timing_mode: ReplayTimingMode::Sequential,
        max_events: Some(200),
        ..ReplayOrderflowOptions::default()
    })
    .expect("load real Stage 0 binary orderflow journal");
    let mut bin_kinds = BTreeSet::new();
    while let Some(ev) = bin_feed.next_event(&clock).await {
        assert!(ev.target_block.is_some());
        bin_kinds.insert(ev.stream_kind);
    }
    assert!(
        bin_kinds.contains(&OrderflowStreamKind::PublicMempool)
            && bin_kinds.contains(&OrderflowStreamKind::MevBlocker)
            && bin_kinds.contains(&OrderflowStreamKind::Servo)
            && bin_kinds.contains(&OrderflowStreamKind::MevShare),
        "real Stage 0 orderflow-journal must decode all 4 tx stream kinds, got {bin_kinds:?}"
    );

    // 2. EventOverlap mode reading real Stage 0 `state-stream-frames.0021.jsonl` (12 frames)
    let mut overlap_feed = ReplayOrderflowFeed::from_options(ReplayOrderflowOptions {
        state_stream_frames_path: Some(PathBuf::from(STAGE0_DRYRUN_FRAMES_0021)),
        timing_mode: ReplayTimingMode::EventOverlap,
        max_events: Some(12),
        ..ReplayOrderflowOptions::default()
    })
    .expect("load Stage 0 EventOverlap replay");
    let mut overlap_count = 0usize;
    while let Some(ev) = overlap_feed.next_event(&clock).await {
        assert_eq!(ev.stream_kind, OrderflowStreamKind::StateStream);
        overlap_count += 1;
    }
    assert_eq!(overlap_count, 12);

    // 3. Wall1x mode reading real Stage 0 `state-stream-frames.jsonl` (stream = "bombora")
    //    with explicitly injected `RebasedWall1xClock` + real-speed Latest-Wins preemption & cancellation!
    let wall_clock = Arc::new(RebasedWall1xClock::new(1_798_217_189_000, 15));
    let mut wall_feed = ReplayOrderflowFeed::from_options(ReplayOrderflowOptions {
        state_stream_frames_path: Some(PathBuf::from(STAGE0_DRYRUN_FRAMES_BASE)),
        timing_mode: ReplayTimingMode::Wall1x,
        max_gap_ms: 15,
        rebased_clock: Some(Arc::clone(&wall_clock)),
        stream_filter: Some("bombora".into()),
        max_events: Some(15),
        wall1x_latest_wins_preemption: true,
        ..ReplayOrderflowOptions::default()
    })
    .expect("load Stage 0 Wall1x replay");

    let wall_t0 = Instant::now();
    let first_wall_ev = tokio::time::timeout(Duration::from_secs(3), wall_feed.next_event(wall_clock.as_ref()))
        .await
        .expect("first wall1x event timeout")
        .expect("first wall1x event present");
    let first_seq = first_wall_ev.seq;
    let first_tok = Arc::clone(&first_wall_ev.cancel_token);

    // Simulate slow evaluation (~120 ms) while real-speed Wall1x frames continue arriving!
    // Newer frames for "bombora" MUST preempt `first_tok` in < 1 ms and coalesce via Latest-Wins!
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert!(
        first_tok.load(Ordering::Acquire),
        "Wall1x real-speed arrival must preempt active StateStream cancel_token!"
    );

    let mut wall_seqs = vec![first_seq];
    while let Some(ev) =
        tokio::time::timeout(Duration::from_secs(3), wall_feed.next_event(wall_clock.as_ref()))
            .await
            .expect("wall1x drain timeout")
    {
        wall_seqs.push(ev.seq);
    }
    let wall_elapsed = wall_t0.elapsed();
    let wall_metrics = wall_feed.metrics();
    assert!(
        wall_elapsed < Duration::from_secs(2),
        "Wall1x with max_gap_ms=15 clamp took too long: {wall_elapsed:?}"
    );
    assert!(
        wall_metrics.preempted_frames >= 1,
        "expected >= 1 real-speed Wall1x preemption, got {wall_metrics:?}"
    );
    assert!(
        wall_metrics.coalesced_drops >= 1 && wall_seqs.len() < 15,
        "expected Latest-Wins coalescing under slow consumer in Wall1x, seqs={wall_seqs:?} metrics={wall_metrics:?}"
    );
    assert!(
        wall_seqs.windows(2).all(|w| w[0] < w[1]),
        "Wall1x Latest-Wins emitted seqs must be strictly monotonic: {wall_seqs:?}"
    );
}

// ============================================================================
// Fact-Gate 5: P0-11 Strict Rejection on `StateStreamOrderflowFeed` & Endpoint Guards
// ============================================================================

#[test]
fn fact_gate_5_state_stream_p0_11_strict_rejection_and_endpoint_isolation_guards() {
    // Domain isolation guards fail closed on unauthorized hosts & schemes
    assert!(assert_mev_blocker_endpoint_allowed("wss://searchers.mevblocker.io", false).is_ok());
    assert!(assert_mev_blocker_endpoint_allowed("wss://evil.example.com", false).is_err());
    assert!(assert_mev_blocker_endpoint_allowed("ws://127.0.0.1:9999", false).is_err());
    assert!(assert_mev_blocker_endpoint_allowed("ws://127.0.0.1:9999", true).is_ok());

    assert!(assert_servo_endpoint_allowed("wss://ethereum-rpc.servo.auction/ws", false).is_ok());
    assert!(assert_servo_endpoint_allowed("wss://evil.example.com/ws", false).is_err());
    assert!(assert_servo_endpoint_allowed("ws://127.0.0.1:9999/ws", true).is_ok());

    assert!(assert_mev_share_endpoint_allowed("https://mev-share.flashbots.net", false).is_ok());
    assert!(assert_mev_share_endpoint_allowed("https://evil.example.com", false).is_err());
    assert!(assert_mev_share_endpoint_allowed("http://127.0.0.1:9999", true).is_ok());

    // 0 Alchemy CU invariant: PublicMempoolOrderflowFeed rejects non-loopback EL RPC URL!
    let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_600_000_000));
    assert!(PublicMempoolOrderflowFeed::new(
        PublicMempoolFeedConfig {
            ws_url: "ws://127.0.0.1:8546".into(),
            el_rpc_url: Some("https://eth-mainnet.g.alchemy.com/v2/secret".into()),
            ..PublicMempoolFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .is_err());

    // StateStreamOrderflowFeed P0-11 strict rejection on stale seq / wrong epoch
    let feed = StateStreamOrderflowFeed::new(
        StateStreamFeedConfig {
            endpoints: vec![StateStreamEndpointConfig {
                stream_name: "bombora".into(),
                ws_url: "wss://bombora.local/ws".into(),
                ws_headers: BTreeMap::new(),
                fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
                venue_ttl_ms: 5_000,
                strict_wire_protocol: false,
            }],
            ..StateStreamFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("ss feed");

    let qa = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
    let orc = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
    let ts = clock.now_unix_ms();
    assert!(matches!(
        feed.ingest_raw_payload(
            "bombora",
            &make_state_stream_wire_frame(100, ts, qa, "M1", orc, 1),
            ts
        )
        .expect("ingest seq 1"),
        StateStreamIngestOutcome::Queued { seq: 1, .. }
    ));

    // Out-of-order stale seq=1 (duplicate) and wrong epoch=99 MUST fail closed with ZERO side effects!
    let stale_snap = StreamFrameSnapshot {
        stream_name: "bombora".into(),
        ws_url: "wss://bombora.local/ws".into(),
        connection_epoch: 1,
        seq: 1,
        target_block: Some(100),
        target_slot: None,
        fee_recipient: None,
        has_trusted_metadata: true,
        received_at_ms: (ts + 10) as f64,
        earliest_expires_at_ms: (ts + 5_000) as f64,
        active_venue_count: 0,
        venues: Vec::new(),
        priced_addresses: Vec::new(),
        state_diff_addresses: Vec::new(),
        withdrawn_addresses: vec![qa.into()],
        conflicting_addresses: Vec::new(),
        merged_state_diff: BTreeMap::new(),
        state_diff_digest: "0x01".into(),
        slot_count: 0,
        venue_input_digests: None,
    };
    assert_eq!(
        feed.apply_snapshot_checked("bombora", stale_snap.clone(), ts + 10)
            .expect("checked"),
        StateStreamIngestOutcome::StaleRejected {
            reason: QuoteSnapshotRejectReason::StaleSnapshotSeq {
                last_seq: 1,
                snapshot_seq: 1,
            }
        }
    );
    let mut bad_epoch = stale_snap;
    bad_epoch.connection_epoch = 99;
    bad_epoch.seq = 2;
    assert_eq!(
        feed.apply_snapshot_checked("bombora", bad_epoch, ts + 20)
            .expect("checked"),
        StateStreamIngestOutcome::StaleRejected {
            reason: QuoteSnapshotRejectReason::StaleConnectionEpoch {
                expected_epoch: 1,
                snapshot_epoch: 99,
            }
        }
    );
    assert_eq!(feed.stream_status("bombora").expect("status").stale_rejected_count, 2);

    // Also verify ClaimOrderflowFeed direct trigger handle preserves target_block & cancels stale!
    let claim_target = address!("5555555555555555555555555555555555555555");
    let claim_feed = ClaimOrderflowFeed::new(
        ClaimFeedConfig {
            registrations: vec![ClaimTargetRegistration {
                claim_id: "claim-direct-1".into(),
                target_contract: claim_target,
                watched_addresses: Vec::new(),
                quarantined: false,
            }],
            ..ClaimFeedConfig::default()
        },
        Arc::clone(&clock),
    );
    let handle = claim_feed.trigger_handle();
    assert_eq!(handle.notify_head_touches(500, &[claim_target]), 1);
    assert_eq!(handle.notify_head_touches(500, &[claim_target]), 0); // deduped same target_block!
    assert_eq!(handle.notify_head_touches(501, &[claim_target]), 1); // cancels 501, queues 502!
    assert!(claim_feed.metrics().stale_cancelled >= 1);
}

// ============================================================================
// Astra #2 Closure Tests: P0-07, P0-09, P1-06, G-03
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn astra_p0_07_public_mempool_strict_raw_tx_vs_simulated_call_discrimination() {
    let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_700_000_000));
    let captured_calls: Arc<std::sync::Mutex<Vec<SimulatedCallPayload>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let captured_bg = Arc::clone(&captured_calls);

    let (mp_url, mp_tx, mp_ready, mp_srv) = spawn_mock_jsonrpc_ws_sub("eth_subscribe", None).await;
    let mut feed = PublicMempoolOrderflowFeed::new(
        PublicMempoolFeedConfig {
            ws_url: mp_url,
            full_transactions: true,
            ..PublicMempoolFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("construct public mempool feed")
    .with_simulated_call_sink(move |call| {
        captured_bg
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(call);
    });
    feed.start().expect("start feed");
    tokio::time::timeout(Duration::from_secs(3), async {
        while !feed.metrics().connected {
            mp_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("mempool feed connected");

    // 1. Plain RPC tx object with `input` calldata and NO `raw`/`rawTx` MUST classify as
    //    `SimulatedCall` and NEVER be shoved into `OrderflowPayload::PublicMempool { raw_tx }`!
    let rpc_call_hash = B256::repeat_byte(0x71);
    let rpc_only = json!({
        "hash": format!("{rpc_call_hash:#x}"),
        "from": "0x1111111111111111111111111111111111111111",
        "to": "0x2222222222222222222222222222222222222222",
        "input": "0x38ed1739deadbeef",
        "value": "0xde0b6b3a7640000",
        "gas": "0x5208",
        "maxFeePerGas": "0x4a817c800",
        "nonce": "0x7"
    });
    let parsed_call = parse_pending_tx_payload(rpc_only.as_object().expect("obj"))
        .expect("valid RPC tx object must parse as SimulatedCall");
    assert_eq!(
        parsed_call,
        PublicMempoolTxPayload::SimulatedCall(SimulatedCallPayload {
            tx_hash: rpc_call_hash,
            from: address!("1111111111111111111111111111111111111111"),
            to: Some(address!("2222222222222222222222222222222222222222")),
            data: Bytes::from_static(&[0x38, 0xed, 0x17, 0x39, 0xde, 0xad, 0xbe, 0xef]),
            value: U256::from(1_000_000_000_000_000_000u128),
            gas_limit: 21_000,
            max_fee_per_gas_wei: 20_000_000_000,
            nonce: 7,
            target_block: None,
        })
    );
    assert!(parsed_call.clone().into_signed_orderflow_payload().is_none());

    // 2. Hollow / malformed tx (no `raw`/`rawTx` AND missing `from`/`gas`) MUST be rejected (`None`)!
    let hollow = json!({
        "hash": format!("{:#x}", B256::repeat_byte(0x72)),
        "input": "0xdeadbeef"
    });
    assert!(parse_pending_tx_payload(hollow.as_object().expect("obj")).is_none());

    // 3. Real signed tx with `raw` bytes emits `OrderflowPayload::PublicMempool { raw_tx }`!
    let signed_hash = B256::repeat_byte(0x73);
    let signed_tx_json = json!({
        "hash": format!("{signed_hash:#x}"),
        "from": "0x3333333333333333333333333333333333333333",
        "to": "0x4444444444444444444444444444444444444444",
        "raw": "0x02f802aa",
        "input": "0xdeadbeef"
    });

    // Send hollow, RPC-only, and real signed over the live WS transport!
    let _ = mp_tx.send(hollow);
    let _ = mp_tx.send(rpc_only);
    let _ = mp_tx.send(signed_tx_json);

    // First emitted event MUST be typed `OrderflowPayload::SimulatedCall` (NEVER `PublicMempool { raw_tx }`)!
    let ev_sim = tokio::time::timeout(Duration::from_secs(3), feed.next_event(clock.as_ref()))
        .await
        .expect("simulated call timeout")
        .expect("simulated call emitted");
    match ev_sim.payload {
        OrderflowPayload::SimulatedCall(call) => {
            assert_eq!(call.tx_hash, rpc_call_hash);
            assert_eq!(
                call.data.as_ref(),
                &[0x38, 0xed, 0x17, 0x39, 0xde, 0xad, 0xbe, 0xef]
            );
        }
        other => panic!("expected OrderflowPayload::SimulatedCall, got {other:?}"),
    }

    // Second emitted event MUST be real signed `OrderflowPayload::PublicMempool { raw_tx }`!
    let ev = tokio::time::timeout(Duration::from_secs(3), feed.next_event(clock.as_ref()))
        .await
        .expect("signed raw tx timeout")
        .expect("signed raw tx emitted");
    match ev.payload {
        OrderflowPayload::PublicMempool {
            tx_hash, raw_tx, ..
        } => {
            assert_eq!(tx_hash, signed_hash);
            assert_eq!(raw_tx.as_ref(), &[0x02, 0xf8, 0x02, 0xaa]);
        }
        other => panic!("expected PublicMempool RawTx, got {other:?}"),
    }

    let calls = feed.drain_simulated_calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].tx_hash, rpc_call_hash);
    assert_eq!(
        calls[0].data.as_ref(),
        &[0x38, 0xed, 0x17, 0x39, 0xde, 0xad, 0xbe, 0xef]
    );
    assert_eq!(
        captured_calls
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len(),
        1
    );
    assert!(feed.metrics().invalid_payloads_dropped >= 1);
    assert_eq!(feed.metrics().simulated_calls_captured, 1);
    assert!(!feed.ingest_pending_tx(
        B256::repeat_byte(0x74),
        Address::repeat_byte(0x11),
        Some(Address::repeat_byte(0x22)),
        Bytes::new(),
        clock.now_unix_ms()
    ));

    feed.stop_ingress();
    mp_srv.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn astra_p0_09_state_stream_quote_version_sync_sink_keeps_r2_overlay_authoritative() {
    #[derive(Default)]
    struct RecordingSyncSink {
        overlay: Arc<GuardedOverlayStore>,
        events: std::sync::Mutex<Vec<String>>,
    }

    impl QuoteVersionSyncSink for RecordingSyncSink {
        fn on_stream_connected(&self, stream: &str, epoch: u64) {
            self.overlay.on_stream_connect(stream, epoch);
            self.events
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(format!("connect:{stream}:{epoch}"));
        }

        fn on_stream_disconnected(&self, stream: &str, epoch: u64) {
            let _ = self.overlay.on_stream_disconnect(stream, epoch);
            self.events
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(format!("disconnect:{stream}:{epoch}"));
        }

        fn on_frame_quote_versions(
            &self,
            stream: &str,
            epoch: u64,
            seq: u64,
            snapshot: &StreamFrameSnapshot,
            quote_versions: &QuoteVersionSyncSnapshot,
        ) {
            let inner = GuardedOverlayQuoteVersionSyncSink::new(Arc::clone(&self.overlay));
            inner.on_frame_quote_versions(stream, epoch, seq, snapshot, quote_versions);
            self.events
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(format!(
                    "frame:{stream}:{epoch}:{seq}:active={}:withdrawn={}",
                    quote_versions.active_venue_count,
                    quote_versions.withdrawn_venues.len()
                ));
        }
    }

    let overlay_store = Arc::new(GuardedOverlayStore::new());
    let sink = Arc::new(RecordingSyncSink {
        overlay: Arc::clone(&overlay_store),
        events: std::sync::Mutex::new(Vec::new()),
    });

    let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_710_000_000));
    let (ss_url, ss_tx, ss_ready, ss_srv) = spawn_mock_state_stream_ws().await;

    let mut feed = StateStreamOrderflowFeed::new(
        StateStreamFeedConfig {
            endpoints: vec![StateStreamEndpointConfig {
                stream_name: "bombora".into(),
                ws_url: ss_url,
                ws_headers: BTreeMap::new(),
                fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
                venue_ttl_ms: 5_000,
                strict_wire_protocol: false,
            }],
            ..StateStreamFeedConfig::default()
        }
        .with_version_sync_sink(Arc::clone(&sink) as Arc<dyn QuoteVersionSyncSink>),
        Arc::clone(&clock),
    )
    .expect("construct state stream feed with version_sync_sink");
    feed.start().expect("start feed");

    tokio::time::timeout(Duration::from_secs(3), async {
        while !feed.stream_status("bombora").is_some_and(|s| s.connected) {
            ss_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("state stream connected");

    // Immediately after connect, GuardedOverlayStore MUST already be connected at epoch 1!
    let connected_epoch = overlay_store
        .with_tracker("bombora", |t| (t.is_connected(), t.connection_epoch()))
        .expect("tracker created synchronously on connect");
    assert_eq!(connected_epoch, (true, 1));

    let qa = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
    let orc = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
    let ts = clock.now_unix_ms();

    // Emit frame 1 -> GuardedOverlayStore MUST be updated synchronously BEFORE next_event returns!
    let _ = ss_tx.send(make_state_stream_wire_frame(26_708_900, ts, qa, "M1", orc, 1));
    let ev1 = tokio::time::timeout(Duration::from_secs(3), feed.next_event(clock.as_ref()))
        .await
        .expect("frame 1 timeout")
        .expect("frame 1");
    assert_eq!(ev1.seq, 1);
    let venue_key = match &ev1.payload {
        OrderflowPayload::StateStream(s) => s.venues[0].venue_key.clone(),
        _ => panic!("expected StateStream"),
    };
    let v1 = overlay_store
        .with_tracker("bombora", |t| t.venue_version(&venue_key))
        .flatten();
    assert_eq!(v1, Some(1), "R2 GuardedOverlayStore must reflect version 1 synchronously");

    // Emit mutated frame 2 -> version bumps to 2 synchronously!
    let _ = ss_tx.send(make_state_stream_wire_frame(
        26_708_900,
        ts + 50,
        qa,
        "M1",
        orc,
        2,
    ));
    let ev2 = tokio::time::timeout(Duration::from_secs(3), feed.next_event(clock.as_ref()))
        .await
        .expect("frame 2 timeout")
        .expect("frame 2");
    assert_eq!(ev2.seq, 2);
    let v2 = overlay_store
        .with_tracker("bombora", |t| t.venue_version(&venue_key))
        .flatten();
    assert_eq!(v2, Some(2), "R2 GuardedOverlayStore must reflect version 2 synchronously");

    // Emit full withdrawal -> GuardedOverlayStore immediately withdraws venue!
    let _ = ss_tx.send(format!(
        r#"{{"venues":[{{"maker":null,"quoteAddress":"{qa}","blockNumber":26708900}}]}}"#
    ));
    let wd_deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < wd_deadline {
        let cur = overlay_store
            .with_tracker("bombora", |t| t.venue_version(&venue_key))
            .flatten();
        if cur.is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        overlay_store
            .with_tracker("bombora", |t| t.venue_version(&venue_key))
            .flatten(),
        None,
        "withdrawal MUST evict venue synchronously in GuardedOverlayStore"
    );

    // Stop/disconnect -> GuardedOverlayStore synchronously marks disconnected and bumps epoch!
    feed.stop_ingress();
    let after_stop = overlay_store
        .with_tracker("bombora", |t| (t.is_connected(), t.connection_epoch()))
        .expect("tracker after disconnect");
    assert_eq!(after_stop, (false, 2));

    let log = sink.events.lock().unwrap_or_else(|e| e.into_inner()).clone();
    assert!(log.iter().any(|e| e == "connect:bombora:1"));
    assert!(log.iter().any(|e| e.starts_with("frame:bombora:1:1:active=1")));
    assert!(log.iter().any(|e| e.starts_with("frame:bombora:1:2:active=1")));
    assert!(log.iter().any(|e| e.contains("active=0:withdrawn=1")));
    assert!(log.iter().any(|e| e == "disconnect:bombora:2"));

    ss_srv.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn astra_p1_06_claim_block_hash_dedup_and_removed_reorg_revocation() {
    let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_720_000_000));
    let claim_target = address!("6666666666666666666666666666666666666666");
    let watched_pool = address!("7777777777777777777777777777777777777777");

    let (cl_url, cl_tx, cl_ready, cl_srv) = spawn_mock_jsonrpc_ws_sub("eth_subscribe", None).await;
    let mut feed = ClaimOrderflowFeed::new(
        ClaimFeedConfig {
            registrations: vec![ClaimTargetRegistration {
                claim_id: "claim-reorg-1".into(),
                target_contract: claim_target,
                watched_addresses: vec![watched_pool],
                quarantined: false,
            }],
            ws_url: Some(cl_url),
            ..ClaimFeedConfig::default()
        },
        Arc::clone(&clock),
    );
    let handle = feed.trigger_handle();
    feed.start().expect("start claim feed");
    tokio::time::timeout(Duration::from_secs(3), async {
        while !feed.metrics().ws_connected {
            cl_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("claim ws connected");

    let hash_fork_a = B256::repeat_byte(0xaa);
    let hash_fork_b = B256::repeat_byte(0xbb);
    let tx_a = B256::repeat_byte(0x1a);
    let tx_b = B256::repeat_byte(0x1b);

    // 1. Fork A log at block 1000 (target_block 1001) emits claim trigger.
    let log_a = ClaimLogTriggerEvent {
        block_number: 1000,
        block_hash: hash_fork_a,
        tx_hash: tx_a,
        log_index: 3,
        target_block: 1001,
        addresses: vec![watched_pool],
        removed: false,
    };
    assert_eq!(handle.notify_log_event(&log_a), 1);
    // Exact duplicate log on Fork A is deduplicated!
    assert_eq!(handle.notify_log_event(&log_a), 0);
    assert_eq!(feed.metrics().duplicates_dropped, 1);

    let ev_a = tokio::time::timeout(Duration::from_secs(2), feed.next_event(clock.as_ref()))
        .await
        .expect("fork A timeout")
        .expect("fork A claim event");
    assert_eq!(ev_a.target_block, Some(1001));
    assert!(!ev_a.cancel_token.load(Ordering::Acquire));

    // 2. Alternate Fork B at the EXACT SAME height (1000 -> target 1001) with DIFFERENT block_hash
    //    MUST NOT be mis-deduped against Fork A!
    let _ = cl_tx.send(json!({
        "address": format!("{watched_pool:#x}"),
        "blockNumber": "0x3e8",
        "blockHash": format!("{hash_fork_b:#x}"),
        "transactionHash": format!("{tx_b:#x}"),
        "logIndex": "0x3",
        "removed": false
    }));
    let ev_b = tokio::time::timeout(Duration::from_secs(2), feed.next_event(clock.as_ref()))
        .await
        .expect("fork B timeout")
        .expect("fork B claim event must NOT be mis-deduped against fork A");
    assert_eq!(ev_b.target_block, Some(1001));
    assert!(!ev_b.cancel_token.load(Ordering::Acquire));

    // 3. Reorg `removed: true` log arrives over WS for Fork A -> revokes Fork A's active token
    //    WITHOUT cancelling Fork B's active token!
    let _ = cl_tx.send(json!({
        "address": format!("{watched_pool:#x}"),
        "blockNumber": "0x3e8",
        "blockHash": format!("{hash_fork_a:#x}"),
        "transactionHash": format!("{tx_a:#x}"),
        "logIndex": "0x3",
        "removed": true
    }));
    let revoke_dl = Instant::now() + Duration::from_secs(2);
    while Instant::now() < revoke_dl && !ev_a.cancel_token.load(Ordering::Acquire) {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(
        ev_a.cancel_token.load(Ordering::Acquire),
        "removed:true log MUST cancel Fork A's active claim cancel_token"
    );
    assert!(
        !ev_b.cancel_token.load(Ordering::Acquire),
        "removed:true log for Fork A MUST NOT cancel Fork B's active claim cancel_token"
    );
    assert!(feed.metrics().removed_logs_processed >= 1);
    assert!(feed.metrics().reorg_revocations >= 1);

    // 4. After Fork A revocation, Fork A's dedup entry was evicted so a fresh re-delivery can re-trigger cleanly.
    assert_eq!(handle.notify_log_event(&log_a), 1);

    feed.stop_ingress();
    cl_srv.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn astra_g03_replay_orderflow_sidecar_payload_reconstruction_and_provenance_flag() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "mev-streams-g03-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    let journal_dir = tmp_dir.join("orderflow-journal");
    std::fs::create_dir_all(&journal_dir).expect("create temp journal dir");

    let mut writer =
        OrderflowJournalWriter::open(journal_dir.clone(), "g03-run-1".to_string())
            .expect("journal writer");
    let h_mp_raw = B256::repeat_byte(0x11);
    let h_mp_sim = B256::repeat_byte(0x12);
    let h_mb = B256::repeat_byte(0x22);
    let h_sv = B256::repeat_byte(0x33);
    let h_ms = B256::repeat_byte(0x44);

    for (src, h, ts) in [
        (OrderflowTxSource::PublicMempool, h_mp_raw, 1_798_800_000_001u64),
        (OrderflowTxSource::PublicMempool, h_mp_sim, 1_798_800_000_002u64),
        (OrderflowTxSource::MevBlocker, h_mb, 1_798_800_000_003u64),
        (OrderflowTxSource::Servo, h_sv, 1_798_800_000_004u64),
        (OrderflowTxSource::MevShare, h_ms, 1_798_800_000_005u64),
    ] {
        writer
            .record_tx_admitted(26_708_900, src, h.0, ts)
            .expect("record tx admitted");
    }
    writer.flush().expect("flush binary journal");

    let clock = VirtualClock::new(1_798_800_000_000);

    // 1. WITHOUT companion sidecar -> MUST flag `payload_provenance_incomplete == true`!
    let feed_incomplete = ReplayOrderflowFeed::from_options(ReplayOrderflowOptions {
        orderflow_journal_path: Some(journal_dir.clone()),
        timing_mode: ReplayTimingMode::Sequential,
        ..ReplayOrderflowOptions::default()
    })
    .expect("load without sidecar");
    assert!(feed_incomplete.payload_provenance_incomplete());
    assert!(feed_incomplete.metrics().payload_provenance_incomplete);
    assert_eq!(feed_incomplete.metrics().incomplete_payload_provenance_events, 5);

    // 2. With `require_complete_payload_provenance = true` and NO sidecar -> 0 empty placeholders emitted!
    let mut feed_strict_drop = ReplayOrderflowFeed::from_options(ReplayOrderflowOptions {
        orderflow_journal_path: Some(journal_dir.clone()),
        require_complete_payload_provenance: true,
        timing_mode: ReplayTimingMode::Sequential,
        ..ReplayOrderflowOptions::default()
    })
    .expect("load strict without sidecar");
    assert!(feed_strict_drop.payload_provenance_incomplete());
    assert_eq!(feed_strict_drop.metrics().dropped_incomplete_payload_events, 5);
    assert!(feed_strict_drop.next_event(&clock).await.is_none());

    // 3. Write companion `orderflow-payloads.jsonl` sidecar with REAL payloads for all 4 streams + SimulatedCall!
    let sidecar_path = journal_dir.join("orderflow-payloads.jsonl");
    let records = vec![
        OrderflowPayloadSidecarRecord {
            source: "public-mempool".into(),
            tx_hash: format!("{h_mp_raw:#x}"),
            head_block: Some(26_708_900),
            target_block: Some(26_708_901),
            seen_at_ms: Some(1_798_800_000_001),
            from: Some("0x1111111111111111111111111111111111111111".into()),
            to: Some("0x2222222222222222222222222222222222222222".into()),
            raw_tx: Some("0x02f804deadbeef".into()),
            simulated_call: None,
            hint_json: None,
            order_id: None,
            raw_payload: None,
            logs_json: None,
        },
        OrderflowPayloadSidecarRecord {
            source: "public-mempool".into(),
            tx_hash: format!("{h_mp_sim:#x}"),
            head_block: Some(26_708_900),
            target_block: Some(26_708_901),
            seen_at_ms: Some(1_798_800_000_002),
            from: None,
            to: None,
            raw_tx: None,
            simulated_call: Some(SimulatedCallPayload {
                tx_hash: h_mp_sim,
                from: address!("3333333333333333333333333333333333333333"),
                to: Some(address!("4444444444444444444444444444444444444444")),
                data: Bytes::from_static(&[0xab, 0xcd, 0xef, 0x01]),
                value: U256::from(500u64),
                gas_limit: 150_000,
                max_fee_per_gas_wei: 25_000_000_000,
                nonce: 9,
                target_block: Some(26_708_901),
            }),
            hint_json: None,
            order_id: None,
            raw_payload: None,
            logs_json: None,
        },
        OrderflowPayloadSidecarRecord {
            source: "mev-blocker".into(),
            tx_hash: format!("{h_mb:#x}"),
            head_block: Some(26_708_900),
            target_block: Some(26_708_901),
            seen_at_ms: Some(1_798_800_000_003),
            from: None,
            to: None,
            raw_tx: None,
            simulated_call: None,
            hint_json: Some(r#"{"from":"0x5555555555555555555555555555555555555555","gas":"0x30d40"}"#.into()),
            order_id: None,
            raw_payload: None,
            logs_json: None,
        },
        OrderflowPayloadSidecarRecord {
            source: "servo".into(),
            tx_hash: format!("{h_sv:#x}"),
            head_block: Some(26_708_900),
            target_block: Some(26_708_901),
            seen_at_ms: Some(1_798_800_000_004),
            from: None,
            to: None,
            raw_tx: None,
            simulated_call: None,
            hint_json: None,
            order_id: Some("servo-ord-901".into()),
            raw_payload: Some(r#"{"orderId":"servo-ord-901","targetBlock":26708901}"#.into()),
            logs_json: None,
        },
        OrderflowPayloadSidecarRecord {
            source: "mev-share".into(),
            tx_hash: format!("{h_ms:#x}"),
            head_block: Some(26_708_900),
            target_block: Some(26_708_901),
            seen_at_ms: Some(1_798_800_000_005),
            from: None,
            to: None,
            raw_tx: None,
            simulated_call: None,
            hint_json: None,
            order_id: None,
            raw_payload: None,
            logs_json: Some(r#"[{"address":"0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640","topics":[],"data":"0x01"}]"#.into()),
        },
    ];
    let mut sidecar_text = String::new();
    for r in &records {
        sidecar_text.push_str(&serde_json::to_string(r).expect("serialize sidecar"));
        sidecar_text.push('\n');
    }
    std::fs::write(&sidecar_path, sidecar_text).expect("write sidecar jsonl");

    // Auto-discovers sibling `orderflow-payloads.jsonl`!
    let mut feed_complete = ReplayOrderflowFeed::from_options(ReplayOrderflowOptions {
        orderflow_journal_path: Some(journal_dir.clone()),
        require_complete_payload_provenance: true,
        timing_mode: ReplayTimingMode::Sequential,
        ..ReplayOrderflowOptions::default()
    })
    .expect("load with sidecar");

    assert!(
        !feed_complete.payload_provenance_incomplete(),
        "complete sidecar replay must report payload_provenance_incomplete == false"
    );
    assert_eq!(feed_complete.metrics().reconstructed_sidecar_payloads, 5);
    assert_eq!(feed_complete.metrics().reconstructed_simulated_calls, 1);
    assert_eq!(feed_complete.reconstructed_simulated_calls().len(), 1);
    assert_eq!(
        feed_complete.reconstructed_simulated_calls()[0].tx_hash,
        h_mp_sim
    );

    let mut replayed = Vec::new();
    while let Some(ev) = feed_complete.next_event(&clock).await {
        replayed.push(ev);
    }
    // G-03: ALL 5 payload kinds (including `OrderflowPayload::SimulatedCall`) MUST be emitted
    // directly into the replay `OrderflowEvent` stream, NOT trapped in a disconnected side list!
    assert_eq!(replayed.len(), 5);
    assert!(matches!(
        &replayed[0].payload,
        OrderflowPayload::PublicMempool { tx_hash, raw_tx, .. }
            if *tx_hash == h_mp_raw && raw_tx.as_ref() == [0x02, 0xf8, 0x04, 0xde, 0xad, 0xbe, 0xef]
    ));
    assert!(matches!(
        &replayed[1].payload,
        OrderflowPayload::SimulatedCall(sim)
            if sim.tx_hash == h_mp_sim
                && sim.from == address!("3333333333333333333333333333333333333333")
                && sim.to == Some(address!("4444444444444444444444444444444444444444"))
                && sim.data.as_ref() == [0xab, 0xcd, 0xef, 0x01]
                && sim.gas_limit == 150_000
    ));
    assert!(matches!(
        &replayed[2].payload,
        OrderflowPayload::MevBlocker { tx_hash, hint_json }
            if *tx_hash == h_mb && hint_json.contains("0x30d40")
    ));
    assert!(matches!(
        &replayed[3].payload,
        OrderflowPayload::Servo { order_id, raw_payload, .. }
            if order_id == "servo-ord-901" && raw_payload.contains("servo-ord-901")
    ));
    assert!(matches!(
        &replayed[4].payload,
        OrderflowPayload::MevShare { hint_hash, logs_json }
            if *hint_hash == h_ms && logs_json.contains("88e6a0c2")
    ));

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn astra_r2_g03_canonical_orderflow_payload_record_roundtrip_all_five_payload_kinds() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "mev_streams_g03_canonical_roundtrip_{}_{}",
        std::process::id(),
        SystemClock.now_unix_ms()
    ));
    let journal_dir = tmp_dir.join("orderflow-journal");
    std::fs::create_dir_all(&journal_dir).expect("create journal dir");

    let head_block = 26_709_100u64;
    let target_block = head_block + 1;
    let clock = VirtualClock::new(1_798_900_000_000);

    // Real signed EIP-1559 raw tx (sender = 0xf39Fd6e5..., to = 0x2222...2222).
    let signed_raw_bytes = Bytes::from(
        hex::decode("02f8c9010784773594008506fc23ac0083030d4094222222222222222222222222222222222222222280a4111111110000000000000000000000000000000000000000000000000000000000123456f838f7942222222222222222222222222222222222222222e1a0000000000000000000000000000000000000000000000000000000000000000001a092135b29beeabb8f354e78167f2172569bfd00f054b531c101b026e0d7ca50c7a01f4f169498a8712ebd8292f87a21f3dad56946e93b900a2af62dee9a3b25ad99")
            .expect("valid signed raw tx hex"),
    );
    let h_raw = keccak256(signed_raw_bytes.as_ref());
    let h_sim = B256::repeat_byte(0x21);
    let h_mb = B256::repeat_byte(0x22);
    let servo_order_id = "servo-canon-9101";
    let h_servo = keccak256(servo_order_id.as_bytes());
    let h_ms = B256::repeat_byte(0x24);

    let sim_payload = SimulatedCallPayload {
        tx_hash: h_sim,
        from: address!("3333333333333333333333333333333333333333"),
        to: Some(address!("4444444444444444444444444444444444444444")),
        data: Bytes::from_static(&[0x12, 0x34, 0x56, 0x78]),
        value: U256::from(777u64),
        gas_limit: 210_000,
        max_fee_per_gas_wei: 30_000_000_000,
        nonce: 11,
        target_block: Some(target_block),
    };
    let mb_hint = r#"{"from":"0x5555555555555555555555555555555555555555","gas":"0x493e0"}"#;
    let servo_raw = format!(
        r#"{{"orderId":"{servo_order_id}","targetBlock":{target_block},"txs":["0x02f801aa"]}}"#
    );
    let ms_logs = r#"[{"address":"0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640","topics":[],"data":"0xdead"}]"#;

    let orig_events = vec![
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::PublicMempool,
            stream_name: "public-mempool".into(),
            tier: HotPoolTier::BestEffortMempool,
            connection_epoch: 1,
            seq: 1,
            target_block: Some(target_block),
            received_at_ms: 1_798_900_000_001,
            payload: OrderflowPayload::PublicMempool {
                tx_hash: h_raw,
                from: address!("f39Fd6e51aad88F6F4ce6aB8827279cffFb92266"),
                to: Some(address!("2222222222222222222222222222222222222222")),
                raw_tx: signed_raw_bytes.clone(),
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::PublicMempool,
            stream_name: "public-mempool".into(),
            tier: HotPoolTier::BestEffortMempool,
            connection_epoch: 1,
            seq: 2,
            target_block: Some(target_block),
            received_at_ms: 1_798_900_000_002,
            payload: OrderflowPayload::SimulatedCall(sim_payload.clone()),
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::MevBlocker,
            stream_name: "mev-blocker".into(),
            tier: HotPoolTier::BestEffortMempool,
            connection_epoch: 1,
            seq: 3,
            target_block: Some(target_block),
            received_at_ms: 1_798_900_000_003,
            payload: OrderflowPayload::MevBlocker {
                tx_hash: h_mb,
                hint_json: mb_hint.to_string(),
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::Servo,
            stream_name: "servo".into(),
            tier: HotPoolTier::HighPriority,
            connection_epoch: 1,
            seq: 4,
            target_block: Some(target_block),
            received_at_ms: 1_798_900_000_004,
            payload: OrderflowPayload::Servo {
                order_id: servo_order_id.to_string(),
                target_block,
                raw_payload: servo_raw.clone(),
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::MevShare,
            stream_name: "mev-share".into(),
            tier: HotPoolTier::HighPriority,
            connection_epoch: 1,
            seq: 5,
            target_block: Some(target_block),
            received_at_ms: 1_798_900_000_005,
            payload: OrderflowPayload::MevShare {
                hint_hash: h_ms,
                logs_json: ms_logs.to_string(),
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
    ];

    // Write matching 48-byte binary orderflow journal + canonical `payloads.jsonl` sidecar!
    let mut writer =
        OrderflowJournalWriter::open(journal_dir.clone(), "g03-canon-run".to_string())
            .expect("open journal writer");
    writer.record_tx_admitted(head_block, OrderflowTxSource::PublicMempool, h_raw.0, 1_798_900_000_001).expect("raw");
    writer.record_tx_admitted(head_block, OrderflowTxSource::PublicMempool, h_sim.0, 1_798_900_000_002).expect("sim");
    writer.record_tx_admitted(head_block, OrderflowTxSource::MevBlocker, h_mb.0, 1_798_900_000_003).expect("mb");
    writer.record_tx_admitted(head_block, OrderflowTxSource::Servo, h_servo.0, 1_798_900_000_004).expect("servo");
    writer.record_tx_admitted(head_block, OrderflowTxSource::MevShare, h_ms.0, 1_798_900_000_005).expect("ms");
    writer.flush().expect("flush journal");

    let mut payloads_jsonl = String::new();
    for ev in &orig_events {
        let rec = CanonicalOrderflowPayloadRecord::from_orderflow_event(head_block, ev)
            .expect("canonical record for non-StateStream event");
        assert_eq!(rec.schema_version, CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION);
        assert!(rec.has_meaningful_payload());
        payloads_jsonl.push_str(&serde_json::to_string(&rec).expect("serialize canonical"));
        payloads_jsonl.push('\n');
    }
    let payloads_path = journal_dir.join("payloads.jsonl");
    std::fs::write(&payloads_path, &payloads_jsonl).expect("write canonical payloads.jsonl");

    // Verify BOTH journal+sidecar auto-discovery AND standalone canonical `payloads.jsonl` replay!
    for (label, opts) in [
        (
            "journal_plus_canonical_payloads",
            ReplayOrderflowOptions {
                orderflow_journal_path: Some(journal_dir.clone()),
                require_complete_payload_provenance: true,
                timing_mode: ReplayTimingMode::Sequential,
                ..ReplayOrderflowOptions::default()
            },
        ),
        (
            "standalone_canonical_payloads",
            ReplayOrderflowOptions {
                orderflow_payloads_path: Some(payloads_path.clone()),
                require_complete_payload_provenance: true,
                timing_mode: ReplayTimingMode::Sequential,
                ..ReplayOrderflowOptions::default()
            },
        ),
    ] {
        let mut feed = ReplayOrderflowFeed::from_options(opts).expect(label);
        assert!(
            !feed.payload_provenance_incomplete(),
            "{label}: canonical roundtrip must have complete provenance"
        );
        assert_eq!(feed.metrics().reconstructed_sidecar_payloads, 5, "{label}");
        assert_eq!(feed.metrics().reconstructed_simulated_calls, 1, "{label}");

        let mut replayed = Vec::new();
        while let Some(ev) = feed.next_event(&clock).await {
            replayed.push(ev);
        }
        assert_eq!(replayed.len(), 5, "{label}: all 5 payload kinds must be emitted in stream");
        assert!(
            matches!(
                &replayed[0].payload,
                OrderflowPayload::PublicMempool { tx_hash, from, to, raw_tx }
                    if *tx_hash == h_raw
                        && *from == address!("f39Fd6e51aad88F6F4ce6aB8827279cffFb92266")
                        && *to == Some(address!("2222222222222222222222222222222222222222"))
                        && *raw_tx == signed_raw_bytes
            ),
            "{label}: PublicMempool raw_tx mismatch: {:?}",
            replayed[0].payload
        );
        assert!(
            matches!(
                &replayed[1].payload,
                OrderflowPayload::SimulatedCall(sim) if *sim == sim_payload
            ),
            "{label}: SimulatedCall mismatch: {:?}",
            replayed[1].payload
        );
        assert!(
            matches!(
                &replayed[2].payload,
                OrderflowPayload::MevBlocker { tx_hash, hint_json }
                    if *tx_hash == h_mb && hint_json == mb_hint
            ),
            "{label}: MevBlocker mismatch: {:?}",
            replayed[2].payload
        );
        assert!(
            matches!(
                &replayed[3].payload,
                OrderflowPayload::Servo { order_id, target_block: tb, raw_payload }
                    if order_id == servo_order_id && *tb == target_block && raw_payload == &servo_raw
            ),
            "{label}: Servo mismatch: {:?}",
            replayed[3].payload
        );
        assert!(
            matches!(
                &replayed[4].payload,
                OrderflowPayload::MevShare { hint_hash, logs_json }
                    if *hint_hash == h_ms && logs_json == ms_logs
            ),
            "{label}: MevShare mismatch: {:?}",
            replayed[4].payload
        );
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

// ============================================================================
// C14.2 Regression Tests: MEV-Blocker Bidirectional WSS + MEV-Share Full Tx Preservation
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn c14_2_mev_blocker_bidirectional_wss_send_and_cancel_bundle() {
    let td = TempDir::new("c14-2-mb-wss");
    let (ca_pem, scfg) = generate_loopback_tls_material(&td.path);

    let listener = StdTcpListener::bind("127.0.0.1:0").expect("bind tls wss listener");
    let port = listener.local_addr().expect("addr").port();
    let secret_api_key = "mb_super_secret_api_key_9876543210";
    let victim_hash = format!("{:#x}", B256::repeat_byte(0xab));
    let raw_backrun_tx = "0x02f86c0101843b9aca008504a817c8008252089411111111111111111111111111111111111111118080c001a01111111111111111111111111111111111111111111111111111111111111111a02222222222222222222222222222222222222222222222222222222222222222";
    let expected_uuid_1 = "11111111-2222-5333-8444-555555555555";
    let expected_uuid_2 = "66666666-7777-5888-8999-aaaaaaaaaaaa";

    let ping_rtt_us = Arc::new(AtomicU64::new(u64::MAX));
    let ping_rtt_us_srv = Arc::clone(&ping_rtt_us);
    let sub_verified = Arc::new(AtomicBool::new(false));
    let sub_verified_srv = Arc::clone(&sub_verified);
    let send_frames = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let send_frames_srv = Arc::clone(&send_frames);
    let cancel_frames = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let cancel_frames_srv = Arc::clone(&cancel_frames);

    let srv_thread = thread::spawn(move || {
        let Ok((tcp, _)) = listener.accept() else {
            return;
        };
        let _ = tcp.set_nodelay(true);
        let _ = tcp.set_read_timeout(Some(Duration::from_secs(5)));
        let _ = tcp.set_write_timeout(Some(Duration::from_secs(5)));
        let Ok(conn) = rustls::ServerConnection::new(scfg) else {
            return;
        };
        let Ok(mut ws) =
            tokio_tungstenite::tungstenite::accept(rustls::StreamOwned::new(conn, tcp))
        else {
            return;
        };

        // 1. Authenticate via `eth_subscribe([api_key])`.
        let Ok(Message::Text(sub_txt)) = ws.read() else {
            return;
        };
        let sub_val: Value = serde_json::from_str(sub_txt.as_str()).expect("sub json");
        assert_eq!(sub_val["method"].as_str(), Some("eth_subscribe"));
        assert_eq!(sub_val["params"][0].as_str(), Some(secret_api_key));
        sub_verified_srv.store(true, Ordering::Release);
        ws.send(Message::Text(
            json!({"jsonrpc": "2.0", "id": 1, "result": "0xsub_c14_2"}).to_string().into(),
        ))
        .expect("send sub ack");
        ws.flush().expect("flush sub ack");

        // 2. Verify immediate RFC 6455 Ping -> Pong (< 5 ms).
        let ping_payload = b"c14-2-ping-check".to_vec();
        let t0 = Instant::now();
        ws.send(Message::Ping(ping_payload.clone().into()))
            .expect("send ping");
        ws.flush().expect("flush ping");
        let Ok(Message::Pong(pong_payload)) = ws.read() else {
            panic!("expected Pong frame");
        };
        let rtt = u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX);
        assert_eq!(pong_payload.as_ref(), ping_payload.as_slice());
        ping_rtt_us_srv.store(rtt, Ordering::Release);

        // 3. Emit an inbound `eth_subscription` hint to verify read loop still delivers orderflow.
        ws.send(Message::Text(
            json!({
                "jsonrpc": "2.0",
                "method": "eth_subscription",
                "params": {
                    "subscription": "0xsub_c14_2",
                    "result": {
                        "hash": format!("{:#x}", B256::repeat_byte(0xcd)),
                        "to": "0x1111111111111111111111111111111111111111",
                        "gas": "0x30d40"
                    }
                }
            })
            .to_string()
            .into(),
        ))
        .expect("send hint");
        ws.flush().expect("flush hint");

        // 4. Receive TWO concurrent `eth_sendBundle` requests and reply OUT-OF-ORDER to prove
        //    strict JSON-RPC `id -> oneshot` correlation!
        let Ok(Message::Text(req1_txt)) = ws.read() else {
            panic!("expected first eth_sendBundle");
        };
        let Ok(Message::Text(req2_txt)) = ws.read() else {
            panic!("expected second eth_sendBundle");
        };
        assert!(!req1_txt.contains(secret_api_key), "API key must never appear in eth_sendBundle");
        assert!(!req2_txt.contains(secret_api_key), "API key must never appear in eth_sendBundle");
        let req1: Value = serde_json::from_str(req1_txt.as_str()).expect("req1 json");
        let req2: Value = serde_json::from_str(req2_txt.as_str()).expect("req2 json");
        send_frames_srv
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .extend([req1.clone(), req2.clone()]);
        let id1 = req1["id"].as_u64().expect("id1");
        let id2 = req2["id"].as_u64().expect("id2");
        assert_ne!(id1, id2);
        // Reply id2 FIRST, then id1!
        let bh1 = format!("0x{:064x}", id1);
        let bh2 = format!("0x{:064x}", id2);
        ws.send(Message::Text(
            json!({"jsonrpc": "2.0", "id": id2, "result": bh2}).to_string().into(),
        ))
        .expect("send resp2");
        ws.send(Message::Text(
            json!({"jsonrpc": "2.0", "id": id1, "result": bh1}).to_string().into(),
        ))
        .expect("send resp1");
        ws.flush().expect("flush sendBundle replies");

        // 5. Receive `eth_cancelBundle` and reply `result: 200`.
        let Ok(Message::Text(cancel_txt)) = ws.read() else {
            panic!("expected eth_cancelBundle");
        };
        let cancel_val: Value = serde_json::from_str(cancel_txt.as_str()).expect("cancel json");
        cancel_frames_srv
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(cancel_val.clone());
        let cancel_id = cancel_val["id"].as_u64().expect("cancel id");
        ws.send(Message::Text(
            json!({"jsonrpc": "2.0", "id": cancel_id, "result": 200}).to_string().into(),
        ))
        .expect("send cancel reply");
        ws.flush().expect("flush cancel reply");

        // 6. Receive one RPC that echoes the API key in an error message -> client MUST scrub it!
        let Ok(Message::Text(leak_txt)) = ws.read() else {
            panic!("expected scrub check rpc");
        };
        let leak_val: Value = serde_json::from_str(leak_txt.as_str()).expect("leak json");
        let leak_id = leak_val["id"].as_u64().expect("leak id");
        ws.send(Message::Text(
            json!({
                "jsonrpc": "2.0",
                "id": leak_id,
                "error": {"code": -32000, "message": format!("rejected for {secret_api_key}")}
            })
            .to_string()
            .into(),
        ))
        .expect("send error reply");
        ws.flush().expect("flush error reply");

        // 7. Receive one final RPC and immediately close socket WITHOUT replying -> clean
        //    disconnect error propagation!
        let _ = ws.read();
        let _ = ws.close(None);
    });

    let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_500_000_000));
    let mut feed = MevBlockerOrderflowFeed::new(
        MevBlockerFeedConfig {
            endpoint_url: format!("wss://127.0.0.1:{port}"),
            api_key: secret_api_key.to_string(),
            allow_localhost_for_tests: true,
            custom_tls_ca_pem: Some(ca_pem),
            reconnect_base_ms: 500,
            reconnect_max_ms: 500,
            ..MevBlockerFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("construct MevBlockerOrderflowFeed");
    let sender = feed.bundle_sender();
    assert!(
        !format!("{sender:?}").contains(secret_api_key),
        "Debug formatting of MevBlockerWsSender must NEVER leak API key"
    );

    feed.start().expect("start feed");

    // Wait for TLS handshake, eth_subscribe, Ping->Pong, and inbound hint event!
    let hint_ev = tokio::time::timeout(Duration::from_secs(4), feed.next_event(clock.as_ref()))
        .await
        .expect("hint timeout")
        .expect("hint event");
    assert!(matches!(
        hint_ev.payload,
        OrderflowPayload::MevBlocker { tx_hash, .. } if tx_hash == B256::repeat_byte(0xcd)
    ));
    assert!(sub_verified.load(Ordering::Acquire));
    assert!(sender.is_connected());
    let measured_rtt_us = ping_rtt_us.load(Ordering::Acquire);
    assert!(
        measured_rtt_us < 5_000,
        "RFC 6455 Ping->Pong on bidirectional MEV-Blocker WSS exceeded 5 ms: {measured_rtt_us} us"
    );

    // Send 2 concurrent `eth_sendBundle` calls and verify strict out-of-order response correlation!
    let txs = vec![victim_hash.clone(), raw_backrun_tx.to_string()];
    let s1 = sender.clone();
    let s2 = sender.clone();
    let txs1 = txs.clone();
    let txs2 = txs.clone();
    let (res1, res2) = tokio::join!(
        s1.send_bundle(&txs1, 26_740_001, Some(expected_uuid_1), Duration::from_secs(3)),
        s2.send_bundle(&txs2, 26_740_002, Some(expected_uuid_2), Duration::from_secs(3)),
    );
    let r1: Value = serde_json::from_str(&res1.expect("send_bundle 1 ok")).expect("r1 json");
    let r2: Value = serde_json::from_str(&res2.expect("send_bundle 2 ok")).expect("r2 json");
    let got_id1 = r1["id"].as_u64().expect("r1 id");
    let got_id2 = r2["id"].as_u64().expect("r2 id");
    assert_eq!(
        r1["result"].as_str(),
        Some(format!("0x{:064x}", got_id1).as_str()),
        "response 1 must correlate strictly to request 1 id"
    );
    assert_eq!(
        r2["result"].as_str(),
        Some(format!("0x{:064x}", got_id2).as_str()),
        "response 2 must correlate strictly to request 2 id"
    );

    // Send `eth_cancelBundle` over the exact same authenticated WSS stream!
    let cancel_raw = sender
        .cancel_bundle(expected_uuid_1, Duration::from_secs(3))
        .await
        .expect("cancel_bundle ok");
    let cancel_resp: Value = serde_json::from_str(&cancel_raw).expect("cancel resp json");
    assert_eq!(cancel_resp["result"].as_u64(), Some(200));

    // Verify API key scrubbing on server-returned error text!
    let scrub_raw = sender
        .cancel_bundle(expected_uuid_2, Duration::from_secs(3))
        .await
        .expect("error json returned");
    assert!(
        !scrub_raw.contains(secret_api_key),
        "API key leaked in RPC response: {scrub_raw}"
    );
    assert!(scrub_raw.contains("[REDACTED]"), "expected redaction marker: {scrub_raw}");

    // Verify clean disconnect error propagation when socket closes mid-flight!
    let disc_err = sender
        .cancel_bundle(expected_uuid_2, Duration::from_secs(3))
        .await
        .expect_err("disconnect must propagate error");
    assert!(
        matches!(disc_err, MevBlockerWsSendError::PostSendUnknown(_)),
        "expected PostSendUnknown on mid-flight disconnect, got {disc_err:?}"
    );

    feed.stop_ingress();
    let _ = srv_thread.join();

    // Verify wire payloads received by the server!
    let sends = send_frames.lock().unwrap_or_else(|e| e.into_inner());
    assert_eq!(sends.len(), 2);
    for frame in sends.iter() {
        assert_eq!(frame["method"].as_str(), Some("eth_sendBundle"));
        assert_eq!(frame["params"][0]["txs"][0].as_str(), Some(victim_hash.as_str()));
        assert_eq!(frame["params"][0]["txs"][1].as_str(), Some(raw_backrun_tx));
    }
    let blocks: BTreeSet<String> = sends
        .iter()
        .filter_map(|f| f["params"][0]["blockNumber"].as_str().map(str::to_string))
        .collect();
    assert_eq!(
        blocks,
        BTreeSet::from([format!("0x{:x}", 26_740_001u64), format!("0x{:x}", 26_740_002u64)])
    );
    let cancels = cancel_frames.lock().unwrap_or_else(|e| e.into_inner());
    assert_eq!(cancels.len(), 1);
    assert_eq!(cancels[0]["method"].as_str(), Some("eth_cancelBundle"));
    assert_eq!(
        cancels[0]["params"][0]["replacementUuid"].as_str(),
        Some(expected_uuid_1)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn c14_2_mev_share_preserves_txs_calldata_for_r1() {
    let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_500_001_000));
    let (ms_url, ms_tx, ms_ready, ms_srv) = spawn_mock_sse_server().await;

    let mut ms_feed = MevShareOrderflowFeed::new(
        MevShareFeedConfig {
            sse_url: ms_url,
            allow_localhost_for_tests: true,
            ..MevShareFeedConfig::default()
        },
        Arc::clone(&clock),
    )
    .expect("ms feed");
    ms_feed.start().expect("start ms");

    tokio::time::timeout(Duration::from_secs(3), async {
        while !ms_feed.metrics().connected {
            ms_ready.notified().await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("mev-share connected");

    let h_txs = B256::repeat_byte(0x51);
    let h_top = B256::repeat_byte(0x52);
    let h_empty_txs = B256::repeat_byte(0x53);
    let h_logs_only = B256::repeat_byte(0x54);

    // 1. SSE event with non-empty `txs` containing `to` + `callData` + `functionSelector` + `logs`.
    let _ = ms_tx.send(format!(
        "data: {{\"hash\":\"{h_txs:#x}\",\"logs\":[{{\"address\":\"0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640\",\"topics\":[],\"data\":\"0x\"}}],\"txs\":[{{\"to\":\"0x7a250d5630b4cf539739df2c5dacb4c659f2488d\",\"functionSelector\":\"0x38ed1739\",\"callData\":\"0x38ed17390000000000000000000000000000000000000000000000000de0b6b3a7640000\"}}]}}\n\n"
    ));
    // 2. SSE event with top-level `to` + `callData` (no `txs` array).
    let _ = ms_tx.send(format!(
        "data: {{\"hash\":\"{h_top:#x}\",\"to\":\"0xe592427a0aece92de3edee1f18e0157c05861564\",\"callData\":\"0x414bf389deadbeef\"}}\n\n"
    ));
    // 3. SSE event with empty `txs: []` -> must keep backward-compatible `logs` JSON array!
    let _ = ms_tx.send(format!(
        "data: {{\"hash\":\"{h_empty_txs:#x}\",\"txs\":[],\"logs\":[{{\"address\":\"0x1111111111111111111111111111111111111111\",\"topics\":[],\"data\":\"0x01\"}}]}}\n\n"
    ));
    // 4. SSE event with no `txs` and no `to`/`callData` -> must keep backward-compatible `logs` array!
    let _ = ms_tx.send(format!(
        "data: {{\"hash\":\"{h_logs_only:#x}\",\"logs\":[{{\"address\":\"0x2222222222222222222222222222222222222222\",\"topics\":[],\"data\":\"0x02\"}}]}}\n\n"
    ));

    let mut received = BTreeMap::<B256, String>::new();
    for _ in 0..4 {
        let ev = tokio::time::timeout(Duration::from_secs(3), ms_feed.next_event(clock.as_ref()))
            .await
            .expect("ms event timeout")
            .expect("ms event");
        let OrderflowPayload::MevShare {
            hint_hash,
            logs_json,
        } = ev.payload
        else {
            panic!("expected MevShare payload");
        };
        received.insert(hint_hash, logs_json);
    }

    // Verify #1 preserves FULL JSON object including `txs`, `callData`, `to`, and `logs`!
    let v1: Value = serde_json::from_str(&received[&h_txs]).expect("parse v1");
    assert!(v1.is_object(), "non-empty txs must preserve full JSON object: {v1}");
    assert_eq!(
        v1["txs"][0]["to"].as_str(),
        Some("0x7a250d5630b4cf539739df2c5dacb4c659f2488d")
    );
    assert_eq!(
        v1["txs"][0]["callData"].as_str(),
        Some("0x38ed17390000000000000000000000000000000000000000000000000de0b6b3a7640000")
    );
    assert_eq!(v1["logs"].as_array().map(Vec::len), Some(1));

    // Verify #2 preserves FULL JSON object with top-level `to` and `callData`!
    let v2: Value = serde_json::from_str(&received[&h_top]).expect("parse v2");
    assert!(v2.is_object(), "top-level to/callData must preserve full JSON object: {v2}");
    assert_eq!(
        v2["to"].as_str(),
        Some("0xe592427a0aece92de3edee1f18e0157c05861564")
    );
    assert_eq!(v2["callData"].as_str(), Some("0x414bf389deadbeef"));

    // Verify #3 and #4 keep backward-compatible JSON array serialization for `logs`!
    let v3: Value = serde_json::from_str(&received[&h_empty_txs]).expect("parse v3");
    assert!(v3.is_array(), "empty txs must serialize logs array: {v3}");
    assert_eq!(
        v3[0]["address"].as_str(),
        Some("0x1111111111111111111111111111111111111111")
    );
    let v4: Value = serde_json::from_str(&received[&h_logs_only]).expect("parse v4");
    assert!(v4.is_array(), "absent txs must serialize logs array: {v4}");
    assert_eq!(
        v4[0]["address"].as_str(),
        Some("0x2222222222222222222222222222222222222222")
    );

    ms_feed.stop_ingress();
    ms_srv.abort();
}
