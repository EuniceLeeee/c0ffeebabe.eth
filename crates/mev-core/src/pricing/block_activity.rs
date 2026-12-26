//! Zero-JSON strongly-typed EIP-7702 & Prague/Osaka block activity coverage kernel
//! (`shared/state/ethereum-block-activity.ts`).

#![forbid(unsafe_code)]

use std::collections::BTreeSet;

use alloy_primitives::{Address, B256, Bytes, U256, address, b256, keccak256};
use alloy_rlp::Encodable;
use secp256k1::ecdsa::{RecoverableSignature, RecoveryId};
use secp256k1::{Message, Secp256k1};

pub const MAINNET_CHAIN_ID: u64 = 1;
pub const PRAGUE_TIME_SEC: u64 = 1_746_612_311;
pub const OSAKA_TIME_SEC: u64 = 1_764_798_551;

pub const EMPTY_UNCLES_HASH: B256 =
    b256!("1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347");

pub const SYSTEM_ADDRESSES: [Address; 5] = [
    address!("fffffffffffffffffffffffffffffffffffffffe"),
    address!("000f3df6d732807ef1319fb7b8bb8522d0beac02"),
    address!("0000f90827f1c53a10cb7a02335b175320002935"),
    address!("00000961ef480eb55e80d19ad83579a64c007002"),
    address!("0000bbddc7ce488642fb579f8b00f3a590007251"),
];

pub const OSAKA_ADDITIONAL_PRECOMPILE: Address =
    address!("0000000000000000000000000000000000000100");

pub const SECP256K1_ORDER: U256 = U256::from_be_bytes([
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe,
    0xba, 0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b, 0xbf, 0xd2, 0x5e, 0x8c, 0xd0, 0x36, 0x41, 0x41,
]);

pub const SECP256K1_HALF_ORDER: U256 = U256::from_be_bytes([
    0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0x5d, 0x57, 0x6e, 0x73, 0x57, 0xa4, 0x50, 0x1d, 0xdf, 0xe9, 0x2f, 0x46, 0x68, 0x1b, 0x20, 0xa0,
]);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypedEip7702Authorization {
    pub chain_id: U256,
    pub address: Address,
    pub nonce: u64,
    pub y_parity: u8,
    pub r: U256,
    pub s: U256,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypedBlockTransaction {
    pub hash: B256,
    pub tx_type: u8,
    pub block_hash: B256,
    pub block_number: u64,
    pub block_timestamp: Option<u64>,
    pub transaction_index: u64,
    pub to: Option<Address>,
    pub chain_id: Option<U256>,
    pub y_parity: Option<u8>,
    pub has_access_list: bool,
    pub has_eip1559_fees: bool,
    pub has_blob_fields: bool,
    pub blob_versioned_hashes: Option<Vec<B256>>,
    pub authorization_list: Option<Vec<TypedEip7702Authorization>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypedEthereumBlockEnvelope {
    pub hash: B256,
    pub number: u64,
    pub timestamp: u64,
    pub miner: Address,
    pub difficulty_is_zero: bool,
    pub nonce_is_zero_8b: bool,
    pub sha3_uncles: B256,
    pub uncles_empty: bool,
    pub logs_bloom_valid: bool,
    pub extra_data: Bytes,
    pub gas_limit: u64,
    pub gas_used: u64,
    pub transactions: Vec<TypedBlockTransaction>,
    pub withdrawal_addresses: Vec<Address>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EthereumBlockActivity {
    pub transaction_hashes: Vec<B256>,
    pub passive_touched_addresses: Vec<Address>,
}

/// Computes EIP-7702 authorization signing hash: `keccak256(0x05 || rlp([chainId, address, nonce]))`.
pub fn eip7702_authorization_sighash(chain_id: U256, address: Address, nonce: u64) -> B256 {
    let cid_be = chain_id.to_be_bytes::<32>();
    let cid_min: &[u8] = &cid_be[cid_be.iter().position(|&b| b != 0).unwrap_or(32)..];
    let addr_bytes: &[u8] = address.as_slice();
    let payload_len = cid_min.length() + addr_bytes.length() + nonce.length();
    let header = alloy_rlp::Header {
        list: true,
        payload_length: payload_len,
    };
    let mut buf = Vec::with_capacity(1 + header.length() + payload_len);
    buf.push(0x05);
    header.encode(&mut buf);
    cid_min.encode(&mut buf);
    addr_bytes.encode(&mut buf);
    nonce.encode(&mut buf);
    keccak256(&buf)
}

/// Recovers EIP-7702 authority address; returns `None` for valid-envelope no-op signatures.
pub fn recover_eip7702_authority(auth: &TypedEip7702Authorization) -> Option<Address> {
    if auth.y_parity > 1
        || auth.r.is_zero()
        || auth.r >= SECP256K1_ORDER
        || auth.s.is_zero()
        || auth.s > SECP256K1_HALF_ORDER
    {
        return None;
    }
    let sighash = eip7702_authorization_sighash(auth.chain_id, auth.address, auth.nonce);
    let rec_id = RecoveryId::try_from(i32::from(auth.y_parity)).ok()?;
    let mut sig_bytes = [0u8; 64];
    sig_bytes[..32].copy_from_slice(&auth.r.to_be_bytes::<32>());
    sig_bytes[32..].copy_from_slice(&auth.s.to_be_bytes::<32>());
    let rec_sig = RecoverableSignature::from_compact(&sig_bytes, rec_id).ok()?;
    let pubkey = Secp256k1::verification_only()
        .recover_ecdsa(Message::from_digest(sighash.0), &rec_sig)
        .ok()?;
    let hash = keccak256(&pubkey.serialize_uncompressed()[1..]);
    Some(Address::from_slice(&hash[12..]))
}

fn validate_tx(tx: &TypedBlockTransaction, block: &TypedEthereumBlockEnvelope, idx: usize) -> bool {
    let one = U256::from(1u64);
    if tx.tx_type > 4
        || tx.block_hash != block.hash
        || tx.block_number != block.number
        || tx.transaction_index != idx as u64
        || tx.block_timestamp.is_some_and(|bt| bt != block.timestamp)
        || tx.y_parity.is_some_and(|yp| yp > 1)
    {
        return false;
    }
    if tx.tx_type == 0 {
        if tx.chain_id.is_some_and(|c| !c.is_zero() && c != one) || tx.has_access_list {
            return false;
        }
    } else if tx.chain_id != Some(one) || !tx.has_access_list {
        return false;
    }
    if (tx.tx_type < 2) == tx.has_eip1559_fees {
        return false;
    }
    if tx.tx_type == 4 {
        if tx.to.is_none() || tx.authorization_list.as_ref().is_none_or(Vec::is_empty) {
            return false;
        }
    } else if tx.authorization_list.is_some() {
        return false;
    }
    if tx.tx_type != 3 {
        return !tx.has_blob_fields;
    }
    tx.to.is_some()
        && tx.has_blob_fields
        && tx
            .blob_versioned_hashes
            .as_ref()
            .is_some_and(|hs| !hs.is_empty() && hs.iter().all(|h| h.0[0] == 0x01))
}

pub fn ethereum_block_activity_coverage(
    chain_id: U256,
    block: &TypedEthereumBlockEnvelope,
) -> Option<EthereumBlockActivity> {
    if chain_id != U256::from(MAINNET_CHAIN_ID)
        || block.timestamp < PRAGUE_TIME_SEC
        || block.gas_limit == 0
        || block.gas_used > block.gas_limit
        || !block.difficulty_is_zero
        || !block.nonce_is_zero_8b
        || block.sha3_uncles != EMPTY_UNCLES_HASH
        || !block.uncles_empty
        || !block.logs_bloom_valid
        || block.extra_data.len() > 32
    {
        return None;
    }
    let mut passive: BTreeSet<Address> = SYSTEM_ADDRESSES.into_iter().collect();
    for i in 1u8..=0x11u8 {
        let mut raw = [0u8; 20];
        raw[19] = i;
        passive.insert(Address::from(raw));
    }
    passive.insert(block.miner);
    if block.timestamp >= OSAKA_TIME_SEC {
        passive.insert(OSAKA_ADDITIONAL_PRECOMPILE);
    }
    let mut transaction_hashes = Vec::with_capacity(block.transactions.len());
    let mut seen = BTreeSet::new();
    for (idx, tx) in block.transactions.iter().enumerate() {
        if !validate_tx(tx, block, idx) || !seen.insert(tx.hash) {
            return None;
        }
        if let Some(auths) = &tx.authorization_list {
            for auth in auths {
                if let Some(authority) = recover_eip7702_authority(auth) {
                    passive.insert(authority);
                }
            }
        }
        transaction_hashes.push(tx.hash);
    }
    passive.extend(block.withdrawal_addresses.iter().copied());
    Some(EthereumBlockActivity {
        transaction_hashes,
        passive_touched_addresses: passive.into_iter().collect(),
    })
}
