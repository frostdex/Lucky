const BASE58_MAP = new Map<string, number>(
  Array.from('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz').map((c, i) => [c, i])
);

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
    } else {
      try {
        const decoded = decodeBase58(addr);
        if (decoded.length === 25) {
          valid.push(decoded.slice(1, 21));
        }
      } catch {
        // تجاهل العناوين غير الصالحة
      }
    }
  }

  const flat = new Uint8Array(valid.length * 20);
  valid.forEach((item, idx) => flat.set(item, idx * 20));
  return flat;
  }
