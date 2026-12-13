import { formatTanggalTerbit, loadHomepageFeed } from "../lib/m07-feed";

// The homepage must reflect publication and withdrawal on the next request:
// force-dynamic disables prerendering so the feed adapter always runs live
// (a force-static shell would freeze the first build's projection forever).
export const dynamic = "force-dynamic";

export default async function PortalFoundationPage() {
  const feed = await loadHomepageFeed();
  return (
    <main>
      <h1>Info Bangli Bali</h1>
      {!feed.available ? (
        <section aria-label="Beranda belum tersedia">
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
        <section aria-label="Beranda kosong">
          <h2>Belum ada terbitan</h2>
          <p>Belum ada artikel yang diterbitkan pada bagian mana pun.</p>
        </section>
      ) : (
        feed.sections.map((section) => (
          <section key={section.key} aria-label={`Bagian ${section.title}`}>
            <h2>{section.title}</h2>
            {section.articles.length === 0 ? (
              <p>Bagian ini belum memiliki artikel terbit.</p>
            ) : (
              <ul>
                {section.articles.map((article) => (
                  <li key={article.articleId}>
                    <h3>{article.title}</h3>
                    <p>{article.summary || "—"}</p>
                    <p>
                      <small>
                        <time dateTime={article.publishedAt}>
                          {formatTanggalTerbit(article.publishedAt)}
                        </time>{" "}
                        · {article.categorySlug}
                        {article.regionSlug ? ` · ${article.regionSlug}` : ""}
                      </small>
                    </p>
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
