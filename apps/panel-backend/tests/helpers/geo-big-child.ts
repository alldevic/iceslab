/**
 * The child of geo-memory.test.ts: runs one measurement under
 * `node --expose-gc --max-old-space-size=N --import tsx` and prints one JSON
 * line, so the heap it is held to is the child's own and a miss is a real OOM.
 *
 *   parse <file>                  parseGeoDat of the file
 *   ext <file> <tag>              the ext-list of a category
 *   ruleset <file> <tag> <maxMB>  the rule-set JSON of a tag
 *   blob <sha256>                 readGeoBlob of a stored file

 *   url <file> <sha256>           a url set 'big' fetched from the file (a stream) up to verified
 *   lay <nodeId>...               layOutGeo for the nodes at once, an agent that keeps what it is sent
 */
import { readFileSync } from 'node:fs';

const gc = () => (globalThis as unknown as { gc?: () => void }).gc?.();
const mb = (n: number) => Math.round((n / 1048576) * 10) / 10;
const [mode, ...args] = process.argv.slice(2);
gc();
const base = process.memoryUsage().heapUsed;
let peak = 0;
const sample = setInterval(() => (peak = Math.max(peak, process.memoryUsage().heapUsed)), 5);
const heapMB = () => mb(Math.max(peak, process.memoryUsage().heapUsed) - base);
const done = (o: Record<string, unknown>) => {
  clearInterval(sample);
  process.stdout.write(`${JSON.stringify({ ...o, peakHeapMB: heapMB() })}\n`);
};

if (mode === 'parse') {
  const { parseGeoDat } = await import('../../src/modules/geo-sets/geo-dat.js');
  const buf = readFileSync(args[0]!);
  gc();
  const before = process.memoryUsage().heapUsed;
  const index = parseGeoDat(buf, 'geosite');
  gc();
  done({ tags: index.tags.length, afterGcMB: mb(process.memoryUsage().heapUsed - before) });
} else if (mode === 'ext') {
  const { geoFileOf } = await import('../../src/modules/geo-sets/geo-public-cache.js');
  const { categoryOf } = await import('../../src/modules/geo-sets/geo-ext-lists.js');
  const file = geoFileOf(readFileSync(args[0]!));
  file.index('geosite');
  gc();
  const before = process.memoryUsage().heapUsed;
  peak = 0;
  const got = categoryOf(file, args[1]!);
  done({ refusedAt: typeof got === 'number' ? got : null, afterRefusalMB: mb(Math.max(peak, process.memoryUsage().heapUsed) - before) });
} else if (mode === 'ruleset') {
  const { geoFileOf } = await import('../../src/modules/geo-sets/geo-public-cache.js');
  const { GeoRuleSetTooLargeError, ruleSetBytes } = await import('../../src/modules/geo-sets/geo-dat.js');
  const file = geoFileOf(readFileSync(args[0]!));
  const index = file.index('geosite');
  gc();
  peak = 0;
  try {
    const out = ruleSetBytes(file.buf, index, args[1]!, Number(args[2]) * 1048576);
    done({ bytes: out.length, refused: null });
  } catch (err) {
    if (!(err instanceof GeoRuleSetTooLargeError)) throw err;
    done({ bytes: null, refused: err.message });
  }
} else if (mode === 'blob') {
  const { readGeoBlob } = await import('../../src/modules/geo-sets/geo-blob.js');
  const { prisma } = await import('../../src/prisma.js');
  await prisma.$queryRaw`SELECT 1`;
  gc();
  peak = 0;
  const out = await readGeoBlob(args[0]!);
  done({ bytes: out?.length ?? null, first: out ? out[0] : null });
  await prisma.$disconnect();
} else if (mode === 'url') {
  const { createReadStream } = await import('node:fs');
  const { Readable } = await import('node:stream');
  const { prisma } = await import('../../src/prisma.js');
  const { fetchUrl } = await import('../../src/modules/geo-sets/geo-sets.store.js');
  const set = await prisma.geoSet.create({
    data: { name: 'big', kind: 'geosite', sourceType: 'url', url: 'https://lists.example.com/geosite.dat', sha256Source: 'manual', sha256Manual: args[1]! },
    select: { id: true },
  });
  gc();
  peak = 0;
  const body = Readable.toWeb(createReadStream(args[0]!)) as unknown as ReadableStream<Uint8Array>;
  const out = await fetchUrl(set.id, (async () => new Response(body)) as typeof fetch);
  done({ status: out.status, error: out.status === 'broken' ? out.error : null });
  await prisma.$disconnect();
} else if (mode === 'lay') {
  const { layOutGeo } = await import('../../src/modules/geo-sets/geo-push.js');
  const { prisma } = await import('../../src/prisma.js');
  await prisma.$queryRaw`SELECT 1`;
  gc();
  peak = 0;
  let sent = 0;
  let live = 0;
  let overlap = 0;
  const agent = {
    async listAssets() {
      return { files: [] };
    },
    async putAsset(name: string, bytes: Uint8Array, sha256: string) {
      live += bytes.length;
      overlap = Math.max(overlap, live);
      sent += bytes.length;
      await new Promise((r) => setTimeout(r, 50));
      live -= bytes.length;
      return { name, sha256, size: bytes.length };
    },
  };
  const geos = await Promise.all(args.map((id) => layOutGeo(agent as never, id)));
  done({ nodes: geos.length, files: geos.map((g) => g?.files.length), sentMB: mb(sent) });
  await prisma.$disconnect();
} else {
  throw new Error(`unknown mode ${mode}`);
}
