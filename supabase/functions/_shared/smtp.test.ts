// supabase/functions/_shared/smtp.test.ts
import { assertRejects } from 'jsr:@std/assert@1';
import { sendTextMail } from './smtp.ts';

function baseMail(overrides: Partial<Parameters<typeof sendTextMail>[0]> = {}) {
	return {
		host: '127.0.0.1',
		port: 2525,
		user: null,
		password: null,
		from: 'heartbeats@stoa.test',
		to: 'ada@example.org',
		subject: 'Activity check',
		text: 'Confirm activity.',
		...overrides
	};
}

Deno.test('sendTextMail rejects unsafe envelope addresses before opening a network connection', async () => {
	const unsafeAddresses = [
		'',
		'   ',
		'not-an-email',
		'ada@example.org\r\nRCPT TO:<evil@example.org>',
		'ada@example.org\nBcc: evil@example.org',
		'ada <ada@example.org>',
		'ada@example.org\0extra',
		'ada lovelace@example.org',
		`${'a'.repeat(315)}@example.org`
	];

	for (const address of unsafeAddresses) {
		await assertRejects(
			() => sendTextMail(baseMail({ from: address })),
			Error,
			'smtp rejected unsafe envelope address'
		);
		await assertRejects(
			() => sendTextMail(baseMail({ to: address })),
			Error,
			'smtp rejected unsafe envelope address'
		);
	}
});
