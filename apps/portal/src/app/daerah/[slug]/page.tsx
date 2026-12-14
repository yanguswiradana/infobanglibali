import Link from "next/link";
import { notFound } from "next/navigation";
import { formatWitaDate, loadAllPublishedArticles } from "@/lib/portal-api";

export const dynamic = "force-dynamic";

const REGION_LABELS: Record<string, string> = {
  bangli: "Kecamatan Bangli",
  kintamani: "Kecamatan Kintamani",
  susut: "Kecamatan Susut",
  tembuku: "Kecamatan Tembuku",
};

export default async function RegionPage(context: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await context.params;
  const label = REGION_LABELS[slug];
  if (!label) notFound();

  const all = await loadAllPublishedArticles();
  const items = all.filter((a) => a.regionSlug === slug);

  return (
    <section>
      <h1>Jelajah Bangli — {label}</h1>
      {items.length === 0 ? (
        <p>Belum ada liputan terbit untuk wilayah {label}.</p>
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
