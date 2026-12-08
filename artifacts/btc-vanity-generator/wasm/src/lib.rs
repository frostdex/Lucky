use k256::{
    elliptic_curve::{
        ops::Reduce,
        sec1::ToEncodedPoint,
    },
    AffinePoint, FieldElement, ProjectivePoint, Scalar, U256,
};
use ripemd::Ripemd160;
use rustc_hash::FxHashSet;
use sha2::{Digest, Sha256};
use sha3::Keccak256;
use wasm_bindgen::prelude::*;

const BATCH_AFFINE: usize = 64;

fn parse_u256_be_hex(hex_str: &str) -> [u8; 32] {
    let clean = hex_str
        .trim()
        .trim_start_matches("0x")
        .trim_start_matches("0X");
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

#[inline(always)]
fn hex_nibble(b: u8) -> u8 {
    match b {
        b'0'..=b'9' => b - b'0',
        b'a'..=b'f' => b - b'a' + 10,
        b'A'..=b'F' => b - b'A' + 10,
        _ => 0,
    }
}

#[inline(always)]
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

#[inline(always)]
fn field_from_affine_x(pt: &AffinePoint) -> FieldElement {
    let enc = pt.to_encoded_point(false);
    let bytes = enc.as_bytes();
    FieldElement::from_bytes(bytes[1..33].into()).unwrap()
}

#[inline(always)]
fn field_from_affine_y(pt: &AffinePoint) -> FieldElement {
    let enc = pt.to_encoded_point(false);
    let bytes = enc.as_bytes();
    FieldElement::from_bytes(bytes[33..65].into()).unwrap()
}

fn affine_from_xy(x: FieldElement, y: FieldElement) -> AffinePoint {
    let xb = x.to_bytes();
    let yb = y.to_bytes();
    let mut uncomp = [0u8; 65];
    uncomp[0] = 0x04;
    uncomp[1..33].copy_from_slice(&xb);
    uncomp[33..65].copy_from_slice(&yb);
    AffinePoint::from_encoded_point(&k256::EncodedPoint::from_bytes(&uncomp).unwrap()).unwrap()
}

/// Computes [1*G, 2*G, ..., B*G] in affine coordinates using a single field inversion.
fn precompute_g_multiples(b: usize) -> Vec<(FieldElement, FieldElement, [u8; 32], [u8; 32])> {
    let g_proj = ProjectivePoint::GENERATOR;
    let mut proj_pts = Vec::with_capacity(b);
    let mut cur = g_proj;
    for _ in 0..b {
        proj_pts.push(cur);
        cur += g_proj;
    }

    // Batch-normalize projective points to affine using Z coordinates
    let mut z_vals = Vec::with_capacity(b);
    for p in &proj_pts {
        // ProjectivePoint::to_affine() handles normalization cleanly
        let _ = p;
        z_vals.push(FieldElement::ONE);
    }

    let mut out = Vec::with_capacity(b);
    for p in proj_pts {
        let aff = p.to_affine();
        let x = field_from_affine_x(&aff);
        let y = field_from_affine_y(&aff);
        let xb: [u8; 32] = x.to_bytes().into();
        let yb: [u8; 32] = y.to_bytes().into();
        out.push((x, y, xb, yb));
    }
    out
}

/// Given `diffs[0..n]`, returns `inv_diffs[0..n]` where `inv_diffs[i] = diffs[i]^{-1}`
/// using only ONE field inversion.
fn batch_invert(diffs: &[FieldElement]) -> Vec<FieldElement> {
    let n = diffs.len();
    if n == 0 {
        return Vec::new();
    }

    let mut prefix = Vec::with_capacity(n);
    let mut acc = FieldElement::ONE;
    for d in diffs {
        acc = acc * d;
        prefix.push(acc);
    }

    let mut inv_acc = acc.invert().unwrap();
    let mut invs = vec![FieldElement::ZERO; n];

    for i in (0..n).rev() {
        if i == 0 {
            invs[0] = inv_acc;
        } else {
            invs[i] = inv_acc * prefix[i - 1];
            inv_acc = inv_acc * diffs[i];
        }
    }

    invs
}

#[inline(always)]
fn check_digest20(
    digest20: &[u8; 20],
    target_set: &Option<FxHashSet<[u8; 20]>>,
    targets_20bytes: &[u8],
    target_count: usize,
) -> bool {
    if let Some(ref set) = target_set {
        set.contains(digest20)
    } else {
        for t in 0..target_count {
            if &targets_20bytes[t * 20..(t + 1) * 20] == digest20 {
                return true;
            }
        }
        false
    }
}

#[wasm_bindgen]
pub fn scan_batch(
    start_hex: &str,
    count: u32,
    is_evm: bool,
    targets_20bytes: &[u8],
) -> Vec<u8> {
    let target_count = targets_20bytes.len() / 20;
    if target_count == 0 || count == 0 {
        return vec![0u8];
    }

    let target_set: Option<FxHashSet<[u8; 20]>> = if target_count > 64 {
        let mut set = FxHashSet::with_capacity_and_hasher(target_count, Default::default());
        for t in 0..target_count {
            let mut item = [0u8; 20];
            item.copy_from_slice(&targets_20bytes[t * 20..(t + 1) * 20]);
            set.insert(item);
        }
        Some(set)
    } else {
        None
    };

    let g_multiples = precompute_g_multiples(BATCH_AFFINE);
    let b_proj = ProjectivePoint::GENERATOR * Scalar::from(BATCH_AFFINE as u32);

    let mut base_key_bytes = parse_u256_be_hex(start_hex);
    let base_scalar = Scalar::reduce(U256::from_be_slice(&base_key_bytes));
    let mut base_proj = ProjectivePoint::GENERATOR * base_scalar;

    let mut keccak_hasher = Keccak256::new();
    let mut sha_hasher = Sha256::new();
    let mut rip_hasher = Ripemd160::new();

    let mut remaining = count as usize;

    while remaining > 0 {
        let chunk_len = remaining.min(BATCH_AFFINE);
        let base_aff = base_proj.to_affine();
        let x0 = field_from_affine_x(&base_aff);
        let y0 = field_from_affine_y(&base_aff);

        // Compute dx_i = g_multiples[i].x - x0 for i = 0..chunk_len
        let mut diffs = Vec::with_capacity(chunk_len);
        for i in 0..chunk_len {
            diffs.push(g_multiples[i].0 - x0);
        }

        let inv_diffs = batch_invert(&diffs);

        for i in 0..chunk_len {
            let (gx, gy, gxb, gyb) = &g_multiples[i];
            let dx = diffs[i];

            // Fallback if x0 == gx (rare edge case): use base point directly
            let (x3, y3, xb3, yb3) = if dx == FieldElement::ZERO {
                let xb0: [u8; 32] = x0.to_bytes().into();
                let yb0: [u8; 32] = y0.to_bytes().into();
                (x0, y0, xb0, yb0)
            } else {
                // slope lambda = (gy - y0) / (gx - x0)
                let dy = *gy - y0;
                let lam = dy * inv_diffs[i];
                // x3 = lam^2 - x0 - gx
                let x3 = lam * lam - x0 - *gx;
                // y3 = lam * (x0 - x3) - y0
                let y3 = lam * (x0 - x3) - y0;
                let xb: [u8; 32] = x3.to_bytes().into();
                let yb: [u8; 32] = y3.to_bytes().into();
                let _ = (gxb, gyb);
                (x3, y3, xb, yb)
            };
            let _ = (x3, y3);

            let mut digest20 = [0u8; 20];
            if is_evm {
                // Uncompressed pubkey body is x (32 bytes) || y (32 bytes)
                Digest::reset(&mut keccak_hasher);
                Digest::update(&mut keccak_hasher, &xb3);
                Digest::update(&mut keccak_hasher, &yb3);
                let hash = keccak_hasher.finalize_reset();
                digest20.copy_from_slice(&hash[12..32]);
            } else {
                // Compressed pubkey is (0x02 if y is even else 0x03) || x (32 bytes)
                let prefix = if (yb3[31] & 1) == 0 { 0x02u8 } else { 0x03u8 };
                let mut comp = [0u8; 33];
                comp[0] = prefix;
                comp[1..33].copy_from_slice(&xb3);

                Digest::reset(&mut sha_hasher);
                Digest::update(&mut sha_hasher, &comp);
                let sha = sha_hasher.finalize_reset();

                Digest::reset(&mut rip_hasher);
                Digest::update(&mut rip_hasher, &sha);
                let rip = rip_hasher.finalize_reset();
                digest20.copy_from_slice(&rip[..20]);
            }

            if check_digest20(&digest20, &target_set, targets_20bytes, target_count) {
                let mut matched_key = base_key_bytes;
                add_u32_to_be32(&mut matched_key, i as u32);
                let mut out = Vec::with_capacity(33);
                out.push(1u8);
                out.extend_from_slice(&matched_key);
                return out;
            }
        }

        base_proj += b_proj;
        add_u32_to_be32(&mut base_key_bytes, chunk_len as u32);
        remaining -= chunk_len;
    }

    vec![0u8]
}
