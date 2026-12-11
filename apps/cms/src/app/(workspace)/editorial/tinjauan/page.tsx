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
          Cakupan antrean: ruang redaksi (desk) pada grant aktif — di sini{" "}
          <strong>desk:bangli</strong>. Artikel di luar cakupan ditampilkan
          terkunci, bukan disembunyikan diam-diam.
        </p>
      </KepalaHalaman>
      <NavigasiEditorial aktif="tinjauan" />
      <AntreanAdmin />
    </>
  );
}
