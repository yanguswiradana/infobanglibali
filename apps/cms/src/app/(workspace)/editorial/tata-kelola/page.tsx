import { workspaceSession } from "@/lib/workspace";
import { AksesDibatasi, KepalaHalaman, NavigasiEditorial } from "../simulasi";
import { TataKelolaPemilik } from "./tatakelola";

export const dynamic = "force-dynamic";

export default async function TataKelolaPage() {
  const { activeGrant } = await workspaceSession();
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
  return (
    <>
      <KepalaHalaman judul="Tata kelola pemilik">
        <p>
          Pengawasan metadata dan penahanan pembekuan. Layar ini hanya-baca —
          tanpa tombol tulis, setujui, jadwalkan, atau terbitkan.
        </p>
      </KepalaHalaman>
      <NavigasiEditorial aktif="tata-kelola" />
      <TataKelolaPemilik />
    </>
  );
}
