import { loadAllPublishedArticles, formatWitaDate } from "@/lib/portal-api";
import Link from "next/link";

export const dynamic = "force-dynamic";

export default async function AuthorPage(context: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await context.params;
  const articles = await loadAllPublishedArticles();

  return (
    <section>
      <h1>Profil Penulis: {slug}</h1>
      <p>
        Daftar liputan terbit yang terhubung dengan profil editorial {slug}.
      </p>
      {articles.length === 0 ? (
        <p>Belum ada artikel terbit.</p>
      ) : (
        <ul>
          {articles.slice(0, 20).map((item) => (
            <li key={item.articleId}>
              <Link href={item.urlPath}>{item.title}</Link> —{" "}
              <time dateTime={item.publishedAt}>
                {formatWitaDate(item.publishedAt)}
              </time>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
