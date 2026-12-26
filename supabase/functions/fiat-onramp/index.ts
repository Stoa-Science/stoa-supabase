// supabase/functions/fiat-onramp/index.ts
import { requireUserId, supabaseRestConfig } from '../_shared/admin.ts';
import { envValue } from '../_shared/http.ts';
import { handleFiatOnramp } from './handler.ts';

Deno.serve((request) =>
	handleFiatOnramp(request, {
		rest: supabaseRestConfig(),
		onrampEnv: {
			ONRAMP_PROVIDER: envValue('ONRAMP_PROVIDER') ?? '',
			ONRAMP_API_KEY: envValue('ONRAMP_API_KEY') ?? '',
			ONRAMP_API_URL: envValue('ONRAMP_API_URL') ?? '',
			ONRAMP_NETWORK: envValue('ONRAMP_NETWORK') ?? '',
			ONRAMP_SUCCESS_URL: envValue('ONRAMP_SUCCESS_URL') ?? '',
			ONRAMP_CANCEL_URL: envValue('ONRAMP_CANCEL_URL') ?? ''
		},
		requireUserId
	})
);
