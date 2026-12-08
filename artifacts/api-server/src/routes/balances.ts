import { Router, type IRouter } from "express";
import {
  GetPublicBalancesBody,
  GetPublicBalancesResponse,
} from "@workspace/api-zod";
import { logger } from "../lib/logger";

const router: IRouter = Router();
const MAX_ADDRESSES = 100;
const REQUEST_TIMEOUT_MS = 15_000;

const RPC_URLS = {
  eth: "https://ethereum-rpc.publicnode.com",
  bnb: "https://bsc-rpc.publicnode.com",
  polygon: "https://polygon-bor-rpc.publicnode.com",
} as const;

type AddressBalance = {
  address: string;
  balance: string;
  unit: "sats" | "wei";
};

function isBitcoinAddress(address: string): boolean {
  const base58 = /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/;
  const bech32 = /^bc1[023456789ac-hj-np-z]{11,71}$/i;
  return (
    base58.test(address) ||
    (bech32.test(address) &&
      (address === address.toLowerCase() || address === address.toUpperCase()))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateAddresses(
  chain: "btc" | "eth" | "bnb" | "polygon",
  addresses: string[],
): string | null {
  const addressPattern =
    chain === "btc"
      ? isBitcoinAddress
      : (address: string) => /^0x[a-fA-F0-9]{40}$/.test(address);

  const invalidIndex = addresses.findIndex(
    (address) => !addressPattern(address),
  );
  return invalidIndex === -1
    ? null
    : `Invalid ${chain.toUpperCase()} address at index ${invalidIndex}.`;
}

async function fetchBitcoinBalances(
  addresses: string[],
): Promise<AddressBalance[]> {
  const url = new URL("https://blockchain.info/balance");
  url.searchParams.set("active", addresses.join("|"));
  url.searchParams.set("cors", "true");

  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(
      `Bitcoin balance provider returned HTTP ${response.status}.`,
    );
  }

  const payload: unknown = await response.json();
  if (!isRecord(payload)) {
    throw new Error("Bitcoin balance provider returned an invalid response.");
  }

  return addresses.map((address) => {
    const entry = payload[address];
    if (
      !isRecord(entry) ||
      typeof entry.final_balance !== "number" ||
      !Number.isSafeInteger(entry.final_balance) ||
      entry.final_balance < 0
    ) {
      throw new Error("Bitcoin balance provider returned an invalid balance.");
    }

    return {
      address,
      balance: String(entry.final_balance),
      unit: "sats",
    };
  });
}

async function fetchEvmBalances(
  chain: "eth" | "bnb" | "polygon",
  addresses: string[],
): Promise<AddressBalance[]> {
  const response = await fetch(RPC_URLS[chain], {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      addresses.map((address, index) => ({
        jsonrpc: "2.0",
        id: index + 1,
        method: "eth_getBalance",
        params: [address, "latest"],
      })),
    ),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(
      `${chain.toUpperCase()} RPC returned HTTP ${response.status}.`,
    );
  }

  const payload: unknown = await response.json();
  const items = Array.isArray(payload)
    ? payload
    : addresses.length === 1
      ? [payload]
      : null;
  if (!items) {
    throw new Error(
      `${chain.toUpperCase()} RPC returned an invalid batch response.`,
    );
  }

  const resultsById = new Map<number, string>();
  for (const item of items) {
    if (
      !isRecord(item) ||
      !Number.isInteger(item.id) ||
      typeof item.id !== "number" ||
      item.id < 1 ||
      item.id > addresses.length
    ) {
      throw new Error(
        `${chain.toUpperCase()} RPC returned an invalid batch response.`,
      );
    }
    if (item.error) {
      throw new Error(
        `${chain.toUpperCase()} RPC reported an address lookup error.`,
      );
    }
    if (
      typeof item.result !== "string" ||
      !/^0x[0-9a-f]+$/i.test(item.result)
    ) {
      throw new Error(
        `${chain.toUpperCase()} RPC returned an invalid balance.`,
      );
    }
    if (resultsById.has(item.id)) {
      throw new Error(
        `${chain.toUpperCase()} RPC returned duplicate batch results.`,
      );
    }
    resultsById.set(item.id, item.result);
  }

  return addresses.map((address, index) => {
    const result = resultsById.get(index + 1);
    if (result === undefined) {
      throw new Error(`${chain.toUpperCase()} RPC omitted a batch result.`);
    }
    return {
      address,
      balance: BigInt(result).toString(),
      unit: "wei",
    };
  });
}

router.post("/balances", async (req, res) => {
  const parsed = GetPublicBalancesBody.safeParse(req.body);
  if (!parsed.success) {
    res
      .status(400)
      .json({ error: "Provide a chain and between 1 and 100 addresses." });
    return;
  }

  const { chain, addresses } = parsed.data;
  if (addresses.length > MAX_ADDRESSES) {
    res.status(400).json({ error: "A maximum of 100 addresses is allowed." });
    return;
  }

  const addressError = validateAddresses(chain, addresses);
  if (addressError) {
    res.status(400).json({ error: addressError });
    return;
  }

  try {
    const balances =
      chain === "btc"
        ? await fetchBitcoinBalances(addresses)
        : await fetchEvmBalances(chain, addresses);
    res.json(GetPublicBalancesResponse.parse({ chain, balances }));
  } catch (error) {
    logger.error({ err: error, chain }, "Public balance lookup failed");
    res
      .status(502)
      .json({ error: "Unable to retrieve balances from the provider." });
  }
});

export default router;
