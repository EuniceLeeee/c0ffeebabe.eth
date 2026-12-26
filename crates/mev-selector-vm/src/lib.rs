//! Wave R1 177-family declarative selector VM crate (`mev-selector-vm`).
//!
//! Uses `alloy-dyn-abi` + `alloy-json-abi` to replace `ethers.Interface` dynamic ABI parsing
//! and encoding across all 177 declarative JSON families (`venues/selector-native/*`), with
//! zero N-API glue, zero raw `SystemTime::now()`, and 5 pure deterministic core modules
//! verified 1:1 against frozen TS via `/rust-anything gate`.

#![forbid(unsafe_code)]

pub mod call_tree_folding;
pub mod canonical_identity;
pub mod declarative_execution;
pub mod declarative_values;
pub mod definition;
pub mod domains;
pub mod json_bridge;
pub mod read_flow;
pub mod request_program;
pub mod runtime;

use alloy_dyn_abi::{DynSolValue, FunctionExt, JsonAbiExt};
use alloy_json_abi::{Function, JsonAbi};
use alloy_primitives::Bytes;

pub mod execution {
    //! Dynamic JSON ABI call encoding/decoding + declarative execution compiler re-exports.
    use super::*;

    pub use crate::declarative_execution::{
        BoundRuntimeMath, CallPatch, CompiledCallSignature, DeclarativeExecutionOptions,
        DeclarativeRuntimeAmountProgram, EncodedDeclarativeCall, NativeSides,
        RuntimeAmountProgram, RuntimeCallOptions, RuntimeMathOp, SettlementCapabilities,
        assert_public_runtime_capture_name, build_declarative_execution_program,
        compiled_call_signature, declarative_input_mode, declarative_settlement_capabilities,
        declarative_static_return_words, encode_declarative_call, exec_subscript_calldata,
        execution_native_sides, is_immutable_topology_static_call, list_static_return_words,
        runtime_program_script, supports_declarative_settlement,
        validate_declarative_callback_frame, validate_declarative_deferred_definition,
        validate_declarative_quote_output,
    };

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
    //! Call-tree pool folding (`call-tree-pool-folding.ts`) re-exports & summary type.
    pub use crate::call_tree_folding::{
        CallTraceFrame, CatalogPoolStatusEntry, ConversionEdge, FamilyCallFoldingPolicy,
        FoldedWrapperEntry, OnChainDirectionalSwapLeg, ResolveCallTreeFoldingInput,
        TraceFramePath, TransactionCallTreeFolding, WinnerPoolClassification, WinnerPoolStatus,
        classify_winner_pools, extract_call_selectors_by_address_from_trace,
        extract_folded_directional_swap_legs, filter_subsumed_nested_conversion_edge_indices,
        filter_subsumed_nested_conversion_edges, resolve_transaction_call_tree_folding,
    };

    #[derive(Debug, Clone, Default, PartialEq, Eq)]
    pub struct FoldedPoolTransferSummary {
        pub folded_legs: usize,
    }
}

pub mod identity {
    //! Canonical value & L1 family fingerprint (`identity.ts` + `canonical-value.ts`).
    pub use crate::canonical_identity::{
        CanonicalVal, SelectorAbiValue, SelectorExecutionAsset, SelectorExecutionInstanceScope,
        SelectorExecutionResourceScope, SelectorExecutionRouteScope, SelectorFamilyIdentity,
        SelectorImmutableParameter, canonical_plain_json_string, compute_family_bundle_digest,
        compute_independent_program_hash_from_parts, compute_source_bundle_sha256,
        encode_canonical_json, hash_canonical, selector_execution_instance_key,
        selector_execution_resource_key, selector_execution_route_key, selector_family_identity,
    };
    pub type CanonicalValue = CanonicalVal;
    pub use crate::definition::{
        compute_family_bundle_sha256, compute_independent_program_hash_from_dir,
        compute_release_source_bundle_sha256, selector_native_program_key_from_json,
    };

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct L1FamilyFingerprint {
        pub fingerprint: String,
        pub family_count: usize,
    }

    impl L1FamilyFingerprint {
        pub fn from_release_files(
            files: &[(String, String)],
            family_count: usize,
        ) -> Result<Self, String> {
            let fingerprint = compute_release_source_bundle_sha256(files)?;
            Ok(Self {
                fingerprint,
                family_count,
            })
        }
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
