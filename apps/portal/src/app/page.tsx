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
  const editorialPicks =
    uniqueArticles.length >= 5
      ? uniqueArticles.slice(2, 5)
      : uniqueArticles.slice(0, 3);
  const latestArticles =
    uniqueArticles.length >= 6
      ? uniqueArticles.slice(3, 6)
      : uniqueArticles.slice(0, 3);

  return (
    <>
      {leadArticle ? (
        <div className="ticker">
          <div className="shell">
            <strong>KABAR PILIHAN</strong>
            <span>{formatTanggalTerbit(leadArticle.publishedAt)}</span>
            <Link href={leadArticle.urlPath}>{leadArticle.title}</Link>
          </div>
        </div>
      ) : null}

      <main id="main" className="shell portal-main">
        <div className="section-heading first-heading">
          <div>
            <span className="kicker">EDISI TERKINI · KABUPATEN BANGLI</span>
            <h1>
              <span className="sr-only">Info Bangli Bali — </span>
              Cerita dari Bangli, untuk dibaca dekat.
            </h1>
          </div>
          <p>
            Ruang berita lokal untuk melihat susunan kabar wilayah, budaya,
            lingkungan, dan ekonomi Bangli.
          </p>
        </div>

        {!feed.available ? (
          <section
            className="ibb-empty-card"
            aria-label="Beranda belum tersedia"
          >
            <h2>Beranda segera hadir</h2>
            <p>{feed.reason ?? "Belum ada terbitan yang dapat ditampilkan."}</p>
            <p>
              <small>
                Portal hanya membaca proyeksi publik M07; tidak ada konten
                contoh yang ditampilkan sebagai berita.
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
              <section className="lead-grid" aria-label="Berita utama">
                <article className="lead-story">
                  <Link
                    href={leadArticle.urlPath}
                    className="lead-image"
                    aria-label={`Baca: ${leadArticle.title}`}
                  >
                    <Image
                      className="story-image"
                      src={illustrationForArticle(leadArticle)}
                      alt={leadArticle.title}
                      width={960}
                      height={540}
                      priority
                    />
                  </Link>
                  <div className="lead-copy">
                    <div className="meta-line">
                      <span>{leadArticle.categorySlug}</span>
                      {leadArticle.regionSlug ? (
                        <span>{leadArticle.regionSlug}</span>
                      ) : null}
                    </div>
                    <h2>
                      <Link href={leadArticle.urlPath}>
                        {leadArticle.title}
                      </Link>
                    </h2>
                    <p>{leadArticle.summary || "—"}</p>
                    <div className="fine-line">
                      <time dateTime={leadArticle.publishedAt}>
                        {formatTanggalTerbit(leadArticle.publishedAt)}
                      </time>
                    </div>
                  </div>
                </article>

                <aside className="lead-side" aria-label="Hari ini">
                  <div className="side-heading">
                    Hari ini{" "}
                    <span>01 / 0{Math.max(todayArticles.length, 1)}</span>
                  </div>
                  {todayArticles.length === 0 ? (
                    <p className="fine-line">
                      Menunggu artikel terbaru berikutnya.
                    </p>
                  ) : (
                    todayArticles.map((article, index) => (
                      <article className="side-story" key={article.articleId}>
                        <span className="story-number">0{index + 1}</span>
                        <div>
                          <div className="meta-line">
                            <span>{article.categorySlug}</span>
                            {article.regionSlug ? (
                              <span>{article.regionSlug}</span>
                            ) : null}
                          </div>
                          <h3>
                            <Link href={article.urlPath}>{article.title}</Link>
                          </h3>
                          <div className="fine-line">
                            <time dateTime={article.publishedAt}>
                              {formatTanggalTerbit(article.publishedAt)}
                            </time>
                          </div>
                        </div>
                      </article>
                    ))
                  )}
                </aside>
              </section>
            ) : null}

            <section className="section-block" aria-label="Pilihan redaksi">
              <div className="section-heading">
                <div>
                  <span className="kicker">PILIHAN REDAKSI</span>
                  <h2>Untuk dibaca pelan</h2>
                </div>
                <Link href="/cari">Lihat semua berita</Link>
              </div>
              {editorialPicks.length === 0 ? (
                <p className="ibb-empty-card">
                  Bagian ini belum memiliki artikel terbit.
                </p>
              ) : (
                <div className="card-grid">
                  {editorialPicks.map((article) => (
                    <article className="story-card" key={article.articleId}>
                      <Link href={article.urlPath} className="story-thumb">
                        <Image
                          className="story-image"
                          src={illustrationForArticle(article)}
                          alt={article.title}
                          width={640}
                          height={410}
                        />
                      </Link>
                      <div className="story-card-body">
                        <div className="meta-line">
                          <span>{article.categorySlug}</span>
                          {article.regionSlug ? (
                            <span>{article.regionSlug}</span>
                          ) : null}
                        </div>
                        <h3>
                          <Link href={article.urlPath}>{article.title}</Link>
                        </h3>
                        <p>{article.summary || "—"}</p>
                        <div className="fine-line">
                          <time dateTime={article.publishedAt}>
                            {formatTanggalTerbit(article.publishedAt)}
                          </time>
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          </>
        )}

        <section className="region-section" aria-label="Jelajah Bangli">
          <div className="section-heading">
            <div>
              <span className="kicker">JELAJAH BANGLI</span>
              <h2>Empat wilayah, banyak sudut pandang</h2>
            </div>
            <Link href="/cari">Buka jelajah</Link>
          </div>
          <div className="region-grid">
            {REGIONS.map((region) => (
              <Link
                key={region.slug}
                href={`/daerah/${region.slug}`}
                className="region-tile"
              >
                <span>{region.num}</span>
                <strong>{region.name}</strong>
                <small>{region.desc}</small>
              </Link>
            ))}
          </div>
        </section>

        {latestArticles.length > 0 ? (
          <section className="section-block" aria-label="Terbaru">
            <div className="section-heading">
              <div>
                <span className="kicker">TERBARU</span>
                <h2>Yang baru di meja redaksi</h2>
              </div>
              <Link href="/cari">Buka indeks</Link>
            </div>
            <div className="compact-grid">
              {latestArticles.map((article) => (
                <article
                  className="story-card story-card-compact"
                  key={`latest-${article.articleId}`}
                >
                  <Link href={article.urlPath} className="story-thumb">
                    <Image
                      className="story-image"
                      src={illustrationForArticle(article)}
                      alt={article.title}
                      width={640}
                      height={410}
                    />
                  </Link>
                  <div className="story-card-body">
                    <div className="meta-line">
                      <span>{article.categorySlug}</span>
                      {article.regionSlug ? (
                        <span>{article.regionSlug}</span>
                      ) : null}
                    </div>
                    <h3>
                      <Link href={article.urlPath}>{article.title}</Link>
                    </h3>
                    <div className="fine-line">
                      <time dateTime={article.publishedAt}>
                        {formatTanggalTerbit(article.publishedAt)}
                      </time>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          </section>
        ) : null}

        <section className="multimedia-placeholder" aria-label="Multimedia">
          <div>
            <span className="kicker">MULTIMEDIA · PRATINJAU</span>
            <h2>Cerita juga punya bentuk lain.</h2>
            <p>
              Ruang ini menandai tempat galeri foto dan liputan visual lokal
              Info Bangli Bali.
            </p>
          </div>
          <div className="media-graphic" aria-hidden="true">
            <span>01</span>
            <span>
              VISUAL
              <br />
              STORY
            </span>
          </div>
        </section>
      </main>
    </>
  );
}
