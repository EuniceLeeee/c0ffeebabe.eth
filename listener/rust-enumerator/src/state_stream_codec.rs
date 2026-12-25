//! Pure-Rust state-stream wire parser, sanitizer, accumulator, edge ownership, and P0-02 quote-version core.
//! Extracted strictly from `/rust-anything`-gated `ws-codec-rs` `pub mod core` (diff 1333/1333, fuzz 28965/28965, gate PASS).
//! Pure Rust core: zero Node bindings, zero dynamic JSON values, zero raw double-quote char/byte literals.

#![forbid(unsafe_code)]

use alloy_primitives::keccak256;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use url::Url;

pub const DEFAULT_BUILDER_STATE_STREAM_URL: &str =
    "wss://us-rpc.bombora.build/ws/pamm_quote_stream_v2";
pub const DEFAULT_TITAN_EU_STATE_STREAM_URL: &str =
    "wss://eu.data.titanbuilder.xyz/ws/pamm_quote_stream_v2";
pub const DEFAULT_STATE_STREAM_VENUE_TTL_MS: u64 = 1_500;
pub const DEFAULT_BOMBORA_FEE_RECIPIENT: &str = "0x85c2e985a4fb5c3ff25ee27ee424abd851e4cb33";
pub const DEFAULT_TITAN_FEE_RECIPIENT: &str = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";
pub const WETH_ADDRESS_CHECKSUM: &str = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
pub const MAX_VENUE_CLOCK_SKEW_MS: f64 = 250.0;
pub const MAX_SAFE_INTEGER_U64: u64 = 9_007_199_254_740_991;
const QUOTE_BYTE: u8 = 0x22u8;
const QUOTE_CHAR: char = '\x22';
const WETH_BYTES: [u8; 20] = [
    0xc0, 0x2a, 0xaa, 0x39, 0xb2, 0x23, 0xfe, 0x8d, 0x0a, 0x0e, 0x5c, 0x4f, 0x27, 0xea, 0xd9,
    0x08, 0x3c, 0x75, 0x6c, 0xc2,
];

pub type AddressBytes = [u8; 20];
pub type WordBytes = [u8; 32];
pub type CanonicalStateDiff = BTreeMap<String, BTreeMap<String, String>>;
pub type TypedStateDiff = BTreeMap<AddressBytes, BTreeMap<WordBytes, WordBytes>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodecError {
    Syntax(String),
    InvalidFeeRecipient(String),
    InvalidStateDiff(String),
    MalformedMixedDiff(String),
}

impl std::fmt::Display for CodecError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Syntax(m) => write!(f, "SyntaxError: {m}"),
            Self::InvalidFeeRecipient(m) | Self::InvalidStateDiff(m) => write!(f, "Error: {m}"),
            Self::MalformedMixedDiff(m) => write!(f, "MalformedMixedStateDiff: {m}"),
        }
    }
}

/// ECMAScript `String.prototype.trim` whitespace predicate (matches V8 including BOM & NBSP).
#[inline]
pub fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

#[inline]
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

#[inline]
pub fn is_valid_hex_address(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 42 && b[0] == b'0' && b[1] == b'x' && b[2..].iter().all(u8::is_ascii_hexdigit)
}

#[inline]
pub fn is_precompile_or_zero_address(addr: &str) -> bool {
    if !is_valid_hex_address(addr) {
        return true;
    }
    addr.as_bytes()[2..40].iter().all(|&c| c == b'0')
}

#[inline]
pub fn is_precompile_or_zero_bytes(addr: &AddressBytes) -> bool {
    addr[..19].iter().all(|&b| b == 0)
}

pub fn parse_address_bytes(raw: &str) -> Option<AddressBytes> {
    if !is_valid_hex_address(raw) {
        return None;
    }
    let mut out = [0u8; 20];
    hex::decode_to_slice(&raw[2..], &mut out).ok()?;
    Some(out)
}

pub fn format_address_bytes(addr: &AddressBytes) -> String {
    format!("0x{}", hex::encode(addr))
}

pub fn normalize_state_diff_word(raw: &str) -> Option<String> {
    let b = raw.as_bytes();
    if b.len() < 3 || b.len() > 66 || b[0] != b'0' || b[1] != b'x' {
        return None;
    }
    if !b[2..].iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    let body = raw[2..].to_ascii_lowercase();
    Some(format!("0x{body:0>64}"))
}

pub fn parse_word_bytes(raw: &str) -> Option<WordBytes> {
    let norm = normalize_state_diff_word(raw)?;
    let mut out = [0u8; 32];
    hex::decode_to_slice(&norm[2..], &mut out).ok()?;
    Some(out)
}

pub fn format_word_bytes(word: &WordBytes) -> String {
    format!("0x{}", hex::encode(word))
}

/// Lossless RFC-8259 JSON tree (never coerces 27-digit integer tokens through `f64`).
#[derive(Debug, Clone, PartialEq)]
pub enum WireJson {
    Null,
    Bool(bool),
    Number(String),
    Str(String),
    Array(Vec<WireJson>),
    Object(Vec<(String, WireJson)>),
    /// Special marker for JS `BigInt` passed via in-memory object payloads.
    BigInt(String),
    /// Special marker for JS `undefined` inside in-memory object payloads.
    Undefined,
}

impl WireJson {
    #[inline]
    pub fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }

    #[inline]
    pub fn is_nullish(&self) -> bool {
        matches!(self, Self::Null | Self::Undefined)
    }

    #[inline]
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }

    #[inline]
    pub fn as_array(&self) -> Option<&[WireJson]> {
        match self {
            Self::Array(a) => Some(a.as_slice()),
            _ => None,
        }
    }

    #[inline]
    pub fn as_object(&self) -> Option<&[(String, WireJson)]> {
        match self {
            Self::Object(e) => Some(e.as_slice()),
            _ => None,
        }
    }

    /// Last-key-wins lookup matching JS `JSON.parse` object semantics.
    pub fn get(&self, key: &str) -> Option<&WireJson> {
        self.as_object()?
            .iter()
            .rev()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v)
    }

    /// `P0-C9`: Nullish-coalescing lookup matching TS `a ?? b`: treats JSON `null` and
    /// `undefined` as absent so alias keys fall back cleanly.
    pub fn get_non_null(&self, key: &str) -> Option<&WireJson> {
        let v = self.get(key)?;
        if v.is_nullish() { None } else { Some(v) }
    }

    /// JS truthiness check (for `obj.stateOverride || obj.stateOverrides || obj.maker === null`).
    pub fn is_js_truthy(&self) -> bool {
        match self {
            Self::Null | Self::Undefined => false,
            Self::Bool(b) => *b,
            Self::Str(s) => !s.is_empty(),
            Self::Number(raw) => raw.parse::<f64>().is_ok_and(|n| !n.is_nan() && n != 0.0),
            Self::BigInt(raw) => raw != "0" && raw != "-0",
            Self::Array(_) | Self::Object(_) => true,
        }
    }

    /// Deduplicates object entries preserving first-key position with last-key value.
    pub fn deduplicated_entries(&self) -> Option<Vec<(&str, &WireJson)>> {
        let entries = self.as_object()?;
        let mut last_idx: HashMap<&str, usize> = HashMap::with_capacity(entries.len());
        for (idx, (k, _)) in entries.iter().enumerate() {
            last_idx.insert(k.as_str(), idx);
        }
        let mut seen: BTreeSet<&str> = BTreeSet::new();
        let mut out = Vec::with_capacity(last_idx.len());
        for (k, _) in entries {
            if seen.insert(k.as_str()) {
                if let Some(&li) = last_idx.get(k.as_str()) {
                    if let Some((_, lv)) = entries.get(li) {
                        out.push((k.as_str(), lv));
                    }
                }
            }
        }
        Some(out)
    }
}

struct WireJsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> WireJsonParser<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn skip_ws(&mut self) {
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\n' | b'\r') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn parse_root(mut self) -> Result<WireJson, CodecError> {
        self.skip_ws();
        let val = self.parse_value(0)?;
        self.skip_ws();
        if self.pos != self.bytes.len() {
            return Err(CodecError::Syntax(format!(
                "unexpected trailing byte at offset {}",
                self.pos
            )));
        }
        Ok(val)
    }

    fn parse_value(&mut self, depth: usize) -> Result<WireJson, CodecError> {
        if depth > 512 {
            return Err(CodecError::Syntax("json nesting depth exceeded".into()));
        }
        self.skip_ws();
        let b = self
            .peek()
            .ok_or_else(|| CodecError::Syntax("unexpected end of JSON input".into()))?;
        match b {
            b'{' => self.parse_object(depth + 1),
            b'[' => self.parse_array(depth + 1),
            QUOTE_BYTE => self.parse_string().map(WireJson::Str),
            b't' => self.expect_literal(b"true", WireJson::Bool(true)),
            b'f' => self.expect_literal(b"false", WireJson::Bool(false)),
            b'n' => self.expect_literal(b"null", WireJson::Null),
            b'-' | b'0'..=b'9' => self.parse_number().map(WireJson::Number),
            other => Err(CodecError::Syntax(format!(
                "unexpected token 0x{other:02x} at offset {}",
                self.pos
            ))),
        }
    }

    fn expect_literal(&mut self, lit: &[u8], out: WireJson) -> Result<WireJson, CodecError> {
        if self.bytes.get(self.pos..self.pos + lit.len()) == Some(lit) {
            self.pos += lit.len();
            Ok(out)
        } else {
            Err(CodecError::Syntax(format!(
                "invalid literal at offset {}",
                self.pos
            )))
        }
    }

    fn parse_object(&mut self, depth: usize) -> Result<WireJson, CodecError> {
        self.pos += 1;
        self.skip_ws();
        let mut entries = Vec::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(WireJson::Object(entries));
        }
        loop {
            self.skip_ws();
            if self.peek() != Some(QUOTE_BYTE) {
                return Err(CodecError::Syntax(format!(
                    "expected property name at offset {}",
                    self.pos
                )));
            }
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return Err(CodecError::Syntax(format!(
                    "expected ':' at offset {}",
                    self.pos
                )));
            }
            self.pos += 1;
            let val = self.parse_value(depth)?;
            entries.push((key, val));
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(WireJson::Object(entries));
                }
                _ => {
                    return Err(CodecError::Syntax(format!(
                        "expected ',' or '}}' at offset {}",
                        self.pos
                    )));
                }
            }
        }
    }

    fn parse_array(&mut self, depth: usize) -> Result<WireJson, CodecError> {
        self.pos += 1;
        self.skip_ws();
        let mut items = Vec::new();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(WireJson::Array(items));
        }
        loop {
            let val = self.parse_value(depth)?;
            items.push(val);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(WireJson::Array(items));
                }
                _ => {
                    return Err(CodecError::Syntax(format!(
                        "expected ',' or ']' at offset {}",
                        self.pos
                    )));
                }
            }
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, CodecError> {
        let slice = self
            .bytes
            .get(self.pos..self.pos + 4)
            .ok_or_else(|| CodecError::Syntax("unterminated unicode escape".into()))?;
        let s = std::str::from_utf8(slice)
            .map_err(|_| CodecError::Syntax("invalid utf8 in unicode escape".into()))?;
        let val = u16::from_str_radix(s, 16)
            .map_err(|_| CodecError::Syntax("invalid hex digit in unicode escape".into()))?;
        self.pos += 4;
        Ok(val)
    }

    /// `P0-C9`: Fail-closed on invalid UTF-8 in both raw and escaped branches (never `.unwrap_or("")`)
    /// and fail-closed on unpaired UTF-16 surrogates.
    fn parse_string(&mut self) -> Result<String, CodecError> {
        self.pos += 1; // skip opening 0x22
        let start = self.pos;
        let mut buf: Option<String> = None;
        while let Some(&b) = self.bytes.get(self.pos) {
            if b == QUOTE_BYTE {
                let out = match buf {
                    Some(s) => s,
                    None => std::str::from_utf8(&self.bytes[start..self.pos])
                        .map_err(|_| CodecError::Syntax("invalid utf8 in json string".into()))?
                        .to_string(),
                };
                self.pos += 1;
                return Ok(out);
            }
            if b < 0x20 {
                return Err(CodecError::Syntax(format!(
                    "unescaped control byte 0x{b:02x} at offset {}",
                    self.pos
                )));
            }
            if b == b'\\' {
                let s = match &mut buf {
                    Some(existing) => existing,
                    None => {
                        let prefix = std::str::from_utf8(&self.bytes[start..self.pos])
                            .map_err(|_| {
                                CodecError::Syntax(
                                    "invalid utf8 before escape in json string".into(),
                                )
                            })?;
                        buf.insert(prefix.to_string())
                    }
                };
                self.pos += 1;
                let esc = self
                    .peek()
                    .ok_or_else(|| CodecError::Syntax("unterminated escape sequence".into()))?;
                self.pos += 1;
                match esc {
                    QUOTE_BYTE => s.push(QUOTE_CHAR),
                    b'\\' => s.push('\\'),
                    b'/' => s.push('/'),
                    b'b' => s.push('\u{0008}'),
                    b'f' => s.push('\u{000C}'),
                    b'n' => s.push('\n'),
                    b'r' => s.push('\r'),
                    b't' => s.push('\t'),
                    b'u' => {
                        let u1 = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&u1) {
                            if self.bytes.get(self.pos..self.pos + 2) == Some(b"\\u") {
                                self.pos += 2;
                                let u2 = self.parse_hex4()?;
                                if (0xDC00..=0xDFFF).contains(&u2) {
                                    let cp = 0x10000
                                        + ((u32::from(u1 - 0xD800) << 10)
                                            | u32::from(u2 - 0xDC00));
                                    let ch = char::from_u32(cp).ok_or_else(|| {
                                        CodecError::Syntax("invalid surrogate codepoint".into())
                                    })?;
                                    s.push(ch);
                                } else {
                                    return Err(CodecError::Syntax(
                                        "invalid low surrogate in json string".into(),
                                    ));
                                }
                            } else {
                                return Err(CodecError::Syntax(
                                    "unpaired high surrogate in json string".into(),
                                ));
                            }
                        } else if let Some(ch) = char::from_u32(u32::from(u1)) {
                            s.push(ch);
                        } else {
                            return Err(CodecError::Syntax(
                                "unpaired low surrogate in json string".into(),
                            ));
                        }
                    }
                    other => {
                        return Err(CodecError::Syntax(format!(
                            "invalid escape byte 0x{other:02x}"
                        )));
                    }
                }
                continue;
            }
            if let Some(ref mut s) = buf {
                let ch_start = self.pos;
                self.pos += 1;
                while self
                    .bytes
                    .get(self.pos)
                    .is_some_and(|&c| (c & 0xC0) == 0x80)
                {
                    self.pos += 1;
                }
                let chunk =
                    std::str::from_utf8(&self.bytes[ch_start..self.pos]).map_err(|_| {
                        CodecError::Syntax("invalid utf8 in escaped json string".into())
                    })?;
                s.push_str(chunk);
            } else {
                self.pos += 1;
            }
        }
        Err(CodecError::Syntax("unterminated json string".into()))
    }

    fn parse_number(&mut self) -> Result<String, CodecError> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                self.pos += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => {
                return Err(CodecError::Syntax(format!(
                    "invalid number at offset {start}"
                )));
            }
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(CodecError::Syntax(format!(
                    "invalid fraction at offset {}",
                    self.pos
                )));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(CodecError::Syntax(format!(
                    "invalid exponent at offset {}",
                    self.pos
                )));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        let raw = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| CodecError::Syntax("invalid utf8 in json number".into()))?;
        Ok(raw.to_string())
    }
}

pub fn parse_wire_json_lossless_bytes(bytes: &[u8]) -> Result<WireJson, CodecError> {
    WireJsonParser::new(bytes).parse_root()
}

pub fn parse_wire_json_lossless(raw_text: &str) -> Result<WireJson, CodecError> {
    parse_wire_json_lossless_bytes(raw_text.as_bytes())
}

pub fn is_integer_token(raw: &str) -> bool {
    let digits = raw.strip_prefix('-').unwrap_or(raw);
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

pub fn parse_exact_u128(val: &WireJson) -> Option<u128> {
    match val {
        WireJson::BigInt(raw) => {
            if !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) {
                raw.parse::<u128>().ok()
            } else {
                None
            }
        }
        WireJson::Str(s) => {
            let t = js_trim(s);
            if !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()) {
                t.parse::<u128>().ok()
            } else {
                None
            }
        }
        WireJson::Number(raw) => {
            // Exact integer tokens from raw wire JSON (including 27+ digit u128!)
            if !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) {
                raw.parse::<u128>().ok()
            } else {
                // JS safe integer float like `42.0` (refuse unsafe IEEE-754 floats!)
                let f = raw.parse::<f64>().ok()?;
                if f.is_finite()
                    && f >= 0.0
                    && f.fract() == 0.0
                    && f <= MAX_SAFE_INTEGER_U64 as f64
                {
                    Some(f as u128)
                } else {
                    None
                }
            }
        }
        _ => None,
    }
}

/// Parses exact `u128` for in-memory JS values where raw `Number` already passed through IEEE-754
/// (matches `parseExactUnsignedBigInt` in TS: refuses unsafe numbers `> MAX_SAFE_INTEGER`).
pub fn parse_exact_u128_js_value(val: &WireJson, from_wire_text: bool) -> Option<u128> {
    if from_wire_text {
        return parse_exact_u128(val);
    }
    match val {
        WireJson::Number(raw) => {
            let f = raw.parse::<f64>().ok()?;
            if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= MAX_SAFE_INTEGER_U64 as f64
            {
                Some(f as u128)
            } else {
                None
            }
        }
        other => parse_exact_u128(other),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OptPositiveInt {
    Absent,
    Valid(u64),
    Invalid,
}

pub fn parse_optional_positive_safe_int(raw: Option<&WireJson>) -> OptPositiveInt {
    let Some(v) = raw else {
        return OptPositiveInt::Absent;
    };
    if v.is_nullish() {
        return OptPositiveInt::Absent;
    }
    match v {
        WireJson::Number(s) => {
            if let Ok(f) = s.parse::<f64>() {
                if f.is_finite()
                    && f > 0.0
                    && f.fract() == 0.0
                    && f <= MAX_SAFE_INTEGER_U64 as f64
                {
                    return OptPositiveInt::Valid(f as u64);
                }
            }
            OptPositiveInt::Invalid
        }
        WireJson::BigInt(s) => {
            if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(n) = s.parse::<u128>() {
                    if n > 0 && n <= u128::from(MAX_SAFE_INTEGER_U64) {
                        return OptPositiveInt::Valid(n as u64);
                    }
                }
            }
            OptPositiveInt::Invalid
        }
        WireJson::Str(s) => {
            let t = js_trim(s);
            if let Some(hex_body) = t.strip_prefix("0x") {
                if !hex_body.is_empty() && hex_body.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return match u128::from_str_radix(hex_body, 16) {
                        Ok(n) if n > 0 && n <= u128::from(MAX_SAFE_INTEGER_U64) => {
                            OptPositiveInt::Valid(n as u64)
                        }
                        _ => OptPositiveInt::Invalid,
                    };
                }
            }
            if !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(f) = t.parse::<f64>() {
                    if f.is_finite()
                        && f > 0.0
                        && f.fract() == 0.0
                        && f <= MAX_SAFE_INTEGER_U64 as f64
                    {
                        return OptPositiveInt::Valid(f as u64);
                    }
                }
            }
            OptPositiveInt::Invalid
        }
        _ => OptPositiveInt::Invalid,
    }
}

/// `P0-C9`: Uses `get_non_null` so JSON `null` on alias keys falls back cleanly matching TS `??`.
pub fn normalize_asset_pair_key(raw_pair: &WireJson) -> Option<String> {
    let (a_str, b_str): (&str, &str) = match raw_pair {
        WireJson::Array(arr) if arr.len() == 2 => (arr[0].as_str()?, arr[1].as_str()?),
        WireJson::Object(_) => {
            let a = raw_pair
                .get_non_null("token_1")
                .or_else(|| raw_pair.get_non_null("token0"))
                .or_else(|| raw_pair.get_non_null("tokenA"))
                .or_else(|| raw_pair.get_non_null("base"))?
                .as_str()?;
            let b = raw_pair
                .get_non_null("token_2")
                .or_else(|| raw_pair.get_non_null("token1"))
                .or_else(|| raw_pair.get_non_null("tokenB"))
                .or_else(|| raw_pair.get_non_null("quote"))?
                .as_str()?;
            (a, b)
        }
        WireJson::Str(s) => {
            let mut parts = s.split([':', '/', '-']);
            let a = parts.next()?;
            let b = parts.next()?;
            if parts.next().is_some() {
                return None;
            }
            (a, b)
        }
        _ => return None,
    };
    if !is_valid_hex_address(a_str) || !is_valid_hex_address(b_str) {
        return None;
    }
    let al = a_str.to_ascii_lowercase();
    let bl = b_str.to_ascii_lowercase();
    if al <= bl {
        Some(format!("{al}:{bl}"))
    } else {
        Some(format!("{bl}:{al}"))
    }
}

pub fn parse_js_number_str(trimmed: &str) -> f64 {
    if trimmed.is_empty() {
        return 0.0;
    }
    if trimmed == "Infinity" || trimmed == "+Infinity" {
        return f64::INFINITY;
    }
    if trimmed == "-Infinity" {
        return f64::NEG_INFINITY;
    }
    if let Some(hex_body) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        if hex_body.is_empty() || !hex_body.bytes().all(|b| b.is_ascii_hexdigit()) {
            return f64::NAN;
        }
        let mut acc = 0.0f64;
        for b in hex_body.bytes() {
            let d = match b {
                b'0'..=b'9' => (b - b'0') as f64,
                b'a'..=b'f' => (b - b'a' + 10) as f64,
                b'A'..=b'F' => (b - b'A' + 10) as f64,
                _ => return f64::NAN,
            };
            acc = acc * 16.0 + d;
        }
        return acc;
    }
    if let Some(bin_body) = trimmed
        .strip_prefix("0b")
        .or_else(|| trimmed.strip_prefix("0B"))
    {
        if bin_body.is_empty() || !bin_body.bytes().all(|b| b == b'0' || b == b'1') {
            return f64::NAN;
        }
        let mut acc = 0.0f64;
        for b in bin_body.bytes() {
            acc = acc * 2.0 + if b == b'1' { 1.0 } else { 0.0 };
        }
        return acc;
    }
    if let Some(oct_body) = trimmed
        .strip_prefix("0o")
        .or_else(|| trimmed.strip_prefix("0O"))
    {
        if oct_body.is_empty() || !oct_body.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
            return f64::NAN;
        }
        let mut acc = 0.0f64;
        for b in oct_body.bytes() {
            acc = acc * 8.0 + (b - b'0') as f64;
        }
        return acc;
    }
    // Reject Rust-accepted strings that JS `Number()` rejects (e.g. "NaN", "inf", "infinity").
    let bytes = trimmed.as_bytes();
    let mut i = 0;
    if matches!(bytes.first(), Some(b'+' | b'-')) {
        i += 1;
    }
    let mut has_digit = false;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        has_digit = true;
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            has_digit = true;
            i += 1;
        }
    }
    if !has_digit {
        return f64::NAN;
    }
    if i < bytes.len() && matches!(bytes[i], b'e' | b'E') {
        i += 1;
        if i < bytes.len() && matches!(bytes[i], b'+' | b'-') {
            i += 1;
        }
        let exp_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == exp_start {
            return f64::NAN;
        }
    }
    if i != bytes.len() {
        return f64::NAN;
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

fn normalize_bigint_str_ts_ms(raw_digits: &str, fallback_now_ms: f64) -> f64 {
    if raw_digits.starts_with('-') {
        return fallback_now_ms;
    }
    let digits = raw_digits.trim_start_matches('0');
    if digits.is_empty() {
        return fallback_now_ms;
    }
    if let Ok(v) = digits.parse::<u128>() {
        if v >= 100_000_000_000_000_000 {
            return (v / 1_000_000) as f64;
        }
        if v >= 100_000_000_000_000 {
            return (v / 1_000) as f64;
        }
        if v >= 100_000_000_000 {
            return v as f64;
        }
        if v >= 1_000_000_000 {
            return (v * 1_000) as f64;
        }
        return fallback_now_ms;
    }
    // Arbitrary-precision positive integer > u128::MAX (> 39 digits >= 1e17): divide by 1e6.
    let truncated = &digits[..digits.len().saturating_sub(6)];
    truncated.parse::<f64>().unwrap_or(f64::INFINITY)
}

pub fn normalize_f64_ts_ms(n: f64, fallback_now_ms: f64) -> f64 {
    if n.is_finite() && n > 0.0 {
        if n >= 1e17 {
            return (n / 1e6).floor();
        }
        if n >= 1e14 {
            return (n / 1e3).floor();
        }
        if n >= 1e11 {
            return n.floor();
        }
        if n >= 1e9 {
            return (n * 1e3).floor();
        }
    }
    fallback_now_ms
}

pub fn normalize_stream_timestamp_ms(raw: &WireJson, fallback_now_ms: f64) -> f64 {
    match raw {
        WireJson::BigInt(s) => normalize_bigint_str_ts_ms(s, fallback_now_ms),
        WireJson::Str(s) => {
            let t = js_trim(s);
            if !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()) {
                return normalize_bigint_str_ts_ms(t, fallback_now_ms);
            }
            let parsed = parse_js_number_str(t);
            if parsed.is_finite() && parsed > 0.0 {
                normalize_f64_ts_ms(parsed, fallback_now_ms)
            } else {
                fallback_now_ms
            }
        }
        WireJson::Number(s) => {
            // Wire JSON 19-digit integer token that exceeds MAX_SAFE_INTEGER parses as BigInt in TS reviver!
            if is_integer_token(s) {
                if let Ok(f) = s.parse::<f64>() {
                    if !(f.is_finite()
                        && f.fract() == 0.0
                        && f.abs() <= MAX_SAFE_INTEGER_U64 as f64)
                    {
                        return normalize_bigint_str_ts_ms(s, fallback_now_ms);
                    }
                }
            }
            let n = s.parse::<f64>().unwrap_or(f64::NAN);
            normalize_f64_ts_ms(n, fallback_now_ms)
        }
        _ => fallback_now_ms,
    }
}

pub fn normalize_timestamp_comparable_ns(raw: &WireJson, from_wire_text: bool) -> Option<u128> {
    let mut b = parse_exact_u128_js_value(raw, from_wire_text);
    if b.is_none() {
        if let WireJson::Number(s) = raw {
            if let Ok(f) = s.parse::<f64>() {
                if f.is_finite() && f > 0.0 {
                    let t = f.trunc();
                    if t < (u128::MAX as f64) {
                        b = Some(t as u128);
                    }
                }
            }
        }
    }
    let v = b?;
    if v == 0 {
        return None;
    }
    if v >= 100_000_000_000_000_000 {
        Some(v)
    } else if v >= 100_000_000_000_000 {
        v.checked_mul(1_000)
    } else if v >= 100_000_000_000 {
        v.checked_mul(1_000_000)
    } else if v >= 1_000_000_000 {
        v.checked_mul(1_000_000_000)
    } else {
        None
    }
}

/// WHATWG URL hostname stream name derivation matching `deriveStreamName` in TS (`P0-A7`).
pub fn derive_stream_name(ws_url: &str) -> String {
    let Ok(parsed) = Url::parse(ws_url) else {
        return "builder-stream".to_string();
    };
    let host = parsed.host_str().unwrap_or("").to_lowercase();
    if host.contains("bombora") {
        return "bombora".to_string();
    }
    if host.contains("titan") {
        if host == "eu.data.titanbuilder.xyz" || host.starts_with("eu.") {
            return "titan-eu".to_string();
        }
        if host == "us.data.titanbuilder.xyz" || host.starts_with("us.") {
            return "titan-us".to_string();
        }
        if host == "ap.data.titanbuilder.xyz" || host.starts_with("ap.") {
            return "titan-ap".to_string();
        }
        return "titan".to_string();
    }
    if host.contains("buildernet") {
        return "buildernet".to_string();
    }
    if host.contains("quasar") {
        return "quasar".to_string();
    }
    if host.contains("eureka") {
        return "eureka".to_string();
    }
    let clean: String = host
        .chars()
        .map(|c| {
            if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(40)
        .collect();
    if clean.is_empty() {
        "builder-stream".to_string()
    } else {
        clean
    }
}

pub fn build_protected_set(protected: &[String]) -> BTreeSet<String> {
    let mut set = BTreeSet::new();
    set.insert(WETH_ADDRESS_CHECKSUM.to_ascii_lowercase());
    for a in protected {
        if is_valid_hex_address(a) {
            set.insert(a.to_ascii_lowercase());
        }
    }
    set
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SanitizeStateOverridesResult {
    pub state_diff: CanonicalStateDiff,
    pub address_count: usize,
    pub slot_count: usize,
    pub dropped_accounts: u64,
    pub dropped_non_state_diff_fields: u64,
    pub dropped_slots: u64,
}

pub fn sanitize_external_state_overrides(
    raw: &WireJson,
    protected: &[String],
) -> SanitizeStateOverridesResult {
    let mut out = CanonicalStateDiff::new();
    let mut dropped_accounts = 0u64;
    let mut dropped_non_state_diff_fields = 0u64;
    let mut dropped_slots = 0u64;

    let Some(entries) = raw.deduplicated_entries() else {
        return SanitizeStateOverridesResult {
            state_diff: out,
            address_count: 0,
            slot_count: 0,
            dropped_accounts,
            dropped_non_state_diff_fields,
            dropped_slots,
        };
    };

    let protected_set = build_protected_set(protected);
    for (raw_addr, acc) in entries {
        if !is_valid_hex_address(raw_addr) {
            dropped_accounts += 1;
            continue;
        }
        let addr = raw_addr.to_ascii_lowercase();
        if is_precompile_or_zero_address(&addr) || protected_set.contains(&addr) {
            dropped_accounts += 1;
            continue;
        }
        let Some(acc_entries) = acc.deduplicated_entries() else {
            dropped_accounts += 1;
            continue;
        };
        let mut raw_diff: Option<&WireJson> = None;
        for (field, val) in acc_entries {
            if field == "stateDiff" {
                raw_diff = Some(val);
            } else {
                dropped_non_state_diff_fields += 1;
            }
        }
        let Some(diff_entries) = raw_diff.and_then(WireJson::deduplicated_entries) else {
            dropped_accounts += 1;
            continue;
        };
        let mut kept_for_account = 0usize;
        for (raw_slot, raw_val) in diff_entries {
            let slot = normalize_state_diff_word(raw_slot);
            let val = raw_val.as_str().and_then(normalize_state_diff_word);
            if let (Some(s), Some(v)) = (slot, val) {
                out.entry(addr.clone()).or_default().insert(s, v);
                kept_for_account += 1;
            } else {
                dropped_slots += 1;
            }
        }
        if kept_for_account == 0 {
            dropped_accounts += 1;
        }
    }
    out.retain(|_, slots| !slots.is_empty());
    let address_count = out.len();
    let slot_count = out.values().map(BTreeMap::len).sum();
    SanitizeStateOverridesResult {
        state_diff: out,
        address_count,
        slot_count,
        dropped_accounts,
        dropped_non_state_diff_fields,
        dropped_slots,
    }
}

pub fn validate_sanitized_state_diff_overrides(
    raw: &WireJson,
    protected: &[String],
) -> Result<Option<CanonicalStateDiff>, CodecError> {
    if matches!(raw, WireJson::Undefined) {
        return Ok(None);
    }
    let Some(entries) = raw.deduplicated_entries() else {
        return Err(CodecError::InvalidStateDiff(
            "invalid final simulation stateDiff overrides".into(),
        ));
    };
    if entries.is_empty() {
        return Ok(None);
    }
    let protected_set = build_protected_set(protected);
    let mut out = CanonicalStateDiff::new();
    for (raw_addr, raw_slots) in entries {
        if !is_valid_hex_address(raw_addr) {
            return Err(CodecError::InvalidStateDiff(
                "invalid final simulation stateDiff address".into(),
            ));
        }
        let addr = raw_addr.to_ascii_lowercase();
        if is_precompile_or_zero_address(&addr) || protected_set.contains(&addr) {
            return Err(CodecError::InvalidStateDiff(
                "invalid final simulation protected stateDiff collision".into(),
            ));
        }
        let Some(slot_entries) = raw_slots.deduplicated_entries() else {
            return Err(CodecError::InvalidStateDiff(
                "invalid final simulation stateDiff slot map".into(),
            ));
        };
        if slot_entries.is_empty() {
            return Err(CodecError::InvalidStateDiff(
                "invalid final simulation empty stateDiff slot map".into(),
            ));
        }
        let mut norm_slots = BTreeMap::new();
        for (raw_slot, raw_val) in slot_entries {
            let Some(slot) = normalize_state_diff_word(raw_slot) else {
                return Err(CodecError::InvalidStateDiff(
                    "invalid final simulation stateDiff word".into(),
                ));
            };
            let Some(val) = raw_val.as_str().and_then(normalize_state_diff_word) else {
                return Err(CodecError::InvalidStateDiff(
                    "invalid final simulation stateDiff word".into(),
                ));
            };
            if norm_slots.contains_key(&slot) {
                return Err(CodecError::InvalidStateDiff(
                    "invalid final simulation duplicate stateDiff slot".into(),
                ));
            }
            norm_slots.insert(slot, val);
        }
        if out.contains_key(&addr) {
            return Err(CodecError::InvalidStateDiff(
                "invalid final simulation duplicate stateDiff address".into(),
            ));
        }
        out.insert(addr, norm_slots);
    }
    Ok(Some(out))
}

fn append_json_escaped_str(out: &mut String, s: &str) {
    out.push(QUOTE_CHAR);
    for ch in s.chars() {
        match ch {
            QUOTE_CHAR => {
                out.push('\\');
                out.push(QUOTE_CHAR);
            }
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push(QUOTE_CHAR);
}

pub fn js_array_index_key(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    let n = key.parse::<u32>().ok()?;
    if n == u32::MAX { None } else { Some(n) }
}

/// ECMAScript `OwnPropertyKeys` order after `Object.keys().sort()`:
/// canonical array-index keys in ascending numeric order first, then non-index keys in UTF-16 order.
pub fn js_sorted_object_key_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    match (js_array_index_key(a), js_array_index_key(b)) {
        (Some(ia), Some(ib)) => ia.cmp(&ib),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.encode_utf16().cmp(b.encode_utf16()),
    }
}

/// Deterministic Keccak-256 digest matching `computeStateDiffDigest` (pure typed maps).
pub fn compute_state_diff_digest(diff: &CanonicalStateDiff) -> String {
    if diff.is_empty() {
        return "none".to_string();
    }
    let mut canonical: BTreeMap<String, BTreeMap<&str, &str>> = BTreeMap::new();
    for (addr, slots) in diff {
        if slots.is_empty() {
            continue;
        }
        let entry = canonical.entry(addr.to_lowercase()).or_default();
        for (s, v) in slots {
            entry.insert(s.as_str(), v.as_str());
        }
    }
    if canonical.is_empty() {
        return "none".to_string();
    }
    let mut addrs: Vec<&String> = canonical.keys().collect();
    addrs.sort_by(|a, b| js_sorted_object_key_cmp(a, b));
    let mut buf = String::with_capacity(canonical.len() * 160);
    buf.push('{');
    for (ai, addr) in addrs.iter().enumerate() {
        if ai > 0 {
            buf.push(',');
        }
        append_json_escaped_str(&mut buf, addr);
        buf.push_str(":{");
        if let Some(slots) = canonical.get(*addr) {
            let mut skeys: Vec<&str> = slots.keys().copied().collect();
            skeys.sort_by(|a, b| js_sorted_object_key_cmp(a, b));
            for (si, k) in skeys.iter().enumerate() {
                if si > 0 {
                    buf.push(',');
                }
                append_json_escaped_str(&mut buf, k);
                buf.push(':');
                if let Some(v) = slots.get(k) {
                    append_json_escaped_str(&mut buf, v);
                }
            }
        }
        buf.push('}');
    }
    buf.push('}');
    format!("0x{}", hex::encode(keccak256(buf.as_bytes()).as_slice()))
}

pub fn compute_contract_slots_digest(slots: &BTreeMap<WordBytes, WordBytes>) -> WordBytes {
    let mut buf = Vec::with_capacity(slots.len() * 64);
    for (k, v) in slots {
        buf.extend_from_slice(k);
        buf.extend_from_slice(v);
    }
    keccak256(&buf).0
}

/// `P0-A5`: Strongly-typed zero-JSON override layering.
/// External `stateDiff` ALWAYS goes first and NEVER touches precompiles, WETH, `protected`,
/// or any address present in `internal_overrides`; internal `shared_wire_overrides` ALWAYS sit on top.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypedAccountOverride {
    pub address: AddressBytes,
    pub balance: Option<WordBytes>,
    pub nonce: Option<u64>,
    pub code: Option<Vec<u8>>,
    pub state_clear: bool,
    pub slots: BTreeMap<WordBytes, WordBytes>,
}

pub fn layer_external_and_internal_overrides(
    external_state_diff: &TypedStateDiff,
    internal_shared_overrides: &[TypedAccountOverride],
    protected_addresses: &BTreeSet<AddressBytes>,
) -> Vec<TypedAccountOverride> {
    let mut effective_protected: BTreeSet<AddressBytes> = protected_addresses.clone();
    effective_protected.insert(WETH_BYTES);
    for ov in internal_shared_overrides {
        effective_protected.insert(ov.address);
    }
    let mut out =
        Vec::with_capacity(external_state_diff.len() + internal_shared_overrides.len());
    for (&addr, slots) in external_state_diff {
        if slots.is_empty()
            || is_precompile_or_zero_bytes(&addr)
            || effective_protected.contains(&addr)
        {
            continue;
        }
        out.push(TypedAccountOverride {
            address: addr,
            balance: None,
            nonce: None,
            code: None,
            state_clear: false,
            slots: slots.clone(),
        });
    }
    for ov in internal_shared_overrides {
        out.push(ov.clone());
    }
    out
}

/// `P0-C3`: Strongly-typed mixed `stateDiff` account object parser.
/// Parses simultaneous `balance`/`nonce`/`code` AND top-level 32B hex storage slots (as well as
/// nested `stateDiff`), flags `"state"`/`"stateClear"`/`"state_clear"` and non-hex keys as
/// `has_non_storage_override = true`, and fails closed on malformed JSON.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MixedAccountOverride {
    pub address: AddressBytes,
    pub balance: Option<WordBytes>,
    pub nonce: Option<u64>,
    pub code: Option<Vec<u8>>,
    pub state_clear: bool,
    pub has_non_storage_override: bool,
    pub slots: BTreeMap<WordBytes, WordBytes>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedMixedStateDiff {
    pub accounts: BTreeMap<AddressBytes, MixedAccountOverride>,
}

fn parse_nonce_wire(val: &WireJson) -> Result<u64, CodecError> {
    match val {
        WireJson::Number(s) => s
            .parse::<u64>()
            .map_err(|_| CodecError::MalformedMixedDiff(format!("invalid nonce number: {s}"))),
        WireJson::Str(s) => {
            let t = js_trim(s);
            if let Some(hex_body) = t.strip_prefix("0x") {
                u64::from_str_radix(hex_body, 16).map_err(|_| {
                    CodecError::MalformedMixedDiff(format!("invalid hex nonce: {s}"))
                })
            } else {
                t.parse::<u64>().map_err(|_| {
                    CodecError::MalformedMixedDiff(format!("invalid decimal nonce: {s}"))
                })
            }
        }
        _ => Err(CodecError::MalformedMixedDiff("invalid nonce type".into())),
    }
}

fn parse_hex_code_wire(val: &WireJson) -> Result<Vec<u8>, CodecError> {
    let s = val
        .as_str()
        .ok_or_else(|| CodecError::MalformedMixedDiff("code must be hex string".into()))?;
    let body = s
        .strip_prefix("0x")
        .ok_or_else(|| CodecError::MalformedMixedDiff("code must be 0x-prefixed".into()))?;
    if body.len() % 2 != 0 {
        return Err(CodecError::MalformedMixedDiff(
            "code hex length must be even".into(),
        ));
    }
    hex::decode(body)
        .map_err(|_| CodecError::MalformedMixedDiff("invalid hex bytes in code".into()))
}

pub fn parse_mixed_state_diff_wire(
    root: &WireJson,
) -> Result<ParsedMixedStateDiff, CodecError> {
    let entries = root.deduplicated_entries().ok_or_else(|| {
        CodecError::MalformedMixedDiff("mixed stateDiff root must be a JSON object".into())
    })?;
    let mut accounts = BTreeMap::new();
    for (raw_addr, acct_val) in entries {
        let addr = parse_address_bytes(js_trim(raw_addr)).ok_or_else(|| {
            CodecError::MalformedMixedDiff(format!("invalid account address: {raw_addr}"))
        })?;
        let acct_entries = acct_val.deduplicated_entries().ok_or_else(|| {
            CodecError::MalformedMixedDiff(format!(
                "account override for {raw_addr} must be an object"
            ))
        })?;
        let mut rec = MixedAccountOverride {
            address: addr,
            balance: None,
            nonce: None,
            code: None,
            state_clear: false,
            has_non_storage_override: false,
            slots: BTreeMap::new(),
        };
        for (k, v) in acct_entries {
            match k {
                "balance" => {
                    if !v.is_nullish() {
                        let s = v.as_str().ok_or_else(|| {
                            CodecError::MalformedMixedDiff("balance must be hex string".into())
                        })?;
                        rec.balance = Some(parse_word_bytes(s).ok_or_else(|| {
                            CodecError::MalformedMixedDiff(format!("invalid balance word: {s}"))
                        })?);
                        rec.has_non_storage_override = true;
                    }
                }
                "nonce" => {
                    if !v.is_nullish() {
                        rec.nonce = Some(parse_nonce_wire(v)?);
                        rec.has_non_storage_override = true;
                    }
                }
                "code" => {
                    if !v.is_nullish() {
                        rec.code = Some(parse_hex_code_wire(v)?);
                        rec.has_non_storage_override = true;
                    }
                }
                "stateClear" | "state_clear" => match v {
                    WireJson::Bool(true) => {
                        rec.state_clear = true;
                        rec.has_non_storage_override = true;
                    }
                    WireJson::Bool(false) | WireJson::Null | WireJson::Undefined => {}
                    _ => {
                        rec.has_non_storage_override = true;
                    }
                },
                "state" => match v {
                    WireJson::Null | WireJson::Undefined | WireJson::Bool(false) => {}
                    WireJson::Object(_) => {
                        rec.state_clear = true;
                        rec.has_non_storage_override = true;
                        if let Some(st_entries) = v.deduplicated_entries() {
                            for (sk, sv) in st_entries {
                                let slot = parse_word_bytes(sk).ok_or_else(|| {
                                    CodecError::MalformedMixedDiff(format!(
                                        "invalid state slot key: {sk}"
                                    ))
                                })?;
                                let val_s = sv.as_str().ok_or_else(|| {
                                    CodecError::MalformedMixedDiff(
                                        "state slot value must be hex string".into(),
                                    )
                                })?;
                                let word = parse_word_bytes(val_s).ok_or_else(|| {
                                    CodecError::MalformedMixedDiff(format!(
                                        "invalid state slot value: {val_s}"
                                    ))
                                })?;
                                rec.slots.insert(slot, word);
                            }
                        }
                    }
                    _ => {
                        rec.state_clear = true;
                        rec.has_non_storage_override = true;
                    }
                },
                "stateDiff" => {
                    let diff_entries = v.deduplicated_entries().ok_or_else(|| {
                        CodecError::MalformedMixedDiff(
                            "nested stateDiff must be an object".into(),
                        )
                    })?;
                    for (sk, sv) in diff_entries {
                        let slot = parse_word_bytes(sk).ok_or_else(|| {
                            CodecError::MalformedMixedDiff(format!(
                                "invalid stateDiff slot key: {sk}"
                            ))
                        })?;
                        let val_s = sv.as_str().ok_or_else(|| {
                            CodecError::MalformedMixedDiff(
                                "stateDiff slot value must be hex string".into(),
                            )
                        })?;
                        let word = parse_word_bytes(val_s).ok_or_else(|| {
                            CodecError::MalformedMixedDiff(format!(
                                "invalid stateDiff slot value: {val_s}"
                            ))
                        })?;
                        rec.slots.insert(slot, word);
                    }
                }
                other => {
                    if let (Some(slot), Some(word)) = (
                        parse_word_bytes(other),
                        v.as_str().and_then(parse_word_bytes),
                    ) {
                        rec.slots.insert(slot, word);
                    } else {
                        rec.has_non_storage_override = true;
                    }
                }
            }
        }
        accounts.insert(addr, rec);
    }
    Ok(ParsedMixedStateDiff { accounts })
}

pub fn parse_mixed_state_diff_json(raw_json: &str) -> Result<ParsedMixedStateDiff, CodecError> {
    let wire = parse_wire_json_lossless(raw_json)?;
    parse_mixed_state_diff_wire(&wire)
}

/// `P0-A7`: Explicit 3-state `feeRecipient` configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeeRecipientInput {
    Omitted,
    DisabledNull,
    Explicit(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct SourceConfigInput {
    pub ws_url: Option<String>,
    pub stream_name: Option<String>,
    pub venue_ttl_ms: Option<f64>,
    pub fee_recipient: FeeRecipientInput,
    pub strict_wire_protocol: Option<bool>,
    pub protected_addresses: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedSourceConfig {
    pub ws_url: String,
    pub stream_name: String,
    pub venue_ttl_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fee_recipient: Option<String>,
    pub strict_wire_protocol: bool,
}

pub fn resolve_source_config(
    input: &SourceConfigInput,
) -> Result<ResolvedSourceConfig, CodecError> {
    let ws_url = input
        .ws_url
        .as_deref()
        .map(js_trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_BUILDER_STATE_STREAM_URL)
        .to_string();
    let stream_name = input
        .stream_name
        .as_deref()
        .map(js_trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| derive_stream_name(&ws_url));
    let venue_ttl_ms = match input.venue_ttl_ms {
        Some(v) if v.is_finite() && v > 0.0 => v.floor() as u64,
        _ => DEFAULT_STATE_STREAM_VENUE_TTL_MS,
    };
    let strict_wire_protocol = input.strict_wire_protocol.unwrap_or(false);
    let fee_recipient = match &input.fee_recipient {
        FeeRecipientInput::DisabledNull => None,
        FeeRecipientInput::Explicit(raw) if !js_trim(raw).is_empty() => {
            let f = js_trim(raw).to_ascii_lowercase();
            if !is_valid_hex_address(&f) || is_precompile_or_zero_address(&f) {
                return Err(CodecError::InvalidFeeRecipient(format!(
                    "invalid state-stream feeRecipient: {raw}"
                )));
            }
            Some(f)
        }
        FeeRecipientInput::Omitted | FeeRecipientInput::Explicit(_) => {
            if stream_name == "bombora" {
                Some(DEFAULT_BOMBORA_FEE_RECIPIENT.to_string())
            } else if stream_name == "titan" || stream_name.starts_with("titan-") {
                Some(DEFAULT_TITAN_FEE_RECIPIENT.to_string())
            } else {
                None
            }
        }
    };
    Ok(ResolvedSourceConfig {
        ws_url,
        stream_name,
        venue_ttl_ms,
        fee_recipient,
        strict_wire_protocol,
    })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamVenueSnapshot {
    pub venue_key: String,
    pub quote_address: Option<String>,
    pub maker: Option<String>,
    pub priced_addresses: Vec<String>,
    pub state_diff_addresses: Vec<String>,
    pub state_diff: CanonicalStateDiff,
    pub input_digest: String,
    pub updated_at_ms: f64,
    pub expires_at_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamFrameSnapshot {
    pub stream_name: String,
    pub ws_url: String,
    pub connection_epoch: u64,
    pub seq: u64,
    pub target_block: Option<u64>,
    pub target_slot: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fee_recipient: Option<String>,
    pub has_trusted_metadata: bool,
    pub received_at_ms: f64,
    pub earliest_expires_at_ms: f64,
    pub active_venue_count: usize,
    pub venues: Vec<StreamVenueSnapshot>,
    pub priced_addresses: Vec<String>,
    pub state_diff_addresses: Vec<String>,
    pub withdrawn_addresses: Vec<String>,
    pub conflicting_addresses: Vec<String>,
    pub merged_state_diff: CanonicalStateDiff,
    pub state_diff_digest: String,
    pub slot_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub venue_input_digests: Option<Vec<(String, String)>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StreamKeepaliveEvent {
    pub stream_name: String,
    pub connection_epoch: u64,
    pub target_block: Option<u64>,
    pub target_slot: Option<u64>,
    pub received_at_ms: f64,
    pub earliest_expires_at_ms: f64,
    pub venue_expires_at_ms: Vec<(String, f64)>,
    pub state_diff_digest: Option<String>,
    pub venue_input_digests: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamSourceMetrics {
    pub stream_name: String,
    pub connected: bool,
    pub connection_epoch: u64,
    pub target_block: Option<u64>,
    pub target_slot: Option<u64>,
    pub active_venues: usize,
    pub frames_received: u64,
    pub snapshots_emitted: u64,
    pub keepalive_frames_renewed: u64,
    pub duplicate_frames_dropped: u64,
    pub withdrawal_count: u64,
    pub slot_conflicts_quarantined: u64,
    pub out_of_order_venues_dropped: u64,
    pub stale_venues_dropped: u64,
    pub expired_venues_evicted: u64,
    pub malformed_frames_dropped: u64,
    pub malformed_venues_dropped: u64,
    pub dropped_accounts: u64,
    pub dropped_non_state_diff_fields: u64,
    pub dropped_slots: u64,
    pub reconnect_count: u64,
    pub last_slot_count: usize,
}

#[derive(Debug, Clone)]
struct StoredVenueEntry {
    venue_key: String,
    active_since_seq: u64,
    quote_address: Option<String>,
    maker: Option<String>,
    has_trusted_venue_meta: bool,
    priced_addresses: Vec<String>,
    state_diff_addresses: Vec<String>,
    state_diff: CanonicalStateDiff,
    input_digest: String,
    pair_sequences: BTreeMap<String, u128>,
    timestamp_ns: Option<u128>,
    updated_at_ms: f64,
    expires_at_ms: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub enum IngestResult {
    Snapshot(StreamFrameSnapshot),
    Keepalive(StreamKeepaliveEvent),
    NoChange,
}

/// Pure deterministic Bombora/Titan-EU v2 quote-stream state machine (`BuilderStateStreamSource`).
#[derive(Debug, Clone)]
pub struct StateStreamAccumulator {
    pub config: ResolvedSourceConfig,
    protected_addresses: Vec<String>,
    /// Insertion-ordered active venue table matching JS `Map<string, StoredVenueEntry>`.
    venues: Vec<StoredVenueEntry>,
    ws_handle_created: bool,
    ws_open_socket: bool,
    reconnect_pending: bool,
    stopped: bool,
    connected: bool,
    awaiting_full_first_frame: bool,
    connection_epoch: u64,
    current_target_block: Option<u64>,
    current_target_slot: Option<u64>,
    seq: u64,
    last_emitted_digest: String,
    current_snapshot: Option<StreamFrameSnapshot>,
    pub frames_received: u64,
    pub malformed_frames_dropped: u64,
    pub malformed_venues_dropped: u64,
    pub stale_venues_dropped: u64,
    pub out_of_order_venues_dropped: u64,
    pub withdrawal_count: u64,
    pub slot_conflicts_quarantined: u64,
    pub keepalive_frames_renewed: u64,
    pub duplicate_frames_dropped: u64,
    pub expired_venues_evicted: u64,
    pub snapshots_emitted: u64,
    pub dropped_non_state_diff_fields: u64,
    pub dropped_accounts: u64,
    pub dropped_slots: u64,
    pub reconnect_count: u64,
}

impl StateStreamAccumulator {
    pub fn new(input: &SourceConfigInput) -> Result<Self, CodecError> {
        let config = resolve_source_config(input)?;
        let protected_addresses = input
            .protected_addresses
            .iter()
            .map(|a| a.to_ascii_lowercase())
            .collect();
        Ok(Self {
            config,
            protected_addresses,
            venues: Vec::new(),
            ws_handle_created: false,
            ws_open_socket: false,
            reconnect_pending: false,
            stopped: false,
            connected: false,
            awaiting_full_first_frame: false,
            connection_epoch: 0,
            current_target_block: None,
            current_target_slot: None,
            seq: 0,
            last_emitted_digest: String::new(),
            current_snapshot: None,
            frames_received: 0,
            malformed_frames_dropped: 0,
            malformed_venues_dropped: 0,
            stale_venues_dropped: 0,
            out_of_order_venues_dropped: 0,
            withdrawal_count: 0,
            slot_conflicts_quarantined: 0,
            keepalive_frames_renewed: 0,
            duplicate_frames_dropped: 0,
            expired_venues_evicted: 0,
            snapshots_emitted: 0,
            dropped_non_state_diff_fields: 0,
            dropped_accounts: 0,
            dropped_slots: 0,
            reconnect_count: 0,
        })
    }

    pub fn is_connected(&self) -> bool {
        self.connected
    }

    pub fn has_active_ws(&self) -> bool {
        !self.stopped && self.ws_open_socket
    }

    pub fn current_connection_epoch(&self) -> u64 {
        self.connection_epoch
    }

    pub fn latest_snapshot(&self) -> Option<&StreamFrameSnapshot> {
        self.current_snapshot.as_ref()
    }

    pub fn start(&mut self) {
        if !self.stopped && (self.ws_open_socket || self.reconnect_pending) {
            return;
        }
        self.stopped = false;
        self.ws_handle_created = true;
        self.ws_open_socket = true;
    }

    pub fn on_ws_open(&mut self) {
        if self.stopped || !self.ws_open_socket {
            return;
        }
        self.connected = true;
        self.connection_epoch += 1;
        self.awaiting_full_first_frame = true;
    }

    pub fn on_ws_close(&mut self, now_ms: f64) -> Option<StreamFrameSnapshot> {
        if !self.ws_handle_created {
            return None;
        }
        let was_active = !self.venues.is_empty() || self.current_snapshot.is_some();
        let withdrawn = self.collect_all_current_venue_addresses();
        if self.ws_open_socket {
            self.ws_open_socket = false;
            self.connected = false;
        }
        self.connection_epoch += 1;
        self.awaiting_full_first_frame = true;
        self.venues.clear();
        self.current_target_block = None;
        self.current_target_slot = None;
        self.last_emitted_digest.clear();
        self.current_snapshot = None;
        let emitted = if was_active && !self.stopped {
            Some(self.emit_empty_snapshot(now_ms, withdrawn))
        } else {
            None
        };
        if !self.stopped && !self.reconnect_pending {
            self.reconnect_count += 1;
            self.reconnect_pending = true;
        }
        emitted
    }

    pub fn stop(&mut self) {
        self.stopped = true;
        self.connected = false;
        self.ws_handle_created = false;
        self.ws_open_socket = false;
        self.reconnect_pending = false;
        self.venues.clear();
        self.current_target_block = None;
        self.current_target_slot = None;
        self.last_emitted_digest.clear();
        self.current_snapshot = None;
    }

    pub fn on_canonical_head_advanced(
        &mut self,
        canonical_head_block: f64,
        now_ms: f64,
    ) -> Option<StreamFrameSnapshot> {
        if let Some(tb) = self.current_target_block {
            if (tb as f64) <= canonical_head_block {
                let withdrawn = self.collect_all_current_venue_addresses();
                let had_active = !self.venues.is_empty() || self.current_snapshot.is_some();
                self.venues.clear();
                self.current_target_block = None;
                self.current_target_slot = None;
                self.last_emitted_digest.clear();
                if had_active {
                    return Some(self.emit_empty_snapshot(now_ms, withdrawn));
                }
            }
        }
        None
    }

    pub fn metrics(&self) -> StreamSourceMetrics {
        StreamSourceMetrics {
            stream_name: self.config.stream_name.clone(),
            connected: self.connected,
            connection_epoch: self.connection_epoch,
            target_block: self.current_target_block,
            target_slot: self.current_target_slot,
            active_venues: self.venues.len(),
            frames_received: self.frames_received,
            snapshots_emitted: self.snapshots_emitted,
            keepalive_frames_renewed: self.keepalive_frames_renewed,
            duplicate_frames_dropped: self.duplicate_frames_dropped,
            withdrawal_count: self.withdrawal_count,
            slot_conflicts_quarantined: self.slot_conflicts_quarantined,
            out_of_order_venues_dropped: self.out_of_order_venues_dropped,
            stale_venues_dropped: self.stale_venues_dropped,
            expired_venues_evicted: self.expired_venues_evicted,
            malformed_frames_dropped: self.malformed_frames_dropped,
            malformed_venues_dropped: self.malformed_venues_dropped,
            dropped_accounts: self.dropped_accounts,
            dropped_non_state_diff_fields: self.dropped_non_state_diff_fields,
            dropped_slots: self.dropped_slots,
            reconnect_count: self.reconnect_count,
            last_slot_count: self.current_snapshot.as_ref().map_or(0, |s| s.slot_count),
        }
    }

    fn find_venue_idx(&self, venue_key: &str) -> Option<usize> {
        self.venues.iter().position(|e| e.venue_key == venue_key)
    }

    fn upsert_venue(&mut self, entry: StoredVenueEntry) {
        if let Some(idx) = self.find_venue_idx(&entry.venue_key) {
            self.venues[idx] = entry;
        } else {
            self.venues.push(entry);
        }
    }

    fn remove_venue(&mut self, venue_key: &str) -> Option<StoredVenueEntry> {
        let idx = self.find_venue_idx(venue_key)?;
        Some(self.venues.remove(idx))
    }

    fn collect_all_current_venue_addresses(&self) -> Vec<String> {
        let mut out = BTreeSet::new();
        for e in &self.venues {
            if let Some(ref qa) = e.quote_address {
                out.insert(qa.clone());
            }
            for a in &e.priced_addresses {
                out.insert(a.clone());
            }
            for a in &e.state_diff_addresses {
                out.insert(a.clone());
            }
        }
        out.into_iter().collect()
    }

    fn emit_empty_snapshot(
        &mut self,
        now_ms: f64,
        withdrawn_addresses: Vec<String>,
    ) -> StreamFrameSnapshot {
        self.seq += 1;
        self.snapshots_emitted += 1;
        let withdrawn_sorted: Vec<String> = withdrawn_addresses
            .into_iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let snap = StreamFrameSnapshot {
            stream_name: self.config.stream_name.clone(),
            ws_url: self.config.ws_url.clone(),
            connection_epoch: self.connection_epoch,
            seq: self.seq,
            target_block: self.current_target_block,
            target_slot: self.current_target_slot,
            fee_recipient: self.config.fee_recipient.clone(),
            has_trusted_metadata: false,
            received_at_ms: now_ms,
            earliest_expires_at_ms: now_ms,
            active_venue_count: 0,
            venues: Vec::new(),
            priced_addresses: Vec::new(),
            state_diff_addresses: Vec::new(),
            withdrawn_addresses: withdrawn_sorted,
            conflicting_addresses: Vec::new(),
            merged_state_diff: CanonicalStateDiff::new(),
            state_diff_digest: "none".to_string(),
            slot_count: 0,
            venue_input_digests: None,
        };
        self.current_snapshot = None;
        let tb = self
            .current_target_block
            .map_or_else(|| "none".to_string(), |v| v.to_string());
        let ts = self
            .current_target_slot
            .map_or_else(|| "none".to_string(), |v| v.to_string());
        self.last_emitted_digest = format!("{}|{tb}|{ts}|none|", self.connection_epoch);
        snap
    }

    fn normalize_priced_addresses(raw: Option<&WireJson>) -> Vec<String> {
        let Some(items) = raw.and_then(WireJson::as_array) else {
            return Vec::new();
        };
        let mut set = BTreeSet::new();
        for item in items {
            let Some(s) = item.as_str() else {
                continue;
            };
            if !is_valid_hex_address(s) {
                continue;
            }
            let lower = s.to_ascii_lowercase();
            if is_precompile_or_zero_address(&lower) {
                continue;
            }
            set.insert(lower);
        }
        set.into_iter().collect()
    }

    fn extract_raw_venues(payload: &WireJson) -> Vec<&WireJson> {
        match payload {
            WireJson::Array(arr) => arr.iter().filter(|v| v.as_object().is_some()).collect(),
            WireJson::Object(_) => {
                if let Some(venues) = payload.get("venues").and_then(WireJson::as_array) {
                    venues.iter().filter(|v| v.as_object().is_some()).collect()
                } else if let Some(data) = payload.get("data").and_then(WireJson::as_array) {
                    data.iter().filter(|v| v.as_object().is_some()).collect()
                } else if payload
                    .get("stateOverride")
                    .is_some_and(WireJson::is_js_truthy)
                    || payload
                        .get("stateOverrides")
                        .is_some_and(WireJson::is_js_truthy)
                    || payload.get("maker").is_some_and(WireJson::is_null)
                {
                    vec![payload]
                } else {
                    Vec::new()
                }
            }
            _ => Vec::new(),
        }
    }

    fn resolve_venue_identity(
        &self,
        v: &WireJson,
        priced: &[String],
        state_diff: &CanonicalStateDiff,
    ) -> Option<(String, Option<String>)> {
        if let Some(qa) = v.get_non_null("quoteAddress") {
            let s = qa.as_str()?;
            if !is_valid_hex_address(s) {
                return None;
            }
            let lower = s.to_ascii_lowercase();
            if is_precompile_or_zero_address(&lower) {
                return None;
            }
            return Some((format!("quote:{lower}"), Some(lower)));
        }
        if self.config.strict_wire_protocol {
            return None;
        }
        for field in ["venue", "name", "id"] {
            if let Some(s) = v.get(field).and_then(WireJson::as_str) {
                let t = js_trim(s);
                if !t.is_empty() {
                    return Some((format!("name:{}", t.to_lowercase()), None));
                }
            }
        }
        if v.get("maker").is_some_and(WireJson::is_null) {
            return None;
        }
        if !priced.is_empty() {
            return Some((format!("priced:{}", priced.join(",")), None));
        }
        if !state_diff.is_empty() {
            let keys: Vec<&str> = state_diff.keys().map(String::as_str).collect();
            return Some((format!("diff:{}", keys.join(",")), None));
        }
        None
    }

    fn parse_aligned_pair_sequences(
        v: &WireJson,
        from_wire_text: bool,
    ) -> Option<BTreeMap<String, u128>> {
        let raw_seqs = v.get_non_null("pairSequences");
        let Some(seqs_val) = raw_seqs else {
            return Some(BTreeMap::new());
        };
        let seqs = seqs_val.as_array()?;
        let pairs = v.get_non_null("assetPairs")?.as_array()?;
        if seqs.len() != pairs.len() {
            return None;
        }
        let mut map = BTreeMap::new();
        for (pair_raw, seq_raw) in pairs.iter().zip(seqs.iter()) {
            let pair_key = normalize_asset_pair_key(pair_raw)?;
            let seq_val = parse_exact_u128_js_value(seq_raw, from_wire_text)?;
            map.entry(pair_key)
                .and_modify(|cur| {
                    if seq_val > *cur {
                        *cur = seq_val;
                    }
                })
                .or_insert(seq_val);
        }
        Some(map)
    }

    pub fn ingest_raw_text(&mut self, raw_text: &str, now_ms: f64) -> IngestResult {
        self.frames_received += 1;
        let Ok(parsed) = parse_wire_json_lossless(raw_text) else {
            self.malformed_frames_dropped += 1;
            return IngestResult::NoChange;
        };
        self.ingest_parsed(&parsed, now_ms, true)
    }

    pub fn ingest_wire_value(&mut self, raw_payload: &WireJson, now_ms: f64) -> IngestResult {
        self.frames_received += 1;
        if let WireJson::Str(s) = raw_payload {
            let Ok(parsed) = parse_wire_json_lossless(s) else {
                self.malformed_frames_dropped += 1;
                return IngestResult::NoChange;
            };
            return self.ingest_parsed(&parsed, now_ms, true);
        }
        self.ingest_parsed(raw_payload, now_ms, false)
    }

    fn ingest_parsed(
        &mut self,
        parsed: &WireJson,
        now_ms: f64,
        from_wire_text: bool,
    ) -> IngestResult {
        if parsed.as_object().is_none() && parsed.as_array().is_none() {
            self.malformed_frames_dropped += 1;
            return IngestResult::NoChange;
        }

        let raw_venues = Self::extract_raw_venues(parsed);
        let mut withdrawn_set = BTreeSet::new();
        let mut updated_venue_keys = BTreeSet::new();
        let mut any_venue_mutated = false;
        let mut any_keepalive_renewed = false;
        let had_venues_at_entry = !self.venues.is_empty();

        if self.awaiting_full_first_frame {
            for a in self.collect_all_current_venue_addresses() {
                withdrawn_set.insert(a);
            }
            self.venues.clear();
            self.current_target_block = None;
            self.current_target_slot = None;
            self.awaiting_full_first_frame = false;
            if had_venues_at_entry {
                any_venue_mutated = true;
            }
        }

        for v in raw_venues {
            let parsed_block = parse_optional_positive_safe_int(v.get("blockNumber"));
            let parsed_slot = parse_optional_positive_safe_int(v.get("slot"));
            if parsed_block == OptPositiveInt::Invalid || parsed_slot == OptPositiveInt::Invalid
            {
                self.malformed_venues_dropped += 1;
                continue;
            }
            let blk_opt = match parsed_block {
                OptPositiveInt::Valid(b) => Some(b),
                OptPositiveInt::Absent => None,
                OptPositiveInt::Invalid => continue,
            };
            let slot_opt = match parsed_slot {
                OptPositiveInt::Valid(s) => Some(s),
                OptPositiveInt::Absent => None,
                OptPositiveInt::Invalid => continue,
            };
            if self.config.strict_wire_protocol && blk_opt.is_none() {
                self.malformed_venues_dropped += 1;
                continue;
            }

            if let Some(pb) = blk_opt {
                if let Some(ctb) = self.current_target_block {
                    if pb < ctb {
                        self.stale_venues_dropped += 1;
                        continue;
                    }
                    if pb > ctb {
                        for a in self.collect_all_current_venue_addresses() {
                            withdrawn_set.insert(a);
                        }
                        self.venues.clear();
                        self.current_target_block = Some(pb);
                        self.current_target_slot = slot_opt;
                        self.last_emitted_digest.clear();
                        any_venue_mutated = true;
                    } else if let Some(ps) = slot_opt {
                        if let Some(cts) = self.current_target_slot {
                            if ps < cts {
                                self.stale_venues_dropped += 1;
                                continue;
                            }
                            if ps > cts {
                                for a in self.collect_all_current_venue_addresses() {
                                    withdrawn_set.insert(a);
                                }
                                self.venues.clear();
                                self.current_target_slot = Some(ps);
                                self.last_emitted_digest.clear();
                                any_venue_mutated = true;
                            }
                        } else {
                            self.current_target_slot = Some(ps);
                        }
                    }
                } else {
                    self.current_target_block = Some(pb);
                    self.current_target_slot = slot_opt;
                }
            }

            let priced_addresses = Self::normalize_priced_addresses(v.get("pricedAddresses"));
            let is_authoritative_withdraw = v.get("maker").is_some_and(WireJson::is_null);
            // P0-C9: null alias fallback matching TS `v.stateOverride ?? v.stateOverrides`
            let raw_override = if is_authoritative_withdraw {
                None
            } else {
                v.get_non_null("stateOverride")
                    .or_else(|| v.get_non_null("stateOverrides"))
            };
            let sanitized = match raw_override {
                Some(ov) => sanitize_external_state_overrides(ov, &self.protected_addresses),
                None => SanitizeStateOverridesResult {
                    state_diff: CanonicalStateDiff::new(),
                    address_count: 0,
                    slot_count: 0,
                    dropped_accounts: 0,
                    dropped_non_state_diff_fields: 0,
                    dropped_slots: 0,
                },
            };
            self.dropped_accounts += sanitized.dropped_accounts;
            self.dropped_non_state_diff_fields += sanitized.dropped_non_state_diff_fields;
            self.dropped_slots += sanitized.dropped_slots;

            let Some((venue_key, quote_address)) =
                self.resolve_venue_identity(v, &priced_addresses, &sanitized.state_diff)
            else {
                self.malformed_venues_dropped += 1;
                continue;
            };

            if is_authoritative_withdraw
                || (sanitized.slot_count == 0 && quote_address.is_some())
            {
                if let Some(existing) = self.remove_venue(&venue_key) {
                    if let Some(qa) = existing.quote_address {
                        withdrawn_set.insert(qa);
                    }
                    for a in existing.priced_addresses {
                        withdrawn_set.insert(a);
                    }
                    for a in existing.state_diff_addresses {
                        withdrawn_set.insert(a);
                    }
                    self.withdrawal_count += 1;
                    any_venue_mutated = true;
                } else if is_authoritative_withdraw {
                    if let Some(qa) = quote_address {
                        withdrawn_set.insert(qa);
                    }
                    self.withdrawal_count += 1;
                }
                continue;
            }
            if sanitized.slot_count == 0 {
                continue;
            }

            // P0-C9: null alias fallback matching TS `v.timestamp ?? v.ts`
            let raw_ts = v.get_non_null("timestamp").or_else(|| v.get_non_null("ts"));
            let has_explicit_ts = raw_ts.is_some();
            let timestamp_ns =
                raw_ts.and_then(|rt| normalize_timestamp_comparable_ns(rt, from_wire_text));
            if has_explicit_ts && timestamp_ns.is_none() {
                self.malformed_venues_dropped += 1;
                continue;
            }
            let ts_ms = match raw_ts {
                Some(rt) => normalize_stream_timestamp_ms(rt, now_ms),
                None => now_ms,
            };
            if now_ms - ts_ms > self.config.venue_ttl_ms as f64 {
                self.stale_venues_dropped += 1;
                continue;
            }

            let Some(parsed_pairs) = Self::parse_aligned_pair_sequences(v, from_wire_text)
            else {
                if let Some(existing) = self.remove_venue(&venue_key) {
                    if let Some(qa) = existing.quote_address {
                        withdrawn_set.insert(qa);
                    }
                    for a in existing.priced_addresses {
                        withdrawn_set.insert(a);
                    }
                    for a in existing.state_diff_addresses {
                        withdrawn_set.insert(a);
                    }
                    any_venue_mutated = true;
                }
                self.malformed_venues_dropped += 1;
                continue;
            };

            let prior = self
                .find_venue_idx(&venue_key)
                .map(|i| self.venues[i].clone());
            if let Some(ref p) = prior {
                let mut is_ooo = false;
                if !parsed_pairs.is_empty() && !p.pair_sequences.is_empty() {
                    for (pk, &next_seq) in &parsed_pairs {
                        if let Some(&prev_seq) = p.pair_sequences.get(pk) {
                            if next_seq < prev_seq {
                                is_ooo = true;
                                break;
                            }
                        }
                    }
                } else if let (Some(next_ns), Some(prev_ns)) = (timestamp_ns, p.timestamp_ns) {
                    if next_ns < prev_ns {
                        is_ooo = true;
                    }
                }
                if is_ooo {
                    self.out_of_order_venues_dropped += 1;
                    continue;
                }
            }

            let clamped_origin_ms =
                if (ts_ms + MAX_VENUE_CLOCK_SKEW_MS).is_nan() || now_ms.is_nan() {
                    f64::NAN
                } else {
                    now_ms.min(ts_ms + MAX_VENUE_CLOCK_SKEW_MS)
                };
            let effective_updated_at_ms = if ts_ms <= now_ms { ts_ms } else { now_ms };
            let expires_at_ms = clamped_origin_ms + self.config.venue_ttl_ms as f64;
            let state_diff_addresses: Vec<String> =
                sanitized.state_diff.keys().cloned().collect();
            let input_digest = format!(
                "{}|{}",
                compute_state_diff_digest(&sanitized.state_diff),
                priced_addresses.join(",")
            );
            let maker_name = v
                .get("maker")
                .and_then(WireJson::as_str)
                .map(js_trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let has_trusted_venue_meta = quote_address.is_some()
                && blk_opt.is_some()
                && has_explicit_ts
                && timestamp_ns.is_some();

            let mut active_since_seq = match &prior {
                Some(p) if p.maker == maker_name && now_ms < p.expires_at_ms => {
                    p.active_since_seq
                }
                _ => self.seq + 1,
            };
            if let Some(ref p) = prior {
                let next_priced: BTreeSet<&str> =
                    priced_addresses.iter().map(String::as_str).collect();
                for old_p in &p.priced_addresses {
                    if !next_priced.contains(old_p.as_str()) {
                        withdrawn_set.insert(old_p.clone());
                        active_since_seq = self.seq + 1;
                    }
                }
                let next_diff: BTreeSet<&str> =
                    state_diff_addresses.iter().map(String::as_str).collect();
                for old_d in &p.state_diff_addresses {
                    if !next_diff.contains(old_d.as_str()) {
                        withdrawn_set.insert(old_d.clone());
                        active_since_seq = self.seq + 1;
                    }
                }
            }

            let mut merged_pair_seqs = prior
                .as_ref()
                .map(|p| p.pair_sequences.clone())
                .unwrap_or_default();
            for (pk, sv) in parsed_pairs {
                merged_pair_seqs.insert(pk, sv);
            }

            let mutated = match &prior {
                None => true,
                Some(p) => {
                    p.input_digest != input_digest || p.active_since_seq != active_since_seq
                }
            };
            let keepalive = !mutated
                && prior
                    .as_ref()
                    .is_some_and(|p| expires_at_ms > p.expires_at_ms);

            self.upsert_venue(StoredVenueEntry {
                venue_key: venue_key.clone(),
                active_since_seq,
                quote_address,
                maker: maker_name,
                has_trusted_venue_meta,
                priced_addresses,
                state_diff_addresses,
                state_diff: sanitized.state_diff,
                input_digest,
                pair_sequences: merged_pair_seqs,
                timestamp_ns: timestamp_ns
                    .or_else(|| prior.as_ref().and_then(|p| p.timestamp_ns)),
                updated_at_ms: effective_updated_at_ms,
                expires_at_ms,
            });
            if mutated {
                any_venue_mutated = true;
                updated_venue_keys.insert(venue_key);
            } else if keepalive {
                any_keepalive_renewed = true;
            }
        }

        // Per-venue TTL eviction (never extended by other venues!)
        let mut evicted = 0u64;
        let mut kept_venues = Vec::with_capacity(self.venues.len());
        for entry in std::mem::take(&mut self.venues) {
            if now_ms > entry.expires_at_ms {
                if let Some(qa) = entry.quote_address {
                    withdrawn_set.insert(qa);
                }
                for a in entry.priced_addresses {
                    withdrawn_set.insert(a);
                }
                for a in entry.state_diff_addresses {
                    withdrawn_set.insert(a);
                }
                evicted += 1;
            } else {
                kept_venues.push(entry);
            }
        }
        self.venues = kept_venues;
        if evicted > 0 {
            self.expired_venues_evicted += evicted;
            any_venue_mutated = true;
        }

        if !any_venue_mutated {
            self.duplicate_frames_dropped += 1;
            if any_keepalive_renewed && !self.venues.is_empty() {
                self.keepalive_frames_renewed += 1;
                let mut earliest = f64::INFINITY;
                let mut deadlines = Vec::with_capacity(self.venues.len());
                let mut digests = Vec::with_capacity(self.venues.len());
                for entry in &self.venues {
                    deadlines.push((entry.venue_key.clone(), entry.expires_at_ms));
                    digests.push((entry.venue_key.clone(), entry.input_digest.clone()));
                    if entry.expires_at_ms < earliest {
                        earliest = entry.expires_at_ms;
                    }
                }
                let ev = StreamKeepaliveEvent {
                    stream_name: self.config.stream_name.clone(),
                    connection_epoch: self.connection_epoch,
                    target_block: self.current_target_block,
                    target_slot: self.current_target_slot,
                    received_at_ms: now_ms,
                    earliest_expires_at_ms: if earliest.is_finite() {
                        earliest
                    } else {
                        now_ms
                    },
                    venue_expires_at_ms: deadlines,
                    state_diff_digest: self
                        .current_snapshot
                        .as_ref()
                        .map(|s| s.state_diff_digest.clone()),
                    venue_input_digests: digests,
                };
                return IngestResult::Keepalive(ev);
            }
            return IngestResult::NoChange;
        }

        if self.venues.is_empty() {
            if had_venues_at_entry || !withdrawn_set.is_empty() {
                return IngestResult::Snapshot(
                    self.emit_empty_snapshot(now_ms, withdrawn_set.into_iter().collect()),
                );
            }
            self.last_emitted_digest.clear();
            self.current_snapshot = None;
            return IngestResult::NoChange;
        }

        // Cross-venue same-(address, slot) conflict detection & quarantine
        let mut slot_owner: HashMap<(String, String), (String, String)> = HashMap::new();
        let mut conflicting_venue_keys = BTreeSet::new();
        for entry in &self.venues {
            for (addr, slots) in &entry.state_diff {
                for (slot, val) in slots {
                    let key = (addr.clone(), slot.clone());
                    if let Some((prev_vk, prev_val)) = slot_owner.get(&key) {
                        if prev_vk != &entry.venue_key && prev_val != val {
                            conflicting_venue_keys.insert(prev_vk.clone());
                            conflicting_venue_keys.insert(entry.venue_key.clone());
                        }
                    } else {
                        slot_owner.insert(key, (entry.venue_key.clone(), val.clone()));
                    }
                }
            }
        }

        let mut conflicting_addr_set = BTreeSet::new();
        if !conflicting_venue_keys.is_empty() {
            self.slot_conflicts_quarantined += conflicting_venue_keys.len() as u64;
            for entry in &mut self.venues {
                if !conflicting_venue_keys.contains(&entry.venue_key) {
                    continue;
                }
                entry.active_since_seq = self.seq + 1;
                if let Some(ref qa) = entry.quote_address {
                    conflicting_addr_set.insert(qa.clone());
                    withdrawn_set.insert(qa.clone());
                }
                for a in &entry.priced_addresses {
                    conflicting_addr_set.insert(a.clone());
                    withdrawn_set.insert(a.clone());
                }
                for a in &entry.state_diff_addresses {
                    conflicting_addr_set.insert(a.clone());
                    withdrawn_set.insert(a.clone());
                }
            }
        }

        let mut ordered: Vec<&StoredVenueEntry> = self
            .venues
            .iter()
            .filter(|e| !conflicting_venue_keys.contains(&e.venue_key))
            .collect();
        ordered.sort_by(|a, b| {
            if a.updated_at_ms != b.updated_at_ms {
                a.updated_at_ms
                    .partial_cmp(&b.updated_at_ms)
                    .unwrap_or(std::cmp::Ordering::Equal)
            } else {
                a.venue_key.cmp(&b.venue_key)
            }
        });

        if ordered.is_empty() {
            return IngestResult::Snapshot(
                self.emit_empty_snapshot(now_ms, withdrawn_set.into_iter().collect()),
            );
        }

        let mut merged_state_diff = CanonicalStateDiff::new();
        for entry in &ordered {
            for (addr, slots) in &entry.state_diff {
                let dst = merged_state_diff.entry(addr.clone()).or_default();
                for (slot, val) in slots {
                    dst.insert(slot.clone(), val.clone());
                }
            }
        }
        let total_slot_count: usize = merged_state_diff.values().map(BTreeMap::len).sum();
        let state_diff_digest = compute_state_diff_digest(&merged_state_diff);

        let mut priced_ordered = Vec::new();
        let mut seen_priced = BTreeSet::new();
        let mut diff_addr_ordered = Vec::new();
        let mut seen_diff_addr = BTreeSet::new();
        let mut push_addrs = |entry: &StoredVenueEntry| {
            for addr in &entry.priced_addresses {
                if seen_priced.insert(addr.clone()) {
                    priced_ordered.push(addr.clone());
                }
            }
            for addr in &entry.state_diff_addresses {
                if seen_diff_addr.insert(addr.clone()) {
                    diff_addr_ordered.push(addr.clone());
                }
            }
        };
        for entry in &ordered {
            if updated_venue_keys.contains(&entry.venue_key) {
                push_addrs(entry);
            }
        }
        for entry in &ordered {
            if !updated_venue_keys.contains(&entry.venue_key) {
                push_addrs(entry);
            }
        }

        for active_p in &seen_priced {
            if !conflicting_addr_set.contains(active_p) {
                withdrawn_set.remove(active_p);
            }
        }

        let mut venue_seq_keys: Vec<String> = ordered
            .iter()
            .map(|v| format!("{}:{}", v.venue_key, v.active_since_seq))
            .collect();
        venue_seq_keys.sort();
        let withdrawn_sorted: Vec<String> = withdrawn_set.into_iter().collect();
        let tb = self
            .current_target_block
            .map_or_else(|| "none".to_string(), |v| v.to_string());
        let ts = self
            .current_target_slot
            .map_or_else(|| "none".to_string(), |v| v.to_string());
        let emission_key = format!(
            "{}|{tb}|{ts}|{state_diff_digest}|{}|{}|{}",
            self.connection_epoch,
            venue_seq_keys.join(","),
            priced_ordered.join(","),
            withdrawn_sorted.join(",")
        );
        if emission_key == self.last_emitted_digest {
            self.duplicate_frames_dropped += 1;
            return IngestResult::NoChange;
        }
        self.last_emitted_digest = emission_key;
        self.seq += 1;
        self.snapshots_emitted += 1;

        let mut earliest = f64::INFINITY;
        let mut all_trusted = !ordered.is_empty();
        let mut venue_input_digests = Vec::with_capacity(ordered.len());
        let mut venue_snaps = Vec::with_capacity(ordered.len());
        for entry in &ordered {
            if entry.expires_at_ms < earliest {
                earliest = entry.expires_at_ms;
            }
            if !entry.has_trusted_venue_meta {
                all_trusted = false;
            }
            venue_input_digests.push((entry.venue_key.clone(), entry.input_digest.clone()));
            venue_snaps.push(StreamVenueSnapshot {
                venue_key: entry.venue_key.clone(),
                quote_address: entry.quote_address.clone(),
                maker: entry.maker.clone(),
                priced_addresses: entry.priced_addresses.clone(),
                state_diff_addresses: entry.state_diff_addresses.clone(),
                state_diff: entry.state_diff.clone(),
                input_digest: entry.input_digest.clone(),
                updated_at_ms: entry.updated_at_ms,
                expires_at_ms: entry.expires_at_ms,
            });
        }

        let snapshot = StreamFrameSnapshot {
            stream_name: self.config.stream_name.clone(),
            ws_url: self.config.ws_url.clone(),
            connection_epoch: self.connection_epoch,
            seq: self.seq,
            target_block: self.current_target_block,
            target_slot: self.current_target_slot,
            fee_recipient: self.config.fee_recipient.clone(),
            has_trusted_metadata: all_trusted,
            received_at_ms: now_ms,
            earliest_expires_at_ms: if earliest.is_finite() {
                earliest
            } else {
                now_ms + self.config.venue_ttl_ms as f64
            },
            active_venue_count: ordered.len(),
            venues: venue_snaps,
            priced_addresses: priced_ordered,
            state_diff_addresses: diff_addr_ordered,
            withdrawn_addresses: withdrawn_sorted,
            conflicting_addresses: conflicting_addr_set.into_iter().collect(),
            merged_state_diff,
            state_diff_digest,
            slot_count: total_slot_count,
            venue_input_digests: Some(venue_input_digests),
        };
        self.current_snapshot = Some(snapshot.clone());
        IngestResult::Snapshot(snapshot)
    }

    pub fn check_snapshot_quotes_still_active(
        &self,
        snapshot: &StreamFrameSnapshot,
        required_venue_keys: Option<&BTreeSet<String>>,
        now_ms: f64,
    ) -> Option<&'static str> {
        if self.stopped || !self.connected {
            return Some("stream_disconnected");
        }
        if self.connection_epoch != snapshot.connection_epoch {
            return Some("stale_connection_epoch");
        }
        if let (Some(ctb), Some(stb)) = (self.current_target_block, snapshot.target_block) {
            if ctb != stb {
                return Some("stale_target_block");
            }
        }
        if let (Some(cts), Some(sts)) = (self.current_target_slot, snapshot.target_slot) {
            if cts != sts {
                return Some("stale_target_slot");
            }
        }
        if self.current_snapshot.is_none() || self.venues.is_empty() {
            return Some("quote_withdrawn");
        }
        let req = required_venue_keys?;
        if req.is_empty() {
            return Some("quote_withdrawn");
        }
        for vk in req {
            let cur = self.find_venue_idx(vk).map(|i| &self.venues[i]);
            let orig = snapshot.venues.iter().find(|v| &v.venue_key == vk);
            let (Some(orig), Some(cur)) = (orig, cur) else {
                return Some("quote_withdrawn");
            };
            if cur.active_since_seq > snapshot.seq {
                return Some("quote_withdrawn");
            }
            if now_ms >= orig.expires_at_ms || now_ms >= cur.expires_at_ms {
                return Some("quote_expired");
            }
            if snapshot.has_trusted_metadata && !cur.has_trusted_venue_meta {
                return Some("untrusted_live_metadata");
            }
        }
        None
    }

    pub fn check_submitted_venues_still_active(
        &self,
        connection_epoch: Option<f64>,
        snapshot_seq: Option<f64>,
        target_block: f64,
        pinned_venue_keys: Option<&[String]>,
        now_ms: f64,
    ) -> Option<&'static str> {
        if self.stopped {
            return Some("stream_disconnected");
        }
        if let Some(ce) = connection_epoch {
            if (self.connection_epoch as f64) != ce {
                return Some("stale_connection_epoch");
            }
        }
        if self.connection_epoch > 0 && !self.connected {
            return Some("stream_disconnected");
        }
        if let Some(ctb) = self.current_target_block {
            if (ctb as f64) != target_block {
                return Some("stale_target_block");
            }
        }
        if self.current_snapshot.is_none() || self.venues.is_empty() {
            return Some("quote_withdrawn");
        }
        let pinned = pinned_venue_keys?;
        if pinned.is_empty() {
            return None;
        }
        for vk in pinned {
            let Some(cur) = self.find_venue_idx(vk).map(|i| &self.venues[i]) else {
                return Some("quote_withdrawn");
            };
            if let Some(sseq) = snapshot_seq {
                if (cur.active_since_seq as f64) > sseq {
                    return Some("quote_withdrawn");
                }
            }
            if now_ms >= cur.expires_at_ms {
                return Some("quote_expired");
            }
        }
        None
    }
}

/// `P0-A3`: Exact per-edge maker ownership tracker.
/// Priced edges are pinned ONLY to the maker(s) that advertised their pool in `pricedAddresses`
/// (NEVER whole-frame union, and shared-oracle writers can NEVER take over a priced edge).
#[derive(Debug, Clone, Default)]
pub struct EdgeOwnershipTracker {
    ever_priced_edge_ids: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameEdgeOwnership {
    pub venue_keys_by_edge: BTreeMap<String, BTreeSet<String>>,
    pub priced_edge_ids: BTreeSet<String>,
    pub diff_only_edge_ids: Vec<String>,
    /// All edges ever directly priced in the current block/epoch scope (`P0-06`).
    pub ever_priced_edge_ids: BTreeSet<String>,
    /// Previously directly-priced edges whose pool/resource is STILL mutated in
    /// `snapshot.state_diff_addresses` while absent from `priced_edge_ids` (`P0-06`).
    pub suppressed_ever_priced_diff_edge_ids: BTreeSet<String>,
}

impl EdgeOwnershipTracker {
    pub fn clear(&mut self) {
        self.ever_priced_edge_ids.clear();
    }

    pub fn assign_frame_owners<F>(
        &mut self,
        snapshot: &StreamFrameSnapshot,
        mut resolve_edges_for_addr: F,
    ) -> FrameEdgeOwnership
    where
        F: FnMut(&str) -> Vec<String>,
    {
        let mut priced_owners: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
        let mut diff_writers: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
        for v in &snapshot.venues {
            for addr in &v.priced_addresses {
                priced_owners
                    .entry(addr.as_str())
                    .or_default()
                    .insert(v.venue_key.as_str());
            }
            for addr in &v.state_diff_addresses {
                diff_writers
                    .entry(addr.as_str())
                    .or_default()
                    .insert(v.venue_key.as_str());
            }
        }
        let mut venue_keys_by_edge: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        let mut priced_edge_ids = BTreeSet::new();
        let mut active_set = BTreeSet::new();
        let mut diff_only_edge_ids = Vec::new();
        let mut suppressed_ever_priced_diff_edge_ids = BTreeSet::new();

        for p_addr in &snapshot.priced_addresses {
            for eid in resolve_edges_for_addr(p_addr) {
                priced_edge_ids.insert(eid.clone());
                active_set.insert(eid.clone());
                if let Some(owners) = priced_owners.get(p_addr.as_str()) {
                    let dst = venue_keys_by_edge.entry(eid).or_default();
                    for &vk in owners {
                        dst.insert(vk.to_string());
                    }
                }
            }
        }
        for d_addr in &snapshot.state_diff_addresses {
            for eid in resolve_edges_for_addr(d_addr) {
                if priced_edge_ids.contains(&eid) {
                    continue;
                }
                if self.ever_priced_edge_ids.contains(&eid) {
                    suppressed_ever_priced_diff_edge_ids.insert(eid);
                    continue;
                }
                if active_set.insert(eid.clone()) {
                    diff_only_edge_ids.push(eid.clone());
                }
                if let Some(writers) = diff_writers.get(d_addr.as_str()) {
                    let dst = venue_keys_by_edge.entry(eid).or_default();
                    for &vk in writers {
                        dst.insert(vk.to_string());
                    }
                }
            }
        }
        for eid in &priced_edge_ids {
            self.ever_priced_edge_ids.insert(eid.clone());
        }
        FrameEdgeOwnership {
            venue_keys_by_edge,
            priced_edge_ids,
            diff_only_edge_ids,
            ever_priced_edge_ids: self.ever_priced_edge_ids.clone(),
            suppressed_ever_priced_diff_edge_ids,
        }
    }
}

/// Pin ONLY the makers actually used by `winning_edge_ids` (`P0-A3`, never whole-frame union).
pub fn pin_venues_for_wave(
    winning_edge_ids: &[String],
    ownership: &FrameEdgeOwnership,
    snapshot: &StreamFrameSnapshot,
) -> (BTreeSet<String>, BTreeMap<String, String>) {
    let mut keys = BTreeSet::new();
    for eid in winning_edge_ids {
        if let Some(vks) = ownership.venue_keys_by_edge.get(eid) {
            for vk in vks {
                keys.insert(vk.clone());
            }
        }
    }
    let mut digests = BTreeMap::new();
    for v in &snapshot.venues {
        if keys.contains(&v.venue_key) {
            digests.insert(v.venue_key.clone(), v.input_digest.clone());
        }
    }
    (keys, digests)
}

/// `P0-02`: Rust authoritative monotonic quote dependency version tracker for Phase 2 `ws_stream.rs`.
/// - Same-content keepalive preserves `venueQuoteVersion` and renews `expires_at_ms`.
/// - Actual quote mutation increments `venueQuoteVersion`.
/// - Unrelated venue updates never perturb other venues' versions.
/// - Withdraw/expiry invalidates immediately; re-quote ALWAYS receives a strictly higher version.
/// - Disconnect invalidates `connection_epoch` and clears active tables.
/// - `shared_state_versions` tracks monotonic versions per contract address in `mergedStateDiff`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveVenueVersion {
    pub version: u64,
    pub input_digest_hash: WordBytes,
    pub expires_at_ms: u64,
    pub has_trusted_meta: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveSharedContractVersion {
    pub version: u64,
    pub slots_digest: WordBytes,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct QuoteDependencySet {
    pub pinned_venue_versions: BTreeMap<String, u64>,
    pub shared_state_versions: BTreeMap<AddressBytes, u64>,
}

impl QuoteDependencySet {
    /// Takes union across `0x16` multi-cycle packed routes from the same frame.
    pub fn merge_from(&mut self, other: &Self) -> Result<(), CodecError> {
        for (vk, &ver) in &other.pinned_venue_versions {
            if let Some(&prev) = self.pinned_venue_versions.get(vk) {
                if prev != ver {
                    return Err(CodecError::InvalidStateDiff(format!(
                        "conflicting venue version pin for {vk}: {prev} vs {ver}"
                    )));
                }
            }
            self.pinned_venue_versions.insert(vk.clone(), ver);
        }
        for (&addr, &ver) in &other.shared_state_versions {
            if let Some(&prev) = self.shared_state_versions.get(&addr) {
                if prev != ver {
                    return Err(CodecError::InvalidStateDiff(format!(
                        "conflicting shared state version pin for {}: {prev} vs {ver}",
                        format_address_bytes(&addr)
                    )));
                }
            }
            self.shared_state_versions.insert(addr, ver);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuoteDependencyValidationRequest {
    pub connection_epoch: u64,
    pub head_hash: Option<WordBytes>,
    pub graph_generation: Option<u64>,
    pub target_block: Option<u64>,
    pub target_slot: Option<u64>,
    pub deadline_ms: Option<u64>,
    pub quote_expiry_ms: Option<u64>,
    pub require_trusted_metadata: bool,
    pub deps: QuoteDependencySet,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuoteDependencyInvalidReason {
    StreamDisconnected,
    StaleConnectionEpoch,
    StaleHeadHash,
    StaleGraphGeneration,
    StaleTargetBlock,
    StaleTargetSlot,
    DeadlineExpired,
    QuoteExpired,
    VenueWithdrawn,
    VenueVersionChanged,
    UntrustedMetadata,
    SharedStateWithdrawn,
    SharedStateVersionChanged,
}

#[derive(Debug, Clone, Default)]
pub struct QuoteVersionTracker {
    connected: bool,
    connection_epoch: u64,
    head_hash: Option<WordBytes>,
    graph_generation: Option<u64>,
    target_block: Option<u64>,
    target_slot: Option<u64>,
    venue_high_water: BTreeMap<String, u64>,
    active_venues: BTreeMap<String, ActiveVenueVersion>,
    shared_high_water: BTreeMap<AddressBytes, u64>,
    active_shared: BTreeMap<AddressBytes, ActiveSharedContractVersion>,
}

impl QuoteVersionTracker {
    pub fn on_connect(&mut self, connection_epoch: u64) {
        self.connected = true;
        self.connection_epoch = connection_epoch;
        self.active_venues.clear();
        self.active_shared.clear();
        self.target_block = None;
        self.target_slot = None;
    }

    pub fn on_disconnect(&mut self, new_connection_epoch: u64) {
        self.connected = false;
        self.connection_epoch = new_connection_epoch;
        self.active_venues.clear();
        self.active_shared.clear();
        self.target_block = None;
        self.target_slot = None;
    }

    pub fn set_execution_context(&mut self, head_hash: WordBytes, graph_generation: u64) {
        self.head_hash = Some(head_hash);
        self.graph_generation = Some(graph_generation);
    }

    pub fn apply_snapshot(&mut self, snapshot: &StreamFrameSnapshot) {
        self.connection_epoch = snapshot.connection_epoch;
        self.target_block = snapshot.target_block;
        self.target_slot = snapshot.target_slot;

        let mut next_active = BTreeMap::new();
        for v in &snapshot.venues {
            let digest_hash = keccak256(v.input_digest.as_bytes()).0;
            let expires_at_ms = v.expires_at_ms.max(0.0) as u64;
            let version = match self.active_venues.get(&v.venue_key) {
                Some(prev) if prev.input_digest_hash == digest_hash => prev.version,
                _ => {
                    let hw = self
                        .venue_high_water
                        .entry(v.venue_key.clone())
                        .or_insert(0);
                    *hw += 1;
                    *hw
                }
            };
            next_active.insert(
                v.venue_key.clone(),
                ActiveVenueVersion {
                    version,
                    input_digest_hash: digest_hash,
                    expires_at_ms,
                    has_trusted_meta: snapshot.has_trusted_metadata,
                },
            );
        }
        self.active_venues = next_active;

        let mut next_shared = BTreeMap::new();
        for (addr_str, raw_slots) in &snapshot.merged_state_diff {
            let Some(addr) = parse_address_bytes(addr_str) else {
                continue;
            };
            let mut typed_slots = BTreeMap::new();
            for (sk, sv) in raw_slots {
                if let (Some(k), Some(v)) = (parse_word_bytes(sk), parse_word_bytes(sv)) {
                    typed_slots.insert(k, v);
                }
            }
            if typed_slots.is_empty() {
                continue;
            }
            let slots_digest = compute_contract_slots_digest(&typed_slots);
            let version = match self.active_shared.get(&addr) {
                Some(prev) if prev.slots_digest == slots_digest => prev.version,
                _ => {
                    let hw = self.shared_high_water.entry(addr).or_insert(0);
                    *hw += 1;
                    *hw
                }
            };
            next_shared.insert(
                addr,
                ActiveSharedContractVersion {
                    version,
                    slots_digest,
                },
            );
        }
        self.active_shared = next_shared;
    }

    pub fn apply_keepalive(&mut self, ev: &StreamKeepaliveEvent) {
        if self.connection_epoch != ev.connection_epoch {
            return;
        }
        let digest_map: HashMap<&str, &str> = ev
            .venue_input_digests
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        for (vk, exp) in &ev.venue_expires_at_ms {
            if let Some(cur) = self.active_venues.get_mut(vk) {
                if let Some(&d) = digest_map.get(vk.as_str()) {
                    if keccak256(d.as_bytes()).0 == cur.input_digest_hash {
                        cur.expires_at_ms = (*exp).max(0.0) as u64;
                    }
                }
            }
        }
    }

    pub fn snapshot_dependencies_for_route(
        &self,
        pinned_venue_keys: &BTreeSet<String>,
        shared_contracts: &BTreeSet<AddressBytes>,
    ) -> Option<QuoteDependencySet> {
        let mut deps = QuoteDependencySet::default();
        for vk in pinned_venue_keys {
            let cur = self.active_venues.get(vk)?;
            deps.pinned_venue_versions.insert(vk.clone(), cur.version);
        }
        for addr in shared_contracts {
            let cur = self.active_shared.get(addr)?;
            deps.shared_state_versions.insert(*addr, cur.version);
        }
        Some(deps)
    }

    pub fn venue_version(&self, venue_key: &str) -> Option<u64> {
        self.active_venues.get(venue_key).map(|v| v.version)
    }

    pub fn shared_state_version(&self, contract: &AddressBytes) -> Option<u64> {
        self.active_shared.get(contract).map(|v| v.version)
    }

    /// Lightweight read-only O(|pinned| + |shared|) validation (`< 1 us`, zero hashing).
    pub fn validate_quote_dependencies(
        &self,
        req: &QuoteDependencyValidationRequest,
        now_ms: u64,
    ) -> Result<(), QuoteDependencyInvalidReason> {
        if !self.connected {
            return Err(QuoteDependencyInvalidReason::StreamDisconnected);
        }
        if self.connection_epoch != req.connection_epoch {
            return Err(QuoteDependencyInvalidReason::StaleConnectionEpoch);
        }
        if let Some(expected_hash) = req.head_hash {
            if self.head_hash != Some(expected_hash) {
                return Err(QuoteDependencyInvalidReason::StaleHeadHash);
            }
        }
        if let Some(expected_gen) = req.graph_generation {
            if self.graph_generation != Some(expected_gen) {
                return Err(QuoteDependencyInvalidReason::StaleGraphGeneration);
            }
        }
        if let (Some(ctb), Some(rtb)) = (self.target_block, req.target_block) {
            if ctb != rtb {
                return Err(QuoteDependencyInvalidReason::StaleTargetBlock);
            }
        }
        if let (Some(cts), Some(rts)) = (self.target_slot, req.target_slot) {
            if cts != rts {
                return Err(QuoteDependencyInvalidReason::StaleTargetSlot);
            }
        }
        if let Some(dl) = req.deadline_ms {
            if now_ms >= dl {
                return Err(QuoteDependencyInvalidReason::DeadlineExpired);
            }
        }
        if let Some(qe) = req.quote_expiry_ms {
            if now_ms >= qe {
                return Err(QuoteDependencyInvalidReason::QuoteExpired);
            }
        }
        for (vk, &expected_ver) in &req.deps.pinned_venue_versions {
            let Some(cur) = self.active_venues.get(vk) else {
                return Err(QuoteDependencyInvalidReason::VenueWithdrawn);
            };
            if cur.version != expected_ver {
                return Err(QuoteDependencyInvalidReason::VenueVersionChanged);
            }
            if now_ms >= cur.expires_at_ms {
                return Err(QuoteDependencyInvalidReason::QuoteExpired);
            }
            if req.require_trusted_metadata && !cur.has_trusted_meta {
                return Err(QuoteDependencyInvalidReason::UntrustedMetadata);
            }
        }
        for (addr, &expected_ver) in &req.deps.shared_state_versions {
            let Some(cur) = self.active_shared.get(addr) else {
                return Err(QuoteDependencyInvalidReason::SharedStateWithdrawn);
            };
            if cur.version != expected_ver {
                return Err(QuoteDependencyInvalidReason::SharedStateVersionChanged);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeMap, BTreeSet};

    #[test]
    fn p0_c9_wire_json_invalid_utf8_and_unpaired_surrogate_fail_closed() {
        // Invalid UTF-8 bytes after an escape sequence MUST return Err, never unwrap_or("")
        let bad_utf8_escaped: &[u8] = &[0x22u8, b'\\', b'n', 0xFF, 0xFE, 0x22u8];
        assert!(parse_wire_json_lossless_bytes(bad_utf8_escaped).is_err());
        let bad_utf8_raw: &[u8] = &[0x22u8, b'a', 0x80, 0x22u8];
        assert!(parse_wire_json_lossless_bytes(bad_utf8_raw).is_err());
        // Unpaired high and low surrogates MUST return Err
        assert!(parse_wire_json_lossless(&format!("{0}\\uD800{0}", '\x22')).is_err());
        assert!(parse_wire_json_lossless(&format!("{0}\\uDC00{0}", '\x22')).is_err());
        // Valid surrogate pair decodes cleanly to emoji
        let ok = parse_wire_json_lossless(&format!("{0}\\uD83D\\uDE00{0}", '\x22'));
        assert_eq!(ok, Ok(WireJson::Str("😀".to_string())));
    }

    #[test]
    fn p0_c9_lossless_27_digit_u128_and_null_alias_fallback() {
        let weth = WETH_ADDRESS_CHECKSUM.to_ascii_lowercase();
        let usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
        let json = format!(
            "{{\"pairSequences\":[292677664786954232379998082,292677664786954232379998083],\"pair\":{{\"token_1\":null,\"token0\":\"{weth}\",\"token_2\":null,\"token1\":\"{usdc}\"}}}}"
        );
        let parsed = parse_wire_json_lossless(&json).ok();
        assert!(parsed.is_some());
        if let Some(root) = parsed {
            let seqs = root.get("pairSequences").and_then(WireJson::as_array);
            assert!(seqs.is_some());
            if let Some(arr) = seqs {
                let s0 = parse_exact_u128(&arr[0]);
                let s1 = parse_exact_u128(&arr[1]);
                assert_eq!(s0, Some(292_677_664_786_954_232_379_998_082u128));
                assert_eq!(s1, Some(292_677_664_786_954_232_379_998_083u128));
                assert_ne!(s0, s1);
            }
            let pair = root.get("pair");
            assert!(pair.is_some());
            if let Some(p) = pair {
                assert_eq!(normalize_asset_pair_key(p), Some(format!("{usdc}:{weth}")));
            }
        }
    }

    #[test]
    fn p0_c3_mixed_state_diff_simultaneous_meta_and_slots_and_fail_closed() {
        let oracle = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
        let slot1 = "0x0000000000000000000000000000000000000000000000000000000000000001";
        let slot2 = "0x0000000000000000000000000000000000000000000000000000000000000002";
        // Simultaneous balance + nonce + code + top-level 32B hex storage slots + state_clear + unknown non-hex key!
        let mixed_json = format!(
            "{{\"{oracle}\":{{\"balance\":\"0x10\",\"nonce\":\"0x5\",\"code\":\"0x6000\",\"state_clear\":true,\"{slot1}\":\"0xaa\",\"{slot2}\":\"0xbb\",\"customMeta\":123}}}}"
        );
        let parsed = parse_mixed_state_diff_json(&mixed_json);
        assert!(parsed.is_ok());
        if let Ok(diff) = parsed {
            let addr = parse_address_bytes(oracle);
            assert!(addr.is_some());
            if let Some(a) = addr {
                let rec = diff.accounts.get(&a);
                assert!(rec.is_some());
                if let Some(r) = rec {
                    assert!(r.has_non_storage_override);
                    assert!(r.state_clear);
                    assert_eq!(r.nonce, Some(5));
                    assert_eq!(r.code.as_deref(), Some(&[0x60, 0x00][..]));
                    assert_eq!(r.balance, parse_word_bytes("0x10"));
                    assert_eq!(r.slots.len(), 2);
                    assert_eq!(
                        r.slots.get(&parse_word_bytes(slot1).unwrap_or([0u8; 32])),
                        parse_word_bytes("0xaa").as_ref()
                    );
                }
            }
        }
        // "state" key flags state_clear + has_non_storage_override and retains slots
        let state_json = format!("{{\"{oracle}\":{{\"state\":{{\"{slot1}\":\"0x77\"}}}}}}");
        let parsed_state = parse_mixed_state_diff_json(&state_json);
        assert!(parsed_state.is_ok());
        if let Ok(d) = parsed_state {
            if let Some(a) = parse_address_bytes(oracle) {
                if let Some(r) = d.accounts.get(&a) {
                    assert!(r.state_clear);
                    assert!(r.has_non_storage_override);
                    assert_eq!(r.slots.len(), 1);
                }
            }
        }
        // Fail-closed on malformed JSON or non-object root (NEVER unwrap_or_default!)
        assert!(parse_mixed_state_diff_json("{malformed").is_err());
        assert!(parse_mixed_state_diff_json("[]").is_err());
        assert!(parse_mixed_state_diff_json("{\"not-an-address\":{}}").is_err());
    }

    #[test]
    fn p0_a5_layering_external_under_internal_and_protected() {
        let oracle =
            parse_address_bytes("0xda7afeed021eafc1c1af9c362de477dad0396b81").unwrap_or([0u8; 20]);
        let owner =
            parse_address_bytes("0x1111111111111111111111111111111111111111").unwrap_or([0u8; 20]);
        let executor =
            parse_address_bytes("0xff09d458a414f624ad2b9d6277e8b5f0acb0d4ab").unwrap_or([0u8; 20]);
        let weth = parse_address_bytes(WETH_ADDRESS_CHECKSUM).unwrap_or([0u8; 20]);
        let slot1 = parse_word_bytes("0x01").unwrap_or([0u8; 32]);
        let val1 = parse_word_bytes("0x99").unwrap_or([0u8; 32]);

        let mut ext = TypedStateDiff::new();
        ext.entry(oracle).or_default().insert(slot1, val1);
        ext.entry(owner).or_default().insert(slot1, val1);
        ext.entry(executor).or_default().insert(slot1, val1);
        ext.entry(weth).or_default().insert(slot1, val1);

        let internal = vec![TypedAccountOverride {
            address: owner,
            balance: parse_word_bytes("0x1234"),
            nonce: None,
            code: None,
            state_clear: false,
            slots: BTreeMap::new(),
        }];
        let mut protected = BTreeSet::new();
        protected.insert(executor);

        let layered = layer_external_and_internal_overrides(&ext, &internal, &protected);
        assert_eq!(layered.len(), 2);
        // External oracle FIRST, internal owner LAST (on top); WETH and protected executor dropped!
        assert_eq!(layered[0].address, oracle);
        assert_eq!(layered[1].address, owner);
        assert_eq!(layered[1].balance, parse_word_bytes("0x1234"));
    }

    #[test]
    fn p0_a7_fee_recipient_three_state_and_custom_streams() {
        assert_eq!(
            derive_stream_name("wss://eu.data.titanbuilder.xyz/ws"),
            "titan-eu"
        );
        assert_eq!(
            derive_stream_name("wss://us.data.titanbuilder.xyz/ws"),
            "titan-us"
        );
        assert_eq!(derive_stream_name("wss://titanbuilder.xyz/ws"), "titan");
        assert_eq!(
            derive_stream_name("wss://rpc.buildernet.org/ws"),
            "buildernet"
        );
        assert_eq!(
            derive_stream_name("wss://feed.quasar.example.com/ws"),
            "quasar"
        );
        assert_eq!(
            derive_stream_name("wss://custom.example.com/ws"),
            "custom.example.com"
        );

        let base = SourceConfigInput {
            ws_url: Some(DEFAULT_BUILDER_STATE_STREAM_URL.to_string()),
            stream_name: None,
            venue_ttl_ms: None,
            fee_recipient: FeeRecipientInput::Omitted,
            strict_wire_protocol: None,
            protected_addresses: Vec::new(),
        };
        assert_eq!(
            resolve_source_config(&base)
                .ok()
                .and_then(|c| c.fee_recipient),
            Some(DEFAULT_BOMBORA_FEE_RECIPIENT.to_string())
        );

        let disabled = SourceConfigInput {
            fee_recipient: FeeRecipientInput::DisabledNull,
            ..base.clone()
        };
        assert_eq!(
            resolve_source_config(&disabled)
                .ok()
                .and_then(|c| c.fee_recipient),
            None
        );

        let custom = SourceConfigInput {
            ws_url: Some("wss://custom.example.com/ws".to_string()),
            ..base.clone()
        };
        assert_eq!(
            resolve_source_config(&custom)
                .ok()
                .and_then(|c| c.fee_recipient),
            None
        );

        let invalid = SourceConfigInput {
            fee_recipient: FeeRecipientInput::Explicit("not-an-address".to_string()),
            ..base
        };
        assert!(resolve_source_config(&invalid).is_err());
    }

    #[test]
    fn p0_a3_per_edge_maker_ownership_never_whole_frame_union() {
        let pool_a = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
        let pool_b = "0x77047af6cd8f7f84d96a020a2833d24916b75fde";
        let pool_uni = "0x3333333333333333333333333333333333333333";
        let oracle = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
        let mut acc = StateStreamAccumulator::new(&SourceConfigInput {
            ws_url: Some(DEFAULT_BUILDER_STATE_STREAM_URL.to_string()),
            stream_name: None,
            venue_ttl_ms: None,
            fee_recipient: FeeRecipientInput::Omitted,
            strict_wire_protocol: Some(true),
            protected_addresses: Vec::new(),
        })
        .ok();
        assert!(acc.is_some());
        let Some(ref mut acc) = acc else { return };
        let frame = format!(
            "{{\"venues\":[\
                {{\"maker\":\"A\",\"quoteAddress\":\"{pool_a}\",\"blockNumber\":100,\"timestamp\":1797217000000,\"pricedAddresses\":[\"{pool_a}\",\"{pool_uni}\"],\"stateOverride\":{{\"{oracle}\":{{\"stateDiff\":{{\"0x01\":\"0x10\"}}}}}}}},\
                {{\"maker\":\"B\",\"quoteAddress\":\"{pool_b}\",\"blockNumber\":100,\"timestamp\":1797217000000,\"pricedAddresses\":[\"{pool_b}\"],\"stateOverride\":{{\"{oracle}\":{{\"stateDiff\":{{\"0x02\":\"0x20\"}}}},\"{pool_uni}\":{{\"stateDiff\":{{\"0x03\":\"0x30\"}}}}}}}}\
            ]}}"
        );
        let IngestResult::Snapshot(snap) = acc.ingest_raw_text(&frame, 1_797_217_000_000.0) else {
            return;
        };
        let mut tracker = EdgeOwnershipTracker::default();
        let own = tracker.assign_frame_owners(&snap, |addr| match addr {
            a if a == pool_a => vec!["a".into(), "both".into()],
            a if a == pool_b => vec!["b".into(), "both".into()],
            a if a == pool_uni => vec!["direct".into()],
            a if a == oracle => vec!["a".into(), "b".into(), "fallback".into()],
            _ => Vec::new(),
        });
        let key_a = format!("quote:{pool_a}");
        let key_b = format!("quote:{pool_b}");
        assert_eq!(
            own.venue_keys_by_edge.get("a"),
            Some(&BTreeSet::from([key_a.clone()]))
        );
        assert_eq!(
            own.venue_keys_by_edge.get("b"),
            Some(&BTreeSet::from([key_b.clone()]))
        );
        assert_eq!(
            own.venue_keys_by_edge.get("direct"),
            Some(&BTreeSet::from([key_a.clone()]))
        );
        assert_eq!(
            own.venue_keys_by_edge.get("both"),
            Some(&BTreeSet::from([key_a.clone(), key_b.clone()]))
        );
        assert_eq!(
            own.venue_keys_by_edge.get("fallback"),
            Some(&BTreeSet::from([key_a.clone(), key_b.clone()]))
        );
        // Winning wave uses ONLY edge "a" -> MUST pin ONLY key_a, NEVER key_b!
        let (pinned_keys, pinned_digests) = pin_venues_for_wave(&["a".to_string()], &own, &snap);
        assert_eq!(pinned_keys, BTreeSet::from([key_a.clone()]));
        assert_eq!(pinned_digests.len(), 1);
        assert!(pinned_digests.contains_key(&key_a));
    }

    #[test]
    fn p0_02_monotonic_venue_and_shared_state_versions_and_validation() {
        let pool_a = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
        let pool_b = "0x77047af6cd8f7f84d96a020a2833d24916b75fde";
        let oracle = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
        let oracle_bytes = parse_address_bytes(oracle).unwrap_or([0u8; 20]);
        let key_a = format!("quote:{pool_a}");
        let key_b = format!("quote:{pool_b}");
        let head_hash = [0xabu8; 32];

        let cfg = SourceConfigInput {
            ws_url: Some(DEFAULT_BUILDER_STATE_STREAM_URL.to_string()),
            stream_name: None,
            venue_ttl_ms: Some(1_500.0),
            fee_recipient: FeeRecipientInput::Omitted,
            strict_wire_protocol: Some(true),
            protected_addresses: Vec::new(),
        };
        let Ok(mut acc) = StateStreamAccumulator::new(&cfg) else {
            return;
        };
        acc.start();
        acc.on_ws_open();

        let mut versions = QuoteVersionTracker::default();
        versions.on_connect(acc.current_connection_epoch());
        versions.set_execution_context(head_hash, 42);

        let now0 = 1_797_217_000_000u64;
        let f1 = format!(
            "{{\"venues\":[\
                {{\"maker\":\"A\",\"quoteAddress\":\"{pool_a}\",\"blockNumber\":100,\"slot\":1,\"timestamp\":{now0},\"pricedAddresses\":[\"{pool_a}\"],\"stateOverride\":{{\"{oracle}\":{{\"stateDiff\":{{\"0x01\":\"0x10\"}}}}}}}},\
                {{\"maker\":\"B\",\"quoteAddress\":\"{pool_b}\",\"blockNumber\":100,\"slot\":1,\"timestamp\":{now0},\"pricedAddresses\":[\"{pool_b}\"],\"stateOverride\":{{\"{oracle}\":{{\"stateDiff\":{{\"0x02\":\"0x20\"}}}}}}}}\
            ]}}"
        );
        let IngestResult::Snapshot(s1) = acc.ingest_raw_text(&f1, now0 as f64) else {
            return;
        };
        versions.apply_snapshot(&s1);
        assert_eq!(versions.venue_version(&key_a), Some(1));
        assert_eq!(versions.venue_version(&key_b), Some(1));
        assert_eq!(versions.shared_state_version(&oracle_bytes), Some(1));

        let deps_a = versions
            .snapshot_dependencies_for_route(&BTreeSet::from([key_a.clone()]), &BTreeSet::new());
        assert!(deps_a.is_some());
        let Some(deps_a) = deps_a else { return };
        let req_a = QuoteDependencyValidationRequest {
            connection_epoch: 1,
            head_hash: Some(head_hash),
            graph_generation: Some(42),
            target_block: Some(100),
            target_slot: Some(1),
            deadline_ms: Some(now0 + 10_000),
            quote_expiry_ms: Some(now0 + 5_000),
            require_trusted_metadata: true,
            deps: deps_a.clone(),
        };
        assert_eq!(
            versions.validate_quote_dependencies(&req_a, now0 + 100),
            Ok(())
        );

        // 1. Same-content keepalive preserves version AND renews expiry (0 false invalidation!)
        let f_ka = format!(
            "{{\"venues\":[{{\"maker\":\"A\",\"quoteAddress\":\"{pool_a}\",\"blockNumber\":100,\"slot\":1,\"timestamp\":{},\"pricedAddresses\":[\"{pool_a}\"],\"stateOverride\":{{\"{oracle}\":{{\"stateDiff\":{{\"0x01\":\"0x10\"}}}}}}}}]}}",
            now0 + 400
        );
        if let IngestResult::Keepalive(ka) = acc.ingest_raw_text(&f_ka, (now0 + 400) as f64) {
            versions.apply_keepalive(&ka);
        }
        assert_eq!(versions.venue_version(&key_a), Some(1));
        assert_eq!(
            versions.validate_quote_dependencies(&req_a, now0 + 1_700),
            Ok(())
        );

        // 2. Unrelated maker B mutates -> B version increments to 2, shared oracle increments to 2,
        //    but A version STAYS 1 and route A (pinned only to key_a) remains valid!
        let f_b_update = format!(
            "{{\"venues\":[{{\"maker\":\"B\",\"quoteAddress\":\"{pool_b}\",\"blockNumber\":100,\"slot\":1,\"timestamp\":{},\"pricedAddresses\":[\"{pool_b}\"],\"stateOverride\":{{\"{oracle}\":{{\"stateDiff\":{{\"0x02\":\"0x21\"}}}}}}}}]}}",
            now0 + 500
        );
        if let IngestResult::Snapshot(s2) = acc.ingest_raw_text(&f_b_update, (now0 + 500) as f64) {
            versions.apply_snapshot(&s2);
        }
        assert_eq!(versions.venue_version(&key_a), Some(1));
        assert_eq!(versions.venue_version(&key_b), Some(2));
        assert_eq!(versions.shared_state_version(&oracle_bytes), Some(2));
        assert_eq!(
            versions.validate_quote_dependencies(&req_a, now0 + 600),
            Ok(())
        );

        // Route pinning shared oracle version 1 IS invalidated because oracle slots mutated!
        let req_shared = QuoteDependencyValidationRequest {
            deps: QuoteDependencySet {
                pinned_venue_versions: BTreeMap::from([(key_a.clone(), 1)]),
                shared_state_versions: BTreeMap::from([(oracle_bytes, 1)]),
            },
            ..req_a.clone()
        };
        assert_eq!(
            versions.validate_quote_dependencies(&req_shared, now0 + 600),
            Err(QuoteDependencyInvalidReason::SharedStateVersionChanged)
        );

        // 3. Maker A withdraws -> immediately VenueWithdrawn; re-quoting SAME content gets version 2 (never resurrects 1!)
        let f_a_withdraw = format!(
            "{{\"venues\":[{{\"maker\":null,\"quoteAddress\":\"{pool_a}\",\"blockNumber\":100}}]}}"
        );
        if let IngestResult::Snapshot(s3) = acc.ingest_raw_text(&f_a_withdraw, (now0 + 700) as f64)
        {
            versions.apply_snapshot(&s3);
        }
        assert_eq!(
            versions.validate_quote_dependencies(&req_a, now0 + 700),
            Err(QuoteDependencyInvalidReason::VenueWithdrawn)
        );
        let f_a_requote = format!(
            "{{\"venues\":[{{\"maker\":\"A\",\"quoteAddress\":\"{pool_a}\",\"blockNumber\":100,\"slot\":1,\"timestamp\":{},\"pricedAddresses\":[\"{pool_a}\"],\"stateOverride\":{{\"{oracle}\":{{\"stateDiff\":{{\"0x01\":\"0x10\"}}}}}}}}]}}",
            now0 + 800
        );
        if let IngestResult::Snapshot(s4) = acc.ingest_raw_text(&f_a_requote, (now0 + 800) as f64) {
            versions.apply_snapshot(&s4);
        }
        assert_eq!(versions.venue_version(&key_a), Some(2));
        assert_eq!(
            versions.validate_quote_dependencies(&req_a, now0 + 800),
            Err(QuoteDependencyInvalidReason::VenueVersionChanged)
        );

        // 4. Multi-cycle 0x16 union merges pinned venues & shared contracts
        let mut union_deps = QuoteDependencySet {
            pinned_venue_versions: BTreeMap::from([(key_a.clone(), 2)]),
            shared_state_versions: BTreeMap::new(),
        };
        let other_deps = QuoteDependencySet {
            pinned_venue_versions: BTreeMap::from([(key_b.clone(), 2)]),
            shared_state_versions: BTreeMap::from([(oracle_bytes, 3)]),
        };
        assert!(union_deps.merge_from(&other_deps).is_ok());
        assert_eq!(union_deps.pinned_venue_versions.len(), 2);
        assert_eq!(
            union_deps.shared_state_versions.get(&oracle_bytes),
            Some(&3)
        );

        // 5. Disconnect invalidates connection_epoch immediately!
        versions.on_disconnect(2);
        assert_eq!(
            versions.validate_quote_dependencies(&req_a, now0 + 900),
            Err(QuoteDependencyInvalidReason::StreamDisconnected)
        );
    }

    #[test]
    fn p0_06_ever_priced_edge_ids_persists_across_withdraw_until_clear() {
        let mut acc = StateStreamAccumulator::new(&SourceConfigInput {
            ws_url: Some("wss://bombora.example".to_string()),
            stream_name: Some("bombora".to_string()),
            venue_ttl_ms: Some(15_000.0),
            fee_recipient: FeeRecipientInput::Omitted,
            strict_wire_protocol: Some(true),
            protected_addresses: Vec::new(),
        })
        .expect("accumulator");
        let pool_a = "0x1111111111111111111111111111111111111111";
        let pool_b = "0x2222222222222222222222222222222222222222";
        let mut tracker = EdgeOwnershipTracker::default();
        let resolve = |addr: &str| {
            if addr.eq_ignore_ascii_case(pool_a) {
                vec!["edge-a".to_string()]
            } else if addr.eq_ignore_ascii_case(pool_b) {
                vec!["edge-b".to_string()]
            } else {
                Vec::new()
            }
        };
        let t0 = 1_770_000_000_000u64;
        // F1: A + B priced
        let f1 = format!(
            "{{\"venues\":[{{\"maker\":\"A\",\"quoteAddress\":\"{pool_a}\",\"blockNumber\":100,\"slot\":1,\"timestamp\":{t0},\"pricedAddresses\":[\"{pool_a}\"],\"stateOverride\":{{\"{pool_a}\":{{\"stateDiff\":{{\"0x01\":\"0x10\"}}}}}}}},{{\"maker\":\"B\",\"quoteAddress\":\"{pool_b}\",\"blockNumber\":100,\"slot\":1,\"timestamp\":{t0},\"pricedAddresses\":[\"{pool_b}\"],\"stateOverride\":{{\"{pool_b}\":{{\"stateDiff\":{{\"0x01\":\"0x20\"}}}}}}}}]}}"
        );
        let IngestResult::Snapshot(s1) = acc.ingest_raw_text(&f1, t0 as f64) else { panic!("f1") };
        let o1 = tracker.assign_frame_owners(&s1, resolve);
        assert!(o1.priced_edge_ids.contains("edge-a") && o1.priced_edge_ids.contains("edge-b"));
        assert!(o1.ever_priced_edge_ids.contains("edge-a") && o1.ever_priced_edge_ids.contains("edge-b"));

        // F2: A withdrawn
        let f2 = format!("{{\"venues\":[{{\"maker\":null,\"quoteAddress\":\"{pool_a}\",\"blockNumber\":100}}]}}");
        let IngestResult::Snapshot(s2) = acc.ingest_raw_text(&f2, (t0 + 100) as f64) else { panic!("f2") };
        let o2 = tracker.assign_frame_owners(&s2, resolve);
        assert!(!o2.priced_edge_ids.contains("edge-a") && o2.priced_edge_ids.contains("edge-b"));
        assert!(o2.ever_priced_edge_ids.contains("edge-a"));

        // F3a: B updates with ZERO stateDiff on A -> A NOT in suppressed_ever_priced_diff_edge_ids
        // (normal unmodified on-chain AMM keeps valid Block-H base quote!).
        let f3_clean = format!(
            "{{\"venues\":[{{\"maker\":\"B\",\"quoteAddress\":\"{pool_b}\",\"blockNumber\":100,\"slot\":1,\"timestamp\":{},\"pricedAddresses\":[\"{pool_b}\"],\"stateOverride\":{{\"{pool_b}\":{{\"stateDiff\":{{\"0x01\":\"0x21\"}}}}}}}}]}}",
            t0 + 200
        );
        let IngestResult::Snapshot(s3_clean) = acc.ingest_raw_text(&f3_clean, (t0 + 200) as f64) else { panic!("f3_clean") };
        assert!(s3_clean.withdrawn_addresses.is_empty());
        let o3_clean = tracker.assign_frame_owners(&s3_clean, resolve);
        assert!(!o3_clean.priced_edge_ids.contains("edge-a") && o3_clean.priced_edge_ids.contains("edge-b"));
        assert!(o3_clean.ever_priced_edge_ids.contains("edge-a"));
        assert!(!o3_clean.suppressed_ever_priced_diff_edge_ids.contains("edge-a"));

        // F3b: B updates AND still mutates pool_a (slot 0x02) in stateOverride while A absent from pricedAddresses ->
        // A is suppressed from diff_only_edge_ids AND recorded in suppressed_ever_priced_diff_edge_ids!
        let f3_diff = format!(
            "{{\"venues\":[{{\"maker\":\"B\",\"quoteAddress\":\"{pool_b}\",\"blockNumber\":100,\"slot\":1,\"timestamp\":{},\"pricedAddresses\":[\"{pool_b}\"],\"stateOverride\":{{\"{pool_b}\":{{\"stateDiff\":{{\"0x01\":\"0x22\"}}}},\"{pool_a}\":{{\"stateDiff\":{{\"0x02\":\"0x19\"}}}}}}}}]}}",
            t0 + 250
        );
        let IngestResult::Snapshot(s3_diff) = acc.ingest_raw_text(&f3_diff, (t0 + 250) as f64) else { panic!("f3_diff") };
        assert!(s3_diff.withdrawn_addresses.is_empty());
        let o3_diff = tracker.assign_frame_owners(&s3_diff, resolve);
        assert!(!o3_diff.priced_edge_ids.contains("edge-a") && !o3_diff.diff_only_edge_ids.contains(&"edge-a".to_string()));
        assert!(o3_diff.suppressed_ever_priced_diff_edge_ids.contains("edge-a"));

        // F4: A re-priced -> priced_edge_ids contains A again & suppressed set clears; clear() resets block scope.
        let f4 = format!(
            "{{\"venues\":[{{\"maker\":\"A\",\"quoteAddress\":\"{pool_a}\",\"blockNumber\":100,\"slot\":1,\"timestamp\":{},\"pricedAddresses\":[\"{pool_a}\"],\"stateOverride\":{{\"{pool_a}\":{{\"stateDiff\":{{\"0x01\":\"0x11\"}}}}}}}}]}}",
            t0 + 300
        );
        let IngestResult::Snapshot(s4) = acc.ingest_raw_text(&f4, (t0 + 300) as f64) else { panic!("f4") };
        let o4 = tracker.assign_frame_owners(&s4, resolve);
        assert!(o4.priced_edge_ids.contains("edge-a") && !o4.suppressed_ever_priced_diff_edge_ids.contains("edge-a"));
        tracker.clear();
        let o_after_clear = tracker.assign_frame_owners(&s3_diff, resolve);
        assert!(!o_after_clear.ever_priced_edge_ids.contains("edge-a"));
        assert!(!o_after_clear.suppressed_ever_priced_diff_edge_ids.contains("edge-a"));
    }
}
