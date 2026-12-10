import { roleHasPermission } from "@ibb/domain";
import { workspaceSession } from "@/lib/workspace";
import { NewArticleForm } from "./new-form";

export const dynamic = "force-dynamic";

export default async function NewArticle() {
  const { activeGrant } = await workspaceSession();
  if (!roleHasPermission(activeGrant.role, "article.create")) {
    return (
      <>
        <p>
          <a href="/">Beranda</a> / <a href="/berita">Berita</a> / Baru
        </p>
        <h1>Tulis berita baru</h1>
        <section className="panel">
          <h2>Halaman tidak tersedia</h2>
          <p>Alamat salah atau akses tidak tersedia untuk peran aktif.</p>
        </section>
      </>
    );
  }
  return (
    <>
      <p>
        <a href="/">Beranda</a> / <a href="/berita">Berita</a> / Baru
      </p>
      <h1>Tulis berita baru</h1>
      <NewArticleForm />
    </>
  );
}
