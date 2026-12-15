import Link from "next/link";
import { formatTanggalTerbit, loadHomepageFeed } from "../lib/m07-feed";

// The homepage must reflect publication and withdrawal on the next request:
// force-dynamic disables prerendering so the feed adapter always runs live
// (a force-static shell would freeze the first build's projection forever).
export const dynamic = "force-dynamic";

export default async function PortalFoundationPage() {
  const feed = await loadHomepageFeed();
  return (
    <main>
      <header className="ibb-hero-banner">
        <span className="ibb-hero-kicker">Portal Berita Kabupaten Bangli</span>
        <h1>Info Bangli Bali</h1>
        <p className="ibb-hero-subtitle">
          Jurnalisme lokal tepercaya untuk Bangli, Kintamani, Susut, Tembuku,
          dan Bali — terverifikasi editorial.
        </p>
        <div className="ibb-hero-actions">
          <Link href="/cari" className="ibb-btn-primary">
            Cari Berita
          </Link>
          <Link href="/pengaduan" className="ibb-btn-secondary">
            Pengaduan &amp; Hak Jawab
          </Link>
        </div>
      </header>

      {!feed.available ? (
        <section className="ibb-empty-card" aria-label="Beranda belum tersedia">
          <h2>Beranda segera hadir</h2>
          <p>{feed.reason ?? "Belum ada terbitan yang dapat ditampilkan."}</p>
          <p>
            <small>
              Portal hanya membaca proyeksi publik M07; tidak ada konten contoh
              yang ditampilkan sebagai berita.
            </small>
          </p>
        </section>
      ) : feed.sections.length === 0 ? (
        <section className="ibb-empty-card" aria-label="Beranda kosong">
          <h2>Belum ada terbitan</h2>
          <p>Belum ada artikel yang diterbitkan pada bagian mana pun.</p>
        </section>
      ) : (
        feed.sections.map((section) => (
          <section
            key={section.key}
            className="ibb-section-block"
            aria-label={`Bagian ${section.title}`}
          >
            <div className="ibb-section-head">
              <h2>{section.title}</h2>
            </div>
            {section.articles.length === 0 ? (
              <p className="ibb-empty-card">
                Bagian ini belum memiliki artikel terbit.
              </p>
            ) : (
              <ul className="ibb-card-grid">
                {section.articles.map((article) => (
                  <li key={article.articleId} className="ibb-article-card">
                    <div>
                      <h3>
                        <Link href={article.urlPath}>{article.title}</Link>
                      </h3>
                      <p>{article.summary || "—"}</p>
                    </div>
                    <div className="ibb-card-meta">
                      <span className="ibb-pill">{article.categorySlug}</span>
                      {article.regionSlug ? (
                        <span className="ibb-pill">{article.regionSlug}</span>
                      ) : null}
                      <time dateTime={article.publishedAt}>
                        {formatTanggalTerbit(article.publishedAt)}
                      </time>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))
      )}
    </main>
  );
}
