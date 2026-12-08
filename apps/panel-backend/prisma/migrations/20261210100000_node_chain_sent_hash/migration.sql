-- 23.5: the fingerprint of the chain block last sent to a node. Additive and
-- NULL until the node's next push, so a save before that compares with a render.
ALTER TABLE "nodes" ADD COLUMN "chain_sent_hash" VARCHAR(64);
