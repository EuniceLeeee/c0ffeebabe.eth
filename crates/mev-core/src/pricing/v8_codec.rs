//! Pure-Rust V8 Structured Clone (v15) streaming & DOM binary codec (`#![forbid(unsafe_code)]`).
//!
//! Reads and writes the exact binary wire format used by Node's `node:v8` `serialize`/`deserialize`
//! in Stage 0 `price-continuation/` (`current.bin`, 918 MiB `baseline-*.bin`, and `delta-1..139.bin`),
//! supporting:
//! - Streaming single-pass decode + SHA-256 verification + byte-exact re-encode with O(depth) RAM
//!   (capable of processing multi-GB `baseline-*.bin` files without materializing a DOM tree).
//! - Full DOM decode (`V8Graph`) with exact `ObjectReference` resolution for `current.bin` and
//!   `delta-*.bin` typed extraction and native Rust serialization compatible with Node `v8.deserialize`.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Cursor, Read, Write};
use std::path::Path;

use num_bigint::{BigInt, Sign};
use sha2::{Digest, Sha256};

// V8 ValueSerializer tags (Chromium V8 `src/objects/value-serializer.cc`, wire version 15).
pub const V8_WIRE_VERSION_TAG: u8 = 0xff;
pub const V8_WIRE_VERSION_15: u32 = 15;

const TAG_PADDING: u8 = 0x00;
const TAG_UNDEFINED: u8 = b'_';
const TAG_NULL: u8 = b'0';
const TAG_TRUE: u8 = b'T';
const TAG_FALSE: u8 = b'F';
const TAG_INT32: u8 = b'I';
const TAG_UINT32: u8 = b'U';
const TAG_DOUBLE: u8 = b'N';
const TAG_BIGINT: u8 = b'Z';
const TAG_ONE_BYTE_STRING: u8 = b'"';
const TAG_UTF8_STRING: u8 = b'S';
const TAG_TWO_BYTE_STRING: u8 = b'c';
const TAG_OBJECT_REFERENCE: u8 = b'^';
const TAG_THE_HOLE: u8 = b'-';
const TAG_BEGIN_JS_OBJECT: u8 = b'o';
const TAG_END_JS_OBJECT: u8 = b'{';
const TAG_BEGIN_DENSE_ARRAY: u8 = b'A';
const TAG_END_DENSE_ARRAY: u8 = b'$';
const TAG_BEGIN_SPARSE_ARRAY: u8 = b'a';
const TAG_END_SPARSE_ARRAY: u8 = b'@';
const TAG_BEGIN_JS_MAP: u8 = b';';
const TAG_END_JS_MAP: u8 = b':';
const TAG_BEGIN_JS_SET: u8 = b'\'';
const TAG_END_JS_SET: u8 = b',';
const TAG_DATE: u8 = b'D';
const TAG_ARRAY_BUFFER: u8 = b'B';

/// Streaming V8 wire token preserving every wire-level representation bit for byte-exact roundtrip.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum V8Token {
    Version(u32),
    Padding,
    Undefined,
    Null,
    Bool(bool),
    Int32(i32),
    Uint32(u32),
    DoubleBits(u64),
    BigIntRaw { sign_negative: bool, le_bytes: Vec<u8> },
    OneByteString(Vec<u8>),
    Utf8String(Vec<u8>),
    TwoByteString(Vec<u8>),
    ObjectReference(u32),
    TheHole,
    DateBits(u64),
    ArrayBuffer(Vec<u8>),
    BeginObject { object_id: u32 },
    EndObject { num_properties: u32 },
    BeginDenseArray { object_id: u32, length: u32 },
    EndDenseArray { num_properties: u32, length: u32 },
    BeginSparseArray { object_id: u32, length: u32 },
    EndSparseArray { num_properties: u32, length: u32 },
    BeginMap { object_id: u32 },
    EndMap { entry_values: u32 },
    BeginSet { object_id: u32 },
    EndSet { num_entries: u32 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ContainerKind {
    Object { props: u32 },
    DenseArray { length: u32, elem_idx: u32, props: u32 },
    SparseArray { length: u32, props: u32 },
    Map { items: u32 },
    Set { items: u32 },
}

/// Decodes an unsigned LEB128 varint (up to 32-bit, matching V8 `ReadVarint<uint32_t>`).
fn read_varint_u32<R: Read>(r: &mut R) -> Result<u32, String> {
    let mut result: u32 = 0;
    let mut shift: u32 = 0;
    let mut byte = [0u8; 1];
    loop {
        r.read_exact(&mut byte)
            .map_err(|e| format!("v8 varint eof: {e}"))?;
        let b = byte[0];
        if shift >= 35 {
            return Err("v8 varint overflow".to_string());
        }
        result |= u32::from(b & 0x7f) << shift;
        if (b & 0x80) == 0 {
            return Ok(result);
        }
        shift += 7;
    }
}

/// Encodes an unsigned LEB128 varint (`uint32_t`).
fn write_varint_u32<W: Write>(w: &mut W, mut v: u32) -> io::Result<()> {
    let mut buf = [0u8; 5];
    let mut i = 0;
    while v >= 0x80 {
        buf[i] = ((v & 0x7f) as u8) | 0x80;
        v >>= 7;
        i += 1;
    }
    buf[i] = v as u8;
    w.write_all(&buf[..=i])
}

fn zigzag_decode_i32(u: u32) -> i32 {
    ((u >> 1) as i32) ^ -((u & 1) as i32)
}

fn zigzag_encode_i32(v: i32) -> u32 {
    ((v << 1) ^ (v >> 31)) as u32
}

fn read_u64_le<R: Read>(r: &mut R) -> Result<u64, String> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b)
        .map_err(|e| format!("v8 f64 eof: {e}"))?;
    Ok(u64::from_le_bytes(b))
}

fn read_bytes_exact<R: Read>(r: &mut R, len: usize) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)
        .map_err(|e| format!("v8 bytes({len}) eof: {e}"))?;
    Ok(buf)
}

/// Writes a single [`V8Token`] back to its exact V8 binary wire representation.
pub fn write_v8_token<W: Write>(w: &mut W, tok: &V8Token) -> io::Result<()> {
    match tok {
        V8Token::Version(v) => {
            w.write_all(&[V8_WIRE_VERSION_TAG])?;
            write_varint_u32(w, *v)
        }
        V8Token::Padding => w.write_all(&[TAG_PADDING]),
        V8Token::Undefined => w.write_all(&[TAG_UNDEFINED]),
        V8Token::Null => w.write_all(&[TAG_NULL]),
        V8Token::Bool(true) => w.write_all(&[TAG_TRUE]),
        V8Token::Bool(false) => w.write_all(&[TAG_FALSE]),
        V8Token::Int32(v) => {
            w.write_all(&[TAG_INT32])?;
            write_varint_u32(w, zigzag_encode_i32(*v))
        }
        V8Token::Uint32(v) => {
            w.write_all(&[TAG_UINT32])?;
            write_varint_u32(w, *v)
        }
        V8Token::DoubleBits(bits) => {
            w.write_all(&[TAG_DOUBLE])?;
            w.write_all(&bits.to_le_bytes())
        }
        V8Token::BigIntRaw {
            sign_negative,
            le_bytes,
        } => {
            w.write_all(&[TAG_BIGINT])?;
            let bitfield = ((le_bytes.len() as u32) << 1) | u32::from(*sign_negative);
            write_varint_u32(w, bitfield)?;
            w.write_all(le_bytes)
        }
        V8Token::OneByteString(bytes) => {
            w.write_all(&[TAG_ONE_BYTE_STRING])?;
            write_varint_u32(w, bytes.len() as u32)?;
            w.write_all(bytes)
        }
        V8Token::Utf8String(bytes) => {
            w.write_all(&[TAG_UTF8_STRING])?;
            write_varint_u32(w, bytes.len() as u32)?;
            w.write_all(bytes)
        }
        V8Token::TwoByteString(bytes) => {
            w.write_all(&[TAG_TWO_BYTE_STRING])?;
            write_varint_u32(w, bytes.len() as u32)?;
            w.write_all(bytes)
        }
        V8Token::ObjectReference(id) => {
            w.write_all(&[TAG_OBJECT_REFERENCE])?;
            write_varint_u32(w, *id)
        }
        V8Token::TheHole => w.write_all(&[TAG_THE_HOLE]),
        V8Token::DateBits(bits) => {
            w.write_all(&[TAG_DATE])?;
            w.write_all(&bits.to_le_bytes())
        }
        V8Token::ArrayBuffer(bytes) => {
            w.write_all(&[TAG_ARRAY_BUFFER])?;
            write_varint_u32(w, bytes.len() as u32)?;
            w.write_all(bytes)
        }
        V8Token::BeginObject { .. } => w.write_all(&[TAG_BEGIN_JS_OBJECT]),
        V8Token::EndObject { num_properties } => {
            w.write_all(&[TAG_END_JS_OBJECT])?;
            write_varint_u32(w, *num_properties)
        }
        V8Token::BeginDenseArray { length, .. } => {
            w.write_all(&[TAG_BEGIN_DENSE_ARRAY])?;
            write_varint_u32(w, *length)
        }
        V8Token::EndDenseArray {
            num_properties,
            length,
        } => {
            w.write_all(&[TAG_END_DENSE_ARRAY])?;
            write_varint_u32(w, *num_properties)?;
            write_varint_u32(w, *length)
        }
        V8Token::BeginSparseArray { length, .. } => {
            w.write_all(&[TAG_BEGIN_SPARSE_ARRAY])?;
            write_varint_u32(w, *length)
        }
        V8Token::EndSparseArray {
            num_properties,
            length,
        } => {
            w.write_all(&[TAG_END_SPARSE_ARRAY])?;
            write_varint_u32(w, *num_properties)?;
            write_varint_u32(w, *length)
        }
        V8Token::BeginMap { .. } => w.write_all(&[TAG_BEGIN_JS_MAP]),
        V8Token::EndMap { entry_values } => {
            w.write_all(&[TAG_END_JS_MAP])?;
            write_varint_u32(w, *entry_values)
        }
        V8Token::BeginSet { .. } => w.write_all(&[TAG_BEGIN_JS_SET]),
        V8Token::EndSet { num_entries } => {
            w.write_all(&[TAG_END_JS_SET])?;
            write_varint_u32(w, *num_entries)
        }
    }
}

/// Summary statistics produced by streaming a V8 payload.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct V8StreamStats {
    pub version: u32,
    pub total_tokens: u64,
    pub object_count: u32,
    pub object_references: u64,
    pub bigint_count: u64,
    pub string_count: u64,
}

/// Streaming single-pass V8 Structured Clone parser validating container structure and object IDs.
/// Invokes `on_token` for every wire token in exact wire order (O(nesting depth) memory!).
pub fn stream_parse_v8<R, F>(reader: &mut R, mut on_token: F) -> Result<V8StreamStats, String>
where
    R: Read,
    F: FnMut(&V8Token) -> Result<(), String>,
{
    let mut tag_buf = [0u8; 1];
    reader
        .read_exact(&mut tag_buf)
        .map_err(|e| format!("v8 header eof: {e}"))?;
    if tag_buf[0] != V8_WIRE_VERSION_TAG {
        return Err(format!("expected V8 version tag 0xff, got 0x{:02x}", tag_buf[0]));
    }
    let version = read_varint_u32(reader)?;
    let mut stats = V8StreamStats {
        version,
        total_tokens: 1,
        ..V8StreamStats::default()
    };
    on_token(&V8Token::Version(version))?;

    let mut stack: Vec<ContainerKind> = Vec::with_capacity(32);
    let mut next_object_id: u32 = 0;
    let mut root_parsed = false;

    loop {
        if root_parsed && stack.is_empty() {
            // Confirm EOF cleanly (allow trailing padding only if present, none expected in Node v8).
            let n = reader
                .read(&mut tag_buf)
                .map_err(|e| format!("v8 trailing read: {e}"))?;
            if n == 0 {
                break;
            }
            return Err(format!(
                "v8 unexpected trailing byte 0x{:02x} after root value",
                tag_buf[0]
            ));
        }

        reader
            .read_exact(&mut tag_buf)
            .map_err(|e| format!("v8 unexpected eof (depth={}): {e}", stack.len()))?;
        let tag = tag_buf[0];

        if tag == TAG_PADDING {
            stats.total_tokens += 1;
            on_token(&V8Token::Padding)?;
            continue;
        }

        // Check if current container closes on this tag.
        let closed = match (stack.last(), tag) {
            (Some(ContainerKind::Object { props }), TAG_END_JS_OBJECT) => {
                let expected = *props;
                let declared = read_varint_u32(reader)?;
                if declared * 2 != expected {
                    return Err(format!(
                        "v8 object property count mismatch: declared={declared}, seen_items={expected}"
                    ));
                }
                stack.pop();
                stats.total_tokens += 1;
                on_token(&V8Token::EndObject {
                    num_properties: declared,
                })?;
                true
            }
            (
                Some(ContainerKind::DenseArray {
                    length,
                    elem_idx,
                    props,
                }),
                TAG_END_DENSE_ARRAY,
            ) if *elem_idx == *length => {
                let expected_len = *length;
                let expected_props = *props;
                let declared_props = read_varint_u32(reader)?;
                let declared_len = read_varint_u32(reader)?;
                if declared_len != expected_len || declared_props * 2 != expected_props {
                    return Err(format!(
                        "v8 dense array end mismatch: len={declared_len}/{expected_len}, props={declared_props}*2/{expected_props}"
                    ));
                }
                stack.pop();
                stats.total_tokens += 1;
                on_token(&V8Token::EndDenseArray {
                    num_properties: declared_props,
                    length: declared_len,
                })?;
                true
            }
            (Some(ContainerKind::SparseArray { length, props }), TAG_END_SPARSE_ARRAY) => {
                let expected_len = *length;
                let expected_props = *props;
                let declared_props = read_varint_u32(reader)?;
                let declared_len = read_varint_u32(reader)?;
                if declared_len != expected_len || declared_props * 2 != expected_props {
                    return Err(format!(
                        "v8 sparse array end mismatch: len={declared_len}/{expected_len}, props={declared_props}*2/{expected_props}"
                    ));
                }
                stack.pop();
                stats.total_tokens += 1;
                on_token(&V8Token::EndSparseArray {
                    num_properties: declared_props,
                    length: declared_len,
                })?;
                true
            }
            (Some(ContainerKind::Map { items }), TAG_END_JS_MAP) => {
                let expected = *items;
                let declared = read_varint_u32(reader)?;
                if declared != expected {
                    return Err(format!(
                        "v8 map end mismatch: declared={declared}, seen={expected}"
                    ));
                }
                stack.pop();
                stats.total_tokens += 1;
                on_token(&V8Token::EndMap {
                    entry_values: declared,
                })?;
                true
            }
            (Some(ContainerKind::Set { items }), TAG_END_JS_SET) => {
                let expected = *items;
                let declared = read_varint_u32(reader)?;
                if declared != expected {
                    return Err(format!(
                        "v8 set end mismatch: declared={declared}, seen={expected}"
                    ));
                }
                stack.pop();
                stats.total_tokens += 1;
                on_token(&V8Token::EndSet {
                    num_entries: declared,
                })?;
                true
            }
            _ => false,
        };

        if closed {
            if stack.is_empty() {
                root_parsed = true;
            }
            continue;
        }

        // Account this value in the parent container BEFORE pushing any child container.
        if let Some(parent) = stack.last_mut() {
            match parent {
                ContainerKind::Object { props } => *props += 1,
                ContainerKind::DenseArray {
                    length,
                    elem_idx,
                    props,
                } => {
                    if *elem_idx < *length {
                        *elem_idx += 1;
                    } else {
                        *props += 1;
                    }
                }
                ContainerKind::SparseArray { props, .. } => *props += 1,
                ContainerKind::Map { items } => *items += 1,
                ContainerKind::Set { items } => *items += 1,
            }
        }

        let token = match tag {
            TAG_UNDEFINED => V8Token::Undefined,
            TAG_NULL => V8Token::Null,
            TAG_TRUE => V8Token::Bool(true),
            TAG_FALSE => V8Token::Bool(false),
            TAG_THE_HOLE => V8Token::TheHole,
            TAG_INT32 => V8Token::Int32(zigzag_decode_i32(read_varint_u32(reader)?)),
            TAG_UINT32 => V8Token::Uint32(read_varint_u32(reader)?),
            TAG_DOUBLE => V8Token::DoubleBits(read_u64_le(reader)?),
            TAG_BIGINT => {
                stats.bigint_count += 1;
                let bitfield = read_varint_u32(reader)?;
                let sign_negative = (bitfield & 1) != 0;
                let byte_len = (bitfield >> 1) as usize;
                let le_bytes = read_bytes_exact(reader, byte_len)?;
                V8Token::BigIntRaw {
                    sign_negative,
                    le_bytes,
                }
            }
            TAG_ONE_BYTE_STRING => {
                stats.string_count += 1;
                let len = read_varint_u32(reader)? as usize;
                V8Token::OneByteString(read_bytes_exact(reader, len)?)
            }
            TAG_UTF8_STRING => {
                stats.string_count += 1;
                let len = read_varint_u32(reader)? as usize;
                V8Token::Utf8String(read_bytes_exact(reader, len)?)
            }
            TAG_TWO_BYTE_STRING => {
                stats.string_count += 1;
                let len = read_varint_u32(reader)? as usize;
                V8Token::TwoByteString(read_bytes_exact(reader, len)?)
            }
            TAG_OBJECT_REFERENCE => {
                stats.object_references += 1;
                let id = read_varint_u32(reader)?;
                if id >= next_object_id {
                    return Err(format!(
                        "v8 invalid object reference id={id} >= allocated={next_object_id}"
                    ));
                }
                V8Token::ObjectReference(id)
            }
            TAG_DATE => {
                next_object_id += 1;
                V8Token::DateBits(read_u64_le(reader)?)
            }
            TAG_ARRAY_BUFFER => {
                next_object_id += 1;
                let len = read_varint_u32(reader)? as usize;
                V8Token::ArrayBuffer(read_bytes_exact(reader, len)?)
            }
            TAG_BEGIN_JS_OBJECT => {
                let id = next_object_id;
                next_object_id += 1;
                stack.push(ContainerKind::Object { props: 0 });
                V8Token::BeginObject { object_id: id }
            }
            TAG_BEGIN_DENSE_ARRAY => {
                let id = next_object_id;
                next_object_id += 1;
                let length = read_varint_u32(reader)?;
                stack.push(ContainerKind::DenseArray {
                    length,
                    elem_idx: 0,
                    props: 0,
                });
                V8Token::BeginDenseArray {
                    object_id: id,
                    length,
                }
            }
            TAG_BEGIN_SPARSE_ARRAY => {
                let id = next_object_id;
                next_object_id += 1;
                let length = read_varint_u32(reader)?;
                stack.push(ContainerKind::SparseArray { length, props: 0 });
                V8Token::BeginSparseArray {
                    object_id: id,
                    length,
                }
            }
            TAG_BEGIN_JS_MAP => {
                let id = next_object_id;
                next_object_id += 1;
                stack.push(ContainerKind::Map { items: 0 });
                V8Token::BeginMap { object_id: id }
            }
            TAG_BEGIN_JS_SET => {
                let id = next_object_id;
                next_object_id += 1;
                stack.push(ContainerKind::Set { items: 0 });
                V8Token::BeginSet { object_id: id }
            }
            other => {
                return Err(format!("unsupported V8 serialization tag 0x{other:02x}"));
            }
        };

        stats.total_tokens += 1;
        on_token(&token)?;

        if stack.is_empty() {
            root_parsed = true;
        }
    }

    stats.object_count = next_object_id;
    Ok(stats)
}

/// Converts a raw V8 BigInt payload into `num_bigint::BigInt`.
pub fn v8_bigint_to_num(sign_negative: bool, le_bytes: &[u8]) -> BigInt {
    if le_bytes.iter().all(|&b| b == 0) {
        return BigInt::from(0u8);
    }
    let sign = if sign_negative {
        Sign::Minus
    } else {
        Sign::Plus
    };
    BigInt::from_bytes_le(sign, le_bytes)
}

/// Converts `num_bigint::BigInt` to V8's 64-bit-limb little-endian BigInt wire representation.
pub fn num_to_v8_bigint(value: &BigInt) -> (bool, Vec<u8>) {
    let (sign, mut bytes) = value.to_bytes_le();
    if sign == Sign::NoSign {
        return (false, Vec::new());
    }
    while bytes.len() % 8 != 0 {
        bytes.push(0);
    }
    (sign == Sign::Minus, bytes)
}

/// Decodes Latin-1 (`OneByteString`) bytes into a Rust `String`.
pub fn one_byte_to_string(bytes: &[u8]) -> String {
    if bytes.is_ascii() {
        String::from_utf8_lossy(bytes).into_owned()
    } else {
        bytes.iter().map(|&b| char::from(b)).collect()
    }
}

/// Decodes UTF-16LE (`TwoByteString`) bytes into a Rust `String`.
pub fn two_byte_to_string(bytes: &[u8]) -> Result<String, String> {
    if !bytes.len().is_multiple_of(2) {
        return Err("invalid odd-length V8 TwoByteString".to_string());
    }
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&c| u16::from_le_bytes(c))
        .collect();
    Ok(String::from_utf16_lossy(&units))
}

/// Streaming checksummed continuation `.bin` file verifier & byte-exact roundtrip checker.
/// Format: `<64 lowercase hex sha256>\n<V8 v15 serialized payload>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContinuationFileRoundtripSummary {
    pub declared_sha256: String,
    pub actual_payload_sha256: String,
    pub reencoded_payload_sha256: String,
    pub payload_bytes: u64,
    pub reencoded_bytes: u64,
    pub stream_stats: V8StreamStats,
}

struct HashingReader<R> {
    inner: R,
    hasher: Sha256,
    bytes_read: u64,
}

impl<R: Read> Read for HashingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n > 0 {
            self.hasher.update(&buf[..n]);
            self.bytes_read += n as u64;
        }
        Ok(n)
    }
}

struct HashingWriter {
    hasher: Sha256,
    bytes_written: u64,
}

impl Write for HashingWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.hasher.update(buf);
        self.bytes_written += buf.len() as u64;
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Streams a framed continuation `.bin` file (`64-hex-sha256\n<v8_payload>`), verifies the
/// SHA-256 header, parses EVERY V8 token, re-encodes EVERY token into a streaming SHA-256 sink,
/// and invokes `observer` on every token (allowing zero-DOM typed extraction alongside roundtrip!).
pub fn stream_verify_and_roundtrip_continuation_file<F>(
    path: &Path,
    mut observer: F,
) -> Result<ContinuationFileRoundtripSummary, String>
where
    F: FnMut(&V8Token) -> Result<(), String>,
{
    let file = File::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
    let mut buf_reader = BufReader::with_capacity(256 * 1024, file);
    let mut header = [0u8; 65];
    buf_reader
        .read_exact(&mut header)
        .map_err(|e| format!("read header {}: {e}", path.display()))?;
    if header[64] != b'\n' {
        return Err(format!("invalid continuation header newline in {}", path.display()));
    }
    let declared_sha256 = std::str::from_utf8(&header[..64])
        .map_err(|_| format!("non-utf8 sha256 header in {}", path.display()))?
        .to_string();
    if !declared_sha256
        .bytes()
        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(format!("invalid hex sha256 header in {}", path.display()));
    }

    let mut hashing_reader = HashingReader {
        inner: buf_reader,
        hasher: Sha256::new(),
        bytes_read: 0,
    };
    let mut reencoder = HashingWriter {
        hasher: Sha256::new(),
        bytes_written: 0,
    };

    let stream_stats = stream_parse_v8(&mut hashing_reader, |tok| {
        write_v8_token(&mut reencoder, tok).map_err(|e| format!("reencode error: {e}"))?;
        observer(tok)
    })?;

    // Drain any trailing bytes (stream_parse_v8 already verified EOF).
    let actual_payload_sha256 = hex::encode(hashing_reader.hasher.finalize());
    let reencoded_payload_sha256 = hex::encode(reencoder.hasher.finalize());

    if actual_payload_sha256 != declared_sha256 {
        return Err(format!(
            "continuation checksum mismatch in {}: declared={declared_sha256}, actual={actual_payload_sha256}",
            path.display()
        ));
    }
    if reencoded_payload_sha256 != declared_sha256
        || reencoder.bytes_written != hashing_reader.bytes_read
    {
        return Err(format!(
            "continuation byte-exact roundtrip mismatch in {}: declared={declared_sha256} ({}B), reencoded={reencoded_payload_sha256} ({}B)",
            path.display(),
            hashing_reader.bytes_read,
            reencoder.bytes_written
        ));
    }

    Ok(ContinuationFileRoundtripSummary {
        declared_sha256,
        actual_payload_sha256,
        reencoded_payload_sha256,
        payload_bytes: hashing_reader.bytes_read,
        reencoded_bytes: reencoder.bytes_written,
        stream_stats,
    })
}

/// Full in-memory DOM representation of a V8 Structured Clone graph (ideal for `current.bin`,
/// `delta-*.bin`, and creating/serializing new continuation frames).
#[derive(Debug, Clone, PartialEq)]
pub enum V8Value {
    Undefined,
    Null,
    Bool(bool),
    Int32(i32),
    Uint32(u32),
    Double(f64),
    BigInt(BigInt),
    String(String),
    TheHole,
    DateMs(f64),
    ArrayBuffer(Vec<u8>),
    /// Reference to an object stored in `V8Graph::objects[id]`.
    ObjectRef(u32),
}

#[derive(Debug, Clone, PartialEq)]
pub enum V8Object {
    Object(Vec<(String, V8Value)>),
    DenseArray {
        elements: Vec<V8Value>,
        extra_properties: Vec<(String, V8Value)>,
    },
    SparseArray {
        length: u32,
        properties: Vec<(V8Value, V8Value)>,
    },
    Map(Vec<(V8Value, V8Value)>),
    Set(Vec<V8Value>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct V8Graph {
    pub version: u32,
    pub root: V8Value,
    pub objects: BTreeMap<u32, V8Object>,
}

impl V8Graph {
    /// Decodes a complete V8 binary buffer into an addressable `V8Graph`.
    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        let mut cursor = Cursor::new(bytes);
        let mut version = V8_WIRE_VERSION_15;
        let mut objects: BTreeMap<u32, V8Object> = BTreeMap::new();

        enum BuildFrame {
            Object {
                id: u32,
                props: Vec<(String, V8Value)>,
                pending_key: Option<String>,
            },
            DenseArray {
                id: u32,
                length: u32,
                elements: Vec<V8Value>,
                extra: Vec<(String, V8Value)>,
                pending_key: Option<String>,
            },
            SparseArray {
                id: u32,
                length: u32,
                props: Vec<(V8Value, V8Value)>,
                pending_key: Option<V8Value>,
            },
            Map {
                id: u32,
                entries: Vec<(V8Value, V8Value)>,
                pending_key: Option<V8Value>,
            },
            Set {
                id: u32,
                entries: Vec<V8Value>,
            },
        }

        let mut stack: Vec<BuildFrame> = Vec::new();
        let mut root: Option<V8Value> = None;

        let push_val = |val: V8Value, stack: &mut Vec<BuildFrame>, root: &mut Option<V8Value>| -> Result<(), String> {
            match stack.last_mut() {
                None => {
                    *root = Some(val);
                    Ok(())
                }
                Some(BuildFrame::Object {
                    props,
                    pending_key,
                    ..
                }) => {
                    if let Some(k) = pending_key.take() {
                        props.push((k, val));
                    } else {
                        let key_str = match val {
                            V8Value::String(s) => s,
                            V8Value::Int32(n) => n.to_string(),
                            V8Value::Uint32(n) => n.to_string(),
                            other => return Err(format!("non-string object key: {other:?}")),
                        };
                        *pending_key = Some(key_str);
                    }
                    Ok(())
                }
                Some(BuildFrame::DenseArray {
                    length,
                    elements,
                    extra,
                    pending_key,
                    ..
                }) => {
                    if (elements.len() as u32) < *length {
                        elements.push(val);
                    } else if let Some(k) = pending_key.take() {
                        extra.push((k, val));
                    } else {
                        let key_str = match val {
                            V8Value::String(s) => s,
                            V8Value::Int32(n) => n.to_string(),
                            V8Value::Uint32(n) => n.to_string(),
                            other => return Err(format!("non-string array prop key: {other:?}")),
                        };
                        *pending_key = Some(key_str);
                    }
                    Ok(())
                }
                Some(BuildFrame::SparseArray {
                    props,
                    pending_key,
                    ..
                }) => {
                    if let Some(k) = pending_key.take() {
                        props.push((k, val));
                    } else {
                        *pending_key = Some(val);
                    }
                    Ok(())
                }
                Some(BuildFrame::Map {
                    entries,
                    pending_key,
                    ..
                }) => {
                    if let Some(k) = pending_key.take() {
                        entries.push((k, val));
                    } else {
                        *pending_key = Some(val);
                    }
                    Ok(())
                }
                Some(BuildFrame::Set { entries, .. }) => {
                    entries.push(val);
                    Ok(())
                }
            }
        };

        stream_parse_v8(&mut cursor, |tok| match tok {
            V8Token::Version(v) => {
                version = *v;
                Ok(())
            }
            V8Token::Padding => Ok(()),
            V8Token::Undefined => push_val(V8Value::Undefined, &mut stack, &mut root),
            V8Token::Null => push_val(V8Value::Null, &mut stack, &mut root),
            V8Token::Bool(b) => push_val(V8Value::Bool(*b), &mut stack, &mut root),
            V8Token::Int32(n) => push_val(V8Value::Int32(*n), &mut stack, &mut root),
            V8Token::Uint32(n) => push_val(V8Value::Uint32(*n), &mut stack, &mut root),
            V8Token::DoubleBits(bits) => {
                push_val(V8Value::Double(f64::from_bits(*bits)), &mut stack, &mut root)
            }
            V8Token::BigIntRaw {
                sign_negative,
                le_bytes,
            } => push_val(
                V8Value::BigInt(v8_bigint_to_num(*sign_negative, le_bytes)),
                &mut stack,
                &mut root,
            ),
            V8Token::OneByteString(b) => {
                push_val(V8Value::String(one_byte_to_string(b)), &mut stack, &mut root)
            }
            V8Token::Utf8String(b) => push_val(
                V8Value::String(String::from_utf8_lossy(b).into_owned()),
                &mut stack,
                &mut root,
            ),
            V8Token::TwoByteString(b) => push_val(
                V8Value::String(two_byte_to_string(b)?),
                &mut stack,
                &mut root,
            ),
            V8Token::ObjectReference(id) => {
                push_val(V8Value::ObjectRef(*id), &mut stack, &mut root)
            }
            V8Token::TheHole => push_val(V8Value::TheHole, &mut stack, &mut root),
            V8Token::DateBits(bits) => {
                push_val(V8Value::DateMs(f64::from_bits(*bits)), &mut stack, &mut root)
            }
            V8Token::ArrayBuffer(b) => {
                push_val(V8Value::ArrayBuffer(b.clone()), &mut stack, &mut root)
            }
            V8Token::BeginObject { object_id } => {
                push_val(V8Value::ObjectRef(*object_id), &mut stack, &mut root)?;
                stack.push(BuildFrame::Object {
                    id: *object_id,
                    props: Vec::new(),
                    pending_key: None,
                });
                Ok(())
            }
            V8Token::EndObject { .. } => {
                let Some(BuildFrame::Object { id, props, .. }) = stack.pop() else {
                    return Err("mismatched EndObject".to_string());
                };
                objects.insert(id, V8Object::Object(props));
                Ok(())
            }
            V8Token::BeginDenseArray { object_id, length } => {
                push_val(V8Value::ObjectRef(*object_id), &mut stack, &mut root)?;
                stack.push(BuildFrame::DenseArray {
                    id: *object_id,
                    length: *length,
                    elements: Vec::with_capacity((*length as usize).min(16_384)),
                    extra: Vec::new(),
                    pending_key: None,
                });
                Ok(())
            }
            V8Token::EndDenseArray { .. } => {
                let Some(BuildFrame::DenseArray {
                    id,
                    elements,
                    extra,
                    ..
                }) = stack.pop()
                else {
                    return Err("mismatched EndDenseArray".to_string());
                };
                objects.insert(
                    id,
                    V8Object::DenseArray {
                        elements,
                        extra_properties: extra,
                    },
                );
                Ok(())
            }
            V8Token::BeginSparseArray { object_id, length } => {
                push_val(V8Value::ObjectRef(*object_id), &mut stack, &mut root)?;
                stack.push(BuildFrame::SparseArray {
                    id: *object_id,
                    length: *length,
                    props: Vec::new(),
                    pending_key: None,
                });
                Ok(())
            }
            V8Token::EndSparseArray { .. } => {
                let Some(BuildFrame::SparseArray {
                    id, length, props, ..
                }) = stack.pop()
                else {
                    return Err("mismatched EndSparseArray".to_string());
                };
                objects.insert(
                    id,
                    V8Object::SparseArray {
                        length,
                        properties: props,
                    },
                );
                Ok(())
            }
            V8Token::BeginMap { object_id } => {
                push_val(V8Value::ObjectRef(*object_id), &mut stack, &mut root)?;
                stack.push(BuildFrame::Map {
                    id: *object_id,
                    entries: Vec::new(),
                    pending_key: None,
                });
                Ok(())
            }
            V8Token::EndMap { .. } => {
                let Some(BuildFrame::Map { id, entries, .. }) = stack.pop() else {
                    return Err("mismatched EndMap".to_string());
                };
                objects.insert(id, V8Object::Map(entries));
                Ok(())
            }
            V8Token::BeginSet { object_id } => {
                push_val(V8Value::ObjectRef(*object_id), &mut stack, &mut root)?;
                stack.push(BuildFrame::Set {
                    id: *object_id,
                    entries: Vec::new(),
                });
                Ok(())
            }
            V8Token::EndSet { .. } => {
                let Some(BuildFrame::Set { id, entries }) = stack.pop() else {
                    return Err("mismatched EndSet".to_string());
                };
                objects.insert(id, V8Object::Set(entries));
                Ok(())
            }
        })?;

        Ok(Self {
            version,
            root: root.ok_or_else(|| "empty V8 payload".to_string())?,
            objects,
        })
    }

    /// Encodes a `V8Graph` to valid V8 v15 binary bytes readable by both Rust and Node `v8.deserialize`.
    pub fn encode(&self) -> Result<Vec<u8>, String> {
        let mut out = Vec::new();
        write_v8_token(&mut out, &V8Token::Version(self.version))
            .map_err(|e| format!("v8 write version: {e}"))?;
        let mut emitted: BTreeMap<u32, u32> = BTreeMap::new();
        let mut next_id: u32 = 0;
        self.encode_value(&self.root, &mut emitted, &mut next_id, &mut out)?;
        Ok(out)
    }

    fn encode_string(s: &str, out: &mut Vec<u8>) -> Result<(), String> {
        let tok = if s.chars().all(|c| (c as u32) <= 0xff) {
            V8Token::OneByteString(s.chars().map(|c| c as u8).collect())
        } else {
            V8Token::Utf8String(s.as_bytes().to_vec())
        };
        write_v8_token(out, &tok).map_err(|e| format!("v8 write string: {e}"))
    }

    fn encode_value(
        &self,
        v: &V8Value,
        emitted: &mut BTreeMap<u32, u32>,
        next_id: &mut u32,
        out: &mut Vec<u8>,
    ) -> Result<(), String> {
        match v {
            V8Value::Undefined => write_v8_token(out, &V8Token::Undefined).map_err(|e| e.to_string()),
            V8Value::Null => write_v8_token(out, &V8Token::Null).map_err(|e| e.to_string()),
            V8Value::Bool(b) => write_v8_token(out, &V8Token::Bool(*b)).map_err(|e| e.to_string()),
            V8Value::Int32(n) => write_v8_token(out, &V8Token::Int32(*n)).map_err(|e| e.to_string()),
            V8Value::Uint32(n) => write_v8_token(out, &V8Token::Uint32(*n)).map_err(|e| e.to_string()),
            V8Value::Double(f) => {
                write_v8_token(out, &V8Token::DoubleBits(f.to_bits())).map_err(|e| e.to_string())
            }
            V8Value::BigInt(bi) => {
                let (sign_negative, le_bytes) = num_to_v8_bigint(bi);
                write_v8_token(
                    out,
                    &V8Token::BigIntRaw {
                        sign_negative,
                        le_bytes,
                    },
                )
                .map_err(|e| e.to_string())
            }
            V8Value::String(s) => Self::encode_string(s, out),
            V8Value::TheHole => write_v8_token(out, &V8Token::TheHole).map_err(|e| e.to_string()),
            V8Value::DateMs(ms) => {
                *next_id += 1;
                write_v8_token(out, &V8Token::DateBits(ms.to_bits())).map_err(|e| e.to_string())
            }
            V8Value::ArrayBuffer(b) => {
                *next_id += 1;
                write_v8_token(out, &V8Token::ArrayBuffer(b.clone())).map_err(|e| e.to_string())
            }
            V8Value::ObjectRef(orig_id) => {
                if let Some(&wire_id) = emitted.get(orig_id) {
                    return write_v8_token(out, &V8Token::ObjectReference(wire_id))
                        .map_err(|e| e.to_string());
                }
                let wire_id = *next_id;
                *next_id += 1;
                emitted.insert(*orig_id, wire_id);
                let obj = self
                    .objects
                    .get(orig_id)
                    .ok_or_else(|| format!("missing V8 object id={orig_id}"))?;
                match obj {
                    V8Object::Object(props) => {
                        write_v8_token(out, &V8Token::BeginObject { object_id: wire_id })
                            .map_err(|e| e.to_string())?;
                        for (k, val) in props {
                            Self::encode_string(k, out)?;
                            self.encode_value(val, emitted, next_id, out)?;
                        }
                        write_v8_token(
                            out,
                            &V8Token::EndObject {
                                num_properties: props.len() as u32,
                            },
                        )
                        .map_err(|e| e.to_string())
                    }
                    V8Object::DenseArray {
                        elements,
                        extra_properties,
                    } => {
                        let length = elements.len() as u32;
                        write_v8_token(
                            out,
                            &V8Token::BeginDenseArray {
                                object_id: wire_id,
                                length,
                            },
                        )
                        .map_err(|e| e.to_string())?;
                        for elem in elements {
                            self.encode_value(elem, emitted, next_id, out)?;
                        }
                        for (k, val) in extra_properties {
                            Self::encode_string(k, out)?;
                            self.encode_value(val, emitted, next_id, out)?;
                        }
                        write_v8_token(
                            out,
                            &V8Token::EndDenseArray {
                                num_properties: extra_properties.len() as u32,
                                length,
                            },
                        )
                        .map_err(|e| e.to_string())
                    }
                    V8Object::SparseArray { length, properties } => {
                        write_v8_token(
                            out,
                            &V8Token::BeginSparseArray {
                                object_id: wire_id,
                                length: *length,
                            },
                        )
                        .map_err(|e| e.to_string())?;
                        for (k, val) in properties {
                            self.encode_value(k, emitted, next_id, out)?;
                            self.encode_value(val, emitted, next_id, out)?;
                        }
                        write_v8_token(
                            out,
                            &V8Token::EndSparseArray {
                                num_properties: properties.len() as u32,
                                length: *length,
                            },
                        )
                        .map_err(|e| e.to_string())
                    }
                    V8Object::Map(entries) => {
                        write_v8_token(out, &V8Token::BeginMap { object_id: wire_id })
                            .map_err(|e| e.to_string())?;
                        for (k, val) in entries {
                            self.encode_value(k, emitted, next_id, out)?;
                            self.encode_value(val, emitted, next_id, out)?;
                        }
                        write_v8_token(
                            out,
                            &V8Token::EndMap {
                                entry_values: (entries.len() * 2) as u32,
                            },
                        )
                        .map_err(|e| e.to_string())
                    }
                    V8Object::Set(entries) => {
                        write_v8_token(out, &V8Token::BeginSet { object_id: wire_id })
                            .map_err(|e| e.to_string())?;
                        for elem in entries {
                            self.encode_value(elem, emitted, next_id, out)?;
                        }
                        write_v8_token(
                            out,
                            &V8Token::EndSet {
                                num_entries: entries.len() as u32,
                            },
                        )
                        .map_err(|e| e.to_string())
                    }
                }
            }
        }
    }

    pub fn obj_props(&self, v: &V8Value) -> Option<&[(String, V8Value)]> {
        let V8Value::ObjectRef(id) = v else {
            return None;
        };
        match self.objects.get(id)? {
            V8Object::Object(props) => Some(props.as_slice()),
            _ => None,
        }
    }

    pub fn get_field<'a>(&'a self, v: &V8Value, key: &str) -> Option<&'a V8Value> {
        self.obj_props(v)?
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, val)| val)
    }

    pub fn as_array(&self, v: &V8Value) -> Option<&[V8Value]> {
        let V8Value::ObjectRef(id) = v else {
            return None;
        };
        match self.objects.get(id)? {
            V8Object::DenseArray { elements, .. } => Some(elements.as_slice()),
            _ => None,
        }
    }

    pub fn as_map(&self, v: &V8Value) -> Option<&[(V8Value, V8Value)]> {
        let V8Value::ObjectRef(id) = v else {
            return None;
        };
        match self.objects.get(id)? {
            V8Object::Map(entries) => Some(entries.as_slice()),
            _ => None,
        }
    }

    pub fn as_str<'a>(&self, v: &'a V8Value) -> Option<&'a str> {
        match v {
            V8Value::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_u64(&self, v: &V8Value) -> Option<u64> {
        match v {
            V8Value::Int32(n) if *n >= 0 => Some(*n as u64),
            V8Value::Uint32(n) => Some(u64::from(*n)),
            V8Value::Double(f) if f.is_finite() && f.fract() == 0.0 && *f >= 0.0 => {
                Some(*f as u64)
            }
            _ => None,
        }
    }

    pub fn as_f64(&self, v: &V8Value) -> Option<f64> {
        match v {
            V8Value::Int32(n) => Some(f64::from(*n)),
            V8Value::Uint32(n) => Some(f64::from(*n)),
            V8Value::Double(f) => Some(*f),
            _ => None,
        }
    }

    pub fn as_bool(&self, v: &V8Value) -> Option<bool> {
        match v {
            V8Value::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_bigint<'a>(&self, v: &'a V8Value) -> Option<&'a BigInt> {
        match v {
            V8Value::BigInt(bi) => Some(bi),
            _ => None,
        }
    }
}

/// Frames a V8 payload in the exact continuation on-disk format: `<sha256-hex>\n<payload>`.
pub fn frame_continuation_payload(payload: &[u8]) -> Vec<u8> {
    let digest = hex::encode(Sha256::digest(payload));
    let mut framed = Vec::with_capacity(65 + payload.len());
    framed.extend_from_slice(digest.as_bytes());
    framed.push(b'\n');
    framed.extend_from_slice(payload);
    framed
}

/// Verifies a framed continuation buffer (`<64-hex>\n<payload>`) and returns `(digest, payload_slice)`.
pub fn unframe_continuation_bytes(bytes: &[u8]) -> Result<(String, &[u8]), String> {
    if bytes.len() <= 65 || bytes[64] != b'\n' {
        return Err("invalid continuation frame length or newline".to_string());
    }
    let declared = std::str::from_utf8(&bytes[..64])
        .map_err(|_| "non-utf8 continuation checksum".to_string())?;
    let payload = &bytes[65..];
    let actual = hex::encode(Sha256::digest(payload));
    if actual != declared {
        return Err(format!(
            "continuation checksum mismatch: declared={declared}, actual={actual}"
        ));
    }
    Ok((actual, payload))
}

/// Reads and verifies the 64-hex SHA-256 framing header of a `.bin` file, returning the `V8Graph`.
pub fn read_continuation_v8_graph(path: &Path) -> Result<(String, V8Graph), String> {
    let bytes = std::fs::read(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let (digest, payload) = unframe_continuation_bytes(&bytes)?;
    let graph = V8Graph::decode(payload)?;
    Ok((digest, graph))
}

/// Helper for streaming reads from an already-buffered `BufRead`.
pub fn verify_framed_stream<R: BufRead>(mut r: R) -> Result<(String, V8StreamStats), String> {
    let mut header = [0u8; 65];
    r.read_exact(&mut header)
        .map_err(|e| format!("read header: {e}"))?;
    if header[64] != b'\n' {
        return Err("missing newline after sha256 header".to_string());
    }
    let declared = std::str::from_utf8(&header[..64])
        .map_err(|_| "invalid utf8 sha256 header".to_string())?
        .to_string();
    let mut hr = HashingReader {
        inner: r,
        hasher: Sha256::new(),
        bytes_read: 0,
    };
    let stats = stream_parse_v8(&mut hr, |_| Ok(()))?;
    let actual = hex::encode(hr.hasher.finalize());
    if actual != declared {
        return Err(format!("checksum mismatch: {declared} != {actual}"));
    }
    Ok((actual, stats))
}
