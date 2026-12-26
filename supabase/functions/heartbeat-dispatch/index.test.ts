// supabase/functions/heartbeat-dispatch/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import {
	handleHeartbeatDispatch,
	type HeartbeatDispatchDeps,
	type HeartbeatDispatchStore,
	type PendingHeartbeatRecord,
	type ProjectRow
} from './handler.ts';
import type { MailTransportConfig, SendMailInput } from '../_shared/mail.ts';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';
const PROJECT_A: ProjectRow = {
	id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
	title: 'Coastal Transect Study',
	owner_id: OWNER_ID,
	status: 'active'
};
const PROJECT_B: ProjectRow = {
	id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
	title: 'Alpine Soil Survey',
	owner_id: OWNER_ID,
	status: 'paused'
};
const RESEND_TRANSPORT: MailTransportConfig = {
	provider: 'resend',
	apiKey: 'resend_key_fixture',
	from: 'Stoa <heartbeats@stoa.science>',
	apiUrl: 'https://api.resend.com/emails'
};

interface FakeStoreState {
	projects: Record<string, ProjectRow>;
	dueProjects: ProjectRow[];
	pendingProjectIds: Set<string>;
	inserted: { id: string; row: PendingHeartbeatRecord }[];
	superseded: { projectId: string; keepId: string }[];
	deleted: string[];
	emails: Record<string, string>;
}

function createFakeStore(overrides: Partial<FakeStoreState> = {}): {
	state: FakeStoreState;
	store: HeartbeatDispatchStore;
} {
	const state: FakeStoreState = {
		projects: { [PROJECT_A.id]: PROJECT_A, [PROJECT_B.id]: PROJECT_B },
		dueProjects: [PROJECT_A, PROJECT_B],
		pendingProjectIds: new Set<string>(),
		inserted: [],
		superseded: [],
		deleted: [],
		emails: { [OWNER_ID]: 'lead@example.org' },
		...overrides
	};
	let sequence = 0;

	const store: HeartbeatDispatchStore = {
		async getProject(projectId) {
			return { ok: true, project: state.projects[projectId] ?? null };
		},
		async listDueProjects() {
			return { ok: true, projects: state.dueProjects };
		},
		async listProjectIdsWithPendingEmail(projectIds) {
			const matching = new Set<string>();
			for (const id of projectIds) {
				if (state.pendingProjectIds.has(id)) matching.add(id);
			}
			return { ok: true, projectIds: matching };
		},
		async getOwnerEmail(ownerId) {
			return state.emails[ownerId] ?? null;
		},
		async insertPendingHeartbeat(row) {
			sequence += 1;
			const id = `hb-${sequence}`;
			state.inserted.push({ id, row });
			return { id };
		},
		async supersedeOtherPendingHeartbeats(projectId, keepId) {
			state.superseded.push({ projectId, keepId });
		},
		async deleteHeartbeat(id) {
			state.deleted.push(id);
		}
	};
	return { state, store };
}

function makeDeps(
	store: HeartbeatDispatchStore,
	overrides: Partial<HeartbeatDispatchDeps> = {}
): HeartbeatDispatchDeps {
	return {
		dispatchSecret: 'dispatch-secret-fixture',
		signingSecret: 'signing-secret-fixture',
		mailTransport: RESEND_TRANSPORT,
		porchUrl: 'https://staging.example.test',
		intervalDays: 30,
		tokenTtlHours: 168,
		requireUserId: async () => OWNER_ID,
		store,
		sendMailImpl: async () => undefined,
		nowMs: () => 1_750_000_000_000,
		sleepImpl: async () => undefined,
		resendDelayMs: 0,
		...overrides
	};
}

Deno.test('heartbeat-dispatch sends email first and supersedes older pending rows only after success', async () => {
	const { state, store } = createFakeStore();
	const sent: SendMailInput[] = [];
	const response = await handleHeartbeatDispatch(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ project_id: PROJECT_A.id })
		}),
		makeDeps(store, {
			sendMailImpl: async (_config, input) => {
				sent.push(input);
			}
		})
	);

	assertEquals(response.status, 200);
	assertEquals(await response.json(), { ok: true });
	assertEquals(state.inserted.length, 1);
	assertEquals(sent.length, 1);
	assertEquals(sent[0]?.idempotencyKey, 'heartbeat/hb-1');
	assertEquals(sent[0]?.to, 'lead@example.org');
	assertEquals(state.superseded, [{ projectId: PROJECT_A.id, keepId: 'hb-1' }]);
	assertEquals(state.deleted, []);
});

Deno.test('heartbeat-dispatch rolls back the new row and preserves existing pending links when delivery fails', async () => {
	const { state, store } = createFakeStore();
	const response = await handleHeartbeatDispatch(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ project_id: PROJECT_A.id })
		}),
		makeDeps(store, {
			sendMailImpl: async () => {
				throw new Error('resend rejected request (503)');
			}
		})
	);

	assertEquals(response.status, 200);
	assertEquals(await response.json(), { ok: false, error: 'email_failed' });
	assertEquals(state.inserted.length, 1);
	assertEquals(state.deleted, ['hb-1']);
	assertEquals(state.superseded, []);
});

Deno.test('heartbeat-dispatch sweep skips projects that already have an unexpired pending email link', async () => {
	const { state, store } = createFakeStore({
		pendingProjectIds: new Set([PROJECT_A.id])
	});
	const sent: SendMailInput[] = [];
	const response = await handleHeartbeatDispatch(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-dispatch-secret': 'dispatch-secret-fixture' }
		}),
		makeDeps(store, {
			sendMailImpl: async (_config, input) => {
				sent.push(input);
			}
		})
	);

	assertEquals(response.status, 200);
	assertEquals(await response.json(), { ok: true, sent: 1, skipped: 1 });
	assertEquals(sent.length, 1);
	assertEquals(state.inserted.length, 1);
	assertEquals(state.inserted[0]?.row.project_id, PROJECT_B.id);
});

Deno.test('heartbeat-dispatch enforces dispatch secret, ownership, draft guard, and unconfigured guard', async () => {
	const { store } = createFakeStore({
		projects: {
			[PROJECT_A.id]: { ...PROJECT_A, status: 'draft' }
		}
	});

	const badSecret = await handleHeartbeatDispatch(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-dispatch-secret': 'wrong-secret' }
		}),
		makeDeps(store)
	);
	assertEquals(badSecret.status, 401);

	const nonOwner = await handleHeartbeatDispatch(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ project_id: PROJECT_A.id })
		}),
		makeDeps(store, { requireUserId: async () => OTHER_USER_ID })
	);
	assertEquals(nonOwner.status, 403);

	const draftRes = await handleHeartbeatDispatch(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ project_id: PROJECT_A.id })
		}),
		makeDeps(store)
	);
	assertEquals(draftRes.status, 200);
	assertEquals(await draftRes.json(), { ok: false, error: 'not_listed' });

	const unconfiguredStore = createFakeStore().store;
	const unconfiguredRes = await handleHeartbeatDispatch(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ project_id: PROJECT_A.id })
		}),
		makeDeps(unconfiguredStore, { mailTransport: null })
	);
	assertEquals(unconfiguredRes.status, 200);
	assertEquals(await unconfiguredRes.json(), { ok: false, error: 'email_not_configured' });
});
