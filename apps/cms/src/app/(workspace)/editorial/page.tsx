import { workspaceSession } from "@/lib/workspace";
import { KepalaHalaman, NavigasiEditorial } from "./simulasi";

export const dynamic = "force-dynamic";

const KARTU = [
  {
    id: "ruang-kerja",
    judul: "Ruang kerja staf",
    peran: "staff" as const,
    deskripsi:
      "Artikel milik sendiri dan yang ditugaskan, detail penugasan, " +
      "pengajuan tinjauan, umpan balik, serta kirim ulang setelah " +
      "perubahan diminta.",
  },
  {
    id: "tinjauan",
    judul: "Antrean tinjauan admin",
    peran: "admin" as const,
    deskripsi:
      "Antrean sesuai cakupan, kelola penugasan, pratinjau revisi pasti " +
      "dan banding, daftar periksa, persetujuan, tahapan, penjadwalan, " +
      "penarikan, dan koreksi.",
  },
  {
    id: "tata-kelola",
    judul: "Tata kelola pemilik",
    peran: "owner" as const,
    deskripsi:
      "Pengawasan metadata dan penahanan pembekuan. Tanpa mutasi " +
      "editorial langsung.",
  },
];

export default async function EditorialIndex() {
  const { activeGrant, actor } = await workspaceSession();
  const peran = activeGrant.role;
  return (
    <>
      <KepalaHalaman judul="Alur editorial M04">
        <p role="status">
          Selamat datang, {actor.name}. Peran aktif: {peran}. Pilih layar di
          bawah sesuai peran Anda.
        </p>
      </KepalaHalaman>
      <NavigasiEditorial aktif="" />
      {KARTU.map((kartu) => {
        const boleh = peran === kartu.peran;
        return (
          <section key={kartu.id} className="panel" aria-labelledby={kartu.id}>
            <h2 id={kartu.id}>{kartu.judul}</h2>
            <p>{kartu.deskripsi}</p>
            {boleh ? (
              <p>
                <a href={`/editorial/${kartu.id}`}>Buka {kartu.judul}</a>
              </p>
            ) : (
              <p role="note">
                <small>
                  Tidak tersedia untuk peran {peran} — layar ini hanya untuk
                  peran {kartu.peran}.
                </small>
              </p>
            )}
          </section>
        );
      })}
    </>
  );
}
