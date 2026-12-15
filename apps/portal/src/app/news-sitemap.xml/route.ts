import { NextResponse } from "next/server";
import { loadAllPublishedArticles } from "@/lib/portal-api";

export const dynamic = "force-dynamic";

const XML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => XML_ENTITIES[ch] ?? ch);
}

export async function GET() {
  const siteUrl =
    process.env.NEXT_PUBLIC_PORTAL_BASE_URL?.trim().replace(/\/$/, "") ||
    "http://127.0.0.1:3000";
  const articles = await loadAllPublishedArticles();

  const itemsXml = articles
    .slice(0, 1000)
    .map(
      (a) => `  <url>
    <loc>${escapeXml(`${siteUrl}${a.urlPath}`)}</loc>
    <news:news>
      <news:publication>
        <news:name>Info Bangli Bali</news:name>
        <news:language>id</news:language>
      </news:publication>
      <news:publication_date>${escapeXml(a.publishedAt)}</news:publication_date>
      <news:title>${escapeXml(a.title)}</news:title>
    </news:news>
  </url>`,
    )
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">
${itemsXml}
</urlset>`;

  return new NextResponse(xml, {
    status: 200,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
