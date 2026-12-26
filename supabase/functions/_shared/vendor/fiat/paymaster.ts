// Vendored copy of packages/fiat/src/paymaster.ts from Stoa-Science/stoa-shared (tag v0.1.0). Keep in sync with that source.
// packages/fiat/src/paymaster.ts

import { isAllowedHttpEndpoint } from './onramp.ts';

export const ENTRY_POINT_V06 = '0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789';
export const ENTRY_POINT_V07 = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';

export type EntryPointVersion = '0.6' | '0.7';
export type SponsorMode = 'final' | 'stub';

export interface PaymasterEnv {
	PAYMASTER_URL?: string;
	PAYMASTER_POLICY_ID?: string;
	PAYMASTER_CHAIN_ID?: string;
	PAYMASTER_ENTRY_POINT?: string;
}

export interface SponsorOptions {
	mode?: SponsorMode;
	timeoutMs?: number;
}

export type SponsorResult =
	| { status: 'not_set_up' }
	| { status: 'refused' }
	| { status: 'invalid_payload' }
	| { status: 'unavailable' }
	| {
			status: 'ready';
			mode: SponsorMode;
			entryPoint: string;
			entryPointVersion: '0.6';
			paymasterAndData: string;
	  }
	| {
			status: 'ready';
			mode: SponsorMode;
			entryPoint: string;
			entryPointVersion: '0.7';
			paymaster: string;
			paymasterData: string;
			paymasterVerificationGasLimit?: string;
			paymasterPostOpGasLimit?: string;
	  };

/** Base mainnet (8453) and Ethereum mainnet (1) are refused. Default chain is Base Sepolia. */
const REFUSED_CHAIN_IDS = new Set([1, 8453]);

const ALLOWED_ENTRY_POINTS = new Map<string, { address: string; version: EntryPointVersion }>([
	[ENTRY_POINT_V06.toLowerCase(), { address: ENTRY_POINT_V06, version: '0.6' }],
	[ENTRY_POINT_V07.toLowerCase(), { address: ENTRY_POINT_V07, version: '0.7' }]
]);

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_BYTES_RE = /^0x([0-9a-fA-F]{2})*$/;
const HEX_QUANTITY_RE = /^0x[0-9a-fA-F]+$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DEFAULT_TIMEOUT_MS = 10_000;

export function paymasterChainId(env: PaymasterEnv): number | null {
	const raw = (env.PAYMASTER_CHAIN_ID ?? '').trim() || '84532';
	if (!/^\d+$/.test(raw)) return null;
	const chainId = Number(raw);
	if (!Number.isSafeInteger(chainId) || chainId <= 0) return null;
	return chainId;
}

export function paymasterEntryPoint(
	env: PaymasterEnv
): { address: string; version: EntryPointVersion } | null {
	const raw = (env.PAYMASTER_ENTRY_POINT ?? '').trim() || ENTRY_POINT_V06;
	return ALLOWED_ENTRY_POINTS.get(raw.toLowerCase()) ?? null;
}

/**
 * Defense-in-depth mainnet URL check. Blocks explicit mainnet host/path tokens and
 * Coinbase Developer Platform Base mainnet RPC paths (`/rpc/v1/base/...`).
 */
export function isRefusedPaymasterUrl(value: string): boolean {
	try {
		const url = new URL(value);
		const host = url.hostname.toLowerCase();
		const path = url.pathname.toLowerCase();
		if (/(^|[.-])(mainnet|base-mainnet|eth-mainnet)([.-]|$)/.test(host)) return true;
		if (/(^|\/)(mainnet|base-mainnet|eth-mainnet)(\/|$)/.test(path)) return true;
		if (/\/rpc\/v\d+\/base(\/|$)/.test(path)) return true;
		return false;
	} catch {
		return false;
	}
}

/**
 * True when a non-mainnet ERC-7677 paymaster is configured.
 * `PAYMASTER_POLICY_ID` is optional because Coinbase Base Paymaster binds policy to the endpoint URL.
 */
export function paymasterConfigured(env: PaymasterEnv): boolean {
	const chainId = paymasterChainId(env);
	if (chainId == null || REFUSED_CHAIN_IDS.has(chainId)) return false;
	const entryPoint = paymasterEntryPoint(env);
	if (!entryPoint) return false;
	const url = (env.PAYMASTER_URL ?? '').trim();
	return Boolean(url && isAllowedHttpEndpoint(url) && !isRefusedPaymasterUrl(url));
}

function isPlainSafeUserOp(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (FORBIDDEN_KEYS.has(key)) return false;
	}
	const sender = record.sender;
	if (typeof sender !== 'string' || !EVM_ADDRESS_RE.test(sender)) return false;
	if ('callData' in record && record.callData !== undefined) {
		if (typeof record.callData !== 'string' || !HEX_BYTES_RE.test(record.callData)) return false;
	}
	return true;
}

function optionalHexQuantity(value: unknown): string | undefined | null {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'string' || !HEX_QUANTITY_RE.test(value)) return null;
	return value;
}

/**
 * Ask an ERC-7677 paymaster to sponsor a user operation (`pm_getPaymasterData` or `pm_getPaymasterStubData`).
 * The paymaster URL stays on the server and is never returned in errors or status responses.
 */
export async function sponsorUserOperation(
	env: PaymasterEnv,
	userOp: Record<string, unknown>,
	fetchImpl: typeof fetch = fetch,
	options: SponsorOptions = {}
): Promise<SponsorResult> {
	const chainId = paymasterChainId(env);
	if (chainId == null) return { status: 'not_set_up' };
	if (REFUSED_CHAIN_IDS.has(chainId)) return { status: 'refused' };

	const url = (env.PAYMASTER_URL ?? '').trim();
	if (!url || !isAllowedHttpEndpoint(url)) return { status: 'not_set_up' };
	if (isRefusedPaymasterUrl(url)) return { status: 'refused' };

	const entryPoint = paymasterEntryPoint(env);
	if (!entryPoint) return { status: 'not_set_up' };

	if (!isPlainSafeUserOp(userOp)) return { status: 'invalid_payload' };

	const mode: SponsorMode = options.mode === 'stub' ? 'stub' : 'final';
	const method = mode === 'stub' ? 'pm_getPaymasterStubData' : 'pm_getPaymasterData';
	const policyId = (env.PAYMASTER_POLICY_ID ?? '').trim();
	const context: Record<string, string> = policyId ? { policyId } : {};

	const timeoutMs =
		typeof options.timeoutMs === 'number' && options.timeoutMs > 0
			? Math.min(options.timeoutMs, 30_000)
			: DEFAULT_TIMEOUT_MS;

	let response: Response;
	try {
		response = await fetchImpl(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			redirect: 'error',
			signal: AbortSignal.timeout(timeoutMs),
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method,
				params: [userOp, entryPoint.address, `0x${chainId.toString(16)}`, context]
			})
		});
	} catch {
		return { status: 'unavailable' };
	}

	if (!response.ok) return { status: 'unavailable' };
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return { status: 'unavailable' };
	}

	if (!body || typeof body !== 'object') return { status: 'unavailable' };
	const envelope = body as { error?: unknown; result?: unknown };
	if (envelope.error !== undefined && envelope.error !== null) return { status: 'unavailable' };
	if (!envelope.result || typeof envelope.result !== 'object') return { status: 'unavailable' };

	const result = envelope.result as Record<string, unknown>;
	if (entryPoint.version === '0.6') {
		const paymasterAndData = result.paymasterAndData;
		// EntryPoint v0.6 paymasterAndData must start with a 20-byte paymaster address (42+ hex chars, even length).
		if (
			typeof paymasterAndData !== 'string' ||
			paymasterAndData.length < 42 ||
			!HEX_BYTES_RE.test(paymasterAndData)
		) {
			return { status: 'unavailable' };
		}
		return {
			status: 'ready',
			mode,
			entryPoint: entryPoint.address,
			entryPointVersion: '0.6',
			paymasterAndData
		};
	}

	const paymaster = result.paymaster;
	const paymasterData = result.paymasterData;
	const paymasterVerificationGasLimit = optionalHexQuantity(result.paymasterVerificationGasLimit);
	const paymasterPostOpGasLimit = optionalHexQuantity(result.paymasterPostOpGasLimit);
	if (
		typeof paymaster !== 'string' ||
		!EVM_ADDRESS_RE.test(paymaster) ||
		typeof paymasterData !== 'string' ||
		!HEX_BYTES_RE.test(paymasterData) ||
		paymasterVerificationGasLimit === null ||
		paymasterPostOpGasLimit === null
	) {
		return { status: 'unavailable' };
	}

	return {
		status: 'ready',
		mode,
		entryPoint: entryPoint.address,
		entryPointVersion: '0.7',
		paymaster,
		paymasterData,
		...(paymasterVerificationGasLimit !== undefined ? { paymasterVerificationGasLimit } : {}),
		...(paymasterPostOpGasLimit !== undefined ? { paymasterPostOpGasLimit } : {})
	};
}
