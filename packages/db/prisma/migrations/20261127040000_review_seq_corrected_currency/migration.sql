-- AlterTable
ALTER TABLE "reviews" ADD COLUMN "corrected_currency" TEXT,
ADD COLUMN "seq" BIGSERIAL NOT NULL;

-- Index: latest review per value is ordered by seq, not created_at
DROP INDEX "reviews_value_id_created_at_idx";
CREATE INDEX "reviews_value_id_seq_idx" ON "reviews"("value_id", "seq");
