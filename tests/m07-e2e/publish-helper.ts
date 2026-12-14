import { createHash, randomUUID } from "node:crypto";
import type { APIRequestContext, APIResponse } from "@playwright/test";

/**
 * M07 publish helper — the single seam between this harness and the public
 * activation endpoint.
 *
 * Everything up to (and including) approval goes through CMS API routes that
 * already exist: /api/v1/articles, /api/v1/articles/:id/revisions,
 * /submit and /approvals. The public activation call is isolated in
 * `publishToPublic` so the orchestrator can point it at the real route when it
 * lands; the specs treat a 404 there as a documented missing wire, never as a
 * harness failure.
 */

/**
 * TODO(heal): the M07 public activation route.
 *
 * The orchestrator wires `test:e2e:m07` after landing
 * POST /api/v1/articles/[id]/public/publish. That route is not part of this
 * lane's writable surface, so `publishToPublic` is the only place that knows
 * the URL and request shape. If the route is not mounted yet, callers get a
 * 404 response and the specs annotate it as a heal item instead of failing.
 */
export function publicPublishRoute(articleId: string): string {
  return `/api/v1/articles/${articleId}/public/publish`;
}

export function publicWithdrawRoute(articleId: string): string {
  return `/api/v1/articles/${articleId}/public/withdraw`;
}

export const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWM4IadxQk6DAUIBACAWBDmCyun5AAAAAElFTkSuQmCC",
  "base64",
);

export const SYNTHETIC_INFECTED_PNG = Buffer.concat([
  PNG_1X1,
  Buffer.from("SYNTHETIC-EICAR-MARKER", "ascii"),
]);

export const DESK_SCOPE_KEY = "desk:bangli";
/** Lowercase ASCII slug used by the synthetic layout section. */
export const SYNTHETIC_SECTION_KEY = "beranda-utama";

export interface ArticleMetadata {
  title: string;
  summary: string;
  seoTitle: string;
  seoDescription: string;
  articleType: string;
  riskFlags: string[];
  embargoAt: string | null;
}

export function defaultMetadata(title: string): ArticleMetadata {
  return {
    title,
    summary: "Ringkasan sintetis untuk E2E M07.",
    seoTitle: title,
    seoDescription: "Deskripsi SEO sintetis untuk E2E M07.",
    articleType: "news",
    riskFlags: [],
    embargoAt: null,
  };
}

export function paragraphDoc(text: string): {
  version: 1;
  blocks: Array<{
    type: "paragraph";
    text: Array<{ text: string; marks: unknown[] }>;
  }>;
} {
  return {
    version: 1,
    blocks: [{ type: "paragraph", text: [{ text, marks: [] }] }],
  };
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function jsonData<T>(response: APIResponse): Promise<T> {
  const body = (await response.json()) as { data?: T; error?: unknown };
  if (!response.ok() || body.data === undefined) {
    throw new Error(
      `Request failed ${response.status()}: ${JSON.stringify(body.error ?? body)}`,
    );
  }
  return body.data;
}

export interface CreatedArticle {
  id: string;
  slug: string;
}

export async function createArticle(
  request: APIRequestContext,
  prefix: string,
): Promise<CreatedArticle> {
  const slug = `${prefix}-${randomUUID().slice(0, 8)}`;
  const data = await jsonData<{ id: string }>(
    await request.post("/api/v1/articles", {
      data: {
        slug,
        deskScopeKey: DESK_SCOPE_KEY,
        title: `Sintetis ${prefix}`,
        summary: "Data sintetis untuk E2E M07.",
        articleType: "news",
      },
    }),
  );
  return { id: data.id, slug };
}

export async function articleVersion(
  request: APIRequestContext,
  articleId: string,
): Promise<number> {
  const data = await jsonData<{ version: number }>(
    await request.get(`/api/v1/articles/${articleId}`),
  );
  return data.version;
}

export interface PreviewSnapshot {
  id: string;
  revisionNo: number;
  title: string;
  summary: string;
  seoTitle: string;
  seoDescription: string;
  articleType: string;
  riskFlags: string[];
  embargoAt: string | null;
}

export async function articlePreview(
  request: APIRequestContext,
  articleId: string,
): Promise<PreviewSnapshot> {
  return jsonData<PreviewSnapshot>(
    await request.get(`/api/v1/articles/${articleId}/preview`),
  );
}

export interface UploadResult {
  assetId: string;
  intentId: string;
}

export async function uploadAsset(
  request: APIRequestContext,
  bytes: Buffer,
  name: string,
  expectedFormat = "png",
): Promise<UploadResult> {
  const intent = await jsonData<{
    id: string;
    uploadUrl: string;
    uploadMethod: string;
  }>(
    await request.post("/api/v1/media/uploads", {
      data: {
        expectedBytes: bytes.length,
        expectedFormat,
        expectedChecksum: sha256(bytes),
        kind: "image",
        deskScopeKey: DESK_SCOPE_KEY,
      },
    }),
  );

  const put = await request.fetch(intent.uploadUrl, {
    method: intent.uploadMethod,
    headers: { "content-type": "application/octet-stream" },
    data: bytes,
  });
  if (put.status() !== 200) {
    throw new Error(`S3Mock PUT for ${name} failed: ${put.status()}`);
  }

  const finalized = await jsonData<{ asset: { id: string } }>(
    await request.post(`/api/v1/media/uploads/${intent.id}/finalize`, {
      headers: { "idempotency-key": `m07-finalize-${randomUUID()}` },
      data: {},
    }),
  );
  return { assetId: finalized.asset.id, intentId: intent.id };
}

export async function mediaState(
  request: APIRequestContext,
  assetId: string,
): Promise<string> {
  const response = await request.get(`/api/v1/media/${assetId}`);
  if (!response.ok()) return `http-${response.status()}`;
  return (await jsonData<{ state: string }>(response)).state;
}

export async function waitForMediaState(
  request: APIRequestContext,
  assetId: string,
  expected: string,
  timeoutMs = 45_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "unknown";
  while (Date.now() < deadline) {
    last = await mediaState(request, assetId);
    if (last === expected) return;
    if (["rejected", "failed", "ready"].includes(last) && last !== expected) {
      throw new Error(`Media ${assetId} reached ${last}, expected ${expected}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  throw new Error(`Timed out waiting for media ${assetId}: last=${last}`);
}

export async function setMediaMetadata(
  request: APIRequestContext,
  assetId: string,
  version: number,
  caption: string,
): Promise<number> {
  const data = await jsonData<{ version: number }>(
    await request.patch(`/api/v1/media/${assetId}`, {
      headers: { "if-match": String(version) },
      data: {
        license: "CC-BY 4.0",
        credit: "Fotografer Sintetis E2E M07",
        altText: "Ilustrasi sintetis publikasi M07",
        caption,
      },
    }),
  );
  return data.version;
}

export type TaxonomyKind = "categories" | "tags" | "regions";

export async function createTaxonomyTerm(
  request: APIRequestContext,
  kind: TaxonomyKind,
  name: string,
  extra: Record<string, string> = {},
): Promise<string> {
  const slug = `${kind.slice(0, -1)}-m07-${randomUUID().slice(0, 8)}`;
  const data = await jsonData<{ id: string }>(
    await request.post(`/api/v1/taxonomy/${kind}`, {
      data: { slug, name, ...extra },
    }),
  );
  return data.id;
}

export interface MediaReferenceInput {
  asset: string;
  version: number;
  variant: string;
  checksum: string;
  license: string;
  credit: string;
  alt: string;
  caption: string;
  sourceNote: string;
}

export interface ClassificationInput {
  categoryId: string;
  regionId: string;
  tagId: string;
}

export interface SavedRevision {
  id: string;
  revisionNo: number;
}

export async function saveRevision(
  request: APIRequestContext,
  articleId: string,
  input: {
    baseRevisionId: string;
    content: unknown;
    metadata: ArticleMetadata;
    references?: {
      media: MediaReferenceInput[];
      taxonomy: {
        categories: Array<{ termId: string; isPrimary: boolean }>;
        regions: Array<{ termId: string; isPrimary: boolean }>;
        tags: string[];
      };
    };
  },
): Promise<SavedRevision> {
  const version = await articleVersion(request, articleId);
  const data = await jsonData<{ id: string; revisionNo: number }>(
    await request.post(`/api/v1/articles/${articleId}/revisions`, {
      headers: {
        "if-match": String(version),
        "content-type": "application/json",
      },
      data: {
        expectedVersion: version,
        baseRevisionId: input.baseRevisionId,
        content: input.content,
        metadata: input.metadata,
        ...(input.references ? { references: input.references } : {}),
      },
    }),
  );
  return { id: data.id, revisionNo: data.revisionNo };
}

export async function submitRevision(
  request: APIRequestContext,
  articleId: string,
  revisionId: string,
): Promise<void> {
  const version = await articleVersion(request, articleId);
  const response = await request.post(`/api/v1/articles/${articleId}/submit`, {
    headers: {
      "if-match": String(version),
      "content-type": "application/json",
    },
    data: { expectedVersion: version, revisionId },
  });
  if (!response.ok()) {
    throw new Error(
      `Submit failed ${response.status()}: ${await response.text()}`,
    );
  }
}

export async function approveRevision(
  request: APIRequestContext,
  articleId: string,
  revisionId: string,
): Promise<void> {
  const response = await request.post(
    `/api/v1/articles/${articleId}/approvals`,
    {
      headers: { "content-type": "application/json" },
      data: { revisionId, factsVerified: true },
    },
  );
  if (!response.ok()) {
    throw new Error(
      `Approval failed ${response.status()}: ${await response.text()}`,
    );
  }
}

/** Existing M04 publication entry point (v1/v2 defer path untouched by M07). */
export async function publishLegacy(
  request: APIRequestContext,
  articleId: string,
  revisionId: string,
): Promise<APIResponse> {
  const version = await articleVersion(request, articleId);
  return request.post(`/api/v1/articles/${articleId}/publish`, {
    headers: {
      "idempotency-key": `m07-legacy-${randomUUID()}`,
      "if-match": String(version),
      "content-type": "application/json",
    },
    data: { revisionId },
  });
}

/**
 * TODO(heal): single call site for M07 public activation.
 *
 * Returns the raw response so the specs can document a not-yet-mounted route
 * (404) without failing the harness. Once the orchestrator wires the real
 * route, tighten the assertions in browser.spec.ts to 201 + public read.
 */
export async function publishToPublic(
  request: APIRequestContext,
  articleId: string,
  input: { revisionId: string; section?: string },
): Promise<APIResponse> {
  const version = await articleVersion(request, articleId);
  return request.post(publicPublishRoute(articleId), {
    headers: {
      "idempotency-key": `m07-public-${randomUUID()}`,
      "if-match": String(version),
      "content-type": "application/json",
    },
    data: {
      revisionId: input.revisionId,
      ...(input.section ? { section: input.section } : {}),
    },
  });
}

/**
 * TODO(heal): M07 public withdrawal seam, same rule as `publishToPublic`.
 * A 404 documents a not-yet-mounted route; 2xx is verified by the caller.
 */
export async function withdrawPublic(
  request: APIRequestContext,
  articleId: string,
): Promise<APIResponse> {
  return request.post(publicWithdrawRoute(articleId), {
    headers: {
      "idempotency-key": `m07-public-withdraw-${randomUUID()}`,
      "content-type": "application/json",
    },
    data: { reason: "Penarikan publik sintetis E2E M07." },
  });
}

/** Existing legacy withdrawal route; guards that only published articles leave. */
export async function withdrawLegacy(
  request: APIRequestContext,
  articleId: string,
): Promise<APIResponse> {
  const version = await articleVersion(request, articleId);
  return request.post(`/api/v1/articles/${articleId}/withdrawals`, {
    headers: {
      "idempotency-key": `m07-withdraw-${randomUUID()}`,
      "if-match": String(version),
      "content-type": "application/json",
    },
    data: {
      reason: "Penarikan sintetis E2E M07.",
      noticeText: "Pemberitahuan sintetis penarikan E2E M07.",
    },
  });
}
