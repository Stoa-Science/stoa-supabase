// supabase/functions/osf-webhook/index.ts
import { adminClient } from '../_shared/admin.ts';
import { envValue } from '../_shared/http.ts';
import { handleOsfWebhook } from './handler.ts';

Deno.serve((req) =>
	handleOsfWebhook(req, {
		webhookSecret: envValue('OSF_WEBHOOK_SECRET'),
		signingSecret: envValue('HEARTBEAT_SIGNING_SECRET'),
		async findProjectByOsfNode(nodeId) {
			const admin = adminClient();
			const { data, error } = await admin
				.from('projects')
				.select('id')
				.eq('osf_node_id', nodeId)
				.maybeSingle();
			if (error) return { ok: false };
			return { ok: true, projectId: data ? String(data.id) : null };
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
			return { ok: true, data };
		}
	})
);
