/**
 * Klien baca/tulis same-origin untuk layar editorial M04.
 *
 * Semua permintaan memakai cookie sesi CMS yang sudah ada (`credentials:
 * same-origin`) dan menembak rute /api/v1 yang sudah diterapkan. Tidak ada
 * data contoh di berkas ini; setiap nilai berasal dari respons layanan nyata.
 */

export interface ViewInfo {
  actor: { id: string; name: string };
  activeGrant: {
    role: "owner" | "admin" | "staff";
    scopeType: string;
    scopeKey: string;
  };
}

export interface ArticleMeta {
  id: string;
  slug: string;
  deskScopeKey: string;
  ownerUserId: string;
  workingRevisionId: string | null;
  workingRevisionNo: number | null;
  version: number;
  publicationState: string;
  updatedAt: string;
}

export interface ArticleList {
  items: ArticleMeta[];
  nextCursor: string | null;
}

export type ReviewState =
  "draft" | "in_review" | "changes_requested" | "approved" | "rejected";

export const REVIEW_STATE_LABEL: Record<ReviewState, string> = {
  draft: "Draf",
  in_review: "Dalam tinjauan",
  changes_requested: "Perubahan diminta",
  approved: "Disetujui",
  rejected: "Ditolak",
};

export interface RevisionAuthor {
  profileId: string;
  publicName: string;
  slug: string;
  order: number;
}

export interface Revision {
  id: string;
  articleId: string;
  revisionNo: number;
  baseRevisionId: string | null;
  schemaVersion: string;
  title: string;
  summary: string;
  seoTitle: string;
  seoDescription: string;
  articleType: string;
  riskFlags: string[];
  embargoAt: string | null;
  contentHash: string;
  creatorUserId: string;
  createdAt: string;
  authors: RevisionAuthor[];
  contributorUserIds: string[];
  content?: unknown;
}

export interface Preview extends Revision {
  reviewState: ReviewState;
  draftState: true;
}

export interface RevisionList {
  items: Revision[];
  nextCursor: string | null;
}

export interface DiffChange {
  field: string;
  kind: "added" | "removed" | "modified";
  before?: unknown;
  after?: unknown;
}

export interface DiffResult {
  fromRevisionNo: number;
  toRevisionNo: number;
  changes: DiffChange[];
}

export interface Assignment {
  id: string;
  articleId: string;
  assigneeUserId: string;
  assignerUserId: string;
  deadline: string | null;
  priority: "low" | "normal" | "high" | "urgent";
  state: "open" | "done" | "revoked";
  brief: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface AssignmentBoardItem extends Assignment {
  articleSlug: string;
  articleTitle: string;
  articleDeskScopeKey: string;
}

export interface Review {
  id: string;
  articleId: string;
  revisionId: string;
  reviewerUserId: string;
  decision: "submitted" | "commented" | "changes_requested" | "rejected";
  body: string;
  createdAt: string;
}

export interface ReviewQueueItem {
  articleId: string;
  articleSlug: string;
  articleTitle: string;
  articleDeskScopeKey: string;
  revisionId: string;
  revisionNo: number;
  reviewState: ReviewState;
  workflowVersion: number;
  updatedAt: string;
}

export type ApprovalStage = "standard" | "high1" | "high2" | "breaking2";

export const APPROVAL_STAGE_LABEL: Record<ApprovalStage, string> = {
  standard: "Persetujuan standar",
  high1: "Persetujuan risiko-tinggi 1",
  high2: "Persetujuan risiko-tinggi 2 (fakta terverifikasi)",
  breaking2: "Persetujuan breaking kedua (fakta terverifikasi)",
};

export interface Approval {
  id: string;
  articleId: string;
  revisionId: string;
  sealedDigest: string;
  policyVersion: string;
  stage: ApprovalStage;
  approverUserId: string;
  grantId: string;
  decision: "approved";
  decidedAt: string;
  factsVerified: boolean;
}

export interface ApprovalEvaluation {
  articleId: string;
  revisionId: string;
  sealedDigest: string;
  policyVersion: string;
  riskTier: "standard" | "high" | "breaking" | "sponsored";
  requiredStages: ApprovalStage[];
  recordedStages: ApprovalStage[];
  missingStages: ApprovalStage[];
  approvals: Approval[];
  isCurrentWorkingRevision: boolean;
  reviewState: ReviewState;
  stalePolicy: boolean;
  blocked: boolean;
  blockedReason: string | null;
  stageComplete: boolean;
  approvalComplete: boolean;
}

export interface Schedule {
  id: string;
  articleId: string;
  revisionId: string;
  sealedDigest: string;
  requesterUserId: string;
  grantId: string;
  policyVersion: string;
  runAt: string;
  idempotencyKey: string;
  state: "active" | "cancelled" | "executed" | "blocked" | "failed";
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  attemptCount: number;
  lastError: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface FreezeStatus {
  scopeKey: string;
  frozen: boolean;
  freezeEpoch: number;
  frozenByUserId: string | null;
  frozenAt: string | null;
  reason: string;
  initialized: boolean;
}

export interface UnfreezeResult {
  status: FreezeStatus;
  unfrozen: boolean;
  freezeEpoch: number;
  approvals: Array<{ userId: string; role: "owner" | "admin" }>;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fieldErrors?: Record<string, string[]>;

  constructor(
    status: number,
    code: string,
    message: string,
    fieldErrors?: Record<string, string[]>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (fieldErrors) this.fieldErrors = fieldErrors;
  }
}

interface Envelope<T> {
  data?: T;
  error?: {
    code?: string;
    message?: string;
    fieldErrors?: Record<string, string[]>;
  };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("accept", "application/json");
  if (init?.body) headers.set("content-type", "application/json");
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      credentials: "same-origin",
      headers,
    });
  } catch {
    throw new ApiError(
      0,
      "NETWORK_UNAVAILABLE",
      "Layanan tidak dapat dihubungi.",
    );
  }

  let payload: Envelope<T> | null;
  try {
    payload = (await response.json()) as Envelope<T>;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    throw new ApiError(
      response.status,
      payload?.error?.code ?? "UNKNOWN_ERROR",
      payload?.error?.message ?? "Permintaan gagal.",
      payload?.error?.fieldErrors,
    );
  }
  if (!payload || payload.data === undefined) {
    throw new ApiError(
      response.status,
      "EMPTY_RESPONSE",
      "Layanan mengembalikan respons kosong.",
    );
  }
  return payload.data;
}

function withMatch(version: number): Record<string, string> {
  return { "if-match": String(version) };
}

export function describeApiError(error: unknown): {
  tone: "denied" | "unavailable" | "validation" | "conflict";
  message: string;
} {
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return { tone: "denied", message: "Sesi tidak valid. Masuk kembali." };
    }
    if (error.status === 403) {
      return {
        tone: "denied",
        message: "Akses ditolak untuk tindakan ini.",
      };
    }
    if (error.status === 409) {
      return { tone: "conflict", message: error.message };
    }
    if (error.status === 422 || error.status === 400) {
      const field = error.fieldErrors
        ? Object.values(error.fieldErrors).flat()[0]
        : undefined;
      return {
        tone: "validation",
        message: field ?? error.message,
      };
    }
    if (error.status === 0 || error.status >= 500) {
      return { tone: "unavailable", message: error.message };
    }
    return { tone: "unavailable", message: error.message };
  }
  return {
    tone: "unavailable",
    message: "Terjadi kesalahan yang tidak terduga.",
  };
}

// ---- Reads ----

export function listArticles(
  scope: "own" | "desk" | "all",
): Promise<ArticleList> {
  return request<ArticleList>(`/api/v1/articles?limit=50&scope=${scope}`);
}

export function getArticle(articleId: string): Promise<ArticleMeta> {
  return request<ArticleMeta>(`/api/v1/articles/${articleId}`);
}

export function listRevisions(articleId: string): Promise<RevisionList> {
  return request<RevisionList>(`/api/v1/articles/${articleId}/revisions`);
}

export function getRevision(
  articleId: string,
  revisionNo: number,
): Promise<Revision> {
  return request<Revision>(
    `/api/v1/articles/${articleId}/revisions/${revisionNo}`,
  );
}

export function getPreview(
  articleId: string,
  revisionNo?: number,
): Promise<Preview> {
  const query =
    revisionNo === undefined
      ? ""
      : `?revision=${encodeURIComponent(revisionNo)}`;
  return request<Preview>(`/api/v1/articles/${articleId}/preview${query}`);
}

export function diffRevisions(
  articleId: string,
  from: number,
  to: number,
): Promise<DiffResult> {
  return request<DiffResult>(
    `/api/v1/articles/${articleId}/diff?from=${from}&to=${to}`,
  );
}

export function listArticleAssignments(
  articleId: string,
): Promise<Assignment[]> {
  return request<Assignment[]>(`/api/v1/articles/${articleId}/assignments`);
}

export function listAssignmentBoard(options?: {
  state?: "open" | "done" | "revoked" | "all";
}): Promise<AssignmentBoardItem[]> {
  const state = options?.state ?? "open";
  return request<AssignmentBoardItem[]>(
    `/api/v1/assignments?state=${state}&limit=100`,
  );
}

export function listReviews(articleId: string): Promise<Review[]> {
  return request<Review[]>(`/api/v1/articles/${articleId}/reviews`);
}

export function listReviewQueue(): Promise<ReviewQueueItem[]> {
  return request<ReviewQueueItem[]>("/api/v1/reviews/queue");
}

export function getApprovalState(
  articleId: string,
  revisionId?: string,
): Promise<ApprovalEvaluation> {
  const query = revisionId
    ? `?revisionId=${encodeURIComponent(revisionId)}`
    : "";
  return request<ApprovalEvaluation>(
    `/api/v1/articles/${articleId}/approvals${query}`,
  );
}

export function listSchedules(articleId: string): Promise<Schedule[]> {
  return request<Schedule[]>(`/api/v1/articles/${articleId}/schedule`);
}

export function getFreezeStatus(scopeKey: string): Promise<FreezeStatus> {
  return request<FreezeStatus>(
    `/api/v1/system/freeze?scopeKey=${encodeURIComponent(scopeKey)}`,
  );
}

// ---- Writes ----

export function submitForReview(
  articleId: string,
  input: { expectedVersion: number; revisionId: string; note?: string },
): Promise<unknown> {
  const { expectedVersion, revisionId, note } = input;
  return request(`/api/v1/articles/${articleId}/submit`, {
    method: "POST",
    headers: withMatch(expectedVersion),
    body: JSON.stringify({
      expectedVersion,
      revisionId,
      ...(note ? { note } : {}),
    }),
  });
}

export function decideReview(
  articleId: string,
  input: {
    expectedVersion: number;
    revisionId: string;
    decision: "changes_requested" | "rejected" | "commented";
    reason?: string;
    body?: string;
  },
): Promise<unknown> {
  const { expectedVersion, revisionId, decision, reason, body } = input;
  return request(`/api/v1/articles/${articleId}/reviews`, {
    method: "POST",
    headers: withMatch(expectedVersion),
    body: JSON.stringify({
      expectedVersion,
      revisionId,
      decision,
      ...(reason !== undefined ? { reason } : {}),
      ...(body !== undefined ? { body } : {}),
    }),
  });
}

export function recordApproval(
  articleId: string,
  input: {
    revisionId: string;
    stage?: ApprovalStage;
    factsVerified?: boolean;
  },
): Promise<unknown> {
  return request(`/api/v1/articles/${articleId}/approvals`, {
    method: "POST",
    body: JSON.stringify({
      revisionId: input.revisionId,
      ...(input.stage ? { stage: input.stage } : {}),
      ...(input.factsVerified ? { factsVerified: true } : {}),
    }),
  });
}

export function assignArticle(
  articleId: string,
  input: {
    expectedVersion: number;
    assigneeUserId: string;
    deadline?: string | null;
    priority?: "low" | "normal" | "high" | "urgent";
    brief?: string;
  },
): Promise<Assignment> {
  return request<Assignment>(`/api/v1/articles/${articleId}/assignments`, {
    method: "POST",
    headers: withMatch(input.expectedVersion),
    body: JSON.stringify({
      expectedVersion: input.expectedVersion,
      assigneeUserId: input.assigneeUserId,
      deadline: input.deadline ?? null,
      priority: input.priority ?? "normal",
      brief: input.brief ?? "",
    }),
  });
}

export function revokeAssignment(
  articleId: string,
  assignmentId: string,
  input: { expectedVersion: number; reason: string },
): Promise<Assignment> {
  const { expectedVersion, reason } = input;
  return request<Assignment>(
    `/api/v1/articles/${articleId}/assignments/${assignmentId}`,
    {
      method: "DELETE",
      headers: withMatch(expectedVersion),
      body: JSON.stringify({ expectedVersion, reason }),
    },
  );
}

export function createSchedule(
  articleId: string,
  input: { revisionId: string; runAt: string; idempotencyKey: string },
): Promise<{ schedule: Schedule; replayed: boolean }> {
  return request(`/api/v1/articles/${articleId}/schedule`, {
    method: "POST",
    headers: { "idempotency-key": input.idempotencyKey },
    body: JSON.stringify({
      revisionId: input.revisionId,
      runAt: input.runAt,
    }),
  });
}

export function cancelSchedule(
  articleId: string,
  scheduleId: string,
  input: { expectedVersion: number; reason: string },
): Promise<Schedule> {
  const { expectedVersion, reason } = input;
  return request<Schedule>(
    `/api/v1/articles/${articleId}/schedule/${scheduleId}`,
    {
      method: "DELETE",
      headers: withMatch(expectedVersion),
      body: JSON.stringify({ reason }),
    },
  );
}

export function freezeScope(input: {
  scopeKey: string;
  reason: string;
}): Promise<FreezeStatus> {
  return request<FreezeStatus>("/api/v1/system/freeze", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function approveUnfreeze(input: {
  scopeKey: string;
  note?: string;
}): Promise<UnfreezeResult> {
  return request<UnfreezeResult>("/api/v1/system/freeze/unfreeze", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

// ---- Presentation helpers ----

export function formatDateTime(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("id-ID", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Makassar",
  }).format(date);
}

export function formatDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("id-ID", {
    dateStyle: "medium",
    timeZone: "Asia/Makassar",
  }).format(date);
}

export function toIsoWithOffset(localValue: string): string | null {
  if (!localValue) return null;
  const date = new Date(localValue);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

export function newIdempotencyKey(): string {
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `ui-tinjauan-${random}`;
}

export function contentBlocks(content: unknown): string[] {
  if (!content || typeof content !== "object") return [];
  const blocks = (content as { blocks?: unknown }).blocks;
  if (!Array.isArray(blocks)) return [];
  return blocks.map((block) => {
    if (!block || typeof block !== "object") return "";
    const record = block as { text?: unknown };
    if (!Array.isArray(record.text)) {
      return typeof record.text === "string" ? record.text : "";
    }
    return record.text
      .map((span) =>
        span &&
        typeof span === "object" &&
        typeof (span as { text?: unknown }).text === "string"
          ? (span as { text: string }).text
          : "",
      )
      .join("");
  });
}
