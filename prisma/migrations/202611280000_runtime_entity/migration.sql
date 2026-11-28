-- One row per element of the collections that grow with history. The server moves them out of
-- the RuntimeState document at its first start (one transaction) and keeps that document as a
-- mirror for earlier releases. Expansion-only: nothing existing changes.
CREATE TABLE IF NOT EXISTS "RuntimeEntity" (
    "collection" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "ord" DOUBLE PRECISION NOT NULL,
    "value" JSONB NOT NULL,

    CONSTRAINT "RuntimeEntity_pkey" PRIMARY KEY ("collection","id")
);

CREATE INDEX IF NOT EXISTS "RuntimeEntity_collection_ord_idx" ON "RuntimeEntity"("collection", "ord");
