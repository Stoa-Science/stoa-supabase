// supabase/functions/publishing-status/index.ts
// Quiet-when-unset capability probe for R2/S3 publishing and moderation.
// Never returns bucket names, endpoints, regions, or credentials.

import { readPublishingRuntime } from '../_shared/publishing.ts';
import { handlePublishingStatus } from './handler.ts';

Deno.serve((request) => handlePublishingStatus(request, readPublishingRuntime()));
