// supabase/functions/fiat-status/index.ts
import { readFacadeStatus } from '../_shared/vendor/fiat/facade.ts';
import { envValue, json } from '../_shared/http.ts';

Deno.serve((request) => {
	if (request.method === 'OPTIONS') return json({ status: 'ok' });
	if (request.method !== 'GET' && request.method !== 'POST') {
		return json({ status: 'method_not_allowed' }, 405);
	}
	return json(
		readFacadeStatus({
			ONRAMP_PROVIDER: envValue('ONRAMP_PROVIDER') ?? '',
			ONRAMP_API_KEY: envValue('ONRAMP_API_KEY') ?? '',
			ONRAMP_API_URL: envValue('ONRAMP_API_URL') ?? '',
			ONRAMP_NETWORK: envValue('ONRAMP_NETWORK') ?? '',
			ONRAMP_SUCCESS_URL: envValue('ONRAMP_SUCCESS_URL') ?? '',
			ONRAMP_CANCEL_URL: envValue('ONRAMP_CANCEL_URL') ?? '',
			PAYMASTER_URL: envValue('PAYMASTER_URL') ?? '',
			PAYMASTER_POLICY_ID: envValue('PAYMASTER_POLICY_ID') ?? '',
			PAYMASTER_CHAIN_ID: envValue('PAYMASTER_CHAIN_ID') ?? '',
			PAYMASTER_ENTRY_POINT: envValue('PAYMASTER_ENTRY_POINT') ?? ''
		})
	);
});
