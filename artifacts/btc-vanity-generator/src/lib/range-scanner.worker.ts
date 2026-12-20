/// <reference lib="webworker" />

import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { saveSearchProgress } from './persistence';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, number>(
  BASE58_ALPHABET.split('').map((ch, idx) => [ch, idx]),
);
const WASM_CHUNK_SIZE = 150_000;
const U256_MAX = (1n << 256n) - 1n;

type WasmScanModule = {
  default?: (input?: RequestInfo | URL | BufferSource) => Promise<unknown>;
  scan_batch: (
    startHex: string,
    count: number,
    isEvm: boolean,
    targets20Bytes: Uint8Array,
  ) => Uint8Array;
};

let wasmScanBatch: WasmScanModule['scan_batch'] | null = null;
let wasmInitPromise: Promise<WasmScanModule['scan_batch'] | null> | null = null;

async function ensureWasmScanBatch(): Promise<WasmScanModule['scan_batch'] | null> {
  if (wasmScanBatch) return wasmScanBatch;
  if (wasmInitPromise) return wasmInitPromise;

  wasmInitPromise = (async () => {
    const candidates = [
      '../wasm/pkg/keyhunter_wasm.js',
      '../../wasm/pkg/keyhunter_wasm.js',
      '/wasm/pkg/keyhunter_wasm.js',
    ];
    for (const specifier of candidates) {
      try {
        const mod = (await import(/* @vite-ignore */ specifier)) as WasmScanModule;
        if (typeof mod.scan_batch === 'function') {
          if (typeof mod.default === 'function') {
            await mod.default();
          }
          wasmScanBatch = mod.scan_batch;
          return wasmScanBatch;
        }
      } catch {
        // Try next path; fallback to JS loop if unavailable
      }
    }
    return null;
  })();

  return wasmInitPromise;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let r = 0n;
  for (let i = 0; i < bytes.length; i++) r = (r << 8n) | BigInt(bytes[i]);
  return r;
}

function bigIntToBytes32(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let temp = value;
  for (let j = 31; j >= 0; j--) {
    out[j] = Number(temp & 0xffn);
    temp >>= 8n;
  }
  return out;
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

function base58Decode(input: string): Uint8Array | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  let value = 0n;
  for (let i = 0; i < trimmed.length; i++) {
    const digit = BASE58_MAP.get(trimmed[i]);
    if (digit === undefined) return null;
    value = value * 58n + BigInt(digit);
  }

  const raw: number[] = [];
  while (value > 0n) {
    raw.push(Number(value & 0xffn));
    value >>= 8n;
  }
  raw.reverse();

  let leadingZeros = 0;
  while (leadingZeros < trimmed.length && trimmed[leadingZeros] === '1') {
    leadingZeros++;
  }

  const out = new Uint8Array(leadingZeros + raw.length);
  out.set(raw, leadingZeros);
  return out;
}

function addressToHash20(address: string, isEvm: boolean): Uint8Array | null {
  const trimmed = address.trim();
  if (isEvm) {
    const clean = trimmed.replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]{40}$/.test(clean)) return null;
    const out = new Uint8Array(20);
    for (let i = 0; i < 20; i++) {
      out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  const decoded = base58Decode(trimmed);
  if (!decoded || decoded.length !== 25) return null;
  const payload = decoded.subarray(0, 21);
  const checksum = sha256(sha256(payload));
  for (let i = 0; i < 4; i++) {
    if (checksum[i] !== decoded[21 + i]) return null;
  }
  return payload.slice(1, 21);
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

function legacyBtcAddress(pub: Uint8Array): string {
  const h = ripemd160(sha256(pub));
  const payload = new Uint8Array(21);
  payload[0] = 0;
  payload.set(h, 1);
  const cs = sha256(sha256(payload)).subarray(0, 4);
  const addr = new Uint8Array(25);
  addr.set(payload, 0);
  addr.set(cs, 21);
  return base58Encode(addr);
}

function evmAddress(pub: Uint8Array): string {
  const hash = keccak_256(pub.subarray(1));
  let hex = '';
  for (let i = 12; i < 32; i++) hex += hash[i].toString(16).padStart(2, '0');
  return `0x${hex}`;
}

function parseBigIntHex(hex: string): bigint {
  const cleaned = hex.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]+$/.test(cleaned)) throw new Error('Invalid hex.');
  return BigInt(`0x${cleaned}`);
}

function emitHit(
  matchedKey: bigint,
  start: bigint,
  end: bigint,
  isEvm: boolean,
  chain: string,
): void {
  const privateKey = bigIntToBytes32(matchedKey);
  const pubKey = secp256k1.getPublicKey(privateKey, !isEvm);
  const address = isEvm ? evmAddress(pubKey) : legacyBtcAddress(pubKey);
  const privateKeyHex = matchedKey.toString(16).padStart(64, '0');
  const privateKeyWif = isEvm ? `0x${privateKeyHex}` : privateKeyToWif(privateKey);

  const resultPayload = {
    address,
    privateKeyHex,
    privateKeyWif,
    balance: '0.00',
    matchedKeyHex: matchedKey.toString(16),
    rangeStartHex: start.toString(16),
    rangeEndHex: end.toString(16),
    chain: isEvm ? chain : 'btc',
  };

  saveSearchProgress(resultPayload);
  self.postMessage({ type: 'found', result: resultPayload });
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
  const { startHex, endHex, targetAddress, chain = 'btc' } = msg;

  const isEvm = Boolean(chain && chain !== 'btc' && chain !== 'bitcoin');
  const target = targetAddress.trim().toLowerCase();

  let start: bigint;
  let end: bigint;
  try {
    start = parseBigIntHex(startHex);
    end = parseBigIntHex(endHex);
    if (start > end) throw new Error('Start > End.');
  } catch (e: any) {
    self.postMessage({ type: 'error', message: e.message });
    return;
  }

  const startedAt = Date.now();
  const rangeSize = end - start + 1n;
  const targetHash20 = addressToHash20(targetAddress, isEvm);
  const scanBatch = targetHash20 ? await ensureWasmScanBatch() : null;

  let attempts = 0;
  let cursor = start;

  if (scanBatch && targetHash20) {
    while (cursor <= end) {
      if (stopped) {
        self.postMessage({ type: 'exhausted' });
        return;
      }

      const remaining = end - cursor + 1n;
      const chunkCount = remaining > BigInt(WASM_CHUNK_SIZE) ? WASM_CHUNK_SIZE : Number(remaining);
      const hitBytes = scanBatch(cursor.toString(16), chunkCount, isEvm, targetHash20);

      if (hitBytes && hitBytes.length >= 33 && hitBytes[0] === 1) {
        const matchedKey = bytesToBigInt(hitBytes.subarray(1, 33));
        emitHit(matchedKey, start, end, isEvm, chain);
        return;
      }

      attempts += chunkCount;
      cursor += BigInt(chunkCount);

      const elapsedMs = Math.max(1, Date.now() - startedAt);
      const progressPercent = Number(((cursor - start) * 10000n) / rangeSize) / 100;
      self.postMessage({
        type: 'progress',
        attempts,
        elapsedMs,
        speed: Math.floor((attempts / elapsedMs) * 1000),
        percent: progressPercent,
        currentKeyHex: (cursor > end ? end : cursor).toString(16),
      });

      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    self.postMessage({
      type: 'exhausted',
      attempts,
      elapsedMs: Math.max(1, Date.now() - startedAt),
    });
    return;
  }

  // Fallback JS loop (e.g. non-Base58 address format or Wasm unavailable)
  const privateKey = new Uint8Array(32);
  for (let i = start; i <= end; i++) {
    if (stopped) {
      self.postMessage({ type: 'exhausted' });
      return;
    }

    let temp = i;
    for (let j = 31; j >= 0; j--) {
      privateKey[j] = Number(temp & 0xffn);
      temp >>= 8n;
    }

    try {
      const pubKey = secp256k1.getPublicKey(privateKey, !isEvm);
      const address = isEvm ? evmAddress(pubKey) : legacyBtcAddress(pubKey);
      const isMatch = isEvm ? address.toLowerCase() === target : address === targetAddress.trim();

      if (isMatch) {
        emitHit(i, start, end, isEvm, chain);
        return;
      }
    } catch {
      attempts++;
      continue;
    }

    attempts++;

    if (attempts % 5000 === 0) {
      const elapsedMs = Math.max(1, Date.now() - startedAt);
      const progressPercent = Number(((i - start) * 10000n) / rangeSize) / 100;

      self.postMessage({
        type: 'progress',
        attempts,
        elapsedMs,
        speed: Math.floor((attempts / elapsedMs) * 1000),
        percent: progressPercent,
        currentKeyHex: i.toString(16),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  if (end === U256_MAX) {
    // Keep exact upper-bound termination semantics
  }

  self.postMessage({
    type: 'exhausted',
    attempts,
    elapsedMs: Math.max(1, Date.now() - startedAt),
  });
};
