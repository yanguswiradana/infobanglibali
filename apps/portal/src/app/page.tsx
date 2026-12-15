import Image from "next/image";
import Link from "next/link";
import {
  formatTanggalTerbit,
  loadHomepageFeed,
  type PortalArticle,
} from "../lib/m07-feed";

// The homepage must reflect publication and withdrawal on the next request:
// force-dynamic disables prerendering so the feed adapter always runs live
// (a force-static shell would freeze the first build's projection forever).
export const dynamic = "force-dynamic";

function illustrationForArticle(article: PortalArticle): string {
  if (article.regionSlug === "kintamani") return "/illustrations/kintamani.svg";
  if (article.regionSlug === "susut") return "/illustrations/susut.svg";
  return "/illustrations/bangli.svg";
}

const REGIONS = [
  { slug: "bangli", num: "01", name: "Bangli", desc: "Pusat kota & komunitas" },
  {
    slug: "kintamani",
    num: "02",
    name: "Kintamani",
    desc: "Kaldera, kopi & ekologi",
  },
  { slug: "susut", num: "03", name: "Susut", desc: "Pasar desa & ekonomi" },
  {
    slug: "tembuku",
    num: "04",
    name: "Tembuku",
    desc: "Subak, air & pertanian",
  },
];

export default async function PortalFoundationPage() {
  const feed = await loadHomepageFeed();
  const allArticles = feed.sections.flatMap((section) => section.articles);
  const uniqueArticles = Array.from(
    new Map(allArticles.map((item) => [item.articleId, item])).values(),
  );
  const leadArticle = uniqueArticles[0] ?? null;
  const todayArticles = uniqueArticles.slice(1, 4);

  return (
    <main>
      <div className="ibb-hero-intro">
        <div>
          <span className="ibb-kicker">Kabupaten Bangli · Bali</span>
          <h1>Info Bangli Bali — Cerita dari Bangli, untuk dibaca dekat.</h1>
        </div>
        <p className="ibb-hero-note">
          Ruang berita terverifikasi untuk membaca kabar wilayah, budaya,
          lingkungan, dan ekonomi lokal Bangli.
        </p>
      </div>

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
        <>
          {leadArticle ? (
            <section className="ibb-hero-grid" aria-label="Sorotan utama">
              <article className="ibb-lead-card">
                <Link href={leadArticle.urlPath}>
                  <div className="ibb-lead-media">
                    <Image
                      src={illustrationForArticle(leadArticle)}
                      alt={leadArticle.title}
                      width={960}
                      height={600}
                      priority
                    />
                  </div>
                </Link>
                <div className="ibb-lead-body">
                  <span className="ibb-kicker">
                    {leadArticle.categorySlug}
                    {leadArticle.regionSlug
                      ? ` · ${leadArticle.regionSlug}`
                      : ""}
                  </span>
                  <h2>
                    <Link href={leadArticle.urlPath}>{leadArticle.title}</Link>
                  </h2>
                  <p>{leadArticle.summary || "—"}</p>
                  <div className="ibb-card-meta">
                    <time dateTime={leadArticle.publishedAt}>
                      {formatTanggalTerbit(leadArticle.publishedAt)}
                    </time>
                  </div>
                </div>
              </article>

              <aside className="ibb-today-panel" aria-label="Hari ini">
                <div className="ibb-today-head">
                  <h2>Hari ini</h2>
                  <span>01 / 0{Math.max(todayArticles.length, 1)}</span>
                </div>
                {todayArticles.length === 0 ? (
                  <p className="ibb-card-meta">
                    Menunggu artikel terbaru berikutnya.
                  </p>
                ) : (
                  <ul className="ibb-today-list">
                    {todayArticles.map((article, idx) => (
                      <li key={article.articleId} className="ibb-today-item">
                        <span className="ibb-today-num">0{idx + 1}</span>
                        <div>
                          <span className="ibb-kicker">
                            {article.categorySlug}
                            {article.regionSlug
                              ? ` · ${article.regionSlug}`
                              : ""}
                          </span>
                          <h3>
                            <Link href={article.urlPath}>{article.title}</Link>
                          </h3>
                          <time
                            className="ibb-card-meta"
                            dateTime={article.publishedAt}
                          >
                            {formatTanggalTerbit(article.publishedAt)}
                          </time>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </aside>
            </section>
          ) : null}

          {feed.sections.map((section) => (
            <section
              key={section.key}
              className="ibb-section-block"
              aria-label={`Bagian ${section.title}`}
            >
              <div className="ibb-section-head">
                <div>
                  <span className="ibb-kicker">Pilihan Redaksi</span>
                  <h2>{section.title}</h2>
                </div>
                <Link href="/cari" className="ibb-section-more">
                  Lihat semua berita
                </Link>
              </div>
              {section.articles.length === 0 ? (
                <p className="ibb-empty-card">
                  Bagian ini belum memiliki artikel terbit.
                </p>
              ) : (
                <ul className="ibb-card-grid">
                  {section.articles.map((article) => (
                    <li key={article.articleId} className="ibb-article-card">
                      <Link href={article.urlPath}>
                        <div className="ibb-card-media">
                          <Image
                            src={illustrationForArticle(article)}
                            alt={article.title}
                            width={640}
                            height={400}
                          />
                        </div>
                      </Link>
                      <div className="ibb-card-body">
                        <span className="ibb-kicker">
                          {article.categorySlug}
                          {article.regionSlug ? ` · ${article.regionSlug}` : ""}
                        </span>
                        <h3>
                          <Link href={article.urlPath}>{article.title}</Link>
                        </h3>
                        <p>{article.summary || "—"}</p>
                        <div className="ibb-card-meta">
                          <time dateTime={article.publishedAt}>
                            {formatTanggalTerbit(article.publishedAt)}
                          </time>
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ))}
        </>
      )}

      <section className="ibb-region-band" aria-label="Jelajah Bangli">
        <span className="ibb-kicker">Jelajah Bangli</span>
        <h2>Empat wilayah, banyak sudut pandang</h2>
        <div className="ibb-region-grid">
          {REGIONS.map((region) => (
            <Link
              key={region.slug}
              href={`/daerah/${region.slug}`}
              className="ibb-region-card"
            >
              <span className="ibb-region-num">{region.num}</span>
              <strong>{region.name}</strong>
              <span>{region.desc}</span>
            </Link>
          ))}
        </div>
      </section>
    </main>
  );
}
