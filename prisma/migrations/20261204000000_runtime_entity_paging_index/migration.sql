-- Support ordered restart reads without changing the existing entity layout.
CREATE INDEX IF NOT EXISTS "RuntimeEntity_collection_ord_id_idx" ON "RuntimeEntity"("collection", "ord", "id");
