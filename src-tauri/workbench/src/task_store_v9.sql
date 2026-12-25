-- A late local worker return is evidence on the existing claimed operation.
-- It never has a delivery artifact reference or a task event.
ALTER TABLE local_dispatch ADD COLUMN late_sha BLOB;
ALTER TABLE local_dispatch ADD COLUMN late_bytes INTEGER;
ALTER TABLE local_dispatch ADD COLUMN late_at_ms INTEGER CHECK (
    (late_at_ms IS NULL AND late_sha IS NULL AND late_bytes IS NULL)
    OR (late_at_ms IS NOT NULL AND late_at_ms BETWEEN 0 AND 8640000000000000 AND phase='claimed'
        AND ((late_sha IS NULL AND late_bytes IS NULL) OR
             (late_sha IS NOT NULL AND late_bytes IS NOT NULL AND length(late_sha)=32 AND late_bytes>0)))
);
