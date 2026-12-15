import "server-only";

import { sql } from "drizzle-orm";
import type { CmsDatabase } from "@ibb/db";
import { hasDisallowedControlChars } from "@ibb/domain";
import { AuthHttpError } from "./security.js";
import { resolvePublishedArticle } from "./public-delivery.js";
import type { SqlExecutor } from "./serve-incidents.js";

const INTERNAL_PATH_RE = /^\/[a-z0-9/_.-]*$/;
const searchRateBuckets = new Map<string, { count: number; resetAt: number }>();

function enforceSearchRateLimit(clientKey: string): void {
  const nowMs = Date.now();
  const bucket = searchRateBuckets.get(clientKey);
  if (bucket && bucket.resetAt > nowMs) {
    if (bucket.count >= 60) {
      throw new AuthHttpError(
        429,
        "RATE_LIMITED",
        "Search rate limit exceeded.",
      );
    }
    bucket.count += 1;
  } else {
    searchRateBuckets.set(clientKey, { count: 1, resetAt: nowMs + 60_000 });
  }
}

const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(input: string): string {
  return input.replace(/[&<>"']/g, (ch) => HTML_ENTITIES[ch] ?? ch);
}

export function buildSafeHighlight(text: string, query: string): string {
  const escapedText = escapeHtml(text);
  const tokens = query
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 5)
    .map((t) => escapeHtml(t).toLowerCase());
  if (tokens.length === 0) return escapedText;

  const lower = escapedText.toLowerCase();
  let out = "";
  let cursor = 0;
  while (cursor < escapedText.length) {
    let bestIdx = -1;
    let bestLen = 0;
    for (const token of tokens) {
      const idx = lower.indexOf(token, cursor);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
        bestIdx = idx;
        bestLen = token.length;
      }
    }
    if (bestIdx === -1) {
      out += escapedText.slice(cursor);
      break;
    }
    out += escapedText.slice(cursor, bestIdx);
    out += `<mark>${escapedText.slice(bestIdx, bestIdx + bestLen)}</mark>`;
    cursor = bestIdx + bestLen;
  }
  return out;
}

export interface SearchHitDto {
  articleId: string;
  slug: string;
  urlPath: string;
  title: string;
  titleHighlight: string;
  summaryHighlight: string;
  categorySlug: string;
  regionSlug: string | null;
  publishedAt: string;
}

export async function searchPublishedArticles(
  publicDb: CmsDatabase,
  input: {
    q: string;
    categorySlug?: string | null;
    regionSlug?: string | null;
    sort?: "relevance" | "latest";
    page?: number;
    limit?: number;
  },
  clientKey: string,
): Promise<{
  items: SearchHitDto[];
  page: number;
  limit: number;
  total: number;
  latencyMs: number;
}> {
  const startedAt = Date.now();
  enforceSearchRateLimit(clientKey);

  const q = input.q.normalize("NFC").trim();
  if (q.length === 0 || q.length > 120 || hasDisallowedControlChars(q)) {
    throw new AuthHttpError(
      422,
      "INVALID_SEARCH_QUERY",
      "Search query is invalid.",
    );
  }

  const page = Math.min(50, Math.max(1, Math.floor(input.page ?? 1)));
  const limit = Math.min(20, Math.max(1, Math.floor(input.limit ?? 10)));
  const offset = (page - 1) * limit;
  const sort = input.sort === "latest" ? "latest" : "relevance";
  const likePattern = `%${q.replace(/[%_\\]/g, "\\$&")}%`;

  const rows = await publicDb.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '1000ms'`);
    const conditions: ReturnType<typeof sql>[] = [
      sql`pa.withdrawn_at IS NULL`,
      sql`(s.search_tsv @@ plainto_tsquery('indonesian', ${q}) OR s.title ILIKE ${likePattern} OR s.summary ILIKE ${likePattern})`,
    ];
    if (input.categorySlug) {
      conditions.push(sql`s.category_slug = ${input.categorySlug}`);
    }
    if (input.regionSlug) {
      conditions.push(sql`s.region_slug = ${input.regionSlug}`);
    }
    const whereClause = sql.join(conditions, sql` AND `);
    const orderClause =
      sort === "latest"
        ? sql`s.published_at DESC, s.article_id DESC`
        : sql`ts_rank_cd(s.search_tsv, plainto_tsquery('indonesian', ${q})) DESC, s.published_at DESC, s.article_id DESC`;

    const res = await tx.execute(sql`
      SELECT s.article_id, s.slug, s.title, s.summary, s.category_slug,
             s.region_slug, s.published_at,
             count(*) OVER()::integer AS total_count
        FROM public_read.search_articles_index s
        JOIN public_read.published_articles pa ON pa.article_id = s.article_id
       WHERE ${whereClause}
       ORDER BY ${orderClause}
       LIMIT ${limit}
      OFFSET ${offset}
    `);
    return res.rows as unknown as Array<{
      article_id: string;
      slug: string;
      title: string;
      summary: string;
      category_slug: string;
      region_slug: string | null;
      published_at: Date | string;
      total_count: number;
    }>;
  });

  const total = rows[0]?.total_count ?? 0;
  const items: SearchHitDto[] = rows.map((row) => ({
    articleId: row.article_id,
    slug: row.slug,
    urlPath: `/artikel/${row.slug}`,
    title: row.title,
    titleHighlight: buildSafeHighlight(row.title, q),
    summaryHighlight: buildSafeHighlight(row.summary, q),
    categorySlug: row.category_slug,
    regionSlug: row.region_slug,
    publishedAt: new Date(row.published_at).toISOString(),
  }));

  return {
    items,
    page,
    limit,
    total,
    latencyMs: Date.now() - startedAt,
  };
}

export async function suggestSearchTerms(
  publicDb: CmsDatabase,
  qRaw: string,
  clientKey: string,
): Promise<Array<{ title: string; slug: string; urlPath: string }>> {
  enforceSearchRateLimit(clientKey);
  const q = qRaw.normalize("NFC").trim();
  if (q.length < 2 || q.length > 64 || hasDisallowedControlChars(q)) {
    throw new AuthHttpError(
      422,
      "INVALID_SEARCH_QUERY",
      "Suggest query is invalid.",
    );
  }
  const likePattern = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
  const rows = await publicDb.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '1000ms'`);
    const res = await tx.execute(sql`
      SELECT s.title, s.slug
        FROM public_read.search_articles_index s
        JOIN public_read.published_articles pa ON pa.article_id = s.article_id
       WHERE pa.withdrawn_at IS NULL
         AND s.title ILIKE ${likePattern}
       ORDER BY s.published_at DESC, s.article_id DESC
       LIMIT 8
    `);
    return res.rows as unknown as Array<{ title: string; slug: string }>;
  });
  return rows.map((r) => ({
    title: r.title,
    slug: r.slug,
    urlPath: `/artikel/${r.slug}`,
  }));
}

export async function resolvePublicArticleBySlug(
  publicDb: SqlExecutor,
  slug: string,
) {
  const cleanSlug = slug.trim();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cleanSlug)) return null;
  const res = await publicDb.execute(sql`
    SELECT article_id
      FROM public_read.published_articles
     WHERE withdrawn_at IS NULL
       AND payload->>'slug' = ${cleanSlug}
     LIMIT 1
  `);
  const row = res.rows[0] as { article_id?: string } | undefined;
  if (!row?.article_id) return null;
  const article = await resolvePublishedArticle(publicDb, row.article_id);
  if (!article) return null;

  const notesRes = await publicDb.execute(sql`
    SELECT id, revision_no, note_kind, note, published_at
      FROM public_read.public_correction_notes
     WHERE article_id = ${article.articleId}::uuid
     ORDER BY published_at DESC
     LIMIT 10
  `);
  return {
    article,
    correctionNotes: notesRes.rows,
  };
}

export async function registerOneHopRedirect(
  cmsDb: SqlExecutor,
  fromPath: string,
  toPath: string,
  statusCode: 301 | 308 = 301,
): Promise<void> {
  if (
    !INTERNAL_PATH_RE.test(fromPath) ||
    !INTERNAL_PATH_RE.test(toPath) ||
    fromPath.startsWith("//") ||
    toPath.startsWith("//") ||
    fromPath === toPath
  ) {
    throw new AuthHttpError(
      422,
      "UNSAFE_REDIRECT",
      "Redirect must be a valid internal path.",
    );
  }

  // One-hop rule & cycle prevention (SEC-12): toPath cannot itself be a redirected source,
  // and fromPath cannot be the target of an existing redirect.
  const chainCheck = await cmsDb.execute(sql`
    SELECT from_path, to_path
      FROM public_read.public_redirects
     WHERE from_path = ${toPath} OR to_path = ${fromPath}
     LIMIT 1
  `);
  if (chainCheck.rows.length > 0) {
    throw new AuthHttpError(
      409,
      "REDIRECT_CHAIN_OR_CYCLE",
      "Multi-hop redirect chains and cycles are prohibited.",
    );
  }

  await cmsDb.execute(sql`
    INSERT INTO public_read.public_redirects (from_path, to_path, status_code)
    VALUES (${fromPath}, ${toPath}, ${statusCode})
    ON CONFLICT (from_path) DO UPDATE SET
      to_path = EXCLUDED.to_path,
      status_code = EXCLUDED.status_code
  `);
}

export async function resolvePublicRedirect(
  publicDb: SqlExecutor,
  fromPath: string,
): Promise<{ toPath: string; statusCode: number } | null> {
  if (!INTERNAL_PATH_RE.test(fromPath)) return null;
  const res = await publicDb.execute(sql`
    SELECT to_path, status_code
      FROM public_read.public_redirects
     WHERE from_path = ${fromPath}
     LIMIT 1
  `);
  const row = res.rows[0] as
    { to_path?: string; status_code?: number } | undefined;
  if (!row?.to_path || !INTERNAL_PATH_RE.test(row.to_path)) return null;
  return { toPath: row.to_path, statusCode: Number(row.status_code ?? 301) };
}

/**
 * SEC-12: Verifies that setting `newParentId` on `categoryId` does not create
 * a self-parent or ancestor cycle in `private_core.categories`.
 */
export async function assertNoCategoryHierarchyCycle(
  cmsDb: SqlExecutor,
  categoryId: string,
  newParentId: string | null,
): Promise<void> {
  if (!newParentId) return;
  if (newParentId === categoryId) {
    throw new AuthHttpError(
      422,
      "HIERARCHY_CYCLE_DETECTED",
      "Category cannot be its own parent.",
    );
  }
  let cursor: string | null = newParentId;
  const visited = new Set<string>([categoryId]);
  for (let depth = 0; depth < 32 && cursor !== null; depth++) {
    if (visited.has(cursor)) {
      throw new AuthHttpError(
        422,
        "HIERARCHY_CYCLE_DETECTED",
        "Category hierarchy cycle detected.",
      );
    }
    visited.add(cursor);
    const res = await cmsDb.execute(sql`
      SELECT parent_id
        FROM private_core.categories
       WHERE id = ${cursor}::uuid
       LIMIT 1
    `);
    const row = res.rows[0] as { parent_id?: string | null } | undefined;
    cursor = row?.parent_id ?? null;
  }
}
