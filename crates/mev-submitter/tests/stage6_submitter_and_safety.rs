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
    RevokeOrReplaceOutcome, RevokeOrReplaceRequest, VirtualClock, WaveCandidate,
    WaveChannelKind, WaveDispositionKind, WaveSink,
};
use mev_submitter::{
    assert_channel_endpoint_allowed, build_safe_state_stream_bundle_json_rpc,
    canonical_coinbase_tipper_codehash, capped_bribe_wei, classify_submission_receipt,
    compute_submission_fees, derive_signer_address, encode_builder_cancel_json_rpc,
    encode_builder_wire_replacement_uuid, encode_mev_blocker_send_bundle_json_rpc,
    encode_mev_blocker_send_raw_tx_json_rpc, encode_mev_share_send_bundle_json_rpc,
    encode_mev_share_wire_replacement_uuid, encode_servo_send_bundle_json_rpc,
    encode_servo_wire_replacement_uuid, fast_sign_flashbots_auth_header_value,
    parse_chrony_tracking, positive_gross_profit_bid, production_economics_safety_reject,
    resolve_dynamic_expected_inner_gas, shape_builder_bundle_json_rpc,
    sign_eip1559_and_flashbots_header, standing_position_safety_reject, BoundedLiveSessionBounds,
    BoundedLiveSessionMarker, BribeGasBasis, BribePaymentMode, BuilderEndpointConfig,
    BundleSubmissionMode, CircuitBreakerConfig, ClockSyncStatus, DryRunWaveSink,
    LiveMultiChannelWaveSink, LiveSafetyRuntimeState, MevBlockerWireMode,
    PrivateChannelEndpointKind, ProductionEconomicsInput, ProfitMode, ReceiptOutcome,
    ReceiptStatusKind, SubmissionFeeInput, SubmissionFollowup, COINBASE_TIPPER_RUNTIME_BYTES,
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
struct MockHttpReply {
    status_line: String,
    body: String,
    delay_ms: u64,
}

impl MockHttpReply {
    fn ok_json(body: impl Into<String>) -> Self {
        Self {
            status_line: "HTTP/1.1 200 OK".to_string(),
            body: body.into(),
            delay_ms: 0,
        }
    }

    fn delayed_timeout(delay_ms: u64) -> Self {
        Self {
            status_line: "HTTP/1.1 200 OK".to_string(),
            body: r#"{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}"#
                .to_string(),
            delay_ms,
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
                            let resp = format!(
                                "{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                reply.status_line,
                                reply.body.len(),
                                reply.body
                            );
                            let _ = stream.write_all(resp.as_bytes());
                            let _ = stream.flush();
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

fn make_armed_runtime_state(owner: Address, now_ms: u64, target_block: u64) -> LiveSafetyRuntimeState {
    LiveSafetyRuntimeState {
        owner_eth_balance_wei: U256::from(150_000_000_000_000_000u128), // 0.15 ETH (within [0.05, 0.2])
        max_wallet_wei: Some(U256::from(200_000_000_000_000_000u128)),  // 0.2 ETH cap
        signer_address: Some(owner),
        onchain_executor_owner: Some(owner),
        bounded_session: Some(BoundedLiveSessionMarker {
            session_id: "stage6-live-session-1".to_string(),
            max_blocks: 100,
            max_spend_wei: U256::from(50_000_000_000_000_000u128),
            expires_at_ms: now_ms + 60_000,
            armed: true,
        }),
        bounded_session_bounds: Some(BoundedLiveSessionBounds {
            first_target_block: target_block,
            last_target_block: target_block + 50,
            cumulative_spent_wei: U256::ZERO,
        }),
        coinbase_tipper_bytecode: COINBASE_TIPPER_RUNTIME_BYTES.to_vec(),
        expected_tipper_codehash: Some(canonical_coinbase_tipper_codehash()),
        leaves_standing_position: false,
        standing_position_residual_wei: U256::ZERO,
        standing_position_authorized: false,
    }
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
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));

    // Wave 1 submission -> fans out to Flashbots (with X-Flashbots-Signature) & Titan (no auth header)
    let cand = make_candidate(target_block, now_ms);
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
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
    share_sink.set_victim_tx_hashes(vec![victim_hash.clone()]);

    let cand = make_candidate(target_block, now_ms);
    let disp_share = share_sink.submit_wave(&cand, &clock);
    assert_eq!(disp_share.kind, WaveDispositionKind::Submitted);
    let share_reqs = share_srv.requests();
    assert_eq!(share_reqs.len(), 1);
    assert!(share_reqs[0].body.contains(r#""method":"mev_sendBundle""#));
    assert!(share_reqs[0].body.contains(r#""canRevert":false"#));
    assert!(share_reqs[0].body.contains(&victim_hash));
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
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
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
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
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
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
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
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));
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
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));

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
    .with_safety_state(make_armed_runtime_state(owner, now_ms, target_block));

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
            if let Some(f) = followup {
                sink = sink.with_followup(f);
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
