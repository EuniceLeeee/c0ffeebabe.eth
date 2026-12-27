#![forbid(unsafe_code)]
#![allow(clippy::manual_is_multiple_of, clippy::needless_borrow, clippy::too_many_arguments)]
use std::str::FromStr;
use std::sync::atomic::{compiler_fence, Ordering};
use std::sync::OnceLock;

use alloy_primitives::{keccak256, Address, B256, U256};
use alloy_rlp::{Encodable, Header};
use secp256k1::{Message, PublicKey, Secp256k1, SecretKey, SignOnly};

type Result<T> = std::result::Result<T, String>;

#[inline]
fn err_msg(msg: impl Into<String>) -> String {
    msg.into()
}

/// Half of the secp256k1 curve order `N / 2` for EIP-2 canonical low-S verification.
/// `N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141`
/// `N / 2 = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0`
const SECP256K1_HALF_ORDER: U256 = U256::from_be_bytes([
    0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0x5d, 0x57, 0x6e, 0x73, 0x57, 0xa4, 0x50, 0x1d, 0xdf, 0xe9, 0x2f, 0x46, 0x68, 0x1b, 0x20, 0xa0,
]);

const EIP191_PREFIX_66: &[u8; 28] = b"\x19Ethereum Signed Message:\n66";

static SECP_SIGN: OnceLock<Secp256k1<SignOnly>> = OnceLock::new();

#[inline]
fn secp_signing_ctx() -> &'static Secp256k1<SignOnly> {
    SECP_SIGN.get_or_init(Secp256k1::signing_only)
}

#[inline]
fn zeroize_bytes(buf: &mut [u8]) {
    buf.fill(0);
    std::hint::black_box(&*buf);
    compiler_fence(Ordering::SeqCst);
}

/// Pre-parsed, Drop-zeroizing secp256k1 signer holding the parsed [`SecretKey`], derived
/// Ethereum [`Address`], EIP-55 checksum address string, and a pre-initialized
/// `Secp256k1<SignOnly>` context so hot-path signing avoids per-tx hex decoding and public-key
/// derivation.
pub struct CachedSigner {
    secret_key: SecretKey,
    address: Address,
    address_eip55: String,
    secp: Secp256k1<SignOnly>,
}

impl std::fmt::Debug for CachedSigner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CachedSigner")
            .field("address", &self.address_eip55)
            .field("secret_key", &"[REDACTED]")
            .finish()
    }
}

impl Drop for CachedSigner {
    fn drop(&mut self) {
        self.secret_key.non_secure_erase();
    }
}

impl CachedSigner {
    /// Parses a 32-byte private key hex string (with or without `0x` prefix), zeroizes the
    /// temporary raw key buffer, derives the Ethereum address and EIP-55 checksum string once,
    /// and initializes a signing-only `Secp256k1<SignOnly>` context.
    pub fn from_private_key_hex(private_key_hex: &str) -> Result<Self> {
        let secret_key = parse_secret_key_zeroizing(private_key_hex)?;
        let secp = Secp256k1::signing_only();
        let pk = PublicKey::from_secret_key(&secp, &secret_key);
        let uncompressed = pk.serialize_uncompressed();
        let digest = keccak256(&uncompressed[1..]);
        let address = Address::from_slice(&digest[12..]);
        let address_eip55 = address.to_checksum(None);
        Ok(Self {
            secret_key,
            address,
            address_eip55,
            secp,
        })
    }

    #[inline]
    pub fn address(&self) -> Address {
        self.address
    }

    #[inline]
    pub fn address_eip55(&self) -> &str {
        &self.address_eip55
    }
}

/// Derives the Ethereum address for a 32-byte secp256k1 private key hex string,
/// zeroizing intermediate key bytes without `unsafe`.
pub fn derive_signer_address(private_key_hex: &str) -> Result<Address> {
    let mut sk = parse_secret_key_zeroizing(private_key_hex)?;
    let pk = PublicKey::from_secret_key(secp_signing_ctx(), &sk);
    sk.non_secure_erase();
    let uncompressed = pk.serialize_uncompressed();
    let digest = keccak256(&uncompressed[1..]);
    Ok(Address::from_slice(&digest[12..]))
}

/// Computes the full `X-Flashbots-Signature` header value `<EIP55Address>:<0x65-byte-sig>`
/// byte-exact against `ethers` v6 (`${wallet.address}:${await wallet.signMessage(ethers.id(body))}`).
pub fn fast_sign_flashbots_auth_header_value(
    private_key_hex: &str,
    body_utf8: &str,
) -> Result<String> {
    let addr = derive_signer_address(private_key_hex)?;
    let sig = fast_sign_flashbots_header_impl(private_key_hex.to_string(), body_utf8.to_string())?;
    Ok(format!("{}:{sig}", addr.to_checksum(None)))
}

/// Computes the full `X-Flashbots-Signature` header value `<EIP55Address>:<0x65-byte-sig>`
/// using a pre-parsed [`CachedSigner`], producing output 100% byte-for-byte identical to
/// [`fast_sign_flashbots_auth_header_value`] with zero per-call key parsing or address derivation.
pub fn fast_sign_flashbots_auth_header_cached(
    signer: &CachedSigner,
    body_utf8: &str,
) -> Result<String> {
    let sig65 = sign_flashbots_sig_bytes_core(&signer.secp, &signer.secret_key, body_utf8)?;
    let mut hex_buf = [0u8; 130];
    hex::encode_to_slice(sig65, &mut hex_buf)
        .map_err(|e| err_msg(format!("fast_sign: hex encode failed: {e}")))?;
    let mut out = String::with_capacity(signer.address_eip55.len() + 1 + 2 + 130);
    out.push_str(&signer.address_eip55);
    out.push(':');
    out.push_str("0x");
    // hex::encode_to_slice writes strictly lowercase ASCII hex digits.
    let hex_str = std::str::from_utf8(&hex_buf)
        .map_err(|e| err_msg(format!("fast_sign: utf8 hex encode failed: {e}")))?;
    out.push_str(hex_str);
    Ok(out)
}

#[derive(Clone, Debug)]
pub struct AccessListItemInput {
    pub address: String,
    pub storage_keys: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct FastSignEip1559Input {
    pub private_key_hex: String,
    pub chain_id: String,
    pub nonce: String,
    pub max_priority_fee_per_gas: String,
    pub max_fee_per_gas: String,
    pub gas_limit: String,
    pub to: String,
    pub value: String,
    pub data_hex: String,
    pub access_list: Option<Vec<AccessListItemInput>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FastSignEip1559Output {
    pub signed_tx_hex: String,
    pub tx_hash_hex: String,
}

/// Native binary output produced by [`fast_sign_eip1559_tx_typed`], avoiding hex encode/decode
/// round-trips on the hot submission path while matching [`FastSignEip1559Output`] byte-for-byte.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FastSignEip1559TypedOutput {
    pub raw_tx: Vec<u8>,
    pub tx_hash: B256,
    pub y_parity: u8,
    pub r: [u8; 32],
    pub s: [u8; 32],
}

impl FastSignEip1559TypedOutput {
    pub fn to_hex_output(&self) -> FastSignEip1559Output {
        FastSignEip1559Output {
            signed_tx_hex: format!("0x{}", hex::encode(&self.raw_tx)),
            tx_hash_hex: format!("{:#x}", self.tx_hash),
        }
    }
}

fn parse_u256_dec_or_hex(raw: &str, field: &str) -> Result<U256> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(err_msg(format!("fast_sign: empty {field}")));
    }
    if let Some(hex_str) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        if hex_str.is_empty() {
            return Ok(U256::ZERO);
        }
        let owned;
        let even = if hex_str.len() % 2 == 1 {
            owned = format!("0{hex_str}");
            owned.as_str()
        } else {
            hex_str
        };
        let bytes = hex::decode(even)
            .map_err(|e| err_msg(format!("fast_sign: invalid hex {field}: {e}")))?;
        if bytes.len() > 32 {
            return Err(err_msg(format!("fast_sign: {field} exceeds 32 bytes")));
        }
        Ok(U256::from_be_slice(&bytes))
    } else {
        U256::from_str(trimmed)
            .map_err(|e| err_msg(format!("fast_sign: invalid decimal {field}: {e}")))
    }
}

fn parse_hex_bytes(raw: &str, field: &str) -> Result<Vec<u8>> {
    let trimmed = raw.trim();
    let body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if body.is_empty() {
        return Ok(Vec::new());
    }
    if body.len() % 2 != 0 {
        return Err(err_msg(format!("fast_sign: odd-length hex in {field}")));
    }
    hex::decode(body).map_err(|e| err_msg(format!("fast_sign: invalid hex {field}: {e}")))
}

fn parse_optional_to(raw: &str) -> Result<Option<Address>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("0x") {
        return Ok(None);
    }
    Address::from_str(trimmed)
        .map(Some)
        .map_err(|e| err_msg(format!("fast_sign: invalid to address: {e}")))
}

fn parse_access_list(
    raw: Option<&[AccessListItemInput]>,
) -> Result<Vec<(Address, Vec<B256>)>> {
    let Some(items) = raw else {
        return Ok(Vec::new());
    };
    let mut parsed = Vec::with_capacity(items.len());
    for item in items {
        let addr = Address::from_str(item.address.trim())
            .map_err(|e| err_msg(format!("fast_sign: invalid accessList address: {e}")))?;
        let mut keys = Vec::with_capacity(item.storage_keys.len());
        for k in &item.storage_keys {
            let key = B256::from_str(k.trim())
                .map_err(|e| err_msg(format!("fast_sign: invalid accessList storageKey: {e}")))?;
            keys.push(key);
        }
        parsed.push((addr, keys));
    }
    Ok(parsed)
}

/// Parse a 32-byte private key hex string into a `SecretKey` and immediately zeroize
/// the intermediate raw key buffer before returning.
fn parse_secret_key_zeroizing(private_key_hex: &str) -> Result<SecretKey> {
    let trimmed = private_key_hex.trim();
    let body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if body.len() != 64 {
        return Err(err_msg(
            "fast_sign: privateKeyHex must be 32 bytes (64 hex chars)",
        ));
    }
    let mut sk_bytes = [0u8; 32];
    let decode_res = hex::decode_to_slice(body, &mut sk_bytes);
    if let Err(e) = decode_res {
        zeroize_bytes(&mut sk_bytes);
        return Err(err_msg(format!("fast_sign: invalid privateKeyHex: {e}")));
    }
    let sk_res = SecretKey::from_byte_array(sk_bytes);
    zeroize_bytes(&mut sk_bytes);
    sk_res.map_err(|e| err_msg(format!("fast_sign: invalid secp256k1 secret key: {e}")))
}

/// RLP-encode a non-negative integer (`U256`) with all leading zero bytes stripped.
/// Zero encodes as the empty byte string (`0x80`).
#[inline]
fn encode_u256_canonical(val: &U256, out: &mut Vec<u8>) {
    if val.is_zero() {
        (&[][..]).encode(out);
        return;
    }
    let be = val.to_be_bytes::<32>();
    let first_nz = be.iter().position(|&b| b != 0).unwrap_or(32);
    be[first_nz..].encode(out);
}

/// RLP-encode a 32-byte big-endian unsigned integer (`r` or `s`) stripping leading zero bytes,
/// matching Ethereum Yellow Paper & `ethers.Wallet.signTransaction`.
#[inline]
fn encode_be32_int_trimmed(bytes: &[u8; 32], out: &mut Vec<u8>) {
    let first_nz = bytes.iter().position(|&b| b != 0).unwrap_or(32);
    bytes[first_nz..].encode(out);
}

fn encode_access_list(access_list: &[(Address, Vec<B256>)], out: &mut Vec<u8>) {
    if access_list.is_empty() {
        Header {
            list: true,
            payload_length: 0,
        }
        .encode(out);
        return;
    }
    let mut items_buf = Vec::new();
    for (addr, keys) in access_list {
        let mut keys_buf = Vec::with_capacity(keys.len() * 33);
        for k in keys {
            k.as_slice().encode(&mut keys_buf);
        }
        let mut keys_list = Vec::with_capacity(keys_buf.len() + 4);
        Header {
            list: true,
            payload_length: keys_buf.len(),
        }
        .encode(&mut keys_list);
        keys_list.extend_from_slice(&keys_buf);

        let item_payload_len = addr.as_slice().length() + keys_list.len();
        Header {
            list: true,
            payload_length: item_payload_len,
        }
        .encode(&mut items_buf);
        addr.as_slice().encode(&mut items_buf);
        items_buf.extend_from_slice(&keys_list);
    }
    Header {
        list: true,
        payload_length: items_buf.len(),
    }
    .encode(out);
    out.extend_from_slice(&items_buf);
}

fn encode_eip1559_common_fields(
    chain_id: &U256,
    nonce: &U256,
    max_priority_fee_per_gas: &U256,
    max_fee_per_gas: &U256,
    gas_limit: &U256,
    to: Option<Address>,
    value: &U256,
    data: &[u8],
    access_list: &[(Address, Vec<B256>)],
    payload: &mut Vec<u8>,
) {
    encode_u256_canonical(chain_id, payload);
    encode_u256_canonical(nonce, payload);
    encode_u256_canonical(max_priority_fee_per_gas, payload);
    encode_u256_canonical(max_fee_per_gas, payload);
    encode_u256_canonical(gas_limit, payload);
    match to {
        Some(addr) => addr.as_slice().encode(payload),
        None => (&[][..]).encode(payload),
    }
    encode_u256_canonical(value, payload);
    data.encode(payload);
    encode_access_list(access_list, payload);
}

fn sign_eip1559_core(
    secp: &Secp256k1<SignOnly>,
    sk: &SecretKey,
    chain_id: &U256,
    nonce: &U256,
    max_priority_fee_per_gas: &U256,
    max_fee_per_gas: &U256,
    gas_limit: &U256,
    to: Option<Address>,
    value: &U256,
    data: &[u8],
    access_list: &[(Address, Vec<B256>)],
) -> Result<FastSignEip1559TypedOutput> {
    // Build EIP-1559 unsigned fields payload once and reuse for signed payload.
    let mut fields = Vec::with_capacity(128 + data.len());
    encode_eip1559_common_fields(
        chain_id,
        nonce,
        max_priority_fee_per_gas,
        max_fee_per_gas,
        gas_limit,
        to,
        value,
        data,
        access_list,
        &mut fields,
    );

    let mut unsigned_tx = Vec::with_capacity(1 + 5 + fields.len());
    unsigned_tx.push(0x02u8);
    Header {
        list: true,
        payload_length: fields.len(),
    }
    .encode(&mut unsigned_tx);
    unsigned_tx.extend_from_slice(&fields);

    let sighash = keccak256(&unsigned_tx);
    let sig = secp.sign_ecdsa_recoverable(Message::from_digest(sighash.0), sk);

    let (recid, compact) = sig.serialize_compact();
    let y_parity_i32: i32 = recid.into();
    if y_parity_i32 != 0 && y_parity_i32 != 1 {
        return Err(err_msg(format!(
            "fast_sign: unexpected recovery id {y_parity_i32}"
        )));
    }
    let y_parity = y_parity_i32 as u8;

    let mut r_bytes = [0u8; 32];
    let mut s_bytes = [0u8; 32];
    r_bytes.copy_from_slice(&compact[0..32]);
    s_bytes.copy_from_slice(&compact[32..64]);

    // Defensive EIP-2 canonical low-S check (libsecp256k1 always normalizes to low-S).
    let s_val = U256::from_be_bytes(s_bytes);
    if s_val.is_zero() || s_val > SECP256K1_HALF_ORDER {
        return Err(err_msg("fast_sign: non-canonical high-S ECDSA signature"));
    }

    y_parity.encode(&mut fields);
    encode_be32_int_trimmed(&r_bytes, &mut fields);
    encode_be32_int_trimmed(&s_bytes, &mut fields);

    let mut signed_tx = Vec::with_capacity(1 + 5 + fields.len());
    signed_tx.push(0x02u8);
    Header {
        list: true,
        payload_length: fields.len(),
    }
    .encode(&mut signed_tx);
    signed_tx.extend_from_slice(&fields);

    let tx_hash = keccak256(&signed_tx);
    Ok(FastSignEip1559TypedOutput {
        raw_tx: signed_tx,
        tx_hash,
        y_parity,
        r: r_bytes,
        s: s_bytes,
    })
}

/// Signs an EIP-1559 transaction using native typed inputs and a pre-parsed [`CachedSigner`],
/// producing RLP, `tx_hash`, and `(r, s, v)` 100% byte-for-byte identical to
/// [`fast_sign_eip1559_tx_impl`] without per-tx string formatting or hex parsing.
pub fn fast_sign_eip1559_tx_typed(
    signer: &CachedSigner,
    chain_id: u64,
    nonce: u64,
    max_priority_fee_per_gas: U256,
    max_fee_per_gas: U256,
    gas_limit: u64,
    to: Option<Address>,
    value: U256,
    data: &[u8],
    access_list: &[(Address, Vec<B256>)],
) -> Result<FastSignEip1559TypedOutput> {
    let chain_id_u256 = U256::from(chain_id);
    let nonce_u256 = U256::from(nonce);
    let gas_limit_u256 = U256::from(gas_limit);
    sign_eip1559_core(
        &signer.secp,
        &signer.secret_key,
        &chain_id_u256,
        &nonce_u256,
        &max_priority_fee_per_gas,
        &max_fee_per_gas,
        &gas_limit_u256,
        to,
        &value,
        data,
        access_list,
    )
}

pub fn fast_sign_eip1559_tx_impl(input: FastSignEip1559Input) -> Result<FastSignEip1559Output> {
    let chain_id = parse_u256_dec_or_hex(&input.chain_id, "chainId")?;
    let nonce = parse_u256_dec_or_hex(&input.nonce, "nonce")?;
    let max_priority_fee_per_gas =
        parse_u256_dec_or_hex(&input.max_priority_fee_per_gas, "maxPriorityFeePerGas")?;
    let max_fee_per_gas = parse_u256_dec_or_hex(&input.max_fee_per_gas, "maxFeePerGas")?;
    let gas_limit = parse_u256_dec_or_hex(&input.gas_limit, "gasLimit")?;
    let to = parse_optional_to(&input.to)?;
    let value = parse_u256_dec_or_hex(&input.value, "value")?;
    let data = parse_hex_bytes(&input.data_hex, "dataHex")?;
    let access_list = parse_access_list(input.access_list.as_deref())?;

    let mut sk = parse_secret_key_zeroizing(&input.private_key_hex)?;
    let res = sign_eip1559_core(
        secp_signing_ctx(),
        &sk,
        &chain_id,
        &nonce,
        &max_priority_fee_per_gas,
        &max_fee_per_gas,
        &gas_limit,
        to,
        &value,
        &data,
        &access_list,
    );
    sk.non_secure_erase();
    Ok(res?.to_hex_output())
}

fn sign_flashbots_sig_bytes_core(
    secp: &Secp256k1<SignOnly>,
    sk: &SecretKey,
    body_utf8: &str,
) -> Result<[u8; 65]> {
    let body_hash = keccak256(body_utf8.as_bytes());
    let mut body_hash_hex = [0u8; 66];
    body_hash_hex[0] = b'0';
    body_hash_hex[1] = b'x';
    hex::encode_to_slice(body_hash.as_slice(), &mut body_hash_hex[2..])
        .map_err(|e| err_msg(format!("fast_sign: hex encode failed: {e}")))?;

    let mut prefixed = [0u8; 28 + 66];
    prefixed[..28].copy_from_slice(EIP191_PREFIX_66);
    prefixed[28..].copy_from_slice(&body_hash_hex);
    let digest = keccak256(prefixed);

    let sig = secp.sign_ecdsa_recoverable(Message::from_digest(digest.0), sk);

    let (recid, compact) = sig.serialize_compact();
    let recid_i32: i32 = recid.into();
    if recid_i32 != 0 && recid_i32 != 1 {
        return Err(err_msg(format!(
            "fast_sign: unexpected recovery id {recid_i32}"
        )));
    }
    let s_val = U256::from_be_slice(&compact[32..64]);
    if s_val.is_zero() || s_val > SECP256K1_HALF_ORDER {
        return Err(err_msg("fast_sign: non-canonical high-S ECDSA signature"));
    }

    let mut out65 = [0u8; 65];
    out65[0..64].copy_from_slice(&compact);
    out65[64] = 27u8 + (recid_i32 as u8);
    Ok(out65)
}

/// Compute Flashbots `X-Flashbots-Signature` 65-byte hex signature matching
/// `await wallet.signMessage(ethers.id(body))` byte-for-byte.
///
/// NOTE: `ethers.id(body)` is the 66-char UTF-8 string `"0x" + 64 lowercase hex chars`.
/// In ethers v6, `wallet.signMessage(string)` hashes the UTF-8 bytes of that 66-char string
/// with EIP-191 prefix `"\x19Ethereum Signed Message:\n66"`.
pub fn fast_sign_flashbots_header_impl(
    private_key_hex: String,
    body_utf8: String,
) -> Result<String> {
    let mut sk = parse_secret_key_zeroizing(&private_key_hex)?;
    let out65 = sign_flashbots_sig_bytes_core(secp_signing_ctx(), &sk, &body_utf8);
    sk.non_secure_erase();
    Ok(format!("0x{}", hex::encode(out65?)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_PK: &str = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn eip1559_matches_ethers_v6_byte_for_byte() {
        let out = fast_sign_eip1559_tx_impl(FastSignEip1559Input {
            private_key_hex: TEST_PK.into(),
            chain_id: "1".into(),
            nonce: "7".into(),
            max_priority_fee_per_gas: "1500000000".into(),
            max_fee_per_gas: "30000000000".into(),
            gas_limit: "250000".into(),
            to: "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe".into(),
            value: "0".into(),
            data_hex: "0xdeadbeef".into(),
            access_list: Some(vec![]),
        })
        .unwrap();

        assert_eq!(
            out.signed_tx_hex,
            "0x02f87001078459682f008506fc23ac008303d090944af9495c4ac24c5cd3b0c90611550a1996415bce8084deadbeefc080a0d0781dc6b997f403f85a5eb7895484aae3054e60e164552670f71616aeff1b32a010ddb3618892174a036855d0301beaaddee40bb221ae26b7b8b93ae311013401"
        );
        assert_eq!(
            out.tx_hash_hex,
            "0xf0d416d9296ba10f5f83e99cb76a1cfb249be51b07619d1bdb3ce13b17d5f1fa"
        );

        // Hex-formatted numeric fields must produce identical deterministic output.
        let out_hex = fast_sign_eip1559_tx_impl(FastSignEip1559Input {
            private_key_hex: TEST_PK.into(),
            chain_id: "0x1".into(),
            nonce: "0x7".into(),
            max_priority_fee_per_gas: "0x59682f00".into(),
            max_fee_per_gas: "0x6fc23ac00".into(),
            gas_limit: "0x3d090".into(),
            to: "0x4af9495c4ac24c5cd3b0c90611550a1996415bce".into(),
            value: "0x0".into(),
            data_hex: "0xdeadbeef".into(),
            access_list: None,
        })
        .unwrap();
        assert_eq!(out_hex, out);
    }

    #[test]
    fn flashbots_header_matches_ethers_v6_byte_for_byte() {
        let body = r#"{"jsonrpc":"2.0","method":"eth_sendBundle"}"#.to_string();
        let sig = fast_sign_flashbots_header_impl(TEST_PK.into(), body.clone()).unwrap();
        assert_eq!(
            sig,
            "0xe3ab3c912f663c0286dda850afcdfa9d6c4710b33739c230a40e09a010323fc01347baa9f1ac95fa591406e9dfefe35f40d36b07db57e1d79a53a743d2dbdf541c"
        );
        // Deterministic RFC 6979: signing twice produces identical output.
        let sig2 = fast_sign_flashbots_header_impl(TEST_PK.into(), body).unwrap();
        assert_eq!(sig, sig2);
    }

    #[test]
    fn rlp_strips_leading_zero_bytes_from_r_and_s() {
        let mut zero_prefixed = [0u8; 32];
        zero_prefixed[1] = 0xab;
        zero_prefixed[31] = 0xcd;
        let mut out = Vec::new();
        encode_be32_int_trimmed(&zero_prefixed, &mut out);
        // 31 non-zero bytes => RLP string prefix 0x80 + 31 = 0x9f, followed by 31 bytes (NO leading 0x00!)
        assert_eq!(out.len(), 32);
        assert_eq!(out[0], 0x9f);
        assert_eq!(out[1], 0xab);
        assert_eq!(out[31], 0xcd);

        // Single byte < 0x80 encodes directly as itself.
        let mut small = [0u8; 32];
        small[31] = 0x42;
        let mut out_small = Vec::new();
        encode_be32_int_trimmed(&small, &mut out_small);
        assert_eq!(out_small, vec![0x42]);

        // Zero encodes as 0x80.
        let mut out_zero = Vec::new();
        encode_be32_int_trimmed(&[0u8; 32], &mut out_zero);
        assert_eq!(out_zero, vec![0x80]);
    }

    #[test]
    fn eip1559_signs_with_low_s_and_strips_leading_zeros_across_nonces() {
        let mut saw_short_r_or_s = false;
        // Sweep 600 nonces (~90% probability of hitting a leading-zero byte in r or s).
        for nonce in 0u64..600 {
            let out = fast_sign_eip1559_tx_impl(FastSignEip1559Input {
                private_key_hex: TEST_PK.into(),
                chain_id: "1".into(),
                nonce: nonce.to_string(),
                max_priority_fee_per_gas: "1000000000".into(),
                max_fee_per_gas: "2000000000".into(),
                gas_limit: "21000".into(),
                to: "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe".into(),
                value: "1".into(),
                data_hex: "0x".into(),
                access_list: None,
            })
            .unwrap();
            let raw = hex::decode(&out.signed_tx_hex[2..]).unwrap();
            assert_eq!(raw[0], 0x02);
            // Parse outer RLP list payload tail: no 0xa0 0x00 (unstripped 32-byte int with leading zero)
            // Find `r` and `s` at the end by decoding the list items.
            let mut slice = &raw[1..];
            let list_hdr = Header::decode(&mut slice).unwrap();
            assert!(list_hdr.list);
            let mut items: Vec<Vec<u8>> = Vec::new();
            while !slice.is_empty() {
                let item_hdr = Header::decode(&mut slice).unwrap();
                let item = slice[..item_hdr.payload_length].to_vec();
                slice = &slice[item_hdr.payload_length..];
                items.push(item);
            }
            assert_eq!(items.len(), 12);
            let r = &items[10];
            let s = &items[11];
            assert!(!r.is_empty() && r[0] != 0, "r must strip leading zeros");
            assert!(!s.is_empty() && s[0] != 0, "s must strip leading zeros");
            assert!(r.len() <= 32 && s.len() <= 32);
            let s_u256 = U256::from_be_slice(s);
            assert!(s_u256 <= SECP256K1_HALF_ORDER, "s must be canonical low-S");
            if r.len() < 32 || s.len() < 32 {
                saw_short_r_or_s = true;
            }
        }
        assert!(
            saw_short_r_or_s,
            "expected at least one leading-zero-stripped r or s across 600 nonces"
        );
    }

    #[test]
    fn rejects_invalid_private_key() {
        assert!(fast_sign_flashbots_header_impl("0x1234".into(), "hi".into()).is_err());
        assert!(fast_sign_flashbots_header_impl(format!("0x{}", "00".repeat(32)), "hi".into()).is_err());
        assert!(CachedSigner::from_private_key_hex("0x1234").is_err());
        assert!(CachedSigner::from_private_key_hex(&format!("0x{}", "00".repeat(32))).is_err());
    }

    #[test]
    fn cached_signer_typed_eip1559_matches_string_api_and_ethers_v6_golden_byte_for_byte() {
        let signer = CachedSigner::from_private_key_hex(TEST_PK).unwrap();
        let expected_addr = derive_signer_address(TEST_PK).unwrap();
        assert_eq!(signer.address(), expected_addr);
        assert_eq!(signer.address_eip55(), expected_addr.to_checksum(None));
        // Debug representation must never leak raw private key hex.
        let dbg = format!("{signer:?}");
        assert!(dbg.contains(signer.address_eip55()));
        assert!(!dbg.contains("0123456789abcdef"));

        let to_addr = Address::from_str("0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe").unwrap();
        let typed = fast_sign_eip1559_tx_typed(
            &signer,
            1,
            7,
            U256::from(1_500_000_000u64),
            U256::from(30_000_000_000u64),
            250_000,
            Some(to_addr),
            U256::ZERO,
            &[0xde, 0xad, 0xbe, 0xef],
            &[],
        )
        .unwrap();
        let hex_out = typed.to_hex_output();
        assert_eq!(
            hex_out.signed_tx_hex,
            "0x02f87001078459682f008506fc23ac008303d090944af9495c4ac24c5cd3b0c90611550a1996415bce8084deadbeefc080a0d0781dc6b997f403f85a5eb7895484aae3054e60e164552670f71616aeff1b32a010ddb3618892174a036855d0301beaaddee40bb221ae26b7b8b93ae311013401"
        );
        assert_eq!(
            hex_out.tx_hash_hex,
            "0xf0d416d9296ba10f5f83e99cb76a1cfb249be51b07619d1bdb3ce13b17d5f1fa"
        );
        assert_eq!(typed.y_parity, 0);
        assert_eq!(
            hex::encode(typed.r),
            "d0781dc6b997f403f85a5eb7895484aae3054e60e164552670f71616aeff1b32"
        );
        assert_eq!(
            hex::encode(typed.s),
            "10ddb3618892174a036855d0301beaaddee40bb221ae26b7b8b93ae311013401"
        );

        // Contract creation (`to = None`), non-zero value, and non-empty access list.
        let al_addr = Address::repeat_byte(0xab);
        let al_slot = B256::repeat_byte(0xcd);
        let typed_al = fast_sign_eip1559_tx_typed(
            &signer,
            1,
            42,
            U256::from(2_000_000_000u64),
            U256::from(45_000_000_000u64),
            500_000,
            None,
            U256::from(123_456_789u64),
            &[0x60, 0x00, 0x60, 0x00],
            &[(al_addr, vec![al_slot])],
        )
        .unwrap();
        let str_al = fast_sign_eip1559_tx_impl(FastSignEip1559Input {
            private_key_hex: TEST_PK.into(),
            chain_id: "1".into(),
            nonce: "42".into(),
            max_priority_fee_per_gas: "2000000000".into(),
            max_fee_per_gas: "45000000000".into(),
            gas_limit: "500000".into(),
            to: "".into(),
            value: "123456789".into(),
            data_hex: "0x60006000".into(),
            access_list: Some(vec![AccessListItemInput {
                address: format!("{al_addr:#x}"),
                storage_keys: vec![format!("{al_slot:#x}")],
            }]),
        })
        .unwrap();
        assert_eq!(typed_al.to_hex_output(), str_al);

        // Sweep 600 nonces confirming 100% byte-for-byte parity (including stripped leading-zero r/s).
        for nonce in 0u64..600 {
            let typed_n = fast_sign_eip1559_tx_typed(
                &signer,
                1,
                nonce,
                U256::from(1_000_000_000u64),
                U256::from(2_000_000_000u64),
                21_000,
                Some(to_addr),
                U256::from(1u64),
                &[],
                &[],
            )
            .unwrap();
            let str_n = fast_sign_eip1559_tx_impl(FastSignEip1559Input {
                private_key_hex: TEST_PK.into(),
                chain_id: "1".into(),
                nonce: nonce.to_string(),
                max_priority_fee_per_gas: "1000000000".into(),
                max_fee_per_gas: "2000000000".into(),
                gas_limit: "21000".into(),
                to: "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe".into(),
                value: "1".into(),
                data_hex: "0x".into(),
                access_list: None,
            })
            .unwrap();
            assert_eq!(typed_n.to_hex_output(), str_n);
            assert!(typed_n.y_parity <= 1);
            let s_u256 = U256::from_be_bytes(typed_n.s);
            assert!(!s_u256.is_zero() && s_u256 <= SECP256K1_HALF_ORDER);
        }
    }

    #[test]
    fn cached_signer_flashbots_header_matches_string_api_and_ethers_v6_golden_byte_for_byte() {
        let signer = CachedSigner::from_private_key_hex(TEST_PK).unwrap();
        let bodies = [
            r#"{"jsonrpc":"2.0","method":"eth_sendBundle"}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"eth_cancelBundle","params":[{"replacementUuid":"abc"}]}"#,
            "",
            r#"{"unicode":"αβγ-🚀"}"#,
        ];
        for body in bodies {
            let cached = fast_sign_flashbots_auth_header_cached(&signer, body).unwrap();
            let legacy = fast_sign_flashbots_auth_header_value(TEST_PK, body).unwrap();
            assert_eq!(cached, legacy, "body={body}");
        }
        // Check exact ethers v6 golden signature suffix on body[0].
        let golden = fast_sign_flashbots_auth_header_cached(&signer, bodies[0]).unwrap();
        assert!(golden.ends_with(
            ":0xe3ab3c912f663c0286dda850afcdfa9d6c4710b33739c230a40e09a010323fc01347baa9f1ac95fa591406e9dfefe35f40d36b07db57e1d79a53a743d2dbdf541c"
        ));
    }
}
