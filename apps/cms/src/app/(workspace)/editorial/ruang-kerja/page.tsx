import { workspaceSession } from "@/lib/workspace";
import { AksesDibatasi, KepalaHalaman, NavigasiEditorial } from "../simulasi";
import { RuangKerjaStaf } from "./staf";

export const dynamic = "force-dynamic";

export default async function RuangKerjaPage() {
  const { activeGrant } = await workspaceSession();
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
  return (
    <>
      <KepalaHalaman judul="Ruang kerja staf">
        <p>
          Artikel milik sendiri dan yang ditugaskan kepada Anda, lengkap dengan
          umpan balik tinjauan.
        </p>
      </KepalaHalaman>
      <NavigasiEditorial aktif="ruang-kerja" />
      <RuangKerjaStaf />
    </>
  );
}
