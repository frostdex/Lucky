/// <reference lib="webworker" />

import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const HEX_CHARS = '0123456789abcdef';

// Lookup table سريع لتحويل 256 بايت إلى hex بلا padStart / toString(16) المتكرر
const BYTE_TO_HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

const PointClass = (secp256k1 as any).Point || (secp256k1 as any).ProjectivePoint;
const G = PointClass.BASE;

function pointToBytesInto(pt: any, isCompressed: boolean, out: Uint8Array): Uint8Array {
  if (typeof pt.toBytesInto === 'function') {
    pt.toBytesInto(out, isCompressed);
    return out;
  }
  if (typeof pt.toBytes === 'function') {
    const b = pt.toBytes(isCompressed);
    out.set(b);
    return out;
  }
  if (typeof pt.toRawBytes === 'function') {
    const b = pt.toRawBytes(isCompressed);
    out.set(b);
    return out;
  }
  throw new Error('Point serialization method not found');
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

function legacyBtcAddressFast(pub33: Uint8Array, payload21: Uint8Array, addr25: Uint8Array): string {
  const h = ripemd160(sha256(pub33));
  payload21[0] = 0;
  payload21.set(h, 1);
  const cs = sha256(sha256(payload21));
  addr25.set(payload21, 0);
  addr25.set(cs.subarray(0, 4), 21);
  return base58Encode(addr25);
}

function evmAddressFast(pub65: Uint8Array): string {
  const hash = keccak_256(pub65.subarray(1));
  let hex = '0x';
  for (let i = 12; i < 32; i++) {
    hex += BYTE_TO_HEX[hash[i]];
  }
  return hex;
}

function bigIntToHexNoPad(val: bigint): string {
  if (val === 0n) return '0';
  let hex = val.toString(16);
  // يحافظ على نفس سلوك i.toString(16) الأصلي
  return hex;
}

let stopped = false;

self.onmessage = async (event) => {
  const msg = event.data;
  if (msg.type === 'stop') {
    stopped = true;
    return;
  }
  if (msg.type !== 'scan') return;

  stopped = false;
  const { startHex, endHex, chain = 'btc', autoBlock = false, workerIndex = 0, addresses } = msg;
  const isEvm = Boolean(chain && chain !== 'btc' && chain !== 'bitcoin');

  const dbAddresses = new Set<string>(
    (addresses || []).map((a: string) => (isEvm ? a.toLowerCase() : a))
  );

  if (dbAddresses.size === 0) {
    self.postMessage({ type: 'error', message: 'No target addresses provided.' });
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

  // Buffers ثابتة لتقليل ضغط الـ Garbage Collector
  const pubBuf = new Uint8Array(isEvm ? 65 : 33);
  const payload21 = new Uint8Array(21);
  const addr25 = new Uint8Array(25);
  const privBuf = new Uint8Array(32);

  let attempts = 0;
  const startedAt = Date.now();
  const REPORT_INTERVAL = 25000;

  try {
    while (true) {
      let currentPoint = G.multiply(currentStart);

      for (let i = currentStart; i <= currentEnd; i += 1n) {
        if (stopped) {
          self.postMessage({ type: 'exhausted' });
          return;
        }

        let address: string;
        if (isEvm) {
          const uncompressed = pointToBytesInto(currentPoint, false, pubBuf);
          address = evmAddressFast(uncompressed);
        } else {
          const compressed = pointToBytesInto(currentPoint, true, pubBuf);
          address = legacyBtcAddressFast(compressed, payload21, addr25);
        }

        if (dbAddresses.has(address)) {
          let temp = i;
          for (let j = 31; j >= 0; j--) {
            privBuf[j] = Number(temp & 0xffn);
            temp >>= 8n;
          }
          const privateKeyHex = i.toString(16).padStart(64, '0');
          const privateKeyWif = isEvm ? `0x${privateKeyHex}` : privateKeyToWif(privBuf);

          self.postMessage({
            type: 'found',
            result: {
              address,
              privateKeyHex,
              privateKeyWif,
              matchedKeyHex: i.toString(16),
            },
          });
          return;
        }

        currentPoint = currentPoint.add(G);
        attempts++;

        if (attempts % REPORT_INTERVAL === 0) {
          const elapsedMs = Math.max(1, Date.now() - startedAt);
          self.postMessage({
            type: 'progress',
            speed: Math.floor((attempts / elapsedMs) * 1000),
            currentKeyHex: bigIntToHexNoPad(i),
            blockEnd: currentEnd.toString(16),
            workerIndex,
          });
          await new Promise((resolve) => setTimeout(resolve, 0));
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
        await new Promise((resolve) => setTimeout(resolve, 10));
      } else {
        self.postMessage({ type: 'exhausted' });
        return;
      }
    }
  } catch (loopError: any) {
    self.postMessage({ type: 'error', message: `Loop error: ${loopError.message}` });
  }
};
