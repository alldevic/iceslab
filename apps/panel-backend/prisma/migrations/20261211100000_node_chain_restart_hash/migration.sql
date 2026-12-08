-- 24.3: the chain block's restart fingerprint (without `failover` and `rollbackSec`)
-- and the features the agent reported. Additive; NULL / empty until the next push / poll.
ALTER TABLE "nodes" ADD COLUMN "chain_sent_restart_hash" VARCHAR(64),
ADD COLUMN "agent_features" TEXT[] DEFAULT ARRAY[]::TEXT[];
