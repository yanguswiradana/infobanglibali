import type { ViewInfo } from "../api";
import { workspaceSession } from "@/lib/workspace";
import { AksesDibatasi, KepalaHalaman, NavigasiEditorial } from "../simulasi";
import { RuangKerjaStaf } from "./staf";

export const dynamic = "force-dynamic";

export default async function RuangKerjaPage() {
  const { activeGrant, actor } = await workspaceSession();
  if (activeGrant.role !== "staff") {
    return (
      <>
        <KepalaHalaman judul="Ruang kerja staf" />
        <NavigasiEditorial aktif="ruang-kerja" />
        <AksesDibatasi
          peranAktif={activeGrant.role}
          peranIzin="staff"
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
      <KepalaHalaman judul="Ruang kerja staf">
        <p>
          Artikel milik sendiri dan yang ditugaskan kepada Anda, lengkap dengan
          status tinjauan dan umpan balik nyata dari layanan editorial.
        </p>
      </KepalaHalaman>
      <NavigasiEditorial aktif="ruang-kerja" />
      <RuangKerjaStaf viewer={viewer} />
    </>
  );
}
