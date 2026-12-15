import type { Metadata } from "next";
import Link from "next/link";
import { formatWitaDate, searchPortalArticles } from "@/lib/portal-api";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Cari Berita",
  robots: { index: false, follow: true },
};

export default async function SearchPage(context: {
  searchParams: Promise<{
    q?: string;
    category?: string;
    region?: string;
    sort?: string;
    page?: string;
  }>;
}) {
  const sp = await context.searchParams;
  const q = sp.q?.trim() ?? "";
  const sort = sp.sort === "latest" ? "latest" : "relevance";
  const page = Number.parseInt(sp.page ?? "1", 10);

  const result = q
    ? await searchPortalArticles({
        q,
        ...(sp.category ? { category: sp.category } : {}),
        ...(sp.region ? { region: sp.region } : {}),
        sort,
        page: Number.isFinite(page) && page >= 1 ? page : 1,
      })
    : { items: [], page: 1, limit: 10, total: 0, available: true };

  return (
    <section style={{ maxWidth: "68ch" }}>
      <h1>Cari Berita Bangli</h1>
      <form
        method="get"
        action="/cari"
        role="search"
        aria-label="Pencarian berita"
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "0.5rem",
          marginBottom: "1.25rem",
        }}
      >
        <label htmlFor="search-q" className="ibb-skip-link">
          Kata kunci pencarian
        </label>
        <input
          id="search-q"
          name="q"
          type="search"
          defaultValue={q}
          placeholder="Cari berita Bangli, Kintamani, Susut, Tembuku..."
          maxLength={120}
          style={{ flex: "1 1 240px", padding: "0.5rem" }}
        />
        <select
          name="region"
          defaultValue={sp.region ?? ""}
          aria-label="Filter wilayah"
        >
          <option value="">Semua Wilayah</option>
          <option value="bangli">Bangli</option>
          <option value="kintamani">Kintamani</option>
          <option value="susut">Susut</option>
          <option value="tembuku">Tembuku</option>
        </select>
        <select name="sort" defaultValue={sort} aria-label="Urutan">
          <option value="relevance">Paling Relevan</option>
          <option value="latest">Terbaru</option>
        </select>
        <button type="submit" className="ibb-menu-btn">
          Cari
        </button>
      </form>

      {!result.available && (
        <p role="status">Layanan pencarian belum terkonfigurasi.</p>
      )}
      {q && result.items.length === 0 && (
        <p role="status">
          Tidak ditemukan berita terbit untuk kata kunci &ldquo;{q}&rdquo;.
        </p>
      )}
      {result.items.length > 0 && (
        <>
          <p style={{ fontSize: "0.875rem", color: "var(--ibb-muted)" }}>
            Menampilkan {result.items.length} dari {result.total} hasil.
          </p>
          <ul>
            {result.items.map((item) => (
              <li key={item.articleId} style={{ marginBottom: "0.75rem" }}>
                <Link href={item.urlPath}>{item.title}</Link>
                <div
                  style={{ fontSize: "0.8125rem", color: "var(--ibb-muted)" }}
                >
                  <time dateTime={item.publishedAt}>
                    {formatWitaDate(item.publishedAt)}
                  </time>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
