use wasm_bindgen::prelude::*;
use sha2::{Sha256, Digest};
use ripemd::Ripemd160;
use sha3::Keccak256;
use k256::{
    elliptic_curve::{
        sec1::ToEncodedPoint,
        ops::Reduce,
    },
    ProjectivePoint, Scalar, U256,
};

fn parse_u256_be_hex(hex_str: &str) -> [u8; 32] {
    let clean = hex_str.trim().trim_start_matches("0x").trim_start_matches("0X");
    let mut out = [0u8; 32];
    if clean.is_empty() {
        out[31] = 1;
        return out;
    }

    let padded = if clean.len() > 64 {
        &clean[clean.len() - 64..]
    } else {
        clean
    };

    let mut buf = Vec::with_capacity(padded.len() + 1);
    if padded.len() % 2 != 0 {
        buf.push(b'0');
    }
    buf.extend_from_slice(padded.as_bytes());

    let start_idx = 32 - (buf.len() / 2);
    for i in 0..(buf.len() / 2) {
        let hi = hex_nibble(buf[i * 2]);
        let lo = hex_nibble(buf[i * 2 + 1]);
        out[start_idx + i] = (hi << 4) | lo;
    }
    out
}

fn hex_nibble(b: u8) -> u8 {
    match b {
        b'0'..=b'9' => b - b'0',
        b'a'..=b'f' => b - b'a' + 10,
        b'A'..=b'F' => b - b'A' + 10,
        _ => 0,
    }
}

fn add_u32_to_be32(bytes: &mut [u8; 32], add_val: u32) {
    let mut carry: u64 = add_val as u64;
    for i in (0..32).rev() {
        let sum = (bytes[i] as u64) + carry;
        bytes[i] = (sum & 0xff) as u8;
        carry = sum >> 8;
        if carry == 0 {
            break;
        }
    }
}

#[wasm_bindgen]
pub fn scan_batch(
    start_hex: &str,
    count: u32,
    is_evm: bool,
    targets_20bytes: &[u8],
) -> Vec<u8> {
    let mut key_bytes = parse_u256_be_hex(start_hex);
    let g = ProjectivePoint::GENERATOR;

    let key_u256 = U256::from_be_slice(&key_bytes);
    let scalar = Scalar::reduce(key_u256);
    let mut point = g * scalar;

    let target_count = targets_20bytes.len() / 20;

    for _step in 0..count {
        let mut digest20 = [0u8; 20];

        if is_evm {
            let encoded = point.to_encoded_point(false);
            let pub_bytes = encoded.as_bytes();
            let mut hasher = Keccak256::new();
            hasher.update(&pub_bytes[1..]);
            let hash = hasher.finalize();
            digest20.copy_from_slice(&hash[12..32]);
        } else {
            let encoded = point.to_encoded_point(true);
            let pub_bytes = encoded.as_bytes();
            let sha = Sha256::digest(pub_bytes);
            let rip = Ripemd160::digest(&sha);
            digest20.copy_from_slice(&rip[..20]);
        }

        for t in 0..target_count {
            let slice = &targets_20bytes[t * 20..(t + 1) * 20];
            if slice == &digest20 {
                let mut out = Vec::with_capacity(33);
                out.push(1u8);
                out.extend_from_slice(&key_bytes);
                return out;
            }
        }

        point += g;
        add_u32_to_be32(&mut key_bytes, 1);
    }

    vec![0u8]
      }
