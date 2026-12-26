// supabase/functions/osf-poll/index.ts
import { adminClient } from '../_shared/admin.ts';
import { envValue } from '../_shared/http.ts';
import {
	handleOsfPoll,
	type OsfPollProjectRow,
	type OsfPollStore,
	type RecordOsfHeartbeatResult
} from './handler.ts';

function createSupabaseStore(): OsfPollStore {
	return {
		async listLinkedProjects(limit) {
			const admin = adminClient();
			const { data, error } = await admin
				.from('projects')
				.select('id, osf_node_id, status, last_verified_at')
				.in('status', ['active', 'paused'])
				.not('osf_node_id', 'is', null)
				.order('last_verified_at', { ascending: true })
				.limit(limit);
			if (error || !data) return { ok: false };
			return { ok: true, projects: data as OsfPollProjectRow[] };
		},
		async recordOsfHeartbeat(input) {
			const admin = adminClient();
			const { data, error } = await admin.rpc('record_osf_heartbeat', {
				target_node: input.nodeId,
				target_summary: input.summary,
				target_signature: input.signature,
				target_nonce: input.nonce,
				target_delivery: input.deliveryId
			});
			if (error) return { ok: false };
			return { ok: true, data: (data as RecordOsfHeartbeatResult | null) ?? null };
		}
	};
}

Deno.serve((req) =>
	handleOsfPoll(req, {
		dispatchSecret: envValue('HEARTBEAT_DISPATCH_SECRET'),
		signingSecret: envValue('HEARTBEAT_SIGNING_SECRET'),
		apiBase: envValue('OSF_API_URL') ?? 'https://api.osf.io/v2',
		store: createSupabaseStore()
	})
);
