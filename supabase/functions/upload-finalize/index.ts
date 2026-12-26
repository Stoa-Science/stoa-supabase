// supabase/functions/upload-finalize/index.ts
// Verifies the uploaded blob in S3/R2, marks object_blobs and lfs_objects
// verified via service_role, records a cumulative web revision when
// commit_hash is omitted, and publishes the published_artifacts rows.

import { createDefaultUploadFinalizeHandler } from './handler.ts';

Deno.serve(createDefaultUploadFinalizeHandler());
