// supabase/functions/fiat-status/handler.ts
import { readFacadeStatus } from '../_shared/vendor/fiat/facade.ts';
import type { OnrampEnv } from '../_shared/vendor/fiat/onramp.ts';
import type { PaymasterEnv } from '../_shared/vendor/fiat/paymaster.ts';
import { json } from '../_shared/http.ts';

export type FiatStatusEnv = OnrampEnv & PaymasterEnv;

export function handleFiatStatus(request: Request, env: FiatStatusEnv): Response {
	if (request.method === 'OPTIONS') return json({ status: 'ok' });
	if (request.method !== 'GET' && request.method !== 'POST') {
		return json({ status: 'method_not_allowed' }, 405);
	}
	return json(readFacadeStatus(env));
}
