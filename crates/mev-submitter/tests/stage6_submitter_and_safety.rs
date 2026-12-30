//! Stage 6 & 6.5 Hard Fact-Gate Integration Tests for `mev-submitter`
//! (`#![forbid(unsafe_code)]`, 0 external network URLs, 0 `SystemTime::now()`, 0 Alchemy CU).
//!
//! Verifies:
//! 1. 4-channel EIP-1559 RLP, Flashbots EIP-191 header, JSON-RPC 2.0 wire payloads, receipt
//!    classification, and submission fee-cap/routing policies 1:1 byte-exact vs `729c7db1`.
//! 2. Local `127.0.0.1` mock TCP/HTTP server E2E tests covering ALL 4 live channels
//!    (`BuilderBundle` multi-builder fan-out + auth + cancel, `MevShare`, `MevBlocker`, `Servo`),
//!    Day-1 `revoke_or_replace()` (`cancel_gen` & atomic Wave 2 replacement), AND R-26 sync-inside-Tokio safety.
//! 3. R-15 `remoteOrderUnknown` timeout preservation (active submitted order & dependency union
//!    NEVER rolled back on HTTP timeout) vs definite JSON-RPC rejection contrast.
//! 4. Pluggable `< 1 µs` `QuoteDependencyValidator` wired into BOTH `DryRunWaveSink` and
//!    `LiveMultiChannelWaveSink` enforcing pre-sign, post-sign, and pre-send freshness (R-07/R-08/R-09).
//! 5. Complete Stage 6.5 fail-closed safety guards & `SubmissionFollowup` realized-PnL /
//!    consecutive-loss / revert / balance-drop circuit-breaker kill-switch!

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use alloy_primitives::{Address, B256, Bytes, I256, U256};
use mev_contracts::{
    LiveSafetyConfig, QuoteDependencyCheckRequest, QuoteDependencyCheckResult,
    RevokeOrReplaceOutcome, RevokeOrReplaceRequest, RuntimeClock, SubmissionContext, VirtualClock,
    WaveCandidate, WaveChannelKind, WaveDispositionKind, WaveSink,
};
use mev_submitter::{
    assert_channel_endpoint_allowed, build_safe_state_stream_bundle_json_rpc,
    canonical_coinbase_tipper_codehash, capped_bribe_wei, clamp_ofa_target_block_span,
    classify_http_response_ambiguity, classify_submission_receipt, compute_submission_fees,
    default_mev_share_privacy_builders, default_mev_share_stream_builder_map,
    derive_signer_address, encode_builder_cancel_json_rpc, encode_builder_wire_replacement_uuid,
    encode_mev_blocker_send_bundle_json_rpc, encode_mev_blocker_send_raw_tx_json_rpc,
    encode_mev_share_send_bundle_json_rpc, encode_mev_share_send_bundle_json_rpc_with_privacy,
    encode_mev_share_send_bundle_json_rpc_with_privacy_and_span,
    encode_mev_share_wire_replacement_uuid, encode_servo_send_bundle_json_rpc,
    encode_servo_wire_replacement_uuid, fast_sign_flashbots_auth_header_value,
    parse_chrony_tracking, positive_gross_profit_bid, production_economics_safety_reject,
    resolve_dynamic_expected_inner_gas, resolve_mev_share_privacy_builders,
    sanitize_http_error_body_snippet, shape_builder_bundle_json_rpc,
    sign_eip1559_and_flashbots_header, standing_position_safety_reject, validate_live_safety,
    BoundedLiveSessionBounds, BoundedLiveSessionMarker, BribeGasBasis, BribePaymentMode,
    BuilderEndpointConfig, BundleSubmissionMode, ChannelRouteConfig, CircuitBreakerConfig,
    ClockSyncStatus, DryRunWaveSink, HttpResponseAmbiguityKind, LiveBroadcastSafetyInput,
    LiveMultiChannelWaveSink, LiveSafetyRuntimeState, LiveSafetyViolation,
    MevBlockerBundleTransport, MevBlockerTransportError, MevBlockerWireMode,
    PrivateChannelEndpointKind, ProductionEconomicsInput, ProfitMode, ReceiptOutcome,
    ReceiptStatusKind, SubmissionFeeInput, SubmissionFollowup, COINBASE_TIPPER_RUNTIME_BYTES,
    MAX_HTTP_ERROR_SNIPPET_CHARS,
};

// Public deterministic Anvil/Hardhat test fixture key #0 (non-secret test fixture).
const TEST_PK_ANVIL_0: &str =
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
// Public deterministic ethers.js test fixture key (non-secret test fixture).
const TEST_PK_ETHERS_0: &str =
    "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

#[derive(Debug, Clone)]
struct CapturedHttpRequest {
    _method_line: String,
    headers: BTreeMap<String, String>,
    body: String,
}

#[derive(Debug, Clone)]
enum MockHttpBehavior {
    Normal,
    DropAfterRequest,
    TruncatedBody { declared_len: usize },
}

#[derive(Debug, Clone)]
struct MockHttpReply {
    status_line: String,
    body: String,
    delay_ms: u64,
    behavior: MockHttpBehavior,
}

impl MockHttpReply {
    fn ok_json(body: impl Into<String>) -> Self {
        Self {
            status_line: "HTTP/1.1 200 OK".to_string(),
            body: body.into(),
            delay_ms: 0,
            behavior: MockHttpBehavior::Normal,
        }
    }

    fn status_json(status_line: impl Into<String>, body: impl Into<String>) -> Self {
        Self {
            status_line: status_line.into(),
            body: body.into(),
            delay_ms: 0,
            behavior: MockHttpBehavior::Normal,
        }
    }

    fn delayed_ok_json(delay_ms: u64, body: impl Into<String>) -> Self {
        Self {
            status_line: "HTTP/1.1 200 OK".to_string(),
            body: body.into(),
            delay_ms,
            behavior: MockHttpBehavior::Normal,
        }
    }

    fn drop_after_request() -> Self {
        Self {
            status_line: String::new(),
            body: String::new(),
            delay_ms: 0,
            behavior: MockHttpBehavior::DropAfterRequest,
        }
    }

    fn truncated_body(partial_body: impl Into<String>, declared_len: usize) -> Self {
        Self {
            status_line: "HTTP/1.1 200 OK".to_string(),
            body: partial_body.into(),
            delay_ms: 0,
            behavior: MockHttpBehavior::TruncatedBody { declared_len },
        }
    }

    fn delayed_timeout(delay_ms: u64) -> Self {
        Self {
            status_line: "HTTP/1.1 200 OK".to_string(),
            body: r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}"#
                .to_string(),
            delay_ms,
            behavior: MockHttpBehavior::Normal,
        }
    }
}

struct LocalMockHttpServer {
    addr: SocketAddr,
    captured: Arc<Mutex<Vec<CapturedHttpRequest>>>,
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl LocalMockHttpServer {
    fn start<F>(handler: F) -> Self
    where
        F: Fn(usize, &CapturedHttpRequest) -> MockHttpReply + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback mock server");
        listener
            .set_nonblocking(true)
            .expect("set_nonblocking on mock listener");
        let addr = listener.local_addr().expect("mock local_addr");
        let captured = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let captured_bg = Arc::clone(&captured);
        let stop_bg = Arc::clone(&stop);
        let handler = Arc::new(handler);
        let counter = Arc::new(AtomicUsize::new(0));

        let handle = thread::spawn(move || {
            while !stop_bg.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let cap_ref = Arc::clone(&captured_bg);
                        let h_ref = Arc::clone(&handler);
                        let idx = counter.fetch_add(1, Ordering::SeqCst);
                        thread::spawn(move || {
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                            let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                            let Some(req) = read_http_request(&mut stream) else {
                                return;
                            };
                            cap_ref
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .push(req.clone());
                            let reply = h_ref(idx, &req);
                            if reply.delay_ms > 0 {
                                thread::sleep(Duration::from_millis(reply.delay_ms));
                            }
                            match reply.behavior {
                                MockHttpBehavior::Normal => {
                                    let resp = format!(
                                        "{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                        reply.status_line,
                                        reply.body.len(),
                                        reply.body
                                    );
                                    let _ = stream.write_all(resp.as_bytes());
                                    let _ = stream.flush();
                                }
                                MockHttpBehavior::DropAfterRequest => {
                                    // Immediately close socket AFTER receiving full HTTP request!
                                    drop(stream);
                                }
                                MockHttpBehavior::TruncatedBody { declared_len } => {
                                    let resp = format!(
                                        "{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                        reply.status_line,
                                        declared_len,
                                        reply.body
                                    );
                                    let _ = stream.write_all(resp.as_bytes());
                                    let _ = stream.flush();
                                    drop(stream);
                                }
                            }
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(2));
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            addr,
            captured,
            stop,
            handle: Some(handle),
        }
    }

    fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.addr.port())
    }

    fn requests(&self) -> Vec<CapturedHttpRequest> {
        self.captured
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

impl Drop for LocalMockHttpServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn read_http_request(stream: &mut std::net::TcpStream) -> Option<CapturedHttpRequest> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 2048];
    let mut header_end = None;
    let mut content_len = 0usize;

    loop {
        let n = match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        buf.extend_from_slice(&tmp[..n]);
        if header_end.is_none() {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                header_end = Some(pos + 4);
                let hdr_text = String::from_utf8_lossy(&buf[..pos]);
                for line in hdr_text.lines().skip(1) {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse::<usize>().unwrap_or(0);
                        }
                    }
                }
            }
        }
        if let Some(end) = header_end {
            if buf.len() >= end + content_len {
                break;
            }
        }
    }

    let end = header_end?;
    let hdr_text = String::from_utf8_lossy(&buf[..end - 4]);
    let mut lines = hdr_text.lines();
    let method_line = lines.next()?.to_string();
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let body_slice = &buf[end..(end + content_len).min(buf.len())];
    let body = String::from_utf8_lossy(body_slice).to_string();
    Some(CapturedHttpRequest {
        _method_line: method_line,
        headers,
        body,
    })
}

fn make_live_safety_config(owner: Address, broadcast: bool) -> LiveSafetyConfig {
    LiveSafetyConfig {
        chain_id: 1,
        dry_run: !broadcast,
        broadcast_enabled: broadcast,
        max_single_tx_eth_wei: U256::from(1_000_000_000_000_000_000u128),
        min_owner_eth_balance_wei: U256::from(50_000_000_000_000_000u128), // 0.05 ETH
        max_gas_price_wei: U256::from(100_000_000_000u128),                // 100 gwei
        min_net_profit_wei: U256::from(1_000_000_000_000_000u128),         // 0.001 ETH
        require_pending_bounded_live_session: true,
        require_coinbase_tipper_deployed: true,
        enforce_standing_position_safety: true,
        require_trusted_metadata_for_wave: true,
        executor_address: Address::repeat_byte(0x11),
        owner_address: owner,
        coinbase_tipper_address: Address::repeat_byte(0x33),
        authorized_run_dir: "/tmp/mev-submitter-stage6-test".to_string(),
        protected_addresses: vec![Address::repeat_byte(0x11), owner],
    }
}

fn make_followup() -> Arc<SubmissionFollowup> {
    Arc::new(SubmissionFollowup::new(
        CircuitBreakerConfig::default(),
        Some(U256::from(150_000_000_000_000_000u128)),
    ))
}

fn make_armed_runtime_state(owner: Address, now_ms: u64, target_block: u64) -> LiveSafetyRuntimeState {
    let cfg = make_live_safety_config(owner, true);
    LiveSafetyRuntimeState::for_live_broadcast(
        &cfg,
        LiveBroadcastSafetyInput {
            owner_eth_balance_wei: U256::from(150_000_000_000_000_000u128), // 0.15 ETH (within [0.05, 0.2])
            signer_address: owner,
            executor_onchain_owner: owner,
            wallet_cap_wei: U256::from(200_000_000_000_000_000u128), // 0.2 ETH cap
            session_remaining_spend_wei: U256::from(50_000_000_000_000_000u128),
            bounded_session: BoundedLiveSessionMarker {
                session_id: "stage6-live-session-1".to_string(),
                max_blocks: 100,
                max_spend_wei: U256::from(50_000_000_000_000_000u128),
                expires_at_ms: now_ms + 60_000,
                armed: true,
            },
            bounded_session_bounds: BoundedLiveSessionBounds {
                first_target_block: target_block,
                last_target_block: target_block + 50,
                cumulative_spent_wei: U256::ZERO,
            },
            tipper_deployed_bytecode: COINBASE_TIPPER_RUNTIME_BYTES.to_vec(),
            expected_tipper_codehash: Some(canonical_coinbase_tipper_codehash()),
            standing_position_clean: true,
            standing_position_residual_wei: U256::ZERO,
            standing_position_authorized: false,
        },
        now_ms,
    )
    .expect("construct fail-closed live broadcast safety state")
}

fn make_candidate(target_block: u64, now_ms: u64) -> WaveCandidate {
    WaveCandidate {
        stream_name: "bombora".to_string(),
        connection_epoch: 1,
        seq: 101,
        target_block,
        parent_block: target_block - 1,
        head_hash: B256::repeat_byte(0xaa),
        graph_generation: 7,
        execution_epoch: 3,
        logical_replacement_uuid: format!("state-stream:bombora:{target_block}"),
        cancel_gen: 0,
        revision: 1,
        wave_index: 1,
        edge_ids: vec!["edge-a".to_string(), "edge-b".to_string()],
        executor_address: Address::repeat_byte(0x11),
        profit_token: Address::repeat_byte(0xc0),
        gross_profit_wei: U256::from(10_000_000_000_000_000u128),
        net_profit_wei: U256::from(5_000_000_000_000_000u128),
        coinbase_bid_wei: U256::from(4_000_000_000_000_000u128),
        gas_limit: 300_000,
        max_fee_per_gas_wei: 20_000_000_000,
        max_priority_fee_per_gas_wei: 1_000_000_000,
        nonce: 12,
        calldata: Bytes::from_static(&[0x09, 0xc5, 0xea, 0xbe, 0x00, 0x01]),
        pinned_venue_versions: vec![("venue-a".to_string(), 1)],
        shared_state_versions: vec![(format!("{:#x}", Address::repeat_byte(0x44)), 0)],
        quote_expiry_ms: now_ms + 10_000,
        frame_deadline_ms: now_ms + 5_000,
        received_at_ms: now_ms - 5,
        eval_started_at_ms: now_ms - 2,
    }
}

#[test]
fn fact_gate_1_eip1559_rlp_and_4channel_jsonrpc_byte_exact_vs_729c7db1() {
    // 1. EIP-1559 RLP + Flashbots EIP-191 Auth Header 1:1 byte-exact vs ethers v6 (`729c7db1`).
    let to: Address = "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe"
        .parse()
        .expect("parse to");
    let rpc_body = r#"{"jsonrpc":"2.0","method":"eth_sendBundle"}"#;
    let signed = sign_eip1559_and_flashbots_header(
        TEST_PK_ETHERS_0,
        1,
        7,
        U256::from(1_500_000_000u64),
        U256::from(30_000_000_000u64),
        250_000,
        to,
        U256::ZERO,
        &[0xde, 0xad, 0xbe, 0xef],
        rpc_body,
    )
    .expect("sign eip1559 + flashbots header");
    assert_eq!(
        signed.signed_tx_hex,
        "0x02f87001078459682f008506fc23ac008303d090944af9495c4ac24c5cd3b0c90611550a1996415bce8084deadbeefc080a0d0781dc6b997f403f85a5eb7895484aae3054e60e164552670f71616aeff1b32a010ddb3618892174a036855d0301beaaddee40bb221ae26b7b8b93ae311013401"
    );
    assert_eq!(
        signed.tx_hash_hex,
        "0xf0d416d9296ba10f5f83e99cb76a1cfb249be51b07619d1bdb3ce13b17d5f1fa"
    );
    assert_eq!(
        signed.flashbots_header_value,
        "0xFCAd0B19bB29D4674531d6f115237E16AfCE377c:0xe3ab3c912f663c0286dda850afcdfa9d6c4710b33739c230a40e09a010323fc01347baa9f1ac95fa591406e9dfefe35f40d36b07db57e1d79a53a743d2dbdf541c"
    );

    // 2. Deterministic RFC-4122 wire UUID derivation across channels & domains.
    let builder_u0 = encode_builder_wire_replacement_uuid("state-stream:bombora:26708685", "state-stream");
    let builder_u1 = encode_builder_wire_replacement_uuid("state-stream:bombora:26708685#c1", "state-stream");
    let public_u0 = encode_builder_wire_replacement_uuid("state-stream:bombora:26708685", "public-a");
    assert_eq!(builder_u0.len(), 36);
    assert_ne!(builder_u0, builder_u1, "cancel_gen must isolate wire UUID");
    assert_ne!(builder_u0, public_u0, "replacement domains must be disjoint");
    assert_eq!(
        encode_mev_share_wire_replacement_uuid("550E8400-E29B-41D4-A716-446655440000"),
        "550e8400-e29b-41d4-a716-446655440000"
    );
    assert_eq!(
        encode_servo_wire_replacement_uuid("  550E8400-E29B-41D4-A716-446655440000  "),
        "550e8400-e29b-41d4-a716-446655440000"
    );

    // 3. Exact JSON-RPC 2.0 wire payloads for all 4 channels.
    let victim_hash = format!("0x{}", "ab".repeat(32));
    let send_builder = shape_builder_bundle_json_rpc(
        std::slice::from_ref(&signed.signed_tx_hex),
        "0x1978acd",
        Some(&builder_u0),
        None,
        true,
        true,
    )
    .expect("shape builder")
    .expect("shaped payload");
    assert_eq!(
        send_builder,
        format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"eth_sendBundle","params":[{{"txs":["{}"],"blockNumber":"0x1978acd","replacementUuid":"{}"}}]}}"#,
            signed.signed_tx_hex, builder_u0
        )
    );
    // Unsupported revertingTxHashes fails closed (`None`).
    assert_eq!(
        shape_builder_bundle_json_rpc(
            std::slice::from_ref(&signed.signed_tx_hex),
            "0x1978acd",
            Some(&builder_u0),
            Some(std::slice::from_ref(&victim_hash)),
            true,
            false,
        )
        .expect("shape check"),
        None
    );

    let cancel_builder = encode_builder_cancel_json_rpc(&builder_u0).expect("cancel");
    assert_eq!(
        cancel_builder,
        format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"eth_cancelBundle","params":[{{"replacementUuid":"{builder_u0}"}}]}}"#
        )
    );

    let mev_share_body = encode_mev_share_send_bundle_json_rpc(
        &[victim_hash.to_uppercase()],
        &signed.signed_tx_hex,
        26_708_685,
    )
    .expect("mev_share body");
    assert_eq!(
        mev_share_body,
        format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"mev_sendBundle","params":[{{"version":"v0.1","inclusion":{{"block":"0x1978acd","maxBlock":"0x1978acd"}},"body":[{{"hash":"{}"}},{{"tx":"{}","canRevert":false}}]}}]}}"#,
            victim_hash.to_lowercase(),
            signed.signed_tx_hex
        )
    );

    let blocker_bundle = encode_mev_blocker_send_bundle_json_rpc(
        3,
        &[victim_hash.clone(), signed.signed_tx_hex.clone()],
        26_708_685,
        Some(&builder_u0),
    )
    .expect("mev_blocker bundle");
    assert_eq!(
        blocker_bundle,
        format!(
            r#"{{"jsonrpc":"2.0","id":3,"method":"eth_sendBundle","params":[{{"txs":["{}","{}"],"blockNumber":"0x1978acd","replacementUuid":"{}"}}]}}"#,
            victim_hash, signed.signed_tx_hex, builder_u0
        )
    );
    let blocker_raw =
        encode_mev_blocker_send_raw_tx_json_rpc(4, &signed.signed_tx_hex).expect("raw tx");
    assert_eq!(
        blocker_raw,
        format!(
            r#"{{"jsonrpc":"2.0","id":4,"method":"eth_sendRawTransaction","params":["{}"]}}"#,
            signed.signed_tx_hex
        )
    );

    let servo_bundle = encode_servo_send_bundle_json_rpc(
        5,
        std::slice::from_ref(&victim_hash),
        &signed.signed_tx_hex,
        26_708_685,
        Some(&builder_u0),
    )
    .expect("servo bundle");
    assert_eq!(
        servo_bundle,
        format!(
            r#"{{"jsonrpc":"2.0","id":5,"method":"eth_sendBundle","params":[{{"txs":["{}","{}"],"blockNumber":"0x1978acd","replacementUuid":"{}"}}]}}"#,
            victim_hash, signed.signed_tx_hex, builder_u0
        )
    );

    let state_stream_bundle =
        build_safe_state_stream_bundle_json_rpc(&signed.signed_tx_hex, 26_708_685, Some(&builder_u0))
            .expect("state stream bundle");
    assert_eq!(state_stream_bundle, send_builder);

    // 4. Physical private-channel host allowlists fail closed on third-party URLs.
    assert!(assert_channel_endpoint_allowed(
        PrivateChannelEndpointKind::MevShare,
        "https://relay.flashbots.net",
        false
    )
    .is_ok());
    assert!(assert_channel_endpoint_allowed(
        PrivateChannelEndpointKind::MevShare,
        "https://evil.example.com",
        false
    )
    .is_err());
    assert!(assert_channel_endpoint_allowed(
        PrivateChannelEndpointKind::MevBlocker,
        "https://rpc.mevblocker.io",
        false
    )
    .is_ok());
    assert!(assert_channel_endpoint_allowed(
        PrivateChannelEndpointKind::MevBlocker,
        "https://evil.example.com",
        false
    )
    .is_err());
    assert!(assert_channel_endpoint_allowed(
        PrivateChannelEndpointKind::Servo,
        "https://ethereum-rpc.servo.auction/",
        false
    )
    .is_ok());
    assert!(assert_channel_endpoint_allowed(
        PrivateChannelEndpointKind::Servo,
        "https://evil.example.com",
        false
    )
    .is_err());

    // 5. Receipt classification & fee-cap core exactness.
    let titan_ok = classify_submission_receipt(
        true,
        true,
        200,
        r#"{"id":1,"result":{"bundleHash":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}"#,
        1,
    );
    assert!(titan_ok.accepted);
    assert_eq!(titan_ok.receipt_status, ReceiptStatusKind::RpcAcknowledged);

    let std_rej = classify_submission_receipt(
        false,
        true,
        200,
        r#"{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"underpriced"}}"#,
        1,
    );
    assert!(!std_rej.accepted);
    assert_eq!(std_rej.receipt_status, ReceiptStatusKind::RpcRejected);
    assert_eq!(std_rej.error.as_deref(), Some("underpriced"));

    let fees = compute_submission_fees(SubmissionFeeInput {
        measured_gas_used: I256::try_from(250_000i64).expect("i256"),
        target_base_fee: I256::try_from(10_000_000_000i64).expect("i256"),
        bribe_wei: I256::try_from(5_000_000_000_000_000i64).expect("i256"),
        wallet_balance: I256::try_from(100_000_000_000_000_000i128).expect("i256"),
        basis: BribeGasBasis::MeasuredGas,
        payment_mode: BribePaymentMode::CoinbaseTransfer,
        expected_profit_eth: Some(I256::try_from(10_000_000_000_000_000i64).expect("i256")),
        profit_mode: ProfitMode::PositiveEv,
    })
    .expect("compute fees");
    assert_eq!(fees.gas_limit, I256::try_from(325_000i64).expect("i256"));
    assert_eq!(fees.priority_fee, I256::ZERO);
    assert_eq!(
        resolve_dynamic_expected_inner_gas(I256::try_from(250_000i64).expect("i256"), None)
            .expect("inner gas"),
        I256::try_from(312_500i64).expect("i256")
    );
    assert_eq!(
        positive_gross_profit_bid(I256::try_from(10_000_000_000_000_000i64).expect("i256"))
            .expect("99pct bid"),
        I256::try_from(9_900_000_000_000_000i64).expect("i256")
    );
    assert_eq!(
        capped_bribe_wei(
            I256::try_from(10_000_000_000_000_000i64).expect("i256"),
            I256::try_from(9_000i64).expect("i256"),
            I256::try_from(2_000_000_000_000_000i64).expect("i256"),
        )
        .expect("capped bribe"),
        I256::try_from(8_000_000_000_000_000i64).expect("i256")
    );
    assert!(standing_position_safety_reject(true, true, false).is_some());
    assert!(production_economics_safety_reject(ProductionEconomicsInput {
        profit_mode: ProfitMode::PositiveEv,
        mode: Some(BundleSubmissionMode::Standalone),
        leaves_standing_position: false,
        gas_used: Some(I256::try_from(250_000i64).expect("i256")),
        max_base_fee_per_gas: Some(I256::try_from(10_000_000_000i64).expect("i256")),
        bribe_wei: Some(I256::try_from(5_000_000_000_000_000i64).expect("i256")),
        expected_profit: I256::try_from(10_000_000_000_000_000i64).expect("i256"),
        expected_profit_eth: Some(I256::try_from(10_000_000_000_000_000i64).expect("i256")),
    })
    .expect("econ check")
    .is_none());
}

#[test]
fn fact_gate_2_live_builder_bundle_multi_endpoint_auth_revoke_and_wave2_e2e() {
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_000_000_500u64;
    let target_block = 26_708_685u64;
    let clock = VirtualClock::new(now_ms);

    let fb_server = LocalMockHttpServer::start(|idx, _req| {
        MockHttpReply::ok_json(format!(
            r#"{{"jsonrpc":"2.0","id":1,"result":{{"bundleHash":"0x{:064x}"}}}}"#,
            0x100 + idx
        ))
    });
    let titan_server = LocalMockHttpServer::start(|idx, _req| {
        MockHttpReply::ok_json(format!(
            r#"{{"id":1,"result":{{"bundleHash":"0x{:064x}"}}}}"#,
            0x200 + idx
        ))
    });

    let sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::BuilderBundle,
        fb_server.url(),
        make_live_safety_config(owner, true),
    )
    .expect("new builder sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_builder_endpoints(vec![
        BuilderEndpointConfig::flashbots(fb_server.url()),
        BuilderEndpointConfig::titan(titan_server.url()),
    ])
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    sink.sync_onchain_nonce(12).expect("sync nonce");

    // Wave 1 submission -> fans out to Flashbots (with X-Flashbots-Signature) & Titan (no auth header)
    let mut cand = make_candidate(target_block, now_ms);
    cand.stream_name = "block-scan".to_string();
    let disp1 = sink.submit_wave(&cand, &clock);
    assert_eq!(disp1.kind, WaveDispositionKind::Submitted);
    assert_eq!(disp1.first_wave_ready_at_ms, Some(now_ms));
    assert!(!disp1.remote_order_unknown);
    assert!(disp1.signed_tx_hash.is_some());

    let fb_reqs = fb_server.requests();
    let titan_reqs = titan_server.requests();
    assert_eq!(fb_reqs.len(), 1);
    assert_eq!(titan_reqs.len(), 1);
    assert!(fb_reqs[0].body.contains(r#""method":"eth_sendBundle""#));
    assert!(titan_reqs[0].body.contains(r#""method":"eth_sendBundle""#));
    let expected_sig = fast_sign_flashbots_auth_header_value(TEST_PK_ANVIL_0, &fb_reqs[0].body)
        .expect("compute expected flashbots sig");
    assert_eq!(
        fb_reqs[0].headers.get("x-flashbots-signature").map(String::as_str),
        Some(expected_sig.as_str()),
        "Flashbots X-Flashbots-Signature MUST match EIP-191 signer byte-for-byte"
    );
    assert!(
        !titan_reqs[0].headers.contains_key("x-flashbots-signature"),
        "Titan must not receive X-Flashbots-Signature"
    );

    // Wave 2 atomic replacement via revoke_or_replace(replacement: Some(payload))
    let mut cand_w2 = cand.clone();
    cand_w2.wave_index = 2;
    cand_w2.coinbase_bid_wei = U256::from(5_000_000_000_000_000u128);
    let repl_signed = sink.sign_wave(&cand_w2, &clock).expect("sign wave 2");
    let repl_outcome = sink
        .revoke_or_replace(
            &RevokeOrReplaceRequest {
                stream_name: cand.stream_name.clone(),
                target_block,
                logical_replacement_uuid: cand.logical_replacement_uuid.clone(),
                cancel_gen: 0,
                reason: "wave2_upgrade".to_string(),
                revoked_venue_keys: vec![],
                replacement: Some(repl_signed),
                requested_at_ms: now_ms + 10,
            },
            &clock,
        )
        .expect("replace wave 2");
    assert_eq!(repl_outcome, RevokeOrReplaceOutcome::Replaced);
    assert_eq!(fb_server.requests().len(), 2);
    assert_eq!(titan_server.requests().len(), 2);

    // Pure revocation -> sends eth_cancelBundle with matching replacementUuid and bumps cancel_gen!
    let expected_wire_uuid =
        encode_builder_wire_replacement_uuid(&cand.logical_replacement_uuid, "state-stream");
    let rev_outcome = sink
        .revoke_or_replace(
            &RevokeOrReplaceRequest {
                stream_name: cand.stream_name.clone(),
                target_block,
                logical_replacement_uuid: cand.logical_replacement_uuid.clone(),
                cancel_gen: 1,
                reason: "venue_withdrawn".to_string(),
                revoked_venue_keys: vec!["venue-a".to_string()],
                replacement: None,
                requested_at_ms: now_ms + 20,
            },
            &clock,
        )
        .expect("revoke bundle");
    assert_eq!(rev_outcome, RevokeOrReplaceOutcome::Revoked);
    assert_eq!(sink.current_cancel_gen(&cand.logical_replacement_uuid), 1);
    assert!(sink.active_order(&cand.logical_replacement_uuid).is_none());

    let fb_reqs_after = fb_server.requests();
    assert_eq!(fb_reqs_after.len(), 3);
    assert!(fb_reqs_after[2].body.contains(r#""method":"eth_cancelBundle""#));
    assert!(fb_reqs_after[2].body.contains(&expected_wire_uuid));
    let expected_cancel_sig =
        fast_sign_flashbots_auth_header_value(TEST_PK_ANVIL_0, &fb_reqs_after[2].body)
            .expect("expected cancel sig");
    assert_eq!(
        fb_reqs_after[2]
            .headers
            .get("x-flashbots-signature")
            .map(String::as_str),
        Some(expected_cancel_sig.as_str())
    );
}

#[test]
fn fact_gate_3_live_mev_share_mev_blocker_and_servo_channels_and_r26_tokio_safety_e2e() {
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_000_001_000u64;
    let target_block = 26_708_690u64;
    let clock = VirtualClock::new(now_ms);
    let victim_hash = format!("0x{}", "cd".repeat(32));

    // 1. MEV-Share channel E2E (`mev_sendBundle` + X-Flashbots-Signature)
    let share_srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0x1111111111111111111111111111111111111111111111111111111111111111"}}"#,
        )
    });
    let share_sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::MevShare,
        share_srv.url(),
        make_live_safety_config(owner, true),
    )
    .expect("mev-share sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_allow_localhost_for_tests(true)
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    share_sink.sync_onchain_nonce(12).expect("sync share nonce");
    share_sink.set_victim_tx_hashes(vec![victim_hash.clone()]);

    let cand = make_candidate(target_block, now_ms);
    let disp_share = share_sink.submit_wave(&cand, &clock);
    assert_eq!(disp_share.kind, WaveDispositionKind::Submitted);
    let share_reqs = share_srv.requests();
    assert_eq!(share_reqs.len(), 1);
    assert!(share_reqs[0].body.contains(r#""method":"mev_sendBundle""#));
    assert!(share_reqs[0].body.contains(r#""canRevert":false"#));
    assert!(share_reqs[0].body.contains(&victim_hash));
    assert!(share_reqs[0].body.contains(
        r#""privacy":{"builders":["flashbots","beaverbuild.org","Titan","builder0x69","f1b.io"]}"#
    ));
    assert!(share_reqs[0].headers.contains_key("x-flashbots-signature"));

    // MEV-Share host isolation fails closed when localhost test flag is disabled
    let isolated_share_sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::MevShare,
        share_srv.url(),
        make_live_safety_config(owner, true),
    )
    .expect("isolated share sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_allow_localhost_for_tests(false)
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    isolated_share_sink.sync_onchain_nonce(12).expect("sync iso nonce");
    isolated_share_sink.set_victim_tx_hashes(vec![victim_hash.clone()]);
    let disp_iso = isolated_share_sink.submit_wave(&cand, &clock);
    assert_eq!(disp_iso.kind, WaveDispositionKind::RejectedSafetyGuard);

    // 2. MEV-Blocker channel E2E (`eth_sendRawTransaction` AND `eth_sendBundle` + `eth_cancelBundle`)
    let blocker_srv = LocalMockHttpServer::start(|_, req| {
        if req.body.contains("eth_sendRawTransaction") {
            MockHttpReply::ok_json(
                r#"{"jsonrpc":"2.0","id":1,"result":"0x2222222222222222222222222222222222222222222222222222222222222222"}"#,
            )
        } else {
            MockHttpReply::ok_json(
                r#"{"jsonrpc":"2.0","id":1,"result":"0x3333333333333333333333333333333333333333333333333333333333333333"}"#,
            )
        }
    });
    let blocker_raw_sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::MevBlocker,
        blocker_srv.url(),
        make_live_safety_config(owner, true),
    )
    .expect("blocker raw sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_allow_localhost_for_tests(true)
    .with_mev_blocker_wire_mode(MevBlockerWireMode::SendRawTransaction)
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    blocker_raw_sink.sync_onchain_nonce(12).expect("sync blocker raw nonce");
    let disp_raw = blocker_raw_sink.submit_wave(&cand, &clock);
    assert_eq!(disp_raw.kind, WaveDispositionKind::Submitted);
    assert!(blocker_srv.requests()[0]
        .body
        .contains(r#""method":"eth_sendRawTransaction""#));

    let blocker_bundle_sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::MevBlocker,
        blocker_srv.url(),
        make_live_safety_config(owner, true),
    )
    .expect("blocker bundle sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_allow_localhost_for_tests(true)
    .with_mev_blocker_wire_mode(MevBlockerWireMode::SendBundle)
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    blocker_bundle_sink.sync_onchain_nonce(12).expect("sync blocker bundle nonce");
    blocker_bundle_sink.set_victim_tx_hashes(vec![victim_hash.clone()]);
    let disp_blk = blocker_bundle_sink.submit_wave(&cand, &clock);
    assert_eq!(disp_blk.kind, WaveDispositionKind::Submitted);
    let rev_blk = blocker_bundle_sink
        .revoke_or_replace(
            &RevokeOrReplaceRequest {
                stream_name: cand.stream_name.clone(),
                target_block,
                logical_replacement_uuid: cand.logical_replacement_uuid.clone(),
                cancel_gen: 1,
                reason: "head_advanced".to_string(),
                revoked_venue_keys: vec![],
                replacement: None,
                requested_at_ms: now_ms + 50,
            },
            &clock,
        )
        .expect("blocker revoke");
    assert_eq!(rev_blk, RevokeOrReplaceOutcome::Revoked);
    let blk_reqs = blocker_srv.requests();
    assert_eq!(blk_reqs.len(), 3);
    assert!(blk_reqs[1].body.contains(r#""method":"eth_sendBundle""#));
    assert!(blk_reqs[2].body.contains(r#""method":"eth_cancelBundle""#));

    // 3. SERVO channel E2E (`eth_sendBundle` + `X-API-Key` + Wave 2 replace + no unsupported cancel RPC)
    let servo_srv = LocalMockHttpServer::start(|idx, _| {
        MockHttpReply::ok_json(format!(
            r#"{{"jsonrpc":"2.0","id":{},"result":{{"bundleHash":"0x4444444444444444444444444444444444444444444444444444444444444444"}}}}"#,
            idx + 1
        ))
    });
    let servo_sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::Servo,
        servo_srv.url(),
        make_live_safety_config(owner, true),
    )
    .expect("servo sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_allow_localhost_for_tests(true)
    .with_api_key("servo-test-secret-key-9999")
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    servo_sink.sync_onchain_nonce(12).expect("sync servo nonce");
    servo_sink.set_victim_tx_hashes(vec![victim_hash.clone()]);

    // Prove R-26 safety: invoke sync `WaveSink::submit_wave` from INSIDE a Tokio current_thread runtime!
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current_thread runtime");
    let disp_servo = rt.block_on(async { servo_sink.submit_wave(&cand, &clock) });
    assert_eq!(disp_servo.kind, WaveDispositionKind::Submitted);

    let servo_reqs = servo_srv.requests();
    assert_eq!(servo_reqs.len(), 1);
    assert_eq!(
        servo_reqs[0].headers.get("x-api-key").map(String::as_str),
        Some("servo-test-secret-key-9999")
    );
    assert!(servo_reqs[0].body.contains(r#""method":"eth_sendBundle""#));
    assert!(servo_reqs[0].body.contains(&victim_hash));

    // SERVO Wave 2 replacement sends a 2nd `eth_sendBundle` with the same RFC-4122 UUID.
    let repl_servo_signed = servo_sink.sign_wave(&cand, &clock).expect("sign servo w2");
    let repl_servo_out = rt
        .block_on(async {
            servo_sink
                .revoke_or_replace_async(
                    &RevokeOrReplaceRequest {
                        stream_name: cand.stream_name.clone(),
                        target_block,
                        logical_replacement_uuid: cand.logical_replacement_uuid.clone(),
                        cancel_gen: 0,
                        reason: "wave2_servo_upgrade".to_string(),
                        revoked_venue_keys: vec![],
                        replacement: Some(repl_servo_signed),
                        requested_at_ms: now_ms + 15,
                    },
                    &clock,
                )
                .await
        })
        .expect("servo replace");
    assert_eq!(repl_servo_out, RevokeOrReplaceOutcome::Replaced);
    assert_eq!(servo_srv.requests().len(), 2);

    // SERVO pure revocation evicts locally & bumps cancel_gen without sending unsupported eth_cancelBundle.
    let rev_servo = servo_sink
        .revoke_or_replace(
            &RevokeOrReplaceRequest {
                stream_name: cand.stream_name.clone(),
                target_block,
                logical_replacement_uuid: cand.logical_replacement_uuid.clone(),
                cancel_gen: 1,
                reason: "servo_local_evict".to_string(),
                revoked_venue_keys: vec!["venue-a".to_string()],
                replacement: None,
                requested_at_ms: now_ms + 30,
            },
            &clock,
        )
        .expect("servo local revoke");
    assert_eq!(rev_servo, RevokeOrReplaceOutcome::Revoked);
    assert_eq!(servo_srv.requests().len(), 2, "SERVO must not send unsupported eth_cancelBundle");
}

#[test]
fn fact_gate_4_r15_remote_order_unknown_timeout_preservation_and_definite_reject() {
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_000_002_000u64;
    let target_block = 26_708_700u64;
    let clock = VirtualClock::new(now_ms);

    // Request 0 (Wave 1): instant 200 OK
    // Request 1 (Wave 2): hangs past 120ms timeout -> R-15 remoteOrderUnknown!
    // Request 2 (Revoke): instant 200 OK eth_cancelBundle!
    let srv = LocalMockHttpServer::start(|idx, _req| match idx {
        0 => MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0x5555555555555555555555555555555555555555555555555555555555555555"}}"#,
        ),
        1 => MockHttpReply::delayed_timeout(450),
        _ => MockHttpReply::ok_json(r#"{"jsonrpc":"2.0","id":1,"result":true}"#),
    });

    let sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::BuilderBundle,
        srv.url(),
        make_live_safety_config(owner, true),
    )
    .expect("timeout sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_builder_endpoints(vec![BuilderEndpointConfig::bombora(srv.url())])
    .with_http_timeout_ms(120)
    .expect("set 120ms timeout")
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    sink.sync_onchain_nonce(12).expect("sync timeout sink nonce");

    // Wave 1 pinned to venue-a ONLY -> confirmed active
    let w1 = make_candidate(target_block, now_ms);
    let d1 = sink.submit_wave(&w1, &clock);
    assert_eq!(d1.kind, WaveDispositionKind::Submitted);
    assert!(!d1.remote_order_unknown);

    // Wave 2 pinned to venue-a + venue-b -> HTTP timeout after dispatch!
    let mut w2 = w1.clone();
    w2.wave_index = 2;
    w2.revision = 2;
    w2.coinbase_bid_wei = U256::from(5_500_000_000_000_000u128);
    w2.calldata = Bytes::from_static(&[0x09, 0xc5, 0xea, 0xbe, 0x00, 0x02]);
    w2.pinned_venue_versions = vec![("venue-a".to_string(), 1), ("venue-b".to_string(), 2)];
    let d2 = sink.submit_wave(&w2, &clock);
    assert_eq!(
        d2.kind,
        WaveDispositionKind::RemoteOrderUnknown,
        "R-15: HTTP timeout after dispatch MUST yield RemoteOrderUnknown"
    );
    assert!(
        d2.remote_order_unknown,
        "R-15: remote_order_unknown MUST be true on transport timeout"
    );

    // CRITICAL R-15 INVARIANT: active_submitted MUST NOT roll back, and MUST preserve the union
    // of Wave 1 + uncertain Wave 2 dependencies (both venue-a AND venue-b) with remote_order_unknown=true!
    let active = sink
        .active_order(&w1.logical_replacement_uuid)
        .expect("R-15: active_submitted MUST NOT be rolled back after timeout!");
    assert!(active.remote_order_unknown);
    assert_eq!(active.pinned_venue_versions.get("venue-a"), Some(&1));
    assert_eq!(
        active.pinned_venue_versions.get("venue-b"),
        Some(&2),
        "R-15: union must retain venue-b so withdrawing venue-b STILL triggers revoke"
    );

    // Subsequent withdrawal of venue-b MUST still dispatch eth_cancelBundle!
    let rev = sink
        .revoke_or_replace(
            &RevokeOrReplaceRequest {
                stream_name: w1.stream_name.clone(),
                target_block,
                logical_replacement_uuid: w1.logical_replacement_uuid.clone(),
                cancel_gen: 1,
                reason: "venue_b_withdrawn".to_string(),
                revoked_venue_keys: vec!["venue-b".to_string()],
                replacement: None,
                requested_at_ms: now_ms + 300,
            },
            &clock,
        )
        .expect("revoke after R-15 timeout");
    assert_eq!(rev, RevokeOrReplaceOutcome::Revoked);
    assert!(srv
        .requests()
        .iter()
        .any(|r| r.body.contains(r#""method":"eth_cancelBundle""#)));

    // Contrast case: definite JSON-RPC rejection on Wave 2 MUST set remote_order_unknown=false
    // and keep confirmed Wave 1 intact without venue-b pollution!
    let rej_srv = LocalMockHttpServer::start(|idx, _| match idx {
        0 => MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0x6666666666666666666666666666666666666666666666666666666666666666"}}"#,
        ),
        _ => MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"bundle bid too low"}}"#,
        ),
    });
    let rej_sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::BuilderBundle,
        rej_srv.url(),
        make_live_safety_config(owner, true),
    )
    .expect("reject sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_builder_endpoints(vec![BuilderEndpointConfig::bombora(rej_srv.url())])
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    rej_sink.sync_onchain_nonce(12).expect("sync rej nonce");

    let ok1 = rej_sink.submit_wave(&w1, &clock);
    assert_eq!(ok1.kind, WaveDispositionKind::Submitted);
    let rej2 = rej_sink.submit_wave(&w2, &clock);
    assert_eq!(rej2.kind, WaveDispositionKind::ChannelError);
    assert!(!rej2.remote_order_unknown);
    let kept = rej_sink
        .active_order(&w1.logical_replacement_uuid)
        .expect("Wave 1 remains active");
    assert!(!kept.remote_order_unknown);
    assert_eq!(kept.pinned_venue_versions.get("venue-a"), Some(&1));
    assert_eq!(kept.pinned_venue_versions.get("venue-b"), None);
}

#[test]
fn fact_gate_5_pluggable_quote_validator_pre_sign_post_sign_and_pre_send() {
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_000_003_000u64;
    let target_block = 26_708_710u64;
    let clock = VirtualClock::new(now_ms);
    let cand = make_candidate(target_block, now_ms);

    // 1. DryRunWaveSink wired with pluggable QuoteDependencyValidator + post-sign timestamping
    let dry_calls = Arc::new(AtomicUsize::new(0));
    let dry_calls_c = Arc::clone(&dry_calls);
    let dry_sink = DryRunWaveSink::new(1, TEST_PK_ANVIL_0, make_live_safety_config(owner, false))
        .with_quote_validator_fn(move |req: &QuoteDependencyCheckRequest| {
            let n = dry_calls_c.fetch_add(1, Ordering::SeqCst);
            // 1st call (pre-sign) passes; 2nd call (post-sign) rejects due to R-07 first-write mutation!
            if n == 0 {
                assert_eq!(req.pinned_venue_versions.len(), 1);
                QuoteDependencyCheckResult::ok()
            } else {
                QuoteDependencyCheckResult::invalid(
                    "shared_state_first_write_mutation",
                    Vec::new(),
                    vec![format!("{:#x}", Address::repeat_byte(0x44))],
                )
            }
        });
    let d_dry = dry_sink.submit_wave(&cand, &clock);
    assert_eq!(d_dry.kind, WaveDispositionKind::RejectedStaleQuote);
    assert_eq!(
        d_dry.reason.as_deref(),
        Some("shared_state_first_write_mutation")
    );
    assert_eq!(dry_calls.load(Ordering::SeqCst), 2, "must check both pre-sign and post-sign");

    // 2. LiveMultiChannelWaveSink rejects at pre-send (3rd check) with ZERO HTTP requests!
    let mock_srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::ok_json(r#"{"jsonrpc":"2.0","id":1,"result":"0x1111111111111111111111111111111111111111111111111111111111111111"}"#)
    });
    let live_calls = Arc::new(AtomicUsize::new(0));
    let live_calls_c = Arc::clone(&live_calls);
    let live_sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::BuilderBundle,
        mock_srv.url(),
        make_live_safety_config(owner, true),
    )
    .expect("live validator sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_builder_endpoints(vec![BuilderEndpointConfig::bombora(mock_srv.url())])
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block))
    .with_quote_validator_fn(move |_req| {
        let n = live_calls_c.fetch_add(1, Ordering::SeqCst);
        // Pass pre-sign (0) & post-sign (1), fail at pre-send (2)!
        if n < 2 {
            QuoteDependencyCheckResult::ok()
        } else {
            QuoteDependencyCheckResult::invalid(
                "venue_withdrawn",
                vec!["venue-a".to_string()],
                Vec::new(),
            )
        }
    });
    live_sink.sync_onchain_nonce(12).expect("sync live validator nonce");

    let d_live = live_sink.submit_wave(&cand, &clock);
    assert_eq!(d_live.kind, WaveDispositionKind::RejectedStaleQuote);
    assert_eq!(d_live.reason.as_deref(), Some("venue_withdrawn"));
    assert_eq!(
        live_calls.load(Ordering::SeqCst),
        3,
        "live sink must run pre-sign, post-sign, and pre-send freshness checks"
    );
    assert!(
        mock_srv.requests().is_empty(),
        "pre-send stale rejection MUST send 0 HTTP requests"
    );
}

#[test]
fn fact_gate_6_stage65_safety_guards_and_circuit_breaker_fail_closed() {
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_000_004_000u64;
    let target_block = 26_708_720u64;
    let clock = VirtualClock::new(now_ms);
    let cand = make_candidate(target_block, now_ms);

    let srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0x7777777777777777777777777777777777777777777777777777777777777777"}}"#,
        )
    });

    let assert_rejected =
        |label: &str, cfg: LiveSafetyConfig, state: LiveSafetyRuntimeState, cand: &WaveCandidate, followup: Option<Arc<SubmissionFollowup>>| {
            let mut sink = LiveMultiChannelWaveSink::new(
                WaveChannelKind::BuilderBundle,
                srv.url(),
                cfg,
            )
            .expect("build sink")
            .with_signer_private_key(TEST_PK_ANVIL_0)
            .with_builder_endpoints(vec![BuilderEndpointConfig::bombora(srv.url())])
            .with_safety_state(state);
            sink.sync_onchain_nonce(12).expect("sync guard test nonce");
            if let Some(f) = followup {
                sink = sink.with_followup(f);
            } else {
                sink = sink.with_followup(make_followup());
            }
            let disp = sink.submit_wave(cand, &clock);
            assert_eq!(
                disp.kind,
                WaveDispositionKind::RejectedSafetyGuard,
                "Stage 6.5 guard '{label}' MUST fail closed with RejectedSafetyGuard, got {:?} ({:?})",
                disp.kind,
                disp.reason
            );
        };

    // 1. Contradictory dry_run=true && broadcast_enabled=true
    let mut contradictory = make_live_safety_config(owner, true);
    contradictory.dry_run = true;
    assert_rejected(
        "contradictory_dry_run_and_broadcast",
        contradictory,
        make_armed_runtime_state(owner, now_ms, target_block),
        &cand,
        None,
    );

    // 2. Missing bounded live session
    let mut no_sess = make_armed_runtime_state(owner, now_ms, target_block);
    no_sess.bounded_session = None;
    assert_rejected(
        "missing_bounded_session",
        make_live_safety_config(owner, true),
        no_sess,
        &cand,
        None,
    );

    // 3. Unarmed bounded live session
    let mut unarmed = make_armed_runtime_state(owner, now_ms, target_block);
    if let Some(ref mut m) = unarmed.bounded_session {
        m.armed = false;
    }
    assert_rejected(
        "unarmed_bounded_session",
        make_live_safety_config(owner, true),
        unarmed,
        &cand,
        None,
    );

    // 4. Expired bounded live session
    let mut expired = make_armed_runtime_state(owner, now_ms, target_block);
    if let Some(ref mut m) = expired.bounded_session {
        m.expires_at_ms = now_ms;
    }
    assert_rejected(
        "expired_bounded_session",
        make_live_safety_config(owner, true),
        expired,
        &cand,
        None,
    );

    // 5. Target block outside bounded session window
    let mut bad_window = make_armed_runtime_state(owner, now_ms, target_block);
    if let Some(ref mut b) = bad_window.bounded_session_bounds {
        b.last_target_block = target_block - 1;
        b.first_target_block = target_block - 10;
    }
    assert_rejected(
        "target_block_outside_window",
        make_live_safety_config(owner, true),
        bad_window,
        &cand,
        None,
    );

    // 6. Undeployed / wrong-bytecode coinbase tipper
    let mut bad_tipper = make_armed_runtime_state(owner, now_ms, target_block);
    bad_tipper.coinbase_tipper_bytecode = Vec::new();
    assert_rejected(
        "undeployed_coinbase_tipper",
        make_live_safety_config(owner, true),
        bad_tipper,
        &cand,
        None,
    );

    let mut wrong_tipper = make_armed_runtime_state(owner, now_ms, target_block);
    wrong_tipper.coinbase_tipper_bytecode = vec![0x60, 0x00, 0x60, 0x00, 0xfd];
    assert_rejected(
        "mismatched_tipper_codehash",
        make_live_safety_config(owner, true),
        wrong_tipper,
        &cand,
        None,
    );

    // 7. Owner ETH balance below floor
    let mut low_bal = make_armed_runtime_state(owner, now_ms, target_block);
    low_bal.owner_eth_balance_wei = U256::from(10_000_000_000_000_000u128);
    assert_rejected(
        "owner_balance_below_floor",
        make_live_safety_config(owner, true),
        low_bal,
        &cand,
        None,
    );

    // 8. Owner ETH balance above 0.2 ETH cap
    let mut high_bal = make_armed_runtime_state(owner, now_ms, target_block);
    high_bal.owner_eth_balance_wei = U256::from(250_000_000_000_000_000u128);
    assert_rejected(
        "owner_balance_above_cap",
        make_live_safety_config(owner, true),
        high_bal,
        &cand,
        None,
    );

    // 9. Standing position residual
    let mut standing = make_armed_runtime_state(owner, now_ms, target_block);
    standing.leaves_standing_position = true;
    standing.standing_position_residual_wei = U256::from(123u64);
    assert_rejected(
        "standing_position_residual",
        make_live_safety_config(owner, true),
        standing,
        &cand,
        None,
    );

    // 10. Net profit below floor
    let mut low_net = cand.clone();
    low_net.net_profit_wei = U256::from(100u64);
    assert_rejected(
        "net_profit_below_floor",
        make_live_safety_config(owner, true),
        make_armed_runtime_state(owner, now_ms, target_block),
        &low_net,
        None,
    );

    // 11. SubmissionFollowup circuit-breaker kill-switch (consecutive losses + reverts + balance drop)
    let followup = Arc::new(SubmissionFollowup::new(
        CircuitBreakerConfig {
            max_consecutive_losses: 2,
            max_consecutive_reverts: 2,
            max_cumulative_loss_wei: U256::from(50_000_000_000_000_000u128),
            max_balance_drop_wei: U256::from(30_000_000_000_000_000u128),
            min_owner_balance_floor_wei: U256::from(50_000_000_000_000_000u128),
        },
        Some(U256::from(150_000_000_000_000_000u128)),
    ));

    // Profitable inclusion -> net +0.005 ETH, not tripped
    let rec_win = followup.record_receipt_clocked(
        B256::repeat_byte(0x01),
        ReceiptOutcome::IncludedSuccess {
            mined_block: target_block,
            gas_used: 200_000,
            effective_gas_price_wei: 10_000_000_000, // 0.002 ETH gas
            realized_gross_profit_wei: U256::from(10_000_000_000_000_000u128), // 0.010 ETH
            coinbase_bribe_paid_wei: U256::from(3_000_000_000_000_000u128),    // 0.003 ETH
        },
        &clock,
    );
    assert_eq!(
        rec_win.realized_net_pnl_wei,
        I256::try_from(5_000_000_000_000_000i64).expect("i256")
    );
    assert!(!followup.is_tripped());

    // 2 consecutive reverts -> trips consecutive_reverts circuit-breaker!
    followup.record_receipt(
        B256::repeat_byte(0x02),
        ReceiptOutcome::IncludedRevert {
            mined_block: target_block + 1,
            gas_used: 150_000,
            effective_gas_price_wei: 10_000_000_000,
        },
        now_ms + 100,
    );
    assert!(!followup.is_tripped());
    followup.record_receipt(
        B256::repeat_byte(0x03),
        ReceiptOutcome::IncludedRevert {
            mined_block: target_block + 2,
            gas_used: 150_000,
            effective_gas_price_wei: 10_000_000_000,
        },
        now_ms + 200,
    );
    assert!(followup.is_tripped());
    assert_rejected(
        "circuit_breaker_tripped_reverts",
        make_live_safety_config(owner, true),
        make_armed_runtime_state(owner, now_ms, target_block),
        &cand,
        Some(Arc::clone(&followup)),
    );

    // Balance drop circuit-breaker trips immediately when observed balance drops >= max_balance_drop_wei
    let followup_bal = Arc::new(SubmissionFollowup::new(
        CircuitBreakerConfig {
            max_consecutive_losses: 5,
            max_consecutive_reverts: 5,
            max_cumulative_loss_wei: U256::from(100_000_000_000_000_000u128),
            max_balance_drop_wei: U256::from(20_000_000_000_000_000u128),
            min_owner_balance_floor_wei: U256::from(50_000_000_000_000_000u128),
        },
        Some(U256::from(150_000_000_000_000_000u128)),
    ));
    followup_bal.record_wallet_balance(U256::from(125_000_000_000_000_000u128), now_ms + 300);
    assert!(followup_bal.is_tripped());
    assert_rejected(
        "circuit_breaker_tripped_balance_drop",
        make_live_safety_config(owner, true),
        make_armed_runtime_state(owner, now_ms, target_block),
        &cand,
        Some(followup_bal),
    );

    // ZERO HTTP requests must have been dispatched across ALL 12 rejected submissions!
    assert!(
        srv.requests().is_empty(),
        "fail-closed Stage 6.5 safety guards MUST dispatch 0 HTTP requests, got {}",
        srv.requests().len()
    );

    // 12. Pure chrony CSV parser verification
    let chrony_ok = parse_chrony_tracking(
        "A9FEA97B,169.254.169.123,2,1798000000.5,-0.00012,0.00005,0.00008,0.1,0.2,0.001,0.0004,0.0002,64,Normal",
    );
    assert_eq!(chrony_ok.status, ClockSyncStatus::Synchronized);
    assert_eq!(chrony_ok.reference_updated_at_ms, Some(1_798_000_000_500.0));
    assert_eq!(
        parse_chrony_tracking("malformed,csv").status,
        ClockSyncStatus::Unavailable
    );
}

// ============================================================================
// Astra #2 Closure Tests: P0-12, P0-13, P0-14, P1-03, P1-05
// ============================================================================

#[test]
fn astra_p0_12_fail_closed_live_broadcast_state_atomic_budget_and_mandatory_followup() {
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_000_010_000u64;
    let target_block = 26_708_800u64;
    let clock = VirtualClock::new(now_ms);
    let cand = make_candidate(target_block, now_ms);
    let live_cfg = make_live_safety_config(owner, true);

    // 1. Dry-run state MUST NEVER pass live broadcast validation!
    let dry_state = LiveSafetyRuntimeState::for_dry_run(&live_cfg);
    let fu = make_followup();
    assert_eq!(
        validate_live_safety(&live_cfg, &dry_state, &cand, Some(fu.as_ref()), now_ms),
        Err(LiveSafetyViolation::DryRunStateForbiddenForBroadcast)
    );

    // 2. Live broadcast state WITHOUT attached SubmissionFollowup MUST fail closed!
    let armed = make_armed_runtime_state(owner, now_ms, target_block);
    assert_eq!(
        validate_live_safety(&live_cfg, &armed, &cand, None, now_ms),
        Err(LiveSafetyViolation::MissingFollowupCircuitBreaker)
    );

    // 3. Missing verified evidence (executor owner / wallet cap / session spend / tipper / standing) fails closed!
    let mut no_exec_owner = armed.clone();
    no_exec_owner.onchain_executor_owner = None;
    assert!(matches!(
        validate_live_safety(&live_cfg, &no_exec_owner, &cand, Some(fu.as_ref()), now_ms),
        Err(LiveSafetyViolation::MissingVerifiedLiveEvidence {
            field: "onchain_executor_owner",
            ..
        })
    ));

    let mut no_cap = armed.clone();
    no_cap.max_wallet_wei = None;
    assert!(matches!(
        validate_live_safety(&live_cfg, &no_cap, &cand, Some(fu.as_ref()), now_ms),
        Err(LiveSafetyViolation::MissingVerifiedLiveEvidence {
            field: "max_wallet_wei",
            ..
        })
    ));

    let mut unverified_tipper = armed.clone();
    unverified_tipper.tipper_bytecode_verified_onchain = false;
    assert!(matches!(
        validate_live_safety(&live_cfg, &unverified_tipper, &cand, Some(fu.as_ref()), now_ms),
        Err(LiveSafetyViolation::MissingVerifiedLiveEvidence {
            field: "tipper_bytecode_verified_onchain",
            ..
        })
    ));

    let mut unverified_standing = armed.clone();
    unverified_standing.standing_position_verified_clean = false;
    assert!(matches!(
        validate_live_safety(&live_cfg, &unverified_standing, &cand, Some(fu.as_ref()), now_ms),
        Err(LiveSafetyViolation::MissingVerifiedLiveEvidence {
            field: "standing_position_verified_clean",
            ..
        })
    ));

    // 4. LiveMultiChannelWaveSink with default for_dry_run state or missing followup sends 0 HTTP requests!
    let srv = LocalMockHttpServer::start(|idx, _| match idx {
        // 0: definite HTTP 400 rejection -> budget MUST be refunded!
        0 => MockHttpReply::status_json("HTTP/1.1 400 Bad Request", r#"{"error":"bad_bundle"}"#),
        // 1: post-send HTTP 502 ambiguity -> RemoteOrderUnknown -> budget MUST NOT be refunded!
        1 => MockHttpReply::status_json("HTTP/1.1 502 Bad Gateway", "upstream error"),
        // 2: accepted -> budget permanently committed!
        _ => MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0x9999999999999999999999999999999999999999999999999999999999999999"}}"#,
        ),
    });

    let dry_default_sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::BuilderBundle,
        srv.url(),
        live_cfg.clone(),
    )
    .expect("sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_followup(Arc::clone(&fu));
    dry_default_sink.sync_onchain_nonce(1).expect("sync");
    assert_eq!(
        dry_default_sink.submit_wave(&cand, &clock).kind,
        WaveDispositionKind::RejectedSafetyGuard
    );
    assert!(srv.requests().is_empty());

    // 5. Atomic budget reservation: worst_gas = 300_000 * 20 gwei = 0.006 ETH (6_000_000_000_000_000 wei).
    //    Give total remaining session spend = 0.013 ETH (enough for 2 committed waves, NOT 3!).
    let worst_gas = U256::from(cand.gas_limit) * U256::from(cand.max_fee_per_gas_wei);
    let initial_budget = worst_gas * U256::from(2u64) + U256::from(1_000_000_000_000_000u128);
    let state_tight = LiveSafetyRuntimeState::for_live_broadcast(
        &live_cfg,
        LiveBroadcastSafetyInput {
            owner_eth_balance_wei: U256::from(150_000_000_000_000_000u128),
            signer_address: owner,
            executor_onchain_owner: owner,
            wallet_cap_wei: U256::from(200_000_000_000_000_000u128),
            session_remaining_spend_wei: initial_budget,
            bounded_session: BoundedLiveSessionMarker {
                session_id: "budget-session".to_string(),
                max_blocks: 100,
                max_spend_wei: U256::from(50_000_000_000_000_000u128),
                expires_at_ms: now_ms + 60_000,
                armed: true,
            },
            bounded_session_bounds: BoundedLiveSessionBounds {
                first_target_block: target_block,
                last_target_block: target_block + 50,
                cumulative_spent_wei: U256::ZERO,
            },
            tipper_deployed_bytecode: COINBASE_TIPPER_RUNTIME_BYTES.to_vec(),
            expected_tipper_codehash: Some(canonical_coinbase_tipper_codehash()),
            standing_position_clean: true,
            standing_position_residual_wei: U256::ZERO,
            standing_position_authorized: false,
        },
        now_ms,
    )
    .expect("tight live state");

    // Also attach a spend-cap circuit-breaker on SubmissionFollowup at 2 * worst_gas!
    let followup_cap = Arc::new(
        SubmissionFollowup::new(
            CircuitBreakerConfig::default(),
            Some(U256::from(150_000_000_000_000_000u128)),
        )
        .with_spend_cap(worst_gas * U256::from(2u64)),
    );
    let sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::BuilderBundle,
        srv.url(),
        live_cfg,
    )
    .expect("budget sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_builder_endpoints(vec![BuilderEndpointConfig::bombora(srv.url())])
    .with_followup(Arc::clone(&followup_cap))
    .with_safety_state(state_tight);
    sink.sync_onchain_nonce(10).expect("sync nonce");
    let budget = sink.spend_budget().expect("atomic spend budget attached");

    // Attempt 0: HTTP 400 definite rejection -> budget REFUNDED back to full `initial_budget`!
    let mut c0 = cand.clone();
    c0.nonce = 0;
    c0.logical_replacement_uuid = "state-stream:bombora:26708800-a".to_string();
    let d0 = sink.submit_wave(&c0, &clock);
    assert_eq!(d0.kind, WaveDispositionKind::ChannelError);
    assert!(!d0.remote_order_unknown);
    assert_eq!(budget.remaining_wei(), initial_budget);
    assert_eq!(budget.committed_wei(), U256::ZERO);
    assert!(!followup_cap.is_tripped());

    // Attempt 1: HTTP 502 post-send unknown -> RemoteOrderUnknown -> budget NOT refunded!
    let mut c1 = cand.clone();
    c1.nonce = 0;
    c1.logical_replacement_uuid = "state-stream:bombora:26708800-b".to_string();
    let d1 = sink.submit_wave(&c1, &clock);
    assert_eq!(d1.kind, WaveDispositionKind::RemoteOrderUnknown);
    assert!(d1.remote_order_unknown);
    assert_eq!(budget.remaining_wei(), initial_budget - worst_gas);
    assert_eq!(budget.committed_wei(), worst_gas);

    // Attempt 2: 200 OK accepted on next target block -> distinct nonce/spend slot commits
    // second worst_gas and trips followup spend cap!
    let mut c2 = cand.clone();
    c2.nonce = 0;
    c2.target_block = target_block + 1;
    c2.parent_block = target_block;
    c2.logical_replacement_uuid = format!("state-stream:bombora:{}-c", target_block + 1);
    let d2 = sink.submit_wave(&c2, &clock);
    assert_eq!(d2.kind, WaveDispositionKind::Submitted);
    assert_eq!(budget.committed_wei(), worst_gas * U256::from(2u64));
    assert!(
        followup_cap.is_tripped(),
        "SubmissionFollowup circuit-breaker must trip when cumulative spend reaches cap"
    );

    // Attempt 3: blocked by tripped spend-cap circuit-breaker before any HTTP dispatch!
    let mut c3 = cand.clone();
    c3.nonce = 0;
    c3.target_block = target_block + 2;
    c3.parent_block = target_block + 1;
    c3.logical_replacement_uuid = format!("state-stream:bombora:{}-d", target_block + 2);
    let d3 = sink.submit_wave(&c3, &clock);
    assert_eq!(d3.kind, WaveDispositionKind::RejectedSafetyGuard);
    assert_eq!(srv.requests().len(), 3);
}

#[test]
fn astra_p0_13_single_authority_nonce_manager_sync_auto_assign_replacement_and_recovery() {
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_000_020_000u64;
    let target_block = 26_708_810u64;
    let clock = VirtualClock::new(now_ms);
    let srv = LocalMockHttpServer::start(|idx, _| match idx {
        2 => MockHttpReply::status_json("HTTP/1.1 400 Bad Request", r#"{"error":"rejected"}"#),
        _ => MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0x1212121212121212121212121212121212121212121212121212121212121212"}}"#,
        ),
    });

    let sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::BuilderBundle,
        srv.url(),
        make_live_safety_config(owner, true),
    )
    .expect("nonce sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_builder_endpoints(vec![BuilderEndpointConfig::bombora(srv.url())])
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));

    // 1. Live broadcast BEFORE sync_onchain_nonce MUST fail closed with 0 HTTP requests!
    assert!(!sink.is_nonce_synced());
    let mut c_zero = make_candidate(target_block, now_ms);
    c_zero.nonce = 0; // Evaluator never pre-allocates nonces!
    let unsynced_disp = sink.submit_wave(&c_zero, &clock);
    assert_eq!(unsynced_disp.kind, WaveDispositionKind::RejectedSafetyGuard);
    assert!(
        unsynced_disp
            .reason
            .as_deref()
            .is_some_and(|r| r.contains("nonce_not_synced")),
        "expected nonce_not_synced reason, got {:?}",
        unsynced_disp.reason
    );
    assert!(srv.requests().is_empty());

    // 2. Sync on-chain pending nonce = 42 -> candidate with nonce=0 gets 42!
    sink.sync_onchain_nonce(42).expect("sync nonce 42");
    assert!(sink.is_nonce_synced());
    let d1 = sink.submit_wave(&c_zero, &clock);
    assert_eq!(d1.kind, WaveDispositionKind::Submitted);
    assert_eq!(
        sink.active_order(&c_zero.logical_replacement_uuid)
            .expect("active order")
            .nonce,
        42
    );

    // 3. Wave 2 replacement with SAME logical_replacement_uuid reuses nonce 42!
    let mut c_w2 = c_zero.clone();
    c_w2.wave_index = 2;
    c_w2.revision = 2;
    c_w2.calldata = Bytes::from_static(&[0x09, 0xc5, 0xea, 0xbe, 0x00, 0x02]);
    let d2 = sink.submit_wave(&c_w2, &clock);
    assert_eq!(d2.kind, WaveDispositionKind::Submitted);
    assert_eq!(
        sink.active_order(&c_zero.logical_replacement_uuid)
            .expect("active order w2")
            .nonce,
        42
    );

    // 4. Next target block gets sequential nonce 43 -> definite rejection recycles 43 cleanly!
    let mut c_rej = c_zero.clone();
    c_rej.target_block = target_block + 1;
    c_rej.parent_block = target_block;
    c_rej.logical_replacement_uuid = format!("state-stream:bombora:{}:other", target_block + 1);
    let d3 = sink.submit_wave(&c_rej, &clock);
    assert_eq!(d3.kind, WaveDispositionKind::ChannelError);

    // Next fresh logical UUID on that block reuses recycled 43 (zero nonce gap!)
    let mut c_reuse = c_zero.clone();
    c_reuse.target_block = target_block + 1;
    c_reuse.parent_block = target_block;
    c_reuse.logical_replacement_uuid = format!("state-stream:bombora:{}:fresh", target_block + 1);
    let d4 = sink.submit_wave(&c_reuse, &clock);
    assert_eq!(d4.kind, WaveDispositionKind::Submitted);
    assert_eq!(
        sink.active_order(&c_reuse.logical_replacement_uuid)
            .expect("active reused order")
            .nonce,
        43
    );

    // 5. Confirmation & restart recovery via on_tx_confirmed + sync_onchain_nonce!
    sink.on_tx_confirmed(42);
    sink.on_tx_confirmed(43);
    sink.sync_onchain_nonce(100).expect("sync restart nonce 100");
    let mut c_restart = c_zero.clone();
    c_restart.target_block = target_block + 2;
    c_restart.parent_block = target_block + 1;
    c_restart.logical_replacement_uuid = format!("state-stream:bombora:{}:restart", target_block + 2);
    assert_eq!(
        sink.allocate_nonce_for_candidate(&c_restart)
            .expect("allocate after restart sync"),
        100
    );

    // 6. DryRunWaveSink also auto-allocates nonce == 0 via internal NonceManager
    //    (sharing 7 on same block and advancing to 8 on next target block)!
    let dry_sink = DryRunWaveSink::new(1, TEST_PK_ANVIL_0, make_live_safety_config(owner, false));
    dry_sink.sync_onchain_nonce(7).expect("dry sync");
    let d_dry1 = dry_sink.submit_wave(&c_zero, &clock);
    assert_eq!(d_dry1.kind, WaveDispositionKind::DryRunSignedReady);
    assert_eq!(dry_sink.active_orders()[0].nonce, 7);
    let mut c_dry_same_block = c_zero.clone();
    c_dry_same_block.logical_replacement_uuid = format!("state-stream:bombora:{target_block}:sibling");
    assert_eq!(
        dry_sink
            .allocate_nonce_for_candidate(&c_dry_same_block)
            .expect("same-block shared nonce"),
        7
    );
    let d_dry2 = dry_sink.submit_wave(&c_reuse, &clock);
    assert_eq!(d_dry2.kind, WaveDispositionKind::DryRunSignedReady);
    let nonces: Vec<u64> = dry_sink.active_orders().iter().map(|o| o.nonce).collect();
    assert!(nonces.contains(&7) && nonces.contains(&8));
}

#[test]
fn astra_p0_14_multi_channel_routing_all_four_channels_and_fail_closed_private_guards() {
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_000_030_000u64;
    let target_block = 26_708_820u64;
    let clock = VirtualClock::new(now_ms);

    let builder_srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"}}"#,
        )
    });
    let share_srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"}}"#,
        )
    });
    let blocker_srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":"0xc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3"}"#,
        )
    });
    let servo_srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":2,"result":{"bundleHash":"0xd4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4"}}"#,
        )
    });

    // Configure ALL 4 channels simultaneously (NOT truncated to `.first()`!)
    let sink = LiveMultiChannelWaveSink::new_multi_channel(
        vec![
            ChannelRouteConfig::builder_bundle(vec![BuilderEndpointConfig::flashbots(
                builder_srv.url(),
            )]),
            ChannelRouteConfig::mev_share(share_srv.url()),
            ChannelRouteConfig::mev_blocker(
                blocker_srv.url(),
                Some("blocker-secret-key-1234".to_string()),
                MevBlockerWireMode::SendBundle,
            ),
            ChannelRouteConfig::servo(
                servo_srv.url(),
                Some("servo-secret-key-5678".to_string()),
            ),
        ],
        make_live_safety_config(owner, true),
    )
    .expect("multi-channel sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_allow_localhost_for_tests(true)
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    sink.sync_onchain_nonce(20).expect("sync multi nonce");

    assert_eq!(
        sink.enabled_channels(),
        vec![
            WaveChannelKind::BuilderBundle,
            WaveChannelKind::MevShare,
            WaveChannelKind::MevBlocker,
            WaveChannelKind::Servo,
        ]
    );

    let victim_raw = Bytes::from_static(&[0x02, 0xf8, 0x05, 0xaa, 0xbb, 0xcc, 0xdd]);
    let victim_raw_hex = format!("0x{}", hex::encode(&victim_raw));
    let victim_hash = B256::repeat_byte(0xef);
    let victim_hash_hex = format!("{victim_hash:#x}");

    let mut cand = make_candidate(target_block, now_ms);
    cand.nonce = 0;

    // 1. Fail-closed checks BEFORE routing when private backrun context is missing!
    let missing_share_ctx = SubmissionContext {
        victim_raw_txs: Vec::new(),
        victim_tx_hashes: Vec::new(),
        target_channels: vec![WaveChannelKind::MevShare],
        requires_victim_context: true,
        overlay_builder_stream: None,
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    assert_eq!(
        sink.submit_wave_with_context(&cand, &missing_share_ctx, &clock).kind,
        WaveDispositionKind::RejectedSafetyGuard
    );

    let missing_builder_victim_ctx = SubmissionContext {
        victim_raw_txs: Vec::new(),
        victim_tx_hashes: vec![victim_hash],
        target_channels: vec![WaveChannelKind::BuilderBundle],
        requires_victim_context: true,
        overlay_builder_stream: None,
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    assert_eq!(
        sink.submit_wave_with_context(&cand, &missing_builder_victim_ctx, &clock)
            .kind,
        WaveDispositionKind::RejectedSafetyGuard
    );

    // SERVO without API key fails closed!
    let no_key_servo = LiveMultiChannelWaveSink::new_multi_channel(
        vec![ChannelRouteConfig::servo(servo_srv.url(), None)],
        make_live_safety_config(owner, true),
    )
    .expect("servo no key")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_allow_localhost_for_tests(true)
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    no_key_servo.sync_onchain_nonce(1).expect("sync");
    let servo_ctx = SubmissionContext {
        victim_raw_txs: vec![victim_raw.clone()],
        victim_tx_hashes: vec![victim_hash],
        target_channels: vec![WaveChannelKind::Servo],
        requires_victim_context: true,
        overlay_builder_stream: None,
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    assert_eq!(
        no_key_servo
            .submit_wave_with_context(&cand, &servo_ctx, &clock)
            .kind,
        WaveDispositionKind::RejectedSafetyGuard
    );
    assert!(builder_srv.requests().is_empty());
    assert!(share_srv.requests().is_empty());
    assert!(blocker_srv.requests().is_empty());
    assert!(servo_srv.requests().is_empty());

    // 2. Full 4-channel fan-out with complete immutable SubmissionContext!
    let full_ctx = SubmissionContext {
        victim_raw_txs: vec![victim_raw],
        victim_tx_hashes: vec![victim_hash],
        target_channels: vec![
            WaveChannelKind::BuilderBundle,
            WaveChannelKind::MevShare,
            WaveChannelKind::MevBlocker,
            WaveChannelKind::Servo,
        ],
        requires_victim_context: true,
        overlay_builder_stream: None,
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    let disp = sink.submit_wave_with_context(&cand, &full_ctx, &clock);
    assert_eq!(disp.kind, WaveDispositionKind::Submitted);

    // Verify EVERY single one of the 4 channels received its exact encoded bundle + victim tx/hash!
    let b_reqs = builder_srv.requests();
    let ms_reqs = share_srv.requests();
    let mb_reqs = blocker_srv.requests();
    let sv_reqs = servo_srv.requests();
    assert_eq!(b_reqs.len(), 1, "BuilderBundle must receive request");
    assert_eq!(ms_reqs.len(), 1, "MevShare must receive request");
    assert_eq!(mb_reqs.len(), 1, "MevBlocker must receive request");
    assert_eq!(sv_reqs.len(), 1, "Servo must receive request");

    assert!(
        b_reqs[0].body.contains(&victim_raw_hex),
        "BuilderBundle must include victim_raw_txs"
    );
    assert!(
        ms_reqs[0].body.contains(&victim_hash_hex)
            && ms_reqs[0].headers.contains_key("x-flashbots-signature"),
        "MevShare must include victim_tx_hashes and X-Flashbots-Signature"
    );
    assert!(
        mb_reqs[0].body.contains(&victim_raw_hex),
        "MevBlocker bundle must include victim_raw_txs"
    );
    assert!(
        sv_reqs[0].body.contains(&victim_raw_hex)
            && sv_reqs[0].headers.get("x-api-key").map(String::as_str)
                == Some("servo-secret-key-5678"),
        "Servo bundle must include victim_raw_txs and X-API-Key"
    );
}

#[test]
fn astra_p1_03_nonblocking_submitter_io_dispatch_and_bounded_backpressure() {
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_000_040_000u64;
    let target_block = 26_708_830u64;
    let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(now_ms));

    // Slow 220ms mock relay: non-blocking submit MUST return immediately without stalling caller!
    let slow_srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::delayed_ok_json(
            220,
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0xe5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5"}}"#,
        )
    });

    let sink = Arc::new(
        LiveMultiChannelWaveSink::new(
            WaveChannelKind::BuilderBundle,
            slow_srv.url(),
            make_live_safety_config(owner, true),
        )
        .expect("async sink")
        .with_signer_private_key(TEST_PK_ANVIL_0)
        .with_builder_endpoints(vec![BuilderEndpointConfig::bombora(slow_srv.url())])
        .with_async_dispatch_capacity(1)
        .with_followup(make_followup())
        .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block)),
    );
    sink.sync_onchain_nonce(30).expect("sync async nonce");

    let mut c1 = make_candidate(target_block, now_ms);
    c1.nonce = 0;

    let t0 = std::time::Instant::now();
    let pending = sink
        .submit_wave_nonblocking(c1.clone(), Arc::clone(&clock))
        .expect("enqueue wave 1 non-blockingly");
    let enqueue_ms = t0.elapsed().as_millis();
    assert!(
        enqueue_ms < 50,
        "P1-03 VIOLATION: non-blocking submit stalled caller for {enqueue_ms}ms (relay delay is 220ms)"
    );
    assert!(!pending.is_ready(), "HTTP response should still be in flight");

    // Bounded capacity = 1: 2nd concurrent non-blocking submit fails fast without stalling!
    let mut c2 = c1.clone();
    c2.logical_replacement_uuid = format!("state-stream:bombora:{target_block}:second");
    let t1 = std::time::Instant::now();
    let backpressure = sink.submit_wave_nonblocking(c2, Arc::clone(&clock));
    assert!(t1.elapsed().as_millis() < 20);
    let err_disp = backpressure
        .err()
        .expect("2nd submit must hit bounded backpressure");
    assert_eq!(err_disp.kind, WaveDispositionKind::ChannelError);
    assert_eq!(
        err_disp.reason.as_deref(),
        Some("submitter_io_queue_full")
    );

    // Deterministic wait completes once 220ms relay responds!
    let disp = pending
        .wait_timeout(Duration::from_secs(3))
        .expect("wait disposition");
    assert_eq!(disp.kind, WaveDispositionKind::Submitted);
    assert_eq!(slow_srv.requests().len(), 1);
}

#[test]
fn astra_p1_05_post_send_ambiguity_vs_definite_rejection_classification() {
    // 1. Pure response ambiguity helper checks
    assert_eq!(
        classify_http_response_ambiguity(200, ReceiptStatusKind::RpcAcknowledged),
        HttpResponseAmbiguityKind::Accepted
    );
    assert_eq!(
        classify_http_response_ambiguity(200, ReceiptStatusKind::RpcRejected),
        HttpResponseAmbiguityKind::DefiniteRejection
    );
    assert_eq!(
        classify_http_response_ambiguity(400, ReceiptStatusKind::Unconfirmed),
        HttpResponseAmbiguityKind::DefiniteRejection
    );
    assert_eq!(
        classify_http_response_ambiguity(429, ReceiptStatusKind::Unconfirmed),
        HttpResponseAmbiguityKind::DefiniteRejection
    );
    assert_eq!(
        classify_http_response_ambiguity(408, ReceiptStatusKind::Unconfirmed),
        HttpResponseAmbiguityKind::PostSendUnknown
    );
    assert_eq!(
        classify_http_response_ambiguity(502, ReceiptStatusKind::Unconfirmed),
        HttpResponseAmbiguityKind::PostSendUnknown
    );
    assert_eq!(
        classify_http_response_ambiguity(503, ReceiptStatusKind::Unconfirmed),
        HttpResponseAmbiguityKind::PostSendUnknown
    );
    assert_eq!(
        classify_http_response_ambiguity(200, ReceiptStatusKind::Unconfirmed),
        HttpResponseAmbiguityKind::PostSendUnknown
    );

    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_000_050_000u64;
    let target_block = 26_708_840u64;
    let clock = VirtualClock::new(now_ms);

    // 2. Real TCP E2E across:
    //    - idx 0: Truncated body read error after headers -> RemoteOrderUnknown!
    //    - idx 1: Connection reset/EOF right after request received -> RemoteOrderUnknown!
    //    - idx 2: HTTP 503 Service Unavailable -> RemoteOrderUnknown!
    //    - idx 3: HTTP 400 Bad Request -> Definite ChannelError (budget refunded, nonce recycled)!
    let srv = LocalMockHttpServer::start(|idx, _| match idx {
        0 => MockHttpReply::truncated_body(r#"{"jsonrpc":"2.0","id":1,"res"#, 256),
        1 => MockHttpReply::drop_after_request(),
        2 => MockHttpReply::status_json("HTTP/1.1 503 Service Unavailable", "overloaded"),
        _ => MockHttpReply::status_json("HTTP/1.1 400 Bad Request", r#"{"error":"invalid"}"#),
    });

    let fu = make_followup();
    let sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::BuilderBundle,
        srv.url(),
        make_live_safety_config(owner, true),
    )
    .expect("p1_05 sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_builder_endpoints(vec![BuilderEndpointConfig::bombora(srv.url())])
    .with_followup(Arc::clone(&fu))
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    sink.sync_onchain_nonce(50).expect("sync 50");
    let budget = sink.spend_budget().expect("budget");
    let mut base_cand = make_candidate(target_block, now_ms);
    base_cand.nonce = 0;
    let worst_gas = U256::from(base_cand.gas_limit) * U256::from(base_cand.max_fee_per_gas_wei);

    // Case A: Partial/truncated body read error -> RemoteOrderUnknown!
    let mut ca = base_cand.clone();
    ca.logical_replacement_uuid = "state-stream:bombora:p105-truncated".to_string();
    let da = sink.submit_wave(&ca, &clock);
    assert_eq!(da.kind, WaveDispositionKind::RemoteOrderUnknown);
    assert!(da.remote_order_unknown);
    assert!(
        sink.active_order(&ca.logical_replacement_uuid)
            .is_some_and(|o| o.remote_order_unknown && o.nonce == 50),
        "truncated body read error MUST preserve active order & nonce 50"
    );
    assert_eq!(budget.committed_wei(), worst_gas);

    // Case B: Connection reset after request sent (next block -> distinct nonce 51) -> RemoteOrderUnknown!
    let mut cb = base_cand.clone();
    cb.target_block = target_block + 1;
    cb.parent_block = target_block;
    cb.logical_replacement_uuid = "state-stream:bombora:p105-reset".to_string();
    let db = sink.submit_wave(&cb, &clock);
    assert_eq!(db.kind, WaveDispositionKind::RemoteOrderUnknown);
    assert!(db.remote_order_unknown);
    assert!(
        sink.active_order(&cb.logical_replacement_uuid)
            .is_some_and(|o| o.remote_order_unknown && o.nonce == 51),
        "post-send connection reset MUST preserve active order & nonce 51"
    );
    assert_eq!(budget.committed_wei(), worst_gas * U256::from(2u64));

    // Case C: HTTP 503 ambiguity (next block -> distinct nonce 52) -> RemoteOrderUnknown!
    let mut cc = base_cand.clone();
    cc.target_block = target_block + 2;
    cc.parent_block = target_block + 1;
    cc.logical_replacement_uuid = "state-stream:bombora:p105-503".to_string();
    let dc = sink.submit_wave(&cc, &clock);
    assert_eq!(dc.kind, WaveDispositionKind::RemoteOrderUnknown);
    assert!(dc.remote_order_unknown);
    assert!(
        sink.active_order(&cc.logical_replacement_uuid)
            .is_some_and(|o| o.remote_order_unknown && o.nonce == 52),
        "HTTP 503 ambiguity MUST preserve active order & nonce 52"
    );
    assert_eq!(budget.committed_wei(), worst_gas * U256::from(3u64));
    assert_eq!(fu.snapshot().total_submitted, 3);

    // Case D: HTTP 400 definite rejection (next block -> nonce 53) -> ChannelError, budget refunded, nonce 53 recycled!
    let mut cd = base_cand.clone();
    cd.target_block = target_block + 3;
    cd.parent_block = target_block + 2;
    cd.logical_replacement_uuid = "state-stream:bombora:p105-400".to_string();
    let dd = sink.submit_wave(&cd, &clock);
    assert_eq!(dd.kind, WaveDispositionKind::ChannelError);
    assert!(!dd.remote_order_unknown);
    assert!(sink.active_order(&cd.logical_replacement_uuid).is_none());
    assert_eq!(
        budget.committed_wei(),
        worst_gas * U256::from(3u64),
        "HTTP 400 definite rejection must refund reserved budget"
    );
    assert_eq!(
        sink.allocate_nonce_for_candidate(&WaveCandidate {
            target_block: target_block + 3,
            parent_block: target_block + 2,
            logical_replacement_uuid: "state-stream:bombora:p105-next".to_string(),
            ..base_cand.clone()
        })
        .expect("allocate after 400"),
        53,
        "HTTP 400 definite rejection must recycle nonce 53"
    );

    // Case E: Definite pre-send connection refused (closed local port) -> ChannelError, NOT RemoteOrderUnknown!
    let closed_port = {
        let l = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral");
        l.local_addr().expect("addr").port()
    };
    let closed_sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::BuilderBundle,
        format!("http://127.0.0.1:{closed_port}"),
        make_live_safety_config(owner, true),
    )
    .expect("closed sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_builder_endpoints(vec![BuilderEndpointConfig::bombora(format!(
        "http://127.0.0.1:{closed_port}"
    ))])
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    closed_sink.sync_onchain_nonce(60).expect("sync 60");
    let closed_budget = closed_sink.spend_budget().expect("closed budget");
    let d_closed = closed_sink.submit_wave(&base_cand, &clock);
    assert_eq!(d_closed.kind, WaveDispositionKind::ChannelError);
    assert!(
        !d_closed.remote_order_unknown,
        "pre-send TCP connect refused must be definite ChannelError, not RemoteOrderUnknown"
    );
    assert_eq!(closed_budget.committed_wei(), U256::ZERO);
}

#[test]
fn astra_r2_p0_13_cancel_rpc_error_never_returns_revoked_and_reconcile_onchain_head() {
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_000_060_000u64;
    let target_block = 26_708_910u64;
    let clock = VirtualClock::new(now_ms);

    // Mock builder server:
    // - `eth_sendBundle` -> HTTP 200 accepted
    // - `eth_cancelBundle` call 0 -> HTTP 200 JSON-RPC error object (`accepted=false, unknown=false`)
    // - `eth_cancelBundle` call 1 -> HTTP 200 `result: false` (`accepted=false, unknown=false`)
    let cancel_hits = Arc::new(AtomicUsize::new(0));
    let cancel_hits_srv = Arc::clone(&cancel_hits);
    let srv = LocalMockHttpServer::start(move |_, req| {
        if req.body.contains("eth_cancelBundle") {
            let n = cancel_hits_srv.fetch_add(1, Ordering::Relaxed);
            if n == 0 {
                MockHttpReply::ok_json(
                    r#"{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"cancel rejected: bundle already sealed"}}"#,
                )
            } else {
                MockHttpReply::ok_json(r#"{"jsonrpc":"2.0","id":1,"result":false}"#)
            }
        } else {
            MockHttpReply::ok_json(
                r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0x9999999999999999999999999999999999999999999999999999999999999999"}}"#,
            )
        }
    });

    let fu = Arc::new(SubmissionFollowup::new(
        CircuitBreakerConfig {
            max_consecutive_losses: 3,
            max_consecutive_reverts: 2,
            max_cumulative_loss_wei: U256::from(50_000_000_000_000_000u128),
            max_balance_drop_wei: U256::from(500_000_000_000_000_000u128),
            min_owner_balance_floor_wei: U256::from(200_000_000_000_000_000u128),
        },
        Some(U256::from(1_000_000_000_000_000_000u128)),
    ));

    let sink = LiveMultiChannelWaveSink::new(
        WaveChannelKind::BuilderBundle,
        srv.url(),
        make_live_safety_config(owner, true),
    )
    .expect("p0_13 sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_builder_endpoints(vec![BuilderEndpointConfig::bombora(srv.url())])
    .with_followup(Arc::clone(&fu))
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    sink.sync_onchain_nonce(100).expect("sync nonce 100");

    // Submit 3 waves across distinct target blocks:
    // - w1: nonce 100, target_block 26_708_910 (will have cancel rejected, then confirmed on-chain!)
    // - w2: nonce 101, target_block 26_708_911 (will age out / drop on head 26_708_911!)
    // - w3: nonce 102, target_block 26_708_912 (future block, stays active!)
    let mut w1 = make_candidate(target_block, now_ms);
    w1.nonce = 0;
    w1.logical_replacement_uuid = "state-stream:bombora:p013-w1".to_string();
    let d1 = sink.submit_wave(&w1, &clock);
    assert_eq!(d1.kind, WaveDispositionKind::Submitted);

    let mut w2 = make_candidate(target_block + 1, now_ms);
    w2.nonce = 0;
    w2.logical_replacement_uuid = "state-stream:bombora:p013-w2".to_string();
    let d2 = sink.submit_wave(&w2, &clock);
    assert_eq!(d2.kind, WaveDispositionKind::Submitted);

    let mut w3 = make_candidate(target_block + 2, now_ms);
    w3.nonce = 0;
    w3.logical_replacement_uuid = "state-stream:bombora:p013-w3".to_string();
    let d3 = sink.submit_wave(&w3, &clock);
    assert_eq!(d3.kind, WaveDispositionKind::Submitted);

    // 1. Sync `revoke_or_replace` with HTTP 200 JSON-RPC error MUST return Err, NEVER Revoked!
    let cancel_req = RevokeOrReplaceRequest {
        stream_name: w1.stream_name.clone(),
        target_block,
        logical_replacement_uuid: w1.logical_replacement_uuid.clone(),
        cancel_gen: 1,
        reason: "venue_withdrawn".to_string(),
        revoked_venue_keys: vec!["venue-a".to_string()],
        replacement: None,
        requested_at_ms: now_ms + 10,
    };
    let cancel_err_sync = sink
        .revoke_or_replace(&cancel_req, &clock)
        .expect_err("P0-13: HTTP 200 JSON-RPC error on eth_cancelBundle MUST NOT return Revoked");
    assert!(
        cancel_err_sync.starts_with("cancel_rejected_by_all_channels:")
            && cancel_err_sync.contains("bundle already sealed"),
        "unexpected cancel error: {cancel_err_sync}"
    );
    // Active order, nonce, and stored SubmissionContext MUST be preserved until reconciled!
    assert!(
        sink.active_order(&w1.logical_replacement_uuid)
            .is_some_and(|o| o.nonce == 100),
        "rejected cancel must preserve active order and nonce 100"
    );
    assert!(sink.stored_submission_context(&w1.logical_replacement_uuid).is_some());
    assert_eq!(sink.current_cancel_gen(&w1.logical_replacement_uuid), 0);

    // 2. Async `revoke_or_replace_async` with HTTP 200 `result: false` MUST ALSO return Err, NEVER Revoked!
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");
    let cancel_err_async = rt
        .block_on(sink.revoke_or_replace_async(&cancel_req, &clock))
        .expect_err("P0-13: HTTP 200 result=false on eth_cancelBundle MUST NOT return Revoked");
    assert!(
        cancel_err_async.starts_with("cancel_rejected_by_all_channels:")
            && cancel_err_async.contains("cancel_result_false"),
        "unexpected async cancel error: {cancel_err_async}"
    );
    assert!(sink.active_order(&w1.logical_replacement_uuid).is_some());

    // 3. On-chain reconciliation at head_block = 26_708_911, onchain_pending_nonce = 101:
    //    - w1 (nonce 100 < 101) -> confirmed!
    //    - w2 (nonce 101 >= 101, target_block <= head) -> dropped aged, nonce 101 reclaimed!
    //    - w3 (nonce 102, target_block 26_708_912 > head) -> remains active!
    let updated_bal = U256::from(900_000_000_000_000_000u128); // 0.9 ETH (above 0.2 ETH floor)
    let summary = sink
        .reconcile_onchain_head(target_block + 1, 101, updated_bal, now_ms + 1_000)
        .expect("reconcile_onchain_head");
    assert_eq!(summary.head_block, target_block + 1);
    assert_eq!(summary.synced_onchain_pending_nonce, 101);
    assert_eq!(summary.confirmed_orders.len(), 1);
    assert_eq!(
        summary.confirmed_orders[0].logical_replacement_uuid,
        w1.logical_replacement_uuid
    );
    assert_eq!(summary.dropped_aged_orders.len(), 1);
    assert_eq!(
        summary.dropped_aged_orders[0].logical_replacement_uuid,
        w2.logical_replacement_uuid
    );
    assert_eq!(summary.remaining_active_orders, 1);
    assert!(!summary.circuit_breaker_tripped);
    assert!(sink.active_order(&w1.logical_replacement_uuid).is_none());
    assert!(sink.active_order(&w2.logical_replacement_uuid).is_none());
    assert!(sink.active_order(&w3.logical_replacement_uuid).is_some());
    assert!(sink.stored_submission_context(&w1.logical_replacement_uuid).is_none());
    assert!(sink.stored_submission_context(&w2.logical_replacement_uuid).is_none());
    assert!(sink.stored_submission_context(&w3.logical_replacement_uuid).is_some());

    // Nonce 101 was reclaimed as a gap-fill hole below in-flight nonce 102!
    let mut w4 = make_candidate(target_block + 3, now_ms);
    w4.nonce = 0;
    w4.logical_replacement_uuid = "state-stream:bombora:p013-w4".to_string();
    assert_eq!(
        sink.allocate_nonce_for_candidate(&w4).expect("reuse reclaimed nonce 101"),
        101
    );

    // SubmissionFollowup received confirmation, aged-drop, head, and wallet balance telemetry!
    let snap = fu.snapshot();
    assert_eq!(snap.total_submitted, 3);
    assert_eq!(snap.total_reconciled_confirmed, 1);
    assert_eq!(snap.total_not_included, 1);
    assert_eq!(snap.last_reconciled_head_block, target_block + 1);
    assert_eq!(snap.latest_balance_wei, Some(updated_bal));
    assert!(snap.tripped_reason.is_none());

    // 4. Subsequent head reconciliation with balance below floor trips circuit-breaker & blocks waves!
    let low_bal = U256::from(100_000_000_000_000_000u128); // 0.1 ETH < 0.2 ETH floor
    let summary_low = sink
        .reconcile_onchain_head(target_block + 2, 103, low_bal, now_ms + 2_000)
        .expect("reconcile low balance");
    assert!(summary_low.circuit_breaker_tripped);
    assert!(fu.is_tripped());
    assert_eq!(summary_low.remaining_active_orders, 0);
    assert_eq!(summary_low.next_local_nonce, 103);

    let mut w5 = make_candidate(target_block + 4, now_ms + 2_000);
    w5.nonce = 0;
    w5.logical_replacement_uuid = "state-stream:bombora:p013-blocked".to_string();
    let d5 = sink.submit_wave(&w5, &VirtualClock::new(now_ms + 2_000));
    assert_eq!(d5.kind, WaveDispositionKind::RejectedSafetyGuard);
}

#[test]
fn astra_r2_p0_14_replacement_inherits_stored_submission_context_channels_and_victims() {
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_000_070_000u64;
    let target_block = 26_708_920u64;
    let clock = VirtualClock::new(now_ms);

    let builder_srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"}}"#,
        )
    });
    let share_srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"}}"#,
        )
    });
    let blocker_srv = LocalMockHttpServer::start(|idx, _| {
        MockHttpReply::ok_json(format!(
            r#"{{"jsonrpc":"2.0","id":{},"result":"0xc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3"}}"#,
            idx + 1
        ))
    });
    let servo_srv = LocalMockHttpServer::start(|_, req| {
        let parsed: serde_json::Value =
            serde_json::from_str(&req.body).expect("parse servo rpc json");
        let id = parsed.get("id").and_then(|v| v.as_i64()).unwrap_or(1);
        MockHttpReply::ok_json(format!(
            r#"{{"jsonrpc":"2.0","id":{id},"result":{{"bundleHash":"0xd4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4"}}}}"#
        ))
    });

    // Multi-channel sink with ALL 4 channels configured and ZERO global victim fields set!
    let sink = LiveMultiChannelWaveSink::new_multi_channel(
        vec![
            ChannelRouteConfig::builder_bundle(vec![BuilderEndpointConfig::bombora(
                builder_srv.url(),
            )]),
            ChannelRouteConfig::mev_share(share_srv.url()),
            ChannelRouteConfig::mev_blocker(
                blocker_srv.url(),
                Some("blocker-key-p014".to_string()),
                MevBlockerWireMode::SendBundle,
            ),
            ChannelRouteConfig::servo(servo_srv.url(), Some("servo-key-p014".to_string())),
        ],
        make_live_safety_config(owner, true),
    )
    .expect("p0_14 multi-channel sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_allow_localhost_for_tests(true)
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    sink.sync_onchain_nonce(200).expect("sync nonce 200");

    let victim_raw = Bytes::from_static(&[0x02, 0xf8, 0x05, 0xaa, 0xbb, 0xcc, 0xdd, 0xee]);
    let victim_raw_hex = format!("0x{}", hex::encode(&victim_raw));
    let victim_hash = B256::repeat_byte(0xab);

    let mut cand = make_candidate(target_block, now_ms);
    cand.nonce = 0;
    cand.logical_replacement_uuid = "backrun:servo:p014-wave".to_string();

    // Wave 1 targets ONLY [BuilderBundle, MevBlocker, Servo] (NOT MevShare!).
    let orig_ctx = SubmissionContext {
        victim_raw_txs: vec![victim_raw],
        victim_tx_hashes: vec![victim_hash],
        target_channels: vec![
            WaveChannelKind::BuilderBundle,
            WaveChannelKind::MevBlocker,
            WaveChannelKind::Servo,
        ],
        requires_victim_context: true,
        overlay_builder_stream: None,
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    let disp1 = sink.submit_wave_with_context(&cand, &orig_ctx, &clock);
    assert_eq!(disp1.kind, WaveDispositionKind::Submitted);
    assert_eq!(
        sink.stored_submission_context(&cand.logical_replacement_uuid),
        Some(orig_ctx.clone())
    );
    assert_eq!(builder_srv.requests().len(), 1);
    assert_eq!(blocker_srv.requests().len(), 1);
    assert_eq!(servo_srv.requests().len(), 1);
    assert_eq!(share_srv.requests().len(), 0);

    // Wave 2 sync replacement via `revoke_or_replace` MUST inherit original victim_raw_txs and
    // target_channels (BuilderBundle + MevBlocker + Servo, STILL 0 requests to MevShare)!
    let mut cand_w2 = cand.clone();
    cand_w2.wave_index = 2;
    cand_w2.coinbase_bid_wei = U256::from(5_000_000_000_000_000u128);
    let repl_w2 = sink.sign_wave(&cand_w2, &clock).expect("sign wave 2");
    assert_eq!(repl_w2.nonce, 200, "replacement must reuse pinned nonce 200");
    let out_w2 = sink
        .revoke_or_replace(
            &RevokeOrReplaceRequest {
                stream_name: cand.stream_name.clone(),
                target_block,
                logical_replacement_uuid: cand.logical_replacement_uuid.clone(),
                cancel_gen: 0,
                reason: "wave2_sync_replace".to_string(),
                revoked_venue_keys: vec![],
                replacement: Some(repl_w2),
                requested_at_ms: now_ms + 15,
            },
            &clock,
        )
        .expect("sync replacement with inherited SubmissionContext must succeed");
    assert_eq!(out_w2, RevokeOrReplaceOutcome::Replaced);

    assert_eq!(builder_srv.requests().len(), 2);
    assert_eq!(blocker_srv.requests().len(), 2);
    assert_eq!(servo_srv.requests().len(), 2);
    assert_eq!(
        share_srv.requests().len(),
        0,
        "P0-14: replacement must NOT route to non-target MevShare channel"
    );
    assert!(
        builder_srv.requests()[1].body.contains(&victim_raw_hex),
        "P0-14: BuilderBundle replacement must inherit victim_raw_txs"
    );
    assert!(
        blocker_srv.requests()[1].body.contains(&victim_raw_hex),
        "P0-14: MevBlocker replacement must inherit victim_raw_txs"
    );
    assert!(
        servo_srv.requests()[1].body.contains(&victim_raw_hex)
            && servo_srv.requests()[1]
                .headers
                .get("x-api-key")
                .map(String::as_str)
                == Some("servo-key-p014"),
        "P0-14: Servo replacement must inherit victim_raw_txs and X-API-Key"
    );

    // Wave 3 async replacement via `revoke_or_replace_async` MUST ALSO inherit stored context!
    let mut cand_w3 = cand_w2.clone();
    cand_w3.wave_index = 3;
    let repl_w3 = sink.sign_wave(&cand_w3, &clock).expect("sign wave 3");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");
    let out_w3 = rt
        .block_on(sink.revoke_or_replace_async(
            &RevokeOrReplaceRequest {
                stream_name: cand.stream_name.clone(),
                target_block,
                logical_replacement_uuid: cand.logical_replacement_uuid.clone(),
                cancel_gen: 0,
                reason: "wave3_async_replace".to_string(),
                revoked_venue_keys: vec![],
                replacement: Some(repl_w3),
                requested_at_ms: now_ms + 25,
            },
            &clock,
        ))
        .expect("async replacement with inherited SubmissionContext must succeed");
    assert_eq!(out_w3, RevokeOrReplaceOutcome::Replaced);
    assert_eq!(builder_srv.requests().len(), 3);
    assert_eq!(blocker_srv.requests().len(), 3);
    assert_eq!(servo_srv.requests().len(), 3);
    assert_eq!(share_srv.requests().len(), 0);
    assert!(servo_srv.requests()[2].body.contains(&victim_raw_hex));

    // Separate wave targeting ONLY [MevShare] with victim_tx_hashes -> replacement hits ONLY MevShare!
    let victim_hash_ms = B256::repeat_byte(0xef);
    let victim_hash_ms_hex = format!("{victim_hash_ms:#x}");
    let mut ms_cand = make_candidate(target_block, now_ms);
    ms_cand.nonce = 0;
    ms_cand.logical_replacement_uuid = "backrun:mev-share:p014-wave".to_string();
    let ms_ctx = SubmissionContext {
        victim_raw_txs: Vec::new(),
        victim_tx_hashes: vec![victim_hash_ms],
        target_channels: vec![WaveChannelKind::MevShare],
        requires_victim_context: true,
        overlay_builder_stream: None,
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    let disp_ms = sink.submit_wave_with_context(&ms_cand, &ms_ctx, &clock);
    assert_eq!(disp_ms.kind, WaveDispositionKind::Submitted);
    let ms_repl = sink.sign_wave(&ms_cand, &clock).expect("sign mev-share repl");
    let out_ms = sink
        .revoke_or_replace(
            &RevokeOrReplaceRequest {
                stream_name: ms_cand.stream_name.clone(),
                target_block,
                logical_replacement_uuid: ms_cand.logical_replacement_uuid.clone(),
                cancel_gen: 0,
                reason: "mev_share_replace".to_string(),
                revoked_venue_keys: vec![],
                replacement: Some(ms_repl),
                requested_at_ms: now_ms + 35,
            },
            &clock,
        )
        .expect("MevShare replacement must inherit victim_tx_hashes");
    assert_eq!(out_ms, RevokeOrReplaceOutcome::Replaced);
    let share_reqs = share_srv.requests();
    assert_eq!(share_reqs.len(), 2);
    assert!(share_reqs[1].body.contains(&victim_hash_ms_hex));
    assert!(share_reqs[1].headers.contains_key("x-flashbots-signature"));
    // Unrelated channels stayed untouched!
    assert_eq!(builder_srv.requests().len(), 3);
    assert_eq!(blocker_srv.requests().len(), 3);
    assert_eq!(servo_srv.requests().len(), 3);
}

#[test]
fn track1_b0_mev_share_privacy_builders_end_to_end_bundle_a_b_and_fail_closed() {
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_005_000_000u64;
    let target_block = 26_709_000u64;
    let clock = VirtualClock::new(now_ms);
    let victim_hash = B256::repeat_byte(0x99);
    let victim_hash_hex = format!("{victim_hash:#x}");

    let share_srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}"#,
        )
    });
    let sink = LiveMultiChannelWaveSink::new_multi_channel(
        vec![ChannelRouteConfig::mev_share(share_srv.url())],
        make_live_safety_config(owner, true),
    )
    .expect("mev_share sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_allow_localhost_for_tests(true)
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    sink.sync_onchain_nonce(55).expect("sync nonce 55");

    // 1. Direct wire helper sanity check with default Bundle A list + single-builder Bundle B.
    let defaults = default_mev_share_privacy_builders();
    let map = default_mev_share_stream_builder_map();
    let resolved_a =
        resolve_mev_share_privacy_builders(None, &defaults, &map).expect("resolve Bundle A");
    let resolved_b = resolve_mev_share_privacy_builders(Some("titan-eu"), &defaults, &map)
        .expect("resolve Bundle B");
    assert_eq!(resolved_b, vec!["Titan"]);
    let wire_a = encode_mev_share_send_bundle_json_rpc_with_privacy(
        std::slice::from_ref(&victim_hash_hex),
        "0x02f805",
        target_block,
        Some(&resolved_a),
    )
    .expect("wire Bundle A");
    assert!(wire_a.contains(
        r#""privacy":{"builders":["flashbots","beaverbuild.org","Titan","builder0x69","f1b.io"]}"#
    ));

    // 2. Bundle A (`overlay_builder_stream = None`) -> full MEV-Share builder list on wire.
    let mut cand_a = make_candidate(target_block, now_ms);
    cand_a.nonce = 0;
    cand_a.logical_replacement_uuid = "victim:mev-share:9999:base".to_string();
    let ctx_a = SubmissionContext {
        victim_raw_txs: Vec::new(),
        victim_tx_hashes: vec![victim_hash],
        target_channels: vec![WaveChannelKind::MevShare],
        requires_victim_context: true,
        overlay_builder_stream: None,
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    assert_eq!(
        sink.submit_wave_with_context(&cand_a, &ctx_a, &clock).kind,
        WaveDispositionKind::Submitted
    );

    // 3. Bundle B (`overlay_builder_stream = Some("titan-eu")`) -> `"privacy":{"builders":["Titan"]}` ONLY.
    let mut cand_b = make_candidate(target_block, now_ms);
    cand_b.nonce = 0;
    cand_b.logical_replacement_uuid = "victim:mev-share:9999:overlay:titan-eu".to_string();
    cand_b.calldata = Bytes::from_static(&[0xca, 0xfe, 0x01]);
    let ctx_b = SubmissionContext {
        victim_raw_txs: Vec::new(),
        victim_tx_hashes: vec![victim_hash],
        target_channels: vec![WaveChannelKind::MevShare],
        requires_victim_context: true,
        overlay_builder_stream: Some("titan-eu".to_string()),
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    assert_eq!(
        sink.submit_wave_with_context(&cand_b, &ctx_b, &clock).kind,
        WaveDispositionKind::Submitted
    );

    // 4. Bundle B unmapped stream (`Some("bombora")`) -> fail-closed, 0 HTTP requests sent!
    let mut cand_bad = make_candidate(target_block, now_ms);
    cand_bad.nonce = 0;
    cand_bad.logical_replacement_uuid = "victim:mev-share:9999:overlay:bombora".to_string();
    cand_bad.calldata = Bytes::from_static(&[0xca, 0xfe, 0x02]);
    let ctx_bad = SubmissionContext {
        victim_raw_txs: Vec::new(),
        victim_tx_hashes: vec![victim_hash],
        target_channels: vec![WaveChannelKind::MevShare],
        requires_victim_context: true,
        overlay_builder_stream: Some("bombora".to_string()),
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    let disp_bad = sink.submit_wave_with_context(&cand_bad, &ctx_bad, &clock);
    assert_eq!(disp_bad.kind, WaveDispositionKind::RejectedSafetyGuard);
    assert!(
        disp_bad
            .reason
            .as_deref()
            .is_some_and(|r| r.contains("mev_share_unmapped_overlay_builder_stream")),
        "expected unmapped error, got {:?}",
        disp_bad.reason
    );

    let reqs = share_srv.requests();
    assert_eq!(reqs.len(), 2, "only Bundle A and Bundle B (titan-eu) must hit HTTP");
    let parsed_a: serde_json::Value = serde_json::from_str(&reqs[0].body).expect("parse A");
    let parsed_b: serde_json::Value = serde_json::from_str(&reqs[1].body).expect("parse B");
    assert_eq!(
        parsed_a["params"][0]["privacy"]["builders"],
        serde_json::json!([
            "flashbots",
            "beaverbuild.org",
            "Titan",
            "builder0x69",
            "f1b.io"
        ])
    );
    assert_eq!(
        parsed_b["params"][0]["privacy"]["builders"],
        serde_json::json!(["Titan"])
    );
    assert!(reqs[0].headers.contains_key("x-flashbots-signature"));
    assert!(reqs[1].headers.contains_key("x-flashbots-signature"));
}

#[test]
fn c14_2_wire_core_preserves_non_json_http_error_body() {
    // 1. Standard 400 plain-text error body MUST NOT be swallowed into bare `"http_error:400"`.
    let raw_400 = "eth_sendBundle must use wss://searchers.mevblocker.io\r\nnot HTTP POST\n";
    let c400 = classify_submission_receipt(false, false, 400, raw_400, 1);
    assert!(!c400.accepted);
    assert_eq!(c400.receipt_status, ReceiptStatusKind::Unconfirmed);
    assert_eq!(
        classify_http_response_ambiguity(400, c400.receipt_status),
        HttpResponseAmbiguityKind::DefiniteRejection
    );
    let err400 = c400.error.expect("400 error message");
    assert!(
        err400.starts_with("http_error:400:"),
        "expected http_error:400:<snippet>, got {err400}"
    );
    assert!(
        err400.contains("eth_sendBundle must use wss://searchers.mevblocker.io not HTTP POST"),
        "root-cause text lost: {err400}"
    );
    assert!(!err400.contains('\n') && !err400.contains('\r'));

    // 2. Titan non-JSON 502 plain-text error body is ALSO preserved (and stays PostSendUnknown!).
    let c502 = classify_submission_receipt(true, false, 502, "502 Bad Gateway\nnginx upstream down", 1);
    assert!(!c502.accepted);
    assert_eq!(c502.receipt_status, ReceiptStatusKind::Unconfirmed);
    assert_eq!(
        classify_http_response_ambiguity(502, c502.receipt_status),
        HttpResponseAmbiguityKind::PostSendUnknown
    );
    let err502 = c502.error.expect("502 error message");
    assert!(err502.contains("http_error:502:502 Bad Gateway nginx upstream down"), "{err502}");

    // 3. Long error bodies are bounded strictly to <= 160 chars in snippet.
    let long_body = format!("ERROR: {}", "x".repeat(320));
    let snippet = sanitize_http_error_body_snippet(&long_body);
    assert!(
        snippet.chars().count() <= MAX_HTTP_ERROR_SNIPPET_CHARS,
        "snippet exceeded {} chars: len={}",
        MAX_HTTP_ERROR_SNIPPET_CHARS,
        snippet.chars().count()
    );
    assert!(snippet.ends_with("..."), "expected ellipsis truncation: {snippet}");

    // 4. Secret-bearing tokens in error bodies are redacted cleanly.
    let leaky = "Unauthorized Authorization: Bearer sk_secret_bearer_9999 api_key=my_secret_key_8888";
    let safe_snippet = sanitize_http_error_body_snippet(leaky);
    assert!(safe_snippet.contains("Unauthorized"), "{safe_snippet}");
    assert!(!safe_snippet.contains("sk_secret_bearer_9999"), "{safe_snippet}");
    assert!(!safe_snippet.contains("my_secret_key_8888"), "{safe_snippet}");
    assert!(safe_snippet.contains("[REDACTED]"), "{safe_snippet}");

    // 5. E2E LiveMultiChannelWaveSink preserves non-JSON 400 body text in disposition reason!
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_006_000_000u64;
    let target_block = 26_709_100u64;
    let clock = VirtualClock::new(now_ms);
    let srv_400 = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::status_json(
            "HTTP/1.1 400 Bad Request",
            "invalid flashbots auth signature\nplease check signer",
        )
    });
    let sink = LiveMultiChannelWaveSink::new_multi_channel(
        vec![ChannelRouteConfig::builder_bundle(vec![
            BuilderEndpointConfig::buildernet(srv_400.url()),
        ])],
        make_live_safety_config(owner, true),
    )
    .expect("sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    sink.sync_onchain_nonce(77).expect("sync nonce");

    let mut cand = make_candidate(target_block, now_ms);
    cand.stream_name = "block-scan".to_string();
    cand.nonce = 0;
    let disp = sink.submit_wave(&cand, &clock);
    assert_eq!(disp.kind, WaveDispositionKind::ChannelError);
    assert!(!disp.remote_order_unknown);
    let reason = disp.reason.expect("disposition reason");
    assert!(
        reason.contains("http_error:400:invalid flashbots auth signature please check signer"),
        "E2E disposition swallowed plain-text 400 body: {reason}"
    );
    // BuilderNet endpoint MUST sign `X-Flashbots-Signature` header!
    assert!(srv_400.requests()[0]
        .headers
        .contains_key("x-flashbots-signature"));
}

#[test]
fn c14_2_ofa_target_block_span_two_covers_next_block() {
    struct MockMevBlockerWsTransport {
        captured: Arc<Mutex<Vec<(u64, String)>>>,
    }

    impl MevBlockerBundleTransport for MockMevBlockerWsTransport {
        fn send_json_rpc<'a>(
            &'a self,
            rpc_id: u64,
            payload_json: String,
            _timeout: Duration,
        ) -> mev_contracts::BoxFuture<'a, Result<String, MevBlockerTransportError>> {
            self.captured
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push((rpc_id, payload_json.clone()));
            let is_cancel = payload_json.contains("eth_cancelBundle");
            Box::pin(async move {
                if is_cancel {
                    Ok(format!(r#"{{"jsonrpc":"2.0","id":{rpc_id},"result":200}}"#))
                } else {
                    Ok(format!(
                        r#"{{"jsonrpc":"2.0","id":{rpc_id},"result":"0x{:064x}"}}"#,
                        rpc_id
                    ))
                }
            })
        }
    }

    // 1. Direct wire helper & clamping checks (`1..=3`).
    assert_eq!(clamp_ofa_target_block_span(0), 1);
    assert_eq!(clamp_ofa_target_block_span(1), 1);
    assert_eq!(clamp_ofa_target_block_span(2), 2);
    assert_eq!(clamp_ofa_target_block_span(3), 3);
    assert_eq!(clamp_ofa_target_block_span(99), 3);

    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let now_ms = 1_798_007_000_000u64;
    let target_block = 26_740_500u64;
    let block_b_hex = format!("0x{target_block:x}");
    let block_b1_hex = format!("0x{:x}", target_block + 1);
    let clock = VirtualClock::new(now_ms);
    let victim_hash = B256::repeat_byte(0x7a);
    let victim_hash_hex = format!("{victim_hash:#x}");

    let wire_span2 = encode_mev_share_send_bundle_json_rpc_with_privacy_and_span(
        std::slice::from_ref(&victim_hash_hex),
        "0x02f805",
        target_block,
        2,
        None,
    )
    .expect("wire span 2");
    let v_wire2: serde_json::Value = serde_json::from_str(&wire_span2).expect("parse wire2");
    assert_eq!(v_wire2["params"][0]["inclusion"]["block"], block_b_hex);
    assert_eq!(v_wire2["params"][0]["inclusion"]["maxBlock"], block_b1_hex);

    // 2. E2E multi-channel OFA sink with `targetBlockSpan = 2` covering MEV-Share + MEV-Blocker
    //    (over bidirectional WSS transport!) + SERVO!
    let share_srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}"#,
        )
    });
    let servo_srv = LocalMockHttpServer::start(|_, req| {
        let parsed: serde_json::Value = serde_json::from_str(&req.body).expect("servo req json");
        let id = parsed["id"].as_u64().unwrap_or(1);
        MockHttpReply::ok_json(format!(
            r#"{{"jsonrpc":"2.0","id":{id},"result":{{"bundleHash":"0x{:064x}"}}}}"#,
            0x500 + id
        ))
    });
    let mb_ws_captured = Arc::new(Mutex::new(Vec::<(u64, String)>::new()));
    let mb_ws_transport: Arc<dyn MevBlockerBundleTransport> =
        Arc::new(MockMevBlockerWsTransport {
            captured: Arc::clone(&mb_ws_captured),
        });

    let sink_span2 = LiveMultiChannelWaveSink::new_multi_channel(
        vec![
            ChannelRouteConfig::mev_share(share_srv.url()),
            ChannelRouteConfig::mev_blocker(
                "wss://searchers.mevblocker.io",
                Some("mb-test-key".to_string()),
                MevBlockerWireMode::SendBundle,
            ),
            ChannelRouteConfig::servo(servo_srv.url(), Some("servo-test-key".to_string())),
        ],
        make_live_safety_config(owner, true),
    )
    .expect("ofa span2 sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_allow_localhost_for_tests(true)
    .with_mev_blocker_transport(mb_ws_transport)
    .with_ofa_target_block_span(2)
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    sink_span2.sync_onchain_nonce(90).expect("sync nonce");
    assert_eq!(sink_span2.ofa_target_block_span(), 2);

    let mut cand = make_candidate(target_block, now_ms);
    cand.nonce = 0;
    cand.stream_name = "mev-share".to_string();
    cand.logical_replacement_uuid = "victim:ofa:span2-test".to_string();
    let ctx_all_ofa = SubmissionContext {
        victim_raw_txs: Vec::new(),
        victim_tx_hashes: vec![victim_hash],
        target_channels: vec![
            WaveChannelKind::MevShare,
            WaveChannelKind::MevBlocker,
            WaveChannelKind::Servo,
        ],
        requires_victim_context: true,
        overlay_builder_stream: None,
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    let disp = sink_span2.submit_wave_with_context(&cand, &ctx_all_ofa, &clock);
    assert_eq!(disp.kind, WaveDispositionKind::Submitted);

    // 2a. MEV-Share sent 1 bundle with `block = B` and `maxBlock = B + 1`!
    let share_reqs = share_srv.requests();
    assert_eq!(share_reqs.len(), 1);
    let ms_json: serde_json::Value = serde_json::from_str(&share_reqs[0].body).expect("ms json");
    assert_eq!(ms_json["params"][0]["inclusion"]["block"], block_b_hex);
    assert_eq!(ms_json["params"][0]["inclusion"]["maxBlock"], block_b1_hex);

    // 2b. MEV-Blocker sent 2 bundles over WSS transport covering `B` and `B + 1` with distinct UUIDs!
    {
        let mb_frames = mb_ws_captured.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(mb_frames.len(), 2, "MEV-Blocker span=2 must dispatch B and B+1 over WSS");
        let parsed: Vec<serde_json::Value> = mb_frames
            .iter()
            .map(|(_, body)| serde_json::from_str(body).expect("mb json"))
            .collect();
        let blocks: Vec<&str> = parsed
            .iter()
            .map(|v| v["params"][0]["blockNumber"].as_str().expect("blockNumber"))
            .collect();
        assert!(blocks.contains(&block_b_hex.as_str()));
        assert!(blocks.contains(&block_b1_hex.as_str()));
        assert_ne!(
            parsed[0]["params"][0]["replacementUuid"],
            parsed[1]["params"][0]["replacementUuid"]
        );
        assert_ne!(mb_frames[0].0, mb_frames[1].0);
    }

    // 2c. SERVO sent 2 bundles covering `B` and `B + 1` with `X-API-Key`!
    let servo_reqs = servo_srv.requests();
    assert_eq!(servo_reqs.len(), 2, "SERVO span=2 must dispatch B and B+1");
    let servo_blocks: Vec<String> = servo_reqs
        .iter()
        .map(|r| {
            assert_eq!(
                r.headers.get("x-api-key").map(String::as_str),
                Some("servo-test-key")
            );
            let v: serde_json::Value = serde_json::from_str(&r.body).expect("servo json");
            v["params"][0]["blockNumber"]
                .as_str()
                .expect("blockNumber")
                .to_string()
        })
        .collect();
    assert!(servo_blocks.contains(&block_b_hex));
    assert!(servo_blocks.contains(&block_b1_hex));

    // 2d. Cancelling MEV-Blocker span=2 cancels BOTH `B` and `B + 1` wire UUIDs over WSS!
    let rev = sink_span2
        .revoke_or_replace(
            &RevokeOrReplaceRequest {
                stream_name: cand.stream_name.clone(),
                target_block,
                logical_replacement_uuid: cand.logical_replacement_uuid.clone(),
                cancel_gen: 1,
                reason: "cancel_span2".to_string(),
                revoked_venue_keys: vec![],
                replacement: None,
                requested_at_ms: now_ms + 20,
            },
            &clock,
        )
        .expect("revoke span2");
    assert_eq!(rev, RevokeOrReplaceOutcome::Revoked);
    {
        let mb_frames = mb_ws_captured.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(
            mb_frames.len(),
            4,
            "MEV-Blocker span=2 revoke must send 2 eth_cancelBundle frames over WSS"
        );
        let cancel_count = mb_frames
            .iter()
            .filter(|(_, body)| body.contains(r#""method":"eth_cancelBundle""#))
            .count();
        assert_eq!(cancel_count, 2);
    }

    // 3. PropAMM overlay wave (`overlay_builder_stream = Some("titan-eu")`) stays strictly
    //    single-block (`maxBlock == block`) even when `ofa_target_block_span == 2`!
    let mut cand_ov = make_candidate(target_block, now_ms);
    cand_ov.nonce = 0;
    cand_ov.logical_replacement_uuid = "victim:ofa:span2-overlay".to_string();
    cand_ov.calldata = Bytes::from_static(&[0xaa, 0xbb, 0xcc]);
    let ctx_ov = SubmissionContext {
        victim_raw_txs: Vec::new(),
        victim_tx_hashes: vec![victim_hash],
        target_channels: vec![WaveChannelKind::MevShare],
        requires_victim_context: true,
        overlay_builder_stream: Some("titan-eu".to_string()),
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    assert_eq!(
        sink_span2
            .submit_wave_with_context(&cand_ov, &ctx_ov, &clock)
            .kind,
        WaveDispositionKind::Submitted
    );
    let ov_json: serde_json::Value =
        serde_json::from_str(&share_srv.requests()[1].body).expect("ov json");
    assert_eq!(ov_json["params"][0]["inclusion"]["block"], block_b_hex);
    assert_eq!(ov_json["params"][0]["inclusion"]["maxBlock"], block_b_hex);

    // 4. `targetBlockSpan = 1` reproduces exact single-block behavior (`maxBlock == block`, 1 SERVO bundle).
    let sink_span1 = LiveMultiChannelWaveSink::new_multi_channel(
        vec![
            ChannelRouteConfig::mev_share(share_srv.url()),
            ChannelRouteConfig::servo(servo_srv.url(), Some("servo-test-key".to_string())),
        ],
        make_live_safety_config(owner, true),
    )
    .expect("ofa span1 sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_allow_localhost_for_tests(true)
    .with_ofa_target_block_span(1)
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    sink_span1.sync_onchain_nonce(91).expect("sync nonce");
    let mut cand_s1 = make_candidate(target_block, now_ms);
    cand_s1.nonce = 0;
    cand_s1.logical_replacement_uuid = "victim:ofa:span1-test".to_string();
    let ctx_s1 = SubmissionContext {
        victim_raw_txs: Vec::new(),
        victim_tx_hashes: vec![victim_hash],
        target_channels: vec![WaveChannelKind::MevShare, WaveChannelKind::Servo],
        requires_victim_context: true,
        overlay_builder_stream: None,
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    assert_eq!(
        sink_span1
            .submit_wave_with_context(&cand_s1, &ctx_s1, &clock)
            .kind,
        WaveDispositionKind::Submitted
    );
    let ms_s1: serde_json::Value =
        serde_json::from_str(&share_srv.requests()[2].body).expect("ms s1 json");
    assert_eq!(ms_s1["params"][0]["inclusion"]["block"], block_b_hex);
    assert_eq!(ms_s1["params"][0]["inclusion"]["maxBlock"], block_b_hex);
    assert_eq!(
        servo_srv.requests().len(),
        3,
        "span=1 must send exactly 1 SERVO bundle (total 2 + 1 = 3)"
    );

    // 5. MEV-Blocker `wss://` endpoint WITHOUT attached `MevBlockerBundleTransport` fails closed
    //    cleanly instead of attempting `reqwest::Client::post("wss://...")`!
    let sink_missing_ws = LiveMultiChannelWaveSink::new_multi_channel(
        vec![ChannelRouteConfig::mev_blocker(
            "wss://searchers.mevblocker.io",
            Some("mb-test-key".to_string()),
            MevBlockerWireMode::SendBundle,
        )],
        make_live_safety_config(owner, true),
    )
    .expect("missing ws sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    sink_missing_ws.sync_onchain_nonce(92).expect("sync nonce");
    let ctx_mb_only = SubmissionContext {
        victim_raw_txs: Vec::new(),
        victim_tx_hashes: vec![victim_hash],
        target_channels: vec![WaveChannelKind::MevBlocker],
        requires_victim_context: true,
        overlay_builder_stream: None,
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    let disp_missing = sink_missing_ws.submit_wave_with_context(&cand_s1, &ctx_mb_only, &clock);
    assert_eq!(disp_missing.kind, WaveDispositionKind::ChannelError);
    assert!(!disp_missing.remote_order_unknown);
    assert!(
        disp_missing
            .reason
            .as_deref()
            .is_some_and(|r| r.contains("mev_blocker_ws_transport_missing")),
        "expected mev_blocker_ws_transport_missing, got {:?}",
        disp_missing.reason
    );
}

/// Decodes `(max_priority_fee_per_gas, max_fee_per_gas)` directly from a signed EIP-1559 (`0x02`)
/// raw transaction hex string so tests verify the exact wire-signed fee fields on disk/network.
fn decode_eip1559_signed_fees(raw_tx_hex: &str) -> (u128, u128) {
    let raw = hex::decode(raw_tx_hex.trim_start_matches("0x")).expect("decode raw tx hex");
    assert_eq!(raw.first().copied(), Some(0x02), "expected EIP-1559 type 0x02");
    let mut pos = 1usize;
    // Skip outer RLP list header
    let b0 = raw[pos];
    assert!(b0 >= 0xc0, "expected RLP list prefix");
    if b0 <= 0xf7 {
        pos += 1;
    } else {
        let len_bytes = (b0 - 0xf7) as usize;
        pos += 1 + len_bytes;
    }
    let read_u128 = |buf: &[u8], cursor: &mut usize| -> u128 {
        let tag = buf[*cursor];
        if tag < 0x80 {
            *cursor += 1;
            u128::from(tag)
        } else {
            assert!(tag <= 0xb7, "expected short RLP integer");
            let len = (tag - 0x80) as usize;
            *cursor += 1;
            let mut val = 0u128;
            for &byte in &buf[*cursor..*cursor + len] {
                val = (val << 8) | u128::from(byte);
            }
            *cursor += len;
            val
        }
    };
    let _chain_id = read_u128(&raw, &mut pos);
    let _nonce = read_u128(&raw, &mut pos);
    let max_priority_fee = read_u128(&raw, &mut pos);
    let max_fee = read_u128(&raw, &mut pos);
    (max_priority_fee, max_fee)
}

#[test]
fn c15_3_ofa_span_lifts_signed_eip1559_max_fee_for_next_block_and_preserves_single_block_overlay() {
    let clock = VirtualClock::new(1_798_625_180_000);
    let now_ms = clock.now_unix_ms();
    let owner = derive_signer_address(TEST_PK_ANVIL_0).expect("derive owner");
    let target_block = 26_742_410u64;
    let block_410_base_fee = 213_687_847u128; // real mainnet block 26742410 baseFeePerGas
    let block_411_base_fee = 221_442_928u128; // real mainnet block 26742411 baseFeePerGas (+3.63%)
    let expected_span2_max_fee =
        mev_submitter::eip1559_max_base_fee_for_span(block_410_base_fee, 2);
    assert!(
        expected_span2_max_fee >= block_411_base_fee,
        "span=2 EIP-1559 ceiling {expected_span2_max_fee} must cover real N+1 baseFee {block_411_base_fee}"
    );

    struct CaptureMbWs {
        captured: Arc<Mutex<Vec<String>>>,
    }
    impl MevBlockerBundleTransport for CaptureMbWs {
        fn send_json_rpc<'a>(
            &'a self,
            rpc_id: u64,
            payload_json: String,
            _timeout: Duration,
        ) -> mev_contracts::BoxFuture<'a, Result<String, MevBlockerTransportError>> {
            self.captured
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(payload_json);
            Box::pin(async move {
                Ok(format!(
                    r#"{{"jsonrpc":"2.0","id":{rpc_id},"result":"0x{:064x}"}}"#,
                    rpc_id
                ))
            })
        }
    }

    let victim_hash = B256::repeat_byte(0xf7);
    let share_srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}"#,
        )
    });
    let servo_srv = LocalMockHttpServer::start(|_, req| {
        let parsed: serde_json::Value = serde_json::from_str(&req.body).expect("servo req json");
        let id = parsed["id"].as_u64().unwrap_or(1);
        MockHttpReply::ok_json(format!(
            r#"{{"jsonrpc":"2.0","id":{id},"result":{{"bundleHash":"0x{:064x}"}}}}"#,
            0x600 + id
        ))
    });
    let titan_srv = LocalMockHttpServer::start(|_, _| {
        MockHttpReply::ok_json(
            r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}}"#,
        )
    });
    let mb_captured: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let mb_transport: Arc<dyn MevBlockerBundleTransport> = Arc::new(CaptureMbWs {
        captured: Arc::clone(&mb_captured),
    });

    let sink = LiveMultiChannelWaveSink::new_multi_channel(
        vec![
            ChannelRouteConfig::builder_bundle(vec![BuilderEndpointConfig::titan(titan_srv.url())]),
            ChannelRouteConfig::mev_share(share_srv.url()),
            ChannelRouteConfig::mev_blocker(
                "wss://searchers.mevblocker.io",
                Some("mb-key".to_string()),
                MevBlockerWireMode::SendBundle,
            ),
            ChannelRouteConfig::servo(servo_srv.url(), Some("sv-key".to_string())),
        ],
        make_live_safety_config(owner, true),
    )
    .expect("span2 fee sink")
    .with_signer_private_key(TEST_PK_ANVIL_0)
    .with_allow_localhost_for_tests(true)
    .with_mev_blocker_transport(mb_transport)
    .with_ofa_target_block_span(2)
    .with_followup(make_followup())
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    sink.sync_onchain_nonce(226).expect("sync nonce");

    // 1. Pass A OFA (span=2, CoinbaseTransfer priorityFee=0) MUST lift signed maxFeePerGas to
    //    exact EIP-1559 2-block ceiling so block N+1 (26742411) accepts the tx!
    let mut cand_ofa = make_candidate(target_block, now_ms);
    cand_ofa.nonce = 0;
    cand_ofa.stream_name = "servo".to_string();
    cand_ofa.logical_replacement_uuid = "victim:servo:f77bd05e:base:26742410".to_string();
    cand_ofa.max_priority_fee_per_gas_wei = 0;
    cand_ofa.max_fee_per_gas_wei = block_410_base_fee;
    cand_ofa.gas_limit = 600_000;
    let ctx_ofa = SubmissionContext {
        victim_raw_txs: Vec::new(),
        victim_tx_hashes: vec![victim_hash],
        target_channels: vec![
            WaveChannelKind::MevShare,
            WaveChannelKind::MevBlocker,
            WaveChannelKind::Servo,
        ],
        requires_victim_context: true,
        overlay_builder_stream: None,
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    let disp_ofa = sink.submit_wave_with_context(&cand_ofa, &ctx_ofa, &clock);
    assert_eq!(disp_ofa.kind, WaveDispositionKind::Submitted);

    // Decode raw tx from SERVO, MEV-Blocker, and MEV-Share wire JSON payloads
    let servo_json: serde_json::Value =
        serde_json::from_str(&servo_srv.requests()[0].body).expect("servo json");
    let servo_raw = servo_json["params"][0]["txs"][1].as_str().expect("servo raw tx");
    assert_eq!(
        decode_eip1559_signed_fees(servo_raw),
        (0, expected_span2_max_fee)
    );
    let mb_json: serde_json::Value = serde_json::from_str(
        &mb_captured.lock().unwrap_or_else(|e| e.into_inner())[0],
    )
    .expect("mb json");
    let mb_raw = mb_json["params"][0]["txs"][1].as_str().expect("mb raw tx");
    assert_eq!(
        decode_eip1559_signed_fees(mb_raw),
        (0, expected_span2_max_fee)
    );
    let ms_json: serde_json::Value =
        serde_json::from_str(&share_srv.requests()[0].body).expect("ms json");
    let ms_raw = ms_json["params"][0]["body"][1]["tx"].as_str().expect("ms raw tx");
    assert_eq!(
        decode_eip1559_signed_fees(ms_raw),
        (0, expected_span2_max_fee)
    );

    // 2. Pass B PropAMM overlay (`overlay_builder_stream = Some("titan-eu")`) is strictly
    //    single-block (span=1), so signed maxFeePerGas stays exact block-N baseFee!
    let mut cand_ov = cand_ofa.clone();
    cand_ov.logical_replacement_uuid = "victim:mev-share:f77bd05e:titan-eu:26742410".to_string();
    cand_ov.calldata = Bytes::from_static(&[0x11, 0x22, 0x33]);
    let ctx_ov = SubmissionContext {
        victim_raw_txs: Vec::new(),
        victim_tx_hashes: vec![victim_hash],
        target_channels: vec![WaveChannelKind::MevShare],
        requires_victim_context: true,
        overlay_builder_stream: Some("titan-eu".to_string()),
        ofa_fanout_authorized: false,
        ..SubmissionContext::default()
    };
    let disp_ov = sink.submit_wave_with_context(&cand_ov, &ctx_ov, &clock);
    assert_eq!(disp_ov.kind, WaveDispositionKind::Submitted);
    let ms_ov_json: serde_json::Value =
        serde_json::from_str(&share_srv.requests()[1].body).expect("ms ov json");
    let ms_ov_raw = ms_ov_json["params"][0]["body"][1]["tx"]
        .as_str()
        .expect("ms ov raw tx");
    assert_eq!(
        decode_eip1559_signed_fees(ms_ov_raw),
        (0, block_410_base_fee)
    );

    // 3. Standalone StateStream `BuilderBundle` is single-block, so maxFeePerGas stays exact!
    let mut cand_ss = cand_ofa.clone();
    cand_ss.stream_name = "titan-eu".to_string();
    cand_ss.logical_replacement_uuid = "state-stream:titan-eu:26742410".to_string();
    cand_ss.calldata = Bytes::from_static(&[0x44, 0x55, 0x66]);
    let ctx_ss = SubmissionContext {
        target_channels: vec![WaveChannelKind::BuilderBundle],
        ..SubmissionContext::default()
    };
    let disp_ss = sink.submit_wave_with_context(&cand_ss, &ctx_ss, &clock);
    assert_eq!(disp_ss.kind, WaveDispositionKind::Submitted);
    let titan_json: serde_json::Value =
        serde_json::from_str(&titan_srv.requests()[0].body).expect("titan json");
    let titan_raw = titan_json["params"][0]["txs"][0]
        .as_str()
        .expect("titan raw tx");
    assert_eq!(
        decode_eip1559_signed_fees(titan_raw),
        (0, block_410_base_fee)
    );
}
