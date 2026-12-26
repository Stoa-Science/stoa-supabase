// supabase/functions/heartbeat-confirm/index.ts
import { adminClient } from '../_shared/admin.ts';
import { envValue } from '../_shared/http.ts';
import { handleHeartbeatConfirm } from './handler.ts';

Deno.serve((req) =>
	handleHeartbeatConfirm(req, {
		signingSecret: envValue('HEARTBEAT_SIGNING_SECRET'),
		async consumeToken({ tokenHash, nonce, projectId, choice }) {
			const admin = adminClient();
			const { data, error } = await admin.rpc('consume_heartbeat_token', {
				target_hash: tokenHash,
				target_nonce: nonce,
				target_project: projectId,
				choice
			});
			if (error) return { ok: false };
			return { ok: true, data };
		}
	})
);
