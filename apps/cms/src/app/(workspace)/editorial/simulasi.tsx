import type { ReactNode } from "react";
import {
  ALASAN_NONAKTIF,
  SIMULASI_CATATAN,
  SIMULASI_LABEL,
} from "./fixtures";

/** Lencana wajib pada setiap status sintetik. */
export function LencanaSimulasi() {
  return (
    <p>
      <strong>{SIMULASI_LABEL}</strong>
      <br />
      <small>{SIMULASI_CATATAN}</small>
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
  alasan: (typeof ALASAN_NONAKTIF)[keyof typeof ALASAN_NONAKTIF] | string;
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
      <LencanaSimulasi />
      <p role="status">
        Layar ini hanya untuk peran {peranIzin}. Peran aktif Anda adalah{" "}
        {peranAktif}, sehingga tidak ada tindakan yang dapat dilakukan di sini.
      </p>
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
        <a href="/">Beranda</a> / <a href="/editorial">Editorial M04</a>
      </p>
      <h1>{judul}</h1>
      <LencanaSimulasi />
      {children}
    </>
  );
}
