use napi::{Error, Result};

const RC: [u64; 24] = [
    0x0000_0000_0000_0001,
    0x0000_0000_0000_8082,
    0x8000_0000_0000_808a,
    0x8000_0000_8000_8000,
    0x0000_0000_0000_808b,
    0x0000_0000_8000_0001,
    0x8000_0000_8000_8081,
    0x8000_0000_0000_8009,
    0x0000_0000_0000_008a,
    0x0000_0000_0000_0088,
    0x0000_0000_8000_8009,
    0x0000_0000_8000_000a,
    0x0000_0000_8000_808b,
    0x8000_0000_0000_008b,
    0x8000_0000_0000_8089,
    0x8000_0000_0000_8003,
    0x8000_0000_0000_8002,
    0x8000_0000_0000_0080,
    0x0000_0000_0000_800a,
    0x8000_0000_8000_000a,
    0x8000_0000_8000_8081,
    0x8000_0000_0000_8080,
    0x0000_0000_8000_0001,
    0x8000_0000_8000_8008,
];

const RHO: [u32; 24] = [
    1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
];

const PI: [usize; 24] = [
    10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
];

const HEX_CHARS: &[u8; 16] = b"0123456789abcdef";

#[inline]
fn keccak_f1600(a: &mut [u64; 25]) {
    for &rc in &RC {
        let c0 = a[0] ^ a[5] ^ a[10] ^ a[15] ^ a[20];
        let c1 = a[1] ^ a[6] ^ a[11] ^ a[16] ^ a[21];
        let c2 = a[2] ^ a[7] ^ a[12] ^ a[17] ^ a[22];
        let c3 = a[3] ^ a[8] ^ a[13] ^ a[18] ^ a[23];
        let c4 = a[4] ^ a[9] ^ a[14] ^ a[19] ^ a[24];

        let d0 = c4 ^ c1.rotate_left(1);
        let d1 = c0 ^ c2.rotate_left(1);
        let d2 = c1 ^ c3.rotate_left(1);
        let d3 = c2 ^ c4.rotate_left(1);
        let d4 = c3 ^ c0.rotate_left(1);

        let mut y = 0;
        while y < 25 {
            a[y] ^= d0;
            a[y + 1] ^= d1;
            a[y + 2] ^= d2;
            a[y + 3] ^= d3;
            a[y + 4] ^= d4;
            y += 5;
        }

        let mut current = a[1];
        for i in 0..24 {
            let j = PI[i];
            let temp = a[j];
            a[j] = current.rotate_left(RHO[i]);
            current = temp;
        }

        let mut y = 0;
        while y < 25 {
            let t0 = a[y];
            let t1 = a[y + 1];
            let t2 = a[y + 2];
            let t3 = a[y + 3];
            let t4 = a[y + 4];
            a[y] = t0 ^ (!t1 & t2);
            a[y + 1] = t1 ^ (!t2 & t3);
            a[y + 2] = t2 ^ (!t3 & t4);
            a[y + 3] = t3 ^ (!t4 & t0);
            a[y + 4] = t4 ^ (!t0 & t1);
            y += 5;
        }

        a[0] ^= rc;
    }
}

#[inline]
fn absorb_block(state: &mut [u64; 25], block: &[u8; 136]) {
    for i in 0..17 {
        let base = i * 8;
        let lane = u64::from_le_bytes([
            block[base],
            block[base + 1],
            block[base + 2],
            block[base + 3],
            block[base + 4],
            block[base + 5],
            block[base + 6],
            block[base + 7],
        ]);
        state[i] ^= lane;
    }
    keccak_f1600(state);
}

pub fn keccak256_raw(bytes: &[u8]) -> [u8; 32] {
    let mut state = [0u64; 25];
    let mut offset = 0usize;
    let len = bytes.len();
    while offset + 136 <= len {
        let chunk = &bytes[offset..offset + 136];
        for i in 0..17 {
            let base = i * 8;
            let lane = u64::from_le_bytes([
                chunk[base],
                chunk[base + 1],
                chunk[base + 2],
                chunk[base + 3],
                chunk[base + 4],
                chunk[base + 5],
                chunk[base + 6],
                chunk[base + 7],
            ]);
            state[i] ^= lane;
        }
        keccak_f1600(&mut state);
        offset += 136;
    }

    let mut block = [0u8; 136];
    let rem = len - offset;
    if rem > 0 {
        block[..rem].copy_from_slice(&bytes[offset..]);
    }
    block[rem] ^= 0x01;
    block[135] ^= 0x80;
    absorb_block(&mut state, &block);

    let mut out = [0u8; 32];
    for i in 0..4 {
        out[i * 8..(i + 1) * 8].copy_from_slice(&state[i].to_le_bytes());
    }
    out
}

pub fn keccak256_to_prefixed_hex(bytes: &[u8]) -> String {
    let digest = keccak256_raw(bytes);
    let mut out = [0u8; 66];
    out[0] = b'0';
    out[1] = b'x';
    for (i, &b) in digest.iter().enumerate() {
        out[2 + i * 2] = HEX_CHARS[(b >> 4) as usize];
        out[3 + i * 2] = HEX_CHARS[(b & 0x0f) as usize];
    }
    // Safe: all bytes are ASCII ('0', 'x', '0'-'9', 'a'-'f').
    String::from_utf8(out.to_vec()).unwrap()
}

#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn keccak256_hex_str(hex: &str) -> Result<String> {
    let raw = hex.as_bytes();
    let body = if raw.len() >= 2 && raw[0] == b'0' && (raw[1] == b'x' || raw[1] == b'X') {
        &raw[2..]
    } else {
        return Err(Error::from_reason("keccak256Hex requires 0x-prefixed hex"));
    };
    if body.len() % 2 != 0 {
        return Err(Error::from_reason("keccak256Hex requires even-length hex"));
    }
    let byte_len = body.len() / 2;
    if byte_len <= 256 {
        let mut stack = [0u8; 256];
        for i in 0..byte_len {
            let hi = hex_nibble(body[i * 2])
                .ok_or_else(|| Error::from_reason("invalid hex character"))?;
            let lo = hex_nibble(body[i * 2 + 1])
                .ok_or_else(|| Error::from_reason("invalid hex character"))?;
            stack[i] = (hi << 4) | lo;
        }
        return Ok(keccak256_to_prefixed_hex(&stack[..byte_len]));
    }
    let mut buf = Vec::with_capacity(byte_len);
    for i in 0..byte_len {
        let hi =
            hex_nibble(body[i * 2]).ok_or_else(|| Error::from_reason("invalid hex character"))?;
        let lo = hex_nibble(body[i * 2 + 1])
            .ok_or_else(|| Error::from_reason("invalid hex character"))?;
        buf.push((hi << 4) | lo);
    }
    Ok(keccak256_to_prefixed_hex(&buf))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_standard_ethereum_keccak256_vectors() {
        assert_eq!(
            keccak256_to_prefixed_hex(b""),
            "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
        );
        assert_eq!(
            keccak256_to_prefixed_hex(b"abc"),
            "0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45"
        );
        assert_eq!(
            keccak256_to_prefixed_hex(b"transfer(address,uint256)"),
            "0xa9059cbb2ab09eb219583f4a59a5d0623ade346d962bcd4e46b11da047c9049b"
        );
        assert_eq!(
            keccak256_hex_str("0x").unwrap(),
            "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
        );
        assert_eq!(
            keccak256_hex_str("0x616263").unwrap(),
            "0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45"
        );
    }

    #[test]
    fn handles_rate_boundary_and_multiblock_lengths() {
        // 135, 136, 137, 272 bytes exercise single-block, exact-rate, and multi-block padding.
        for len in [135usize, 136, 137, 272, 600] {
            let data = vec![b'a'; len];
            let hex = format!("0x{}", "61".repeat(len));
            assert_eq!(
                keccak256_to_prefixed_hex(&data),
                keccak256_hex_str(&hex).unwrap()
            );
        }
    }
}
