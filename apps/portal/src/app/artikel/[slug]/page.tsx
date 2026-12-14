import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { formatWitaDate, loadArticleBySlug } from "@/lib/portal-api";

export const dynamic = "force-dynamic";

function renderSafeBlocks(content: { type: string; content?: unknown[] }) {
  const nodes = Array.isArray(content.content) ? content.content : [];
  return nodes.map((node, idx) => {
    if (typeof node !== "object" || node === null) return null;
    const record = node as { type?: string; content?: unknown[] };
    const children = Array.isArray(record.content) ? record.content : [];
    const text = children
      .map((child) =>
        typeof child === "object" && child !== null && "text" in child
          ? String((child as { text?: unknown }).text ?? "")
          : "",
      )
      .join("");
    if (!text) return null;
    if (record.type === "heading") {
      return <h2 key={idx}>{text}</h2>;
    }
    if (record.type === "blockquote") {
      return <blockquote key={idx}>{text}</blockquote>;
    }
    return <p key={idx}>{text}</p>;
  });
}

export async function generateMetadata(context: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await context.params;
  const resolved = await loadArticleBySlug(slug);
  if (!resolved) {
    return { title: "Artikel Tidak Ditemukan", robots: { index: false } };
  }
  const { article } = resolved;
  return {
    title: article.seo.title || article.title,
    description: article.seo.description || article.summary,
    alternates: { canonical: article.urlPath },
    openGraph: {
      type: "article",
      title: article.seo.title || article.title,
      description: article.seo.description || article.summary,
      url: article.urlPath,
      publishedTime: article.publishedAt,
    },
  };
}

export default async function ArticlePage(context: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await context.params;
  const resolved = await loadArticleBySlug(slug);
  if (!resolved) notFound();

  const { article, correctionNotes } = resolved;
  const primaryCat =
    article.taxonomy.categories.find((c) => c.primary) ??
    article.taxonomy.categories[0];
  const primaryReg =
    article.taxonomy.regions.find((r) => r.primary) ??
    article.taxonomy.regions[0];

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "NewsArticle",
    headline: article.title,
    description: article.summary,
    datePublished: article.publishedAt,
    author: article.authors.map((a) => ({
      "@type": "Person",
      name: a.name,
    })),
    publisher: {
      "@type": "Organization",
      name: "Info Bangli Bali",
    },
  };

  return (
    <article style={{ maxWidth: "68ch" }}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(jsonLd).replaceAll("<", "\\u003c"),
        }}
      />
      <nav
        aria-label="Breadcrumb"
        style={{ fontSize: "0.875rem", marginBottom: "0.75rem" }}
      >
        <Link href="/">Beranda</Link>
        {primaryCat && (
          <>
            {" / "}
            <Link href={`/kategori/${primaryCat.slug}`}>{primaryCat.term}</Link>
          </>
        )}
        {primaryReg && (
          <>
            {" / "}
            <Link href={`/daerah/${primaryReg.slug}`}>{primaryReg.term}</Link>
          </>
        )}
      </nav>

      <h1>{article.title}</h1>
      <p style={{ color: "var(--ibb-muted)" }}>{article.summary}</p>
      <p style={{ fontSize: "0.875rem" }}>
        <time dateTime={article.publishedAt}>
          {formatWitaDate(article.publishedAt)}
        </time>
        {article.authors.length > 0 && (
          <>
            {" · Oleh "}
            {article.authors.map((author, index) => (
              <span key={author.slug}>
                {index > 0 ? ", " : ""}
                <Link href={`/penulis/${author.slug}`}>
                  {author.name} ({author.position})
                </Link>
              </span>
            ))}
          </>
        )}
      </p>

      {article.media.map((m) => (
        <figure key={`${m.asset}-${m.variant}`} style={{ margin: "1rem 0" }}>
          <figcaption
            style={{ fontSize: "0.8125rem", color: "var(--ibb-muted)" }}
          >
            {m.alt} — Kredit: {m.credit} ({m.license})
          </figcaption>
        </figure>
      ))}

      <div>{renderSafeBlocks(article.content)}</div>

      {correctionNotes.length > 0 && (
        <aside
          aria-label="Catatan Koreksi dan Hak Jawab"
          style={{
            marginTop: "1.5rem",
            padding: "1rem",
            background: "var(--ibb-cream)",
            borderLeft: "4px solid var(--ibb-forest)",
          }}
        >
          <h2>Catatan Koreksi &amp; Hak Jawab</h2>
          {correctionNotes.map((note) => (
            <div key={note.id}>
              <p>
                <strong>
                  {note.note_kind === "hak_jawab" ? "Hak Jawab" : "Koreksi"}
                </strong>{" "}
                ({formatWitaDate(note.published_at)}): {note.note}
              </p>
            </div>
          ))}
        </aside>
      )}
    </article>
  );
}
