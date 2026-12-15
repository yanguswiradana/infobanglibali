import type { MetadataRoute } from "next";
import { loadAllPublishedArticles } from "@/lib/portal-api";

export const dynamic = "force-dynamic";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const siteUrl =
    process.env.NEXT_PUBLIC_PORTAL_BASE_URL?.trim().replace(/\/$/, "") ||
    "http://127.0.0.1:3000";
  const articles = await loadAllPublishedArticles();

  return [
    { url: `${siteUrl}/`, changeFrequency: "hourly", priority: 1.0 },
    ...articles.map((article) => ({
      url: `${siteUrl}${article.urlPath}`,
      lastModified: new Date(article.publishedAt),
      changeFrequency: "daily" as const,
      priority: 0.8,
    })),
  ];
}
