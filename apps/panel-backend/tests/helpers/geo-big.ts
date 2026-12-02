import { closeSync, openSync, writeSync } from 'node:fs';

/**
 * A large synthetic geosite.dat written to disk part by part (never held in
 * memory whole), for the tests that run a child `node --max-old-space-size`
 * over a file of the size runetfreedom ships (91 MB, 1.6 million domains in
 * its big tags). Every domain is `domain` type with a unique 25-character
 * value, so a record is 31 bytes and a tag's size is known before it is
 * written. Schema in src/modules/geo-sets/geo-dat.ts.
 */

const VALUE_LENGTH = 25;
const RECORD = 31;

const varint = (n: number): number[] => {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return out;
};

export interface BigTag {
  code: string;
  domains: number;
}

export interface BigGeosite {
  path: string;
  bytes: number;
  domains: number;
}

/** `d` + 7 base-36 digits + `x-example-site.ru`: unique for each index. */
export const bigDomainValue = (i: number): string => `d${i.toString(36).padStart(7, '0')}x-example-site.ru`;

/** Writes the tags in order to `path`; returns what was written. */
export function writeBigGeosite(path: string, tags: BigTag[]): BigGeosite {
  const fd = openSync(path, 'w');
  let written = 0;
  let next = 0;
  try {
    for (const tag of tags) {
      const code = Buffer.from(tag.code, 'utf8');
      const inner = 2 + code.length + tag.domains * RECORD;
      const head = Buffer.from([0x0a, ...varint(inner), 0x0a, code.length, ...code]);
      written += writeSync(fd, head);
      const part = 200_000;
      const buf = Buffer.allocUnsafe(part * RECORD);
      for (let left = tag.domains; left > 0; ) {
        const n = Math.min(part, left);
        let o = 0;
        for (let k = 0; k < n; k++) {
          // field 2 (domain): len 29 = type (08 02) + value (12 19 <25 bytes>)
          buf[o++] = 0x12;
          buf[o++] = 29;
          buf[o++] = 0x08;
          buf[o++] = 0x02;
          buf[o++] = 0x12;
          buf[o++] = VALUE_LENGTH;
          o += buf.write(bigDomainValue(next++), o, 'latin1');
        }
        written += writeSync(fd, buf, 0, o);
        left -= n;
      }
    }
  } finally {
    closeSync(fd);
  }
  return { path, bytes: written, domains: next };
}

/** About `targetBytes`: a few small tags, a `mid` of 1.64 million domains (a
 *  big tag of the real file) and a `big` with the rest. */
export function bigGeositeLayout(targetBytes: number): BigTag[] {
  const small: BigTag[] = Array.from({ length: 100 }, (_, i) => ({ code: `SMALL${i}`, domains: 50 }));
  const mid = 1_640_000;
  const rest = Math.floor(targetBytes / RECORD) - mid - 100 * 50;
  return [...small, { code: 'MID', domains: mid }, { code: 'BIG', domains: Math.max(rest, 1) }];
}
