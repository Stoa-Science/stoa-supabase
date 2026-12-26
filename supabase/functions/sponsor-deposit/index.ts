// supabase/functions/sponsor-deposit/index.ts
import { envValue } from '../_shared/http.ts';
import { handleSponsorDeposit } from './handler.ts';

Deno.serve((request) =>
	handleSponsorDeposit(request, {
		relayerSecret: envValue('RELAYER_SECRET'),
		paymasterEnv: {
			PAYMASTER_URL: envValue('PAYMASTER_URL') ?? '',
			PAYMASTER_POLICY_ID: envValue('PAYMASTER_POLICY_ID') ?? '',
			PAYMASTER_CHAIN_ID: envValue('PAYMASTER_CHAIN_ID') ?? '',
			PAYMASTER_ENTRY_POINT: envValue('PAYMASTER_ENTRY_POINT') ?? ''
		}
	})
);
