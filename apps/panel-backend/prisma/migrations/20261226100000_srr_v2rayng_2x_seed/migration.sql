-- v2rayNG 2.x gets the xray-json array on a new panel (m31.3).
--
-- v2rayNG 2.0.0 ships core 26.1.13, which reads the flat form of the outbounds,
-- and splits a JSON array into named servers, so the client-side routing reaches
-- it (the plain links of 13.4 carry none). It hands its SOCKS inbound IP
-- addresses, so the template sniffs, or no domain rule would match. The body is
-- V2RAYNG_TEMPLATE_BODY of templates.defaults.ts; a test keeps the two equal.
--
-- Data only, and only on an empty panel (no admin and no user): on a running one
-- the operator's clients keep what they are served today. 48 is ahead of the
-- `v2rayNG` rule (49), which stays for 1.x.
INSERT INTO "subscription_templates"
  ("id", "type", "name", "body", "updated_at")
SELECT gen_random_uuid(), 'xray-json-array', 'v2rayNG', $body${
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
$body$, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "admin_users") AND NOT EXISTS (SELECT 1 FROM "users")
ON CONFLICT ("type", "name") DO NOTHING;

INSERT INTO "subscription_response_rules"
  ("id", "name", "ua_pattern", "format", "template_name", "priority", "updated_at")
SELECT gen_random_uuid(), 'v2rayNG 2.x', 'v2rayNG/([2-9]|[1-9][0-9]+)\.', 'xrayjson-array', 'v2rayNG', 48, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "admin_users") AND NOT EXISTS (SELECT 1 FROM "users")
ON CONFLICT ("name") DO NOTHING;

-- ROLLBACK (by hand):
--   DELETE FROM "subscription_response_rules" WHERE "name" = 'v2rayNG 2.x' AND "priority" = 48;
--   DELETE FROM "subscription_templates" WHERE "type" = 'xray-json-array' AND "name" = 'v2rayNG';
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261226100000_srr_v2rayng_2x_seed';
