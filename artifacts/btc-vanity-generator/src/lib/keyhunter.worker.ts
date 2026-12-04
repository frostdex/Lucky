/// <reference lib="webworker" />

import { sha256 } from '@noble/hashes/sha2.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import init, { scan_batch } from '../../wasm/pkg/keyhunter_wasm.js';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

let wasmInitialized = false;
let stopped = false;

async function ensureWasm() {
  if (!wasmInitialized) {
    await init();
    wasmInitialized = true;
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

self.onmessage = async (event) => {
  const msg = event.data;
  if (msg.type === 'stop') {
    stopped = true;
    return;
  }
  if (msg.type !== 'scan') return;

  stopped = false;

  try {
    await ensureWasm();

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
    const BATCH_SIZE = 50000;
    let attempts = 0;
    const startedAt = Date.now();

    while (true) {
      let cursor = currentStart;

      while (cursor <= currentEnd) {
        if (stopped) {
          self.postMessage({ type: 'exhausted' });
          return;
        }

        const remaining = currentEnd - cursor + 1n;
        const stepCount = remaining < BigInt(BATCH_SIZE) ? Number(remaining) : BATCH_SIZE;

        const res: Uint8Array = scan_batch(
          cursor.toString(16),
          stepCount,
          isEvm,
          targetBytes
        );

        if (res[0] === 1) {
          const matchedBytes = res.slice(1, 33);
          const privateKeyHex = Array.from(matchedBytes)
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
          const matchedKeyBig = BigInt(`0x${privateKeyHex}`);

          const { secp256k1 } = await import('@noble/curves/secp256k1.js');
          const PointClass = (secp256k1 as any).Point || (secp256k1 as any).ProjectivePoint;

          let address = '';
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
            address = hash160ToLegacyAddress(h160);
            privateKeyWif = privateKeyToWif(matchedBytes);
          }

          self.postMessage({
            type: 'found',
            result: {
              address,
              privateKeyHex,
              privateKeyWif,
              matchedKeyHex: matchedKeyBig.toString(16),
            },
          });
          return;
        }

        attempts += stepCount;
        cursor += BigInt(stepCount);

        const elapsedMs = Math.max(1, Date.now() - startedAt);
        self.postMessage({
          type: 'progress',
          speed: Math.floor((attempts / elapsedMs) * 1000),
          currentKeyHex: cursor.toString(16),
          blockEnd: currentEnd.toString(16),
          workerIndex,
        });

        await new Promise((r) => setTimeout(r, 0));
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
        await new Promise((r) => setTimeout(r, 10));
      } else {
        self.postMessage({ type: 'exhausted' });
        return;
      }
    }
  } catch (loopError: any) {
    self.postMessage({ type: 'error', message: `Loop error: ${loopError.message}` });
  }
};
