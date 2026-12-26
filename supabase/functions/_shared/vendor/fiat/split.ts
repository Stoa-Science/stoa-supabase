// Vendored copy of packages/fiat/src/split.ts from Stoa-Science/stoa-shared (tag v0.1.0). Keep in sync with that source.
// packages/fiat/src/split.ts

/** USDC base units in one dollar. Native USDC uses 6 decimal places. */
export const USDC_BASE = 1_000_000n;

const BASE_PER_CENT = 10_000n;

export interface UsdcSplit {
	project: bigint;
	discipline: bigint;
	treasury: bigint;
}

export interface FieldPoolSplit {
	pool: bigint;
	treasury: bigint;
}

/**
 * Same integer split as StoaProjectEscrow.previewSplit.
 * 90% project, 5% discipline pool, and the remainder (5% plus dust) to the treasury.
 * The three shares always sum to `amountBase`.
 */
export function splitUsdcBase(amountBase: bigint): UsdcSplit {
	if (amountBase < 0n) throw new Error('negative amount');
	const project = (amountBase * 9_000n) / 10_000n;
	const discipline = (amountBase * 500n) / 10_000n;
	const treasury = amountBase - project - discipline;
	return { project, discipline, treasury };
}

/**
 * Direct topic / field grant pool split matching enforce_field_pool_gift_split in Postgres.
 * 95% goes to the field grant pool and the remainder (5% plus integer dust) to Stoa operations.
 */
export function splitFieldPoolUsdcBase(amountBase: bigint): FieldPoolSplit {
	if (amountBase < 0n) throw new Error('negative amount');
	const pool = (amountBase * 9_500n) / 10_000n;
	const treasury = amountBase - pool;
	return { pool, treasury };
}

/** Parse a dollar amount with at most two decimal places into USDC base units. */
export function parseGiftDollars(input: string): bigint | null {
	const trimmed = input.trim();
	if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
	const [whole, frac = ''] = trimmed.split('.');
	if (whole.length > 5) return null;
	const cents = BigInt(whole) * 100n + BigInt((frac + '00').slice(0, 2));
	if (cents <= 0n) return null;
	return cents * BASE_PER_CENT;
}

/**
 * Card charge in cents. When the donor covers processing, round up so a 2.9% fee
 * still leaves the full gift.
 */
export function cardChargeCents(giftBase: bigint, coverFee: boolean): bigint {
	const cents = giftBase / BASE_PER_CENT;
	if (!coverFee) return cents;
	return (cents * 1_000n + 970n) / 971n;
}

export function formatUsdFromBase(base: bigint): string {
	const negative = base < 0n;
	const abs = negative ? -base : base;
	const whole = abs / USDC_BASE;
	const fracRaw = (abs % USDC_BASE).toString().padStart(6, '0');
	const trimmed = fracRaw.replace(/0+$/, '');
	const frac = trimmed.length < 2 ? trimmed.padEnd(2, '0') : trimmed;
	return `${negative ? '-' : ''}$${whole.toString()}.${frac}`;
}

export function formatPlainDollarsFromCents(cents: bigint): string {
	const negative = cents < 0n;
	const abs = negative ? -cents : cents;
	const whole = abs / 100n;
	const frac = (abs % 100n).toString().padStart(2, '0');
	return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}

export function formatUsdFromCents(cents: bigint): string {
	const plain = formatPlainDollarsFromCents(cents);
	return plain.startsWith('-') ? `-$${plain.slice(1)}` : `$${plain}`;
}

const storedUsd = new Intl.NumberFormat('en-US', {
	style: 'currency',
	currency: 'USD',
	minimumFractionDigits: 2,
	maximumFractionDigits: 2
});

/** Format a stored dollar amount in cents, including a thousands separator. */
export function formatStoredUsd(value: string | number): string {
	const amount = typeof value === 'number' ? value : Number(value.trim());
	if (!Number.isFinite(amount)) return storedUsd.format(0);
	return storedUsd.format(amount);
}
