// supabase/functions/publishing-status/index.ts
// Quiet-when-unset capability probe for R2/S3 publishing and moderation.
// Never returns bucket names, endpoints, regions, or credentials.

import { json } from '../_shared/http.ts';
import { readPublishingRuntime } from '../_shared/publishing.ts';

Deno.serve((request) => {
	if (request.method === 'OPTIONS') return json({ status: 'ok' });
	if (request.method !== 'GET' && request.method !== 'POST') {
		return json({ status: 'method_not_allowed' }, 405);
	}
	return json(readPublishingRuntime().status);
});
