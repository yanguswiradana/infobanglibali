import { headers } from "next/headers";
import { roleHasPermission } from "@ibb/domain";
import { createRequestId } from "@ibb/auth";
import { getCmsRuntime } from "@/lib/runtime";
import { workspaceSession } from "@/lib/workspace";
import { StudioEditor } from "./editor";
import {
  StudioMediaPickerAdapter,
  StudioTaxonomyPickerAdapter,
} from "./pickers";

export const dynamic = "force-dynamic";

export default async function EditArticle({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { activeGrant } = await workspaceSession();
  const { id } = await params;
  const requestHeaders = await headers();
  const { authService } = getCmsRuntime();
  const context = await authService.requireAuthenticatedSession(
    requestHeaders,
    createRequestId(requestHeaders),
  );
  const canEdit = roleHasPermission(activeGrant.role, "article.edit");
  try {
    const article = await authService.getArticle(context, id);
    const revision = await authService.getPreview(context, id);
    const history = await authService.listRevisions(context, id, { limit: 20 });
    return (
      <>
        <p>
          <a href="/">Beranda</a> / <a href="/berita">Berita</a> /{" "}
          {article.slug}
        </p>
        <StudioEditor
          article={article}
          revision={JSON.parse(JSON.stringify(revision))}
          history={JSON.parse(JSON.stringify(history.items))}
          canEdit={canEdit}
          mediaPicker={StudioMediaPickerAdapter}
          taxonomyPicker={StudioTaxonomyPickerAdapter}
        />
      </>
    );
  } catch {
    return (
      <>
        <p>
          <a href="/">Beranda</a> / <a href="/berita">Berita</a>
        </p>
        <h1>Ruang penulisan</h1>
        <section className="panel">
          <h2>Halaman tidak tersedia</h2>
          <p>Alamat salah atau akses tidak tersedia untuk peran aktif.</p>
        </section>
      </>
    );
  }
}
