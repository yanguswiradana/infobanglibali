import { loadHomepageFeed, type PortalArticle } from "./m07-feed";

export function formatWitaDate(isoDate: string): string {
  try {
    return (
      new Intl.DateTimeFormat("id-ID", {
        dateStyle: "long",
        timeStyle: "short",
        timeZone: "Asia/Makassar",
      }).format(new Date(isoDate)) + " WITA"
    );
  } catch {
    return isoDate;
  }
}

function getCmsPublicBaseUrl(): string | null {
  const raw = process.env.CMS_PUBLIC_BASE_URL?.trim();
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

export interface FullPublicArticleDto {
  articleId: string;
  revisionId: string;
  revisionNo: number;
  title: string;
  summary: string;
  seo: { title: string; description: string };
  slug: string;
  urlPath: string;
  content: { type: string; content?: unknown[] };
  articleType: string;
  authors: Array<{ name: string; slug: string; position: string }>;
  publishedAt: string;
  media: Array<{
    asset: string;
    variant: string;
    checksum: string;
    license: string;
    credit: string;
    alt: string;
  }>;
  taxonomy: {
    categories: Array<{ term: string; slug: string; primary: boolean }>;
    regions: Array<{ term: string; slug: string; primary: boolean }>;
    tags: Array<{ term: string; slug: string }>;
  };
}

export interface CorrectionNoteDto {
  id: string;
  revision_no: number;
  note_kind: string;
  note: string;
  published_at: string;
}

export async function loadArticleBySlug(slug: string): Promise<{
  article: FullPublicArticleDto;
  correctionNotes: CorrectionNoteDto[];
} | null> {
  const baseUrl = getCmsPublicBaseUrl();
  if (!baseUrl) return null;
  try {
    const res = await fetch(
      `${baseUrl}/api/v1/public/articles/by-slug/${encodeURIComponent(slug)}`,
      { cache: "no-store" },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as {
      data?: {
        article?: FullPublicArticleDto;
        correctionNotes?: CorrectionNoteDto[];
      };
    };
    if (!body.data?.article) return null;
    return {
      article: body.data.article,
      correctionNotes: Array.isArray(body.data.correctionNotes)
        ? body.data.correctionNotes
        : [],
    };
  } catch {
    return null;
  }
}

export async function loadLegalPageBySlug(slug: string): Promise<{
  slug: string;
  version: number;
  title: string;
  body_blocks: unknown;
  effective_at: string;
  published_at: string;
} | null> {
  const baseUrl = getCmsPublicBaseUrl();
  if (!baseUrl) return null;
  try {
    const res = await fetch(
      `${baseUrl}/api/v1/public/legal/${encodeURIComponent(slug)}`,
      { cache: "no-store" },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as {
      data?: {
        page?: {
          slug: string;
          version: number;
          title: string;
          body_blocks: unknown;
          effective_at: string;
          published_at: string;
        };
      };
    };
    return body.data?.page ?? null;
  } catch {
    return null;
  }
}

export async function loadAllPublishedArticles(): Promise<PortalArticle[]> {
  const feed = await loadHomepageFeed();
  if (!feed.available) return [];
  const seen = new Set<string>();
  const out: PortalArticle[] = [];
  for (const section of feed.sections) {
    for (const article of section.articles) {
      if (!seen.has(article.articleId)) {
        seen.add(article.articleId);
        out.push(article);
      }
    }
  }
  return out.sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : -1));
}

export async function searchPortalArticles(params: {
  q: string;
  category?: string;
  region?: string;
  sort?: "relevance" | "latest";
  page?: number;
}) {
  const baseUrl = getCmsPublicBaseUrl();
  if (!baseUrl || !params.q.trim()) {
    return {
      items: [],
      page: 1,
      limit: 10,
      total: 0,
      available: Boolean(baseUrl),
    };
  }
  const sp = new URLSearchParams({ q: params.q.trim() });
  if (params.category) sp.set("category", params.category);
  if (params.region) sp.set("region", params.region);
  if (params.sort) sp.set("sort", params.sort);
  if (params.page) sp.set("page", String(params.page));

  try {
    const res = await fetch(`${baseUrl}/api/v1/search?${sp.toString()}`, {
      cache: "no-store",
    });
    if (!res.ok) {
      return { items: [], page: 1, limit: 10, total: 0, available: true };
    }
    const body = (await res.json()) as {
      data?: {
        items: Array<{
          articleId: string;
          slug: string;
          urlPath: string;
          title: string;
          titleHighlight: string;
          summaryHighlight: string;
          categorySlug: string;
          regionSlug: string | null;
          publishedAt: string;
        }>;
        page: number;
        limit: number;
        total: number;
      };
    };
    return {
      items: body.data?.items ?? [],
      page: body.data?.page ?? 1,
      limit: body.data?.limit ?? 10,
      total: body.data?.total ?? 0,
      available: true,
    };
  } catch {
    return { items: [], page: 1, limit: 10, total: 0, available: true };
  }
}
