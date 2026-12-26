// supabase/functions/_shared/mail.test.ts
import { assertEquals, assertRejects } from 'jsr:@std/assert@1';
import {
	isReservedPlaceholderDomain,
	parseEmailAddress,
	resolveMailTransport,
	sendMail
} from './mail.ts';
import type { TextMail } from './smtp.ts';

function mapEnv(values: Record<string, string | undefined>): (name: string) => string | null {
	return (name) => {
		const raw = values[name];
		if (!raw) return null;
		const trimmed = raw.trim();
		return trimmed.length > 0 ? trimmed : null;
	};
}

Deno.test('parseEmailAddress validates bare and display-name addresses while rejecting injection', () => {
	assertEquals(parseEmailAddress('heartbeats@stoa.science'), 'heartbeats@stoa.science');
	assertEquals(
		parseEmailAddress('Stoa Porch <Heartbeats@Stoa.Science>'),
		'Heartbeats@stoa.science'
	);
	assertEquals(parseEmailAddress('bad\r\naddress@stoa.science'), null);
	assertEquals(parseEmailAddress('Stoa <a@stoa.science> extra'), null);
	assertEquals(parseEmailAddress('not-an-email'), null);
});

Deno.test('isReservedPlaceholderDomain rejects placeholder TLDs and localhost', () => {
	assertEquals(isReservedPlaceholderDomain('stoa.test'), true);
	assertEquals(isReservedPlaceholderDomain('mail.local'), true);
	assertEquals(isReservedPlaceholderDomain('localhost'), true);
	assertEquals(isReservedPlaceholderDomain('example.com'), true);
	assertEquals(isReservedPlaceholderDomain('stoa.science'), false);
	assertEquals(isReservedPlaceholderDomain('mail.stoa.science'), false);
});

Deno.test('resolveMailTransport selects Resend when configured with a verified-style sender', () => {
	const config = resolveMailTransport(
		mapEnv({
			HEARTBEAT_RESEND_API_KEY: 'resend_key_fixture',
			HEARTBEAT_FROM_ADDRESS: 'Stoa <heartbeats@stoa.science>',
			HEARTBEAT_SMTP_HOST: '127.0.0.1'
		})
	);
	assertEquals(config, {
		provider: 'resend',
		apiKey: 'resend_key_fixture',
		from: 'Stoa <heartbeats@stoa.science>',
		apiUrl: 'https://api.resend.com/emails'
	});
});

Deno.test('resolveMailTransport refuses Resend when sender is missing or uses a .test placeholder', () => {
	assertEquals(
		resolveMailTransport(
			mapEnv({
				HEARTBEAT_RESEND_API_KEY: 'resend_key_fixture'
			})
		),
		null
	);
	assertEquals(
		resolveMailTransport(
			mapEnv({
				HEARTBEAT_RESEND_API_KEY: 'resend_key_fixture',
				HEARTBEAT_FROM_ADDRESS: 'heartbeats@stoa.test',
				HEARTBEAT_SMTP_HOST: '127.0.0.1'
			})
		),
		null
	);
});

Deno.test('resolveMailTransport falls back to plain SMTP for local Mailpit', () => {
	const config = resolveMailTransport(
		mapEnv({
			HEARTBEAT_SMTP_HOST: '127.0.0.1',
			HEARTBEAT_SMTP_PORT: '54325',
			HEARTBEAT_FROM_ADDRESS: 'Stoa Dev <heartbeats@stoa.test>'
		})
	);
	assertEquals(config, {
		provider: 'smtp',
		host: '127.0.0.1',
		port: 54325,
		user: null,
		password: null,
		from: 'heartbeats@stoa.test'
	});
});

Deno.test('sendMail sends Resend HTTPS request with Bearer auth, Idempotency-Key, and redirect error', async () => {
	const calls: { url: string; init?: RequestInit }[] = [];
	await sendMail(
		{
			provider: 'resend',
			apiKey: 'resend_key_fixture',
			from: 'Stoa <heartbeats@stoa.science>',
			apiUrl: 'https://api.resend.com/emails'
		},
		{
			to: 'researcher@example.org',
			subject: 'Activity check: Field Notes',
			text: 'Confirm active or paused.',
			idempotencyKey: 'heartbeat/1234'
		},
		{
			fetchImpl: async (url, init) => {
				calls.push({ url: String(url), init });
				return new Response(JSON.stringify({ id: 'email_123' }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
		}
	);

	assertEquals(calls.length, 1);
	assertEquals(calls[0]?.url, 'https://api.resend.com/emails');
	assertEquals(calls[0]?.init?.method, 'POST');
	assertEquals(calls[0]?.init?.redirect, 'error');
	const headers = new Headers(calls[0]?.init?.headers);
	assertEquals(headers.get('authorization'), 'Bearer resend_key_fixture');
	assertEquals(headers.get('idempotency-key'), 'heartbeat/1234');
	assertEquals(JSON.parse(String(calls[0]?.init?.body)), {
		from: 'Stoa <heartbeats@stoa.science>',
		to: ['researcher@example.org'],
		subject: 'Activity check: Field Notes',
		text: 'Confirm active or paused.'
	});
});

Deno.test('sendMail throws a sanitized error without leaking secrets on Resend failure', async () => {
	await assertRejects(
		() =>
			sendMail(
				{
					provider: 'resend',
					apiKey: 'resend_secret_value_never_log',
					from: 'Stoa <heartbeats@stoa.science>',
					apiUrl: 'https://api.resend.com/emails'
				},
				{
					to: 'researcher@example.org',
					subject: 'Activity check',
					text: 'Body',
					idempotencyKey: 'heartbeat/999'
				},
				{
					fetchImpl: async () => new Response('forbidden', { status: 403 })
				}
			),
		Error,
		'resend rejected request (403)'
	);
});

Deno.test('sendMail delegates to SMTP transport for local Mailpit configs', async () => {
	const sent: TextMail[] = [];
	await sendMail(
		{
			provider: 'smtp',
			host: '127.0.0.1',
			port: 54325,
			user: null,
			password: null,
			from: 'heartbeats@stoa.test'
		},
		{
			to: 'researcher@stoa.test',
			subject: 'Activity check\r\ninjected',
			text: 'Confirm link',
			idempotencyKey: 'heartbeat/local'
		},
		{
			sendSmtp: async (mail) => {
				sent.push(mail);
			}
		}
	);

	assertEquals(sent.length, 1);
	assertEquals(sent[0]?.subject, 'Activity check injected');
	assertEquals(sent[0]?.from, 'heartbeats@stoa.test');
	assertEquals(sent[0]?.to, 'researcher@stoa.test');
});
