"use client";

import { useRef, useState } from "react";
import {
  ALASAN_NONAKTIF,
  ARTIKEL_FIXTURE,
  PENUGASAN_FIXTURE,
  STATUS_TINJAU_LABEL,
  UMPAN_BALIK_FIXTURE,
  type ArtikelFixture,
  type PenugasanFixture,
} from "../fixtures";
import { TombolNonaktif } from "../simulasi";

const NAMA_STAF = "Made (staf)";

function artikelSaya(): ArtikelFixture[] {
  return ARTIKEL_FIXTURE.filter(
    (artikel) =>
      artikel.pemilik === NAMA_STAF ||
      PENUGASAN_FIXTURE.some(
        (tugas) =>
          tugas.artikelId === artikel.id && tugas.penerima === NAMA_STAF,
      ),
  );
}

function penugasanSaya(): PenugasanFixture[] {
  return PENUGASAN_FIXTURE.filter(
    (tugas) => tugas.penerima === NAMA_STAF && tugas.status === "terbuka",
  );
}

export function RuangKerjaStaf() {
  const tugas = penugasanSaya();
  const milik = artikelSaya();
  const pertama = tugas[0];
  const [tugasId, setTugasId] = useState(pertama ? pertama.id : "");
  const [status, setStatus] = useState(
    "Ruang kerja dimuat sebagai simulasi lokal.",
  );
  const [kirimUlang, setKirimUlang] = useState<string[]>([]);
  const detailRef = useRef<HTMLHeadingElement>(null);

  const tugasAktif =
    tugas.find((item) => item.id === tugasId) ?? pertama ?? null;
  const artikelAktif = tugasAktif
    ? (milik.find((item) => item.id === tugasAktif.artikelId) ?? null)
    : null;
  const umpanBalik = tugasAktif
    ? UMPAN_BALIK_FIXTURE.filter(
        (item) => item.artikelId === tugasAktif.artikelId,
      )
    : [];
  const butuhKirimUlang =
    artikelAktif !== null &&
    (artikelAktif.statusTinjau === "perubahan_diminta" ||
      artikelAktif.statusTinjau === "ditolak");
  const langkahKirimUlang = ["perbaiki", "simpan-studio"] as const;
  const langkahLabel: Record<(typeof langkahKirimUlang)[number], string> = {
    perbaiki: "Perbaiki naskah sesuai setiap poin umpan balik",
    "simpan-studio": "Simpan revisi baru melalui Studio (layar Berita)",
  };
  const kirimUlangLengkap = langkahKirimUlang.every((langkah) =>
    kirimUlang.includes(langkah),
  );

  function pilihTugas(id: string) {
    setTugasId(id);
    const dipilih = tugas.find((item) => item.id === id);
    setStatus(
      dipilih
        ? `Menampilkan detail penugasan untuk “${dipilih.judulArtikel}”.`
        : "Penugasan tidak ditemukan.",
    );
    detailRef.current?.focus({ preventScroll: false });
  }

  function alihkanLangkah(langkah: string, aktif: boolean) {
    setKirimUlang((sebelum) =>
      aktif
        ? [...sebelum, langkah]
        : sebelum.filter((item) => item !== langkah),
    );
    setStatus(
      aktif
        ? "Langkah persiapan kirim ulang ditandai."
        : "Tanda langkah persiapan kirim ulang dilepas.",
    );
  }

  return (
    <>
      <p role="status">{status}</p>

      <section className="panel" aria-labelledby="artikel-saya">
        <h2 id="artikel-saya">Artikel saya</h2>
        <ul>
          {milik.map((artikel) => {
            const ditugaskan = tugas.some(
              (item) => item.artikelId === artikel.id,
            );
            return (
              <li key={artikel.id}>
                <strong>{artikel.judul}</strong>
                <br />
                <small>
                  {artikel.pemilik === NAMA_STAF
                    ? "Milik saya"
                    : "Milik orang lain"}
                  {ditugaskan ? " · Ditugaskan kepada saya" : ""}
                  {" · "}
                  {STATUS_TINJAU_LABEL[artikel.statusTinjau]}
                  {" · Revisi "}
                  {artikel.revisiKerja}
                  {" · Risiko "}
                  {artikel.risiko}
                </small>
              </li>
            );
          })}
        </ul>
      </section>

      <section className="panel" aria-labelledby="detail-penugasan">
        <h2 id="detail-penugasan" ref={detailRef} tabIndex={-1}>
          Detail penugasan
        </h2>
        {tugasAktif ? (
          <>
            <label>
              Pilih penugasan
              <select
                value={tugasAktif.id}
                onChange={(event) => pilihTugas(event.target.value)}
              >
                {tugas.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.judulArtikel} — tenggat {item.tenggat}
                  </option>
                ))}
              </select>
            </label>
            <dl>
              <dt>Pemberi tugas</dt>
              <dd>{tugasAktif.pemberi}</dd>
              <dt>Tenggat</dt>
              <dd>{tugasAktif.tenggat}</dd>
              <dt>Prioritas</dt>
              <dd>{tugasAktif.prioritas}</dd>
              <dt>Status penugasan</dt>
              <dd>{tugasAktif.status}</dd>
              <dt>Ringkasan tugas</dt>
              <dd>{tugasAktif.ringkasan}</dd>
            </dl>
          </>
        ) : (
          <p>Tidak ada penugasan terbuka untuk Anda.</p>
        )}
      </section>

      <section className="panel" aria-labelledby="umpan-balik">
        <h2 id="umpan-balik">Umpan balik tinjauan</h2>
        {umpanBalik.length === 0 ? (
          <p>Belum ada umpan balik untuk penugasan yang dipilih.</p>
        ) : (
          <ul>
            {umpanBalik.map((item) => (
              <li key={item.id}>
                <p>
                  <strong>
                    {item.keputusan === "perubahan_diminta"
                      ? "Perubahan diminta"
                      : item.keputusan === "ditolak"
                        ? "Ditolak"
                        : "Komentar"}
                  </strong>{" "}
                  · Revisi {item.revisi} · {item.penulis} · {item.waktu}
                </p>
                <p>{item.isi}</p>
              </li>
            ))}
          </ul>
        )}
        <TombolNonaktif
          label="Ajukan untuk tinjauan"
          alasan={ALASAN_NONAKTIF.laneA}
          idAlasan="alasan-ajukan"
        />
      </section>

      {butuhKirimUlang && artikelAktif ? (
        <section className="panel" aria-labelledby="kirim-ulang">
          <h2 id="kirim-ulang">Kirim ulang — {artikelAktif.judul}</h2>
          <p>
            Artikel ini berstatus{" "}
            {STATUS_TINJAU_LABEL[artikelAktif.statusTinjau]}. Setiap suntingan
            membuat revisi baru; persetujuan lama otomatis kedaluwarsa karena
            terikat revisi dan digest tertentu.
          </p>
          <fieldset>
            <legend>Persiapan kirim ulang (simulasi lokal)</legend>
            {langkahKirimUlang.map((langkah) => (
              <label className="row" key={langkah}>
                <input
                  type="checkbox"
                  checked={kirimUlang.includes(langkah)}
                  onChange={(event) =>
                    alihkanLangkah(langkah, event.target.checked)
                  }
                />
                {langkahLabel[langkah]}
              </label>
            ))}
          </fieldset>
          {!kirimUlangLengkap && (
            <p role="status">
              <small>
                Lengkapi kedua langkah di atas sebelum tombol kirim ulang dapat
                dipertimbangkan.
              </small>
            </p>
          )}
          <TombolNonaktif
            label="Kirim ulang revisi"
            alasan={ALASAN_NONAKTIF.laneA}
            idAlasan="alasan-kirim-ulang"
          />
        </section>
      ) : null}
    </>
  );
}
