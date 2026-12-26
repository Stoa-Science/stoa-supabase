// supabase/functions/_shared/mail.ts
import { sendTextMail, type TextMail } from './smtp.ts';

export interface ResendMailConfig {
	provider: 'resend';
	apiKey: string;
	from: string;
	apiUrl: string;
}

export interface SmtpMailConfig {
	provider: 'smtp';
	host: string;
	port: number;
	user: string | null;
	password: string | null;
	from: string;
}

export type MailTransportConfig = ResendMailConfig | SmtpMailConfig;

export interface SendMailInput {
	to: string;
	subject: string;
	text: string;
	idempotencyKey: string;
}

export interface SendMailDeps {
	fetchImpl?: typeof fetch;
	sendSmtp?: (input: TextMail) => Promise<void>;
	timeoutMs?: number;
}

const DEFAULT_RESEND_URL = 'https://api.resend.com/emails';
const DEFAULT_TIMEOUT_MS = 10_000;
const EMAIL_LOCAL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const RESERVED_EXACT_DOMAINS = new Set([
	'localhost',
	'example.com',
	'example.org',
	'example.net'
]);
const RESERVED_TLDS = ['.test', '.local', '.localhost', '.invalid', '.example'];

function hasControlChars(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

/** Extract and validate a bare email address from either `addr@domain` or `Name <addr@domain>`. */
export function parseEmailAddress(raw: string): string | null {
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed.length > 320 || hasControlChars(trimmed)) return null;

	let candidate = trimmed;
	const lt = trimmed.indexOf('<');
	const gt = trimmed.indexOf('>');
	if (lt !== -1 || gt !== -1) {
		if (lt === -1 || gt !== trimmed.length - 1 || lt >= gt) return null;
		const displayName = trimmed.slice(0, lt).trim();
		if (displayName.includes('<') || displayName.includes('>')) return null;
		candidate = trimmed.slice(lt + 1, gt).trim();
	}

	if (candidate.length === 0 || candidate.length > 254 || /\s/.test(candidate)) return null;
	const at = candidate.indexOf('@');
	if (at <= 0 || at !== candidate.lastIndexOf('@')) return null;

	const local = candidate.slice(0, at);
	const domain = candidate.slice(at + 1).toLowerCase();
	if (local.length > 64 || !EMAIL_LOCAL_RE.test(local)) return null;
	if (!EMAIL_DOMAIN_RE.test(domain)) return null;
	return `${local}@${domain}`;
}

/** Reject placeholder or local-only sender domains when delivering via Resend. */
export function isReservedPlaceholderDomain(domain: string): boolean {
	const normalized = domain.trim().toLowerCase().replace(/\.$/, '');
	if (normalized.length === 0) return true;
	if (RESERVED_EXACT_DOMAINS.has(normalized)) return true;
	return RESERVED_TLDS.some((suffix) => normalized.endsWith(suffix));
}

function isAllowedResendUrl(raw: string): boolean {
	try {
		const parsed = new URL(raw);
		if (parsed.protocol === 'https:') return true;
		return (
			parsed.protocol === 'http:' &&
			(parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
		);
	} catch {
		return false;
	}
}

function positivePort(raw: string | null, fallback: number): number {
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) return fallback;
	return parsed;
}

/**
 * Resolve the configured email transport.
 * Prefers Resend HTTPS when HEARTBEAT_RESEND_API_KEY is present, falling back to plain SMTP
 * for local Mailpit development when HEARTBEAT_SMTP_HOST is set.
 */
export function resolveMailTransport(
	env: (name: string) => string | null
): MailTransportConfig | null {
	const resendApiKey = env('HEARTBEAT_RESEND_API_KEY');
	if (resendApiKey) {
		const from = env('HEARTBEAT_FROM_ADDRESS');
		if (!from) return null;
		const parsedFrom = parseEmailAddress(from);
		if (!parsedFrom) return null;
		const domain = parsedFrom.slice(parsedFrom.indexOf('@') + 1);
		if (isReservedPlaceholderDomain(domain)) return null;

		const apiUrl = env('HEARTBEAT_RESEND_API_URL') ?? DEFAULT_RESEND_URL;
		if (!isAllowedResendUrl(apiUrl)) return null;
		return {
			provider: 'resend',
			apiKey: resendApiKey,
			from: from.trim(),
			apiUrl
		};
	}

	const smtpHost = env('HEARTBEAT_SMTP_HOST');
	if (!smtpHost) return null;
	const fromRaw = env('HEARTBEAT_FROM_ADDRESS') ?? 'heartbeats@stoa.test';
	const bareFrom = parseEmailAddress(fromRaw);
	if (!bareFrom) return null;

	return {
		provider: 'smtp',
		host: smtpHost,
		port: positivePort(env('HEARTBEAT_SMTP_PORT'), 54325),
		user: env('HEARTBEAT_SMTP_USER'),
		password: env('HEARTBEAT_SMTP_PASSWORD'),
		from: bareFrom
	};
}

/** Send a plain-text transactional email via the resolved transport. */
export async function sendMail(
	config: MailTransportConfig,
	input: SendMailInput,
	deps: SendMailDeps = {}
): Promise<void> {
	const to = parseEmailAddress(input.to);
	if (!to) throw new Error('mail rejected unsafe recipient address');
	const subject = input.subject.replace(/[\r\n]+/g, ' ').trim();
	if (subject.length === 0) throw new Error('mail rejected empty subject');

	if (config.provider === 'resend') {
		const fetchImpl = deps.fetchImpl ?? fetch;
		const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const idempotencyKey = input.idempotencyKey.replace(/[\r\n]+/g, '').slice(0, 256);
		const response = await fetchImpl(config.apiUrl, {
			method: 'POST',
			redirect: 'error',
			signal: AbortSignal.timeout(timeoutMs),
			headers: {
				Authorization: `Bearer ${config.apiKey}`,
				'Content-Type': 'application/json',
				'Idempotency-Key': idempotencyKey
			},
			body: JSON.stringify({
				from: config.from,
				to: [to],
				subject,
				text: input.text
			})
		});
		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			throw new Error(`resend rejected request (${response.status})`);
		}
		await response.body?.cancel().catch(() => undefined);
		return;
	}

	const sendSmtp = deps.sendSmtp ?? sendTextMail;
	await sendSmtp({
		host: config.host,
		port: config.port,
		user: config.user,
		password: config.password,
		from: config.from,
		to,
		subject,
		text: input.text
	});
}
