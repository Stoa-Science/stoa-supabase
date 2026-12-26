// supabase/functions/stripe-payout/index.ts
import { serviceKey } from '../_shared/admin.ts';
import { envValue } from '../_shared/http.ts';
import { handleStripePayoutWebhook } from './handler.ts';

Deno.serve((request) => {
	const url = envValue('SUPABASE_URL');
	const key = serviceKey();
	return handleStripePayoutWebhook(request, {
		rest: url && key ? { url, serviceKey: key } : null,
		webhookSecret: envValue('STRIPE_WEBHOOK_SECRET')
	});
});
