-- 22.4: automatic rollout of a geo set inside a time window.
ALTER TABLE "geo_sets" ADD COLUMN "auto_rollout" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "geo_sets" ADD COLUMN "auto_rollout_window" VARCHAR(11);
ALTER TABLE "geo_sets" ADD COLUMN "auto_rollout_notified" VARCHAR(64);
