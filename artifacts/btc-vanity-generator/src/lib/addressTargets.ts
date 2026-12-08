const BASE58_MAP = new Map<string, number>(
  Array.from('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz').map((c, i) => [c, i])
);

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_MAP = new Map<string, number>(
  Array.from(BECH32_CHARSET).map((c, i) => [c, i])
);
const BECH32_CONST = 1;
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function decodeBase58(str: string): Uint8Array {
  let num = 0n;
  for (let i = 0; i < str.length; i++) {
    const val = BASE58_MAP.get(str[i]);
    if (val === undefined) throw new Error(`Invalid Base58 char: ${str[i]}`);
    num = num * 58n + BigInt(val);
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  let leadingZeros = 0;
  while (leadingZeros < str.length && str[leadingZeros] === '1') leadingZeros++;
  const out = new Uint8Array(leadingZeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[out.length - 1 - i] = bytes[i];
  }
  return out;
}

function bech32Polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((top >> i) & 1) {
        chk ^= BECH32_GEN[i];
      }
    }
  }
  return chk;
}

function bech32HrpExpand(hrp: string): number[] {
  const ret: number[] = [];
  for (let i = 0; i < hrp.length; i++) {
    ret.push(hrp.charCodeAt(i) >> 5);
  }
  ret.push(0);
  for (let i = 0; i < hrp.length; i++) {
    ret.push(hrp.charCodeAt(i) & 31);
  }
  return ret;
}

function convertBits(data: number[], fromBits: number, toBits: number, pad: boolean): number[] | null {
  let acc = 0;
  let bits = 0;
  const ret: number[] = [];
  const maxv = (1 << toBits) - 1;
  const maxAcc = (1 << (fromBits + toBits - 1)) - 1;

  for (const value of data) {
    if (value < 0 || value >> fromBits !== 0) return null;
    acc = ((acc << fromBits) | value) & maxAcc;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >> bits) & maxv);
    }
  }

  if (pad) {
    if (bits > 0) ret.push((acc << (toBits - bits)) & maxv);
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) {
    return null;
  }

  return ret;
}

function bech32CreateChecksum(hrp: string, data: number[]): number[] {
  const values = bech32HrpExpand(hrp).concat(data).concat([0, 0, 0, 0, 0, 0]);
  const polymod = bech32Polymod(values) ^ BECH32_CONST;
  const ret: number[] = [];
  for (let p = 0; p < 6; p++) {
    ret.push((polymod >> (5 * (5 - p))) & 31);
  }
  return ret;
}

function decodeBc1qToHash160(address: string): Uint8Array | null {
  const lower = address.toLowerCase();
  if (!lower.startsWith('bc1q')) return null;

  const sepIdx = lower.lastIndexOf('1');
  if (sepIdx < 1 || sepIdx + 7 > lower.length) return null;

  const hrp = lower.slice(0, sepIdx);
  if (hrp !== 'bc') return null;

  const dataPart = lower.slice(sepIdx + 1);
  const decoded5: number[] = [];
  for (let i = 0; i < dataPart.length; i++) {
    const val = BECH32_MAP.get(dataPart[i]);
    if (val === undefined) return null;
    decoded5.push(val);
  }

  if (bech32Polymod(bech32HrpExpand(hrp).concat(decoded5)) !== BECH32_CONST) {
    return null;
  }

  const witnessVersion = decoded5[0];
  if (witnessVersion !== 0) return null;

  const payload5 = decoded5.slice(1, decoded5.length - 6);
  const programBytes = convertBits(payload5, 5, 8, false);
  if (!programBytes || programBytes.length !== 20) return null;

  return Uint8Array.from(programBytes);
}

export function hash160ToBech32Address(hash160: Uint8Array, hrp = 'bc'): string | null {
  if (hash160.length !== 20) return null;
  const payload5 = convertBits(Array.from(hash160), 8, 5, true);
  if (!payload5) return null;
  const data = [0, ...payload5];
  const checksum = bech32CreateChecksum(hrp, data);
  const combined = data.concat(checksum);
  return `${hrp}1${combined.map((v) => BECH32_CHARSET[v]).join('')}`;
}

export function addressesTo20ByteTargets(addresses: string[], isEvm: boolean): Uint8Array {
  const valid: Uint8Array[] = [];

  for (const raw of addresses) {
    const addr = raw.trim();
    if (!addr) continue;

    if (isEvm) {
      const hex = addr.replace(/^0x/i, '');
      if (hex.length !== 40 || !/^[0-9a-fA-F]{40}$/.test(hex)) continue;
      const b = new Uint8Array(20);
      for (let i = 0; i < 20; i++) {
        b[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      }
      valid.push(b);
    } else if (/^bc1q/i.test(addr)) {
      const segwitHash160 = decodeBc1qToHash160(addr);
      if (segwitHash160) {
        valid.push(segwitHash160);
      }
    } else {
      try {
        const decoded = decodeBase58(addr);
        if (decoded.length === 25) {
          valid.push(decoded.slice(1, 21));
        }
      } catch {
        // Ignore invalid addresses
      }
    }
  }

  const flat = new Uint8Array(valid.length * 20);
  valid.forEach((item, idx) => flat.set(item, idx * 20));
  return flat;
                                        }
