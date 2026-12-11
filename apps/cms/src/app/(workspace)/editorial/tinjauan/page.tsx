import { workspaceSession } from "@/lib/workspace";
import { AksesDibatasi, KepalaHalaman, NavigasiEditorial } from "../simulasi";
import { AntreanAdmin } from "./antrean";

export const dynamic = "force-dynamic";

export default async function TinjauanPage() {
  const { activeGrant } = await workspaceSession();
  if (activeGrant.role !== "admin") {
    return (
      <>
        <KepalaHalaman judul="Antrean tinjauan admin" />
        <NavigasiEditorial aktif="tinjauan" />
        <AksesDibatasi
          peranAktif={activeGrant.role}
          peranIzin="admin"
          kembaliKe="/editorial"
          kembaliLabel="Kembali ke Editorial M04"
        />
      </>
    );
  }
  return (
    <>
      <KepalaHalaman judul="Antrean tinjauan admin">
        <p>
          Antrean mengikuti cakupan grant aktif Anda
          {activeGrant.scopeType === "org"
            ? " (organisasi)"
            : ` (${activeGrant.scopeType}:${activeGrant.scopeKey})`}
          . Artikel di luar cakupan tidak pernah ditampilkan, bahkan dalam
          bentuk terkunci, agar rinciannya tidak bocor.
        </p>
      </KepalaHalaman>
      <NavigasiEditorial aktif="tinjauan" />
      <AntreanAdmin />
    </>
  );
}
