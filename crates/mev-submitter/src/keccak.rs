#![forbid(unsafe_code)]

//! Thin Keccak-256 helpers delegating directly to `alloy_primitives::keccak256`.

#[inline]
pub fn keccak256_raw(bytes: &[u8]) -> [u8; 32] {
    alloy_primitives::keccak256(bytes).0
}

#[inline]
pub fn keccak256_to_prefixed_hex(bytes: &[u8]) -> String {
    format!("{:#x}", alloy_primitives::keccak256(bytes))
}

pub fn keccak256_hex_str(hex_str: &str) -> std::result::Result<String, String> {
    let body = hex_str
        .strip_prefix("0x")
        .or_else(|| hex_str.strip_prefix("0X"))
        .ok_or_else(|| "keccak256Hex requires 0x-prefixed hex".to_string())?;
    if !body.len().is_multiple_of(2) {
        return Err("keccak256Hex requires even-length hex".to_string());
    }
    let bytes = hex::decode(body).map_err(|_| "invalid hex character".to_string())?;
    Ok(keccak256_to_prefixed_hex(&bytes))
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
        assert_eq!(
            keccak256_raw(b"abc"),
            alloy_primitives::keccak256(b"abc").0
        );
        assert_eq!(
            keccak256_hex_str("6162").unwrap_err(),
            "keccak256Hex requires 0x-prefixed hex"
        );
        assert_eq!(
            keccak256_hex_str("0x616").unwrap_err(),
            "keccak256Hex requires even-length hex"
        );
        assert_eq!(
            keccak256_hex_str("0xzz").unwrap_err(),
            "invalid hex character"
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
