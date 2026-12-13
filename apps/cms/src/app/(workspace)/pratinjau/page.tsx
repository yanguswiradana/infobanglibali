import { workspaceSession } from "@/lib/workspace";
import { roleHasPermission } from "@ibb/domain";
import { PratinjauClient } from "./pratinjau-client";

export const dynamic = "force-dynamic";

export default async function PratinjauPage() {
  const { actor, activeGrant } = await workspaceSession();
  if (!roleHasPermission(activeGrant.role, "article.read")) {
    return (
      <>
        <p>
          <a href="/">Beranda</a> / Pratinjau terbit
        </p>
        <h1>Pratinjau terbit</h1>
        <section className="panel" aria-label="Akses ditolak">
          <h2>Akses ditolak</h2>
          <p>Peran aktif Anda tidak memegang izin membaca artikel.</p>
        </section>
      </>
    );
  }
  return (
    <PratinjauClient
      role={activeGrant.role}
      actorId={actor.id}
      grantScopeType={activeGrant.scopeType}
      grantScopeKey={activeGrant.scopeKey}
    />
  );
}
