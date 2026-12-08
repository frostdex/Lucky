/// <reference lib="webworker" />

import { sha256 } from '@noble/hashes/sha2.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { hash160ToBech32Address } from './addressTargets';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

let wasmModule: { init: () => Promise<unknown>; scan_batch: any } | null = null;
let wasmUnavailable = false;
let stopped = false;

async function ensureWasm() {
  if (wasmModule || wasmUnavailable) return wasmModule;
  try {
    // @ts-ignore - pkg might not exist during certain build steps
    const mod = await import('../../wasm/pkg/keyhunter_wasm.js');
    await mod.default();
    wasmModule = { init: mod.default, scan_batch: mod.scan_batch };
    return wasmModule;
  } catch {
    wasmUnavailable = true;
    return null;
  }
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let r = 0n;
  for (let i = 0; i < bytes.length; i++) r = (r << 8n) | BigInt(bytes[i]);
  return r;
}

function base58Encode(bytes: Uint8Array): string {
  let v = bytesToBigInt(bytes);
  let out = '';
  while (v > 0n) {
    out = BASE58_ALPHABET[Number(v % 58n)] + out;
    v /= 58n;
  }
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  return '1'.repeat(zeros) + out;
}

function privateKeyToWif(privateKey: Uint8Array): string {
  const payload = new Uint8Array(34);
  payload[0] = 0x80;
  payload.set(privateKey, 1);
  payload[33] = 0x01;
  const hash = sha256(sha256(payload));
  const wif = new Uint8Array(38);
  wif.set(payload, 0);
  wif.set(hash.subarray(0, 4), 34);
  return base58Encode(wif);
}

function hash160ToLegacyAddress(h160: Uint8Array): string {
  const payload = new Uint8Array(21);
  payload[0] = 0;
  payload.set(h160, 1);
  const cs = sha256(sha256(payload)).subarray(0, 4);
  const addr = new Uint8Array(25);
  addr.set(payload, 0);
  addr.set(cs, 21);
  return base58Encode(addr);
}

function bytes20Equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length < 20 || b.length < 20) return false;
  for (let i = 0; i < 20; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (msg.type === 'stop') {
    stopped = true;
    return;
  }
  if (msg.type !== 'scan') return;

  stopped = false;

  try {
    const wasm = await ensureWasm();

    const { startHex, endHex, chain = 'btc', autoBlock = false, workerIndex = 0, targets20 } = msg;
    const isEvm = Boolean(chain && chain !== 'btc' && chain !== 'bitcoin');
    const targetBytes = new Uint8Array(targets20 || []);

    if (targetBytes.length < 20) {
      self.postMessage({ type: 'error', message: 'No valid 20-byte target addresses provided.' });
      return;
    }

    let currentStart = BigInt(`0x${startHex.replace(/^0x/i, '') || '1'}`);
    let currentEnd = BigInt(`0x${endHex.replace(/^0x/i, '') || '1'}`);
    if (currentStart < 1n) currentStart = 1n;
    if (currentEnd < currentStart) {
      self.postMessage({ type: 'error', message: 'End key must be greater than or equal to Start key.' });
      return;
    }

    const blockSize = currentEnd - currentStart + 1n;
    const BATCH_SIZE = wasm?.scan_batch ? 150000 : 15000;
    const PROGRESS_INTERVAL_MS = 250;
    const SPEED_WINDOW_MS = 2500;

    let windowAttempts = 0;
    let windowStartedAt = performance.now();
    let lastProgressAt = windowStartedAt;

    const { secp256k1 } = await import('@noble/curves/secp256k1.js');
    const PointClass = (secp256k1 as any).Point || (secp256k1 as any).ProjectivePoint;

    while (true) {
      let cursor = currentStart;

      while (cursor <= currentEnd) {
        if (stopped) {
          self.postMessage({ type: 'exhausted' });
          return;
        }

        const remaining = currentEnd - cursor + 1n;
        const stepCount = remaining < BigInt(BATCH_SIZE) ? Number(remaining) : BATCH_SIZE;

        let matchedBytes: Uint8Array | null = null;

        if (wasm?.scan_batch) {
          const res: Uint8Array = wasm.scan_batch(
            cursor.toString(16),
            stepCount,
            isEvm,
            targetBytes
          );
          if (res && res[0] === 1) {
            matchedBytes = res.slice(1, 33);
          }
        } else {
          let k = cursor;
          for (let s = 0; s < stepCount; s++) {
            let digest20: Uint8Array;
            if (isEvm) {
              const pubUncompressed = PointClass.BASE.multiply(k).toBytes(false);
              const hash = keccak_256(pubUncompressed.subarray(1));
              digest20 = hash.subarray(12, 32);
            } else {
              const pubCompressed = PointClass.BASE.multiply(k).toBytes(true);
              digest20 = ripemd160(sha256(pubCompressed));
            }

            let hit = false;
            for (let t = 0; t + 20 <= targetBytes.length; t += 20) {
              if (bytes20Equal(digest20, targetBytes.subarray(t, t + 20))) {
                hit = true;
                break;
              }
            }

            if (hit) {
              const hex32 = k.toString(16).padStart(64, '0');
              const b = new Uint8Array(32);
              for (let idx = 0; idx < 32; idx++) {
                b[idx] = parseInt(hex32.slice(idx * 2, idx * 2 + 2), 16);
              }
              matchedBytes = b;
              break;
            }
            k += 1n;
          }
        }

        if (matchedBytes) {
          const privateKeyHex = Array.from(matchedBytes)
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
          const matchedKeyBig = BigInt(`0x${privateKeyHex}`);

          let address = '';
          let legacyAddress = '';
          let segwitAddress = '';
          let privateKeyWif = '';

          if (isEvm) {
            const pubUncompressed = PointClass.BASE.multiply(matchedKeyBig).toBytes(false);
            const hash = keccak_256(pubUncompressed.subarray(1));
            let hex = '';
            for (let j = 12; j < 32; j++) hex += hash[j].toString(16).padStart(2, '0');
            address = `0x${hex}`;
            privateKeyWif = `0x${privateKeyHex}`;
          } else {
            const pubCompressed = PointClass.BASE.multiply(matchedKeyBig).toBytes(true);
            const h160 = ripemd160(sha256(pubCompressed));
            legacyAddress = hash160ToLegacyAddress(h160);
            segwitAddress = hash160ToBech32Address(h160, 'bc') || '';

            let matchedSegwit = false;
            for (let t = 0; t + 20 <= targetBytes.length; t += 20) {
              if (bytes20Equal(h160, targetBytes.subarray(t, t + 20))) {
                const candidateBech32 = hash160ToBech32Address(h160, 'bc');
                if (
                  candidateBech32 &&
                  msg.rawAddresses?.some((a: string) => a.trim().toLowerCase() === candidateBech32.toLowerCase())
                ) {
                  matchedSegwit = true;
                }
              }
            }

            address = matchedSegwit && segwitAddress ? segwitAddress : legacyAddress;
            privateKeyWif = privateKeyToWif(matchedBytes);
          }

          self.postMessage({
            type: 'found',
            result: {
              address,
              legacyAddress,
              segwitAddress,
              privateKeyHex,
              privateKeyWif,
              matchedKeyHex: matchedKeyBig.toString(16),
            },
          });
          return;
        }

        windowAttempts += stepCount;
        cursor += BigInt(stepCount);

        const now = performance.now();
        if (now - lastProgressAt >= PROGRESS_INTERVAL_MS || cursor > currentEnd) {
          lastProgressAt = now;
          const windowElapsedMs = Math.max(1, now - windowStartedAt);
          const currentSpeed = Math.floor((windowAttempts / windowElapsedMs) * 1000);

          self.postMessage({
            type: 'progress',
            speed: currentSpeed,
            currentKeyHex: cursor.toString(16),
            blockEnd: currentEnd.toString(16),
            engine: wasm?.scan_batch ? 'wasm' : 'js',
            workerIndex,
          });

          if (windowElapsedMs >= SPEED_WINDOW_MS) {
            windowAttempts = 0;
            windowStartedAt = now;
          }

          await new Promise((r) => setTimeout(r, 0));
        }
      }

      self.postMessage({
        type: 'block_done',
        blockStart: currentStart.toString(16),
        blockEnd: currentEnd.toString(16),
        workerIndex,
      });

      if (autoBlock) {
        currentStart = currentEnd + 1n;
        currentEnd = currentStart + blockSize - 1n;
      } else {
        self.postMessage({ type: 'exhausted' });
        return;
      }
    }
  } catch (loopError: any) {
    self.postMessage({ type: 'error', message: `Loop error: ${loopError.message}` });
  }
};
