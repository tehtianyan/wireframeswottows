// Client for the Go backend's /api/v1 REST surface. Separate from the
// Supabase client used for auth/participants — this is Go's API, which is
// its own trust boundary and does its own authorization.
import { supabase } from "@/integrations/supabase/client";
import type { OrgBranding } from "@/lib/brand";

interface Envelope<T> {
  success: boolean;
  data: T | null;
  message: string | null;
  error?: { code: string; message: string };
}

export class ApiError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Where the API lives. Empty in production and under `vercel dev`, so requests
 * go to the same origin exactly as before.
 *
 * Set VITE_API_BASE (e.g. http://localhost:3001) to point the UI at a
 * separately-run API — which is how the development database is tested without
 * copying .env.dev over .env. See cmd/devserver.
 */
export const API_BASE: string = import.meta.env["VITE_API_BASE"] ?? "";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const { data: sessionData } = await supabase.auth.getSession();
  const token = sessionData.session?.access_token;

  const requestInit: RequestInit = {
    method: init?.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init?.headers ?? {}),
    },
  };
  if (init?.body !== undefined) {
    requestInit.body = init.body;
  }

  const res = await fetch(`${API_BASE}/api/v1${path}`, requestInit);

  const envelope: Envelope<T> = await res.json();
  if (!envelope.success) {
    throw new ApiError(envelope.error?.code ?? "SERVER_ERROR", envelope.error?.message ?? "Request failed");
  }
  return envelope.data as T;
}

export function apiGet<T>(path: string): Promise<T> {
  return request<T>(path);
}

// Built imperatively rather than with a spread: `exactOptionalPropertyTypes`
// rejects an explicit `body: undefined` on RequestInit.
function withBody(method: string, body?: unknown): RequestInit {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  return init;
}

export function apiPost<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, withBody("POST", body));
}

export function apiPatch<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, withBody("PATCH", body));
}

export function apiPut<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, withBody("PUT", body));
}

export function apiDelete<T>(path: string): Promise<T> {
  return request<T>(path, { method: "DELETE" });
}

// ---- Types matching the Go JSON shapes ----

export interface FactorCategory {
  id: string;
  key: string;
  name: string;
  color_token: string;
  sort_order: number;
  guidance_text: string;
}

export interface RelationshipType {
  id: string;
  key: string;
  name: string;
  source_category_id: string;
  target_category_id: string;
  guidance_text: string;
}

export interface MethodologyStage {
  id: string;
  key: string;
  name: string;
  sequence_number: number;
  stage_type: "capture" | "prioritize" | "synthesize" | "relate" | "interpret" | "recommend" | "report" | "knowledge";
  config: Record<string, unknown>;
}

/**
 * A weight a methodology attaches to an object on a scale it defines.
 *
 * Voting is one instance: an unbounded scale with a budget spread across
 * objects. A maturity or likelihood rating is another: a bounded scale with
 * one agreed value per object. Mirrors pkg/weights.Definition.
 *
 * NEVER assume a range here. `scale_max` of null means unbounded, and the
 * bounds and step are whatever the methodology configured — 1-5, 0-100 in
 * fives, -3..+3. Render from these numbers, never from a constant.
 */
export interface WeightDefinition {
  id: string;
  key: string;
  name: string;
  /** An object kind: "factor", "synthesis", "insight", "recommendation". */
  applies_to: string;
  scale_min: number;
  scale_max: number | null;
  scale_step: number;
  /** Ordinal names covering every step, when the methodology supplies them. */
  scale_labels?: string[];
  constraint_type: "budget" | "single";
  constraint_total?: number;
  /**
   * What a budget is counted over: one pool for the workshop, or one per
   * factor category — "five votes per quadrant" (UAT b.vii).
   *
   * CONFIG, not a rule in the client. SWOT-TOWS votes per category and PESTLE
   * keeps one pool for its six; a screen that assumed either would be wrong
   * about the other.
   */
  constraint_scope: "workshop" | "category";
  /** True when `constraint_total` is this workshop's own, not the methodology's. */
  budget_is_overridden: boolean;
  per_participant: boolean;
  aggregate: "sum" | "mean" | "latest" | "min" | "max";
  allowed_roles: WorkshopRole[];
  guidance_text?: string;
  sort_order: number;
}

export interface WeightValue {
  weight_key: string;
  object_kind: string;
  object_id: string;
  user_id?: string;
  value: number;
}

export interface WeightAggregate {
  weight_key: string;
  object_id: string;
  object_kind: string;
  value: number;
  label?: string;
  voters: number;
}

/** The GROUP's figures for one weight, across everyone. */
export interface WeightParticipation {
  /** How many distinct people have allocated anything. */
  contributors: number;
  /** What they have allocated in total. */
  allocated: number;
}

export interface WeightsResponse {
  definitions: WeightDefinition[];
  /** The caller's own values, plus any that belong to the object itself. */
  mine: WeightValue[];
  totals: WeightAggregate[];
  /** Used budget per budget-constrained weight key. */
  spent: Record<string, number>;
  /**
   * The same figure split per factor category, for a budget counted per
   * category. Present only for those weights — a workshop-scoped budget is
   * fully answered by `spent`.
   *
   * SENT BY THE SERVER rather than derived here, although the capture board
   * holds both halves and could work it out. The client's figure is advisory
   * and Go's is the enforcement, so two derivations of one rule means the
   * board eventually offers a vote the server refuses.
   */
  spent_by_category: Record<string, Record<string, number>>;
  /**
   * Per weight key, how many people have allocated and how much. This is the
   * denominator a per-object voter count needs: "3 backers" means one thing
   * when 4 people have voted and another when 20 have, and a total cannot tell
   * them apart.
   */
  participation: Record<string, WeightParticipation>;
}

/** What the caller's position is after setting one weight. */
export interface WeightSummary {
  weight_key: string;
  used: number;
  budget?: number;
  remaining?: number;
}

/** The discrete values a bounded scale admits, in order. Empty when unbounded. */
export function weightSteps(d: WeightDefinition): number[] {
  if (d.scale_max === null) return [];
  const out: number[] = [];
  for (let v = d.scale_min; v <= d.scale_max + 1e-9; v += d.scale_step) {
    // Rounded to the step's own precision so 0.1 steps do not accumulate
    // binary floating-point drift down a long scale.
    out.push(Number(v.toFixed(6)));
  }
  return out;
}

/** The ordinal name for a value, when the methodology named its steps. */
export function weightLabel(d: WeightDefinition, value: number): string | undefined {
  if (!d.scale_labels?.length) return undefined;
  const i = Math.round((value - d.scale_min) / d.scale_step);
  return d.scale_labels[i];
}

export interface Methodology {
  id: string;
  key: string;
  name: string;
  factor_categories: FactorCategory[];
  stages: MethodologyStage[];
  relationship_types: RelationshipType[];
  /** Absent on older responses; treat as no weights rather than crashing. */
  weights?: WeightDefinition[];
}

export interface Workshop {
  id: string;
  workspace_id: string;
  methodology_id: string;
  name: string;
  description: string | null;
  objective: string | null;
  facilitator_id: string | null;
  status: string;
  votes_per_participant: number;
  created_at: string;
}

export interface WorkshopDetail extends Workshop {
  methodology: Methodology;
  /** The caller's own workshop role. Go re-checks every action regardless. */
  my_role: WorkshopRole;
}

export type WorkshopRole = "facilitator" | "participant" | "analyst" | "executive_viewer" | "observer";

/**
 * Mirrors `reviewerRoles` in pkg/handlers/factors.go.
 *
 * Since approval was removed from content (UAT a.iv) this answers two
 * narrower questions, and both are real: who may review a REPORT, which is
 * the only gate left; and who may edit content somebody else wrote (App Spec
 * §3.17), which is what the capture board has to mirror or it offers a drag
 * the server refuses.
 */
export const REVIEWER_ROLES: WorkshopRole[] = ["facilitator", "analyst"];
/** Mirrors `votingRoles` in pkg/handlers/votes.go. */
export const VOTING_ROLES: WorkshopRole[] = ["facilitator", "participant", "analyst"];

export const canReview = (role: WorkshopRole) => REVIEWER_ROLES.includes(role);
export const canVote = (role: WorkshopRole) => VOTING_ROLES.includes(role);

/**
 * The governance lifecycle every object type shares (App Spec §8), after
 * approval was removed on 2026-12-03 (UAT a.iv). Mirrors pkg/objects/lifecycle.go
 * and the CHECK added by 20261203100000.
 *
 * `submitted` IS THE RESTING STATE. Nothing is pending a decision, so a UI
 * that draws "in review" or "awaiting approval" from this is drawing it for
 * every object in the workshop.
 *
 * `archived` is what a note becomes when "Deduplicate and Fix" folds it into
 * a near-duplicate: kept, never deleted, so the merge can be undone and
 * nobody's contribution is thrown away. It is also what withdrawing something
 * means now — the only state that still changes how anything behaves.
 */
export type FactorState = "draft" | "submitted" | "archived";

export interface MethodologySummary {
  id: string;
  key: string;
  name: string;
  description: string;
  version: string;
  category_count: number;
  stage_count: number;
}

export interface VoteAllocation {
  factor_id: string;
  vote_value: number;
}

export interface VoteSummary {
  budget: number;
  used: number;
  remaining: number;
  allocations: VoteAllocation[];
}

export interface Activity {
  id: string;
  stage_key: string;
  title: string;
  /**
   * What to SHOW: not_started | in_progress | completed.
   *
   * DERIVED from the stage's content by the server, except when a facilitator
   * has closed the stage. `activities.status` was written once at workshop
   * creation and never updated, so every stage read NOT STARTED forever — see
   * pkg/handlers/stage_status.go for the split between derived progress and
   * decided completion.
   */
  status: string;
  /** Whether a facilitator has explicitly closed the stage. */
  marked_complete: boolean;
  /** How many objects exist in the stage — what `status` was derived from. */
  content_count: number;
}

export interface Factor {
  id: string;
  workshop_id: string;
  category_key: string;
  /** Author's display name, joined server-side so the board can show initials. */
  created_by_name?: string | null;
  title: string;
  description: string | null;
  created_by: string | null;
  state: FactorState;
  votes: number;
  /**
   * No `reviewed_by`/`reviewed_at`/`review_note`. The columns survive in
   * the database as the record of decisions that were really taken, but the
   * API stopped returning them with approval: every factor now rests at
   * `submitted`, so "reviewed by Jane" beside one would assert a status the
   * product no longer has.
   */
  created_at: string;
  /**
   * The capture board's hand-set order within a category, or null when the
   * note has never been placed by hand — in which case the board falls back
   * to creation order, oldest first.
   *
   * Deliberately read by the capture board ONLY. The prioritize stage, the
   * leaderboard and the report rank by weight, because a facilitator's visual
   * arrangement is not the group's priority decision.
   */
  board_position?: number | null;
}

export interface Workspace {
  id: string;
  name: string;
  role: string;
  can_create_workshops: boolean;
}

// ---- Reviewable analysis objects (Phase 2) ----
//
// Syntheses, relationships, insights and recommendations share one wire shape
// and one set of endpoints, driven by the server-side registry. The UI reads
// field definitions from /object-kinds rather than hardcoding them.

export type ObjectKindKey =
  | "synthesis"
  | "factor_relationship"
  | "initiative"
  | "insight"
  | "recommendation";

/** What a stage's objects may cite, read from methodology stage config. */
export type CitableKind = "factor" | "synthesis" | "factor_relationship" | "insight";

export interface ObjectField {
  name: string;
  label: string;
  /**
   * `date` is a calendar date, `decimal` a number that may have a fraction
   * (half a person-day is a real estimate), and `member` somebody on this
   * workshop's roster — the server checks the id really is a member.
   */
  type: "text" | "textarea" | "enum" | "int" | "date" | "decimal" | "member";
  required: boolean;
  options?: string[];
  /** What a person reads for each option, in the same order as `options`. */
  option_labels?: string[];
  help?: string;
  /** Bounds for an `int` or `decimal` field; the server enforces the same. */
  min?: number;
  max?: number;
  /**
   * A named section of the form rather than the main body. Delivery detail is
   * eight fields filled on the kanban long after the action was written;
   * inlining them would make the stage's create form a wall of inputs for
   * something typed in front of a room.
   */
  group?: string;
}

/** The form section holding what it takes to deliver an action. */
export const DELIVERY_FIELD_GROUP = "delivery";

export interface ObjectKind {
  key: ObjectKindKey;
  route: string;
  label: string;
  stage_type: string;
  /**
   * Stage types that may host this kind although none PRODUCES it. An
   * initiative has no stage of its own: it is created inside the relate
   * stage, so `stage_type` is "" and this carries the rule instead.
   */
  hosted_by?: string[];
  /** The config row this kind is scoped to, e.g. a TOWS quadrant. */
  type_col?: string;
  /** The kind carries `board_position` — a facilitator's hand-set rank. */
  ordered: boolean;
  /**
   * CONTAINMENT, not citation. An action belongs to exactly one initiative,
   * which is a column on the child — unlike `evidence`, which is
   * many-to-many and is what traceability walks.
   */
  parent?: { column: string; kind: ObjectKindKey };
  /**
   * Which workshop roles may create and edit this kind, RESOLVED by the server.
   *
   * Always present, never a default to work out here. The server fills it from
   * `Kind.Contributors()`, so a screen asks the catalogue instead of re-stating
   * the rule — two places answering one question is how the capture board came
   * to offer a stacking gesture Go refused with a 403.
   */
  contributor_roles: string[];
  title_required: boolean;
  /** Mirrors the column's NOT NULL — true for insights and recommendations,
   *  false for a theme, whose name carries the claim on its own. */
  description_required: boolean;
  description_label: string;
  fields: ObjectField[];
  evidence: { cites_kind: CitableKind }[];
  /**
   * Present for a kind whose evidence is an ordered pair in its own columns.
   *
   * `default_target` is what it pairs when the relate stage says nothing. WHAT
   * A GIVEN WORKSHOP PAIRS IS METHODOLOGY CONFIG — read `stage.config.pairs`,
   * not this: SWOT-TOWS pairs themes from 2026-11-06 while Business Model
   * Canvas and Transformation Planning still pair factors.
   */
  pairing?: { default_target: CitableKind };
}

export interface WorkObject {
  id: string;
  workshop_id: string;
  kind: ObjectKindKey;
  title: string | null;
  description: string | null;
  state: FactorState;
  generated_by: "human" | "ai" | "hybrid";
  confidence_score: number | null;
  created_by: string | null;
  /** No review fields — see the note on Factor. */
  created_at: string;
  fields: Record<string, unknown>;
  evidence: Partial<Record<CitableKind, string[]>>;
  source_id?: string;
  target_id?: string;
  relationship_type_id?: string;
  /**
   * Which kind each endpoint is — "factor" or "synthesis".
   *
   * PER ROW, not per stage. SWOT-TOWS pairs themes now, but relationships
   * created before that pair factors, and are analysis somebody did;
   * reading the pair kind from the stage's current config would render every
   * one of them with two empty endpoints.
   *
   * PER ENDPOINT, not per row, since a.ix: the axes rank notes and themes
   * together, so a pair can be one of each and no single field could describe
   * it.
   */
  source_kind?: CitableKind;
  target_kind?: CitableKind;
  /** The containing object's id, for a kind with a parent. */
  parent_id?: string;
  /** The facilitator's hand-set rank; null until somebody drags. */
  board_position?: number | null;
}

export interface WriteObjectInput {
  title?: string | null;
  description?: string | null;
  fields?: Record<string, unknown>;
  evidence?: Partial<Record<CitableKind, string[]>>;
  source_id?: string;
  target_id?: string;
  relationship_type_key?: string;
  /**
   * The containing object. Sending `null` clears it; omitting the key leaves
   * it alone, so a PATCH that renames an action cannot silently unparent it.
   */
  parent_id?: string | null;
}

export const objectKindsApi = {
  list: () => apiGet<ObjectKind[]>("/object-kinds"),
};

export const objectsApi = {
  list: (workshopId: string, route: string, state?: FactorState) =>
    apiGet<WorkObject[]>(`/workshops/${workshopId}/${route}${state ? `?state=${state}` : ""}`),
  create: (workshopId: string, route: string, input: WriteObjectInput) =>
    apiPost<{ id: string }>(`/workshops/${workshopId}/${route}`, input),
  update: (workshopId: string, route: string, objectId: string, input: WriteObjectInput) =>
    apiPatch<{ id: string }>(`/workshops/${workshopId}/${route}/${objectId}`, input),
  remove: (workshopId: string, route: string, objectId: string) =>
    apiDelete<{ id: string }>(`/workshops/${workshopId}/${route}/${objectId}`),
  /**
   * The facilitator's running order. THE WHOLE SCOPE IS SENT, not one move —
   * positions are rewritten 0..n-1 in a transaction, so it is idempotent and
   * two facilitators dragging at once resolve to one arrangement.
   */
  setOrder: (workshopId: string, route: string, input: { scope_id?: string; ids: string[] }) =>
    apiPut<{ ordered: number }>(`/workshops/${workshopId}/${route}/order`, input),
};

// ---- AI Strategy Assistant (Phase 3) ----
//
// Prompt templates are deliberately absent from every type here: they live on
// the server and the API never returns them.

/** Where an action is offered. App Spec §13.10-13.12 fixes this per function. */
export type AIScope = "stage" | "object" | "workshop";

/** The shape of what comes back, which decides the renderer. */
export type AIOutputKind = "suggestions" | "narrative" | "changeset";

export interface AIFunction {
  function_key: string;
  name: string;
  /** Empty for functions not tied to a stage type. */
  stage_type: string;
  /**
   * Which surface offers this action. UAT found Challenge and Explain Why on
   * the stage panel, where they have no object to act on and could only ever
   * produce output the panel then failed to render. The spec puts them on an
   * insight or recommendation card; this is how the client knows that.
   */
  scope: AIScope;
  /** Object registry keys an `object`-scoped action runs against. */
  applies_to: string[];
  output_kind: AIOutputKind;
}

export interface AIStatus {
  configured: boolean;
  /** Which model the server calls, from ANTHROPIC_MODEL. Not a secret. */
  model: string;
  limit_per_hour: number;
  used_this_hour: number;
  functions: AIFunction[];
  /**
   * True when this stage has a `changeset` prompt — the "Deduplicate and Fix"
   * tidy-up. Reported separately from `functions` because a changeset edits
   * existing notes rather than proposing new ones, so it is applied as tracked
   * changes rather than reviewed suggestion by suggestion. A methodology with
   * no such prompt row shows no button.
   */
  board_cleanup: boolean;
}

// ---- Board cleanup ("Deduplicate and Fix") ----

export type CleanupChangeType = "reword" | "move" | "merge";

export interface CleanupChange {
  id: string;
  change_type: CleanupChangeType;
  /**
   * What was tidied: a note on the capture board, or an action on the TOWS
   * matrix. The server derives it from which column the row carries, so the
   * two can never disagree.
   */
  object_kind: "factor" | "recommendation";
  object_id: string;
  /** Only what the change touched, so an undo restores exactly that. */
  before: Record<string, string>;
  after: Record<string, string>;
  reason: string | null;
  undone_at: string | null;
  object_title: string;
}

/** A change the model proposed and the server refused, with why. */
export interface CleanupSkip {
  change_type: CleanupChangeType;
  object_id: string;
  title: string;
  reason: string;
  refused: string;
}

export interface CleanupRun {
  id: string;
  stage_key: string | null;
  created_at: string;
  created_by: string;
  undone_at: string | null;
  changes: CleanupChange[];
  skipped: CleanupSkip[];
}

export type AIReviewStatus = "pending" | "accepted" | "edited" | "rejected";

export interface AIOutput {
  id: string;
  session_id: string;
  output_type: string;
  content: Record<string, unknown>;
  human_review_status: AIReviewStatus;
  prompt_version: string | null;
  stage_key: string | null;
  created_at: string;
  converted_object_type: string | null;
  converted_object_id: string | null;
}

export interface AIExecuteResult {
  session_id: string;
  output_id: string;
  output_type: string;
  content: Record<string, unknown>;
  human_review_status: AIReviewStatus;
}

/** Pulls the suggestion list out of an output, whatever key it is under. */
/**
 * The suggestions in an AI output, chosen DETERMINISTICALLY.
 *
 * Must stay identical to `suggestionsArray` in pkg/handlers/ai_context.go:
 * the accept call sends an INDEX into this array, and the server resolves that
 * index against its own copy. If the two disagreed about which array they were
 * reading, accepting a suggestion would create a different one.
 *
 * Keys are sorted rather than taken in object order, because the server reads
 * a Go map whose iteration order is randomised and cannot match JSON order.
 */
export function aiSuggestions(content: Record<string, unknown>): Record<string, unknown>[] {
  const arrayKeys = Object.keys(content ?? {})
    .filter((k) => Array.isArray((content ?? {})[k]))
    .sort();
  const first = arrayKeys[0];
  if (first === undefined) return [];
  return (content[first] ?? []) as Record<string, unknown>[];
}

/**
 * The single object a `narrative` output carries — a challenge, an explanation,
 * a summary. Chosen by the same sorted-key rule as aiSuggestions, for the same
 * reason: the server reads a Go map whose iteration order is randomised.
 *
 * Returning null is meaningful — it says this output is NOT a narrative, so the
 * caller should render it as suggestions instead of drawing an empty panel.
 */
export function aiNarrative(content: Record<string, unknown>): Record<string, unknown> | null {
  const objectKeys = Object.keys(content ?? {})
    .filter((k) => {
      const v = (content ?? {})[k];
      return v !== null && typeof v === "object" && !Array.isArray(v);
    })
    .sort();
  const first = objectKeys[0];
  if (first === undefined) return null;
  return content[first] as Record<string, unknown>;
}

export const aiApi = {
  status: (workshopId: string, stageKey?: string) =>
    apiGet<AIStatus>(`/workshops/${workshopId}/ai${stageKey ? `?stage_key=${stageKey}` : ""}`),
  execute: (
    workshopId: string,
    input: {
      stage_key: string;
      function_key: string;
      /** Required for an `object`-scoped function: the "Selected Object". */
      object_kind?: string;
      object_id?: string;
    },
  ) => apiPost<AIExecuteResult>(`/workshops/${workshopId}/ai/execute`, input),
  outputs: (workshopId: string, filters?: { status?: AIReviewStatus; stage_key?: string }) => {
    const qs = new URLSearchParams();
    if (filters?.status) qs.set("status", filters.status);
    if (filters?.stage_key) qs.set("stage_key", filters.stage_key);
    return apiGet<AIOutput[]>(`/workshops/${workshopId}/ai/outputs${qs.toString() ? `?${qs}` : ""}`);
  },
  review: (
    workshopId: string,
    outputId: string,
    input: { action: "accept" | "reject"; index?: number; stage_key?: string; overrides?: WriteObjectInput },
  ) => apiPost<{ id: string; human_review_status: AIReviewStatus; converted_object_id?: string }>(
    `/workshops/${workshopId}/ai/outputs/${outputId}/review`, input),

  /** Tidies the whole board and returns what it changed. Facilitators only. */
  cleanup: (workshopId: string, stageKey: string) =>
    apiPost<CleanupRun>(`/workshops/${workshopId}/cleanup`, { stage_key: stageKey }),
  cleanupRuns: (workshopId: string) =>
    apiGet<CleanupRun[]>(`/workshops/${workshopId}/cleanup/runs`),
  undoCleanupChange: (workshopId: string, changeId: string) =>
    apiPost<{ id: string; undone: boolean }>(
      `/workshops/${workshopId}/cleanup/changes/${changeId}/undo`, {}),
  undoCleanupRun: (workshopId: string, runId: string) =>
    apiPost<{ id: string; undone: number; refused: string[] }>(
      `/workshops/${workshopId}/cleanup/runs/${runId}/undo`, {}),
};

// ---- Reporting (Phase 4) ----

export type ReportState = "draft" | "submitted" | "approved" | "published" | "rejected" | "archived";

export type SectionType =
  | "narrative" | "bullet_list" | "table" | "object_list"
  | "category_matrix" | "pair_matrix" | "evidence_chain" | "appendix";

export interface ReportTypeOption {
  key: string;
  name: string;
  description: string;
  default: boolean;
  section_count: number;
  can_generate: boolean;
  /** Why it cannot be generated yet (App Spec §14.12). */
  missing: string[];
}

/** One weight's rolled-up figure on a report row. Mirrors handlers.WeightCell. */
export interface ReportWeightCell {
  name: string;
  value: number;
  label?: string;
  /**
   * How many people are behind the figure. A total alone reads as agreement,
   * and in a report going to an executive that is the misreading that matters.
   * Absent for a weight that is one agreed rating rather than per-participant.
   */
  voters?: number;
}

export interface ReportSectionItem {
  id: string;
  kind: CitableKind;
  title: string;
  body?: string;
  state: string;
  included: boolean;
  fields?: Record<string, unknown>;
  /** Present only when the section's source named weights to show. */
  weights?: Record<string, ReportWeightCell>;
}

export interface ReportSectionGroup {
  key: string;
  name: string;
  color_token?: string;
  source_name?: string;
  target_name?: string;
  items: ReportSectionItem[];
}

export interface ReportEvidenceChain {
  root: ReportSectionItem;
  supports: Record<string, ReportSectionItem[]>;
}

/** A column a rated table shows, named by the server in config order. */
export interface ReportWeightColumn {
  key: string;
  name: string;
}

export interface ReportSection {
  id: string;
  section_key: string;
  name: string;
  section_type: SectionType;
  sort_order: number;
  included: boolean;
  selectable: boolean;
  body: string | null;
  generated_by: "human" | "ai" | "hybrid";
  source: Record<string, unknown>;
  /** Present only when the section declared weights; the table's columns. */
  weight_columns?: ReportWeightColumn[];
  groups?: ReportSectionGroup[];
  items?: ReportSectionItem[];
  chains?: ReportEvidenceChain[];
}

export interface Report {
  id: string;
  workshop_id: string;
  title: string;
  report_type: string;
  state: ReportState;
  version: string;
  root_id: string;
  created_at: string;
  published_at: string | null;
  review_note: string | null;
}

export interface ReportDetail extends Report {
  sections: ReportSection[];
  /** True when content came from the publish-time snapshot, not live data. */
  from_snapshot: boolean;
}

export const reportsApi = {
  types: (workshopId: string) => apiGet<ReportTypeOption[]>(`/workshops/${workshopId}/report-types`),
  list: (workshopId: string) => apiGet<Report[]>(`/workshops/${workshopId}/reports`),
  get: (workshopId: string, reportId: string) =>
    apiGet<ReportDetail>(`/workshops/${workshopId}/reports/${reportId}`),
  create: (workshopId: string, input: { report_type: string; title?: string }) =>
    apiPost<{ id: string; state: ReportState }>(`/workshops/${workshopId}/reports`, input),
  updateSections: (workshopId: string, reportId: string,
    sections: { id: string; sort_order: number; included: boolean }[]) =>
    apiPut<{ id: string }>(`/workshops/${workshopId}/reports/${reportId}/sections`, { sections }),
  updateSection: (workshopId: string, reportId: string, sectionId: string, body: string | null) =>
    apiPatch<{ id: string; generated_by: string }>(
      `/workshops/${workshopId}/reports/${reportId}/sections/${sectionId}`, { body }),
  review: (workshopId: string, reportId: string, input: { action: "submit" | "approve" | "reject"; note?: string }) =>
    apiPost<{ id: string; state: ReportState }>(`/workshops/${workshopId}/reports/${reportId}/review`, input),
  publish: (workshopId: string, reportId: string) =>
    apiPost<{ id: string; state: ReportState; version: string }>(
      `/workshops/${workshopId}/reports/${reportId}/publish`),
  newVersion: (workshopId: string, reportId: string, bump: "minor" | "major") =>
    apiPost<{ id: string; version: string }>(
      `/workshops/${workshopId}/reports/${reportId}/versions`, { bump }),
  /** Server-rendered, self-contained HTML — the second export format. */
  exportHtmlUrl: (workshopId: string, reportId: string) =>
    `${API_BASE}/api/v1/workshops/${workshopId}/reports/${reportId}/export.html`,

  /**
   * Downloads the HTML export.
   *
   * This cannot be a plain `<a href download>`: the endpoint requires an
   * `Authorization: Bearer` header, and a browser navigation sends none, so
   * the server answered 401 and Chrome reported "Failed - Needs
   * authorisation". Fetching it with the token and saving the response as a
   * blob is what makes the download work at all.
   */
  downloadHtml: async (workshopId: string, reportId: string, filename: string) => {
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData.session?.access_token;
    const res = await fetch(reportsApi.exportHtmlUrl(workshopId, reportId), {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      // The endpoint answers with the standard envelope on failure.
      let message = `Export failed (${res.status})`;
      try {
        const body = (await res.json()) as Envelope<unknown>;
        if (body.error?.message) message = body.error.message;
      } catch {
        /* a non-JSON body leaves the status-code message in place */
      }
      throw new ApiError("EXPORT_FAILED", message);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoked on the next tick so the click has taken the URL first.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  },
};

// ---- Delivery board ----
//
// The kanban on the Reporting stage. Everything about it comes from the
// server's reading of stage config — the columns, their names, what the cards
// are called — so nothing here names a state or counts them.

export interface DeliveryState {
  key: string;
  name: string;
  description?: string;
}

export interface DeliveryGroup {
  id: string;
  title: string;
  type_key: string;
  type_name: string;
  position: number;
}

export interface DeliveryItem {
  id: string;
  title: string;
  description: string;
  /** Always a key the board has a column for; never empty. */
  state: string;
  /**
   * No `object_state`. It carried the governance lifecycle so unagreed work
   * was visibly unagreed; the board's own query excludes the only other state
   * there is now, so every row would have reported the same value. The server
   * stopped sending it.
   */
  group_id: string | null;
  group_title: string;
  type_key: string;
  type_name: string;
  /** Position across the whole board, not within a heading. */
  rank: number;
  priority: string;

  /**
   * What it takes to deliver it. ALL OPTIONAL — these are filled on the board,
   * often in the last ten minutes of a session, and a facilitator who skipped
   * them has not produced a broken action.
   *
   * Null rather than zero throughout: "nobody estimated this" and "this takes
   * no effort" are different answers, and a card printing "0 days" over an
   * estimate nobody made is the same defect as "not yet rated" printed over
   * work the room had rated.
   */
  owner_user_id: string | null;
  /** Resolved for display: the account's name, or the typed one. */
  owner_name: string;
  /** Present only for a real account — what Jira can assign on. */
  owner_email?: string;
  start_date: string | null;
  end_date: string | null;
  effort_person_days: number | null;
  value_amount: number | null;
  value_unit: string;
  value_basis: string;
}

export interface DeliveryBoard {
  kind: string;
  label: string;
  item_label: string;
  group_kind: string;
  states: DeliveryState[];
  exports: string[];
  groups: DeliveryGroup[];
  items: DeliveryItem[];
  can_move: boolean;
  weight_key?: string;
}

export const deliveryApi = {
  get: (workshopId: string, stageKey: string) =>
    apiGet<DeliveryBoard>(`/workshops/${workshopId}/delivery?stage_key=${encodeURIComponent(stageKey)}`),

  setState: (workshopId: string, objectId: string, stageKey: string, state: string) =>
    apiPut<{ id: string; state: string; state_name: string }>(
      `/workshops/${workshopId}/delivery/${objectId}?stage_key=${encodeURIComponent(stageKey)}`,
      { state },
    ),

  /**
   * Who owns an action, when it runs, what it costs and what it is worth.
   *
   * NOT `objectsApi.update`. That path freezes an APPROVED object — which is
   * right for a title the room signed off and wrong here, because the actions
   * most worth planning are precisely the agreed ones. Going through it meant
   * every save against an approved action was refused and the card went on
   * offering "Add owner, dates, effort, value" as though nothing had happened.
   * Delivery detail is decided after the decision to do the work, which is
   * why moving a card between columns already has its own endpoint too.
   */
  setPlan: (
    workshopId: string,
    objectId: string,
    stageKey: string,
    fields: Record<string, unknown>,
  ) =>
    apiPut<{ id: string; changed: number }>(
      `/workshops/${workshopId}/delivery/${objectId}/plan?stage_key=${encodeURIComponent(stageKey)}`,
      { fields },
    ),

  /**
   * Downloads the Jira import file. Same reasoning as the report's HTML
   * export: the endpoint needs an Authorization header and a plain
   * `<a href download>` navigation sends none, so it is fetched with the token
   * and saved as a blob.
   */
  downloadJira: async (workshopId: string, stageKey: string, filename: string) => {
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData.session?.access_token;
    const url =
      `${API_BASE}/api/v1/workshops/${workshopId}/delivery/export/jira.csv` +
      `?stage_key=${encodeURIComponent(stageKey)}`;
    const res = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) {
      let message = `Export failed (${res.status})`;
      try {
        const body = (await res.json()) as Envelope<unknown>;
        if (body.error?.message) message = body.error.message;
      } catch {
        /* a non-JSON body leaves the status-code message in place */
      }
      throw new ApiError("EXPORT_FAILED", message);
    }
    const blob = await res.blob();
    const href = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = href;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 0);
  },
};

// ---- Dashboard ----

export interface KindCount {
  kind: string;
  label: string;
  total: number;
}

export interface ActivityEvent {
  action: string;
  object_type: string;
  actor_name: string;
  new_state: string | null;
  created_at: string;
}

export interface DashboardWorkshop {
  id: string;
  name: string;
  status: string;
  methodology_name: string;
  my_role: WorkshopRole;
  stages_total: number;
  stages_complete: number;
  counts: KindCount[];
  first_stage_key: string;
}

export interface Dashboard {
  workshops: DashboardWorkshop[];
  awaiting_my_review: number;
  recent_activity: ActivityEvent[];
  /**
   * Things more than one of these workshops raised.
   *
   * COUNTED, NOT INTERPRETED. A term in the live themes and notes of two or
   * more workshops is a fact, and each row names the workshops and quotes one
   * thing each actually said. Calling the pattern "a systemic capability gap"
   * is a reading, and readings go through the assistant under review.
   */
  commonalities: Commonality[];
}

export interface Commonality {
  /** The shared word, in the spelling the rooms most often used. */
  term: string;
  /** Which workshops raised it — the list, because "four" invites "which?". */
  workshops: { id: string; name: string; example: string }[];
  /** Mentions across all of them: one per title, not per repetition. */
  mentions: number;
}

export interface HealthSignal {
  key: string;
  label: string;
  value: number;
  target: number;
  message: string;
}

export interface StageProgressItem {
  key: string;
  name: string;
  stage_type: string;
  sequence_number: number;
  status: string;
  item_count: number;
}

export interface CategoryCount {
  key: string;
  name: string;
  color_token: string;
  count: number;
}

export interface WorkshopSummary {
  counts: KindCount[];
  factors_by_category: CategoryCount[];
  stages: StageProgressItem[];
  participants: number;
  health_score: number;
  health_signals: HealthSignal[];
  recent_activity: ActivityEvent[];
  /**
   * What the room has produced and what is still waiting on somebody.
   *
   * THE SAME ANSWER THE BREAK-TIME SUMMARY IS GIVEN, from the same function
   * on the server — so the panel and the assistant cannot describe the same
   * workshop differently in front of a room.
   *
   * Optional because it is computed best-effort: a failure here must not take
   * down the counts, the stages and the health score the page is really for.
   */
  standing?: WorkshopStanding;
}

export interface StageStanding {
  key: string;
  name: string;
  stage_type: string;
  sequence_number: number;
  status: "not_started" | "in_progress" | "completed";
  items: number;
  /** A tool rather than a step in the room's path. */
  facilitator_only: boolean;
}

export interface ActionStanding {
  title: string;
  /** The delivery column, resolved — never a key with no column. */
  state: string;
  /** Empty when nobody has been named. */
  owner: string;
  /** True once any of the delivery detail has been filled in. */
  planned: boolean;
  group?: string;
}

export interface WorkshopStanding {
  stages: StageStanding[];
  /**
   * No `awaiting_review`. It counted submitted items per kind so a summary
   * could name which queue was blocked; with approval removed `submitted` is
   * the resting state, so the same count means "everything in the workshop"
   * and the sentence it produced would be a standing instruction to review
   * work that needs no reviewing. The prompt that read it was rewritten in
   * 20261203120000.
   */
  themes: number;
  /** How the themes are spread: the countable half of "emerging properties". */
  themes_by_category: Record<string, number>;
  initiatives: number;
  actions: ActionStanding[];
  actions_by_state: Record<string, number>;
  actions_unowned: number;
  participants: number;
  /** How many have actually put something in — the finding, not the roster. */
  contributed: number;
}

export const dashboardApi = {
  get: () => apiGet<Dashboard>("/dashboard"),
  workshopSummary: (workshopId: string) =>
    apiGet<WorkshopSummary>(`/workshops/${workshopId}/summary`),
};

/** Turns an audit action into something a person can read. */
export function describeActivity(e: ActivityEvent): string {
  const [object, verb] = e.action.split(".");
  // `approved` and `rejected` STAY. Approval was removed from content on
  // 2026-12-03, but `audit_events` keeps every decision ever taken and this
  // feed renders real history — dropping them would print a raw verb for the
  // months the Review Board existed. They are also still written today by the
  // report lifecycle, which is the one gate that remains.
  const readable: Record<string, string> = {
    created: "added", updated: "edited", deleted: "removed",
    approved: "approved", rejected: "rejected", voted: "voted on",
    published: "published", versioned: "created a new version of",
    executed: "ran the assistant for", accepted: "accepted an AI suggestion for",
    edited: "accepted an edited AI suggestion for", failed: "had an AI request fail for",
    sections_updated: "reordered", section_edited: "edited a section of",
  };
  const label = (object ?? "item").replace(/_/g, " ");
  return `${readable[verb ?? ""] ?? verb ?? "changed"} ${label}`;
}

// ---- Knowledge Workspace, notifications, administration (Phase 5) ----

export interface KnowledgeHit {
  object_kind: string;
  object_id: string;
  title: string;
  snippet: string;
  state: string;
  workshop_id: string;
  workshop_name: string;
  created_at: string;
  promoted: boolean;
  knowledge_id: string | null;
}

export interface TraceNode {
  object_kind: string;
  object_id: string;
  title: string;
  state: string;
}

export interface TraceResult {
  root: TraceNode;
  levels: Record<string, TraceNode[]>;
}

export interface KnowledgeAsset {
  id: string;
  workspace_id: string;
  object_kind: string;
  object_id: string;
  title: string;
  summary: string | null;
  state: "candidate" | "published" | "archived";
  tags: string[];
  workshop_name: string | null;
  promoted_at: string;
  published_at: string | null;
}

export interface KnowledgeSearchFilters {
  q?: string;
  object_type?: string;
  workshop_id?: string;
  date_from?: string;
  date_to?: string;
  promoted?: boolean;
}

export const knowledgeApi = {
  search: (f: KnowledgeSearchFilters) => {
    const qs = new URLSearchParams();
    if (f.q) qs.set("q", f.q);
    if (f.object_type) qs.set("object_type", f.object_type);
    if (f.workshop_id) qs.set("workshop_id", f.workshop_id);
    if (f.date_from) qs.set("date_from", f.date_from);
    if (f.date_to) qs.set("date_to", f.date_to);
    if (f.promoted) qs.set("promoted", "true");
    return apiGet<KnowledgeHit[]>(`/knowledge/search${qs.toString() ? `?${qs}` : ""}`);
  },
  trace: (objectType: string, objectId: string) =>
    apiGet<TraceResult>(`/knowledge/trace?object_type=${objectType}&object_id=${objectId}`),
  related: (objectType: string, objectId: string) =>
    apiGet<TraceNode[]>(`/knowledge/related?object_type=${objectType}&object_id=${objectId}`),
  assets: (state?: string) =>
    apiGet<KnowledgeAsset[]>(`/knowledge/assets${state ? `?state=${state}` : ""}`),
  promote: (input: { object_kind: string; object_id: string; summary?: string; tags?: string[] }) =>
    apiPost<{ id: string; state: string }>("/knowledge/assets", input),
  publish: (assetId: string) =>
    apiPost<{ id: string; state: string }>(`/knowledge/assets/${assetId}/publish`),
  remove: (assetId: string) => apiDelete<{ id: string }>(`/knowledge/assets/${assetId}`),
};

export interface Notification {
  id: string;
  notification_type: string;
  title: string;
  body: string | null;
  object_type: string | null;
  object_id: string | null;
  workshop_id: string | null;
  is_read: boolean;
  created_at: string;
}

export const notificationsApi = {
  list: (unreadOnly?: boolean) =>
    apiGet<Notification[]>(`/notifications${unreadOnly ? "?unread=true" : ""}`),
  markRead: (id: string) => apiPost<{ id: string }>(`/notifications/${id}/read`),
  markAllRead: () => apiPost<{ marked: number }>("/notifications/read-all"),
  remove: (id: string) => apiDelete<{ id: string }>(`/notifications/${id}`),
};

export interface AdminUser {
  id: string;
  email: string;
  display_name: string | null;
  // Two names for one role were a defect, not a hierarchy — see migration
  // 20261026100000. "Admin" is the platform administrator.
  global_role: "user" | "admin";
  status: "active" | "disabled";
  workshop_count: number;
  created_at: string;
}

// ---- Participants (now through Go, not PostgREST) ----

export type WorkshopRoleKey =
  | "facilitator"
  | "participant"
  | "analyst"
  | "executive_viewer"
  | "observer";

export interface Participant {
  user_id: string;
  email: string;
  name: string;
  role: WorkshopRoleKey;
  invited_at: string | null;
  joined_at: string | null;
  /**
   * Whether they have ever actually opened the workshop. Distinct from being on
   * the roster, and distinct again from being online right now — the panel used
   * to conflate all three and so reported everyone present at all times.
   */
  has_signed_in: boolean;
  factors_created: number;
  weights_set: number;
  /** False means the invite did not grant workspace access, so they are locked out. */
  in_workspace: boolean;
}

/** What an invite returns: a one-time link for the inviter to pass on. */
export interface InviteResult {
  user_id: string;
  email: string;
  role: WorkshopRoleKey;
  new_account: boolean;
  /**
   * How the credential actually reached them. "emailed" carries NO
   * invite_link, on purpose: GoTrue keeps one token per user, so showing a
   * second link would invalidate the one already in their inbox.
   */
  delivery?: "emailed" | "link";
  /** Set when delivery was "emailed". */
  emailed_to?: string;
  /**
   * Set when an email was asked for and could not be sent, so a link was
   * produced instead. The invite still worked — but somebody has to be told
   * the mail did not go, or they will assume it did and say nothing.
   */
  delivery_error?: string;
  invite_link?: string;
  link_type?: "invite" | "recovery";
  /** Set when access was granted but no link could be minted — says so plainly. */
  link_error?: string;
  /**
   * Set when Supabase SILENTLY rewrote the link's destination because ours is
   * not in the project's Redirect URLs. The link is real but goes to the wrong
   * place, which is indistinguishable from a working invite until the person
   * cannot open it — so it is surfaced to whoever is inviting.
   */
  link_warning?: string;
  /** Which sender actually carried it. See InviteResult.delivery_notice. */
  route?: "smtp" | "supabase" | "link";
  /**
   * Set when the invitation WAS emailed, but by Supabase's built-in template
   * rather than ours — because this server has no SMTP configured. That is
   * the message titled "Reset Your Password", which cannot name the inviter
   * or the workshop and reads as phishing. Surfaced because otherwise the
   * invite looks entirely successful and the recipient still gets the wrong
   * message, with nobody told why.
   */
  delivery_notice?: string;
}

export const participantsApi = {
  list: (workshopId: string) =>
    apiGet<Participant[]>(`/workshops/${workshopId}/participants`),
  invite: (workshopId: string, input: { email: string; name?: string; role: WorkshopRoleKey }) =>
    apiPost<InviteResult>(`/workshops/${workshopId}/participants`, input),
  setRole: (workshopId: string, userId: string, role: WorkshopRoleKey) =>
    apiPatch<{ user_id: string; role: WorkshopRoleKey }>(
      `/workshops/${workshopId}/participants/${userId}`, { role }),
  revoke: (workshopId: string, userId: string) =>
    apiDelete<{ user_id: string; state: string }>(
      `/workshops/${workshopId}/participants/${userId}`),

  archive: (workshopId: string) =>
    apiPost<{ id: string; status: string }>(`/workshops/${workshopId}/archive`, {}),
  unarchive: (workshopId: string, status?: string) =>
    apiPost<{ id: string; status: string }>(
      `/workshops/${workshopId}/unarchive`, status ? { status } : {}),
};

// ---- Platform IAM ----

export interface AdminWorkshop {
  id: string;
  name: string;
  status: string;
  workspace_name: string;
  methodology: string;
  facilitators: number;
  members: number;
  archived_at: string | null;
  created_at: string;
}

/**
 * Workspace access. Separate from a WORKSHOP role and easily mistaken for it:
 * this is the one that decides who may CREATE a workshop (App Spec §3.16).
 */
export interface AdminWorkspaceMember {
  user_id: string;
  email: string;
  name: string;
  role: string;
  /**
   * From the server, via authz.WorkspaceRoleMayCreateWorkshops — never
   * recomputed here. A second copy of the rule in TypeScript is the fourth
   * statement of it, and reducing that to one is the point of this screen.
   */
  can_create_workshops: boolean;
  status: string;
  workshop_count: number;
}

export interface AdminWorkspace {
  id: string;
  name: string;
  organization_name: string;
  workshop_count: number;
  members: AdminWorkspaceMember[];
}

export interface WorkspaceRoleOption {
  role: string;
  can_create_workshops: boolean;
}

export interface ResetLinkResult {
  id: string;
  email: string;
  expires_note: string;
  /** True when it was mailed; then there is deliberately no link to show. */
  emailed: boolean;
  emailed_to?: string;
  /** Present only when it could NOT be mailed, so somebody can pass it on. */
  reset_link?: string;
  delivery_error?: string;
  /** See InviteResult.link_warning — a destination Supabase overruled. */
  link_warning?: string;
}

/** SMTP as the server sees it. Carries no password — see mailer.Status. */
export interface MailStatus {
  configured: boolean;
  host: string;
  port: number;
  from: string;
  from_name: string;
  encryption: string;
}

export interface EmailTemplate {
  key: "participant_invite" | "password_reset" | "password_set_confirmation";
  subject: string;
  body: string;
  updated_at: string;
  updated_by: string;
  /** Placeholders this copy currently uses. */
  uses: string[];
  /** Every placeholder it MAY use. A save using anything else is refused. */
  allowed: string[];
}

export interface EmailDelivery {
  id: string;
  to_email: string;
  template_key: string;
  subject: string;
  status: "sent" | "failed" | "skipped";
  error: string;
  route: "smtp" | "supabase" | "link";
  created_at: string;
  workshop_name: string;
}

/** An organization plus its branding, for the admin picker. */
export interface AdminOrganization extends OrgBranding {
  workspace_count: number;
}

export const brandingApi = {
  /** The caller's brand. Empty organization_id means no single brand applies
   *  — they belong to several organizations, or to none. */
  mine: () => apiGet<OrgBranding>("/branding"),
  forWorkshop: (workshopId: string) =>
    apiGet<OrgBranding>(`/branding?workshop_id=${encodeURIComponent(workshopId)}`),
};

export const authApi = {
  /**
   * Ask for a password-reset link. PUBLIC — somebody who has forgotten their
   * password cannot authenticate to ask.
   *
   * The answer is deliberately the SAME whether or not the address has an
   * account, so this cannot be used to find out who your client's staff are.
   * Do not add a branch here that reports "no such account": the uniformity is
   * the security property, and the one place it could leak is the UI.
   */
  forgotPassword: (email: string) =>
    apiPost<{ message: string }>("/auth/forgot-password", { email }),

  /**
   * Confirm to somebody that their password is set and they are a participant.
   * Called right after a successful password change; the only address it can
   * reach is the caller's own, taken from their token.
   *
   * `sent: false` is a normal answer, not a failure — no SMTP configured, or
   * one already went out today. The onboarding succeeded either way, so the UI
   * must not present this as an error.
   */
  confirmPasswordSet: () =>
    apiPost<{ sent: boolean; to?: string; reason?: string }>("/me/password-set", {}),
};

export const adminApi = {
  users: () => apiGet<AdminUser[]>("/admin/users"),
  organizations: () => apiGet<AdminOrganization[]>("/admin/organizations"),
  /**
   * Null clears a field; omitting it leaves it alone. That distinction is the
   * reason the Go body uses pointers — "rename without touching the logo"
   * has to be expressible, and an absent field silently erasing content is a
   * bug this codebase has shipped once already (see cleanup's description).
   */
  setBranding: (
    orgId: string,
    input: {
      display_name?: string | null;
      logo_data_uri?: string | null;
      logo_filename?: string | null;
    },
  ) => apiPut<OrgBranding>(`/admin/organizations/${orgId}/branding`, input),
  createUser: (input: { email: string; name?: string; global_role?: string }) =>
    apiPost<InviteResult>("/admin/users", input),
  resetPassword: (userId: string) =>
    apiPost<ResetLinkResult>(`/admin/users/${userId}/reset-password`, {}),

  /** The invitation copy, plus whether mail is switched on at all. */
  emailTemplates: () =>
    apiGet<{ templates: EmailTemplate[]; mail: MailStatus }>("/admin/email-templates"),
  setEmailTemplate: (key: string, input: { subject?: string; body?: string }) =>
    apiPut<EmailTemplate>(`/admin/email-templates/${key}`, input),
  /**
   * Rendered THROUGH THE SAME renderer the send path uses — the branding
   * panel's lesson: a preview that computes its own answer is confidently
   * wrong. Unsaved edits may be passed so the effect is visible before
   * committing it.
   */
  previewEmailTemplate: (key: string, input?: { subject?: string; body?: string }) =>
    apiPost<{ subject: string; text: string; html: string }>(
      `/admin/email-templates/${key}/preview`, input ?? {}),
  /** Sends to the CALLER'S OWN address only. Never an arbitrary one. */
  testEmailTemplate: (key: string) =>
    apiPost<{ sent_to: string; subject: string; note: string }>(
      `/admin/email-templates/${key}/test`, {}),
  emailDeliveries: () => apiGet<EmailDelivery[]>("/admin/email-deliveries"),
  workshops: () => apiGet<AdminWorkshop[]>("/admin/workshops"),
  workshopParticipants: (workshopId: string) =>
    apiGet<Participant[]>(`/admin/workshops/${workshopId}/participants`),

  /**
   * Workspace access, with the role vocabulary and the create-workshop rule
   * supplied BY the server rather than restated here.
   */
  workspaces: () =>
    apiGet<{ workspaces: AdminWorkspace[]; roles: WorkspaceRoleOption[] }>("/admin/workspaces"),
  /**
   * An upsert: it changes an existing member's role and adds somebody who is in
   * no workspace at all, which is the state an account created from this page
   * starts in. There is no removal counterpart on purpose — dropping a
   * workspace membership revokes every workshop inside it at once.
   */
  setWorkspaceRole: (workspaceId: string, userId: string, role: string) =>
    apiPut<{
      workspace_id: string;
      user_id: string;
      role: string;
      previous_role?: string;
      can_create_workshops: boolean;
      unchanged?: boolean;
    }>(`/admin/workspaces/${workspaceId}/members/${userId}/role`, { role }),
  setRole: (userId: string, global_role: string) =>
    apiPut<{ id: string; global_role: string }>(`/admin/users/${userId}/role`, { global_role }),
  setStatus: (userId: string, status: "active" | "disabled") =>
    apiPost<{ id: string; status: string }>(`/admin/users/${userId}/status`, { status }),
  auditEvents: (filters?: { object_type?: string; actor_id?: string }) => {
    const qs = new URLSearchParams();
    if (filters?.object_type) qs.set("object_type", filters.object_type);
    if (filters?.actor_id) qs.set("actor_id", filters.actor_id);
    return apiGet<ActivityEvent[]>(`/audit-events${qs.toString() ? `?${qs}` : ""}`);
  },
};

// ---- Executive Dashboard (wireframe §10) ----

export interface ExecItem {
  id: string;
  title: string;
  body: string;
  workshop_id: string;
  workshop_name: string;
  extra?: string;
  evidence_count: number;
  promoted: boolean;
  created_at: string;
}

export interface ExecPortfolio {
  id: string;
  name: string;
  status: string;
  stages_complete: number;
  stages_total: number;
  recommendations: number;
}

export interface ExecAlert {
  severity: "attention" | "watch";
  title: string;
  detail: string;
}

export interface ExecTrend {
  period: string;
  count: number;
}

export interface ExecutiveBrief {
  workshops: number;
  themes: ExecItem[];
  insights: ExecItem[];
  recommendations: ExecItem[];
  risks: ExecItem[];
  alerts: ExecAlert[];
  portfolio: ExecPortfolio[];
  trend: ExecTrend[];
  /** Set when there is not enough history to claim a direction. */
  trend_note: string;
  published_reports: number;
  knowledge_assets: number;
}

export const executiveApi = {
  brief: () => apiGet<ExecutiveBrief>("/executive"),
};

export const methodologiesApi = {
  list: () => apiGet<MethodologySummary[]>("/methodologies"),
};

export const workspacesApi = {
  list: () => apiGet<Workspace[]>("/workspaces"),
};

export const workshopsApi = {
  list: () => apiGet<Workshop[]>("/workshops"),
  get: (id: string) => apiGet<WorkshopDetail>(`/workshops/${id}`),
  activities: (id: string) => apiGet<Activity[]>(`/workshops/${id}/activities`),

  /**
   * Open or close a stage. Facilitator only, and refused by the server for
   * anybody else — this is a boundary, not an affordance: closing a stage feeds
   * the health score, the executive dashboard and §8.30's gate on completing
   * the workshop.
   */
  /**
   * The per-workshop allowance a facilitator sets mid-session. `null` puts
   * the methodology's own number back rather than removing the budget.
   */
  setWeightBudget: (id: string, weightKey: string, total: number | null) =>
    apiPut<{ weight_key: string; constraint_total: number | null; overridden: boolean; already_over?: number }>(
      `/workshops/${id}/weights/${weightKey}/budget`,
      { constraint_total: total },
    ),
  setStageComplete: (id: string, stageKey: string, complete: boolean) =>
    apiPut<{ id: string; stage_key: string; status: string }>(
      `/workshops/${id}/stages/${stageKey}/complete`,
      { complete },
    ),

  create: (input: {
    workspace_id: string;
    name: string;
    methodology_key: string;
    description?: string;
    objective?: string;
  }) => apiPost<{ id: string; status: string }>("/workshops", input),

  factors: (id: string, filters?: { category?: string; state?: FactorState }) => {
    const qs = new URLSearchParams();
    if (filters?.category) qs.set("category", filters.category);
    if (filters?.state) qs.set("state", filters.state);
    const suffix = qs.toString() ? `?${qs}` : "";
    return apiGet<Factor[]>(`/workshops/${id}/factors${suffix}`);
  },
  createFactor: (id: string, input: { category_key: string; title: string; description?: string }) =>
    apiPost<{ id: string }>(`/workshops/${id}/factors`, input),
  /** `category_key` moves the factor — what dragging a note between quadrants does. */
  updateFactor: (
    id: string,
    factorId: string,
    input: { title?: string; description?: string; category_key?: string },
  ) => apiPatch<{ id: string }>(`/workshops/${id}/factors/${factorId}`, input),
  deleteFactor: (id: string, factorId: string) =>
    apiDelete<{ id: string }>(`/workshops/${id}/factors/${factorId}`),

  /**
   * The facilitator's hand-set order for one category on the capture board.
   *
   * The WHOLE category is sent, not one move: the server rewrites positions
   * 0..n-1 in a transaction, so a dropped request leaves the previous order
   * intact rather than a half-applied one, and two facilitators dragging at
   * once resolve to one arrangement rather than interleaving.
   */
  setFactorOrder: (id: string, categoryKey: string, factorIds: string[]) =>
    apiPut<{ category_key: string; ordered: number }>(`/workshops/${id}/factors/order`, {
      category_key: categoryKey,
      factor_ids: factorIds,
    }),

  votes: (id: string) => apiGet<VoteSummary>(`/workshops/${id}/votes`),
  setVote: (id: string, factorId: string, value: number) =>
    apiPut<VoteSummary>(`/workshops/${id}/factors/${factorId}/vote`, { value }),

  /** Every weight this methodology defines, plus the caller's values and the totals. */
  weights: (id: string) => apiGet<WeightsResponse>(`/workshops/${id}/weights`),

  /**
   * Sets one weight on one object. `kindRoute` is the URL segment — "factors"
   * for a factor, or an object kind's route such as "syntheses".
   *
   * A null value clears it. Zero does NOT clear, because zero is a legitimate
   * value on any scale whose minimum is zero.
   */
  setWeight: (
    id: string,
    kindRoute: string,
    objectId: string,
    weightKey: string,
    value: number | null,
  ) =>
    apiPut<WeightSummary>(
      `/workshops/${id}/${kindRoute}/${objectId}/weights/${weightKey}`,
      { value },
    ),
};
