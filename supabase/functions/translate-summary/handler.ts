// supabase/functions/translate-summary/handler.ts
// Quiet-when-unset Edge Function for caching clearly labeled machine-translated
// plain-language project summaries into public.project_summary_translations.

import { isSafeHttpUrl } from '../_shared/vendor/types/index.ts';
import { adminClient, requireUserId } from '../_shared/admin.ts';
import { asString, envValue, isUuid, json, readJson } from '../_shared/http.ts';
import { sha256Hex } from '../_shared/s3.ts';

const SUPPORTED_TARGETS: Record<string, string> = {
	en: 'English',
	es: 'Spanish',
	fr: 'French'
};

const PUBLIC_STATUSES = new Set(['active', 'paused', 'open_foundation', 'completed']);
const TRANSLATION_COLUMNS =
	'id, project_id, target_language, source_language, source_sha256, translated_summary, is_machine_translated, provider_label, created_at, updated_at';

export interface TranslationRuntime {
	configured: boolean;
	apiUrl: string | null;
	apiKey: string | null;
	model: string | null;
	providerLabel: string;
}

export interface ProjectForTranslation {
	id: string;
	owner_id: string;
	status: string;
	language_code: string;
	plain_english_summary: string;
}

export interface SummaryTranslationRow {
	id: string;
	project_id: string;
	target_language: string;
	source_language: string;
	source_sha256: string;
	translated_summary: string;
	is_machine_translated: boolean;
	provider_label: string | null;
	created_at: string;
	updated_at: string;
}

export interface TranslateSummaryStore {
	getProject(projectId: string): Promise<ProjectForTranslation | null>;
	getCachedTranslation(
		projectId: string,
		targetLanguage: string
	): Promise<SummaryTranslationRow | null>;
	upsertTranslation(input: {
		projectId: string;
		targetLanguage: string;
		sourceLanguage: string;
		sourceSha256: string;
		translatedSummary: string;
		providerLabel: string;
	}): Promise<SummaryTranslationRow>;
}

export interface TranslateSummaryDeps {
	readRuntime: () => TranslationRuntime;
	requireUserId: (request: Request) => Promise<string | null>;
	store: TranslateSummaryStore;
	fetchFn?: typeof fetch;
}

export function readTranslationEnv(
	env: Record<string, string | null | undefined>
): TranslationRuntime {
	const rawUrl = env.TRANSLATE_API_URL?.trim() || null;
	const apiUrl = rawUrl && isSafeHttpUrl(rawUrl) ? rawUrl : null;
	const apiKey = env.TRANSLATE_API_KEY?.trim() || null;
	const model = env.TRANSLATE_MODEL?.trim() || null;
	const providerLabel = (env.TRANSLATE_PROVIDER_LABEL?.trim() || 'Automated translation').slice(
		0,
		120
	);

	return {
		configured: Boolean(apiUrl && apiKey && model),
		apiUrl,
		apiKey,
		model,
		providerLabel
	};
}

export function readTranslationRuntime(): TranslationRuntime {
	return readTranslationEnv({
		TRANSLATE_API_URL: envValue('TRANSLATE_API_URL'),
		TRANSLATE_API_KEY: envValue('TRANSLATE_API_KEY'),
		TRANSLATE_MODEL: envValue('TRANSLATE_MODEL'),
		TRANSLATE_PROVIDER_LABEL: envValue('TRANSLATE_PROVIDER_LABEL')
	});
}

export function createSupabaseTranslateSummaryStore(): TranslateSummaryStore {
	const admin = adminClient();

	return {
		async getProject(projectId) {
			const { data, error } = await admin
				.from('projects')
				.select('id, owner_id, status, language_code, plain_english_summary')
				.eq('id', projectId)
				.maybeSingle();
			if (error) throw new Error('project_lookup_failed');
			return (data as ProjectForTranslation | null) ?? null;
		},

		async getCachedTranslation(projectId, targetLanguage) {
			const { data, error } = await admin
				.from('project_summary_translations')
				.select(TRANSLATION_COLUMNS)
				.eq('project_id', projectId)
				.eq('target_language', targetLanguage)
				.maybeSingle();
			if (error) throw new Error('translation_lookup_failed');
			return (data as SummaryTranslationRow | null) ?? null;
		},

		async upsertTranslation(input) {
			const { data, error } = await admin
				.from('project_summary_translations')
				.upsert(
					{
						project_id: input.projectId,
						target_language: input.targetLanguage,
						source_language: input.sourceLanguage,
						source_sha256: input.sourceSha256,
						translated_summary: input.translatedSummary,
						is_machine_translated: true,
						provider_label: input.providerLabel
					},
					{ onConflict: 'project_id,target_language' }
				)
				.select(TRANSLATION_COLUMNS)
				.single();
			if (error || !data) throw new Error('translation_upsert_failed');
			return data as SummaryTranslationRow;
		}
	};
}

export function createTranslateSummaryHandler(deps: TranslateSummaryDeps) {
	const doFetch = deps.fetchFn ?? fetch;

	return async function handleTranslateSummary(request: Request): Promise<Response> {
		if (request.method === 'OPTIONS') return json({ ok: true });
		if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);

		const runtime = deps.readRuntime();
		if (!runtime.configured || !runtime.apiUrl || !runtime.apiKey || !runtime.model) {
			return json({ ok: false, error: 'translation_not_configured' }, 503);
		}

		const body = await readJson(request, 16_384);
		if (!body || !isUuid(body.project_id)) {
			return json({ ok: false, error: 'invalid_payload' }, 400);
		}

		const targetLanguage = asString(body.target_language)?.toLowerCase() ?? null;
		if (!targetLanguage || !(targetLanguage in SUPPORTED_TARGETS)) {
			return json({ ok: false, error: 'unsupported_language' }, 400);
		}

		try {
			const project = await deps.store.getProject(body.project_id);
			if (!project) return json({ ok: false, error: 'project_not_found' }, 404);
			if (project.status === 'halted') return json({ ok: false, error: 'project_halted' }, 409);

			if (!PUBLIC_STATUSES.has(project.status)) {
				const callerId = await deps.requireUserId(request);
				if (!callerId || callerId !== project.owner_id) {
					return json({ ok: false, error: 'forbidden' }, 403);
				}
			}

			const sourceLanguage = (project.language_code || 'en').trim().toLowerCase();
			if (targetLanguage === sourceLanguage) {
				return json({ ok: false, error: 'same_language' }, 400);
			}

			const summary = project.plain_english_summary.trim();
			if (!summary) {
				return json({ ok: false, error: 'empty_summary' }, 400);
			}

			const sourceSha256 = await sha256Hex(summary);
			const cached = await deps.store.getCachedTranslation(project.id, targetLanguage);
			if (cached && cached.source_sha256 === sourceSha256) {
				return json({ ok: true, cached: true, translation: cached });
			}

			const targetName = SUPPORTED_TARGETS[targetLanguage];
			const upstream = await doFetch(runtime.apiUrl, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${runtime.apiKey}`
				},
				redirect: 'error',
				signal: AbortSignal.timeout(15_000),
				body: JSON.stringify({
					model: runtime.model,
					temperature: 0.2,
					messages: [
						{
							role: 'system',
							content: `Translate the following plain-language scientific research summary into clear, accurate ${targetName}. Return only the translated summary text with no preamble or commentary. Do not use em-dashes or en-dashes.`
						},
						{
							role: 'user',
							content: summary.slice(0, 4000)
						}
					]
				})
			});

			if (!upstream.ok) {
				return json({ ok: false, error: 'translation_upstream_failed' }, 502);
			}

			const upstreamBody = (await upstream.json().catch(() => null)) as {
				choices?: Array<{ message?: { content?: unknown } }>;
			} | null;
			const rawTranslated = upstreamBody?.choices?.[0]?.message?.content;
			const translatedText =
				typeof rawTranslated === 'string'
					? rawTranslated.replaceAll('\u2014', ', ').replaceAll('\u2013', '-').trim().slice(0, 4000)
					: '';
			if (!translatedText) {
				return json({ ok: false, error: 'translation_empty_output' }, 502);
			}

			const saved = await deps.store.upsertTranslation({
				projectId: project.id,
				targetLanguage,
				sourceLanguage,
				sourceSha256,
				translatedSummary: translatedText,
				providerLabel: runtime.providerLabel
			});

			return json({ ok: true, cached: false, translation: saved });
		} catch (caught) {
			console.error(caught instanceof Error ? caught.message : 'translate-summary failed');
			return json({ ok: false, error: 'unavailable' }, 502);
		}
	};
}

export function createDefaultTranslateSummaryHandler() {
	return createTranslateSummaryHandler({
		readRuntime: readTranslationRuntime,
		requireUserId,
		store: createSupabaseTranslateSummaryStore()
	});
}
