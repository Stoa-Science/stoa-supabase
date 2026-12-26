// supabase/functions/_shared/smtp.ts

export interface TextMail {
	host: string;
	port: number;
	user: string | null;
	password: string | null;
	from: string;
	to: string;
	subject: string;
	text: string;
}

const MAX_SMTP_BUFFER = 16_384;

function isSafeEnvelopeAddress(address: string): boolean {
	if (address.length === 0 || address.length > 320) return false;
	return !/[\r\n<>\s\0]/.test(address) && address.includes('@');
}

/** Plain SMTP for Mailpit in development and any provider configured by env. */
export async function sendTextMail(input: TextMail): Promise<void> {
	const from = input.from.trim();
	const to = input.to.trim();
	if (!isSafeEnvelopeAddress(from) || !isSafeEnvelopeAddress(to)) {
		throw new Error('smtp rejected unsafe envelope address');
	}
	const conn = await Deno.connect({ hostname: input.host, port: input.port });
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	let buffer = '';

	const readResponse = async (): Promise<string> => {
		while (true) {
			const newline = buffer.indexOf('\n');
			if (newline === -1) {
				if (buffer.length > MAX_SMTP_BUFFER) throw new Error('smtp line too long');
				const chunk = new Uint8Array(1024);
				const read = await conn.read(chunk);
				if (read === null) throw new Error('smtp closed');
				buffer += decoder.decode(chunk.subarray(0, read));
				continue;
			}
			const line = buffer.slice(0, newline).replace(/\r$/, '');
			buffer = buffer.slice(newline + 1);
			if (line.length >= 4 && line[3] === '-') continue;
			return line;
		}
	};

	const command = async (line: string, expect: string): Promise<void> => {
		await conn.write(encoder.encode(`${line}\r\n`));
		const reply = await readResponse();
		if (!reply.startsWith(expect)) throw new Error(`smtp rejected ${line.split(' ')[0]}`);
	};

	try {
		const greeting = await readResponse();
		if (!greeting.startsWith('220')) throw new Error('smtp greeting failed');
		await command('EHLO stoa.local', '250');
		if (input.user && input.password) {
			await command('AUTH LOGIN', '334');
			await command(btoa(input.user), '334');
			await command(btoa(input.password), '235');
		}
		await command(`MAIL FROM:<${from}>`, '250');
		await command(`RCPT TO:<${to}>`, '250');
		await command('DATA', '354');
		const subject = input.subject.replace(/[\r\n]/g, ' ');
		const body = input.text.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
		const message = [
			`From: ${from}`,
			`To: ${to}`,
			`Subject: ${subject}`,
			'MIME-Version: 1.0',
			'Content-Type: text/plain; charset=utf-8',
			'',
			body,
			'.'
		].join('\r\n');
		await conn.write(encoder.encode(`${message}\r\n`));
		const accepted = await readResponse();
		if (!accepted.startsWith('250')) throw new Error('smtp did not accept the message');
		await command('QUIT', '221');
	} finally {
		conn.close();
	}
}
