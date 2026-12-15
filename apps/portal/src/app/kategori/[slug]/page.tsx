import Link from "next/link";
import { formatWitaDate, loadAllPublishedArticles } from "@/lib/portal-api";

export const dynamic = "force-dynamic";

export default async function CategoryPage(context: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await context.params;
  const all = await loadAllPublishedArticles();
  const items = all.filter((a) => a.categorySlug === slug);

  return (
    <section>
      <h1>Kategori: {slug}</h1>
      {items.length === 0 ? (
        <p>Belum ada artikel terbit pada kategori ini.</p>
      ) : (
        <ul>
          {items.map((item) => (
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
