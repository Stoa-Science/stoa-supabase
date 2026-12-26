// supabase/functions/stripe-connect/index.ts
import { requireUserId, serviceKey } from '../_shared/admin.ts';
import { envValue } from '../_shared/http.ts';
import { handleStripeConnect } from './handler.ts';

Deno.serve((request) => {
	const url = envValue('SUPABASE_URL');
	const key = serviceKey();
	return handleStripeConnect(request, {
		rest: url && key ? { url, serviceKey: key } : null,
		connectEnv: {
			STRIPE_CONNECT_API_KEY: envValue('STRIPE_CONNECT_API_KEY') ?? '',
			STRIPE_CONNECT_API_URL: envValue('STRIPE_CONNECT_API_URL') ?? '',
			ONRAMP_PROVIDER: envValue('ONRAMP_PROVIDER') ?? '',
			ONRAMP_API_KEY: envValue('ONRAMP_API_KEY') ?? '',
			PUBLIC_PORCH_URL: envValue('PUBLIC_PORCH_URL') ?? ''
		},
		requireUserId
	});
});
