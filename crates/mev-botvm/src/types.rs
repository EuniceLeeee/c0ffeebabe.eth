//! Shared plan tree, adapter descriptor, and runtime execution types.
//! Ports `listener/src/types.ts`, `listener/src/shared/types/plan.ts`, and
//! `listener/src/adapters/adapter-descriptors.ts`.

#![forbid(unsafe_code)]

use indexmap::IndexMap;
use num_bigint::BigInt;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BribePaymentMode {
    GasPriorityFee,
    CoinbaseTransfer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdapterEdgeKind {
    Swap,
    Protocol,
    Credit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionAssetKind {
    Erc20,
    Native,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionAssets {
    pub input: ExecutionAssetKind,
    pub output: ExecutionAssetKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NativeSides {
    pub input: bool,
    pub output: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterDescriptor {
    pub adapter_id: String,
    pub lineage: String,
    pub edge_kind: Option<AdapterEdgeKind>,
    pub action: String,
    pub can_send_value: bool,
    pub leaves_standing_position_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolvedParam {
    String(String),
    BigInt(BigInt),
    Bool(bool),
    Number(i64),
    Bytes(Vec<u8>),
    Strings(Vec<String>),
    BigInts(Vec<BigInt>),
}

impl ResolvedParam {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_bigint(&self) -> Option<&BigInt> {
        match self {
            Self::BigInt(b) => Some(b),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_strings(&self) -> Option<&[String]> {
        match self {
            Self::Strings(v) => Some(v.as_slice()),
            _ => None,
        }
    }

    pub fn as_bigints(&self) -> Option<&[BigInt]> {
        match self {
            Self::BigInts(v) => Some(v.as_slice()),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedPlanNode {
    pub adapter_id: String,
    pub target: String,
    pub token_in: String,
    pub token_out: String,
    pub amount: BigInt,
    pub params: IndexMap<String, ResolvedParam>,
    pub children: Vec<ResolvedPlanNode>,
}

impl ResolvedPlanNode {
    pub fn leaf(
        adapter_id: impl Into<String>,
        target: impl Into<String>,
        token_in: impl Into<String>,
        token_out: impl Into<String>,
        amount: BigInt,
        params: IndexMap<String, ResolvedParam>,
    ) -> Self {
        Self {
            adapter_id: adapter_id.into(),
            target: target.into(),
            token_in: token_in.into(),
            token_out: token_out.into(),
            amount,
            params,
            children: Vec::new(),
        }
    }

    pub fn get_str(&self, key: &str) -> Option<&str> {
        self.params.get(key).and_then(ResolvedParam::as_str)
    }

    pub fn get_bigint(&self, key: &str) -> Option<&BigInt> {
        self.params.get(key).and_then(ResolvedParam::as_bigint)
    }

    pub fn get_bool(&self, key: &str) -> Option<bool> {
        self.params.get(key).and_then(ResolvedParam::as_bool)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedPlan {
    pub root: ResolvedPlanNode,
    pub net_profit: BigInt,
    pub profit_token: String,
    pub flash_amount: BigInt,
    pub template_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanFragment {
    pub nodes: Vec<ResolvedPlanNode>,
}
