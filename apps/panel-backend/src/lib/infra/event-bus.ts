import { EventEmitter } from 'node:events';
import { getLogger } from './logger.js';

/**
 * All domain events in the panel.
 *
 * Naming convention: '<entity>.<action>' (past tense).
 * When adding a new event, add it here with its payload type.
 */
export interface DomainEventMap {
  'user.created':         { userId: string; username: string };
  'user.updated':         { userId: string; changes: string[] };
  'user.status-changed':  { userId: string; from: string; to: string };
  'user.deleted':         { userId: string };
  'user.traffic-reset':   { userId: string; previousUsedBytes: bigint };
  // hwid.device-added → a /sub request brought a device the user had not had,
  // and it was admitted (a new row, not a lastSeenAt touch). Emitted after the
  // insert has committed. Internal: not forwarded to external webhooks.
  'hwid.device-added':    {
    userId: string;
    deviceId: string;
    hwid: string;
    firstSeenAt: Date;
    // What the client said about itself on that fetch, null where nothing.
    platform?: string | null;
    osVersion?: string | null;
    deviceModel?: string | null;
  };
  // wg-devices.changed → a user's WireGuard devices changed (issued, revoked):
  // their peers on the nodes follow (users.events re-adds the user). Internal:
  // not forwarded to external webhooks (webhook.events.ts lists what leaves).
  'wg-devices.changed':   { userId: string; reason: 'issued' | 'revoked' };
  // wg-devices.first-used → a device's counters moved for the first time
  // (lastSeenAt null → set), claimed in the accounting statement itself so two
  // nodes reporting one device announce it once. Emitted after that statement
  // has committed. Forwarded to the shop only as user_hwid_devices.added
  // (remnawave.webhook.events.ts).
  'wg-devices.first-used': { userId: string; deviceId: string };
  // node.created → backfill all active users to this node. Required because
  // an empty new node otherwise stays empty until each existing user is
  // mutated again. Caught live during slice-23 VPS test 2026-05-06.
  'node.created':         { nodeId: string; nodeName: string };
  // node.updated → a node field that changes the pushed config (currently the
  // self-steal REALITY domain) was edited; re-push the inbound set so the live
  // node config matches. Without this a Node.domain edit only self-heals on an
  // unrelated binding/profile edit or an agent restart. Caught in review 2026-06-17.
  'node.updated':         { nodeId: string; nodeName: string };
  // node.changed → ANY node field was written. Deliberately separate from
  // node.updated: that one re-pushes the inbound set, which restarts the
  // protocol server and drops live connections, so it must stay reserved for
  // edits the agent actually needs. Renaming a node is no reason to disconnect
  // its users. This one only invalidates read caches, so it is safe to fire on
  // every edit, including the ones that merely change what a subscription
  // renders (address, region, name).
  'node.changed':         { nodeId: string };
  // node.deleted → the node and its bindings are gone; drop it from the
  // subscription read caches at once rather than serving a dead endpoint for
  // the rest of the cache TTL.
  'node.deleted':         { nodeId: string };
  // node.status-changed → the liveness poller saw a node go up or down. Kept
  // separate from node.changed on purpose: this fires on a machine's own
  // behaviour rather than on an operator edit, and it must NOT re-push config
  // (a node flapping would otherwise restart cores across the fleet). Its only
  // job is to drop read caches, because once liveness filters the subscription
  // a stale cache keeps handing out a node that is already down.
  'node.status-changed':  { nodeId: string; from: string; to: string };
  // node.anomaly → the traffic sensor (stats.anomaly.ts) saw a node that still
  // answers stop carrying traffic: a deep, sustained drop in bytes AND in the
  // users moving them. Once per incident. node.anomaly-cleared → the first
  // healthy poll after one. Neither touches config or caches.
  'node.anomaly':         {
    nodeId: string;
    severity: 'warning' | 'critical';
    bytesThisPoll: number;
    expectedBaseline: number;
    activeUsers: number;
    droppedUsers: number;
  };
  'node.anomaly-cleared': { nodeId: string };
  // host.changed → a Host row (the per-binding public endpoint override:
  // address, port, priority, enabled, disableForFormats) was created, edited,
  // deleted or reordered. Affects subscription OUTPUT only, never the config
  // pushed to a node, so read-cache invalidation is the whole job. No payload:
  // a reorder moves many rows at once and naming one of them would mislead.
  // nodeId: the node whose inbound reach the change moved (A-215), absent for a
  // change that moves none (a reorder).
  'host.changed':         { nodeId?: string };
  // policy.changed → a node-level routing policy (Э3 layer B) was edited,
  // deleted, or attached to / detached from a node. Unlike host.changed this
  // DOES re-push: the policy is rendered into the node's config, so a rule the
  // operator just wrote does nothing until the node takes it. Carries the
  // policy so the listener can find the nodes running it; a deleted policy
  // sends its former nodes, since they need the config rewritten without it.
  'policy.changed':       { policyId: string; nodeIds: string[] };
  // squad.changed → a squad's ACL moved: which profiles it grants, which of
  // their hosts it hands out, which policies it grants. Subscription OUTPUT
  // only, never a node config, so like host.changed this exists purely to bust
  // read caches. The binding cache is keyed by squad-set, but its CONTENTS
  // depend on what those squads reach, so a squad edit can make a cached entry
  // wrong without changing its key. Caught 2026-07-31 by the first test that
  // narrowed a squad and got a stale, empty result.
  'squad.changed':        { squadId: string };
  // Slice 27: Profiles + ProfileNodeBinding model. profile.* events fire
  // on profile-template mutations (no immediate node restart, config of
  // shared profile changed, all bound nodes need re-push). binding.* events
  // are scoped to a single node (only that node gets re-pushed).
  'profile.created':      { profileId: string };
  'profile.updated':      { profileId: string };
  'profile.deleted':      { profileId: string; affectedNodeIds: string[] };
  'binding.created':      { bindingId: string; profileId: string; nodeId: string };
  'binding.updated':      { bindingId: string; profileId: string; nodeId: string };
  'binding.deleted':      { bindingId: string; profileId: string; nodeId: string };
  // cascade.changed → a cascade's hops/enabled state changed, or it was
  // deleted. Every node that IS now or WAS a hop needs its inbound set
  // re-pushed so the xray cascade fragments (link-in/out + routing rules) get
  // injected or removed. Without this, enabling a cascade only landed in the
  // DB and never reached the nodes until an unrelated profile/binding edit
  // fired a re-push. Caught live during the first cascade field test 2026-06-17.
  'cascade.changed':      { nodeIds: string[] };
  // cascade.exits-changed → a cascade has no live exit left (live 0), or got its
  // first one back (live 1). With no live exit the entry refuses subscribers'
  // connections, which the panel used to say nothing about. Edge-triggered off
  // node.status-changed, so it fires on the flip, not on every poll. Forwarded
  // to external webhooks (webhook.events.ts). Exits are the directions' nodes;
  // a direction on a named outbound has no node status and is not counted.
  'cascade.exits-changed': { cascadeId: string; cascadeName: string; live: number; total: number };
  // cascade.link-changed → a link of a cascade's chain went down (failed dials
  // or probes over the panel's thresholds, 23.4) or is up again after two quiet
  // polls. Edge-triggered off the stored state of the node's links, so it fires
  // on the change, not on every poll. Forwarded to webhooks (webhook.events.ts).
  // `tag` is the member of a backup group or the single leg `out-d<tag>`.
  'cascade.link-changed': {
    nodeId: string;
    nodeName: string;
    tag: string;
    group?: string;
    state: 'up' | 'down';
    failedDials2m: number;
    consecutiveFails?: number;
    /** `step` (24.5): the node the link leaves and the node(s) it leads to. */
    cascades: { id: string; name: string; step?: string }[];
  };
  // cascade.chain-rolled-back → an agent gave up a new chain config that did not come up and went back to
  // the previous one (25.3). Once per rollback (keyed on the agent's `at`), from the push answer or from
  // the poll of /healthz, whichever sees it first. Forwarded to webhooks (webhook.events.ts).
  'cascade.chain-rolled-back': {
    nodeId: string;
    nodeName: string;
    /** Why the new config was given up, in the agent's words. */
    reason: string;
    /** When the agent did (RFC3339). */
    at: string;
    cascades: { id: string; name: string }[];
  };
  // geo.rolledOut → a rollout moved these nodes' pins of one geo set (phase
  // 9.2). Their next push lays out the new file and names it, so they need
  // one now; nobody else's push carries a new list.
  'geo.rolledOut':        { geoSetId: string; nodeIds: string[] };
  // geo.autoRolloutBlocked → the automatic rollout of a geo set (22.4) found
  // that the new version lacks tags that rules name, and sent nothing. Once per
  // version. Forwarded to external webhooks (webhook.events.ts); `breaks` are
  // the tags, `uses` how many rules name each.
  'geo.autoRolloutBlocked': { geoSetId: string; geoSetName: string; version: string; breaks: { entry: string; uses: number }[] };
}

type EventHandler<K extends keyof DomainEventMap> = (
  payload: DomainEventMap[K],
) => void | Promise<void>;

/**
 * Type-safe wrapper around node:events EventEmitter.
 * - `emit` and `on` are constrained to keys of DomainEventMap.
 * - Handler errors are caught and logged so they never crash the emitter.
 */
class DomainEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    // Allow many handlers without warnings
    this.emitter.setMaxListeners(50);
  }

  emit<K extends keyof DomainEventMap>(event: K, payload: DomainEventMap[K]): void {
    this.emitter.emit(event, payload);
  }

  /**
   * How many handlers are subscribed to one event. There is no `off`, so
   * "subscribed twice" has no way out and no symptom; this is the way to ask
   * without emitting the event and watching its side effects.
   */
  listenerCount<K extends keyof DomainEventMap>(event: K): number {
    return this.emitter.listenerCount(String(event));
  }

  on<K extends keyof DomainEventMap>(event: K, handler: EventHandler<K>): void {
    this.emitter.on(event, (payload: DomainEventMap[K]) => {
      void Promise.resolve()
        .then(() => handler(payload))
        .catch((err: unknown) => {
          getLogger().error({ err }, `[event-bus] handler for "${String(event)}" threw`);
        });
    });
  }
}

export const eventBus = new DomainEventBus();
