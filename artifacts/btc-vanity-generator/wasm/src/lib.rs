use k256::{
    elliptic_curve::ops::Reduce,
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

/// Computes [1*G, 2*G, ..., B*G] in affine coordinates using a single field inversion.
fn precompute_g_multiples() -> [(FieldElement, FieldElement, [u8; 32]); BATCH_AFFINE] {
    let g_proj = ProjectivePoint::GENERATOR;
    let mut proj_pts = [ProjectivePoint::IDENTITY; BATCH_AFFINE];
    let mut cur = g_proj;
    for i in 0..BATCH_AFFINE {
        proj_pts[i] = cur;
        cur += g_proj;
    }

    // Montgomery batch inversion on projective Z coordinates so we only invert once
    let mut z_vals = [FieldElement::ONE; BATCH_AFFINE];
    for i in 0..BATCH_AFFINE {
        let z = proj_pts[i].z();
        z_vals[i] = if z == FieldElement::ZERO {
            FieldElement::ONE
        } else {
            z
        };
    }

    let inv_z = batch_invert_fixed(&z_vals, BATCH_AFFINE);

    let mut out = [(FieldElement::ZERO, FieldElement::ZERO, [0u8; 32]); BATCH_AFFINE];
    for i in 0..BATCH_AFFINE {
        let z_inv = inv_z[i];
        let z_inv2 = z_inv * z_inv;
        let z_inv3 = z_inv2 * z_inv;
        let x = proj_pts[i].x() * z_inv2;
        let y = proj_pts[i].y() * z_inv3;
        let xb: [u8; 32] = x.to_bytes().into();
        out[i] = (x, y, xb);
    }
    out
}

/// Given `diffs[0..n]`, writes `diffs[i]^{-1}` into `out_inv[0..n]`
/// using only ONE field inversion and zero heap allocations.
#[inline(always)]
fn batch_invert_fixed(
    diffs: &[FieldElement; BATCH_AFFINE],
    n: usize,
) -> [FieldElement; BATCH_AFFINE] {
    let mut prefix = [FieldElement::ONE; BATCH_AFFINE];
    let mut invs = [FieldElement::ZERO; BATCH_AFFINE];
    if n == 0 {
        return invs;
    }

    let mut acc = FieldElement::ONE;
    for i in 0..n {
        let d = if diffs[i] == FieldElement::ZERO {
            FieldElement::ONE
        } else {
            diffs[i]
        };
        acc = acc * d;
        prefix[i] = acc;
    }

    let mut inv_acc = acc.invert().unwrap();

    for i in (0..n).rev() {
        let d = if diffs[i] == FieldElement::ZERO {
            FieldElement::ONE
        } else {
            diffs[i]
        };
        if i == 0 {
            invs[0] = inv_acc;
        } else {
            invs[i] = inv_acc * prefix[i - 1];
            inv_acc = inv_acc * d;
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

    let g_multiples = precompute_g_multiples();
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
        let base_aff: AffinePoint = base_proj.to_affine();
        let x0 = base_aff.x();
        let y0 = base_aff.y();

        let mut diffs = [FieldElement::ONE; BATCH_AFFINE];
        for i in 0..chunk_len {
            diffs[i] = g_multiples[i].0 - x0;
        }

        let inv_diffs = batch_invert_fixed(&diffs, chunk_len);

        for i in 0..chunk_len {
            let (gx, gy, gxb) = &g_multiples[i];
            let dx = diffs[i];

            let (xb3, yb3): ([u8; 32], [u8; 32]) = if dx == FieldElement::ZERO {
                (x0.to_bytes().into(), y0.to_bytes().into())
            } else {
                let dy = *gy - y0;
                let lam = dy * inv_diffs[i];
                let x3 = lam * lam - x0 - *gx;
                let y3 = lam * (x0 - x3) - y0;
                let _ = gxb;
                (x3.to_bytes().into(), y3.to_bytes().into())
            };

            let mut digest20 = [0u8; 20];
            if is_evm {
                Digest::reset(&mut keccak_hasher);
                Digest::update(&mut keccak_hasher, &xb3);
                Digest::update(&mut keccak_hasher, &yb3);
                let hash = keccak_hasher.finalize_reset();
                digest20.copy_from_slice(&hash[12..32]);
            } else {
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
