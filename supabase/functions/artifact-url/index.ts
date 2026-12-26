// supabase/functions/artifact-url/index.ts
// Issues a short-lived SigV4 presigned GET URL for a published artifact after
// enforcing RLS visibility, project status, and takedown state. Accepts POST
// with optional Bearer Authorization header (never JWTs in query strings).

import { adminClient, optionalUserClient } from '../_shared/admin.ts';
import { readPublishingRuntime } from '../_shared/publishing.ts';
import { handleArtifactUrl } from './handler.ts';

Deno.serve((request) =>
	handleArtifactUrl(request, {
		runtime: readPublishingRuntime(),
		resolveCaller: async (req) => {
			const caller = await optionalUserClient(req);
			if (!caller) return null;
			return {
				userId: caller.userId,
				findArtifact: async (artifactId) => {
					const { data, error } = await caller.client
						.from('published_artifacts')
						.select('id, project_id, path, oid, size_bytes, takedown_state, takedown_notice')
						.eq('id', artifactId)
						.maybeSingle();
					return { data, error };
				}
			};
		},
		createAdmin: () => {
			const admin = adminClient();
			return {
				findProject: async (projectId) => {
					const { data, error } = await admin
						.from('projects')
						.select('id, owner_id, status')
						.eq('id', projectId)
						.maybeSingle();
					return { data, error };
				},
				findUserRole: async (userId) => {
					const { data, error } = await admin
						.from('users')
						.select('role')
						.eq('id', userId)
						.maybeSingle();
					return { data, error };
				},
				findBlob: async (oid) => {
					const { data, error } = await admin
						.from('object_blobs')
						.select('storage_key, verified')
						.eq('oid', oid)
						.maybeSingle();
					return { data, error };
				}
			};
		}
	})
);
