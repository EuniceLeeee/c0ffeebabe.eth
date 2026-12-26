//! Wave R1 177-family declarative selector VM crate (`mev-selector-vm`).
//!
//! Uses `alloy-dyn-abi` + `alloy-json-abi` to replace `ethers.Interface` dynamic ABI parsing
//! and encoding across all 177 declarative JSON families (`venues/selector-native/*`).

#![forbid(unsafe_code)]

use alloy_dyn_abi::{DynSolValue, FunctionExt, JsonAbiExt};
use alloy_json_abi::{Function, JsonAbi};
use alloy_primitives::Bytes;
use indexmap::IndexMap;
use mev_contracts::EntryMode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub mod definition {
    //! Wave R1 placeholder for `selector-native-definition.ts` & `adapter-request-program.ts`.
    use super::*;

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct SelectorFamilyDescriptor {
        pub family_id: String,
        pub semantic_digest: String,
        pub program_hash: String,
    }

    /// Deterministic insertion-ordered registry keyed by family ID (`indexmap`) + SHA-256 fingerprint (`sha2`).
    #[derive(Debug, Clone, Default)]
    pub struct SelectorFamilyRegistry {
        pub entry_mode: Option<EntryMode>,
        pub families: IndexMap<String, SelectorFamilyDescriptor>,
    }

    impl SelectorFamilyRegistry {
        pub fn compute_fingerprint_sha256(&self) -> String {
            let mut hasher = Sha256::new();
            for (k, v) in &self.families {
                hasher.update(k.as_bytes());
                hasher.update(b":");
                hasher.update(v.semantic_digest.as_bytes());
                hasher.update(b"\n");
            }
            format!("0x{:x}", hasher.finalize())
        }
    }
}

pub mod execution {
    //! Wave R1 placeholder for `declarative-execution.ts` backed by `alloy-dyn-abi` + `alloy-json-abi`.
    use super::*;

    /// Parses a JSON ABI fragment and encodes a function call dynamically using `alloy-dyn-abi`.
    pub fn encode_dynamic_call(
        abi_json: &str,
        function_name: &str,
        args: &[DynSolValue],
    ) -> Result<Bytes, String> {
        let abi: JsonAbi =
            serde_json::from_str(abi_json).map_err(|e| format!("invalid json abi: {e}"))?;
        let func: &Function = abi
            .function(function_name)
            .and_then(|list| list.first())
            .ok_or_else(|| format!("function not found in abi: {function_name}"))?;
        let encoded = func
            .abi_encode_input(args)
            .map_err(|e| format!("abi_encode_input failed: {e}"))?;
        Ok(Bytes::from(encoded))
    }

    /// Decodes a function's ABI-encoded output dynamically using `alloy-dyn-abi`.
    pub fn decode_dynamic_output(
        abi_json: &str,
        function_name: &str,
        raw_output: &[u8],
    ) -> Result<Vec<DynSolValue>, String> {
        let abi: JsonAbi =
            serde_json::from_str(abi_json).map_err(|e| format!("invalid json abi: {e}"))?;
        let func: &Function = abi
            .function(function_name)
            .and_then(|list| list.first())
            .ok_or_else(|| format!("function not found in abi: {function_name}"))?;
        func.abi_decode_output(raw_output)
            .map_err(|e| format!("abi_decode_output failed: {e}"))
    }
}

pub mod folding {
    //! Wave R1 placeholder for `call-tree-pool-folding.ts`.
    #[derive(Debug, Clone, Default, PartialEq, Eq)]
    pub struct FoldedPoolTransferSummary {
        pub folded_legs: usize,
    }
}

pub mod identity {
    //! Wave R1 placeholder for `identity.ts` (`l1FamilyFingerprint` parity).
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct L1FamilyFingerprint {
        pub fingerprint: String,
        pub family_count: usize,
    }
}

#[cfg(test)]
mod tests {
    use super::execution::{decode_dynamic_output, encode_dynamic_call};
    use alloy_dyn_abi::{DynSolValue, JsonAbiExt};
    use alloy_json_abi::JsonAbi;
    use alloy_primitives::{Address, U256};

    #[test]
    fn alloy_dyn_abi_and_json_abi_smoke_encode_and_decode() {
        let erc20_abi = r#"[
            {
                "type": "function",
                "name": "transfer",
                "inputs": [
                    { "name": "to", "type": "address" },
                    { "name": "amount", "type": "uint256" }
                ],
                "outputs": [
                    { "name": "ok", "type": "bool" }
                ],
                "stateMutability": "nonpayable"
            }
        ]"#;

        let recipient = Address::repeat_byte(0x42);
        let amount = U256::from(1_234_567_890u64);
        let calldata = encode_dynamic_call(
            erc20_abi,
            "transfer",
            &[
                DynSolValue::Address(recipient),
                DynSolValue::Uint(amount, 256),
            ],
        )
        .expect("dynamic encode should succeed");

        // Standard ERC-20 transfer(address,uint256) selector = 0xa9059cbb + 64 bytes args.
        assert_eq!(calldata.len(), 68);
        assert_eq!(&calldata[..4], &[0xa9, 0x05, 0x9c, 0xbb]);

        // Decode input roundtrip via JsonAbiExt + decode boolean output word.
        let abi: JsonAbi = serde_json::from_str(erc20_abi).expect("parse abi");
        let func = abi.function("transfer").and_then(|v| v.first()).unwrap();
        let decoded_in = func.abi_decode_input(&calldata[4..]).expect("decode input");
        assert_eq!(
            decoded_in,
            vec![
                DynSolValue::Address(recipient),
                DynSolValue::Uint(amount, 256)
            ]
        );

        let mut true_word = [0u8; 32];
        true_word[31] = 1;
        let decoded_out =
            decode_dynamic_output(erc20_abi, "transfer", &true_word).expect("decode output");
        assert_eq!(decoded_out, vec![DynSolValue::Bool(true)]);
    }
}
