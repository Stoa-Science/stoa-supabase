// supabase/functions/upload-intent/index.ts
// Authenticates the project lead, checks upload size bounds, per-project quota,
// and global content-addressed deduplication, records an upload intent, and
// issues a short-lived SigV4 presigned PUT URL when the blob is new.

import { adminClient, requireUserId } from '../_shared/admin.ts';
import { readPublishingRuntime } from '../_shared/publishing.ts';
import { handleUploadIntent } from './handler.ts';

Deno.serve((request) =>
	handleUploadIntent(request, {
		runtime: readPublishingRuntime(),
		requireUserId,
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
				listProjectArtifacts: async (projectId) => {
					const { data, error } = await admin
						.from('published_artifacts')
						.select('oid, size_bytes')
						.eq('project_id', projectId);
					return { data, error };
				},
				listPendingUploads: async (projectId, nowIso) => {
					const { data, error } = await admin
						.from('uploads')
						.select('sha256, declared_size')
						.eq('project_id', projectId)
						.in('status', ['uploading', 'verifying'])
						.gt('expires_at', nowIso);
					return { data, error };
				},
				findObjectBlob: async (oid) => {
					const { data, error } = await admin
						.from('object_blobs')
						.select('oid, size_bytes, verified')
						.eq('oid', oid)
						.maybeSingle();
					return { data, error };
				},
				insertUpload: async (row) => {
					const { data, error } = await admin
						.from('uploads')
						.insert(row)
						.select('id, expires_at')
						.single();
					return { data, error };
				}
			};
		}
	})
);
