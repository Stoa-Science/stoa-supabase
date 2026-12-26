// supabase/functions/stripe-checkout-webhook/index.ts
import { serviceKey } from '../_shared/admin.ts';
import { envValue } from '../_shared/http.ts';
import { handleStripeCheckoutWebhook } from './handler.ts';

Deno.serve((request) => {
	const url = envValue('SUPABASE_URL');
	const key = serviceKey();
	return handleStripeCheckoutWebhook(request, {
		rest: url && key ? { url, serviceKey: key } : null,
		webhookSecret: envValue('STRIPE_CHECKOUT_WEBHOOK_SECRET')
	});
});
