import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';

export type PlutusSelfTestResult = {
  name: string;
  expected: string;
  actual: string;
  passed: boolean;
};

const TEST_PRIVATE_KEY = new Uint8Array(32);
TEST_PRIVATE_KEY[31] = 1;

const EXPECTED_PUBLIC_KEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const EXPECTED_HASH160 = '751e76e8199196d454941c45d1b3a323f1433bd6';
const EXPECTED_P2PKH_ADDRESS = '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH';
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function encodeBase58(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);

  let encoded = '';
  while (value > 0n) {
    const remainder = Number(value % 58n);
    encoded = BASE58_ALPHABET[remainder] + encoded;
    value /= 58n;
  }

  for (const byte of bytes) {
    if (byte !== 0) break;
    encoded = '1' + encoded;
  }
  return encoded;
}

function makeP2pkhAddress(hash160: Uint8Array): string {
  const payload = new Uint8Array(21);
  payload[0] = 0x00;
  payload.set(hash160, 1);

  const firstHash = sha256(payload);
  const checksum = sha256(firstHash).slice(0, 4);
  const checkedPayload = new Uint8Array(payload.length + checksum.length);
  checkedPayload.set(payload);
  checkedPayload.set(checksum, payload.length);
  return encodeBase58(checkedPayload);
}

function privateKeyToWif(privateKey: Uint8Array, compressed = true): string {
  const extendedKey = new Uint8Array(compressed ? 34 : 33);
  extendedKey[0] = 0x80;
  extendedKey.set(privateKey, 1);
  if (compressed) extendedKey[33] = 0x01;
  
  const hash = sha256(sha256(extendedKey));
  const checksum = hash.slice(0, 4);
  const finalKey = new Uint8Array(extendedKey.length + 4);
  finalKey.set(extendedKey, 0);
  finalKey.set(checksum, extendedKey.length);
  return encodeBase58(finalKey);
}

// ============================================
// Plutus Self-Test (التحقق من صحة الخوارزمية)
// ============================================
export function runPlutusSelfTest(): PlutusSelfTestResult[] {
  const publicKey = secp256k1.getPublicKey(TEST_PRIVATE_KEY, true);
  const publicKeyHash = ripemd160(sha256(publicKey));
  const address = makeP2pkhAddress(publicKeyHash);

  const checks = [
    { name: 'secp256k1 public key', expected: EXPECTED_PUBLIC_KEY, actual: toHex(publicKey) },
    { name: 'HASH160 (RIPEMD160(SHA256(pubkey)))', expected: EXPECTED_HASH160, actual: toHex(publicKeyHash) },
    { name: 'Bitcoin mainnet P2PKH test address', expected: EXPECTED_P2PKH_ADDRESS, actual: address },
  ];

  return checks.map((check) => ({
    ...check,
    passed: check.expected === check.actual,
  }));
}

// ============================================
// Plutus Brute Forcer (المنطق الأساسي لـ plutus.py)
// ============================================
export type PlutusProgress = {
  keysPerSec: number;
  currentKey: string;
  currentAddress: string;
};

export type PlutusMatch = {
  address: string;
  privateKeyHex: string;
  privateKeyWif: string;
  privateKeyDecimal: string;
};

export type PlutusOptions = {
  startHex: string;           // بداية النطاق (Hex)
  endHex: string;             // نهاية النطاق (Hex)
  addresses: Set<string>;     // العناوين اللي كتقلب عليهم
  onProgress?: (progress: PlutusProgress) => void;
  onMatch?: (match: PlutusMatch) => void;
  signal?: { aborted: boolean };
  yieldEvery?: number;        // عدد المفاتيح قبل إعطاء فرصة للـ Event Loop
};

export async function runPlutus(options: PlutusOptions): Promise<PlutusMatch | null> {
  const {
    startHex,
    endHex,
    addresses,
    onProgress,
    onMatch,
    signal,
    yieldEvery = 10000,
  } = options;

  let currentInt = BigInt(`0x${startHex.replace(/^0x/i, '')}`);
  const endInt = BigInt(`0x${endHex.replace(/^0x/i, '')}`);
  
  // 🛠️ السر هنا: Point Addition
  // كنبداو من النقطة ديال startHex، ومن بعد كنزيدو G فـ كل خطوة
  let currentPoint = secp256k1.ProjectivePoint.fromPrivateKey(currentInt);
  const G = secp256k1.ProjectivePoint.BASE;
  
  const startedAt = Date.now();
  let attempts = 0;
  
  while (currentInt <= endInt) {
    if (signal?.aborted) return null;
    
    // توليد العنوان من النقطة الحالية
    const publicKeyBytes = currentPoint.toRawBytes(true);
    const hash160 = ripemd160(sha256(publicKeyBytes));
    const address = makeP2pkhAddress(hash160);
    
    // التحقق من المطابقة
    if (addresses.has(address)) {
      const privateKeyBytes = new Uint8Array(32);
      let temp = currentInt;
      for (let j = 31; j >= 0; j--) { 
        privateKeyBytes[j] = Number(temp & 0xffn); 
        temp >>= 8n; 
      }
      
      const match: PlutusMatch = {
        address,
        privateKeyHex: currentInt.toString(16).padStart(64, '0'),
        privateKeyWif: privateKeyToWif(privateKeyBytes),
        privateKeyDecimal: currentInt.toString(),
      };
      
      onMatch?.(match);
      return match;
    }
    
    // 🛠️ Point Addition: النقطة التالية = الحالية + G
    currentPoint = currentPoint.add(G);
    currentInt += 1n;
    attempts++;
    
    // تحديث التقدم
    if (attempts % yieldEvery === 0) {
      const elapsedMs = Math.max(1, Date.now() - startedAt);
      const speed = Math.floor((attempts / elapsedMs) * 1000);
      
      onProgress?.({
        keysPerSec: speed,
        currentKey: currentInt.toString(16),
        currentAddress: address,
      });
      
      // إعطاء فرصة للـ Event Loop (مهم فـ Cloudflare Workers)
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  
  return null;
}

// ============================================
// Plutus Worker (للاستخدام فـ Cloudflare Workers)
// ============================================
export async function runPlutusInWorker(
  startHex: string,
  endHex: string,
  addresses: string[],
  onProgress?: (keysPerSec: number) => void,
): Promise<PlutusMatch | null> {
  const addressSet = new Set(addresses);
  
  return runPlutus({
    startHex,
    endHex,
    addresses: addressSet,
    onProgress: (p) => onProgress?.(p.keysPerSec),
    yieldEvery: 5000,
  });
      }
