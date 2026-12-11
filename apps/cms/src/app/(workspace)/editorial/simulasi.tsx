import type { ReactNode } from "react";
import Link from "next/link";

/** Pesan status dengan nada yang jelas untuk keadaan muat/kosong/tolak/gagal. */
export function PesanStatus({
  nada,
  children,
}: {
  nada: "memuat" | "kosong" | "ditolak" | "tidak-tersedia" | "sukses" | "info";
  children: ReactNode;
}) {
  const label: Record<typeof nada, string> = {
    memuat: "Memuat",
    kosong: "Kosong",
    ditolak: "Akses dibatasi",
    "tidak-tersedia": "Tidak tersedia",
    sukses: "Berhasil",
    info: "Info",
  };
  return (
    <p role={nada === "ditolak" ? "alert" : "status"} data-tone={nada}>
      <strong>{label[nada]}:</strong> {children}
    </p>
  );
}

/** Tombol nonaktif dengan alasan yang selalu terbaca (tidak pernah kontrol palsu). */
export function TombolNonaktif({
  label,
  alasan,
  idAlasan,
}: {
  label: string;
  alasan: string;
  idAlasan: string;
}) {
  return (
    <div>
      <button type="button" disabled aria-describedby={idAlasan}>
        {label}
      </button>
      <p id={idAlasan}>
        <small>{alasan}</small>
      </p>
    </div>
  );
}

/** Panel pembatas akses peran dengan alasan yang jelas. */
export function AksesDibatasi({
  peranAktif,
  peranIzin,
  kembaliKe,
  kembaliLabel,
}: {
  peranAktif: string;
  peranIzin: string;
  kembaliKe: string;
  kembaliLabel: string;
}) {
  return (
    <section className="panel" aria-labelledby="akses-dibatasi">
      <h2 id="akses-dibatasi">Akses dibatasi</h2>
      <PesanStatus nada="ditolak">
        Layar ini hanya untuk peran {peranIzin}. Peran aktif Anda adalah{" "}
        {peranAktif}, sehingga tidak ada tindakan yang dapat dilakukan di sini.
      </PesanStatus>
      <p>
        <a href={kembaliKe}>{kembaliLabel}</a>
      </p>
    </section>
  );
}

/** Navigasi antar layar editorial (tidak mengubah navigasi M02). */
export function NavigasiEditorial({ aktif }: { aktif: string }) {
  const tautan = [
    { id: "ruang-kerja", label: "Ruang kerja staf" },
    { id: "tinjauan", label: "Antrean tinjauan admin" },
    { id: "tata-kelola", label: "Tata kelola pemilik" },
  ];
  return (
    <nav aria-label="Layar editorial M04">
      <ul className="actions">
        {tautan.map((item) =>
          item.id === aktif ? (
            <li key={item.id} aria-current="page">
              {item.label}
            </li>
          ) : (
            <li key={item.id}>
              <a href={`/editorial/${item.id}`}>{item.label}</a>
            </li>
          ),
        )}
      </ul>
    </nav>
  );
}

export function KepalaHalaman({
  judul,
  children,
}: {
  judul: string;
  children?: ReactNode;
}) {
  return (
    <>
      <p>
        <Link href="/">Beranda</Link> /{" "}
        <Link href="/editorial">Editorial M04</Link>
      </p>
      <h1>{judul}</h1>
      {children}
    </>
  );
}
