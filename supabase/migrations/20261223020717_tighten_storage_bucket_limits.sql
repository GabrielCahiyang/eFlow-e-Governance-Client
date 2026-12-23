-- Align oversized evidence storage buckets with the 10 MB per-file Free-tier budget
-- so a single large upload cannot consume 2.5%–5% of the 1 GB storage quota.

UPDATE storage.buckets
SET file_size_limit = 10485760
WHERE id IN ('task-attachments', 'm7-work-evidence')
  AND (file_size_limit IS NULL OR file_size_limit > 10485760);
