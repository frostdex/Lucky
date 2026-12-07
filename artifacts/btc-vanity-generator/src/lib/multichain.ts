import { HDKey } from '@scure/bip32';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

// ============================================================================
// الأنواع والثوابت
// ============================================================================

export type MultiChainName = 'btc' | 'eth' | 'bnb' | 'polygon';

export const MULTI_CHAIN_OPTIONS = [
  { id: 'btc', label: 'Bitcoin', symbol: 'BTC', coinType: 0 },
  { id: 'eth', label: 'Ethereum', symbol: 'ETH', coinType: 60 },
  { id: 'bnb', label: 'BNB Smart Chain', symbol: 'BNB', coinType: 714 },
  { id: 'polygon', label: 'Polygon', symbol: 'POL', coinType: 966 },
] as const satisfies readonly {
  id: MultiChainName;
  label: string;
  symbol: string;
  coinType: number;
}[];

export const CHAIN_RPC_URLS: Record<Exclude<MultiChainName, 'btc'>, string> = {
  eth: 'https://ethereum-rpc.publicnode.com',
  bnb: 'https://bsc-rpc.publicnode.com',
  polygon: 'https://polygon-bor-rpc.publicnode.com',
};

export const EVM_ADDRESSES_PER_REQUEST = 100;
const EVM_RPC_MAX_ATTEMPTS = 6;
const EVM_RPC_MAX_RETRY_DELAY_MS = 60_000;
const EVM_RPC_TIMEOUT_MS = 30_000;
const EVM_MAX_CONCURRENT_CHUNKS = 4;

// إعدادات الكاش
const ADDRESS_CACHE_MAX_SIZE = 10_000;
const BALANCE_CACHE_MAX_SIZE = 5_000;
const BALANCE_CACHE_TTL_MS = 30_000;

// ثوابت مشتركة
const WEI_PER_ETH = 10n ** 18n;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const HEX_REGEX = /^[0-9a-fA-F]{64}$/;
const EVM_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
const HEX_BALANCE_REGEX = /^0x[0-9a-fA-F]+$/;
const VANITY_HEX_REGEX = /^[a-fA-F0-9]{1,21}$/;

// ============================================================================
// LRU Cache عام
// ============================================================================

class LRUCache<K, V> {
  private readonly map = new Map<K, V>();
  private readonly maxSize: number;
  public hits = 0;
  public misses = 0;

  constructor(maxSize: number) {
    this.maxSize = maxSize;
  }

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) this.map.delete(oldestKey);
    }
    this.map.set(key, value);
  }

  has(key
