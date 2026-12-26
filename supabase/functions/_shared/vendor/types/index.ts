// Vendored copy of packages/types/src/index.ts from Stoa-Science/stoa-shared (tag v0.1.2). Keep in sync with that source.
// packages/types/src/index.ts

/** Account roles. ORCID sign-in promotes a donor to researcher. */
export type UserRole = 'donor' | 'researcher' | 'moderator' | 'admin';

/** Lifecycle of a research record on the porch. */
export type ProjectStatus =
	'draft' | 'active' | 'paused' | 'open_foundation' | 'halted' | 'completed';

export type ReviewCategory = 'peer_review' | 'reproducibility_check' | 'fraud_flag' | 'question';

export type ReviewStatus = 'open' | 'resolved' | 'escalated';

export type DonationStatus = 'pending' | 'escrowed' | 'cascaded' | 'refunded';

export type TrancheStatus = 'locked' | 'unlocked' | 'paid' | 'cascaded';

export type PayoutStatus = 'pending' | 'processing' | 'paid' | 'failed';

export type ProjectLicense = 'cc-by-4.0' | 'cc0-1.0';

export type ArtifactKind = 'manuscript' | 'dataset' | 'supplement';

export type TakedownState = 'live' | 'under_review' | 'taken_down' | 'restored';

export type ReportCategory = 'copyright' | 'privacy' | 'safety' | 'spam' | 'misconduct' | 'other';

export type ReportStatus = 'open' | 'reviewing' | 'resolved' | 'dismissed';

export type ModerationActionKind =
	'takedown' | 'restore' | 'halt_project' | 'unhalt_project' | 'dismiss_report';

export type ContributorRole = 'co_author' | 'contributor';

export type ContributorStatus = 'invited' | 'accepted' | 'declined';

export type PoolCycleStatus = 'open' | 'closed' | 'distributed';

/** Public profile. Payout account ids are never part of this shape. */
export interface Profile {
	id: string;
	orcid_id: string | null;
	full_name: string;
	affiliation: string | null;
	bio: string;
	role: UserRole;
}

/**
 * Project fields the browser is allowed to cache.
 * Escrow balance is intentionally absent and must be read live.
 */
export type TaxonomyLevel = 'field' | 'subfield' | 'topic';

/** A field, subfield, or later topic. The slug is stable. The label is not stored. */
export interface TaxonomyNode {
	id: string;
	slug: string;
	parent_id: string | null;
	level: TaxonomyLevel;
	scheme: string;
	external_id: string;
	sort_order: number;
}

export interface Project {
	id: string;
	owner_id: string;
	title: string;
	plain_english_summary: string;
	technical_abstract: string;
	field_id: string;
	subfield_id: string | null;
	status: ProjectStatus;
	license: ProjectLicense | null;
	language_code: string;
	published_at: string | null;
	repo_slug: string;
	successor_project_id: string | null;
	forked_from_project_id: string | null;
	forked_from_commit_hash: string | null;
	osf_node_id: string | null;
	last_verified_at: string;
	created_at: string;
}

export interface ProjectOwner {
	full_name: string;
	affiliation: string | null;
	orcid_id?: string | null;
}

export interface ProjectWithOwner extends Project {
	owner: ProjectOwner | null;
}

/** A listed project returned by porch search, including the slugs used for labels. */
export interface ListedProject extends ProjectWithOwner {
	field_slug: string;
	subfield_slug: string | null;
	hit_rank: number;
}

export interface ProjectDraftInput {
	title: string;
	plain_english_summary: string;
	technical_abstract: string;
	field_id: string;
	subfield_id: string | null;
	license?: ProjectLicense | null;
	language_code?: string;
}

/** A clearly labeled translation of a project's plain-language summary. */
export interface ProjectSummaryTranslation {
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

/** A published manuscript, dataset, or supplement file linked to an immutable blob. */
export interface PublishedArtifact {
	id: string;
	project_id: string;
	commit_hash: string;
	path: string;
	oid: string;
	size_bytes: number;
	declared_mime: string | null;
	kind: ArtifactKind;
	license: ProjectLicense;
	language_code: string;
	takedown_state: TakedownState;
	takedown_notice: string | null;
	created_at: string;
}

/** Capability payload returned by the quiet-when-unset publishing-status probe. */
export interface PublishingStatus {
	enabled: boolean;
	moderation_enabled: boolean;
	web_upload_max_bytes: number;
	desktop_upload_max_bytes: number;
	project_quota_bytes: number;
}

/** Concern report submitted by a signed-in reader or donor (report_hash stays server-only). */
export interface ContentReport {
	id: string;
	project_id: string;
	artifact_id: string | null;
	reporter_id: string;
	category: ReportCategory;
	body: string;
	status: ReportStatus;
	created_at: string;
}

export interface ContentReportInput {
	project_id: string;
	artifact_id?: string | null;
	category: ReportCategory;
	body: string;
}

/** Append-only moderation audit entry visible to moderators and admins. */
export interface ModerationAction {
	id: string;
	project_id: string;
	artifact_id: string | null;
	report_id: string | null;
	actor_id: string;
	kind: ModerationActionKind;
	reason: string;
	public_notice: string | null;
	created_at: string;
}

/** One saved revision. The porch shows a friendly label, not this hash. */
export interface ProjectRevision {
	id: string;
	project_id: string;
	commit_hash: string;
	parent_hash: string | null;
	summary: string;
	author_id: string;
	is_milestone: boolean;
	created_at: string;
}

export interface ReviewThread {
	id: string;
	project_id: string;
	parent_id: string | null;
	commit_hash: string | null;
	author_id: string;
	category: ReviewCategory;
	body: string;
	status: ReviewStatus;
	created_at: string;
	author: { full_name: string } | null;
}

export interface ReviewDraftInput {
	project_id: string;
	category: ReviewCategory;
	body: string;
	commit_hash: string;
}

export interface ReviewReplyInput {
	project_id: string;
	parent_id: string;
	body: string;
}

export type HeartbeatSource = 'email' | 'osf';

export type HeartbeatState =
	'pending' | 'confirmed_active' | 'confirmed_paused' | 'recorded' | 'superseded';

/** Public activity row. Token hashes and signatures are not part of this shape. */
export interface ActivityHeartbeat {
	id: string;
	project_id: string;
	source: HeartbeatSource;
	state: HeartbeatState;
	summary: string;
	created_at: string;
}

export interface OsfFile {
	id: string;
	project_id: string;
	osf_file_id: string;
	name: string;
	path: string;
	size_bytes: number | null;
	modified_at: string | null;
	imported_at: string;
}

export interface OsfImportedFile {
	osf_file_id: string;
	name: string;
	path: string;
	size_bytes: number | null;
	modified_at: string | null;
}

/** Milestone release shown on the project page. Chain identifiers are not included. */
export interface Tranche {
	id: string;
	project_id: string;
	amount_usd: string;
	status: TrancheStatus;
	created_at: string;
	unlocked_at: string | null;
}

/** Bank transfer status for the project lead. Processor ids are not included. */
export interface Payout {
	id: string;
	project_id: string;
	tranche_id: string | null;
	amount_usd: string;
	status: PayoutStatus;
	created_at: string;
	updated_at: string;
}

/** Consent-gated co-author or contributor attribution on a study. */
export interface ProjectContributor {
	id: string;
	project_id: string;
	user_id: string;
	invited_by: string;
	role: ContributorRole;
	status: ContributorStatus;
	credit_order: number;
	contribution_note: string;
	created_at: string;
	responded_at: string | null;
	user?: {
		full_name: string;
		affiliation: string | null;
		orcid_id: string | null;
	} | null;
}

/** Public Stoa profile returned by search_researchers when inviting co-authors. */
export interface ResearcherCandidate {
	id: string;
	full_name: string;
	affiliation: string | null;
	orcid_id: string | null;
	role: UserRole;
}

/** Live discipline grant pool rollup. Never cache balances in IndexedDB. */
export interface FieldPoolSummary {
	field_id: string;
	field_slug: string;
	from_project_splits_usd: string;
	from_direct_gifts_usd: string;
	total_pool_usd: string;
	active_project_count: number;
	open_foundation_count: number;
}

/** Opted-in public supporter row for a direct field grant pool gift. */
export interface FieldPoolPublicSupporter {
	donor_name: string;
	subfield_slug: string | null;
	amount_usd: string;
	gifted_at: string;
}

/** Annual non-binding advisory priority cycle for field grant pools. */
export interface FieldPoolCycle {
	id: string;
	slug: string;
	title: string;
	status: PoolCycleStatus;
	opens_at: string;
	closes_at: string;
	created_at: string;
}

/** Public aggregate advisory count for an eligible project in a field pool cycle. */
export interface FieldPoolStanding {
	project_id: string;
	project_title: string;
	project_status: ProjectStatus;
	owner_name: string;
	advisory_vote_count: number;
}

/** Signed-in voter's private non-binding advisory signal for one field in one cycle. */
export interface FieldPoolVote {
	id: string;
	cycle_id: string;
	field_id: string;
	project_id: string;
	voter_id: string;
	rationale: string;
	created_at: string;
	updated_at: string;
}

/** Columns granted on `public.users` for public/session reads. */
export const PROFILE_SELECT_COLUMNS = 'id, orcid_id, full_name, affiliation, bio, role' as const;

/** Columns granted on `public.projects` for browser reads (excludes live escrow columns). */
export const PROJECT_SELECT_COLUMNS =
	'id, owner_id, title, plain_english_summary, technical_abstract, field_id, subfield_id, status, license, language_code, published_at, repo_slug, successor_project_id, forked_from_project_id, forked_from_commit_hash, osf_node_id, last_verified_at, created_at' as const;

export const LANGUAGE_CODE_REGEX = /^[a-z]{2}$/;

export function isProjectLicense(value: unknown): value is ProjectLicense {
	return value === 'cc-by-4.0' || value === 'cc0-1.0';
}

export function isLanguageCode(value: unknown): value is string {
	return typeof value === 'string' && LANGUAGE_CODE_REGEX.test(value);
}

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
	return typeof value === 'string' && UUID_REGEX.test(value);
}

/** Allow only HTTPS URLs, or plain HTTP on loopback during local development. */
export function isSafeHttpUrl(value: unknown): value is string {
	if (typeof value !== 'string' || value.length === 0) return false;
	try {
		const url = new URL(value);
		if (url.username || url.password) return false;
		if (url.protocol === 'https:') return true;
		if (url.protocol === 'http:') {
			return (
				url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]'
			);
		}
		return false;
	} catch {
		return false;
	}
}

/** Drop any escrow fields before a project is written to IndexedDB. */
export function withoutEscrow<T extends object>(row: T): T {
	const copy = { ...row } as T & Record<string, unknown>;
	delete copy.escrow_balance_usdc;
	delete copy.escrow_contract_address;
	delete copy.tx_hash;
	delete copy.stripe_payout_id;
	delete copy.stripe_event_id;
	delete copy.stripe_connect_account_id;
	return copy;
}
