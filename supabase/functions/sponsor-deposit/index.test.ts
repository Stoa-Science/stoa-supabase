// supabase/functions/sponsor-deposit/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { ENTRY_POINT_V06, ENTRY_POINT_V07 } from '../_shared/vendor/fiat/paymaster.ts';
import { handleSponsorDeposit } from './handler.ts';

const RELAYER_SECRET = 'relayer-test-secret-0123456789abcdef';
const CDP_SEPOLIA_URL = 'https://api.developer.coinbase.com/rpc/v1/base-sepolia/test-client-key';
const SAMPLE_USER_OP = {
	sender: '0xF7DCa789B08Ed2F7995D9bC22c500A8CA715D0A8',
	nonce: '0x1',
	initCode: '0x',
	callData: '0xb61d27f6'
};
const VALID_V06_DATA = `0x709a4bae3db73a8e717aefca13e88512f738b27f${'00'.repeat(16)}`;

Deno.test('sponsor-deposit enforces relayer secret and HTTP methods', async () => {
	const options = await handleSponsorDeposit(new Request('https://fn.test', { method: 'OPTIONS' }), {
		relayerSecret: null,
		paymasterEnv: {}
	});
	assertEquals(options.status, 200);

	const get = await handleSponsorDeposit(new Request('https://fn.test', { method: 'GET' }), {
		relayerSecret: RELAYER_SECRET,
		paymasterEnv: {}
	});
	assertEquals(get.status, 405);

	const missingSecret = await handleSponsorDeposit(
		new Request('https://fn.test', { method: 'POST', body: JSON.stringify(SAMPLE_USER_OP) }),
		{ relayerSecret: null, paymasterEnv: { PAYMASTER_URL: CDP_SEPOLIA_URL } }
	);
	assertEquals(missingSecret.status, 503);
	assertEquals(await missingSecret.json(), { status: 'not_set_up' });

	const wrongSecret = await handleSponsorDeposit(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-relayer': 'wrong-secret' },
			body: JSON.stringify(SAMPLE_USER_OP)
		}),
		{ relayerSecret: RELAYER_SECRET, paymasterEnv: { PAYMASTER_URL: CDP_SEPOLIA_URL } }
	);
	assertEquals(wrongSecret.status, 401);
	assertEquals(await wrongSecret.json(), { status: 'not_allowed' });
});

Deno.test('sponsor-deposit refuses mainnet chain IDs and mainnet CDP URLs without calling fetch', async () => {
	let calls = 0;
	const fetchImpl: typeof fetch = async () => {
		calls += 1;
		return new Response('{}', { status: 200 });
	};

	const baseMainnetChain = await handleSponsorDeposit(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-relayer': RELAYER_SECRET },
			body: JSON.stringify(SAMPLE_USER_OP)
		}),
		{
			relayerSecret: RELAYER_SECRET,
			paymasterEnv: { PAYMASTER_URL: CDP_SEPOLIA_URL, PAYMASTER_CHAIN_ID: '8453' },
			fetchImpl
		}
	);
	assertEquals(baseMainnetChain.status, 400);
	assertEquals(await baseMainnetChain.json(), { status: 'refused' });

	const cdpMainnetUrl = await handleSponsorDeposit(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-relayer': RELAYER_SECRET },
			body: JSON.stringify(SAMPLE_USER_OP)
		}),
		{
			relayerSecret: RELAYER_SECRET,
			paymasterEnv: {
				PAYMASTER_URL: 'https://api.developer.coinbase.com/rpc/v1/base/secret-key',
				PAYMASTER_CHAIN_ID: '84532'
			},
			fetchImpl
		}
	);
	assertEquals(cdpMainnetUrl.status, 400);
	assertEquals(await cdpMainnetUrl.json(), { status: 'refused' });
	assertEquals(calls, 0);
});

Deno.test('sponsor-deposit sends ERC-7677 4-param CDP Base Sepolia requests and supports stub and v0.7 modes', async () => {
	const seen: { body: Record<string, unknown>; redirect: RequestRedirect | undefined }[] = [];
	const fetchImpl: typeof fetch = async (_url, init) => {
		seen.push({
			body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
			redirect: init?.redirect
		});
		const params = (seen[seen.length - 1]?.body.params ?? []) as unknown[];
		if (params[1] === ENTRY_POINT_V07) {
			return new Response(
				JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					result: {
						paymaster: '0x709a4bae3db73a8e717aefca13e88512f738b27f',
						paymasterData: '0x1234',
						paymasterVerificationGasLimit: '0x5000',
						paymasterPostOpGasLimit: '0x1000'
					}
				}),
				{ status: 200 }
			);
		}
		return new Response(
			JSON.stringify({ jsonrpc: '2.0', id: 1, result: { paymasterAndData: VALID_V06_DATA } }),
			{ status: 200 }
		);
	};

	// Default chain (empty string -> 84532), no policyId -> context {} (Coinbase Base Paymaster format)
	const finalRes = await handleSponsorDeposit(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-relayer': RELAYER_SECRET },
			body: JSON.stringify(SAMPLE_USER_OP)
		}),
		{
			relayerSecret: RELAYER_SECRET,
			paymasterEnv: { PAYMASTER_URL: CDP_SEPOLIA_URL, PAYMASTER_CHAIN_ID: '' },
			fetchImpl
		}
	);
	assertEquals(finalRes.status, 200);
	assertEquals(await finalRes.json(), {
		status: 'ready',
		mode: 'final',
		entryPoint: ENTRY_POINT_V06,
		entryPointVersion: '0.6',
		paymasterAndData: VALID_V06_DATA
	});
	assertEquals(seen[0]?.redirect, 'error');
	assertEquals(seen[0]?.body.method, 'pm_getPaymasterData');
	assertEquals(seen[0]?.body.params, [SAMPLE_USER_OP, ENTRY_POINT_V06, '0x14a34', {}]);

	// Explicit stub mode for gas estimation
	const stubRes = await handleSponsorDeposit(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-relayer': RELAYER_SECRET },
			body: JSON.stringify({ userOp: SAMPLE_USER_OP, mode: 'stub' })
		}),
		{
			relayerSecret: RELAYER_SECRET,
			paymasterEnv: { PAYMASTER_URL: CDP_SEPOLIA_URL, PAYMASTER_CHAIN_ID: '84532' },
			fetchImpl
		}
	);
	assertEquals(stubRes.status, 200);
	const stubJson = (await stubRes.json()) as { mode?: string };
	assertEquals(stubJson.mode, 'stub');
	assertEquals(seen[1]?.body.method, 'pm_getPaymasterStubData');

	// EntryPoint v0.7 unpacked paymaster fields
	const v07Res = await handleSponsorDeposit(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-relayer': RELAYER_SECRET },
			body: JSON.stringify({ userOp: SAMPLE_USER_OP, mode: 'final' })
		}),
		{
			relayerSecret: RELAYER_SECRET,
			paymasterEnv: {
				PAYMASTER_URL: CDP_SEPOLIA_URL,
				PAYMASTER_ENTRY_POINT: ENTRY_POINT_V07,
				PAYMASTER_POLICY_ID: 'pol-123'
			},
			fetchImpl
		}
	);
	assertEquals(v07Res.status, 200);
	assertEquals(await v07Res.json(), {
		status: 'ready',
		mode: 'final',
		entryPoint: ENTRY_POINT_V07,
		entryPointVersion: '0.7',
		paymaster: '0x709a4bae3db73a8e717aefca13e88512f738b27f',
		paymasterData: '0x1234',
		paymasterVerificationGasLimit: '0x5000',
		paymasterPostOpGasLimit: '0x1000'
	});
	assertEquals(seen[2]?.body.params, [
		SAMPLE_USER_OP,
		ENTRY_POINT_V07,
		'0x14a34',
		{ policyId: 'pol-123' }
	]);
});

Deno.test('sponsor-deposit rejects malformed userOps and hides upstream JSON-RPC errors', async () => {
	const badUserOp = await handleSponsorDeposit(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-relayer': RELAYER_SECRET },
			body: JSON.stringify({ sender: 'not-an-address' })
		}),
		{
			relayerSecret: RELAYER_SECRET,
			paymasterEnv: { PAYMASTER_URL: CDP_SEPOLIA_URL }
		}
	);
	assertEquals(badUserOp.status, 400);
	assertEquals(await badUserOp.json(), { status: 'invalid_payload' });

	const rpcError = await handleSponsorDeposit(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-relayer': RELAYER_SECRET },
			body: JSON.stringify(SAMPLE_USER_OP)
		}),
		{
			relayerSecret: RELAYER_SECRET,
			paymasterEnv: { PAYMASTER_URL: CDP_SEPOLIA_URL },
			fetchImpl: async () =>
				new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 1,
						error: { code: -32002, message: 'internal secret detail' }
					}),
					{ status: 200 }
				)
		}
	);
	assertEquals(rpcError.status, 502);
	assertEquals(await rpcError.json(), { status: 'unavailable' });
});
