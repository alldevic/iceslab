import { AsyncLocalStorage } from 'node:async_hooks';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from './generated/prisma/client.js';
import { config } from './config.js';

// B4 - explicitly bound the connection pool. The cron fan-out (node-stats /
// metrics / status polls each Promise.all across every node, plus the queue
// workers) can otherwise spike concurrent queries and exhaust Postgres
// connections on a 2 GB / 1 vCPU box. Default 10; tune via DATABASE_POOL_MAX,
// which config.ts bounds (a negative pool size never connects, silently).
const adapter = new PrismaPg({
  connectionString: config.DATABASE_URL,
  max: config.DATABASE_POOL_MAX,
});

const client = new PrismaClient({
  adapter,
  log: config.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
});

/**
 * 23.5: a dry run. Inside `onTransactionClient(tx, fn)` every read through
 * `prisma` goes to `tx`, so code written against the global client (the chain
 * renderer) draws the state a transaction has written but not committed. The
 * caller rolls the transaction back, and nothing leaves it. Outside it, and in
 * every other async context, `prisma` is the client it always was.
 */
const scoped = new AsyncLocalStorage<Prisma.TransactionClient>();

export function onTransactionClient<T>(tx: Prisma.TransactionClient, fn: () => Promise<T>): Promise<T> {
  return scoped.run(tx, fn);
}

/** 25.3: whether the caller runs inside a dry run, where shared caches must be neither read nor written. */
export function insideTransactionScope(): boolean {
  return scoped.getStore() !== undefined;
}

export const prisma: PrismaClient = new Proxy(client, {
  get(target, prop) {
    const tx = scoped.getStore();
    // 25.3: a TransactionClient has no `$transaction`, so the lookup below would fall through to the real client
    // and open a SECOND transaction that commits whatever it writes while the dry run is rolled back. Refused.
    if (tx && prop === '$transaction') {
      throw new Error('prisma.$transaction inside a dry run (onTransactionClient): use the transaction client, a nested transaction would commit');
    }
    const from = tx && prop in tx ? tx : target;
    const v = Reflect.get(from, prop, from) as unknown;
    return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(from) : v;
  },
});

export async function pingDatabase(): Promise<boolean> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}
