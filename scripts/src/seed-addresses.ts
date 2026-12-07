import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';

const seedFile = await readFile(resolve(process.cwd(), 'api/seed.ts'), 'utf8');
const start = seedFile.indexOf('const ADDRESSES_LIST = [');
const end = seedFile.indexOf('];', start);

if (start === -1 || end === -1) {
  throw new Error('ADDRESSES_LIST not found in api/seed.ts');
}

const addressBlock = seedFile.slice(start, end);
const ADDRESSES_LIST = [...addressBlock.matchAll(/"([^"]+)"/g)].map(match => match[1]);
const prisma = new PrismaClient();

try {
  const uniqueAddresses = [...new Set(ADDRESSES_LIST)].map(address => ({ address }));
  const result = await prisma.address.createMany({
    data: uniqueAddresses,
    skipDuplicates: true,
  });

  console.log(JSON.stringify({
    addressesInFile: ADDRESSES_LIST.length,
    uniqueAddressesInFile: uniqueAddresses.length,
    inserted: result.count,
  }));
} finally {
  await prisma.$disconnect();
}
