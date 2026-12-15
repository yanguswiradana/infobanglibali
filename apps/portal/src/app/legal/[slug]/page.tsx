import { notFound } from "next/navigation";
import { formatWitaDate, loadLegalPageBySlug } from "@/lib/portal-api";

export const dynamic = "force-dynamic";

export default async function LegalPage(context: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await context.params;
  const page = await loadLegalPageBySlug(slug);
  if (!page) notFound();

  const blocks = Array.isArray(page.body_blocks) ? page.body_blocks : [];
  return (
    <section style={{ maxWidth: "68ch" }}>
      <h1>{page.title}</h1>
      <p style={{ fontSize: "0.875rem", color: "var(--ibb-muted)" }}>
        Versi {page.version} · Berlaku sejak {formatWitaDate(page.effective_at)}
      </p>
      {blocks.map((block, idx) => (
        <p key={idx}>
          {typeof block === "string" ? block : JSON.stringify(block)}
        </p>
      ))}
    </section>
  );
}
