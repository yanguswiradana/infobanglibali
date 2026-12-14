/**
 * Umpan beranda portal M07 — adapter proyeksi-publik (F03).
 *
 * Portal tidak menyentuh database dan tidak membawa kredensial CMS
 * (batas paket: tanpa `@ibb/auth`/`@ibb/db`): satu-satunya sumber adalah
 * rute publik CMS di `CMS_PUBLIC_BASE_URL` yang dibaca sebagai
 * portal_reader di sisi server. Setiap artikel yang tampil sudah melewati
 * batas integritas F01 di sisi CMS (digest terverifikasi, section terikat);
 * adapter hanya memvalidasi bentuk dan membuang item yang tidak valid.
 *
 * Tanpa `CMS_PUBLIC_BASE_URL`, umpan dinyatakan tidak tersedia dengan alasan
 * jujur — tidak ada fallback same-origin (jalur itu tidak pernah ada di
 * portal) dan tidak ada konten contoh.
 */

export interface PortalMedia {
  asset: string;
  variant: string;
  checksum: string;
  license: string;
  credit: string;
  altText: string;
}

export interface PortalArticle {
  articleId: string;
  title: string;
  summary: string;
  publishedAt: string;
  urlPath: string;
  categorySlug: string;
  regionSlug: string | null;
  tagSlugs: string[];
  media: PortalMedia | null;
}

export interface PortalSection {
  key: string;
  title: string;
  version: number;
  mode: string;
  articles: PortalArticle[];
}

export interface HomepageFeed {
  available: boolean;
  reason: string | null;
  sections: PortalSection[];
  generatedAt: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    out.push(entry);
  }
  return out;
}

function readMedia(value: unknown): PortalMedia | null {
  if (value === null) return null;
  if (!isRecord(value)) return null;
  const asset = readText(value.asset);
  const variant = readText(value.variant);
  const checksum = readText(value.checksum);
  const license = readText(value.license);
  const credit = readText(value.credit);
  const alt = readText(value.alt);
  if (
    asset === null ||
    variant === null ||
    checksum === null ||
    license === null ||
    credit === null ||
    alt === null
  ) {
    return null;
  }
  return { asset, variant, checksum, license, credit, altText: alt };
}

function readArticle(value: unknown): PortalArticle | null {
  if (!isRecord(value)) return null;
  const articleId = readText(value.articleId);
  const title = readText(value.title);
  const summary = readText(value.summary);
  const publishedAt = readText(value.publishedAt);
  const urlPath = readText(value.urlPath);
  const categorySlug = readText(value.categorySlug);
  const regionSlug =
    value.regionSlug === null ? null : readText(value.regionSlug);
  const tagSlugs = readStringArray(value.tagSlugs);
  if (
    articleId === null ||
    title === null ||
    summary === null ||
    publishedAt === null ||
    urlPath === null ||
    categorySlug === null ||
    (value.regionSlug !== null && regionSlug === null) ||
    tagSlugs === null
  ) {
    return null;
  }
  const media = readMedia(value.media);
  if (value.media !== null && value.media !== undefined && media === null) {
    return null;
  }
  return {
    articleId,
    title,
    summary,
    publishedAt,
    urlPath,
    categorySlug,
    regionSlug,
    tagSlugs,
    media,
  };
}

function readSection(value: unknown): PortalSection | null {
  if (!isRecord(value)) return null;
  const key = readText(value.sectionKey);
  const title = readText(value.title);
  const version = value.version;
  const mode = readText(value.mode);
  if (
    key === null ||
    title === null ||
    typeof version !== "number" ||
    mode === null ||
    !Array.isArray(value.articles)
  ) {
    return null;
  }
  const articles: PortalArticle[] = [];
  for (const entry of value.articles) {
    const article = readArticle(entry);
    if (article) articles.push(article);
  }
  return { key, title, version, mode, articles };
}

function unavailable(reason: string): HomepageFeed {
  return { available: false, reason, sections: [], generatedAt: null };
}

export function publicBaseUrl(): string | null {
  const raw = process.env.CMS_PUBLIC_BASE_URL?.trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

export async function loadHomepageFeed(): Promise<HomepageFeed> {
  const base = publicBaseUrl();
  if (!base) {
    return unavailable(
      "Umpan publik belum dikonfigurasi. Beranda menunggu penayang pertama.",
    );
  }
  try {
    const sectionsResponse = await fetch(`${base}/api/v1/public/sections`, {
      cache: "no-store",
    });
    if (sectionsResponse.status === 404) {
      return unavailable(
        "Proyeksi publik M07 belum tersedia. Beranda menunggu penayang pertama.",
      );
    }
    if (!sectionsResponse.ok) {
      return unavailable("Umpan beranda tidak dapat dimuat saat ini.");
    }
    const sectionsBody = (await sectionsResponse.json()) as {
      data?: { sections?: unknown };
    };
    const rawSections = sectionsBody.data?.sections;
    if (!Array.isArray(rawSections)) {
      return unavailable("Umpan beranda tidak dapat dimuat saat ini.");
    }
    const sections: PortalSection[] = [];
    for (const raw of rawSections) {
      if (!isRecord(raw)) continue;
      const key = readText(raw.key);
      if (key === null) continue;
      const articlesResponse = await fetch(
        `${base}/api/v1/public/sections/${encodeURIComponent(key)}/articles`,
        { cache: "no-store" },
      );
      if (!articlesResponse.ok) continue;
      const articlesBody = (await articlesResponse.json()) as {
        data?: { feed?: unknown };
      };
      const section = readSection(articlesBody.data?.feed);
      if (section) sections.push(section);
    }
    return {
      available: true,
      reason: null,
      sections,
      generatedAt: new Date().toISOString(),
    };
  } catch {
    return unavailable("Umpan beranda tidak dapat dihubungi.");
  }
}

export function formatTanggalTerbit(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("id-ID", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Makassar",
  }).format(date);
}
