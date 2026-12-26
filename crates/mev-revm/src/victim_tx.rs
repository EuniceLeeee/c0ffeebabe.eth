//! Pure-Rust `#![forbid(unsafe_code)]` EIP-2718 signed raw transaction RLP decoder &
//! secp256k1 sender recovery for `RevmCoreInner::simulate_victim_tx_inproc`.
//!
//! Supports all 5 Ethereum mainnet transaction envelopes:
//! - Type `0x00` Legacy (pre-EIP-155 `v ∈ {27, 28}` and EIP-155 `v >= 35`)
//! - Type `0x01` EIP-2930 (access list)
//! - Type `0x02` EIP-1559 (dynamic fee)
//! - Type `0x03` EIP-4844 (blob tx — both consensus payload and network sidecar wrapper)
//! - Type `0x04` EIP-7702 (set-code authorization list)
//!
//! Uses ONLY existing workspace/REVM primitives (`alloy_rlp` via `alloy_primitives` +
//! `revm::precompile::secp256k1::ecrecover`) — ZERO new crates, ZERO `unsafe`.

#![forbid(unsafe_code)]

use alloy_primitives::private::alloy_rlp::{Decodable, Encodable, Header};
use alloy_primitives::{keccak256, Address, Bytes, B256, B512, U256};
use revm::context::TxEnv;
use revm::context_interface::either::Either;
use revm::context_interface::transaction::{
    AccessList, AccessListItem, Authorization, SignedAuthorization,
};
use revm::primitives::TxKind;

use crate::revm_types::WireVictimCallInput;

/// secp256k1 curve order `N`.
const SECP256K1_N_BE: [u8; 32] = [
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe,
    0xba, 0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b, 0xbf, 0xd2, 0x5e, 0x8c, 0xd0, 0x36, 0x41, 0x41,
];

/// Half of secp256k1 curve order `N / 2` for EIP-2 canonical low-S check.
const SECP256K1_N_HALF_BE: [u8; 32] = [
    0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0x5d, 0x57, 0x6e, 0x73, 0x57, 0xa4, 0x50, 0x1d, 0xdf, 0xe9, 0x2f, 0x46, 0x68, 0x1b, 0x20, 0xa0,
];

/// Decoded victim transaction ready to execute in REVM `TxEnv`.
#[derive(Debug, Clone)]
pub struct DecodedVictimTx {
    pub tx_hash: B256,
    pub sender: Address,
    pub tx_type: u8,
    pub tx_env: TxEnv,
}

impl DecodedVictimTx {
    /// Target contract address (`None` for contract creation).
    #[inline]
    pub fn to(&self) -> Option<Address> {
        match self.tx_env.kind {
            TxKind::Call(addr) => Some(addr),
            TxKind::Create => None,
        }
    }

    /// Transaction calldata bytes.
    #[inline]
    pub fn data(&self) -> &Bytes {
        &self.tx_env.data
    }

    /// Native ETH value transferred.
    #[inline]
    pub fn value(&self) -> U256 {
        self.tx_env.value
    }

    /// Transaction gas limit.
    #[inline]
    pub fn gas_limit(&self) -> u64 {
        self.tx_env.gas_limit
    }

    /// Effective / max fee gas price (clamped to `u64::MAX` when converted to `u64`).
    #[inline]
    pub fn gas_price_u128(&self) -> u128 {
        self.tx_env.gas_price
    }

    /// All unique access-list addresses declared by EIP-2930/1559/4844/7702 transactions.
    pub fn access_list_addresses(&self) -> Vec<Address> {
        self.tx_env
            .access_list
            .0
            .iter()
            .map(|item| item.address)
            .collect()
    }
}

#[inline]
fn decode_rlp_bytes<'a>(buf: &mut &'a [u8], field: &'static str) -> Result<&'a [u8], String> {
    let hdr = Header::decode(buf).map_err(|e| format!("rlp decode {field}: {e}"))?;
    if hdr.list {
        return Err(format!("rlp {field}: expected byte string, got list"));
    }
    if buf.len() < hdr.payload_length {
        return Err(format!(
            "rlp {field}: truncated payload (need {}, have {})",
            hdr.payload_length,
            buf.len()
        ));
    }
    let (bytes, rest) = buf.split_at(hdr.payload_length);
    *buf = rest;
    Ok(bytes)
}

#[inline]
fn decode_rlp_list<'a>(buf: &mut &'a [u8], field: &'static str) -> Result<&'a [u8], String> {
    let hdr = Header::decode(buf).map_err(|e| format!("rlp decode {field}: {e}"))?;
    if !hdr.list {
        return Err(format!("rlp {field}: expected list, got byte string"));
    }
    if buf.len() < hdr.payload_length {
        return Err(format!(
            "rlp {field}: truncated list (need {}, have {})",
            hdr.payload_length,
            buf.len()
        ));
    }
    let (body, rest) = buf.split_at(hdr.payload_length);
    *buf = rest;
    Ok(body)
}

#[inline]
fn decode_rlp_u64(buf: &mut &[u8], field: &'static str) -> Result<u64, String> {
    u64::decode(buf).map_err(|e| format!("rlp decode {field}: {e}"))
}

#[inline]
fn decode_rlp_u128(buf: &mut &[u8], field: &'static str) -> Result<u128, String> {
    u128::decode(buf).map_err(|e| format!("rlp decode {field}: {e}"))
}

#[inline]
fn decode_rlp_u256(buf: &mut &[u8], field: &'static str) -> Result<U256, String> {
    U256::decode(buf).map_err(|e| format!("rlp decode {field}: {e}"))
}

#[inline]
fn decode_optional_to(buf: &mut &[u8]) -> Result<TxKind, String> {
    let raw = decode_rlp_bytes(buf, "to")?;
    match raw.len() {
        0 => Ok(TxKind::Create),
        20 => Ok(TxKind::Call(Address::from_slice(raw))),
        n => Err(format!("rlp to: invalid address length {n} (expected 0 or 20)")),
    }
}

#[inline]
fn decode_required_to(buf: &mut &[u8], tx_kind_label: &'static str) -> Result<TxKind, String> {
    let raw = decode_rlp_bytes(buf, "to")?;
    if raw.len() != 20 {
        return Err(format!(
            "rlp {tx_kind_label} to: invalid address length {} (expected 20)",
            raw.len()
        ));
    }
    Ok(TxKind::Call(Address::from_slice(raw)))
}

fn decode_access_list(buf: &mut &[u8]) -> Result<AccessList, String> {
    let mut list_body = decode_rlp_list(buf, "access_list")?;
    let mut items = Vec::new();
    while !list_body.is_empty() {
        let mut entry = decode_rlp_list(&mut list_body, "access_list_item")?;
        let addr_raw = decode_rlp_bytes(&mut entry, "access_list.address")?;
        if addr_raw.len() != 20 {
            return Err(format!(
                "rlp access_list.address: invalid length {} (expected 20)",
                addr_raw.len()
            ));
        }
        let address = Address::from_slice(addr_raw);
        let mut keys_body = decode_rlp_list(&mut entry, "access_list.storage_keys")?;
        if !entry.is_empty() {
            return Err("rlp access_list_item: trailing bytes".to_string());
        }
        let mut storage_keys = Vec::new();
        while !keys_body.is_empty() {
            let k_raw = decode_rlp_bytes(&mut keys_body, "access_list.storage_key")?;
            if k_raw.len() != 32 {
                return Err(format!(
                    "rlp access_list.storage_key: invalid length {} (expected 32)",
                    k_raw.len()
                ));
            }
            storage_keys.push(B256::from_slice(k_raw));
        }
        items.push(AccessListItem {
            address,
            storage_keys,
        });
    }
    Ok(AccessList(items))
}

fn decode_blob_versioned_hashes(buf: &mut &[u8]) -> Result<Vec<B256>, String> {
    let mut list_body = decode_rlp_list(buf, "blob_versioned_hashes")?;
    let mut hashes = Vec::new();
    while !list_body.is_empty() {
        let h_raw = decode_rlp_bytes(&mut list_body, "blob_versioned_hash")?;
        if h_raw.len() != 32 {
            return Err(format!(
                "rlp blob_versioned_hash: invalid length {} (expected 32)",
                h_raw.len()
            ));
        }
        hashes.push(B256::from_slice(h_raw));
    }
    if hashes.is_empty() {
        return Err("eip-4844 tx must have at least one blob versioned hash".to_string());
    }
    Ok(hashes)
}

fn decode_authorization_list(
    buf: &mut &[u8],
) -> Result<Vec<Either<SignedAuthorization, revm::context_interface::transaction::RecoveredAuthorization>>, String>
{
    let mut list_body = decode_rlp_list(buf, "authorization_list")?;
    let mut auths = Vec::new();
    while !list_body.is_empty() {
        let mut item = decode_rlp_list(&mut list_body, "authorization_item")?;
        let chain_id = decode_rlp_u256(&mut item, "auth.chain_id")?;
        let addr_raw = decode_rlp_bytes(&mut item, "auth.address")?;
        if addr_raw.len() != 20 {
            return Err(format!(
                "rlp auth.address: invalid length {} (expected 20)",
                addr_raw.len()
            ));
        }
        let address = Address::from_slice(addr_raw);
        let nonce = decode_rlp_u64(&mut item, "auth.nonce")?;
        let y_parity_u256 = decode_rlp_u256(&mut item, "auth.y_parity")?;
        let r = decode_rlp_u256(&mut item, "auth.r")?;
        let s = decode_rlp_u256(&mut item, "auth.s")?;
        if !item.is_empty() {
            return Err("rlp authorization_item: trailing bytes".to_string());
        }
        // Pass unmasked u8 so REVM / alloy_eip7702 enforces y_parity <= 1 identically to Reth.
        let y_parity = u8::try_from(y_parity_u256).unwrap_or(u8::MAX);
        let signed = SignedAuthorization::new_unchecked(
            Authorization {
                chain_id,
                address,
                nonce,
            },
            y_parity,
            r,
            s,
        );
        auths.push(Either::Left(signed));
    }
    if auths.is_empty() {
        return Err("eip-7702 tx must have a non-empty authorization_list".to_string());
    }
    Ok(auths)
}

fn decode_y_parity(buf: &mut &[u8]) -> Result<u8, String> {
    let raw = decode_rlp_u64(buf, "y_parity")?;
    match raw {
        0 => Ok(0),
        1 => Ok(1),
        other => Err(format!("invalid typed tx y_parity {other} (expected 0 or 1)")),
    }
}

/// Recovers the 20-byte Ethereum sender address from `(sighash, recid, r, s)` via
/// `revm::precompile::secp256k1::ecrecover`, enforcing EIP-2 canonical low-S and valid curve bounds.
fn recover_sender(sighash: B256, recid: u8, r: U256, s: U256) -> Result<Address, String> {
    if recid > 1 {
        return Err(format!("invalid recovery id {recid}"));
    }
    let secp_n = U256::from_be_bytes(SECP256K1_N_BE);
    let secp_n_half = U256::from_be_bytes(SECP256K1_N_HALF_BE);
    if r.is_zero() || r >= secp_n {
        return Err("invalid ecdsa signature r out of range".to_string());
    }
    if s.is_zero() || s > secp_n_half {
        return Err("invalid ecdsa signature s out of EIP-2 canonical range".to_string());
    }
    let mut sig = [0u8; 64];
    sig[0..32].copy_from_slice(&r.to_be_bytes::<32>());
    sig[32..64].copy_from_slice(&s.to_be_bytes::<32>());
    let recovered_word = revm::precompile::secp256k1::ecrecover(&B512::from(sig), recid, &sighash)
        .map_err(|e| format!("secp256k1 sender recovery failed: {e}"))?;
    Ok(Address::from_slice(&recovered_word.as_slice()[12..32]))
}

fn typed_signing_hash(tx_type: u8, unsigned_body: &[u8]) -> B256 {
    let mut preimage = Vec::with_capacity(1 + 9 + unsigned_body.len());
    preimage.push(tx_type);
    Header {
        list: true,
        payload_length: unsigned_body.len(),
    }
    .encode(&mut preimage);
    preimage.extend_from_slice(unsigned_body);
    keccak256(&preimage)
}

fn legacy_signing_hash(unsigned_body: &[u8], eip155_chain_id: Option<u64>) -> B256 {
    match eip155_chain_id {
        None => {
            let mut preimage = Vec::with_capacity(9 + unsigned_body.len());
            Header {
                list: true,
                payload_length: unsigned_body.len(),
            }
            .encode(&mut preimage);
            preimage.extend_from_slice(unsigned_body);
            keccak256(&preimage)
        }
        Some(chain_id) => {
            let mut cid_rlp = Vec::with_capacity(10);
            chain_id.encode(&mut cid_rlp);
            let payload_len = unsigned_body.len() + cid_rlp.len() + 2;
            let mut preimage = Vec::with_capacity(9 + payload_len);
            Header {
                list: true,
                payload_length: payload_len,
            }
            .encode(&mut preimage);
            preimage.extend_from_slice(unsigned_body);
            preimage.extend_from_slice(&cid_rlp);
            preimage.push(0x80); // rlp(0)
            preimage.push(0x80); // rlp(0)
            keccak256(&preimage)
        }
    }
}

/// Decodes a signed EIP-2718 raw transaction (legacy, EIP-2930, EIP-1559, EIP-4844, EIP-7702),
/// recovers its ECDSA sender via secp256k1, and constructs a REVM `TxEnv`.
pub fn decode_signed_raw_tx(
    raw_tx: &[u8],
    expected_chain_id: u64,
) -> Result<DecodedVictimTx, String> {
    if raw_tx.is_empty() {
        return Err("raw_tx is empty".to_string());
    }
    let first = raw_tx[0];

    // Legacy transaction (untyped RLP list: first byte >= 0xc0).
    if first >= 0xc0 {
        let tx_hash = keccak256(raw_tx);
        let mut cursor = raw_tx;
        let full_list = decode_rlp_list(&mut cursor, "legacy_tx")?;
        if !cursor.is_empty() {
            return Err("legacy_tx: trailing bytes after rlp list".to_string());
        }
        let mut body = full_list;
        let nonce = decode_rlp_u64(&mut body, "legacy.nonce")?;
        let gas_price = decode_rlp_u128(&mut body, "legacy.gas_price")?;
        let gas_limit = decode_rlp_u64(&mut body, "legacy.gas_limit")?;
        let kind = decode_optional_to(&mut body)?;
        let value = decode_rlp_u256(&mut body, "legacy.value")?;
        let data = Bytes::copy_from_slice(decode_rlp_bytes(&mut body, "legacy.data")?);
        let unsigned_len = full_list.len() - body.len();
        let unsigned_body = &full_list[..unsigned_len];

        let v = decode_rlp_u256(&mut body, "legacy.v")?;
        let r = decode_rlp_u256(&mut body, "legacy.r")?;
        let s = decode_rlp_u256(&mut body, "legacy.s")?;
        if !body.is_empty() {
            return Err("legacy_tx: trailing fields in rlp list".to_string());
        }

        let (eip155_chain_id, recid) = if v == U256::from(27u64) || v == U256::from(28u64) {
            let v_u64 = u64::try_from(v).unwrap_or(27);
            (None, (v_u64 - 27) as u8)
        } else if v >= U256::from(35u64) {
            let v_minus_35 = v - U256::from(35u64);
            let recid = u8::try_from(v_minus_35 % U256::from(2u64)).unwrap_or(0);
            let cid = u64::try_from(v_minus_35 / U256::from(2u64))
                .map_err(|_| "legacy_tx: EIP-155 chain_id overflows u64".to_string())?;
            (Some(cid), recid)
        } else {
            return Err(format!("legacy_tx: invalid v={v}"));
        };

        if let Some(cid) = eip155_chain_id {
            if expected_chain_id != 0 && cid != expected_chain_id {
                return Err(format!(
                    "legacy_tx: chain_id mismatch (tx={cid}, expected={expected_chain_id})"
                ));
            }
        }

        let sighash = legacy_signing_hash(unsigned_body, eip155_chain_id);
        let sender = recover_sender(sighash, recid, r, s)?;
        let tx_env = TxEnv::builder()
            .tx_type(Some(0))
            .caller(sender)
            .kind(kind)
            .gas_limit(gas_limit)
            .gas_price(gas_price)
            .gas_priority_fee(None)
            .value(value)
            .data(data)
            .nonce(nonce)
            .chain_id(eip155_chain_id)
            .build_fill();
        return Ok(DecodedVictimTx {
            tx_hash,
            sender,
            tx_type: 0,
            tx_env,
        });
    }

    // Typed EIP-2718 envelope (`0x01`, `0x02`, `0x03`, `0x04`).
    let tx_type = first;
    let payload = &raw_tx[1..];
    match tx_type {
        1 => {
            let tx_hash = keccak256(raw_tx);
            let mut cursor = payload;
            let full_list = decode_rlp_list(&mut cursor, "eip2930_tx")?;
            if !cursor.is_empty() {
                return Err("eip2930_tx: trailing bytes after rlp list".to_string());
            }
            let mut body = full_list;
            let chain_id = decode_rlp_u64(&mut body, "eip2930.chain_id")?;
            if expected_chain_id != 0 && chain_id != expected_chain_id {
                return Err(format!(
                    "eip2930_tx: chain_id mismatch (tx={chain_id}, expected={expected_chain_id})"
                ));
            }
            let nonce = decode_rlp_u64(&mut body, "eip2930.nonce")?;
            let gas_price = decode_rlp_u128(&mut body, "eip2930.gas_price")?;
            let gas_limit = decode_rlp_u64(&mut body, "eip2930.gas_limit")?;
            let kind = decode_optional_to(&mut body)?;
            let value = decode_rlp_u256(&mut body, "eip2930.value")?;
            let data = Bytes::copy_from_slice(decode_rlp_bytes(&mut body, "eip2930.data")?);
            let access_list = decode_access_list(&mut body)?;
            let unsigned_len = full_list.len() - body.len();
            let unsigned_body = &full_list[..unsigned_len];

            let recid = decode_y_parity(&mut body)?;
            let r = decode_rlp_u256(&mut body, "eip2930.r")?;
            let s = decode_rlp_u256(&mut body, "eip2930.s")?;
            if !body.is_empty() {
                return Err("eip2930_tx: trailing fields in rlp list".to_string());
            }

            let sighash = typed_signing_hash(1, unsigned_body);
            let sender = recover_sender(sighash, recid, r, s)?;
            let tx_env = TxEnv::builder()
                .tx_type(Some(1))
                .caller(sender)
                .kind(kind)
                .gas_limit(gas_limit)
                .gas_price(gas_price)
                .gas_priority_fee(None)
                .value(value)
                .data(data)
                .nonce(nonce)
                .chain_id(Some(chain_id))
                .access_list(access_list)
                .build_fill();
            Ok(DecodedVictimTx {
                tx_hash,
                sender,
                tx_type: 1,
                tx_env,
            })
        }
        2 => {
            let tx_hash = keccak256(raw_tx);
            let mut cursor = payload;
            let full_list = decode_rlp_list(&mut cursor, "eip1559_tx")?;
            if !cursor.is_empty() {
                return Err("eip1559_tx: trailing bytes after rlp list".to_string());
            }
            let mut body = full_list;
            let chain_id = decode_rlp_u64(&mut body, "eip1559.chain_id")?;
            if expected_chain_id != 0 && chain_id != expected_chain_id {
                return Err(format!(
                    "eip1559_tx: chain_id mismatch (tx={chain_id}, expected={expected_chain_id})"
                ));
            }
            let nonce = decode_rlp_u64(&mut body, "eip1559.nonce")?;
            let max_priority_fee = decode_rlp_u128(&mut body, "eip1559.max_priority_fee")?;
            let max_fee = decode_rlp_u128(&mut body, "eip1559.max_fee")?;
            let gas_limit = decode_rlp_u64(&mut body, "eip1559.gas_limit")?;
            let kind = decode_optional_to(&mut body)?;
            let value = decode_rlp_u256(&mut body, "eip1559.value")?;
            let data = Bytes::copy_from_slice(decode_rlp_bytes(&mut body, "eip1559.data")?);
            let access_list = decode_access_list(&mut body)?;
            let unsigned_len = full_list.len() - body.len();
            let unsigned_body = &full_list[..unsigned_len];

            let recid = decode_y_parity(&mut body)?;
            let r = decode_rlp_u256(&mut body, "eip1559.r")?;
            let s = decode_rlp_u256(&mut body, "eip1559.s")?;
            if !body.is_empty() {
                return Err("eip1559_tx: trailing fields in rlp list".to_string());
            }

            let sighash = typed_signing_hash(2, unsigned_body);
            let sender = recover_sender(sighash, recid, r, s)?;
            let tx_env = TxEnv::builder()
                .tx_type(Some(2))
                .caller(sender)
                .kind(kind)
                .gas_limit(gas_limit)
                .gas_price(max_fee)
                .gas_priority_fee(Some(max_priority_fee))
                .value(value)
                .data(data)
                .nonce(nonce)
                .chain_id(Some(chain_id))
                .access_list(access_list)
                .build_fill();
            Ok(DecodedVictimTx {
                tx_hash,
                sender,
                tx_type: 2,
                tx_env,
            })
        }
        3 => {
            // Support BOTH canonical consensus EIP-4844 AND network-wrapped `[tx_list, blobs, commitments, proofs]`.
            let mut cursor = payload;
            let outer_list = decode_rlp_list(&mut cursor, "eip4844_tx")?;
            if !cursor.is_empty() {
                return Err("eip4844_tx: trailing bytes after rlp list".to_string());
            }
            let (full_list, tx_hash) = if !outer_list.is_empty() && outer_list[0] >= 0xc0 {
                let mut inner_cur = outer_list;
                let inner_body = decode_rlp_list(&mut inner_cur, "eip4844_wrapped.tx")?;
                let inner_rlp_len = outer_list.len() - inner_cur.len();
                let mut canonical = Vec::with_capacity(1 + inner_rlp_len);
                canonical.push(3u8);
                canonical.extend_from_slice(&outer_list[..inner_rlp_len]);
                (inner_body, keccak256(&canonical))
            } else {
                (outer_list, keccak256(raw_tx))
            };

            let mut body = full_list;
            let chain_id = decode_rlp_u64(&mut body, "eip4844.chain_id")?;
            if expected_chain_id != 0 && chain_id != expected_chain_id {
                return Err(format!(
                    "eip4844_tx: chain_id mismatch (tx={chain_id}, expected={expected_chain_id})"
                ));
            }
            let nonce = decode_rlp_u64(&mut body, "eip4844.nonce")?;
            let max_priority_fee = decode_rlp_u128(&mut body, "eip4844.max_priority_fee")?;
            let max_fee = decode_rlp_u128(&mut body, "eip4844.max_fee")?;
            let gas_limit = decode_rlp_u64(&mut body, "eip4844.gas_limit")?;
            let kind = decode_required_to(&mut body, "eip4844")?;
            let value = decode_rlp_u256(&mut body, "eip4844.value")?;
            let data = Bytes::copy_from_slice(decode_rlp_bytes(&mut body, "eip4844.data")?);
            let access_list = decode_access_list(&mut body)?;
            let max_fee_per_blob_gas =
                decode_rlp_u128(&mut body, "eip4844.max_fee_per_blob_gas")?;
            let blob_hashes = decode_blob_versioned_hashes(&mut body)?;
            let unsigned_len = full_list.len() - body.len();
            let unsigned_body = &full_list[..unsigned_len];

            let recid = decode_y_parity(&mut body)?;
            let r = decode_rlp_u256(&mut body, "eip4844.r")?;
            let s = decode_rlp_u256(&mut body, "eip4844.s")?;
            if !body.is_empty() {
                return Err("eip4844_tx: trailing fields in rlp list".to_string());
            }

            let sighash = typed_signing_hash(3, unsigned_body);
            let sender = recover_sender(sighash, recid, r, s)?;
            let tx_env = TxEnv::builder()
                .tx_type(Some(3))
                .caller(sender)
                .kind(kind)
                .gas_limit(gas_limit)
                .gas_price(max_fee)
                .gas_priority_fee(Some(max_priority_fee))
                .value(value)
                .data(data)
                .nonce(nonce)
                .chain_id(Some(chain_id))
                .access_list(access_list)
                .blob_hashes(blob_hashes)
                .max_fee_per_blob_gas(max_fee_per_blob_gas)
                .build_fill();
            Ok(DecodedVictimTx {
                tx_hash,
                sender,
                tx_type: 3,
                tx_env,
            })
        }
        4 => {
            let tx_hash = keccak256(raw_tx);
            let mut cursor = payload;
            let full_list = decode_rlp_list(&mut cursor, "eip7702_tx")?;
            if !cursor.is_empty() {
                return Err("eip7702_tx: trailing bytes after rlp list".to_string());
            }
            let mut body = full_list;
            let chain_id = decode_rlp_u64(&mut body, "eip7702.chain_id")?;
            if expected_chain_id != 0 && chain_id != expected_chain_id {
                return Err(format!(
                    "eip7702_tx: chain_id mismatch (tx={chain_id}, expected={expected_chain_id})"
                ));
            }
            let nonce = decode_rlp_u64(&mut body, "eip7702.nonce")?;
            let max_priority_fee = decode_rlp_u128(&mut body, "eip7702.max_priority_fee")?;
            let max_fee = decode_rlp_u128(&mut body, "eip7702.max_fee")?;
            let gas_limit = decode_rlp_u64(&mut body, "eip7702.gas_limit")?;
            let kind = decode_required_to(&mut body, "eip7702")?;
            let value = decode_rlp_u256(&mut body, "eip7702.value")?;
            let data = Bytes::copy_from_slice(decode_rlp_bytes(&mut body, "eip7702.data")?);
            let access_list = decode_access_list(&mut body)?;
            let auth_list = decode_authorization_list(&mut body)?;
            let unsigned_len = full_list.len() - body.len();
            let unsigned_body = &full_list[..unsigned_len];

            let recid = decode_y_parity(&mut body)?;
            let r = decode_rlp_u256(&mut body, "eip7702.r")?;
            let s = decode_rlp_u256(&mut body, "eip7702.s")?;
            if !body.is_empty() {
                return Err("eip7702_tx: trailing fields in rlp list".to_string());
            }

            let sighash = typed_signing_hash(4, unsigned_body);
            let sender = recover_sender(sighash, recid, r, s)?;
            let tx_env = TxEnv::builder()
                .tx_type(Some(4))
                .caller(sender)
                .kind(kind)
                .gas_limit(gas_limit)
                .gas_price(max_fee)
                .gas_priority_fee(Some(max_priority_fee))
                .value(value)
                .data(data)
                .nonce(nonce)
                .chain_id(Some(chain_id))
                .access_list(access_list)
                .authorization_list(auth_list)
                .build_fill();
            Ok(DecodedVictimTx {
                tx_hash,
                sender,
                tx_type: 4,
                tx_env,
            })
        }
        other => Err(format!("unsupported EIP-2718 tx type: 0x{other:02x}")),
    }
}

/// Builds a `DecodedVictimTx` from a pre-decoded `WireVictimCallInput` (MEV-Share / simulated hints).
pub fn build_victim_call_input_tx(
    call: &WireVictimCallInput,
    chain_id: u64,
    parent_hash: B256,
    block_basefee: u64,
) -> DecodedVictimTx {
    let gas_price = call.gas_price.unwrap_or_else(|| u128::from(block_basefee));
    let nonce = call.nonce.unwrap_or(0);
    let kind = match call.to {
        Some(addr) => TxKind::Call(addr),
        None => TxKind::Create,
    };

    let mut hash_buf = Vec::with_capacity(128 + call.data.len());
    hash_buf.extend_from_slice(b"victim-call-input-v1:");
    hash_buf.extend_from_slice(&chain_id.to_be_bytes());
    hash_buf.extend_from_slice(parent_hash.as_slice());
    hash_buf.extend_from_slice(call.from.as_slice());
    match call.to {
        Some(to) => {
            hash_buf.push(1);
            hash_buf.extend_from_slice(to.as_slice());
        }
        None => hash_buf.push(0),
    }
    hash_buf.extend_from_slice(&call.value.to_be_bytes::<32>());
    hash_buf.extend_from_slice(&call.gas_limit.to_be_bytes());
    hash_buf.extend_from_slice(&gas_price.to_be_bytes());
    hash_buf.extend_from_slice(&nonce.to_be_bytes());
    hash_buf.extend_from_slice(call.data.as_ref());
    let tx_hash = keccak256(&hash_buf);

    let tx_env = TxEnv::builder()
        .tx_type(Some(0))
        .caller(call.from)
        .kind(kind)
        .gas_limit(call.gas_limit)
        .gas_price(gas_price)
        .gas_priority_fee(None)
        .value(call.value)
        .data(call.data.clone())
        .nonce(nonce)
        .chain_id(Some(chain_id))
        .build_fill();

    DecodedVictimTx {
        tx_hash,
        sender: call.from,
        tx_type: 0,
        tx_env,
    }
}

/// Decodes an EVM revert payload into a readable string (`Error(string)`, `Panic(uint256)`, or hex).
pub fn decode_revert_reason(output: &[u8]) -> String {
    if output.is_empty() {
        return "revert".to_string();
    }
    // Error(string): selector 0x08c379a0
    if output.len() >= 4 + 64 && output[0..4] == [0x08, 0xc3, 0x79, 0xa0] {
        let body = &output[4..];
        let offset = U256::from_be_slice(&body[0..32]);
        if offset == U256::from(32u64) {
            if let Ok(len) = usize::try_from(U256::from_be_slice(&body[32..64])) {
                if let Some(end) = 64usize.checked_add(len) {
                    if end <= body.len() {
                        if let Ok(msg) = std::str::from_utf8(&body[64..end]) {
                            return format!("revert: {msg}");
                        }
                    }
                }
            }
        }
    }
    // Panic(uint256): selector 0x4e487b71
    if output.len() == 36 && output[0..4] == [0x4e, 0x48, 0x7b, 0x71] {
        let code = U256::from_be_slice(&output[4..36]);
        return format!("panic: {code:#x}");
    }
    let truncated_len = output.len().min(128);
    format!("revert: 0x{}", hex::encode(&output[..truncated_len]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::{address, b256};

    const EXPECTED_SENDER: Address = address!("f39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    const POOL_ADDR: Address = Address::repeat_byte(0x22);

    const EIP1559_OK_HEX: &str = "02f8c9010784773594008506fc23ac0083030d4094222222222222222222222222222222222222222280a4111111110000000000000000000000000000000000000000000000000000000000123456f838f7942222222222222222222222222222222222222222e1a0000000000000000000000000000000000000000000000000000000000000000001a092135b29beeabb8f354e78167f2172569bfd00f054b531c101b026e0d7ca50c7a01f4f169498a8712ebd8292f87a21f3dad56946e93b900a2af62dee9a3b25ad99";
    const LEGACY_EIP155_HEX: &str = "f889058505d21dba00830249f094222222222222222222222222222222222222222280a411111111000000000000000000000000000000000000000000000000000000000012345626a0cd7e9387a6da351beafbe96b9a76451269b8f781120a8e26e78d309925d6122ca070256d4f4e718b13c7b03c743de6674e87690bc24227be36a3baca507d78c76a";
    const EIP2930_HEX: &str = "01f8c401068505d21dba00830249f094222222222222222222222222222222222222222280a4111111110000000000000000000000000000000000000000000000000000000000123456f838f7942222222222222222222222222222222222222222e1a0000000000000000000000000000000000000000000000000000000000000000080a06125f2859ad816bc1d0d1ceb6d642d462ce702b681ea2678df77f92803d23161a07eb5bca351d5a619dbb45505fb2e46daad4d05704bbbcc6f3ca5f79ccd7565ea";
    const EIP4844_HEX: &str = "03f8b7010984773594008506fc23ac0083030d4094222222222222222222222222222222222222222280a4111111110000000000000000000000000000000000000000000000000000000000123456c0843b9aca00e1a001ababababababababababababababababababababababababababababababab01a074feaf07d3c7c32a1adb41c2e2fcac36731c1fc3bbcc4bb35ab255ecd885f624a043824168e0bf158aab0eaec818aa92788f05c44843f6929493e00d946bb9d70c";
    const EIP4844_WRAPPED_HEX: &str = "03f8bff8b7010984773594008506fc23ac0083030d4094222222222222222222222222222222222222222280a4111111110000000000000000000000000000000000000000000000000000000000123456c0843b9aca00e1a001ababababababababababababababababababababababababababababababab01a074feaf07d3c7c32a1adb41c2e2fcac36731c1fc3bbcc4bb35ab255ecd885f624a043824168e0bf158aab0eaec818aa92788f05c44843f6929493e00d946bb9d70cc100c101c102";
    const EIP7702_HEX: &str = "04f8ed010a84773594008506fc23ac008303d09094222222222222222222222222222222222222222280a4111111110000000000000000000000000000000000000000000000000000000000123456c0f85bf859019444444444444444444444444444444444444444448001a0ed22d3965cdb20249c61fdc5e8c5573b3c432de6dcd6362ee5c18e0e998fcc839fbde6a0ec5f7d16cbd16eb2089ce5333037622e7dda9e737e3ebe49cbca6b5001a0a5f4bd389981e509daded6b08d9907257b25458eec2abbea9f1e7c49cfb79c15a06e14575c82a9a26621ddf3d221c7b23cf3987154124eba4ccb1444cd2d877d0d";

    #[test]
    fn decode_all_five_eip2718_tx_types_and_recover_sender() {
        // 1. Legacy EIP-155 (type 0)
        let leg = decode_signed_raw_tx(&hex::decode(LEGACY_EIP155_HEX).unwrap(), 1).unwrap();
        assert_eq!(leg.tx_type, 0);
        assert_eq!(leg.sender, EXPECTED_SENDER);
        assert_eq!(leg.tx_env.nonce, 5);
        assert_eq!(leg.tx_env.gas_limit, 150_000);
        assert_eq!(leg.tx_env.gas_price, 25_000_000_000);
        assert_eq!(leg.tx_env.kind, TxKind::Call(POOL_ADDR));

        // 2. EIP-2930 (type 1)
        let t1 = decode_signed_raw_tx(&hex::decode(EIP2930_HEX).unwrap(), 1).unwrap();
        assert_eq!(t1.tx_type, 1);
        assert_eq!(t1.sender, EXPECTED_SENDER);
        assert_eq!(t1.tx_env.nonce, 6);
        assert_eq!(t1.tx_env.access_list.0.len(), 1);
        assert_eq!(t1.tx_env.access_list.0[0].address, POOL_ADDR);
        assert_eq!(t1.tx_env.access_list.0[0].storage_keys, vec![B256::ZERO]);

        // 3. EIP-1559 (type 2)
        let t2 = decode_signed_raw_tx(&hex::decode(EIP1559_OK_HEX).unwrap(), 1).unwrap();
        assert_eq!(t2.tx_type, 2);
        assert_eq!(t2.sender, EXPECTED_SENDER);
        assert_eq!(
            t2.tx_hash,
            b256!("ea886ebf57a61ae04ef61526ccf31ce459c7f93685f3c4698a4f04a647e21e71")
        );
        assert_eq!(t2.tx_env.nonce, 7);
        assert_eq!(t2.tx_env.gas_price, 30_000_000_000);
        assert_eq!(t2.tx_env.gas_priority_fee, Some(2_000_000_000));
        assert_eq!(t2.tx_env.access_list.0.len(), 1);

        // 4. EIP-4844 (type 3 — canonical AND network-wrapped share identical tx_hash & sender)
        let t3 = decode_signed_raw_tx(&hex::decode(EIP4844_HEX).unwrap(), 1).unwrap();
        let t3_wrap = decode_signed_raw_tx(&hex::decode(EIP4844_WRAPPED_HEX).unwrap(), 1).unwrap();
        assert_eq!(t3.tx_type, 3);
        assert_eq!(t3.sender, EXPECTED_SENDER);
        assert_eq!(t3_wrap.sender, EXPECTED_SENDER);
        assert_eq!(
            t3.tx_hash,
            b256!("21db54f998d8b7d9f70298b2346fa2de78ed2cd388013af9efdf7d84b0b22de4")
        );
        assert_eq!(t3.tx_hash, t3_wrap.tx_hash);
        assert_eq!(t3.tx_env.blob_hashes.len(), 1);
        assert_eq!(t3.tx_env.max_fee_per_blob_gas, 1_000_000_000);

        // 5. EIP-7702 (type 4)
        let t4 = decode_signed_raw_tx(&hex::decode(EIP7702_HEX).unwrap(), 1).unwrap();
        assert_eq!(t4.tx_type, 4);
        assert_eq!(t4.sender, EXPECTED_SENDER);
        assert_eq!(t4.tx_env.nonce, 10);
        assert_eq!(t4.tx_env.authorization_list.len(), 1);

        // 6. Fail-closed guards: chain_id mismatch, trailing bytes, unknown type, empty input
        assert!(decode_signed_raw_tx(&hex::decode(EIP1559_OK_HEX).unwrap(), 10).is_err());
        let mut with_trailing = hex::decode(EIP1559_OK_HEX).unwrap();
        with_trailing.push(0x00);
        assert!(decode_signed_raw_tx(&with_trailing, 1).is_err());
        assert!(decode_signed_raw_tx(&[0x05, 0xc0], 1).is_err());
        assert!(decode_signed_raw_tx(&[], 1).is_err());
    }

    #[test]
    fn decode_revert_reason_handles_error_string_panic_and_raw() {
        let mut err_buf = vec![0x08, 0xc3, 0x79, 0xa0];
        err_buf.extend_from_slice(&U256::from(32u64).to_be_bytes::<32>());
        err_buf.extend_from_slice(&U256::from(19u64).to_be_bytes::<32>());
        let mut msg_word = [0u8; 32];
        msg_word[..19].copy_from_slice(b"INSUFFICIENT_OUTPUT");
        err_buf.extend_from_slice(&msg_word);
        assert_eq!(decode_revert_reason(&err_buf), "revert: INSUFFICIENT_OUTPUT");

        let mut panic_buf = vec![0x4e, 0x48, 0x7b, 0x71];
        panic_buf.extend_from_slice(&U256::from(0x11u64).to_be_bytes::<32>());
        assert_eq!(decode_revert_reason(&panic_buf), "panic: 0x11");

        assert_eq!(decode_revert_reason(&[]), "revert");
        assert_eq!(decode_revert_reason(&[0xde, 0xad, 0xbe, 0xef]), "revert: 0xdeadbeef");
    }
}
