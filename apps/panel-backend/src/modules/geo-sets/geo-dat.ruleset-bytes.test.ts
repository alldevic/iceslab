import { describe, expect, it } from 'vitest';
import {
  GeoRuleSetTooLargeError,
  GeoTagUnknownError,
  geoipRuleSet,
  geoipRuleSetBytes,
  geositeRuleSet,
  geositeRuleSetBytes,
  parseGeoDat,
} from './geo-dat.js';
import { FULL, PLAIN, REGEX, ROOT, cidr, datFile as file, domain, geoip, site } from '../../../tests/helpers/geo-dat.js';

/**
 * 22.1: the rule-set JSON of a tag built from the file's bytes, which has to
 * be the very bytes JSON.stringify(geositeRuleSet(...)) gives: the sha256 of a
 * chain rule-set is what the node's card compares, so a different spelling of
 * the same list would be a push to every node.
 */
const LIMIT = 1 << 30;
const same = (f: Uint8Array, tag: string) => {
  const index = parseGeoDat(f, 'geosite');
  expect(geositeRuleSetBytes(f, index, tag, LIMIT).toString()).toBe(JSON.stringify(geositeRuleSet(f, index, tag)));
};

describe('geositeRuleSetBytes', () => {
  const mixed = file(
    site(
      'MIXED',
      domain(ROOT, 'b.com'),
      domain(ROOT, 'a.com'),
      domain(ROOT, 'cn'),
      domain(ROOT, 'a.com'),
      domain(FULL, 'a.com'),
      domain(FULL, 'www.z.org'),
      domain(PLAIN, 'ads'),
      domain(PLAIN, 'ads'),
      domain(REGEX, '^r\\d+\\.x$'),
      domain(REGEX, '^a\\.'),
    ),
    site('ONLY-ROOT', domain(ROOT, 'x.ru')),
    site('ONLY-KEYWORD', domain(PLAIN, 'kw')),
    site('ATTRS', domain(ROOT, 'a.com', ['ads']), domain(ROOT, 'b.com')),
  );

  it.each(['mixed', 'only-root', 'only-keyword', 'MIXED'])('%s: the bytes of JSON.stringify of the rule-set', (tag) => same(mixed, tag));

  it('a tag with attributes goes the same way through the strings', () => same(mixed, 'attrs@ads'));

  it('sorted as the strings sort: a one-byte before a longer one with the same start, dots included', () => {
    same(file(site('S', domain(ROOT, 'a'), domain(ROOT, 'a.b'), domain(ROOT, 'a-b'), domain(ROOT, 'ab'), domain(FULL, 'a.b'), domain(ROOT, 'A.com'))), 's');
  });

  it('non-ASCII text (valid UTF-8) is written as it is, in code point order', () => {
    same(file(site('S', domain(ROOT, 'пример.рф'), domain(ROOT, 'example.com'), domain(ROOT, '例え.jp'), domain(PLAIN, 'ключ'))), 's');
  });

  it('a value that JSON escapes (quote, backslash, control) and a code point above U+FFFF take the strings path, same bytes', () => {
    same(file(site('S', domain(REGEX, '^a"b\\\\c$'), domain(ROOT, 'x.com'), domain(REGEX, '^tab\there$'))), 's');
    same(file(site('S', domain(ROOT, '\u{1F600}.com'), domain(ROOT, 'Ａ.com'), domain(ROOT, 'a.com'))), 's');
  });

  it('an unknown tag throws as the strings path does', () => {
    const index = parseGeoDat(mixed, 'geosite');
    expect(() => geositeRuleSetBytes(mixed, index, 'nope', LIMIT)).toThrow(GeoTagUnknownError);
  });

  it('past the budget the rule-set is refused with its size and the knob, never built', () => {
    const domains = Array.from({ length: 2000 }, (_, i) => domain(ROOT, `d${i}.example-site.ru`));
    const f = file(site('BIG', ...domains));
    const index = parseGeoDat(f, 'geosite');
    const err = (() => {
      try {
        geositeRuleSetBytes(f, index, 'big', 10_000);
      } catch (e) {
        return e as GeoRuleSetTooLargeError;
      }
      throw new Error('built');
    })();
    expect(err).toBeInstanceOf(GeoRuleSetTooLargeError);
    expect(err.message).toMatch(/rule-set of tag "big" would be about \d+ MB, over the 0 MB the panel builds \(GEO_CACHE_MAX_MB\)/);
    expect(geositeRuleSetBytes(f, index, 'big', LIMIT).length).toBeGreaterThan(10_000);
  });
});

describe('geoipRuleSetBytes', () => {
  const f = file(geoip('RU', cidr([1, 2, 3, 0], 24), cidr([5, 6, 0, 0], 16)));
  it('the bytes of JSON.stringify of the rule-set, the complement too', () => {
    const index = parseGeoDat(f, 'geoip');
    for (const tag of ['ru', '!ru']) expect(geoipRuleSetBytes(f, index, tag, LIMIT).toString()).toBe(JSON.stringify(geoipRuleSet(f, index, tag)));
  });
});
