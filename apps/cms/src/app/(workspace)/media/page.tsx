import { roleHasPermission } from "@ibb/domain";
import { workspaceSession } from "@/lib/workspace";
import { MediaLibrary } from "./media-library";

export const dynamic = "force-dynamic";

export default async function MediaPage() {
  const { actor, activeGrant } = await workspaceSession();
  if (!roleHasPermission(activeGrant.role, "media.read")) {
    return (
      <>
        <p>
          <a href="/">Beranda</a> / Media
        </p>
        <h1>Pustaka media</h1>
        <section className="panel" aria-label="Akses ditolak">
          <h2>Akses ditolak</h2>
          <p>Peran aktif Anda tidak memegang izin membaca media.</p>
        </section>
      </>
    );
  }
  return (
    <MediaLibrary
      role={activeGrant.role}
      actorId={actor.id}
      deskScopeKey={activeGrant.scopeKey}
      scopeType={activeGrant.scopeType}
    />
  );
}
