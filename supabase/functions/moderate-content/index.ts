// supabase/functions/moderate-content/index.ts
// Staging-switched moderator/admin action endpoint. Delegates atomically to
// public.apply_moderation_action under the caller's session so Postgres enforces
// staff role checks and writes the append-only moderation_actions audit row.

import { requireUserClient } from '../_shared/admin.ts';
import { readPublishingRuntime } from '../_shared/publishing.ts';
import { handleModerateContent } from './handler.ts';

Deno.serve((request) =>
	handleModerateContent(request, {
		runtime: readPublishingRuntime(),
		requireUser: async (req) => {
			const caller = await requireUserClient(req);
			if (!caller) return null;
			return {
				applyModerationAction: async (params) => {
					const { data, error } = await caller.client.rpc('apply_moderation_action', params);
					return { data, error };
				}
			};
		}
	})
);
