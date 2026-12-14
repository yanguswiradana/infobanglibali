import { workspaceSession } from "@/lib/workspace";
import { roleHasPermission } from "@ibb/domain";
import { BagianClient } from "./bagian-client";

export const dynamic = "force-dynamic";

export default async function BagianPage() {
  const { actor, activeGrant } = await workspaceSession();
  if (!roleHasPermission(activeGrant.role, "layout.read")) {
    return (
      <>
        <p>
          <a href="/">Beranda</a> / Bagian beranda
        </p>
        <h1>Bagian beranda</h1>
        <section className="panel" aria-label="Akses ditolak">
          <h2>Akses ditolak</h2>
          <p>Peran aktif Anda tidak memegang izin membaca tata letak.</p>
        </section>
      </>
    );
  }
  return (
    <BagianClient
      role={activeGrant.role}
      actorId={actor.id}
      deskScopeKey={activeGrant.scopeKey}
    />
  );
}
