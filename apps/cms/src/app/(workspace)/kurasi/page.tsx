import { workspaceSession } from "@/lib/workspace";
import { roleHasPermission } from "@ibb/domain";
import { KurasiClient } from "./kurasi-client";

export const dynamic = "force-dynamic";

export default async function KurasiPage() {
  const { actor, activeGrant } = await workspaceSession();
  if (!roleHasPermission(activeGrant.role, "layout.read")) {
    return (
      <>
        <p>
          <a href="/">Beranda</a> / Kurasi dan navigasi
        </p>
        <h1>Kurasi dan navigasi</h1>
        <section className="panel" aria-label="Akses ditolak">
          <h2>Akses ditolak</h2>
          <p>Peran aktif Anda tidak memegang izin membaca tata letak.</p>
        </section>
      </>
    );
  }
  return (
    <KurasiClient
      role={activeGrant.role}
      deskScopeKey={activeGrant.scopeKey}
      actorId={actor.id}
    />
  );
}
