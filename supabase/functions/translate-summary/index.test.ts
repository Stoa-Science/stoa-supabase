// supabase/functions/translate-summary/index.test.ts
import {
	createTranslateSummaryHandler,
	readTranslationEnv,
	type ProjectForTranslation,
	type SummaryTranslationRow,
	type TranslateSummaryStore,
	type TranslationRuntime
} from './handler.ts';
import { sha256Hex } from '../_shared/s3.ts';

function assertEquals<T>(actual: T, expected: T, label = ''): void {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) {
		throw new Error(`${label ? `${label}: ` : ''}expected ${b}, got ${a}`);
	}
}

const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const OWNER_ID = '11111111-1111-4111-8111-111111111111';

const CONFIGURED_RUNTIME: TranslationRuntime = {
	configured: true,
	apiUrl: 'https://translate.example.org/v1/chat/completions',
	apiKey: 'test-translate-key',
	model: 'test-model',
	providerLabel: 'Automated translation'
};

function makePost(body: unknown): Request {
	return new Request('https://example.supabase.co/functions/v1/translate-summary', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
}

function makeProject(overrides: Partial<ProjectForTranslation> = {}): ProjectForTranslation {
	return {
		id: PROJECT_ID,
		owner_id: OWNER_ID,
		status: 'active',
		language_code: 'en',
		plain_english_summary: 'This study tracks seasonal watershed turbidity.',
		...overrides
	};
}

function makeStore(options: {
	project?: ProjectForTranslation | null;
	cached?: SummaryTranslationRow | null;
}) {
	const saved: SummaryTranslationRow[] = [];
	const store: TranslateSummaryStore = {
		async getProject() {
			return options.project === undefined ? makeProject() : options.project;
		},
		async getCachedTranslation() {
			return options.cached ?? null;
		},
		async upsertTranslation(input) {
			const row: SummaryTranslationRow = {
				id: '55555555-5555-4555-8555-555555555555',
				project_id: input.projectId,
				target_language: input.targetLanguage,
				source_language: input.sourceLanguage,
				source_sha256: input.sourceSha256,
				translated_summary: input.translatedSummary,
				is_machine_translated: true,
				provider_label: input.providerLabel,
				created_at: '2026-12-25T22:00:00.000Z',
				updated_at: '2026-12-25T22:00:00.000Z'
			};
			saved.push(row);
			return row;
		}
	};
	return { store, saved };
}

Deno.test('readTranslationEnv stays quiet when vars are unset or URL is unsafe', () => {
	assertEquals(readTranslationEnv({}).configured, false);
	assertEquals(
		readTranslationEnv({
			TRANSLATE_API_URL: 'http://insecure.example.org/v1/chat/completions',
			TRANSLATE_API_KEY: 'key',
			TRANSLATE_MODEL: 'model'
		}).configured,
		false
	);
	assertEquals(
		readTranslationEnv({
			TRANSLATE_API_URL: 'https://translate.example.org/v1/chat/completions',
			TRANSLATE_API_KEY: 'key',
			TRANSLATE_MODEL: 'model'
		}).configured,
		true
	);
});

Deno.test('returns 503 translation_not_configured when provider env vars are unset', async () => {
	const fake = makeStore({});
	const handler = createTranslateSummaryHandler({
		readRuntime: () => readTranslationEnv({}),
		requireUserId: async () => null,
		store: fake.store
	});

	const res = await handler(makePost({ project_id: PROJECT_ID, target_language: 'es' }));
	assertEquals(res.status, 503);
	assertEquals((await res.json()).error, 'translation_not_configured');
});

Deno.test('returns cached translation without calling upstream when source_sha256 matches', async () => {
	const project = makeProject();
	const digest = await sha256Hex(project.plain_english_summary);
	const cachedRow: SummaryTranslationRow = {
		id: '66666666-6666-4666-8666-666666666666',
		project_id: PROJECT_ID,
		target_language: 'fr',
		source_language: 'en',
		source_sha256: digest,
		translated_summary: 'Cette etude suit la turbidite saisonniere du bassin versant.',
		is_machine_translated: true,
		provider_label: 'Automated translation',
		created_at: '2026-12-25T21:00:00.000Z',
		updated_at: '2026-12-25T21:00:00.000Z'
	};
	let fetchCalls = 0;
	const fake = makeStore({ project, cached: cachedRow });
	const handler = createTranslateSummaryHandler({
		readRuntime: () => CONFIGURED_RUNTIME,
		requireUserId: async () => null,
		store: fake.store,
		fetchFn: async () => {
			fetchCalls += 1;
			return new Response('{}', { status: 200 });
		}
	});

	const res = await handler(makePost({ project_id: PROJECT_ID, target_language: 'fr' }));
	assertEquals(res.status, 200);
	const body = await res.json();
	assertEquals(body.cached, true);
	assertEquals(body.translation.is_machine_translated, true);
	assertEquals(fetchCalls, 0);
});

Deno.test('calls configured endpoint, stores machine-translated summary, and enforces draft ownership', async () => {
	const draftFake = makeStore({ project: makeProject({ status: 'draft' }) });
	const draftHandler = createTranslateSummaryHandler({
		readRuntime: () => CONFIGURED_RUNTIME,
		requireUserId: async () => null,
		store: draftFake.store
	});
	const forbiddenRes = await draftHandler(
		makePost({ project_id: PROJECT_ID, target_language: 'es' })
	);
	assertEquals(forbiddenRes.status, 403);

	const liveFake = makeStore({});
	let capturedRedirect = '';
	const liveHandler = createTranslateSummaryHandler({
		readRuntime: () => CONFIGURED_RUNTIME,
		requireUserId: async () => null,
		store: liveFake.store,
		fetchFn: async (_input, init) => {
			capturedRedirect = init?.redirect ?? '';
			return new Response(
				JSON.stringify({
					choices: [{ message: { content: 'Este estudio mide la turbidez estacional.' } }]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
	});

	const res = await liveHandler(makePost({ project_id: PROJECT_ID, target_language: 'es' }));
	assertEquals(res.status, 200);
	const body = await res.json();
	assertEquals(body.cached, false);
	assertEquals(body.translation.is_machine_translated, true);
	assertEquals(body.translation.target_language, 'es');
	assertEquals(capturedRedirect, 'error');
	assertEquals(liveFake.saved.length, 1);
});
