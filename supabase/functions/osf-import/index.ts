// supabase/functions/osf-import/index.ts
import { requireUserId } from '../_shared/admin.ts';
import { envValue } from '../_shared/http.ts';
import { handleOsfImport } from './handler.ts';

Deno.serve((req) =>
	handleOsfImport(req, {
		clientId: envValue('OSF_CLIENT_ID'),
		clientSecret: envValue('OSF_CLIENT_SECRET'),
		authBase: envValue('OSF_AUTH_URL') ?? 'https://accounts.osf.io/oauth2',
		apiBase: envValue('OSF_API_URL') ?? 'https://api.osf.io/v2',
		porchOrigin: envValue('PUBLIC_PORCH_URL'),
		oauthScope: envValue('OSF_OAUTH_SCOPE') ?? 'osf.full_read',
		requireUserId
	})
);
