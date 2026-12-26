// supabase/functions/heartbeat-dispatch/index.ts
import { adminClient, requireUserId } from '../_shared/admin.ts';
import { envValue } from '../_shared/http.ts';
import { resolveMailTransport } from '../_shared/mail.ts';
import {
	handleHeartbeatDispatch,
	type HeartbeatDispatchStore,
	type ProjectRow
} from './handler.ts';

function positiveNumber(value: string | null, fallback: number): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
	return parsed;
}

function createSupabaseStore(): HeartbeatDispatchStore {
	return {
		async getProject(projectId) {
			const admin = adminClient();
			const { data, error } = await admin
				.from('projects')
				.select('id, title, owner_id, status')
				.eq('id', projectId)
				.maybeSingle();
			if (error) return { ok: false };
			return { ok: true, project: (data as ProjectRow | null) ?? null };
		},
		async listDueProjects(cutoffIso, limit) {
			const admin = adminClient();
			const { data, error } = await admin
				.from('projects')
				.select('id, title, owner_id, status')
				.in('status', ['active', 'paused'])
				.lt('last_verified_at', cutoffIso)
				.order('last_verified_at', { ascending: true })
				.limit(limit);
			if (error || !data) return { ok: false };
			return { ok: true, projects: data as ProjectRow[] };
		},
		async listProjectIdsWithPendingEmail(projectIds, nowIso) {
			if (projectIds.length === 0) return { ok: true, projectIds: new Set<string>() };
			const admin = adminClient();
			const { data, error } = await admin
				.from('activity_heartbeats')
				.select('project_id')
				.in('project_id', projectIds)
				.eq('source', 'email')
				.eq('state', 'pending')
				.gt('expires_at', nowIso);
			if (error || !data) return { ok: false };
			const pending = new Set<string>();
			for (const row of data as { project_id: string }[]) {
				pending.add(row.project_id);
			}
			return { ok: true, projectIds: pending };
		},
		async getOwnerEmail(ownerId) {
			const admin = adminClient();
			const owner = await admin.auth.admin.getUserById(ownerId);
			if (owner.error || !owner.data.user?.email) return null;
			return owner.data.user.email;
		},
		async insertPendingHeartbeat(row) {
			const admin = adminClient();
			const { data, error } = await admin
				.from('activity_heartbeats')
				.insert(row)
				.select('id')
				.single();
			if (error || !data) return null;
			return { id: String(data.id) };
		},
		async supersedeOtherPendingHeartbeats(projectId, keepId, nowIso) {
			const admin = adminClient();
			const { error } = await admin
				.from('activity_heartbeats')
				.update({ state: 'superseded', consumed_at: nowIso })
				.eq('project_id', projectId)
				.eq('source', 'email')
				.eq('state', 'pending')
				.neq('id', keepId);
			if (error) console.error('could not supersede older pending heartbeat');
		},
		async deleteHeartbeat(id) {
			const admin = adminClient();
			await admin.from('activity_heartbeats').delete().eq('id', id);
		}
	};
}

Deno.serve((req) =>
	handleHeartbeatDispatch(req, {
		dispatchSecret: envValue('HEARTBEAT_DISPATCH_SECRET'),
		signingSecret: envValue('HEARTBEAT_SIGNING_SECRET'),
		mailTransport: resolveMailTransport(envValue),
		porchUrl: envValue('PUBLIC_PORCH_URL') ?? 'http://127.0.0.1:5173',
		intervalDays: positiveNumber(envValue('HEARTBEAT_INTERVAL_DAYS'), 30),
		tokenTtlHours: positiveNumber(envValue('HEARTBEAT_TOKEN_TTL_HOURS'), 168),
		requireUserId,
		store: createSupabaseStore()
	})
);
