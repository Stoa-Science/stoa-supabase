// supabase/functions/content-report/index.ts
// Staging-switched abuse and concern report intake. Inserts through the
// caller-scoped Supabase client so Postgres RLS, rate limiting, and dedup
// remain the single source of truth.

import { requireUserClient } from '../_shared/admin.ts';
import { readPublishingRuntime } from '../_shared/publishing.ts';
import { handleContentReport } from './handler.ts';

Deno.serve((request) =>
	handleContentReport(request, {
		runtime: readPublishingRuntime(),
		requireUser: async (req) => {
			const caller = await requireUserClient(req);
			if (!caller) return null;
			return {
				insertReport: async (row) => {
					const { data, error } = await caller.client
						.from('content_reports')
						.insert(row)
						.select('id, project_id, artifact_id, reporter_id, category, body, status, created_at')
						.single();
					return { data, error };
				}
			};
		}
	})
);
