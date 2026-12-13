/**
 * Umpan beranda portal M07 (milik UI portal, statis lebih dulu).
 *
 * Bentuk mengikuti PublishedArticleDto pada kontrak (§9): portal hanya
 * membaca proyeksi publik. Saat rute publik mendarat, orchestrator
 * mengganti isi loadHomepageFeed dengan fetch nyata; hingga saat itu
 * fungsi mengembalikan { available: false } dan UI menampilkan keadaan
 * kosong yang jujur — tanpa data contoh yang disamarkan sebagai berita.
 */

export interface PortalMedia {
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
  categorySlug: string;
  regionSlug: string | null;
  tagSlugs: string[];
  media: PortalMedia[];
}

export interface PortalSection {
  key: string;
  title: string;
  articles: PortalArticle[];
}

export interface HomepageFeed {
  available: boolean;
  reason: string | null;
  sections: PortalSection[];
  generatedAt: string | null;
}

const PUBLIC_ROUTES = {
  sections: "/api/public/sections",
} as const;

export function publicRoutes(): typeof PUBLIC_ROUTES {
  return PUBLIC_ROUTES;
}

export async function loadHomepageFeed(): Promise<HomepageFeed> {
  try {
    const response = await fetch(PUBLIC_ROUTES.sections, {
      cache: "no-store",
    });
    if (response.status === 404) {
      return {
        available: false,
        reason:
          "Proyeksi publik M07 belum tersedia. Beranda menunggu penayang pertama.",
        sections: [],
        generatedAt: null,
      };
    }
    if (!response.ok) {
      return {
        available: false,
        reason: "Umpan beranda tidak dapat dimuat saat ini.",
        sections: [],
        generatedAt: null,
      };
    }
    const payload = (await response.json()) as {
      data?: { sections?: PortalSection[]; generatedAt?: string };
    };
    return {
      available: true,
      reason: null,
      sections: payload.data?.sections ?? [],
      generatedAt: payload.data?.generatedAt ?? null,
    };
  } catch {
    return {
      available: false,
      reason: "Umpan beranda tidak dapat dihubungi.",
      sections: [],
      generatedAt: null,
    };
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
