import { headers } from "next/headers";
import { roleHasPermission } from "@ibb/domain";
import { createRequestId } from "@ibb/auth";
import { getCmsRuntime } from "@/lib/runtime";
import { workspaceSession } from "@/lib/workspace";

export const dynamic = "force-dynamic";

export default async function ArticleList({
  searchParams,
}: {
  searchParams: Promise<{ cursor?: string }>;
}) {
  const { activeGrant } = await workspaceSession();
  const { cursor } = await searchParams;
  const requestHeaders = await headers();
  const { authService } = getCmsRuntime();
  const context = await authService.requireAuthenticatedSession(
    requestHeaders,
    createRequestId(requestHeaders),
  );
  const canCreate = roleHasPermission(activeGrant.role, "article.create");
  const { items, nextCursor } = await authService.listArticles(context, {
    limit: 20,
    ...(cursor ? { cursor } : {}),
    scope: "all",
  });
  return (
    <>
      <p>
        <a href="/">Beranda</a> / Berita
      </p>
      <h1>Berita</h1>
      {canCreate && (
        <p>
          <a href="/berita/baru">Tulis berita baru</a>
        </p>
      )}
      {items.length === 0 ? (
        <section className="panel">
          <h2>Belum ada draf</h2>
          <p>Mulai dengan menulis berita baru.</p>
        </section>
      ) : (
        <section className="panel">
          <h2>Draf Anda</h2>
          <ul>
            {items.map((item) => (
              <li key={item.id}>
                <a href={`/berita/${item.id}`}>{item.slug}</a>
                {" · "}
                <small>
                  revisi {item.workingRevisionNo ?? "-"} · versi {item.version}
                </small>
              </li>
            ))}
          </ul>
          {nextCursor && (
            <p>
              <a href={`/berita?cursor=${encodeURIComponent(nextCursor)}`}>
                Muat lagi
              </a>
            </p>
          )}
        </section>
      )}
    </>
  );
}
