# Changelog

All notable changes to Iceslab are documented here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/); versions are git tags.

## Unreleased

### Zero-downtime update («Обновление без простоя»)

What an update does to a working cascade, measured on a two-node stand (entry
and exit VMs, a cascade of the production shape: one direction, vless+REALITY
on 24000 with a stored camouflage target `www.cloudflare.com`, a client curling
through it every 0.2 s; `ACCEPTANCE-23.md` of the migration records).

- **Updating the panel changes nothing on the nodes.** Migrations only add
  (`cascades.link_camouflage`, `cascade_backup_links`, `backup_links`,
  `nodes.chain_sent_hash`); no link is reissued or rewritten: the stored
  camouflage target, keys, uuid and port stay, link rows keep their ids. The
  chain config on both nodes stayed byte for byte the same (sha256, process id
  and start time unchanged, no "chain applied" in the agent journal), and the
  client saw 0 failures in 1198 requests over the rebuild (39 s). A cascade
  saved without changes renders the same chain, so it pushes nothing new.
  Saving a cascade no longer moves its links to today's camouflage target.
- **Updating the agents with `--upgrade`.** The first update from an agent
  older than this release restarts the chain once on that node (it still runs
  in the old agent's cgroup; the installer says so): a gap of 2.3 s on the exit,
  3.8 s on the entry. Every later `--upgrade` keeps the chain: the new agent
  adopts the running process (same process id and config), 0 failures through
  the chain itself, also after a cascade edit from the panel (24.1). **On every node, all client inbounds (xray and the other
  cores) drop for 2-4 s on each agent update**: the cores are children of the
  agent (`KillMode=control-group`) and die with it, not only on a cascade entry;
  plan agent updates in a quiet window. The chain itself is adopted. Rolling an
  agent back to a version before 23.6 (which has no chain scopes): first
  `systemctl stop 'iceslab-chain-*.scope'`, otherwise the old agent starts a
  second chain on the busy ports. `--reset` still wipes the node and restarts
  everything.
- **`--upgrade` checks the new agent and rolls back.** The replaced binary stays
  as `/usr/local/bin/iceslab-node.prev`. After the restart the installer watches
  the agent for 30 s: the unit active, `NRestarts` unchanged and the agent port
  answering (an agent that starts, answers once and dies is restarted by systemd
  and now fails the check). On failure it puts `.prev` back, restarts the agent
  and exits non-zero with the reason. The agent builds under `nice`/`ionice` with
  `GOMAXPROCS=1`. Manual rollback, `--reset` by installers older than 23.6 (does
  not stop the chain scope), `systemctl stop iceslab-node` (no longer stops the
  chain) and deleting a node from the panel (stop its chain first, for agents
  older than 25.2): [docs/rollback.md](docs/rollback.md), "Rolling back a node
  agent".
- **`chain.log` is rotated.** The installer writes
  `/etc/logrotate.d/iceslab-node-chain` (`copytruncate`, 50 MB, two old files; also
  on `--upgrade`), removed by `--reset`/`--uninstall`. The file (0600) holds the
  domains of the connections the chain carried: exclude `/etc/iceslab-node` from
  backups.
- **Turning on a backup link** restarts the chain once on both ends of the step
  (1.2 s on the stand). The cascade screen says so before the save and lists the
  nodes (`409 CHAIN_RESTART_REQUIRED` for a caller that asks with
  `confirmChainRestart: false`; API callers that do not send the field behave as
  before). Changing the probe settings asks the same way.
- **Failover to the backup and back** (the step's group with a backup is a
  `selector` the agent drives through the chain's `clash_api`, milestone 23.8).
  With the primary port dropped on the exit, client traffic moved to the hy2
  backup 22 s after the block was installed (the nft drop; the first failed
  dial makes the agent probe the primary at once; two failed probes switch the group); the panel marks the
  primary down and sends `cascade.link-changed` with its next poll of the node
  (11-18 s after the agent on the stand, at most the 30 s poll). After the drop
  was lifted the agent saw the primary healthy at its next probe and switched
  back once it had stayed healthy for `linkReturnAfter` (180 s by default; 60 s
  on the stand), with 0 client failures; the panel marked it up 5-6 s after the
  agent. A chain restart while failed over (the process killed) put the group
  back on the backup 4 s after the kill. The backup carries traffic only for
  the time of the outage.

### Added: clients on Xray 26.12.22, split routing for v2rayNG and v2rayTun (milestones 31.1–31.5)

Nothing changes until you turn it on: without the new template key and the new
setting every format is byte for byte the same and no header is added. Nothing
is sent to the nodes; the agent and the cascades are the same. One migration,
data only: it adds a template and a rule to an EMPTY database and touches
nothing on a working panel.

- **Outbounds in the flat form** (31.1). Xray 26.12.22 refuses the nested
  `vnext` / `servers` lists that the panel has always written, so a client that
  moves to that core cannot load our xray-json at all. A template of type
  `xray-json` or `xray-json-array` can now say
  `"iceslab": { "outbounds": "flat" }`, and a response rule that names the
  template switches one app, or one version of it, without a panel rollout.
  `?outbounds=flat|nested` in the address does the same for one link and wins
  over the template; for `xkeen`, which takes no template, it is the only way.
  Covers vless, vmess, trojan, socks and http. **Cores before 25.9.11 do not
  read the flat form**, so switch by version, not everybody at once.
- **v2rayNG 2.x on a new installation gets a JSON array with routing** (31.3):
  the template `v2rayNG` (the Default, flat, with `sniffing` on the socks
  inbound: the app hands over addresses, not names, and without sniffing no
  domain rule matches) and the rule `v2rayNG 2.x` ahead of `v2rayNG`, which keeps
  giving older versions links. An existing panel adds both by hand:
  `docs/migrate-from-fork.md`, "Clients on new Xray cores".
- **Split routing for v2rayTun in the `routing` response header** (31.2), off by
  default: "Routing for v2rayTun" on the subscription page
  (`subscriptionV2raytunRouting`: `freedom`, `direct` or off). Sent only to
  v2rayTun and only with plain links. Built from your block, direct and proxy
  lists, then the routing preset in force, then everything else into the
  tunnel; at most 16 KB, the region's zones first and the rest of the category
  while it fits. If your own lists do not fit, there is no header and a line in
  the log. The value is the name the app gives its direct outbound; the
  official examples disagree, and with the wrong one everything goes into the
  tunnel without an error, so **try it on a phone first**. With the preset
  `proxy-all` and no lists the header still goes out, with "everything into the
  tunnel": it replaces routing the user set up in the app.
- **The panel's nginx passes such a header** (31.2): larger response buffers for
  the subscription and the facade. **If your own nginx stands in front of the
  panel, give it `proxy_buffer_size 32k; proxy_buffers 8 32k;` before turning the
  setting on**, otherwise v2rayTun gets 502 instead of the subscription.
- **CI asks Xray 26.12.22 as well** about every client format; the nodes stay on
  the pinned 26.3.27.
- **The shop release the facade is tested against is v3.9.1** (31.4): its panel
  contract is that of v3.9.0.
- **Checked on a stand (31.5)** through an unmodified shop v3.9.1 (`/s/<token>`).
  The array of the new template, run on cores 26.3.27 and 26.12.22 with
  destinations given to its socks inbound as addresses: `api.oneme.ru`,
  `gosuslugi.ru` and a name of the direct list with a foreign address go
  direct, everything else into the tunnel; without `sniffing` the listed name
  goes into the tunnel. The v2rayTun header (16 372 characters, 520 domains)
  comes through the panel's nginx and the shop unchanged; 2.x versions of v2rayNG
  get the array, 1.x get links, Happ gets what it got before.

Known limitations:

- **Cascade links still use the nested form** (`cascade.config.ts`). The nodes
  run the pinned 26.3.27, which reads it; it has to be converted before the
  nodes' core goes to 26.12.22.
- Xray 26.12.22 also refuses, in any form, vless and trojan without TLS to a
  public IP address. `allowInsecure`, and mKCP with a `header` as our xray-json
  writes it, are refused by 26.3.27 already.

### Fixed: the facade's webhooks name the user as the shop knows them (milestones 30.1–30.3)

For installations with a Mini Shop on the Remnawave-compatible facade. Nothing
changes on the nodes: no migrations, no push, the agent, links and subscriptions
are the same.

- **`payload.user` of every facade webhook carries `id`, the number the facade
  gives in every read, instead of `uuid`** (30.1): `user.expired`,
  `user.expires_in_{72,48,24}_hours`, `user_hwid_devices.added` (HWID and
  WireGuard devices). The panel used to send its internal UUID, which the shop
  has nowhere. Shops up to v3.8.6 look for the Telegram ID first, so only
  customers without Telegram were missed; v3.9.0 looks for the panel id first
  and refuses a Telegram match whose stored id differs, so **with the old panel
  nobody is found**: expiry and device notices disappear while the shop answers
  200. **Update the panel before the shop goes to v3.9.0**; the new body works
  with v3.8.6 too. Notices already sent are not repeated by the update. If
  something else of yours reads these webhooks by `user.uuid`, move it to
  `user.id`.
- **`GET /api/external-squads`** answers with an empty list (30.1): v3.9.0 asks
  for it to fill a dropdown in its admin. The panel has no external squads, so a
  tariff cannot be given one (the shop refuses to save it); a tariff that
  already carries one, from a catalogue used with a real Remnawave, is treated by
  the shop as pointing at a deleted squad.
- **`updatedAt` on HWID devices** (30.1), the time of the last subscription
  fetch: the "last connection" line of the v3.9.0 cabinet. The shop's removal of
  devices silent for 30 days reads the same field and is off by default: it acts
  only on accounts whose owner turned it on in the cabinet. WireGuard devices
  carry no `updatedAt`, so that cleanup never revokes a key.
- **The shop release the facade is tested against is v3.9.0** (30.2, was
  v3.8.6), the stand's reference is Remnawave 3.4.11. The facade serves every
  call of that release.
- **Checked on a stand (30.3)** with unmodified shops: the panel itself sent
  `user_hwid_devices.added` and `user.expired` for a customer with Telegram and
  for one with only an email. v3.9.0 with the previous panel: 0 of 4 notices sent.
  The same shop after the panel's update: 4 of 4, to the right chat and address;
  v3.8.6 with the new panel: 4 of 4. The stand's `differential` on v3.9.0 against
  Remnawave 3.4.11 has nothing outside its registry of accepted differences.
- **The stand's `differential` waits for the shop's first sync** (30.3) and
  refuses a half where it failed: a hanging api.telegram.org used to let the walk
  start before the demo users were linked, and the difference looked like ours.

### Fixed: name lookups on a cascade entry (milestones 29.1–29.3)

Found on a production entry (agent `0e6d11a2`): every connection by name through
the entry's xray took 8–16 s. Nothing changes on the nodes when the panel is
updated (no migrations, no new push, the panel's chain render is the same); all
of it is in the agent and applies after `--upgrade`.

- **The xray core's own DNS goes direct on a cascade entry** (29.1): its lookups
  (`1.1.1.1`, `8.8.8.8`, then the host's resolver, when the node has no DNS of
  its own) went through routing and landed in the entry's final refusal
  (`network tcp,udp -> blocked`): each server waited out its timeout. They now
  take the `dns-internal -> direct` rule (22.7) wherever routing ends in a
  refusal: a node with a policy, with a cascade or without, and a cascade entry
  with or without a policy. On the node: the entry's xray config gets
  `dns.tag` and one rule under `api-in`; xray restarts with the agent, as on any
  upgrade. Nodes without a cascade and without a policy are byte for byte as
  before. The workaround `Node.dns = {"servers":[{"address":"localhost"}]}` is
  no longer needed; remove it (`null`) after the upgrade if you set it.
- **The chain no longer drops a connection when the host's resolver says
  NXDOMAIN** (29.2): an entry's chain resolves names for its IP rules, and in
  sing-box a failed lookup closes the connection (seen with part of the
  `googlevideo.com` names at one hoster). When the chain config resolves and
  has no `dns` section, the agent adds one that asks the host's resolver first
  (as before: same answers, same latency where it answers), then `1.1.1.1`, then
  `8.8.8.8`, taking only an answer that holds an address. A server that does not
  answer at all costs its 10 s before the next one. A running chain is adopted
  as it is by the upgrade and gets the section at its next start (a new block,
  a retry, a rollback, the process dying, a reboot); exits, transits and entries
  without IP rules are byte for byte as before. `Node.dns` is not passed to the
  chain.
- **Stand (29.3, cascade entry -> exit, agents `0e6d11a2` -> HEAD by `--upgrade`,
  entry policy with an IP rule as in production):** connections by name
  through the entry at `0e6d11a2` took 8.2–14.3 s each (median 10.7 s); after
  the upgrade 0.45–0.82 s for 20 new names in a row on a quiet network. Slower
  ones that remained were the exit resolving the name through the stand's own
  lossy network (the entry's query went out at once), not the entry. Both
  chains were adopted by the upgrade (pid and config file unchanged); a respawn
  of the entry's chain kept its file byte for byte (no resolve rule there).

### Fixed: the first upgrade and rollback details, after the review of m27 (milestones 28.1–28.3)

Nothing changes on the nodes when the panel is updated (no migrations, no new
push, the chain render is the same); what follows applies on `--upgrade` and in
the panel.

- **The chain is watched through the upgrade** (28.1): when the chain ran before
  the restart, its process must be there when the new agent's restore marker
  lands, and keep that pid for the whole watch; a chain that is gone or was
  restarted fails the upgrade and rolls it back (before, «UPGRADE OK» with
  `pid A -> none`). The first upgrade from `51fc3d9c` restarts the chain once with
  the agent, by design: the pid is taken after the marker.
- **Only the agent's cores count** (28.1): «what was up before» on the first
  upgrade takes only core processes in the `iceslab-node.service` cgroup; a
  `mita`/`xray`/… run by an old unit or by hand outside the agent no longer makes
  its engine mandatory (a warning at most). Engines are kept one per line, and a
  down core of an engine that is still up has its own warning text.
- **Rollback to an agent older than 25.1** (28.1): `chain.refused` is moved to
  `chain.refused.rolledback`, so the next `--upgrade` does not refuse the block the
  old agent accepted and saved.
- **Panel** (28.2): a failed record of a push's rollback is logged
  (`node.chain.rollback-record-failed`); a poll of a node with a rollback on the
  card no longer opens a write transaction when nothing changed. «Повторить
  конфиг цепочки» still asks first, but says «перезапуска не будет» (button «Снять
  отказ») when the node already runs the block it would be sent; clearer
  `retryOthers` and `refusedManual` texts («…и сохраните каскад или перезапустите
  агент»).
- **Stand (28.3, from `51fc3d9c`):** a first `--upgrade` of the entry whose chain
  is killed 4 s after the marker: rolled back to `51fc3d9c` («the cascade chain is
  gone (pid 4874 -> none)», the killed pid), one chain process, no scope, no
  marker, `chain.refused` planted in the watch found as
  `chain.refused.rolledback`. The real first upgrade with a foreign `mita` (its
  own unit) on the entry: passed, mieru not counted; config file sha unchanged,
  one scope and one chain process per node; client 1 of 314 (1.1 s) on the exit,
  20 of 305 (3.8 s) on the entry. The retry forecast for the exit (sent block
  running): `409` with `action: "none"`.

### Fixed: upgrade check and rollback races, after the review of m26 (milestones 27.1–27.3)

Nothing changes on the nodes when the panel is updated (no migrations, no new
push); what follows applies on `--upgrade` and in the panel.

- **The first `--upgrade` from `51fc3d9c` checks what ran before it** (27.1): the
  installer notes the cores (by engine: xray, sing-box, hysteria, mtg, naive,
  mieru, mtprotoproxy; not WireGuard/AWG interfaces) and the chain that were
  alive before the restart; if one of those engines has no core up in the new
  agent's restore marker, or the chain ran and the marker says `chain.ok=false`,
  the upgrade is rolled back. Engines that were not running are only named.
- **The watch tolerates a slow node** (27.1): the agent's port has to miss
  `UPGRADE_QUIET_MAX` (3) checks in a row to fail the upgrade, not one curl
  timeout. A rollback keeps `chain.refused` and removes a restore marker the old
  agent would leave stale; the marker parser takes an error ending in `\`.
- **Rollback on the panel** (27.2): a rollback seen again (poll and push racing,
  or `chain: null` in between) keeps its hash and is announced once; an agent
  with `chain-retry` that no longer reports a rollback or a refusal clears the
  card at that poll. «Повторить конфиг цепочки» asks first, with the restart
  forecast (the API answers `409 CHAIN_RESTART_REQUIRED` until
  `confirmChainRestart: true`) and is audited (`node.chain.retry`). The node's
  `chain_status` is written only when it really changes; a failed write is logged.
- **Refusals** (27.x): a chain block that comes up keeps the refusals that rolled
  back to it; pushing the running block no longer lifts them — the retry does.
- **Stand (27.3, from `51fc3d9c`, client through the entry every 0.2 s):** a first
  `--upgrade` of the entry to an agent that does not raise xray: rolled back to
  `51fc3d9c` («restore marker lists as not started what was up before: xray»),
  xray alive, one chain process, no scope, no marker; 21 failed requests (4.0 s).
  The real first upgrade: cores and chain up in the marker, config file sha
  unchanged, one scope and one chain process per node; client 1 of 302 (1.2 s)
  on the exit, 11 of 309 (2.1 s) on the entry. A rollback kept by the card over
  an agent restart, one alert; the retry without confirmation answered 409, with
  it applied the block and the card cleared; after a manual removal of
  `chain.refused`, an agent restart and a push the block applied and the card
  cleared.

### Fixed: agent rollback and upgrade, after the review of m25 (milestones 26.1–26.4)

Updating the panel from `51fc3d9c` (the production version) changes nothing on
the nodes: no migrations in this stage, the chain of a cascade without a backup
renders as on `51fc3d9c`. The first agent `--upgrade` from `51fc3d9c` restarts the
node's client cores and, once, the chain (it ran in the old agent's cgroup); the
chain config file stays byte for byte the same.

- **`--upgrade` waits for the agent's restore** (26.1, 26.2): the new agent writes
  `/run/iceslab-node/restore.json` when it has restored its cores from the store;
  the installer waits for it up to `UPGRADE_VERIFY_SEC` (120 s), then watches the
  unit for `UPGRADE_WATCH_SEC` (30 s). A core that was up before and did not come
  back rolls the upgrade back; on the first upgrade from an agent that writes no
  marker (`51fc3d9c`) such cores are only named in a warning.
- **The automatic rollback of `--upgrade` stops the chain's scope** when it puts
  back an agent that does not know it (before 23.6, such as `51fc3d9c`): one chain
  process afterwards, not two on the same ports.
- **logrotate on Debian** (26.2): `logrotate.service` runs with `ProtectSystem=full`;
  the installer adds a drop-in (`ReadWritePaths=-/etc/iceslab-node/chain`) so the
  chain's log rotates instead of failing the service every day. A machine without
  the logrotate package (the Debian 13 cloud image) has only the agent's own cut
  of `chain.log` above 64 MiB.
- **Chain rollback after an agent restart** (26.1, 26.3): the agent reports its
  rollback in `/healthz` right after a restart, keeps up to 8 refused blocks, and
  `POST /chain/retry` lifts a refusal; the panel keeps the rollback on the node
  card until a new block is sent, announces it once, and offers «Повторить конфиг
  цепочки» on the node page. The 409 question promises a rollback only for agents
  that have one; the panel waits for a push with a chain at least the rollback
  window plus 60 s.
- **A restarted agent re-probes an unconfirmed primary after 8 s** (26.1), not 2 s,
  so a CPU spike while the cores restart does not move the group to the backup.
- **Smaller:** the dry run's awg query runs in order inside the transaction; the
  panel's Telegram bot warns on any refused `getUpdates` (401 included) and waits
  at most 2 minutes after a 409; `deploy-backend.sh` builds with `ICESLAB_COMMIT`
  on the first run from an old checkout.
- **Stand (26.4, two VMs, production shape, from `51fc3d9c`, a client curling
  through the entry every 0.2 s):** panel update: chain untouched (sha, pid, start,
  cgroup; link rows the same), 0 client failures in 830. A first `--upgrade` of the
  exit to an agent that dies 5 s after start: rolled back to `51fc3d9c`, one chain
  process, no scope left, 3 failed requests (longest 2.2 s). The real upgrade: the
  marker 1.2 s (exit) and 5.4 s (entry) after the restart; client 1 of 313 failed
  on the exit (1.2 s), 9 of 336 on the entry (1.6 s); one scope and one chain
  process on each node; config file sha unchanged. A held backup port: rollback,
  the card keeps it across an agent restart, one alert; after the port was freed,
  «Повторить» applied the block. logrotate with the drop-in: rotated, service ok
  (without it: failed).

### Fixed: after the review of m24 and of the move from 51fc3d9c (milestones 25.1–25.7)

What changes on the nodes. **Updating the panel** sends nothing new: the chain
of a cascade without a backup renders byte for byte as on `51fc3d9c` (a test
pins it against a render of that code), and the migrations of this release only
add, so the `51fc3d9c` panel runs on the new schema (rollback by code alone).
**Updating an agent** (`--upgrade`) restarts the client cores of that node for
2-4 s as before and adopts the chain. Nothing below is switched on by an update;
each item says what it does when it applies.

- **A restarted agent does not leave a healthy primary on one lost probe**
  (25.1): a primary not yet confirmed since the agent (or the backup) started is
  probed again and the group leaves only after two failed probes in a row.
- **Chain rollback** (25.1, 25.2): a new chain process that exits once is
  restarted by the supervisor, not rolled back; it is rolled back on a second
  exit or when it is not up within `chainRollbackSec`, now **45 s** by default
  (a sound config is through as soon as its ports listen; on an agent restart
  without an earlier config the client cores do not wait). The rollback puts
  the previous config file back byte for byte. A refused block is kept on disk
  (`/etc/iceslab-node/chain/chain.refused`), so an agent restart or a new push
  of the same block does not try it again; to retry the same block, change the
  cascade or remove that file. A node whose chain is all it runs (an exit)
  restores its chain on restart, so it keeps supervising the chain that runs.
- **The panel sees a rollback** (25.3): the agent's answer names it
  (`chainRefused`, `chainRolledBack`), the panel does not count the refused
  block as sent, shows «Новый конфиг цепочки не поднялся, работает прежний:
  <причина>» on the node and the cascade, and sends `cascade.chain-rolled-back`
  once to Telegram and webhooks. The restart question (409) now tells a restart
  from a stop and names nodes of other cascades the save touches.
- **A removed node takes its chain down** (25.2): an agent the panel answers
  410 three times stops the chain (scope, process, ports) before it leaves. A
  chain process without a pid file is found by its command line; a failed
  scope probe is asked again (at most every 5 minutes); `chain.log` is cut on
  start and adoption above 64 MiB, and rotated by logrotate (25.6).
- **Link alerts** (25.4): the failed dials of a one-member group are no longer
  counted twice for agents that move them to the member themselves
  (`chain-failover-2`); enabling a disabled cascade passes the same backup
  checks as a save; 25000 and 25001 are taken on nodes in a cascade.
- **The panel's Telegram bot** (25.5) backs off when `getUpdates` is refused
  (409: the token is on a webhook of another bot; 429). Use a separate bot and
  a personal chat for `TELEGRAM_CHAT_ID`.
- **Installer and deploy** (25.6): see the `--upgrade` item above; «Refresh
  bootstrap» pins the installer and `ICESLAB_NODE_REF` to the panel's own commit;
  `deploy.sh` stops on a detached HEAD without `ICESLAB_REF`.
- **Stand (25.7, two VMs, production shape):** panel update from `302d27f4` and
  agent `--upgrade` left the chain untouched (sha and pid); `--upgrade` to an
  agent that exits 5 s after start put the previous binary back (installer
  exit 1, same sha256, chain untouched); a first probe lost after an agent
  restart: 0 switches in 3 rounds; primary dropped: backup in 25 s (probe
  interval 30 s), back 149 s after the lift (`linkReturnAfter` 120 s) with 0
  client failures; a new chain that failed its first start once was applied
  without a rollback; a backup port held for good: rollback to the same file,
  one alert, the panel shows it, an agent restart did not try the block again;
  a node removed in the panel: no chain scope, process or port left after
  124 s; the chain with a backup used 57 MiB against 52 MiB without, CPU under
  3 % of a core.

### Fixed: backup links after review (milestones 24.1–24.7)

- **The chain is adopted after an agent restart also after a cascade edit**
  (24.1). The pid file's sha is taken over the config's meaning (keys,
  whitespace and escaping do not count); before, the push store kept the block
  re-indented, so the first agent restart after any edit from the panel
  restarted the chain. Records written by the previous agent are still adopted.
- **A chain config that does not come up is rolled back** (24.1). When the new
  process dies or its socks ports do not listen within `chainRollbackSec`
  (15 s by default, 5..120), the agent starts the previous config again,
  refuses the push and shows `chain.rolledBack` in `/healthz`; the same block is
  not retried until it changes. The agent reports `features` in `/healthz`.
- **Return to the primary without flapping** (24.2). A group goes back only
  after `linkReturnProbes` good probes in a row (3) and `linkReturnAfter`
  healthy; each new failure within an hour of a return doubles the wait up to
  `linkReturnBackoffMax` (4: 3, 6, 12 min). A member with no good probe since
  the agent started is `unknown`, not `up`; a restarted agent during an outage
  no longer returns the group to a dead primary. A volley of failed dials (20 in
  30 s) switches at once even when a probe passes.
- **Changing only the return settings does not restart the chain** (24.2,
  24.3): the agent retunes failover in place; the panel's restart forecast
  knows which agents do (`chain-failover-2`), pushes the change right after the
  save and records the sent fingerprint when the drift check finds it current.
  `chainProbeInterval` is 5 s .. 1 h; `linkReturnAfter` must be at least twice
  the probe interval. Interval and tolerance are part of the chain config and
  still restart it (the screen asks).
- **A backup is refused on an agent without failover** (24.4):
  `409 CHAIN_AGENT_TOO_OLD` names the nodes; update the agent with
  `--upgrade` first. Backup and clash_api ports are also checked against the
  services the agent reports and other cascades on the node.
- **Link alerts without a backup** (24.5): the Auto group is not a link, a
  one-member group's failed dials count for its member, so one outage is one
  "down" and one "up", each naming the cascade and the step. A link comes back
  only below `linkRecoverDials` (a quarter of `linkDownDials`) and after
  `linkRecoverHold` (120 s). Turning alerts on reports links already down.
- **Camouflage target and TUIC links** (24.6): the target's port must be
  1..65535 and its host a name or an IP; refusals are translated with the record
  size and suggestions. A new TUIC link shows the cascade's camouflage name and
  ALPN `h3` instead of `link.iceslab.local`; stored TUIC links are unchanged.
- **Stand (24.8, two VMs, production shape, client every 0.2 s):** panel
  update from d79f98f7 and agent `--upgrade` left the chain untouched (sha,
  pid, start); after a cascade edit pushed the hy2 backup, `--upgrade` on both
  nodes again kept the chain; with the primary dropped the group moved to the
  backup in 23.6 s, an entry agent restart during the drop did not bring it back
  (92 of 92 samples on the backup), the return came 150 s after the lift
  (`linkReturnAfter` 120 s) with 0 client failures; every second SYN to the
  primary dropped for 22 min gave 0 switches; changing only `linkReturnAfter`
  answered 200, reached the agent in 0.1 s and kept the sing-box process; a
  cascade without a backup gave exactly one "down" and one "up" webhook, both
  naming the cascade and the step.
- **Installer** (24.7): `--upgrade` with a tag or a commit in
  `ICESLAB_NODE_REF` builds that commit (it silently rebuilt the old checkout)
  and stops with an error when the ref cannot be fetched.

### Added

- **The cascade chain survives an agent restart; the agent updates in place**
  (milestone 23.6). The chain's sing-box no longer dies with the agent: it is
  started in a systemd scope of its own (`iceslab-chain-*.scope`, outside the
  agent's cgroup, its output in `/etc/iceslab-node/chain/chain.log`), with a pid
  file (`chain/chain.pid`: pid, start time, sha256 of its config) beside the
  config. A restarted agent adopts a live chain whose command line is ours and
  whose config is byte for byte the pushed block's: it supervises it and starts
  nothing; a chain on another config is replaced, a dead one is started, an
  adopted one that exits is restarted with the usual growing pause. Other cores
  behave as before (the unit keeps `KillMode=control-group`, spelled out).
  `install-iceslab-node.sh --upgrade` builds and replaces only the agent binary
  and restarts only the agent: `/etc/iceslab-node`, the unit, the firewall and
  the cores are not touched, no payload or token (cores only when named with
  `--engines`). `--reset` and `--uninstall` stop the chain, which no longer
  stops with the agent; so does nothing else: `systemctl stop iceslab-node`
  leaves it running. The first upgrade from an agent older than this one
  restarts the chain once (it is still in the old agent's cgroup); the
  installer says so. Where `systemd-run --scope` is not usable the agent logs a
  warning and the chain dies with the agent, as before.
- **Large geo files** (milestone 22.1). A set's file may be up to
  `GEO_FILE_MAX_BYTES` (128 MiB by default, at most 192 MiB; the screen takes
  the value from the panel): runetfreedom's `geosite.dat` (91 MB) is accepted
  and reaches the nodes. The node agent takes up to 192 MiB a file; an older
  agent answers 413, and then only that file stays off the node, with the cause
  in the push journal and on the node card ("the agent is older, update it").
  The panel reads and writes a file in 8 MB parts (no hex or base64 string of
  the whole file in the heap), keeps one cache of files by sha256
  (`GEO_CACHE_MAX_MB`, 160 by default) for pushes, public delivery, `.srs` and
  `ext:` lists, builds the rule-set of a large tag from the file's bytes (a tag
  of 1.6 million domains took 425 MB of heap, now a few) and refuses one over
  the budget with its size named. An `ext:` category over the 5000-entry limit
  is refused from the index, before it is read. Set `BACKEND_MEM_LIMIT=2g` for
  files this size.
- **Several entry protocols of a cascade** (milestone 21.1), screen and move.
  The cascade editor picks any number of entry protocols (xray, Hysteria2,
  AmneziaWG, plain WireGuard, TUIC, AnyTLS, ShadowTLS, Shadowsocks on sing-box);
  the non-xray ones go to the chain's Auto line, and the entry node's own policy
  splits Russian addresses off for them (node page: which protocols the policy
  reaches through the chain). Removing a protocol that has users asks for
  confirmation, adding one does not (the screen warns that its users start to
  leave from the exit country). The move from the old fork turns
  `bridgeNonXrayInbounds` into entry protocols for single-direction cascades
  (step `bridge-entries`) and names what it does not carry.
- **A move from the old fork** (`040410ac`) with the data kept:
  `scripts/ops/migrate-from-fork.sh --check | --run | --rollback`, one-off, see
  `docs/migrate-from-fork.md`. It works on a copy of the database (the old one
  is kept, rollback puts it back), bridges the two migration chains, converts
  egress policies, geo settings and `hardening`, and reports what the new fork
  does not carry (zapret2, post-quantum profile fields) instead of losing it
  silently. The panel image carries its compiled script
  (`dist-fork-migration/`).
- **Plain WireGuard**, beside AmneziaWG. A profile of the new protocol
  `wireguard` (a subnet and the server keypair, generated in the form; no
  obfuscation block) goes to a node that carries the engine, and the user's
  `.conf` (`?format=wgconf&protocols=wireguard`) imports into any stock
  WireGuard client. The node installs it with `--engines wireguard` or the
  older `--protocol wireguard`: `wireguard-tools` from the distribution, no
  DKMS, `/etc/wireguard` writable for the agent, `443/udp` and `1234/udp`
  open in ufw. The node page lists the engine, installed or absent; a node
  that has `wg` from the AmneziaWG install but not this engine shows it as
  absent.
  Limits: no obfuscation, so a network that blocks WireGuard blocks this one;
  traffic leaves the node directly, it is not an entry of a cascade, and
  zapret2 and WARP do not apply; the `.conf` has no `DNS` line by default.
  The wireguard-tools version is the distribution's (the manifest lists the
  component without a pin).

- **A WireGuard key and an address per device**, for AmneziaWG (1.x and 3.1)
  and plain WireGuard. Until now every client of a user held the user's one
  key, so a second client took the endpoint over from the first. A user now
  holds devices issued up front, each with its own key and its own address
  on every profile: 3 by default, never more than 10, and the user's or the
  squad's device limit (`hwidDeviceLimit`) sets the number (`0`, "no limit",
  gives 3). `?format=wgconf` and `?format=amneziavpn` take `&device=` (the
  device's number, or its id; none is device 1, whose answer is byte for byte
  what it was), and the subscription page lists a tunnel per device. Reissuing
  a user's credentials reissues the keys of all their devices and keeps their
  number and addresses. The panel sends a node one peer list inside the user's
  record; the agent keeps all the peers under the user's id, `removeUser`
  takes them all, and a record without the list (an older panel) is one peer
  as before. Upgrade: the migration makes device 1 of every user their
  current key at their current address, so every config already handed out
  keeps working; devices 2 and 3 are issued at the next push or subscription
  fetch. The agent's `*.state.json` gains `peerSets` and keeps `peers`
  (device 1), so an update keeps the peers and a rollback keeps device 1.
  Revoking a device and per-device traffic are not here yet.

- **A preshared key per device**, off by default, set per profile: the
  `presharedKey` switch in the form of an AmneziaWG (either generation) or a
  `wireguard` profile. Each device holds its own key (issued with it, and
  given to the devices from before on the first read), and only where the
  profile has the switch on does it go into the client's `.conf`, the
  AmneziaVPN key (`psk_key`) and the node's peer (a field of the peer in the
  list the push sends; the agent applies a changed key with `syncconf`, the
  interface is not restarted, and keeps it in its state file). With the switch
  off nothing changes for anyone: no config, push or node file differs from
  before. Turning the switch on or off invalidates every config already
  issued from that profile, and the form says so before the save. Reissuing
  a user's credentials changes the keys of their devices too. An agent
  older than this takes the push and ignores the keys, so update the agents
  before turning a switch on.

### Fixed

- **A node policy no longer slows every connection by name** (milestone 22.7).
  The core's own DNS lookups (the servers of the `dns` section, 1.1.1.1 and
  8.8.8.8) went through routing and into the node policy: a catch-all `block`
  rule held each server for 4 s, twice a name, so every connection by name took
  about 16 s. On a node with a policy and outside a cascade the core now
  resolves directly. On a cascade entry or exit the lookups still follow the
  node's routing (an entry resolves through the cascade, as before); there, if
  a policy rule catches those addresses (`block`, WARP), put
  `ip [1.1.1.1, 8.8.8.8] -> direct` as its first rule.

- **Restore brings the panel up from the current build** (`iceslab-restore.sh`).
  Step 5 ran `docker compose start backend frontend`, which started whatever
  containers were left, of any build (a newer build over the restored older
  database applied its migrations to it), and failed on the missing `migrate`
  dependency when none were left. It now runs `up -d backend frontend` from the
  current compose file and images. A backup records `gitSha` (in a git checkout)
  and `migrations` (count and last name) in `manifest.json`; the restore prints
  them and warns, without refusing, when the archive's database has migrations
  the code does not have. Older archives restore as before. New
  `docs/rollback.md` (`.ru.md`): `migrate-from-fork.sh --rollback` first, then
  the rollback of an ordinary upgrade, and a note on the `v0.3.1` restore.
- The agent's unit written by the installer lists `/etc/wireguard` among its
  writable paths, as it does every other core's directory; without it the
  agent could not write the config of a WireGuard interface under
  `ProtectSystem=strict`.

## v0.3.1 (2026-11-02)

A patch to v0.3.0. A user is switched off and on again from the user drawer
and in bulk from the list, and a panel installed without a domain adds nodes
again. 8 commits since v0.3.0.

### Fixed

- **A user is switched off and back on from the user drawer** (A-294), a
  regression of v0.3.0: the switch was lost when the drawer was rebuilt.
  An expired or spent user stays so until it is extended or reset, and the
  drawer says so. Ticked rows of the user list are switched off or on in bulk,
  after a confirmation that names the count; the result is read from the
  server's report, and the audit log names each bulk row's target.
- **A panel installed without a domain adds nodes** (A-295). The payload a
  node is installed from is built by one function for both ways it leaves the
  panel, the node create window and the bootstrap token, and now always
  carries the panel's fingerprint and the heartbeat credentials, so the agent
  starts. A panel without https prints the `--payload-file` command instead of
  a bootstrap token the installer refuses, and its node window leads with the
  payload: download it, copy it to `/root/iceslab-node.payload`, run the
  command. The payload is handed out once, when the node is created. The node
  windows say that the panel issues the node's certificate and key and the
  token only fetches them, with no copy kept.

### Upgrading

The agent and the database are unchanged since v0.3.0: deploy the panel as
usual; there is no migration, and nodes that run need nothing for this
release.

A node added on v0.3.0 from the payload of its create window (downloaded or
pasted, installed with `--payload-file`) never started: that payload lacked
the panel's fingerprint. Nodes installed with a bootstrap token are not
affected. After the update:

- on a panel with https, re-issue the node's install token on its page and
  run the printed command on the VPS, adding `--reset` (or answering yes when
  the installer asks to wipe the previous install);
- on a panel without https, delete the node and create it again: the panel
  hands a payload out only when a node is created and keeps no node key.
  Download the new payload, copy it to the VPS and run the printed command
  with `--reset`.

### Known limitations

- A node installed on the same server as the panel shows as unreachable: the node's firewall lets the agent port in only from the panel's public address, and on one host the panel connects from its Docker network. Allow that network on the node, for example `ufw allow from 172.16.0.0/12 to any port <agent port> proto tcp`. 172.16.0.0/12 covers Docker's default networks; the panel's own one is printed on the panel by
  `docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}}{{end}}' $(docker inspect -f '{{range $n, $_ := .NetworkSettings.Networks}}{{$n}}{{end}}' iceslab-prod-backend)`.
- With an entry pool size set, a user is given that many nodes of each profile, not of each country, so a profile served from several countries can hand a user nodes in one country only. Use one profile per country, or a pool size that covers every node of the profile.
- If the panel's database refuses a write during a traffic poll, the traffic that poll read from cores that reset their counters on each read (Hysteria and others) is not counted. This happens only on database errors and undercounts, never overcounts.
- REALITY on port 443 can connect worse than a non-standard port on some mobile networks in Russia; the defaults are unchanged in v0.3.1. If clients on mobile data fail on a REALITY host at 443, give that profile a second host on another port.
- The agent does not update itself: after a panel deploy, rebuild it on each
  node over SSH.

## v0.3.0 (2026-11-01)

The audit release. A full audit of the panel, the agent and the installers
raised 180 findings, and a second wave followed on the two release candidates
run on a live stand; each finding is closed by a commit with a test checked
against the code, some by a run on the stand as well. Around them: subscription templates and the operator's own
routing presets, one profile on several ports of a node, several inbounds of
one core on a node, an admin audit log with its screen, a view of the users
still connected to a node after they were taken off it, and nodes and panel
logs that no longer keep what they should not. 483 commits since v0.2.1.

### Security

- **The panel's idea of a client's address is right in every install mode.** The installer wrote `TRUST_PROXY_HOPS=2` for every panel. Without a domain there is one proxy in front of the backend, so a client could put any address in `X-Forwarded-For` and dodge the per-address limits, the sign-in one included, with a new address per request (A-008). On a domain behind Cloudflare, the host Caddy replaced Cloudflare's header, so every client counted as Cloudflare's address and shared one limit (A-009). New installs set 1 without a domain and 3 with one; the host Caddy now keeps `X-Forwarded-For` only from Cloudflare's addresses, so 3 is right with or without Cloudflare. On a panel installed before: without a domain set `TRUST_PROXY_HOPS=1`, on a domain run `./scripts/ops/deploy.sh` (it re-renders the host Caddyfile, unless you edited it by hand) and then set `TRUST_PROXY_HOPS=3`, then recreate the backend: `docker compose -f docker-compose.prod.yml --env-file .env.production up -d backend`.
- **A session token must name an admin** (A-290). A token signed with the
  panel's JWT secret but without an admin id in `sub` was let in as the first
  live admin. It is now refused with 401 before any lookup, and the lookup
  goes by key. Only a holder of `JWT_SECRET` could make such a token; if yours
  may have left your hands, rotate it.
- **Signing out ends the session on the server** (A-038). The panel asks the
  server to end the session before it clears the browser, and the server
  clears the session cookie with the attributes the sign-in set it with, so
  the browser drops it. Signing out ends the session on the server too: the
  session token is revoked until it would have expired, so a copy taken before
  signing out is refused.
- **An admin changes their own password in the settings** (A-039); the change
  ends every earlier session of that admin, the current one too. API tokens
  are separate credentials and stay valid: if the password leaked, review them
  in the settings and revoke any you do not recognize.
- **A deleted node keeps only what its agent's refusal needs** (A-279): its id
  and heartbeat secret, so the old agent is told 410. The chain password, the
  self-signed pair, the WARP credentials and the key material go with the
  delete, and a migration clears them from nodes deleted before.
- **The node's mTLS certificate can be renewed** from the node page, and the
  panel renews it before it expires. An agent from before v0.3.0 cannot rotate
  it: the node page says so.
- **The panel's Content Security Policy is enforced** on its own pages; the
  subscription page runs under a policy of its own with a per-request nonce.
- `follow-redirects` is pinned past the advisory on credentials following a
  redirect.
- **Privacy: nodes and the panel kept more about users than they should.**
  All of it is closed by the items below; what earlier versions left behind
  stays on your servers until you remove it (Upgrading, step 5).
- **Nodes no longer journal connections.** Earlier agents let Xray write a
  line per connection (the client's IP, the destination and the user), and
  Hysteria a line per connect, disconnect and failed connection. The agent
  turns the Xray access log off, writes nothing for an accepted login (a
  refused one keeps the address, which fail2ban reads), and runs Hysteria at
  `error`, where it names no client. NaiveProxy leaves the proxy's error lines
  out of its log. MTProto (mtg) still names the client's IP when a connection
  fails; it has no quieter level.
- **Clearing what older agents left.** The node page tells whether the node's
  journal still holds such lines, and since when, and can clear it. journald
  and syslog cannot be cleared selectively: this removes the node's whole
  journal and syslog. By hand, as root:
  `journalctl --rotate && journalctl --vacuum-time=1s` and
  `truncate -c -s 0 /var/log/syslog && rm -f /var/log/syslog.*`.
- **The panel's logs no longer hold subscription tokens.** Earlier versions
  logged every subscription poll with the full token and the subscriber's IP,
  and the node bootstrap token, in the backend log, the frontend's nginx log
  and the host Caddy's access log. The backend now masks any `:token` path
  segment and cuts the requester's address to /24 or /48; nginx and Caddy
  write those requests to a masked log. Container logs are capped at 10 MB x
  3, and the update recreates the containers, which removes their old logs.
  The host Caddy's old logs are yours to clear:
  `truncate -s 0 /var/log/caddy/access.log && rm -f /var/log/caddy/access-2*`
  (never remove a log file Caddy has open, such as `access-masked.log`).
- **Deleting a user deletes it.** A deleted user is erased for good 30 days
  later, with their traffic history, devices, keys and subscription polls.
- **Devices are forgotten** after 90 days unseen, and stop counting towards
  the device limit.
- **The subscription page sends no referrer,** and its links out carry
  `noreferrer`.

### Added

- **Subscription templates.** Templates for mihomo, Stash, legacy Clash,
  sing-box and Xray JSON live under Subscription, Templates, with a dry run
  and an import of templates from another panel as a draft. With no template
  in force the output is byte for byte what it was. `?template=<name>` picks
  one, `/sub/<token>/<client>` names the format in the path, `?format=raw`
  gives the share links without base64, and a User-Agent rule can name the
  template its clients get.
- **The operator's own routing presets** beside the built-in ones.
- **A host can carry a description** shown by the apps that support it, and
  can be hidden from every public output unless a template asks for hidden
  hosts.
- **One profile on several ports of a node.** A host can put its profile on a
  port the node does not serve it on yet, and that becomes a binding of its
  own.
- **Several inbounds of one core on a node** for Xray, mieru, and the sing-box
  tuic, AnyTLS, Hysteria 2, Shadowsocks, ShadowTLS and Xray-protocol adapters.
  A second inbound of a single-inbound adapter is refused in words before the
  save.
- **Admin audit log.** The panel keeps who deleted a user, reissued their
  keys, cleared a node's log, rotated a node's certificate, or changed a
  cascade or a node policy, with how it ended; sign-ins with the network they
  came from (never the address), the second factor, API tokens, panel
  settings, and bulk actions. No token, key, password, request body or address
  is kept. Refused sign-ins past 20 an hour from one network, or 300 in all,
  are counted in one summary row per hour. The **Activity log** screen under
  Tools reads it, and `GET /api/audit` for an admin session (an API token gets
  `403 AUDIT_ADMIN_ONLY`). Entries are kept for 365 days.
- **Users still connected after they were taken off a node** (A-218). Xray
  refuses a removed user's new connections but lets the open ones run; the
  node's System block lists those users, and the user's drawer names the
  nodes where they are. With an older agent, or on another core, the panel
  says "not checked" and never "nobody".
- **Reissue a user's keys in one action** (A-053): a new uuid, passwords,
  AmneziaWG key and subscription link, rolled out to the nodes and written to
  the audit log; the AmneziaWG address is kept. The user card asks first and
  says that the old configs and link stop working.
- **The Hysteria certificate line shows when the ACME certificate ends.**
- **A new panel reaches the nodes by itself.** The panel records what it last
  sent each node; at start and every hour it pushes to any node whose drawing
  differs, so a panel upgrade takes effect without an unrelated edit.

### Changed

- **Every format that carries VLESS hands out the cascade routes.** Clash,
  mihomo and Stash, sing-box, Loon and Quantumult X clients receive one line
  per exit, as the share links and the xray-json array already did; before,
  traffic left from the entry's country. Only VLESS selects an exit: a trojan
  or vmess host on a cascade entry now comes as one plain line, and the
  cascade screen names such profiles.
- **A node stands in one enabled cascade.** A second one is refused with
  `409 NODE_IN_OTHER_CASCADE`. Overlaps saved before stay saved, but the
  oldest cascade keeps the node and every younger one sharing a node is
  treated as switched off; the panel log at start and a Telegram notice name
  them.
- **Cascade exits for a user in several squads** are granted by the squads
  that hand that entry out; a narrow squad no longer takes exits away.
- **The Clash family answers by core:** `mihomo`, `stash` and `clash-legacy`
  are formats of their own, and `clash` stays mihomo byte for byte.
- **Changing a host's port moves that host alone by default** (`portMove:
  "host"`); `portMove: "binding"` moves the binding with its hosts.
- **Refusals name what they hit:** `USERNAME_TAKEN`,
  `SUBSCRIPTION_TOKEN_TAKEN`, `SOURCE_ID_TAKEN`, `SHORT_ID_TAKEN` or
  `UNIQUE_CONFLICT` with `field`, and a name race or a foreign key refusal is
  a 409, not a 500.
- **Delivery numbers** count a change by the link's own stamp and only active
  users, and a poll is only a request from a client app.
- **The panel's own sing-box 1.13.14 build** (needed for per-user traffic on
  every sing-box protocol) comes from
  [icecompany-tech/core-builds](https://github.com/icecompany-tech/core-builds),
  same tag and same bytes, with its own signing key.
- **Each installer hands over to the installer of the ref it installs**
  (A-282) before it touches anything. `ICESLAB_HANDOVER=off` turns it off.
- **The agent opens and closes ufw ports with its inbounds,** and opens 80/tcp
  for a Hysteria or NaiveProxy core added after the install, so it gets its
  certificate. The Hysteria e-mail is optional.
- **Cron jobs are job schedulers by name** (A-042): a changed pattern replaces
  the old one and a job taken out of the list stops firing; the repeatables of
  earlier versions are taken off on the first boot.
- `?node=` in wgconf, AmneziaVPN and Outline links is the endpoint id; old
  links by label are still accepted.

### Fixed

- **A new AmneziaWG profile can be created again** (A-286, also in v0.2.1).
  The form sent an empty H1..H4 header as 0, which the server refused.
- **A cascade cannot hand out a direction tag past 255** (A-001). Tag 257
  shared its route byte with tag 1 and sent users through another country; a
  save that needs one is now refused with `409 DIRECTION_TAGS_EXHAUSTED`
  before anything is written. Tags are still never reused.
- **A transit with two or more directions on a leg that is not VLESS** sent
  every direction out of the first one. It now carries no traffic and is
  named in the panel log and a Telegram notice: move that hop to VLESS or keep
  one direction.
- **Turning WARP on or off pushes the node** (A-049), instead of leaving the
  old egress until an unrelated change.
- **Node policies refuse what a node cannot read** (an address among domains,
  `ip:`/`cidr:` prefixes, a bad port range, an unknown protocol) with the
  field path, and a rule saved before goes out with its readable conditions
  only, never as a rule on all traffic.
- **The profile card shows each protocol's settings** (A-287), every key of a
  profile config has an owner held by tests (A-285), and a Hysteria port
  hopping range needs both ends in order (A-284).
- **A node's domain is edited on its page** and sent only when it changes
  (A-057).
- **A saved or deleted node policy refreshes the node page** (A-283).
- **Restore** checks the dump and `redis.rdb` are in the archive before
  anything changes, stops only containers it finds, rebuilds Redis' AOF from
  the snapshot, and keeps the archive's env beside `.env.production`
  (A-012, A-013, A-014, A-015).
- **The installers no longer fail on Ubuntu with automatic updates running.**
- MTProto users no longer show online.

### Removed

- `/api/inbounds`, the `inbounds:read` / `inbounds:write` token scopes and the
  `inbounds` and `group_inbounds` tables. A token minted with the scope keeps
  it and it grants nothing; a new token with it is refused with 400.
- `409 HOST_PORT_SHARED` (`confirmSharedPort` is read as `portMove:
  "binding"`), and `rewrittenKeys` from the template import answer.
- The old release of the sing-box build in this repository is removed with
  this release; the build lives in core-builds.

### Upgrading

Update the panel and every node agent together. The new agent reports its
cores per adapter and the old panel cannot read that; the new panel pushes
users in batches an old agent does not have. Coming from rc.1 or rc.2, the
steps are the same; the ones marked "from v0.2.1" are already done.

As root, from the panel's compose root (usually `/opt/iceslab`):

0. **Before the update: check six key names and one index name.** The
   migration `20261029064640_reconcile_drift` drops six foreign keys and
   renames one index by their exact names. A database where one of them
   carries another name stops that migration halfway through the update.
   ```
   docker exec -i iceslab-prod-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
   select conname from pg_constraint where conname in (
     'amneziawg_peers_profile_id_fkey',
     'api_tokens_created_by_admin_id_fkey',
     'group_profiles_group_id_fkey',
     'group_profiles_profile_id_fkey',
     'profile_node_bindings_node_id_fkey',
     'profile_node_bindings_profile_id_fkey'
   ) order by 1;
   select indexname from pg_indexes
     where indexname = 'cascade_links_cascade_id_from_to_direction_key';
   SQL
   ```
   The first query answers all six names, the second the one index. If any
   name is missing, do not update: open an issue at
   https://github.com/icecompany-tech/iceslab/issues with the output of both
   queries.
1. **Panel:** `ICESLAB_REF=v0.3.0 ./scripts/ops/deploy.sh`. After the update
   every admin signs in once more, because a session token from before
   carries no id that sign-out can revoke.
2. **From v0.2.1 only:** `./scripts/ops/deploy.sh --caddy-only`. The v0.2.1
   script that performs the update fetches the new code but finishes with its
   own old steps, so it cannot run the step that rewrites the host Caddyfile;
   this runs only that step. It says what it did: re-rendered and reloaded,
   `already current`, `no host Caddy here`, or that the file `was edited by
   hand … not rewritten` (see step 3).
3. **The address the panel trusts** (see Security). Without a domain, set
   `TRUST_PROXY_HOPS=1` in `.env.production`. On a domain, after steps 1 and 2
   re-rendered the host Caddyfile, set `TRUST_PROXY_HOPS=3`. Then recreate the
   backend:
   `docker compose -f docker-compose.prod.yml --env-file .env.production up -d backend`.
   A host Caddyfile edited by hand is not re-rendered: carry the `servers`
   block with `trusted_proxies` and `trusted_proxies_strict` (and, from
   v0.2.1, the masked logs) over by hand from `write_caddyfile` in
   `scripts/ops/_lib.sh`, then `systemctl reload caddy`.
   `trusted_proxies_strict` needs Caddy 2.8 or newer.
4. **Every node agent**, over SSH. The agent has no self-update; do not run the
   node installer again (it issues a new mTLS pair):
   ```
   cd /opt/iceslab-node && git fetch --tags origin && git checkout --force v0.3.0
   cd apps/node && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=$(git describe --tags --always)" -o /usr/local/bin/iceslab-node .
   systemctl restart iceslab-node
   ```
   The build needs Go 1.27.3. With the default `GOTOOLCHAIN=auto` it fetches
   it by itself; where proxy.golang.org is unreachable, install Go 1.27.3
   first (the node installer pins its archive by sha256, `GO_PINNED_SHA256`).
   **Rebuild the agent on rc.2 nodes too.** An Xray inbound edit that changed
   only REALITY xver or maxTimeDiff, the fallback rate limits,
   rejectUnknownSni, the XHTTP mode or padding, or gRPC multiMode was taken by
   the agent for "no change", and the core kept the old settings. The new
   agent compares the whole inbound. After the rebuild, save such an inbound
   once more so the core picks it up (A-027).
   Nodes installed with `ICESLAB_NODE_REF=v0.3.0-rc.1` can no longer fetch
   sing-box: the core moved to icecompany-tech/core-builds. Install or update
   such nodes with v0.3.0.
   After the update every cascade node gets one push: the panel now reads
   the cascade in a fixed order (A-293), so the first drift check redraws
   each cascade node once, and xray or the chain restarts its core once.
5. **From v0.2.1: what older versions left on your servers.** Old connection
   lines in the nodes' journals and subscription tokens in the panel's logs;
   see the privacy items under Security for what to clear and how. If those logs may have left
   your hands, reissue the subscription links of the users concerned.

Expect these once, right after the update from v0.2.1:

- The first restart of the new agent reconnects AmneziaWG clients one time.
- The first push to an updated node restarts Xray one time and rewrites the
  sing-box config.
- The first stats poll does not count about one poll interval of traffic per
  user and node.
- Users of Clash-family, sing-box, Loon and Quantumult X apps see new lines
  after their next refresh where a cascade entry is in their subscription.
- The first daily cleanup (03:30, panel server time) erases every user deleted
  more than 30 days before it.

Migrations: twenty-three of them run with the panel update, from
`20261022054807_group_cascade_exits_by_direction` to
`20261029064640_reconcile_drift`. Each carries its rollback in its header,
with three exceptions:

- `20261026100207_deleted_node_secrets` clears the secrets of nodes deleted
  before. It changes no schema and has no data rollback: what it clears is
  gone.
- `20261027041625_drop_inbounds` drops the `inbounds` and `group_inbounds`
  tables, unused since profiles replaced them; its rollback brings them back
  empty.
- `20261025164819_binding_many_ports` rolls back only while no profile holds a
  second port on any node; this answers 0 while it can:
  `select count(*) from (select profile_id, node_id from profile_node_bindings group by 1, 2 having count(*) > 1) x;`

`20261029064640_reconcile_drift` runs as one transaction and keeps each
table's lock until it ends, so the check of the key on `amneziawg_peers` (a
row per user and AmneziaWG profile) holds that table while it reads it.

### Known limitations

- A node installed on the same server as the panel shows as unreachable: the node's firewall lets the agent port in only from the panel's public address, and on one host the panel connects from its Docker network. Allow that network on the node, for example `ufw allow from 172.16.0.0/12 to any port <agent port> proto tcp`. 172.16.0.0/12 covers Docker's default networks; the panel's own one is printed on the panel by
  `docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}}{{end}}' $(docker inspect -f '{{range $n, $_ := .NetworkSettings.Networks}}{{$n}}{{end}}' iceslab-prod-backend)`.
- With an entry pool size set, a user is given that many nodes of each profile, not of each country, so a profile served from several countries can hand a user nodes in one country only. Use one profile per country, or a pool size that covers every node of the profile.
- If the panel's database refuses a write during a traffic poll, the traffic that poll read from cores that reset their counters on each read (Hysteria and others) is not counted. This happens only on database errors and undercounts, never overcounts.
- REALITY on port 443 can connect worse than a non-standard port on some mobile networks in Russia; the defaults are unchanged in v0.3.0. If clients on mobile data fail on a REALITY host at 443, give that profile a second host on another port.
- Disabling a user is not in the user drawer in this version: use PUT
  /api/users/:id with status "disabled", or reissue the user's credentials
  and then revoke the link.
- A panel installed without a domain cannot add nodes in v0.3.0: the
  install command it prints needs HTTPS, and the downloaded node payload
  lacks the panel's fingerprint, so the agent refuses to start. Install
  the panel with a domain (PANEL_DOMAIN) to add nodes.
- The agent does not update itself: after a panel deploy, rebuild it on each
  node over SSH.

## v0.2.1 (2026-09-26)

The routing release. Everything that leaves a node now goes through one policy
layer: a cascade is carried by its own chain process on every hop, it can be
entered through Xray, Hysteria 2 or AmneziaWG, its legs can be VLESS,
Shadowsocks, Hysteria 2 or TUIC and can ride inside an AmneziaWG tunnel, a
direction can stand on a foreign VLESS or SOCKS server instead of one of your
nodes, and geo sets are managed by the panel and laid out on the nodes. Around
it: a node is its set of cores with no primary one, cores are added and removed
from the node page, every core version is pinned and checked, and roughly fifty
field findings from a clean-machine stand run are fixed. 516 commits since
v0.2.0.

Upgrading nodes: the agent has no self-update yet. After deploying the panel,
rebuild the agent on every node, as root:

```
cd /opt/iceslab-node && git fetch --depth 1 origin tag v0.2.1 && git checkout -q v0.2.1
cd apps/node && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=$(git describe --tags --always)" -o /usr/local/bin/iceslab-node .
systemctl restart iceslab-node
```

The `-X main.version` part is what makes the node report its version to the
panel; a build without it reports `dev`. Then rerun
`bootstrap-amneziawg.sh --restart-agent` on AmneziaWG nodes with the interface
down to move them to the 3.1 module; existing 1.x clients keep working on it.

### Added

- **The cascade runs as its own chain process on every hop.** A sing-box
  process the agent owns receives the legs, applies the route policy and picks
  the way out, instead of the cascade being drawn into the user-facing core's
  config. The entry hands its users over to it: an Xray entry by the socks
  user each profile arrives as, a Hysteria 2 entry by one listener for all its
  users, an AmneziaWG entry by TPROXY off its interface. Four protection rules
  are always drawn (DNS hijack, BitTorrent, port 25, sniffing), a chain that
  dies is reported by the node, and the panel refuses to save a cascade a hop
  cannot carry, naming the node and the core it lacks.

- **Legs choose their cell.** A leg between two hops is VLESS with REALITY (one
  keypair per receiving node, a short id per leg, a target measured to fit the
  8192-byte record limit REALITY relays), Shadowsocks 2022, Hysteria 2 or TUIC
  (with a TLS pair the panel mints and the dialling side pins). Every cell is
  proven by a live request between two engine processes in the test suite, not
  by `check`. A leg can also ride inside an AmneziaWG tunnel the agent raises
  between the two nodes, one tunnel per pair with its keys, inner /30 and port,
  rotated from the cascade page.

- **A cascade is entered through Hysteria 2 or AmneziaWG, not only Xray.** The
  entry protocol is one per cascade. Users of a Hysteria or AmneziaWG entry
  cannot pick a country (there is no UUID to carry the choice), so they leave
  through Auto and one entry policy the cascade names; the subscription hands
  their host out under the cascade's name and country. Switching the entry asks
  who leaves the cascade before it lets them go.

- **AmneziaWG 3.1 beside 1.x on one node.** Nodes get the 3.1 kernel module
  and tools, which carry the fleet's 1.x interface unchanged (measured on a
  throwaway machine: both generations side by side, junk parameters, padding,
  a 1.x client refused by the 3.1 interface, a plain WireGuard client refused
  by both). A node reports the generation its module speaks and whether its
  agent carries a 3.1 interface; a profile chooses its generation; a 3.1
  profile is refused onto a 1.x module or an older agent, and two generations
  on one node must not share a subnet. The 3.1 geometry (junk, header
  protection, decoys, padding, timers) is minted once per node and handed to
  AmneziaVPN 5.x as an `amnezia-awg2` key and a `.conf`; the panel never
  reuses stock decoys.

- **Named outbounds.** A foreign VLESS (raw over TCP, TLS or REALITY) or SOCKS5
  server the operator names becomes a direction of a cascade, drawn by the
  chain of the last position and offered to subscribers as a country like any
  other direction. Refusals name the direction and the node that lacks
  sing-box. `freedom` and `blackhole` exist in the model for imported configs
  and are not offered as directions.

- **Geo sets managed by the panel.** A set comes from a URL with a sidecar
  digest, from an uploaded file of up to 64 MB or from the two built-in
  releases fetched at start, as a v2fly `.dat`, a sing-box rule-set JSON or a
  MaxMind database, recognised by its bytes. Versions are verified and kept in
  the database, a URL set refreshes itself by conditional requests, a rule line
  suggests the tags of the set being typed, and rolling a version out lays the
  files on each node's agent, which points xray at them and restarts it once.
  The chain builds the rule-set for a tag the way xray reads it.

- **Route policies reach every core.** A node-level policy (domain, IP, port,
  protocol, network; direct, block, WARP or a cascade direction) is drawn by
  the core that applies it, and the node says which cores that is and where
  the policy does not apply. A cascade names an entry policy for the users who
  cannot pick one, a squad can switch a cascade off for its members, and the
  resolver belongs to the node.

- **A node is its set of cores.** No primary core, no protocol question: the
  installer takes `--engines a,b,c`, a node may run no core at all and take
  its cores later from the node page, every core bootstrap wires itself into
  the agent's env, `--remove` takes a core off (refused while it serves), and
  `--uninstall` leaves a clean machine (`--keep-cores` keeps the old
  behaviour). The node reports which cores it declares, which are installed,
  their versions, which ports they hold and what a cascade still needs from
  them; the panel shows all of it and never edits the set itself.

- **Every core version is pinned and judged.** One manifest of core versions
  with the pin, the ceiling and the known-bad ranges; installers download by
  sha256; every core row reads as recommended or pinned and says how to move;
  xray stays at or below 26.7.28 until the REALITY MLKEM change is measured.

- **Cores on IP-addressed nodes.** Native Hysteria 2 on a node addressed by IP
  serves an ECDSA certificate the panel mints with the IP as SAN, ten years,
  and every subscription format pins it (hy2 links with `pinSHA256`, mihomo,
  sing-box, xray, Surge, Loon); the core row shows the fingerprint and rotates
  it. Xray and Shadowsocks on a node resolve names through their own resolvers
  with the host's as the last fallback, so a dead host stub no longer takes
  every host of the core down, and a node whose resolver is dead reads
  degraded with the reason.

- **SOCKS5 and HTTP as profiles on the xray core**, with a login per user,
  replaced live without restarting the core and counted to the right person;
  the subscription hands them out in plain, Clash, sing-box and xray-json and
  the page offers `tg://socks` beside MTProto.

- **Recipes live in a public registry.** The panel ships no recipes of its own,
  only a pinned snapshot of `iceslab-recipes`, reads recipes by engine,
  protocol and subprotocol, imports one from a GitHub file page, a gist or
  pasted JSON, keeps the operator's own, hides registry ones, and exports a
  saved profile as a registry recipe with the path it takes in a fork.

- **Subscription page rebuilt**, with a lapsed page instead of an error
  object, the operator's own words for a lapsed subscriber, one table of which
  format carries which door and why the rest do not, an Outline dynamic key
  per Shadowsocks node, AmneziaWG keys drawn as the scanner of the app expects
  them (the app never accepted a `vpn://` string in a QR), and delivery
  settings that say format and address.

- **Port checks by socket.** A port is taken per transport, so Hysteria 2 on
  443/udp sits beside REALITY on 443/tcp; the check says who holds a port and
  how sure it is, a leg port and a profile port are one question asked both
  ways, and a UDP port inside a node's Hysteria hopping range is warned about
  before the save.

- **Screens that say why.** The node card lists every core with its version,
  the status carries the agent's reason in words, a cascade whose chain a node
  could not start says so on its card, deploying a profile onto a node that
  cannot serve it is refused before the save with the install line, and every
  refusal the server makes is spoken by the screen in the same words it
  predicted.

- **An Auto line in the subscription.** A cascade can now offer one extra entry
  that names no country: the client hands the choice to the cascade entry, which
  routes it through whichever direction it measures as fastest, per connection.
  A switch on the cascade page, off by default, because turning it on adds a row
  to every subscriber's server list.

  Two limits are deliberate. It needs at least two directions with nodes, since
  with one it would be the row above it under another name. And a user whose
  squad restricts exits does not get it: that restriction is enforced by which
  profiles the user is handed, and Auto can leave through any exit, so handing
  it out would walk straight past the operator's own allow-list.

  Worth naming for anyone who saw the earlier row: a preview Auto entry existed
  in the panel for a while and was fiction, removed in this same cycle. The
  entry had no rule for it, so choosing Auto egressed in the ENTRY country while
  the client showed an exit. The row is back only now that the node routes it.

### Changed

- **The panel and the node exchange facts, not labels.** A node's protocol is
  derived from its cores, its intended cores follow what the bootstraps wrote
  on the machine, the wizard learns which optional fields a server renders from
  the server, and every gate refuses only on a complete report: a partial list
  is enough to say yes and never enough to say no.

- **Installers are pinned and honest.** `ICESLAB_REF` and `ICESLAB_NODE_REF`
  default to the release tag, a core whose bootstrap fails no longer stops the
  install (the agent and the other cores go on and the end names the failed
  core and how to add it), a bootstrap check reads a command's whole output
  instead of racing `grep -q` under `pipefail`, an apt lock is stale only when
  nothing holds it, AmneziaWG packages of a foreign PPA are removed before the
  pinned build, and the Hysteria port-hopping range survives a bootstrap rerun.

- **Panel structure.** Contours own their locales and colours (one token per
  colour), the Prisma schema is split by domain, `src/lib` grouped by concern,
  the nav is a card with four groups, one sans face carried by the panel
  itself, the users table ports the artboard (columns panel, density, full
  screen, pointer reordering), and the demo build is gone.

- **CI.** The backend gets a linter, lint is a gate now that the debt is zero,
  one gate protects the branch, the pinned engines are installed so the chain
  config is asked rather than assumed, the geo conversion is compared with the
  pinned sing-geosite release on every run, and gitleaks scans the whole
  history with fixtures allowed by value, never by directory. Dependabot opens
  against `develop`, the branch work lands on; `main` is what installers pull.

- **A pooled cascade shows each of its lines once, not once per way in.** Two
  entries meant every row twice: two called Auto, two "ru → NL", two "ru → SE",
  and when the entries shared a transport the duplicates were labelled
  identically. The only thing differing between them is which of our machines
  the traffic enters through, which a subscriber has no way to judge.

  The lines are dealt across the pool's entries rather than all moved onto one:
  which entry carries a line is a pure function of (user, entry), so a refresh
  never moves anybody, and the deal is keyed on the line's tag, so adding or
  deleting a direction leaves everyone else's rows where they were. An entry
  left with nothing to offer is dropped from the subscription instead of being
  emitted as a plain direct server, which is how the entry-country leak happens.

  Named as a cost, not hidden: a subscriber no longer sees every way into a
  country, so if the entry under one row is blocked for them they can only move
  to another row, not to the same country through the other entry. A share link
  is one host, one port, one transport; a row that balances the way IN needs a
  client-side balancer, which only the config formats can carry, and that is not
  built yet.

- **A cascade entry re-measures its exits every minute instead of every five.**
  `leastPing` reads the last measurement and skips exits marked not alive, so
  that interval IS the failure-detection window. Found in the field: with the
  Dutch exit stopped, one entry had already moved to Sweden while the other kept
  dialling the dead one. A minute is also xray's own default for its health
  pinger; the cost is one request per exit per entry per minute.

- **A node whose core is dead no longer reports itself online.** Status had two
  values, so it answered "did the agent pick up the phone" rather than "is this
  serving anybody": a cascade entry sat with its core down for hours behind a
  green card, and the one place that knew (the poller already wrote "not
  running: xray" into the status message) is not somewhere anyone looks. There
  is now a third value, `degraded`, and the node card shows it in amber.

  Deliberately NOT treated as offline: the subscription's liveness filter keys
  on `unreachable`, so a degraded node keeps handing out the endpoints that do
  work, and the poller's re-push now includes it, because a core that will not
  start is exactly the one waiting for a config it can load.

### Fixed

- **Found on a clean-machine stand run, all fixed before this tag.** The
  default AmneziaWG MASQUERADE rule also matched loopback and rewrote the
  source of every query to the host's stub resolver, so xray lost DNS on any
  node with AmneziaWG (the rule now covers peer traffic only). A Hysteria
  port-hopping redirect swallowed the UDP of the agent's own leg tunnels and of
  AmneziaWG users leaving through TPROXY; the node now keeps its own ports out
  of the redirect and lets a caught flow go. A packet TPROXY steered into the
  chain was dropped by ufw in INPUT; it is accepted ahead of the host firewall.
  A transit routed every direction into the first one, because the rule used
  the process user instead of the connection's user, and `check` passed it. A
  push started a named core before stopping the one it no longer named, so two
  cores fought for 443/udp. xray on a transit fought the chain for the leg
  port. A cascade onto nodes without sing-box saved as "done" and served
  nothing; a hysteria-entered cascade was handed out as VLESS profiles the entry
  no longer carried. The `vpn://` key was too dense for a phone camera and, once
  slimmed, still unreadable by the app's scanner, which expects its own chunk
  format. The Loon lines used a grammar Loon does not read.

- **Cascades.** Every entry of a pool serves the cascade, not just the first; a
  pooled entry pushed nothing when edited or deleted; the observatory reached
  the builder but not the node; a save no longer rotates the secrets of every
  leg; a key the client did not send is not an edit; a leg switched to hy2 or
  tuic reaches both ends; a direction inherits the leg underlay unless chosen;
  a one-leg cascade's congestion choice reaches both ends; a deleted node in a
  cascade says which cascade refuses; a REALITY leg hides behind a target whose
  handshake record the engine can relay.

- **Nodes and cores.** A core's version is read past the JSON log lines before
  it and an uninstalled core reports none; the agent asks only serving cores
  for traffic; an idle core is not a hole in the policy; a restarted agent
  brings its cores back from disk; a config the core rejects never replaces a
  working one; the chain process lives by the agent's lifetime; holding no
  ports is an answer; unpacked binaries are root-owned; hysteria is pinned on
  both roads to it; mtproto users count online by the inbound they came
  through.

- **Subscription and clients.** The Loon lines read the obfuscation, the
  REALITY key and the pin they were ignoring; legacy AEAD Shadowsocks starts
  and authenticates; the seeded User-Agent rules follow the client catalog;
  cascade lines read in the right direction and stop repeating; an endpoint is
  identified by its host row, not its label; the AmneziaVPN key carries only
  what the app reads; the platform picker and the key picker keep their own
  state.

- **Panel.** Forms seed before the first frame instead of fighting the
  operator; the bootstrap countdown ticks; a refused save is handled, not
  thrown; a POST with no body is a request; the users' All squad comes back on
  a database that lost it; `/health` answers 503 when a dependency is down.

- **The agent asks the core before replacing a working config.** xray refuses a
  bad config whole, taking the user inbounds down with whatever was wrong, so a
  push that the core rejects used to turn a serving node dark and then burn its
  crash-restart budget proving it. The agent now runs the candidate through
  `xray -test` in a temp dir and, if the core says no, keeps the running config,
  starts nothing, and returns the core's own words to the panel. Validation
  happens against the operator's binary on purpose: the panel checks its own
  fragments in CI, but with our pinned build, and it is the node's core that has
  to accept them.

- **Saving a cascade that pushes to nobody says so.** An empty member list was
  silent, while the panel promised "saving pushes the config to all N nodes";
  it now logs at error level with the cascade named.

- **A POST with no body is no longer a 400.** Actions that take no input at all
  (reset traffic, revoke a subscription) were rejected whenever the caller sent
  `Content-Type: application/json`, which every HTTP client does by default, and
  the error said nothing about why. An empty body now reads as "no fields";
  malformed JSON still fails, and still fails loudly, because reading it as
  empty would turn a request meant to change something into a silent no-op.

- **The agent stops warning about a core that is not running.** A node waiting
  for its first config wrote two WARN lines every 30 seconds about failing to
  read stats from a core that was never started, which is a permanent warning
  about a normal state, and on a node whose core really did die it buried the
  one line that explained why under thousands that did not.

- **A cascade with a pool on its entry never pushed anything.** Saving one
  emitted its change event with the member list read from the legacy `hops`
  rows, and a pool on a position is one of the two shapes that deliberately
  cannot be folded into hops, so such a cascade has none. The list came out
  empty, no node was told anything, and the panel reported "Saving pushes the
  config to all 5 nodes again" while pushing to nobody. Creating a cascade
  already read both shapes; only editing and deleting did not, so a cascade
  could be created and then never changed again. Deleting one left its
  fragments live on the nodes for the same reason.

- **The observatory reached the builder but not the node.** Three paths
  hand-copied the same field list when turning a built hop config into the
  wire shape, and the v4 one copied everything except `observatory`. A node
  then received a `leastPing` balancer with nobody to measure the pings, which
  xray answers by refusing the ENTIRE config ("not all dependencies are
  resolved"): no inbound, no cascade, the core never starts. The config-validity
  test did not catch it because it feeds xray the builder's output, and the
  field was lost after that. All three paths now go through one mapper.

  Both faults met on one fleet: the entry cores of a live cascade sat dead for
  hours while the panel showed the nodes green, and the second fault meant the
  panel could not have delivered a fix even after the first was repaired.

- **The hosts screen shows how many people reach a host, not how many
  memberships.** It now reads the count v0.2.0 added to the API instead of
  summing each squad's member count, which reported one person in two squads as
  two. The page also stops fetching the squad list it no longer needs.

- **A mistyped install-time email no longer costs eleven minutes and says
  nothing.** The installer's ACME address check accepted any non-space
  characters around the `@`, so a single Cyrillic letter (one unswitched
  keyboard layout) passed it, went into `.env.production`, and the panel then
  refused to boot on it at step 9 of 9. All the operator saw was "container is
  unhealthy" plus a tail of the installer's own output, which named nothing.

  The check is now ASCII-only, matching what the panel accepts, and says to look
  at the keyboard layout. When the stack still fails to come up, the installer
  prints the backend's own log, where the reason is one line.

### Removed

- **The demo build and its seeded dataset.** A `VITE_DEMO_MODE` frontend build
  served the panel read-only from invented fixtures for an iframe on the
  marketing site, and a `DEMO=1` backend switch plus `seed:demo` /
  `demo:metrics` scripts kept a fake fleet looking alive by turning the node
  pollers off. It existed to make a screenshot, and it cost more than it
  earned: fixtures to keep in step with every DTO, a build-time flag threaded
  through router setup and three forms, a clock indirection in four more files,
  and a scheduler that could be told to stop watching nodes. The panel is easier
  to reason about with one build and one clock.

### Known limitations

- The agent does not update itself: after a panel deploy, rebuild it on each
  node over ssh.
- A REALITY inbound dials its target through the host resolver on every
  handshake; sing-box and native Hysteria resolve through the host as well. A
  node whose resolver is down reads degraded with that reason.
- A squad that restricts a cascade's exits by node does not see directions on
  named outbounds; the allow-list is keyed by node.
- Users of a Hysteria or AmneziaWG entry share the cascade's entry policy; a
  per-user policy on such an entry is not built.

## v0.2.0

The operator release. Iceslab gains the API surface another program needs to
drive it (lookups, bulk actions, usage history, signed webhooks), the groundwork
for moving a live userbase in from another panel, and cascades rebuilt around
positions and directions so a tier keeps its identity when the fleet changes.
The panel itself moved from modals to pages, and the node-agent learned to hold
several inbounds and to restart a core before it runs the host out of memory.
Field-verified against a seven-node fleet.

### Security

- **The panel UI is no longer published on every interface.** The frontend port
  was mapped as `0.0.0.0:8080`, so on a domain install the admin UI answered
  plain HTTP to the whole internet, bypassing the TLS proxy in front of it -
  and the login password went across the wire in the clear. The installer's own
  firewall step reported "default deny incoming", which was true and beside the
  point: **a docker-published port is DNAT'd before ufw's filter chains run, so
  the firewall cannot close it.** The bind address is the only control, and it
  is now `FRONTEND_BIND`, defaulting to `127.0.0.1`.

  Reported from a clean community install (#33) and reproduced against our own
  panel, which returned HTTP 200 on `:8080` from the public internet while
  `ufw status` listed no rule for it.

  ⚠ **Action required for installs WITHOUT a reverse proxy.** If you reach the
  panel directly at `http://<ip>:8080`, add `FRONTEND_BIND=0.0.0.0` to
  `.env.production` before your next deploy, or the port will stop answering.
  Installs behind Caddy/nginx/Traefik on the same host need no change; a fresh
  install picks the right value for its mode automatically.

- **AmneziaWG mimicry values are validated as hex.** They are interpolated into
  the interface's `PostUp`, so anything else was a command-injection surface on
  the node.
- **Test-connect will not probe your own network.** An SSRF guard on the target,
  plus ReDoS and cache hardening on the subscription response rules.
- **API token scopes are checked against a known-scope allowlist** rather than
  accepted as given.
- **The honeypot blacklist skips non-routable addresses**, so a probe from a
  private range can no longer get an operator's own network blocked.
- **A cap on distinct device rows per user**, so a `/sub` audit loop cannot fill
  the disk.
- Dependency advisories closed, and CI now scans for secrets, lints Go, and
  proves the built image boots.

### Added

- **An API another program can run the panel with.** Look a user up by Telegram
  id, username, subscription token or email; apply one action (extend, reset
  traffic, revoke, delete, enable, disable) to up to 500 users at once; read one
  user's traffic history for a period, optionally split per node. Telegram id
  and email answer with a list rather than one record, because one id really can
  belong to several accounts.
- **Signed outbound webhooks.** The panel now tells subscribers when a user is
  created, changed, expires, hits a limit, has traffic reset or is deleted, and
  when a node goes down or comes back. HMAC-SHA256 over `<timestamp>.<body>`, so
  a bot can stop polling.
- **Groundwork for importing a live userbase.** A user can be created with
  values carried from another panel (expiry, subscription token, credentials,
  registration date), and every imported row records where it came from, so a
  second import run updates rather than duplicates.
- **Cascades by positions and directions.** A direction now keeps its identity
  across saves: deleting one exit no longer renumbers the rest, which used to
  move a subscriber from one country to another without anyone touching their
  account. Exits can be selected per subscriber through `vlessRoute`, exposed in
  the subscription per cascade, and a save reports provisioning status per hop.
- **Squads got granular.** A squad can hand out only some hosts of its profiles,
  restrict which cascade exits it grants, and carry its own route policies (the
  "no ads" split), each scoped to the squad that granted it.
- **A node-agent that holds a fleet's worth of state.** Several xray inbounds on
  one node; a memory ceiling that restarts the core before the kernel OOM-kills
  it, with the restart tally and headroom on the node card; an unconfigured core
  told apart from a failed one; core version reported and gated for cascade exit
  selection.
- **Hosts as a first-class thing.** Create one by naming a profile, node and
  port and the binding underneath appears by itself; host fields are resolved
  per profile so the form only offers what that protocol actually emits, and an
  SNI the node will not serve is rejected on save.
- **Community recipe registry, plus bring-your-own sources.** Import a profile
  recipe from a registry or your own list, export your own.
- **Subscription reach.** The `xrayjson-array` format with the full routing
  surface per config, the AmneziaVPN `vpn://` key, and `SUBSCRIPTION_PUBLIC_URL`
  for serving `/sub` from its own domain.
- **`iceslab.sh`, one menu for ops.** Deploy, logs, backup, restore and cleanup
  behind a single entry point that explains each action before running it.

### Changed

- **A deployed node now always appears in subscriptions.** Entries were capped
  at three per profile, so a healthy, serving node could be missing from a
  subscription with nothing anywhere explaining why. From the operator's chair
  that is indistinguishable from a fault, and it was reported as one.

  Subscribers receive every node they are entitled to. The list is ordered per
  subscriber by rendezvous hash, so clients (which dial the first entry, and few
  subscribers ever change that) still spread across the fleet instead of all
  landing on whichever node the query returned first. The order is stable for a
  given person, and a node going down reshuffles only the people who were on it.

  The cap is kept as an opt-in setting, `subscriptionEntryPoolSize`: an operator
  who would rather a leaked subscription expose a slice of their entry surface
  than all of it can set it. `0`, the default, means no cap.

- **The API reports host reach as people, not memberships.** `GET /api/hosts`
  now returns, per host, how many squads hand it out and how many DISTINCT
  people that is, honouring squad narrowing. The hosts screen was adding up each
  squad's member count, which read one person in two squads as two people; it
  cannot be fixed there, since the squad list carries totals rather than user
  ids. The screen switches to this in the next release.

- **A node that stops answering leaves the subscription, after a grace period.**
  Ninety seconds, three failed polls: long enough that a blip changes nothing,
  short enough that a genuinely dead node stops being handed out. Its users are
  redistributed across the rest rather than herded onto one replacement.

- **The panel rebuilt around pages.** Users, hosts, profiles and cascades moved
  out of modals into pages with a drawer for detail. The user row now says one
  thing per mark: the pill is the account's state, the dot is the connection,
  and the column that used to be labelled "Subscription" while holding last-seen
  is now labelled for what it holds.

- **Cascade links carry BBR, TCP Fast Open and multiplexing, and drop QUIC at
  the entry.** A page of forty requests used to pay forty full round trips
  through the whole chain; the operator's report of "loads heavily" was that,
  not the second hop. QUIC at the entry stalls tunneled video, so it is refused
  there deliberately.

- **Subscription names lead with the flag and the host.** Cascade ways out lead
  with the exit country instead of gluing the entry host onto every line.

### Fixed

- **Adding a user no longer restarts the core.** The live path pushed a user to
  a tag the running config did not have, so every single addition fell back to a
  full config regeneration and restart, dropping every connection on that node.
  On a fleet with one dead node the work tripled, since the retry hit the others
  again.
- **A deleted user stopped coming back.** Deletion is soft, and the query that
  hands a node its user set did not filter on it, so the next inbound change
  re-seeded people whose accounts had been removed. Their subscription link was
  dead, but the credentials their client already held kept working.
- **A blank optional setting no longer crash-loops the panel.** One empty line
  in `.env.production` failed URL validation at boot; blanks now read as unset,
  and a test checks every optional setting for the same trap.
- **Settings that never reached the container.** The webhook bus and the
  subscription addressing knobs existed in the schema, the env template and the
  code, but were missing from the compose passthrough, so an operator who filled
  them in got silence. A test now compares the config schema against compose.
- **`vlessRoute` is rendered as a string, not an array.** As an array the engine
  accepted the config and quietly routed both entries the same way, which is the
  worst shape a bug can take: no error anywhere and a subscriber in the wrong
  country.
- **A route policy stays inside the squad that granted it.** One squad's "no
  ads" variant was appearing on another squad's exits, which the operator never
  configured and could not remove.
- **Traffic accounting across mixed nodes.** Cumulative counters are now flagged
  per user rather than assumed per node, so a fleet mixing cumulative and delta
  reporting bills correctly.
- **AmneziaWG configs iOS can parse**, zero `S3`/`S4` and empty pre-shared keys
  omitted rather than emitted; peer allocation retries further before giving up;
  the default `PostUp` opens FORWARD on hosts whose policy is DROP.
- **The node-agent stopped serving an inbound the panel deleted**, and reports
  serving nobody as a state rather than as a render failure.
- Subscription cache invalidated on node and host edits, host address override
  winning over a profile hostname, hysteria status read from systemd instead of
  a subprocess never spawned, ufw retried on lock contention, the
  append-only subscription-events table pruned, and the rest of the audit tail.

## v0.1.9

The sing-box engine release. Iceslab gains a second proxy engine beside its
native cores, three transports it unlocks (TUIC, AnyTLS, ShadowTLS), and a
per-profile choice of which engine serves the mainstream protocols. Plus
Cloudflare WARP as a per-node egress, a latency-balanced "auto" cascade that
picks the fastest exit per connection, and a batch of node, stats and deploy
fixes. The new transports, WARP and the balancer cascade ship functional with
real-network field validation in progress (the alpha maturity bar).

### Added

- **sing-box engine.** A second proxy engine alongside the native cores. The
  node-agent dispatches by (protocol, engine) pair, so a protocol can be served
  by its native core or by sing-box, with per-user traffic stats read over the
  v2ray API. Enabled on a node that has sing-box installed (`--with-singbox` in
  the node installer).
- **TUIC (v5).** A QUIC transport with mandatory TLS and native UDP relay, served
  by the sing-box engine. New profile type, emitted into the `tuic://`, sing-box
  and Clash subscription formats.
- **AnyTLS.** A TCP-over-TLS, password-only transport via sing-box. New profile
  type and subscription output.
- **ShadowTLS v3.** A TLS-camouflage wrapper: the node performs a real TLS
  handshake to a whitelisted domain (default `www.microsoft.com`) and tunnels
  Shadowsocks underneath, so the connection looks like plain browsing to that
  site. Per-user auth is the ShadowTLS password; the inner Shadowsocks key is
  server-wide and auto-generated. No share-link URI (emitted only into the
  sing-box and Clash formats, which carry the plugin natively).
- **Engine choice per profile.** VLESS, VMess, Trojan, Shadowsocks and Hysteria2
  can now run through the sing-box engine instead of their native core, chosen in
  the profile form. Native stays the default, so existing profiles are unchanged.
- **Cloudflare WARP egress, per node.** A node can route its inbound's user
  traffic out through Cloudflare WARP (an Xray `wireguard` outbound), giving it a
  Cloudflare egress IP. The panel registers a free WARP device and injects the
  credentials into the node's config; opt-in per node via a toggle, existing
  nodes keep direct egress.
- **Latency-balanced cascade (the "auto" node).** A new cascade mode where one
  entry balances across N parallel exits by round-trip time (an Xray observatory
  feeding a `leastPing` balancer), so a client connects to a single node and each
  connection is routed through the lowest-latency exit. Built as an "optimal
  location" node for clients that have no client-side url-test. The sequential
  chain mode is unchanged and stays the default; pick the mode in the cascade
  form.

### Changed

- **Hysteria2 QUIC throughput tuning on the node.** The node installer now raises
  the UDP socket buffers (`rmem_max` / `wmem_max` to 16 MiB) and switches the
  qdisc and congestion control to `fq` + BBR, so a cross-continent Hysteria2 node
  is no longer throttled to a fraction of its bandwidth by the distro-default
  receive-buffer ceiling on high-BDP (fast and distant) links.

### Fixed

- **A live user-add no longer restarts Xray.** The runtime add payload omitted
  the inbound's listen and port, so Xray re-validated it as an AnyIP listener
  with no port, added nobody, and every add silently fell back to a full restart
  that dropped all live connections (and on a cascade entry, the whole chain).
  The payload now carries the port, so adds stay live.
- **A reset per-user counter no longer spikes a quota.** When a user's per-poll
  counter dropped below its stored snapshot (a core restart, or one of the user's
  inbounds missing from a single poll), the panel billed the whole residual as
  one delta, so a user line could jump tens of GB in one tick. It now re-baselines
  to a zero delta, matching the node-level path.
- **Shadowsocks 2022 keys served by sing-box are valid.** A sing-box Shadowsocks
  user was handed the raw account UUID as its pre-shared key, which is not a valid
  SS2022 key; the PSK is now derived correctly. Existing Shadowsocks users must
  re-import their subscription (the key changed).
- **sing-box subscriptions import on Happ and the CLI.** The sing-box config
  shipped with no `inbounds`, which Happ and the sing-box CLI reject as invalid,
  dropping them to the routing-less plain format. It now emits one minimal `tun`
  inbound, with no local SOCKS/HTTP proxy inbound so there is no localhost leak
  surface; GUI clients still override it with their own tun.
- **A cascade exit's firewall rule lands under the hardened unit.** The
  node-agent's `ProtectSystem=strict` service did not grant write access to
  `/etc/ufw`, so a cascade exit's allow-from-entry rule was silently dropped and
  the exit showed dead in the balancer. `/etc/ufw` is now in the unit's
  ReadWritePaths.
- **Unattended deploy needs no flags.** `deploy.sh` stopped on the detached HEAD
  the installer leaves when `ICESLAB_REF` was unset. It now defaults to `main`
  (and the checkout re-attaches HEAD to it), so a bare `deploy.sh` just tracks the
  trunk; pin a release with `ICESLAB_REF=<tag>`.

### Docs

- **Contribution provenance.** CONTRIBUTING now asks contributors for their own
  commit messages and PR descriptions with no AI co-author trailers, and the
  stale `develop`-branch note is dropped (the project is trunk-based on `main`).

## v0.1.8

Operator production-readiness, surfaced by dogfooding a real paid service on
Iceslab: kill or rotate a leaked subscription link, reset a user's traffic on
demand, and scope API tokens to least privilege. Plus multi-hop cascades
validated end to end on real nodes for the first time (RU entry to EU exit, the
client's egress IP becomes the exit's), which surfaced and closed two real
defects along the way, a read-only demo build of the panel for the landing page,
the full set of well-known client detection rules with an inline enable toggle,
a per-profile reach count that ignores deleted users, and a batch of form and
stats polish.

### Added

- **Revoke and rotate a subscription link.** Kill a leaked or abused link (it
  returns 403 until rotated), or rotate it to issue a fresh token that kills the
  old link immediately. From the Users page or the API.
- **On-demand traffic reset.** Zero a user's used traffic and lift a traffic
  limit in one action (period-billing top-up) without waiting for a cron reset;
  a limited user goes straight back to active and is re-provisioned.
- **API tokens enforce scopes.** A token can be least-privilege now: one scoped
  to users plus subscription-read cannot reach settings, nodes, or token
  management. Existing full-access tokens are unaffected; pick a scope preset
  when creating a token.
- **Import an existing subscription token on user create.** Operators migrating
  in keep their clients' current links instead of forcing a re-import.
- **Read-only demo build of the panel.** A VITE_DEMO_MODE build serves the real
  UI from local fixtures (auto-login, every change a no-op) for embedding on a
  landing page, and reads ?lang= for its start language. Tree-shaken out of the
  normal build.
- **All well-known subscription clients are seeded.** The User-Agent detection
  rules now cover the clients that previously had no rule and fell through to the
  base64 list they cannot parse: Surge and Surfboard, Quantumult X, Loon, Outline,
  XKeen, plus Karing, Throne and FoXray, and explicit plain-list rules for
  Shadowrocket, Streisand, V2Box and Happ. Idempotent seed.
- **Inline enable/disable toggle on the subscription rules table.** Turn a rule
  on or off in place without opening the editor; optimistic with rollback on
  failure.

### Fixed

- **Enabling a cascade now reaches the nodes.** Creating, editing or deleting a
  cascade emitted no event, so the chaining fragments only lived in the database
  and never pushed to the hop nodes until some unrelated profile or binding edit
  fired a re-sync. The cascade service now re-pushes every node that is or was a
  hop (so disabled or removed hops also drop their fragments).
- **The node-agent opens the cascade link port itself.** The inter-hop link
  listens on a high port that install-time firewall rules do not know about, so
  it previously had to be opened by hand (`ufw allow from <entry-ip> ...`) or the
  forward was silently dropped. The panel now sends the link port and the peer
  hop's address with the cascade fragment, and the agent opens UFW for it,
  restricted to that peer (resolving a hostname to its IP, falling open only if
  it cannot be pinned). Applied on push and re-ensured on boot.
- **A node reporting one user twice no longer rolls back its stats.** When a node
  reported the same user on two protocols (for example VLESS plus Shadowsocks),
  the cumulative-snapshot upsert received a duplicate row and Postgres aborted the
  whole transaction, so that node recorded nothing. The duplicates are now summed
  into one entry per user. This was why cascade nodes showed zero traffic.
- **Per-profile user reach excludes deleted users.** A profile's "users with
  access" count included soft-deleted users (their squad membership is kept for
  restore), so one live user could read as four. The reach query now joins live
  users only.
- **Implausible per-poll traffic deltas are discarded.** A node reporting more
  than a terabyte for one user in a single 30-second poll is re-billing its
  lifetime counter (an outdated agent), not real traffic; the panel now drops such
  a delta and logs it instead of corrupting quotas and node history.
- **Form and tab polish.** New profiles default to Xray (REALITY) instead of
  Hysteria, the REALITY option rows bottom-align instead of staggering, the long
  node bootstrap payload wraps inside its box instead of overflowing, and the
  favicon is wired into the page.

## v0.1.7

The censorship-survival work from v0.1.6 made functional and field-ready: the
REALITY self-steal vertical actually works end to end now, traffic accounting is
zero-loss across restarts, and admin two-factor is hardened against code replay.
Plus the full advanced Xray option surface and an opt-in probe-resistance knob,
TLS-fragment, per-user and China routing presets, a Shadowsocks cascade link, a
realistic self-steal fallback, and live Shadowsocks user management.
Self-steal and the node-hardening toggles ship functional with real-network
field-validation in progress (the maturity bar v0.1.6 used for its experimental
features).

### Security

- **TOTP replay rejected within the validity window.** A one-time code can no
  longer be reused inside its 30-second step: the last-accepted step is recorded
  and a login presenting a step at or below it is refused. Closes the small
  replay window the initial TOTP work left open.

### Added

- **Advanced Xray options, tabbed.** The profile form's Xray section moved to
  tabs (REALITY / TLS / Transport) and exposes the previously hidden option
  surface: REALITY xver and max-time-diff, TLS reject-unknown-SNI, XHTTP mode and
  request-padding, gRPC multi-mode.
- **REALITY fallback rate-limit (probe resistance, opt-in).** An optional
  per-direction throttle on unverified fallback connections, so a scanner that
  fails REALITY auth is forwarded to the target slowly and sees a slow site
  rather than a full-speed proxy. Off by default: the throttle is itself a
  detectable pattern, so it stays an expert opt-in.
- **TLS-fragment (opt-in, Xray-JSON).** A subscription can fragment the client
  ClientHello so SNI-based DPI cannot cleanly match the handshake. Off by
  default; toggle via a panel setting or the `?fragment=` query. Emitted only
  into the Xray-JSON format (a freedom fragment outbound the proxy dials
  through); intentionally not sing-box (the upstream field is unstable).
- **Per-user routing override + operator custom domain lists (R3).** A routing
  preset can now be set per user (winning over the squad and global defaults),
  and an operator can define direct / proxy / block domain lists emitted into the
  Xray-JSON and Clash routing rules. Empty or unset leaves output unchanged.
- **China routing preset (cn-split, H2).** A China-direct mirror of ru-split:
  China domains and IPs resolve and egress direct (clean DNS via AliDNS),
  everything else tunneled. Across Xray-JSON, Clash and sing-box.
- **Shadowsocks cascade link cell (C3b).** A multi-hop cascade can use a
  Shadowsocks-2022 inter-hop link in addition to VLESS, including mixed chains.
  Node-to-node link only; the entry hop still does the DPI evasion.
- **Realistic self-steal fallback (G1, opt-in).** A self-steal node can
  reverse-proxy unverified probe requests to a real upstream site instead of the
  stub page, so a deep prober sees genuine content. Off by default (static
  landing); any upstream error falls back to the static page.

### Changed

- **Zero-loss traffic accounting.** Per-user stats are now drained
  non-destructively: the node reports cumulative counters and the panel computes
  the delta against a stored per-node-per-user snapshot in the same transaction
  as the increment. A failed or retried stats write can no longer lose a slice of
  a user's traffic the way the previous reset-on-read drain could.
- **Frontend API base URL defaults to same-origin in production.** Production
  builds talk to their own origin instead of a hardcoded localhost, so the panel
  works served from anywhere without a build-time override.
- **Dependency audit gate kept clean.** Two transitive advisories pulled to
  patched versions via overrides so the production audit gate stays green.
- **Live Shadowsocks user management (N1-SS).** Adding or removing a Shadowsocks
  user now goes through the running core's runtime API with no restart (live
  connections preserved), matching the Xray live-management path, with the same
  config-restart fallback when the runtime call cannot be made.
- **Stricter REALITY target check (H1).** The pre-deploy test-connect now also
  verifies the masquerade target negotiates HTTP/2, not just TLS 1.3, and
  surfaces a single health note: a CDN-grade dest should speak both.

### Fixed

- **REALITY self-steal now works end to end.** Two wiring defects made self-steal
  silently degrade to borrowing an external TLS identity (the mode that
  mismatches under aggressive DPI): the camouflage-mode field was dropped by the
  config schema before it reached the node, and the per-node domain was pushed
  under the wrong wire key so the node received an empty server-name list. Both
  fixed, plus the node is re-pushed when its domain changes. The self-steal
  vertical is now functional (real-network validation pending).
- **Add and remove of a user converge under rapid status changes.** A user
  toggled active and limited in quick succession could leave the node user set
  out of sync with the panel; the sync now gates on the live desired status so
  the node converges to the correct set.
- **Node firewall self-heals on boot.** UFW was only opened for an inbound's port
  inside the applyInbounds push handler, so a node that restarted (or whose rule
  was lost to a reimage, or to a transient `ufw allow` that has no retry) could
  run its core with the port closed until the next push. The agent now re-ensures
  UFW for every persisted inbound on startup. Caught live: xray reachable from
  abroad but the binding port was firewalled.

## v0.1.6

The largest release since the alpha opened: a censorship-survival toolkit for
hostile networks (routing presets, multi-hop cascades, REALITY self-steal), live
user management with no restarts, admin two-factor auth, operator analytics and a
Telegram bot, far broader client-app coverage, and a deep performance and
reliability audit across both the panel and the node-agent.

### Security

- **Admin two-factor auth (TOTP).** Optional RFC6238 TOTP on the admin login,
  with a guided enrollment (enable requires a confirmed code, so you cannot lock
  yourself out) and a disable flow. Recovery is a single SQL update if a device
  is lost. Additive: existing logins are untouched until an admin opts in.

### Added

- **Routing presets with split-DNS.** A subscription can carry a `ru-split`
  preset (ads and local destinations resolve and egress direct, everything else
  is tunneled), rendered correctly into the Xray-JSON, Clash and sing-box
  formats with a matching split-DNS block so lookups do not leak. Selectable per
  subscription, per squad (override), or via a `?routing=` query, plus a raw
  custom-rules editor for hand-written Xray routing rules.
- **Multi-hop cascades (experimental).** Chain nodes entry -> transit -> exit:
  the client connects to an entry node and traffic is forwarded hop to hop to an
  exit that egresses direct. Full operator UI (hop builder, reorder, validation)
  plus node-agent forwarding for the Xray vless cell. Built for networks where a
  single foreign hop is blocked; field validation is in progress.
- **REALITY self-steal (experimental).** A REALITY mode where the node runs its
  own local TLS fallback and presents its own domain, so the SNI and the server
  IP stay consistent (the mismatch that gets a borrowed-SNI REALITY connection
  mangled on aggressive DPI). Selectable per profile.
- **Live user add and remove with no restart.** Adding or removing an Xray or
  Shadowsocks user now goes through the core's runtime management API, so live
  connections are never dropped. It falls back to the previous config-restart
  path only when the runtime call cannot be made, so it can only improve on the
  old behaviour.
- **Operator analytics.** Dashboard bandwidth now shows deltas against the prior
  period on every window, plus a new Insights page: a subscription-request
  breakdown by client app and a HWID device-count distribution, both computed
  from already-stored data with no new tracking.
- **Operator Telegram bot.** A read-only bot answering `/status` and
  `/user <name>` to the operator chat, plus a daily digest of users near expiry
  or near their traffic cap.
- **Signed outbound webhooks.** User, profile and node events are forwarded to
  configured URLs with an HMAC-SHA256 signature over the payload.
- **Broader client-app coverage.** New subscription formats: XKeen (Xray confdir
  for Keenetic routers), Outline / SIP008, Surge, Quantumult X and Loon.
- **Multi-core node UX.** Add a second protocol to an existing node from the node
  view, with an auto-picked free port and a human-readable message when a port is
  already taken. Plus a masquerade REALITY recipe and a test-connect that probes
  the REALITY dest for resolvability and TLS 1.3.
- **Per-squad defaults.** A squad can carry a routing-preset override and a
  default HWID device limit.

### Changed

- **Panel performance pass.** Response schemas for fast JSON serialization on the
  hot dashboard and user-list endpoints, in-process caches for subscription
  settings, squad bindings and blacklist lookups (all write-busted), bulk
  single-statement traffic upserts and AmneziaWG peer pre-allocation, cursor
  pagination on backfill, and lazy-loaded frontend routes (initial bundle cut by
  about a third).
- **Node-agent reliability.** Adapter locks are split so a multi-second core
  restart no longer blocks health checks or the panel's push workers, a bounded
  restart-on-crash supervisor backs every spawned core, subprocesses are
  group-killed so no orphans leak, and stats and health probes run concurrently
  with cached AmneziaWG and UFW reads plus zero-user short-circuits.

### Fixed

- **AmneziaWG runaway traffic.** AWG reported kernel-cumulative counters where the
  panel expected per-poll deltas, so a peer's lifetime total was re-billed on
  every poll and drained quotas. The agent now emits true deltas (baseline on
  first sight, so an agent restart never re-bills the backlog).
- **Editing a limited or expired user no longer fails.** Saving such a user
  returned 400 on every attempt; it now reactivates correctly, and a 0 GB
  traffic limit is read as unlimited.
- **Per-user stats no longer error on multi-inbound users.** A user present on
  more than one inbound of a node tripped a Postgres conflict (21000); per-user
  rows are aggregated before the bulk upsert.
- **Smaller audit fixes.** IPv6-aware subscription host parsing, a human-readable
  port-conflict 409 naming the node and profile, an online-aware node status dot,
  a flag-emoji guard for non-ISO country codes, a bounded Hysteria auth-callback
  body, and a settings form that re-seeds from the server after save.

## v0.1.5

Full Xray protocol matrix: VLESS, VMess and Trojan over any transport and any
security mode, behind a guided picker. Plus an update-available indicator and a
round of VPS hardening.

### Security

- **nginx ships hardening headers.** `X-Frame-Options`, `X-Content-Type-Options`,
  `Referrer-Policy` and `server_tokens off` on every response. CSP is left to the
  operator so a wrong policy can't silently break the SPA.

### Added

- **Full Xray protocol matrix.** A profile can now run VLESS, VMess or Trojan over
  any of the six transports (raw, WebSocket, gRPC, xHTTP, HTTPUpgrade, mKCP) and
  any security mode: REALITY, plain `none` (for a CDN that terminates TLS itself),
  or node-terminated TLS with your own certificate. A guided three-step picker
  (protocol, then transport, then security) reveals only the fields each
  combination needs, and every combination is emitted correctly into the
  raw/base64, Clash, sing-box and Xray-JSON subscription formats.
- **Update-available indicator.** The sidebar shows an accent dot linking to the
  release when a newer version ships. The panel checks the latest GitHub release
  (cached 6h, best-effort: it never blocks a request or breaks if GitHub is
  unreachable, and needs no token on the public repo).

### Changed

- **Subscription formatters are security-aware.** Clash, sing-box and Xray-JSON
  hardcoded REALITY for every Xray endpoint, so a `none` or `tls` profile would
  have produced a broken client config. They now render the correct security
  block per endpoint and carry all three subprotocols.
- **VPS resource and secret safety.** Redis is capped (`--maxmemory` with
  `noeviction`, so a runaway can't OOM a small host and queued jobs are never
  silently dropped), and `deploy.sh` snapshots `.env.production` (the only on-host
  copy of the JWT secret, DB password and node mTLS CA) to a timestamped backup
  ring before each deploy.

## v0.1.4

Reliability hardening after a deep code audit: the bug-fix campaign, a deploy/
update fix so operators stop getting stuck on stale code, and a round of UI polish.

### Fixed

- **node-agent no longer stalls during a core restart.** Adapter mutexes were
  held across the multi-second subprocess restart (xray / shadowsocks / mtproto /
  mieru / naive), blocking `/healthz` and the panel's push workers, plus a data
  race on the Hysteria auth-callback. Locks are split so restarts run lock-free.
- **deploy/update no longer silently rebuilds stale code.** `deploy*.sh` ran
  `git pull --ff-only`, a no-op on the tag-pinned detached HEAD the installer
  leaves behind, so re-deploys quietly rebuilt the old version. They now sync to
  `ICESLAB_REF` (branch or tag), fetch all refs, and fail loudly on an ambiguous
  detached HEAD. The installer is a full clone so updates stay reachable.
- **deploy applies new migrations.** Migrations ran against the previous image
  before the rebuild, so a deploy that added a migration silently skipped it.
  Reordered to build, then migrate, then start.
- **multi-profile deploy to a fresh node.** Deploying several profiles to a new
  node assigned port 443 to every one, so all but the first failed with
  PORT_IN_USE. Each profile now gets a distinct port.
- **"Top users today" dashboard card** was always empty (the table it reads was
  never written); the stats poll now records per-user daily usage.
- Subscription endpoint name de-dup, inline port-edit collision check, bounded
  AmneziaWG IP allocation, and other audit fixes.

### Changed

- **Protocol dropdown** lists Xray first with a disabled "sing-box (soon)" teaser
  everywhere a protocol is chosen.
- **UI polish.** The Users status chips are now the single filter (dropped a
  duplicate control); node cards show the node address; filter chips are
  keyboard-operable.
- **Build resilience.** `prisma generate` retries on a flaky network during the
  Docker build, and the Prisma update-check call is disabled.

## v0.1.3

Subscription self-service for end users, plus a dashboard CPU-reporting fix
and an ops-script papercut.

### Added

- **Human-readable subscription page.** Opening `/sub/<token>` in a browser
  used to dump raw base64 ([#1](https://github.com/icecompany-tech/iceslab/issues/1)).
  It now serves a self-contained landing page: status (traffic / expiry /
  protocols), a copy-able subscription link, deep-link import buttons
  (Hiddify / Streisand / v2rayNG / Clash), and per-format download buttons
  including the AmneziaWG `.conf`. RU/EN by Accept-Language. VPN clients are
  unaffected (an explicit `?format=` always wins).
- **QR codes on the subscription page.** One QR for the subscription URL
  (scan to import in proxy clients) and, when an AmneziaWG endpoint exists, a
  QR of the wg-quick config text (scan straight into AmneziaVPN). Generated
  server-side as inline SVG via `qrcode-svg` (zero external requests).

### Fixed

- **Dashboard CPU headline.** The host CPU card showed a 200ms instantaneous
  sample taken while the backend builds the overview, so a 1-vCPU host saw
  its own work as an 80%+ spike. The headline now uses the 1-minute
  load-average percentage (sustained busy-ness); the sample stays as
  secondary detail.
- **Ops scripts run from anywhere.** `deploy.sh` / `restore.sh` / etc. errored
  when run from `scripts/` instead of the project root. They now auto-resolve
  the root, so `cd scripts && ./deploy.sh` works too.

### Performance

- **Dashboard overview cache TTL 8s → 30s.** At 8s the cache expired before
  almost every poll, so the ~20-query recompute ran every ~10s and pegged
  small hosts. Now throttled to at most twice a minute regardless of tab count.

## v0.1.2

Stabilization release: security hardening across the node-agent and installers,
a batch of panel performance fixes, and completion of the per-protocol port
wiring so port changes from the UI take effect on every core.

### Security

- **node-agent: config-injection guards.** AmneziaWG renders peer keys / AllowedIPs
  into the awg-quick INI and Hysteria renders obfs password / masquerade URL into
  YAML. Both now whitelist input (base64 WG keys, CIDR, no YAML metacharacters) so
  a hostile or buggy panel push can't break out of the config and inject
  `PostUp=` / top-level directives that run as root.
- **node-agent: constant-time panel-cert fingerprint compare**, mtproto Secret
  hex validation, Shadowsocks config now written via the atomic fsync helper
  (was a non-durable WriteFile+rename).
- **panel-auth: per-(IP, username) login lockout.** Username-only lockout let any
  bot lock out the real admin from a different IP; confirmed live during a
  distributed brute-force. Lockout state is now keyed on the source IP too.
- **panel-auth:** `cookie.secure` driven by `NODE_ENV`, admin usernames redacted
  in Telegram login alerts.
- **panel-backend: per-route auth.** Plugin-level `addHook` auth replaced with
  per-route `onRequest` across 9 route plugins so a future public route can't
  silently inherit no-auth (Fastify v5 quirk).
- **installer: supply-chain + token-leak hardening.** `--bootstrap-file` keeps
  the bootstrap token out of `/proc/cmdline`; optional `ICESLAB_REF_SHA` pins the
  expected commit so a re-pointed tag aborts the install. `fail2ban` jails for
  auth brute-force + probe scanners in domain mode.

### Fixed

- **installer pinned to v0.1.0.** Default `ICESLAB_REF` / `ICESLAB_NODE_REF` were
  still `v0.1.0`, so fresh installs pulled stale code with bugs already fixed in
  later releases. Now pinned to `v0.1.2`. ([#1](https://github.com/icecompany-tech/iceslab/issues/1))
- **per-protocol port wiring.** `ApplyInbound` now receives the panel binding
  port and every adapter (hysteria, amneziawg, xray, naive, shadowsocks, mtproto,
  mieru) rebinds to it. Previously the port was install-time only and UI port
  changes were silently dropped.
- **node-agent default port 8443 → 1337.** 8443 is the first port every scanner
  probes after 443; 1337 stays out of standard scanner profiles and frees 8443
  for a normal user-protocol binding. Existing nodes keep their pinned port.
- **quick-deploy picks the first free port** from `[443, 8443, 2053, 2083, 2087,
  2096]` instead of hardcoding 443 (which 409'd on any second binding). The UI
  flags a collision with the node-agent's own mTLS port.
- **node-agent fanout is best-effort.** A dormant/not-yet-Healthy adapter failing
  during addUser/removeUser no longer 500s the whole request (was breaking
  first-time backfill on fresh nodes).
- **heartbeat trusts system CAs + panel CA** so an LE-fronted public panel stops
  logging `certificate signed by unknown authority` on every heartbeat.
- **cron clears stale `lastStatusMessage`** when a node recovers from `degraded`
  (the old guard never re-wrote when the new message was empty).
- **MTProto tg:// URI** no longer carries a `#fragment` that strict Telegram
  parsers rejected.

### Performance

- **AWG IP allocation in one SQL round-trip** (was 3 queries + a 254-candidate
  JS scan per user).
- **inbounds-sync batches addUser** in bounded-parallel chunks instead of N
  serial mTLS round-trips.
- **UsersPage server-side pagination** + debounced search (was fetching up to 500
  users and paging in JS, silently truncating larger installs).
- **AppLayout reads sidebar counts from the dashboard cache** - one request
  instead of four full-list queries on every page transition.
- **removeUser cron enqueues deduped by jobId** (a stable orphan was re-enqueued
  ~144×/day).
- **dropped a redundant 10s dashboard poll** inside the node edit modal.

### Docs

- README: "Running multiple protocols on one node" section and an installer
  env-var table (`ICESLAB_REF`, `SKIP_SWAP`, `NODE_PORT`, `FRONTEND_PORT`).
  Russian README kept in parity.

## v0.1.1

First post-publication stabilization pass: docker-compose healthcheck path fix
(the first-install blocker), pnpm-install OOM mitigation on 2 GB VPS, dashboard
heap-percentage fix, login-lockout default relaxation, Subscription sidebar
section, and assorted i18n cleanup.

## v0.1.0

Initial public release: multi-core proxy operator panel (Hysteria 2 / Xray
REALITY / AmneziaWG / NaiveProxy / Shadowsocks 2022 / MTProto / Mieru) with
TypeScript Fastify backend, React Mantine SPA, and a Go node-agent over mTLS.
