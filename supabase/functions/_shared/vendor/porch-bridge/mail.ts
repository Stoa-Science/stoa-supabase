// Vendored copy of packages/porch-bridge/src/mail.ts from Stoa-Science/stoa-shared (tag v0.1.0). Keep in sync with that source.
// packages/porch-bridge/src/mail.ts

export function heartbeatEmail(input: {
	projectTitle: string;
	activeUrl: string;
	pausedUrl: string;
}): { subject: string; text: string } {
	const title = input.projectTitle.replace(/[\r\n]/g, ' ').trim().slice(0, 200);
	const subjectTitle = title.length > 0 ? title : 'your project';
	return {
		subject: `Is "${subjectTitle}" still active?`,
		text: [
			`Stoa is checking in on "${subjectTitle}".`,
			'',
			'Open one link and confirm. You do not need to sign in. Each link works once.',
			'',
			`The work is active: ${input.activeUrl}`,
			`The work is paused: ${input.pausedUrl}`,
			'',
			'If you did not expect this message, you can ignore it.'
		].join('\n')
	};
}
