// supabase/functions/_shared/admin.ts
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { envValue, isUuid } from './http.ts';

export function serviceKey(): string | null {
	const legacy = envValue('SUPABASE_SERVICE_ROLE_KEY');
	if (legacy) return legacy;
	const raw = envValue('SUPABASE_SECRET_KEYS');
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as Record<string, string>;
		return parsed.default ?? null;
	} catch {
		return null;
	}
}

export function serviceHeaders(key: string): HeadersInit {
	return {
		apikey: key,
		authorization: `Bearer ${key}`,
		'content-type': 'application/json'
	};
}

export function supabaseRestConfig(): {
	url: string;
	serviceKey: string;
	anonKey: string;
} | null {
	const url = envValue('SUPABASE_URL');
	const key = serviceKey();
	const anonKey = envValue('SUPABASE_ANON_KEY');
	if (!url || !key || !anonKey) return null;
	return { url, serviceKey: key, anonKey };
}

export function adminClient(): SupabaseClient {
	const url = envValue('SUPABASE_URL');
	const key = serviceKey();
	if (!url || !key) throw new Error('missing supabase service credentials');
	return createClient(url, key, {
		auth: { persistSession: false, autoRefreshToken: false }
	});
}

export async function requireUserClient(
	req: Request
): Promise<{ userId: string; client: SupabaseClient } | null> {
	const url = envValue('SUPABASE_URL');
	const anon = envValue('SUPABASE_ANON_KEY');
	const authorization = req.headers.get('Authorization');
	if (!url || !anon || !authorization) return null;
	if (!authorization.toLowerCase().startsWith('bearer ')) return null;
	const token = authorization.slice(7).trim();
	if (!token || token === anon) return null;
	const client = createClient(url, anon, {
		global: { headers: { Authorization: `Bearer ${token}` } },
		auth: { persistSession: false, autoRefreshToken: false }
	});
	const { data, error } = await client.auth.getUser();
	if (error || !data.user || !isUuid(data.user.id)) return null;
	return { userId: data.user.id, client };
}

export async function optionalUserClient(
	req: Request
): Promise<{ userId: string | null; client: SupabaseClient } | null> {
	const url = envValue('SUPABASE_URL');
	const anon = envValue('SUPABASE_ANON_KEY');
	if (!url || !anon) return null;

	const authorization = req.headers.get('Authorization');
	if (authorization && authorization.toLowerCase().startsWith('bearer ')) {
		const token = authorization.slice(7).trim();
		if (token && token !== anon) {
			const authed = await requireUserClient(req);
			if (authed) return authed;
		}
	}

	const client = createClient(url, anon, {
		auth: { persistSession: false, autoRefreshToken: false }
	});
	return { userId: null, client };
}

export async function requireUserId(req: Request): Promise<string | null> {
	const authed = await requireUserClient(req);
	return authed ? authed.userId : null;
}
