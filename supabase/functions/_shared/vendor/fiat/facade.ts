// Vendored copy of packages/fiat/src/facade.ts from Stoa-Science/stoa-shared (tag v0.1.0). Keep in sync with that source.
// packages/fiat/src/facade.ts

import { onrampConfigured, type OnrampEnv } from './onramp.ts';
import { paymasterConfigured, type PaymasterEnv } from './paymaster.ts';

export interface FacadeStatus {
	onramp: 'ready' | 'not_set_up';
	paymaster: 'ready' | 'not_set_up';
}

/** Public status for the porch. It never includes keys, URLs, or chain identifiers. */
export function readFacadeStatus(env: OnrampEnv & PaymasterEnv): FacadeStatus {
	return {
		onramp: onrampConfigured(env) ? 'ready' : 'not_set_up',
		paymaster: paymasterConfigured(env) ? 'ready' : 'not_set_up'
	};
}
