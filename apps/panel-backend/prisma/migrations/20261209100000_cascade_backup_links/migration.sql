-- 23.3: backup links of a cascade step. Additive: a column on the positions and
-- directions (NULL = no backup) and one table, empty until an operator adds one.
ALTER TABLE "cascade_positions" ADD COLUMN "backup_links" JSONB;
ALTER TABLE "cascade_directions" ADD COLUMN "backup_links" JSONB;

CREATE TABLE "cascade_backup_links" (
    "id" UUID NOT NULL,
    "cascade_id" UUID NOT NULL,
    "from_node_id" UUID NOT NULL,
    "to_node_id" UUID NOT NULL,
    "direction_tag" INTEGER NOT NULL,
    "rank" INTEGER NOT NULL,
    "protocol" VARCHAR(32) NOT NULL,
    "config" JSONB NOT NULL,
    "port" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cascade_backup_links_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "cascade_backup_links_from_node_id_idx" ON "cascade_backup_links"("from_node_id");
CREATE INDEX "cascade_backup_links_to_node_id_port_idx" ON "cascade_backup_links"("to_node_id", "port");
CREATE UNIQUE INDEX "cascade_backup_links_cascade_id_from_node_id_to_node_id_dir_key" ON "cascade_backup_links"("cascade_id", "from_node_id", "to_node_id", "direction_tag", "rank");

ALTER TABLE "cascade_backup_links" ADD CONSTRAINT "cascade_backup_links_cascade_id_fkey" FOREIGN KEY ("cascade_id") REFERENCES "cascades"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "cascade_backup_links" ADD CONSTRAINT "cascade_backup_links_from_node_id_fkey" FOREIGN KEY ("from_node_id") REFERENCES "nodes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cascade_backup_links" ADD CONSTRAINT "cascade_backup_links_to_node_id_fkey" FOREIGN KEY ("to_node_id") REFERENCES "nodes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
