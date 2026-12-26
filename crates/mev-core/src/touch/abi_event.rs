//! Solidity event signature parsing, canonical `topic0` computation, and strict
//! canonical ABI event log validation (matching `ethers` `EventFragment` +
//! `declarative-event-codec.ts` decode/re-encode canonical round-trip).

#![forbid(unsafe_code)]

use alloy_primitives::{keccak256, B256};

use crate::ready::canonical::{
    canonicalize_param_list, find_matching_paren, normalize_elementary_abi_type,
    split_top_level_commas,
};

/// Parsed Solidity ABI type used for canonical event log validation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AbiParamType {
    Address,
    Bool,
    Uint(u16),
    Int(u16),
    FixedBytes(u8),
    Bytes,
    String,
    FixedArray(Box<AbiParamType>, usize),
    DynamicArray(Box<AbiParamType>),
    Tuple(Vec<AbiParamType>),
}

impl AbiParamType {
    /// Returns `true` if this ABI type is dynamically encoded (uses an offset word in head).
    pub fn is_dynamic(&self) -> bool {
        match self {
            Self::Address | Self::Bool | Self::Uint(_) | Self::Int(_) | Self::FixedBytes(_) => {
                false
            }
            Self::Bytes | Self::String | Self::DynamicArray(_) => true,
            Self::FixedArray(inner, len) => *len > 0 && inner.is_dynamic(),
            Self::Tuple(elems) => elems.iter().any(Self::is_dynamic),
        }
    }

    /// Head size in 32-byte words when encoded inside a tuple/event data block.
    pub fn head_words(&self) -> usize {
        if self.is_dynamic() {
            return 1;
        }
        match self {
            Self::Address | Self::Bool | Self::Uint(_) | Self::Int(_) | Self::FixedBytes(_) => 1,
            Self::FixedArray(inner, len) => inner.head_words().saturating_mul(*len),
            Self::Tuple(elems) => elems.iter().map(Self::head_words).sum(),
            Self::Bytes | Self::String | Self::DynamicArray(_) => 1,
        }
    }

    /// Parses a canonical ABI type string (e.g. `address`, `uint128`, `int24`, `bytes32`,
    /// `address[11]`, `uint256[5][5]`, `address[]`, `(address,uint24)`).
    pub fn parse(canonical: &str) -> Result<Self, String> {
        let s = canonical.trim();
        if s.is_empty() {
            return Err("empty canonical ABI type".into());
        }
        // Check trailing array suffix `[...]` outermost-first (Solidity right-to-left nesting:
        // `uint256[5][5]` is FixedArray(FixedArray(Uint(256), 5), 5)).
        if s.ends_with(']') {
            let open = s
                .rfind('[')
                .ok_or_else(|| format!("unmatched ']' in ABI type: {s}"))?;
            let inner = Self::parse(&s[..open])?;
            let dim_str = &s[open + 1..s.len() - 1];
            if dim_str.is_empty() {
                return Ok(Self::DynamicArray(Box::new(inner)));
            }
            let len = dim_str
                .parse::<usize>()
                .map_err(|_| format!("invalid fixed array length in ABI type: {s}"))?;
            return Ok(Self::FixedArray(Box::new(inner), len));
        }
        if s.starts_with('(') {
            let close = find_matching_paren(s, 0)?;
            if close != s.len() - 1 {
                return Err(format!("trailing characters after tuple ABI type: {s}"));
            }
            let inner_str = &s[1..close];
            let mut elems = Vec::new();
            if !inner_str.trim().is_empty() {
                for part in split_top_level_commas(inner_str) {
                    elems.push(Self::parse(part)?);
                }
            }
            return Ok(Self::Tuple(elems));
        }
        let norm = normalize_elementary_abi_type(s);
        match norm.as_str() {
            "address" => Ok(Self::Address),
            "bool" => Ok(Self::Bool),
            "bytes" => Ok(Self::Bytes),
            "string" => Ok(Self::String),
            other => {
                if let Some(rest) = other.strip_prefix("uint") {
                    let bits = rest
                        .parse::<u16>()
                        .map_err(|_| format!("invalid uint bit width: {other}"))?;
                    if bits == 0 || bits > 256 || !bits.is_multiple_of(8) {
                        return Err(format!("invalid uint bit width: {other}"));
                    }
                    return Ok(Self::Uint(bits));
                }
                if let Some(rest) = other.strip_prefix("int") {
                    let bits = rest
                        .parse::<u16>()
                        .map_err(|_| format!("invalid int bit width: {other}"))?;
                    if bits == 0 || bits > 256 || !bits.is_multiple_of(8) {
                        return Err(format!("invalid int bit width: {other}"));
                    }
                    return Ok(Self::Int(bits));
                }
                if let Some(rest) = other.strip_prefix("bytes") {
                    let n = rest
                        .parse::<u8>()
                        .map_err(|_| format!("invalid fixed bytes width: {other}"))?;
                    if n == 0 || n > 32 {
                        return Err(format!("invalid fixed bytes width: {other}"));
                    }
                    return Ok(Self::FixedBytes(n));
                }
                Err(format!("unsupported ABI param type: {other}"))
            }
        }
    }
}

/// Parsed Solidity event parameter.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedEventParam {
    pub name: String,
    pub indexed: bool,
    pub canonical_type: String,
    pub ty: AbiParamType,
}

/// Compiled Solidity event ABI descriptor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledEventAbi {
    pub name: String,
    pub anonymous: bool,
    pub canonical_sighash: String,
    pub full_format: String,
    pub topic0: B256,
    pub params: Vec<ParsedEventParam>,
}

impl CompiledEventAbi {
    /// Parses a Solidity event signature (e.g.
    /// `"event Swap(bytes32 indexed id,address indexed sender,int128 amount0,...)"`).
    pub fn parse(raw_sig: &str) -> Result<Self, String> {
        let trimmed = raw_sig.trim();
        let without_kw = trimmed
            .strip_prefix("event ")
            .or_else(|| trimmed.strip_prefix("event\t"))
            .unwrap_or(trimmed)
            .trim();
        let open = without_kw
            .find('(')
            .ok_or_else(|| format!("missing '(' in event signature: {raw_sig}"))?;
        let name = without_kw[..open].trim().to_string();
        if name.is_empty() {
            return Err(format!("empty event name in signature: {raw_sig}"));
        }
        let close = find_matching_paren(without_kw, open)?;
        let tail = without_kw[close + 1..].trim();
        let anonymous = tail.split_whitespace().any(|t| t == "anonymous");

        let params_raw = &without_kw[open + 1..close];
        let mut params = Vec::new();
        let mut canon_types = Vec::new();
        if !params_raw.trim().is_empty() {
            for part in split_top_level_commas(params_raw) {
                let parsed = parse_single_event_param(part)?;
                canon_types.push(parsed.canonical_type.clone());
                params.push(parsed);
            }
        }
        let canonical_sighash = format!("{name}({})", canon_types.join(","));
        let topic0 = keccak256(canonical_sighash.as_bytes());
        let full_parts: Vec<String> = params
            .iter()
            .map(|p| {
                let mut s = p.canonical_type.clone();
                if p.indexed {
                    s.push_str(" indexed");
                }
                if !p.name.is_empty() {
                    s.push(' ');
                    s.push_str(&p.name);
                }
                s
            })
            .collect();
        let full_format = format!(
            "event {name}({}){}",
            full_parts.join(", "),
            if anonymous { " anonymous" } else { "" }
        );
        Ok(Self {
            name,
            anonymous,
            canonical_sighash,
            full_format,
            topic0,
            params,
        })
    }

    /// Returns the 1-based topic index of an indexed `bytes32` parameter named `param_name`.
    pub fn indexed_bytes32_topic_index(&self, param_name: &str) -> Option<usize> {
        let mut topic_idx = 1usize;
        for p in &self.params {
            if p.indexed {
                if p.name == param_name && p.ty == AbiParamType::FixedBytes(32) {
                    return Some(topic_idx);
                }
                topic_idx += 1;
            }
        }
        None
    }

    /// Validates that `(topics, data)` is a strict canonical encoding of this non-anonymous event
    /// (matching `ethers` `decodeEventLog` + `encodeEventLog` round-trip check in
    /// `declarative-event-codec.ts:L34-37`).
    pub fn validate_canonical_log(&self, topics: &[B256], data: &[u8]) -> bool {
        if self.anonymous {
            return false;
        }
        if topics.is_empty() || topics[0] != self.topic0 {
            return false;
        }
        let indexed_params: Vec<&AbiParamType> = self
            .params
            .iter()
            .filter(|p| p.indexed)
            .map(|p| &p.ty)
            .collect();
        if topics.len() != 1 + indexed_params.len() {
            return false;
        }
        for (idx, ty) in indexed_params.iter().enumerate() {
            let word = topics[idx + 1].as_slice();
            // Dynamic indexed types are hashed into a 32-byte keccak256 topic; static types are
            // ABI-encoded directly into the 32-byte topic word.
            if !ty.is_dynamic() && !is_canonical_static_word(ty, word) {
                return false;
            }
        }
        let non_indexed: Vec<&AbiParamType> = self
            .params
            .iter()
            .filter(|p| !p.indexed)
            .map(|p| &p.ty)
            .collect();
        validate_canonical_tuple(&non_indexed, data)
    }

    /// Validates the log canonically and extracts the indexed `bytes32` topic at `topic_index`.
    pub fn decode_indexed_bytes32(&self, topics: &[B256], data: &[u8], topic_index: usize) -> Option<B256> {
        if !self.validate_canonical_log(topics, data) {
            return None;
        }
        topics.get(topic_index).copied()
    }
}

/// Computes `EventFragment.from(sig).topicHash` (`keccak256` of canonical event signature).
pub fn event_topic_hash(raw_sig: &str) -> Result<B256, String> {
    Ok(CompiledEventAbi::parse(raw_sig)?.topic0)
}

fn parse_single_event_param(raw: &str) -> Result<ParsedEventParam, String> {
    let p = raw.trim();
    if p.is_empty() {
        return Err("empty event ABI parameter".into());
    }
    let p_tuple = if let Some(rest) = p.strip_prefix("tuple") {
        let rt = rest.trim_start();
        if rt.starts_with('(') {
            rt
        } else {
            p
        }
    } else {
        p
    };
    let (canonical_type, rest_after_type) = if p_tuple.starts_with('(') {
        let close = find_matching_paren(p_tuple, 0)?;
        let inner = canonicalize_param_list(&p_tuple[1..close])?;
        let after = p_tuple[close + 1..].trim_start();
        let mut suffix_end = 0usize;
        let bytes = after.as_bytes();
        while suffix_end < bytes.len() && bytes[suffix_end] == b'[' {
            let mut j = suffix_end + 1;
            while j < bytes.len() && bytes[j] != b']' {
                j += 1;
            }
            if j >= bytes.len() {
                return Err(format!("unclosed array bracket in event param: {raw}"));
            }
            suffix_end = j + 1;
        }
        let suffix = &after[..suffix_end];
        (format!("({inner}){suffix}"), after[suffix_end..].trim())
    } else {
        let mut iter = p.splitn(2, char::is_whitespace);
        let ty_tok = iter
            .next()
            .ok_or_else(|| format!("malformed event param: {raw}"))?;
        let rest = iter.next().unwrap_or("").trim();
        (normalize_elementary_abi_type(ty_tok), rest)
    };

    let mut indexed = false;
    let mut name = String::new();
    for tok in rest_after_type.split_whitespace() {
        match tok {
            "indexed" => indexed = true,
            "memory" | "calldata" | "storage" | "payable" => {}
            other => {
                name = other.to_string();
            }
        }
    }
    let ty = AbiParamType::parse(&canonical_type)?;
    Ok(ParsedEventParam {
        name,
        indexed,
        canonical_type,
        ty,
    })
}

fn is_canonical_static_word(ty: &AbiParamType, word: &[u8]) -> bool {
    if word.len() != 32 {
        return false;
    }
    match ty {
        AbiParamType::Address => word[..12].iter().all(|&b| b == 0),
        AbiParamType::Bool => word[..31].iter().all(|&b| b == 0) && word[31] <= 1,
        AbiParamType::Uint(bits) => {
            let value_bytes = usize::from(*bits / 8);
            let pad_bytes = 32usize.saturating_sub(value_bytes);
            word[..pad_bytes].iter().all(|&b| b == 0)
        }
        AbiParamType::Int(bits) => {
            let value_bytes = usize::from(*bits / 8);
            let pad_bytes = 32usize.saturating_sub(value_bytes);
            if pad_bytes == 0 {
                true
            } else {
                let sign_bit = (word[pad_bytes] & 0x80) != 0;
                let expected = if sign_bit { 0xff } else { 0x00 };
                word[..pad_bytes].iter().all(|&b| b == expected)
            }
        }
        AbiParamType::FixedBytes(n) => {
            let n_usize = usize::from(*n);
            word[n_usize..].iter().all(|&b| b == 0)
        }
        _ => true,
    }
}

fn read_word_usize(word: &[u8]) -> Option<usize> {
    if word.len() != 32 {
        return None;
    }
    if word[..24].iter().any(|&b| b != 0) {
        return None;
    }
    let mut buf = [0u8; 8];
    buf.copy_from_slice(&word[24..32]);
    usize::try_from(u64::from_be_bytes(buf)).ok()
}

/// Validates canonical ABI tuple encoding (exact head + sequential non-overlapping dynamic tail
/// with zero trailing bytes, matching `ethers` `decode` + `encode` canonical round-trip).
fn validate_canonical_tuple(types: &[&AbiParamType], data: &[u8]) -> bool {
    let head_words: usize = types.iter().map(|t| t.head_words()).sum();
    let head_bytes = match head_words.checked_mul(32) {
        Some(v) => v,
        None => return false,
    };
    if data.len() < head_bytes || !data.len().is_multiple_of(32) {
        return false;
    }
    let mut head_offset = 0usize;
    let mut expected_tail = head_bytes;
    for ty in types {
        if ty.is_dynamic() {
            let word = match data.get(head_offset..head_offset + 32) {
                Some(w) => w,
                None => return false,
            };
            let rel_offset = match read_word_usize(word) {
                Some(v) => v,
                None => return false,
            };
            if rel_offset != expected_tail {
                return false;
            }
            let consumed = match validate_canonical_dynamic_value(ty, &data[rel_offset..]) {
                Some(n) => n,
                None => return false,
            };
            expected_tail = match expected_tail.checked_add(consumed) {
                Some(v) => v,
                None => return false,
            };
            head_offset += 32;
        } else {
            let size = match ty.head_words().checked_mul(32) {
                Some(v) => v,
                None => return false,
            };
            let slice = match data.get(head_offset..head_offset + size) {
                Some(s) => s,
                None => return false,
            };
            if !validate_canonical_static_value(ty, slice) {
                return false;
            }
            head_offset += size;
        }
    }
    expected_tail == data.len()
}

fn validate_canonical_static_value(ty: &AbiParamType, slice: &[u8]) -> bool {
    match ty {
        AbiParamType::Address
        | AbiParamType::Bool
        | AbiParamType::Uint(_)
        | AbiParamType::Int(_)
        | AbiParamType::FixedBytes(_) => is_canonical_static_word(ty, slice),
        AbiParamType::FixedArray(inner, len) => {
            let elem_bytes = match inner.head_words().checked_mul(32) {
                Some(v) => v,
                None => return false,
            };
            if slice.len() != elem_bytes.saturating_mul(*len) {
                return false;
            }
            for i in 0..*len {
                let start = i * elem_bytes;
                if !validate_canonical_static_value(inner, &slice[start..start + elem_bytes]) {
                    return false;
                }
            }
            true
        }
        AbiParamType::Tuple(elems) => {
            let refs: Vec<&AbiParamType> = elems.iter().collect();
            validate_canonical_tuple(&refs, slice)
        }
        AbiParamType::Bytes | AbiParamType::String | AbiParamType::DynamicArray(_) => false,
    }
}

/// Validates a dynamic ABI value starting at `slice[0..]` and returns exact bytes consumed.
fn validate_canonical_dynamic_value(ty: &AbiParamType, slice: &[u8]) -> Option<usize> {
    match ty {
        AbiParamType::Bytes | AbiParamType::String => {
            let len_word = slice.get(..32)?;
            let byte_len = read_word_usize(len_word)?;
            let padded_len = byte_len.checked_add(31)? / 32 * 32;
            let total = 32usize.checked_add(padded_len)?;
            if slice.len() < total {
                return None;
            }
            // Trailing zero padding must be zero.
            if slice[32 + byte_len..total].iter().any(|&b| b != 0) {
                return None;
            }
            if matches!(ty, AbiParamType::String)
                && std::str::from_utf8(&slice[32..32 + byte_len]).is_err()
            {
                return None;
            }
            Some(total)
        }
        AbiParamType::DynamicArray(inner) => {
            let len_word = slice.get(..32)?;
            let elem_count = read_word_usize(len_word)?;
            let body = &slice[32..];
            if !inner.is_dynamic() {
                let elem_bytes = inner.head_words().checked_mul(32)?;
                let body_bytes = elem_count.checked_mul(elem_bytes)?;
                if body.len() < body_bytes {
                    return None;
                }
                for i in 0..elem_count {
                    let start = i * elem_bytes;
                    if !validate_canonical_static_value(inner, &body[start..start + elem_bytes]) {
                        return None;
                    }
                }
                Some(32usize.checked_add(body_bytes)?)
            } else {
                let head_bytes = elem_count.checked_mul(32)?;
                if body.len() < head_bytes {
                    return None;
                }
                let mut tail = head_bytes;
                for i in 0..elem_count {
                    let off = read_word_usize(&body[i * 32..(i + 1) * 32])?;
                    if off != tail {
                        return None;
                    }
                    let consumed = validate_canonical_dynamic_value(inner, &body[off..])?;
                    tail = tail.checked_add(consumed)?;
                }
                Some(32usize.checked_add(tail)?)
            }
        }
        AbiParamType::FixedArray(inner, len) => {
            let head_bytes = len.checked_mul(32)?;
            if slice.len() < head_bytes {
                return None;
            }
            let mut tail = head_bytes;
            for i in 0..*len {
                let off = read_word_usize(&slice[i * 32..(i + 1) * 32])?;
                if off != tail {
                    return None;
                }
                let consumed = validate_canonical_dynamic_value(inner, &slice[off..])?;
                tail = tail.checked_add(consumed)?;
            }
            Some(tail)
        }
        AbiParamType::Tuple(elems) => {
            let head_words: usize = elems.iter().map(AbiParamType::head_words).sum();
            let head_bytes = head_words.checked_mul(32)?;
            if slice.len() < head_bytes {
                return None;
            }
            let mut head_offset = 0usize;
            let mut tail = head_bytes;
            for elem in elems {
                if elem.is_dynamic() {
                    let off = read_word_usize(&slice[head_offset..head_offset + 32])?;
                    if off != tail {
                        return None;
                    }
                    let consumed = validate_canonical_dynamic_value(elem, &slice[off..])?;
                    tail = tail.checked_add(consumed)?;
                    head_offset += 32;
                } else {
                    let size = elem.head_words().checked_mul(32)?;
                    if !validate_canonical_static_value(
                        elem,
                        slice.get(head_offset..head_offset + size)?,
                    ) {
                        return None;
                    }
                    head_offset += size;
                }
            }
            Some(tail)
        }
        _ => None,
    }
}
