# Moving an installation of the old fork to this fork

English | [Русский](migrate-from-fork.ru.md)

**One-off.** For operators who run the OLD fork (`origin/feat/fork-integration`,
commit `040410ac`) and want this fork with their data. Not for updating this
fork (that is `scripts/ops/deploy.sh`), and not for other commits of the old fork.

What stays: users, their subscription links, keys and `numeric_id`s, squads,
profiles, bindings, hosts, cascades, panel settings, presets, response rules,
traffic history, the admin account and its 2FA, API tokens, the node trust
(CA and certificates). Nodes stay in the panel; their agents are reinstalled
(below). What does not stay is named in "What is lost".

## Before you start

- The old panel is **exactly** at `040410ac`. Another commit: update the old
  fork to `040410ac` with its own deploy first. The pre-check decides by the
  database (migration journal of 65 names, schema equal to the old fork's) and
  refuses anything else with a sentence saying so.
- Free space on the Postgres volume of at least twice the database (the copy),
  plus room for the backups in `<panel>/backups`.
- A window of downtime for the panel: from the stop of backend and frontend
  (step 5 below) to the moment `/health` answers. The images are built BEFORE
  the stop (step 2), so the window holds no build: the copy of the database,
  61 migrations, the transforms and the verification (they grow with the size of
  the database; the 20.3 stand, a small synthetic one, took seconds), the swap
  and the start of the containers. The script prints the measured window at the
  end ("the panel was down for ..."). Measure it on a copy first if it matters
  (below). The build itself runs while the old panel still serves, and needs
  memory and disk of its own (a few GB free, a minute or several on a small
  host). Nodes keep their config and users stay connected meanwhile.
- Local edits in the old checkout are named by `--check` and `--run` (below):
  the move resets the checkout to this fork, so edits of tracked files would be
  gone. `--run` saves them first and goes on; it does not refuse.
- `JWT_SECRET` in `.env.production` is **not changed**: it signs sessions and
  seeds the entry nodes subscribers were given.
- Read "What is lost", especially for profiles that use post-quantum REALITY or
  VLESS Encryption fields or `abusePolicy`.

## Order

On the panel host, beside the old installation (here `/opt/iceslab`):

```bash
git clone --branch omega https://github.com/alldevic/iceslab.git /opt/iceslab-new
cd /opt/iceslab-new
scripts/ops/migrate-from-fork.sh --check --panel-dir /opt/iceslab    # reads, writes a report, changes nothing
scripts/ops/migrate-from-fork.sh --run   --panel-dir /opt/iceslab    # the move
```

(`--repo` and `--ref` say what the installation's `origin` and branch become;
the defaults are this fork's repository and `omega`. The menu entry is
`scripts/iceslab.sh migrate-from-fork --check`.)

`--check` builds the migration image of this fork (or takes a ready one,
`ICESLAB_MIGRATE_IMAGE`, below), runs the pre-check inside it and writes
`<panel>/backups/fork-migration/pre-check-<time>.json` with `blocking`,
`warnings` and `info`. `--run` does the same first and stops on any `blocking`.
Then:

1. checks, and the local edits of the old checkout named (see "Local edits in the old checkout");
2. images built: the migration image, and the backend and frontend images of
   the stack from the checkout you run the script in; the old images are tagged
   `:pre-fork` first. The old panel serves meanwhile;
3. the pre-check, which stops on any `blocking`;
4. backup of the old database (`iceslab-backup.sh`) and of the local edits of the checkout;
5. backend and frontend stopped (Postgres and Redis stay): **the downtime starts**;
6. **on a copy of the database** (`<db>_migrating`): the 7 migrations of this
   fork whose effect the old database already has are marked applied, the 15
   names only the old fork has leave the journal, `prisma migrate deploy` applies
   the other 48 + 12, then the transforms below, then the verification (the
   schema equals this fork's, the journal is exactly this fork's, no row of a
   common table is lost, the checksums of secrets are equal);
7. `TRUST_PROXY_HOPS` is written into `.env.production` with the value the old
   panel ran with (the default here is 2, the old one was 1, and a wrong value
   is a security problem), and `SUBSCRIPTION_XRAY_GEO_INLINE=true` (the old fork
   always inlined the geo lists into xray-json; Happ and INCY trim their geo
   files, and without it their core does not start), unless the file has them;
   a backup of the copy;
8. Redis is flushed (queues and counters only; nothing of yours is in it);
9. the databases are renamed: the old one stays as `<db>_pre_fork`; the
   checkout's `origin` and branch are switched, the stack is started from the
   images of step 2 with `up --no-build`, `/health` awaited: **the downtime ends**.
   If the checkout lands on another commit than the one the images were built
   from (`--ref` names something else than the checkout you run in, or that
   checkout has uncommitted changes), the script says so and builds again at
   this point: the downtime then holds that build;
10. the report and the rollback command.

The report is `migrate-from-fork-<time>.json`. Then reinstall the agent of
**every node** right away (below).

## Local edits in the old checkout

Step 9 resets the installation's checkout to this fork (`FORCE_RESET`), which
discards edits of tracked files. If `git status` of the old checkout shows any
edits or files git does not ignore, `--check` and `--run` list them in step 1
as a warning (they do not refuse). `--run` saves them in step 4, before the
reset, in the backup directory (`<panel>/backups/fork-migration`, or `--out`):

- `fork-local-changes-<time>.patch`: `git diff --binary HEAD` of the old
  checkout. Put the edits back on the old tree with `git -C <panel> apply <file>`
  (after `--rollback`), or look them over and apply what still makes sense on
  this fork's tree;
- `fork-local-changes-<time>.untracked.txt`: the files git does not track (and
  does not ignore). They stay where they are; a file this fork also has is
  overwritten by the switch of the checkout, so copy such a file away first.

The patch's name is also in the last lines of the run's output and in
`.migrate-from-fork.state` (`LOCAL_CHANGES_PATCH`). No patch file means the
checkout was clean. Files in `.gitignore` (`.env.production`, `backups/`) are
not counted and not touched.

## What the transforms do

| Step | What |
|---|---|
| bridge-entries | `hardening.bridgeNonXrayInbounds` (the old fork's bridges A and B: the non-xray inbounds of an entry node went through the cascade) becomes **entry protocols** of the cascade, before the key is removed. A node with the flag that sits in position 0 of an **enabled cascade with exactly one direction** adds the protocols of its enabled bindings to the position: `tuic`, `anytls`, `shadowtls`, `amneziawg`, plain `wireguard`, and `hysteria` / `shadowsocks` when every binding of that protocol in the pool is on sing-box; the list is written in the canonical order (xray first when the position had it, which `entry_protocol` keeps as the primary). **Not carried, and written to the report** (`bridge-entries-not-carried`): a native hysteria, xray on sing-box, mtproto, naive, mieru, a shadowsocks on xray, and every cascade with **several directions** (the old bridge did not work there either), a disabled cascade, a flagged node that is not an entry. The list belongs to the position, so it applies to every node of position 0: when the flag stood on some of them only, the report warns (`bridge-entries-pool-partial`). Where the old fork split Russian addresses by the cascade member's policy, that policy is the entry node's policy now (egress-policies) and the chain of the entry draws it for these protocols too |
| hardening-strip | removes `zapret2`, `bridgeNonXrayInbounds`, `egressPolicy` from `nodes.hardening` (the strict schema of this fork answers 400 otherwise); values go to the report |
| egress-policies | the egress policy of a **node** becomes a node policy `fork-<node>`; the policy of a **cascade member** only when the node is in exactly one position and has no policy of its own; rules the old compiler dropped anyway (zapret2, link-out on a node, WARP without WARP) are dropped with a reason. Everything else is written in full to `egress-policies-not-converted.json`: move it by hand |
| geo | geo sources with their own URLs become url sets (`<name>-site`, `<name>-ip`); the `default` source (runetfreedom `releases/latest/download/{geosite,geoip}.dat`, or the URLs of `GEO_SOURCE_GEO{SITE,IP}_URL` / of a stored entry; kept whether `geoSources` was ever written or not) becomes the url sets `rf-geosite` / `rf-geoip` (`fork-default-geosite` / `-geoip` when its URL is not runetfreedom's; a taken name gets a numeric suffix and the report says so), with the checksum from the `.sha256sum` beside the file and the source's refresh interval (24 h when it had none). The category references to `default` point at those sets, and the panel setting `geoCategorySource` is set to them, so presets, the lists in subscriptions and the bare `geosite:` / `geoip:` tags of policies read the runetfreedom lists as the old fork did (an existing `geoCategorySource` is left alone). The sets are downloaded by the panel **after** the move: until the first of them is `verified` the built-in v2fly sets serve. The check (`--check`) names all of it as `geo-default-source`. Categories become the composite sets `geo-custom` (domains) and `geo-custom-ip` (addresses) with the same names, lower-cased; `ext:geo-custom.dat:X` in stored rules becomes `ext:geo-custom:x`. **Nothing is rolled out to nodes**: do it from the geo screen when the sets are built |
| profile-engine | `engine = 'mtproto'` (an explicit mtg) becomes the native core: the same behaviour |
| node-engines | the engines a node is installed with (`intended_engines`, which its "Install command" passes as `--engines`) become the union of what the migration of this fork derives from the node's old label and the engine of every profile bound to the node (the profile's own `engine`, else the core of its protocol: AmneziaWG, plain WireGuard, MTProto, mtprotoproxy, Hysteria, sing-box protocols, Mieru, Naive). Without it a node that carried AmneziaWG, WireGuard and MTProto beside xray would get a command with `--engines xray` only. The node's label is not touched; the new agent's first report rewrites the set from what is on the machine. The nodes changed are in the report (`node-engines`) |
| hwid-trim | device user agents longer than 512 characters are cut (count in the report) |
| wg-unique | `wg_devices.public_key` becomes unique (a repeated key is a blocking finding) |
| drop-old-columns | `nodes.egress_tune`, `port_hopping_start/_end`, `cascade_position_nodes.egress_policy` go, their values first into the report |
| srr-report | **changes nothing**: lists the response rules that differ from a fresh install of this fork |

## What is lost or changes

| What | Why | What you do |
|---|---|---|
| zapret2: `hardening.zapret2`, `/applyEgress`, self-tune, `nodes.egress_tune` | not carried over by decision | values are in the report; clean the nodes (below) |
| Post-quantum REALITY / VLESS Encryption fields, `abusePolicy` of a profile | dropped by decision | **blocking**: re-issue the profiles first, or `--accept-loss` (and type the sentence): clients holding links built on them stop connecting |
| `bridgeNonXrayInbounds` | the new fork has no switch; the entry protocols of the cascade replace it | converted for single-direction cascades (step bridge-entries); the rest is in the report, those users leave the node directly |
| Egress policies of cascade members | one policy per node here | the unambiguous ones are converted, the rest are in the report |
| Geo sources and categories | another subsystem (geo sets) | converted, the `default` source included (url sets `rf-geosite` / `rf-geoip`, selected as the category source); rollout to nodes is yours |
| Hysteria port-hopping range | the agent reports it now | comes back after the agent is reinstalled; until then the subscription does not carry it |
| Hysteria `pinnedPeerCertSha256` of a profile | the pin comes from the node's report now | listed under `config-keys-dropped`; reinstall the agent |
| Subscription body | other formats and orders (milestones 6.2, 6.4, 10.5, 12.x, 13.x) | links `/sub/<token>` stay the same |
| Response rules (User-Agent to format) | left as they are | the report lists the differences from a fresh install (Clash and NekoBox stay on `clash`/`singbox` instead of `mihomo`, WireGuard priority 60 instead of 65, no `v2rayNG` rule when v2rayN was edited, no `v2rayNG 2.x` rule: see "Clients on new Xray cores") |
| Redis: rate counters, login lockouts, honeypot list | temporary | none |
| `hwid_user_devices.user_agent` over 512 characters | column type | cut |
| Tables `inbounds`, `group_inbounds` | dead since long | **blocking** when not empty |

## Nodes

The agent of the old fork speaks a different contract (no `/addUsers`,
`/assets`, `/connLog`, `/rotateCert` on one side, `/applyEgress` and
`/generateKeys` on the other). **Compatibility of the new panel with the old
agent is not promised**: reinstall every node right after the move. In the
panel: node, "Refresh bootstrap", run the command it shows on the node **with
`--reset`** (an agent is already installed; without it the installer asks on the
terminal). Then check the version in `/healthz`, a push of the config, and that
port hopping is back in the subscription.

`--reset` runs the installer over the node afresh and writes the agent's
environment file (`/etc/iceslab-node/env`) from the panel's payload. What you
once put into that file by hand is **not kept**: settings such as `MTG_*` and
`MTPROTOPROXY_*` (their own config paths, versions, secrets) have to be read
off the node before the reinstall and entered again after it. The command the
panel shows carries every engine of the node (`--engines`, see node-engines
above); a node you reinstall without that flag would get the agent alone.

Panel logins: the new panel does not accept the old administrator sessions (the
token has no `jti`): log in again with the same password and 2FA code. API
tokens keep working.

Name lookups of the cores change with the reinstall. The fork's agent (before
E37) left them to the host's resolver; the new one asks `1.1.1.1`, `8.8.8.8` and
the host's resolver last, unless the node has its own DNS in the panel. On a
cascade entry an agent older than stage 29 (`0e6d11a2` and older) sent those
lookups into the entry's final refusal, and every connection by name through
the entry waited 8–16 s: reinstall with this version or newer. If a node has to
stay on such an agent for a while, give the entry its own DNS in the panel,
`{"servers":[{"address":"localhost"}]}` (the host's resolver alone; remove it,
`null`, after the upgrade).

Leftovers of zapret2 on a node the move does not touch (remove by hand, only
where it was enabled):

```bash
cd /opt/ss-zapret2 && docker compose down; rm -rf /opt/ss-zapret2
systemctl disable --now iceslab-egress-selftune.timer
rm -f /etc/systemd/system/iceslab-egress-selftune.{service,timer} /usr/local/bin/iceslab-egress-selftune.sh
rm -f /etc/systemd/system/iceslab-node.service.d/zapret2-rw.conf /var/lib/iceslab-node/egress-tune.json
sed -i '/^ZAPRET2_/d' /etc/iceslab-node/env     # if the installer of this fork left it
systemctl daemon-reload
```

## After the move: what you do by hand

The script does not do these, in this order:

1. **Reinstall every node's agent**: "Refresh bootstrap", the command with
   `--reset` (and its `--engines`, which already lists all the node's cores).
2. **Geo sets to the nodes**: the geo screen, once the sets are built and the
   url sets `rf-geosite` / `rf-geoip` are `verified` (the transforms roll
   nothing out). To switch an installation moved by an earlier version of this
   script, where `default` was mapped to the built-in sets, create the two url
   sets by hand (URLs above, checksum source `sidecar`), choose them as the
   category source in Settings (see "Source of categories" below), and roll them out through the rollout
   plan; an `ext-ip:geo-custom-ip:...` workaround in a rule can stay or go.
3. **Look at what was not converted**: `egress-policies-not-converted.json`, the
   response rules that differ from a fresh install, and the warnings of the
   report.
4. **Memory of the backend**: `BACKEND_MEM_LIMIT` / `BACKEND_NODE_OPTIONS` in
   `.env.production` (the names the old fork used, so an existing file works as
   it is); the defaults are 768m and a 512 MB heap.
5. **The reverse proxy in front of the panel**: if a rule of your Caddy handles
   `/rw/api/sub/...` for the shop gateway, keep it until milestone 21.3 of
   this port is in your build.
6. **The Mini Shop**: move the panel first, then the shop to v3.9.0. The old fork
   names the user in its facade webhooks by an internal UUID (`user.uuid`), and
   v3.9.0 finds nobody by it: expiry and new-device notices disappear without an
   error. This panel (stage 30 on) sends the numeric `user.id` the shop stores,
   which v3.8.6 understands as well.
7. Delete the old database and images only when you are sure (below).

## Source of categories (geosite and geoip)

`geosite:<tag>` and `geoip:<tag>` mean, by default, the panel's built-in sets
(v2fly). The old fork's `default` source was another list, runetfreedom's
`russia-v2ray-rules-dat`, which is bigger: `geoip:ru` there holds networks
v2fly's does not (for example 185.178.208.0/24, a DDoS-Guard range). If your
users reached such sites directly before the move and now go through the exit,
point the panel at the same lists. The setting is `geoCategorySource` =
`{ geosite: <set>, geoip: <set> }` (Settings, "Source of geosite and geoip
categories"; the geo screen shows what is chosen). It acts on everything that
says `geosite:` or `geoip:` bare:

- the `ru-split` and `cn-split` presets, the lists the xray-json document
  carries itself (no `geosite:`/`geoip:` left in it), and, when the panel serves
  geo itself (`GEO_SELF_HOST`), the `.srs` files of sing-box and the geo files
  of Clash. Without `GEO_SELF_HOST` those two formats still point at SagerNet
  and MetaCubeX, as before, and the choice does not reach them;
- the rules of node policies, route policies and node DNS: they go to the
  nodes as `ext:` of the chosen set, which is laid out there and pinned.

An installation that was already moved switches like this:

1. On the geo screen create two url sets from the runetfreedom release files
   (`https://github.com/runetfreedom/russia-v2ray-rules-dat/releases/latest/download/geosite.dat`
   and `.../geoip.dat`; the `sha256sum` next to each file is the sidecar), for
   example named `rf-geosite` and `rf-geoip`, and wait until both are verified.
2. In Settings pick them as the source of categories. The panel refuses (409)
   a set that does not exist, is of the other kind, is not verified, or lacks a
   tag a preset or a rule names, and lists what is missing. The set that is the
   source cannot be deleted or renamed.
3. The nodes whose rules name a bare category are queued for a push, which pins
   the new set to its current version and lays it out. Check the plan of the
   set on the geo screen ("Roll out to nodes") for anything that is still behind;
   a new version of the set moves to the nodes only by that rollout.

Going back is the same choice with `geosite` and `geoip` (the built-in sets);
nothing else changes. The workaround `ext-ip:geo-custom-ip:ru-direct` in a rule
keeps working as it is.

## Clients on new Xray cores

Xray 26.12.22 refuses the nested form of the outbounds the panel writes by
default; Xray before 25.9.11 does not read the flat one. So the form is chosen
per response rule, through the template the rule names, and no panel rollout is
needed for it. A moved or updated panel changes nothing by itself; only a new
installation has the first step below already done.

1. **v2rayNG 2.x** (core 26.1.13 and newer). Subscription templates: create one
   of type `xray-json-array` named `v2rayNG` with this body. The `sniffing` is
   what makes domain rules work there: the app hands xray addresses, not names.

```json
{
  "iceslab": { "routing": "preset", "outbounds": "flat" },
  "log": { "loglevel": "warning" },
  "inbounds": [
    {
      "tag": "socks-in",
      "port": 10808,
      "listen": "127.0.0.1",
      "protocol": "socks",
      "settings": { "auth": "noauth", "udp": true },
      "sniffing": { "enabled": true, "destOverride": ["http", "tls", "quic"] }
    },
    {
      "tag": "http-in",
      "port": 10809,
      "listen": "127.0.0.1",
      "protocol": "http",
      "settings": {}
    }
  ],
  "outbounds": [
    { "tag": "direct", "protocol": "freedom" },
    { "tag": "block", "protocol": "blackhole" }
  ],
  "routing": {
    "rules": [
      { "type": "field", "protocol": ["bittorrent"], "outboundTag": "direct" }
    ]
  }
}
```

   Response rules: create `v2rayNG 2.x`, User-Agent
   `v2rayNG/([2-9]|[1-9][0-9]+)\.`, format `xrayjson-array`, template `v2rayNG`,
   priority just ahead of your v2rayNG and v2rayN rules (48 when they are 49 and
   50). Older versions stay on the rule they have. Check on a phone: update the
   subscription, every server has its name and connects, a site of your direct
   list sees the phone's own address. To undo it, disable the rule.
   Keep the app's SOCKS port at 10808 and its SOCKS login off: a ready config is
   run as it is, with the port written in it.
2. **v2rayTun** gets routing in a response header, not a template: "Routing for
   v2rayTun" on the subscription page. The value is the name the app gives its
   direct outbound; its official examples disagree (`freedom`, `direct`), and
   with the wrong one everything goes into the tunnel without an error. Try it on
   a phone: a site of your direct list has to see the phone's own address. If
   your own nginx stands in front of the panel, give it
   `proxy_buffer_size 32k; proxy_buffers 8 32k;` first, or v2rayTun gets 502.
3. **Happ, INCY, v2rayN and other apps on xray-json**: before the app ships core
   26.12.22, and once its core is 25.9.11 or newer, give its rule a copy of the
   template it uses now (the Default of its type if it names none) with
   `"outbounds": "flat"` added to the `iceslab` block
   (without `sniffing`). If only some versions of the app are new enough, make a
   separate rule for them by User-Agent.
4. **XKeen** takes no template: add `&outbounds=flat` to the address on the
   router when its xray needs it.

## Checking away from the production host

`--check` builds an image and reads the production database, which loads the
host. Two ways around it, neither changes what `--run` does.

**a) A ready image.** Build the image of this fork on another machine, move it
to the panel host and tell the script to use it. `--check` then builds nothing
(`--run` still builds the stack's backend and frontend images itself, before
the stop):

```bash
# on the build machine, in a checkout of this fork
docker build -f apps/panel-backend/Dockerfile -t iceslab-backend:fork-migration .
docker save iceslab-backend:fork-migration | ssh a2 docker load
# on the panel host
ICESLAB_MIGRATE_IMAGE=iceslab-backend:fork-migration scripts/ops/migrate-from-fork.sh --check --panel-dir /opt/iceslab
```

`ICESLAB_MIGRATE_IMAGE` is the one switch of this kind in the script's
environment: a ready image of this fork for the migration step, in place of the
build (the local stand and the self-test use it too). Use an image of the same
commit you will `--run` from.

**b) A copy.** Take a backup of the production panel (`iceslab-backup.sh`), set
the old fork (`040410ac`) up on a laptop or a VM, restore the backup there
(`iceslab-restore.sh`), clone this fork beside it, and run
`scripts/ops/migrate-from-fork.sh --check --panel-dir <the copy>` there. Even
`--run` can be rehearsed on the copy, which also measures the downtime without
touching production (the copy's hardware sets the figure, not production's).

## Rollback

```bash
cd /opt/iceslab-new
scripts/ops/migrate-from-fork.sh --rollback --panel-dir /opt/iceslab
```

The database named `<db>_pre_fork` is put back, the migrated one is kept as
`<db>_migrated_<time>`, `origin` and the commit of the old checkout return, the
images tagged `:pre-fork` start. What changed in the panel after the move is
lost. Run `--run` again later if you wish. Rolling back an ordinary upgrade of this fork afterwards is in [rollback.md](rollback.md). The old database and images are kept
until you delete them; do so only when you are sure.

## Reading the findings of the pre-check

`blocking` stops `--run`:

| code | meaning | way out |
|---|---|---|
| `not-old-fork-commit` | the journal is not the 65 migrations of `040410ac` | update the old fork to `040410ac` |
| `journal-unfinished` | a migration is failed or rolled back | resolve it in the old fork |
| `already-migrated` | the database holds migrations of this fork | nothing to do |
| `schema-drift` | the schema differs from the old fork's (by hand?) | undo the change or ask |
| `link-protocol-unknown` | a cascade `link_protocol` this fork cannot read | fix the cell in the old panel |
| `cascade-link-no-port` | a cascade link has no port | rebuild the link |
| `binding-transport-unknown` | a binding of a profile with an unknown protocol | remove or fix it |
| `wg-key-repeated` | a WireGuard public key held twice | revoke / re-issue |
| `dead-table-not-empty` | `inbounds` / `group_inbounds` has rows | see what they are, empty the table |
| `lossy-profiles` | profiles with fields this fork dropped | re-issue, or `--accept-loss` |
| `jwt-secret-missing` | no `JWT_SECRET` | it must be in `.env.production` |

`warnings` and `info` do not stop it; read them. `stored-content-unreadable`
names rows the new panel's schemas would refuse.

## Not covered

Real operator data was not available: the move was tried on a synthetic
installation filled through the old panel's API. Manual changes of the database
beyond what the pre-check compares, unusual JSON values, very large history
tables (copy time, table rewrites) and the `remnawave-minishop` store are not
verified. The state before the move is in the backup, the old database and the
old images: keep them until the new panel has served for a while.
