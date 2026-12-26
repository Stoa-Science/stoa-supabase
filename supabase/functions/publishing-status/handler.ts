// supabase/functions/publishing-status/handler.ts
import { json } from '../_shared/http.ts';
import type { PublishingRuntime } from '../_shared/publishing.ts';

export function handlePublishingStatus(request: Request, runtime: PublishingRuntime): Response {
	if (request.method === 'OPTIONS') return json({ status: 'ok' });
	if (request.method !== 'GET' && request.method !== 'POST') {
		return json({ status: 'method_not_allowed' }, 405);
	}
	return json(runtime.status);
}
