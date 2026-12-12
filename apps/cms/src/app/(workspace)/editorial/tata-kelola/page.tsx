import type { ViewInfo } from "../api";
import { workspaceSession } from "@/lib/workspace";
import { AksesDibatasi, KepalaHalaman, NavigasiEditorial } from "../simulasi";
import { TataKelolaPemilik } from "./tatakelola";

export const dynamic = "force-dynamic";

export default async function TataKelolaPage() {
  const { activeGrant, actor } = await workspaceSession();
  if (activeGrant.role !== "owner") {
    return (
      <>
        <KepalaHalaman judul="Tata kelola pemilik" />
        <NavigasiEditorial aktif="tata-kelola" />
        <AksesDibatasi
          peranAktif={activeGrant.role}
          peranIzin="owner"
          kembaliKe="/editorial"
          kembaliLabel="Kembali ke Editorial M04"
        />
      </>
    );
  }
  const viewer: ViewInfo = {
    actor: { id: actor.id, name: actor.name },
    activeGrant: {
      role: activeGrant.role,
      scopeType: activeGrant.scopeType,
      scopeKey: activeGrant.scopeKey,
    },
  };
  return (
    <>
      <KepalaHalaman judul="Tata kelola pemilik">
        <p>
          Pengawasan metadata dan penahanan pembekuan. Layar ini tidak melakukan
          mutasi editorial langsung — tanpa setujui, jadwalkan, atau terbitkan.
        </p>
      </KepalaHalaman>
      <NavigasiEditorial aktif="tata-kelola" />
      <TataKelolaPemilik viewer={viewer} />
    </>
  );
}
