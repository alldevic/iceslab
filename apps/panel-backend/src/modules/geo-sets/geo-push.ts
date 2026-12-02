import { createHash } from 'node:crypto';
import { GEO_AGENT_OLD_FILE_MAX_BYTES, type NodeGeo, type NodeGeoFile, type NodeGeoIntended } from '@iceslab/shared';
import { prisma } from '../../prisma.js';
import { NodeRequestError, type NodeTransport } from '../nodes/nodes.transport.js';
import { chainRuleSetFileName, collectGeoUses, nodeFileName, type GeoUseSite } from './geo-refs.js';
import { policyViaChainByNode } from '../nodes/node-cascade-needs.js';
import { GeoRuleSetTooLargeError, GeoTagUnknownError, ruleSetBytes, type GeoDatIndex } from './geo-dat.js';
import { geoFileBySha, geoRuleSetMaxBytes } from './geo-public-cache.js';

/**
 * The `geo` of a push (phase 9.2, geo-contract.md sections 1, 2 and 7): which
 * files a node stands on, laid out on the agent before the push names them.
 *
 * Files follow the node's PINS, not the sets' current versions. A set a node
 * starts naming has no pin yet and is pinned to current on its first push:
 * no session there stands on it, so nothing is restarted behind anybody's
 * back. Everything after that moves only by a rollout.
 *
 * Two readers since phase 9.3. xray reads the set's `.dat`. The chain process
 * at a cascade ENTRY reads one rule-set JSON per tag its route policies name
 * (chain-policy.ts), built here from the same pinned version, so a tag is one
 * list of domains on both.
 */

/** A label for a set of files: the first 12 hex of the sha256 of their
 *  sorted "name sha256" lines. Only a label; comparison is by file. */
/** A file the push did not lay out, and why: the push goes on without it. */
export interface GeoLayOutNote {
  name: string;
  reason: string;
}

export function geoVersionOf(files: { name: string; sha256: string }[]): string {
  const lines = files.map((f) => `${f.name} ${f.sha256}\n`).sort();
  return createHash('sha256').update(lines.join('')).digest('hex').slice(0, 12);
}

// ---------------------------------------------------------------- chain rule-sets

interface Built {
  bytes: Buffer;
  sha256: string;
}

/** What a rule-set is without its bytes: the sha256 and size are all the node
 *  card and the plan need, and the bytes of a big tag are tens of megabytes. */
type BuiltMeta = { sha256: string; size: number } | { refused: string } | null;

/** The file with its index, from the one cache of geo files (geo-public-cache.ts). */
export async function parsedVersion(
  sha256: string,
  kind: 'geosite' | 'geoip' = 'geosite',
): Promise<{ buf: Uint8Array; index: GeoDatIndex }> {
  const file = await geoFileBySha(sha256);
  if (!file) throw new Error(`geo blob ${sha256} is gone`);
  return { buf: file.buf, index: file.index(kind) };
}

/** Built rule-sets by (version sha, tag), without bytes. Content-addressed, so never stale. */
const built = new Map<string, BuiltMeta>();
const BUILT_KEEP = 4096;
/** Their bytes, least recently used out first, a bounded total: a push builds
 *  them for the node it lays out, and the next node of the same version has them. */
const builtBytes = new Map<string, Buffer>();
let builtBytesTotal = 0;
const BUILT_BYTES_MAX = 64 * 1024 * 1024;

function keepBytes(key: string, bytes: Buffer): void {
  if (bytes.length > BUILT_BYTES_MAX) return;
  builtBytes.set(key, bytes);
  builtBytesTotal += bytes.length;
  for (const [k, v] of builtBytes) {
    if (builtBytesTotal <= BUILT_BYTES_MAX) break;
    if (k === key) continue;
    builtBytes.delete(k);
    builtBytesTotal -= v.length;
  }
}

/** For tests. */
export function resetChainRuleSetCache(): void {
  built.clear();
  builtBytes.clear();
  builtBytesTotal = 0;
}

async function buildRuleSet(versionSha: string, tag: string, kind: 'geosite' | 'geoip'): Promise<Built | null> {
  const { buf, index } = await parsedVersion(versionSha, kind);
  try {
    const bytes = ruleSetBytes(buf, index, tag, geoRuleSetMaxBytes());
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch (err) {
    if (!(err instanceof GeoTagUnknownError)) throw err;
    return null;
  }
}

/**
 * The chain's rule-set for one tag of one verified geosite version, or null
 * when the version has no such tag: the file is then not laid out, and the
 * chain config that names it fails `sing-box check` on the node in the
 * engine's words, the same as xray fails an `ext:` whose tag is gone.
 * A tag too big for the panel's budget is refused (GeoRuleSetTooLargeError).
 */
export async function chainRuleSetMeta(
  versionSha: string,
  tag: string,
  kind: 'geosite' | 'geoip' = 'geosite',
): Promise<BuiltMeta> {
  const key = `${kind}|${versionSha}|${tag}`;
  if (built.has(key)) return built.get(key)!;
  let meta: BuiltMeta;
  try {
    const rs = await buildRuleSet(versionSha, tag, kind);
    if (rs) keepBytes(key, rs.bytes);
    meta = rs && { sha256: rs.sha256, size: rs.bytes.length };
  } catch (err) {
    if (!(err instanceof GeoRuleSetTooLargeError)) throw err;
    meta = { refused: err.message };
  }
  if (built.size >= BUILT_KEEP) built.delete(built.keys().next().value!);
  built.set(key, meta);
  return meta;
}

/** The rule-set with its bytes, or null (no such tag, or refused). */
export async function chainRuleSet(
  versionSha: string,
  tag: string,
  kind: 'geosite' | 'geoip' = 'geosite',
): Promise<Built | null> {
  const meta = await chainRuleSetMeta(versionSha, tag, kind);
  if (!meta || 'refused' in meta) return null;
  const key = `${kind}|${versionSha}|${tag}`;
  const hit = builtBytes.get(key);
  if (hit) {
    builtBytes.delete(key);
    builtBytes.set(key, hit);
    return { bytes: hit, sha256: meta.sha256 };
  }
  const rs = await buildRuleSet(versionSha, tag, kind);
  if (!rs) return null;
  keepBytes(key, rs.bytes);
  return rs;
}

/**
 * Behind a direction of an enabled cascade: its chain reads its node policy
 * (E53). One answer for the push and for the set's plan and count, so the
 * two never disagree about which files the exit is to hold.
 */
export async function isCascadeExit(nodeId: string): Promise<boolean> {
  const n = await prisma.cascadeDirectionNode.count({
    where: { nodeId, direction: { cascade: { enabled: true } } },
  });
  return n > 0;
}

/**
 * Whether the chain of `nodeId` carries out its NODE policy, so the rule-sets
 * that policy names have to be on the node: a cascade exit (E53), or, since
 * 21.1, an entry whose non-xray protocols reach the cascade through the chain
 * (`policyViaChain`, chain.config.ts entryNodePolicy). Asking only about the
 * exit left an entry with a custom geo set in its policy without the rule-set
 * file, and sing-box refused the whole chain (m21.1 stand, D1).
 */
export async function nodePolicyInChain(nodeId: string): Promise<boolean> {
  if (await isCascadeExit(nodeId)) return true;
  return ((await policyViaChainByNode([nodeId])).get(nodeId)?.length ?? 0) > 0;
}

/**
 * The tags the chain of `nodeId` reads, by set: those its route policies name
 * in their domain lists. Route policies reach exactly the entries of enabled
 * cascades (geo-refs.ts), which is where the chain carries them out.
 */
export function chainTagsFor(nodeId: string, sites: GeoUseSite[], nodePolicy = false): Map<string, string[]> {
  const out = new Map<string, Set<string>>();
  for (const s of sites) {
    if (!s.nodeIds.includes(nodeId)) continue;
    // E53: the node policy of a cascade EXIT is carried out by its chain too,
    // domain lists and ip lists both (chainNodePolicyOf); 21.1: so is the one
    // of an entry with non-xray protocols (`nodePolicy`, nodePolicyInChain).
    // E55: a route policy's address entries too (geoip rule-sets).
    const read = s.owner.kind === 'route-policy' || (nodePolicy && s.owner.kind === 'node-policy');
    if (!read) continue;
    const tags = out.get(s.ref.set) ?? new Set<string>();
    tags.add(s.ref.tag.toLowerCase());
    out.set(s.ref.set, tags);
  }
  return new Map([...out].map(([set, tags]) => [set, [...tags].sort()]));
}

/** A file as the panel works with it; `publicIntended` is the DTO's cut. */
export type IntendedFile = NodeGeoIntended['files'][number] & {
  size: number;
  /** The set version it comes from, and for a chain file the tag. */
  versionSha: string;
  chainTag?: string;
  /** Which list a chain file is built from: a geoip set gives ip rule-sets. */
  chainKind?: 'geosite' | 'geoip';
};

/**
 * The files one version of one set puts on a node: its `.dat` for xray, and
 * for the chain one rule-set per tag in `chainTags` (geosite sets only; a
 * geoip set has nothing a domain list can name).
 */
export async function filesOfSet(
  set: { id: string; name: string; sourceType: string; kind: string },
  v: { version: string; sha256: string; sizeBytes: number },
  chainTags: string[],
  /** Collects the files left out because their rule-set is over the budget, in words. */
  refusals?: GeoLayOutNote[],
): Promise<IntendedFile[]> {
  const base = { setId: set.id, setName: set.name, setVersion: v.version, versionSha: v.sha256 };
  const files: IntendedFile[] = [
    { name: nodeFileName(set), sha256: v.sha256, size: v.sizeBytes, reader: 'xray', ...base },
  ];
  if (set.kind !== 'geosite' && set.kind !== 'geoip') return files;
  for (const tag of chainTags) {
    const rs = await chainRuleSetMeta(v.sha256, tag, set.kind);
    if (!rs) continue;
    if ('refused' in rs) {
      refusals?.push({ name: chainRuleSetFileName(set.name, tag), reason: rs.refused });
      continue;
    }
    files.push({
      name: chainRuleSetFileName(set.name, tag),
      sha256: rs.sha256,
      size: rs.size,
      reader: 'chain',
      chainTag: tag,
      chainKind: set.kind,
      ...base,
    });
  }
  return files;
}

// ---------------------------------------------------------------- the node

/**
 * What the node's rules need and where its pins stand. With `pinMissing` a
 * set the node names for the first time is pinned to its current version
 * (the push path); without, the pin is only read (the node card). A set with
 * no pin and no verified version has nothing to lay out and is left out: the
 * rule naming it fails on the node in the core's words, which is the truth.
 */
export async function nodeGeoFor(
  nodeId: string,
  opts: { pinMissing: boolean; sites?: GeoUseSite[]; refusals?: GeoLayOutNote[] },
): Promise<(NodeGeoIntended & { files: IntendedFile[] }) | null> {
  const sites = opts.sites ?? (await collectGeoUses());
  const names = [...new Set(sites.filter((s) => s.nodeIds.includes(nodeId)).map((s) => s.ref.set))];
  if (names.length === 0) return null;
  const chainTags = chainTagsFor(nodeId, sites, await nodePolicyInChain(nodeId));

  const sets = await prisma.geoSet.findMany({
    where: { name: { in: names } },
    select: {
      id: true,
      name: true,
      kind: true,
      sourceType: true,
      current: { select: { id: true, version: true, sha256: true, sizeBytes: true } },
      pins: {
        where: { nodeId },
        select: { version: { select: { id: true, version: true, sha256: true, sizeBytes: true } } },
      },
    },
  });

  const files: IntendedFile[] = [];
  for (const set of sets) {
    let v = set.pins[0]?.version ?? null;
    if (!v && set.current) {
      v = set.current;
      if (opts.pinMissing) {
        await prisma.nodeGeoPin.upsert({
          where: { nodeId_geoSetId: { nodeId, geoSetId: set.id } },
          create: { nodeId, geoSetId: set.id, versionId: v.id },
          update: {},
        });
      }
    }
    if (!v) continue;
    files.push(...(await filesOfSet(set, v, chainTags.get(set.name) ?? [], opts.refusals)));
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  return { version: geoVersionOf(files), files };
}

/**
 * Lays the node's geo files out on its agent and returns the `geo` block for
 * the push, or undefined for an agent older than geo (404 on /assets), which
 * then gets its push exactly as before.
 *
 * Only what differs by sha is sent. A node whose rules name no set at all
 * still gets an empty `geo` when its agent knows the field: that is what
 * clears the lists it no longer needs.
 */
export async function layOutGeo(
  transport: NodeTransport,
  nodeId: string,
  /** Collects the files that were not laid out, with the cause (the caller logs them). */
  notes: GeoLayOutNote[] = [],
): Promise<NodeGeo | undefined> {
  let onNode: Map<string, string>;
  try {
    const { files } = await transport.listAssets();
    onNode = new Map(files.map((f) => [f.name, f.sha256]));
  } catch (err) {
    if (err instanceof NodeRequestError && err.status === 404) return undefined;
    throw err;
  }

  const intended = await nodeGeoFor(nodeId, { pinMissing: true, refusals: notes });
  const files: NodeGeoFile[] = [];
  for (const f of intended?.files ?? []) {
    if (onNode.get(f.name) !== f.sha256) {
      let bytes: Uint8Array;
      if (f.reader === 'chain') {
        const rs = await chainRuleSet(f.versionSha, f.chainTag!, f.chainKind);
        if (!rs) throw new Error(`rule-set ${f.name} could not be built`);
        bytes = rs.bytes;
      } else {
        const file = await geoFileBySha(f.sha256);
        if (!file) throw new Error(`geo blob ${f.sha256} is gone`);
        bytes = file.buf;
      }
      try {
        await transport.putAsset(f.name, bytes, f.sha256);
      } catch (err) {
        // An agent from before 22.1 takes 64 MiB a file and answers 413 above
        // it. Only this file stays off the node, with the cause; the rest of
        // the push goes on (the rule that names it fails on the node in the
        // core's words, which the card now explains).
        if (err instanceof NodeRequestError && err.status === 413) {
          notes.push({ name: f.name, reason: agentRefusedSize(bytes.byteLength) });
          continue;
        }
        throw err;
      }
    }
    files.push({ name: f.name, sha256: f.sha256, size: f.size, reader: f.reader });
  }
  return { version: geoVersionOf(files), files };
}

/** The cause of a 413 on a geo file, in words an operator can act on. */
export function agentRefusedSize(bytes: number): string {
  const mb = (n: number) => `${Math.round(n / 1048576)}`;
  return bytes > GEO_AGENT_OLD_FILE_MAX_BYTES
    ? `the node agent is older than this panel: it takes a geo file up to ${mb(GEO_AGENT_OLD_FILE_MAX_BYTES)} MiB and this one is ${mb(bytes)} MiB; update the agent`
    : `the node agent refused the file as too large (${mb(bytes)} MiB)`;
}

/** The node DTO's `geoIntended`: the files, without the panel's working
 *  fields. */
export function publicIntended(i: { version: string; files: IntendedFile[] } | null): NodeGeoIntended | null {
  if (!i) return null;
  return {
    version: i.version,
    files: i.files.map(({ name, sha256, reader, setId, setName, setVersion, size }) => ({
      name,
      sha256,
      size,
      reader,
      setId,
      setName,
      setVersion,
    })),
  };
}