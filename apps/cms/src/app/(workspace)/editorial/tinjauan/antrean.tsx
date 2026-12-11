"use client";

import { useMemo, useRef, useState } from "react";
import {
  ALASAN_NONAKTIF,
  ARTIKEL_FIXTURE,
  DAFTAR_PERIKSA_ADMIN,
  PENUGASAN_FIXTURE,
  SIMULASI_LABEL,
  STAF_SINTETIK,
  STATUS_TINJAU_LABEL,
  bandingkanRevisi,
  revisiUntukArtikel,
  type ArtikelFixture,
} from "../fixtures";
import { TombolNonaktif } from "../simulasi";

const CAKUPAN_AKTIF = "bangli";
const KUNCI_IDEMPOTENSI = "sim-lokal-9f3a-44c1-tinjauan";

function artikelDalamCakupan(): ArtikelFixture[] {
  return ARTIKEL_FIXTURE.filter((artikel) => artikel.desk === CAKUPAN_AKTIF);
}

function artikelLuarCakupan(): ArtikelFixture[] {
  return ARTIKEL_FIXTURE.filter((artikel) => artikel.desk !== CAKUPAN_AKTIF);
}

export function AntreanAdmin() {
  const dalam = useMemo(artikelDalamCakupan, []);
  const luar = useMemo(artikelLuarCakupan, []);
  const pertama = dalam[0];
  const [artikelId, setArtikelId] = useState(pertama ? pertama.id : "");
  const [revisiNo, setRevisiNo] = useState<number | null>(null);
  const [diffDari, setDiffDari] = useState(1);
  const [diffKe, setDiffKe] = useState(2);
  const [periksa, setPeriksa] = useState<string[]>([]);
  const [alasan, setAlasan] = useState("");
  const [jadwal, setJadwal] = useState("2026-12-15T07:00");
  const [status, setStatus] = useState(
    "Antrean dimuat sebagai simulasi lokal untuk desk:bangli.",
  );
  const detailRef = useRef<HTMLHeadingElement>(null);

  const artikel =
    dalam.find((item) => item.id === artikelId) ?? pertama ?? null;
  const daftarRevisi = artikel ? revisiUntukArtikel(artikel.id) : [];
  const revisiAktif =
    daftarRevisi.find((item) => item.no === revisiNo) ??
    daftarRevisi[daftarRevisi.length - 1] ??
    null;
  const revisiDari =
    daftarRevisi.find((item) => item.no === diffDari) ?? null;
  const revisiKe = daftarRevisi.find((item) => item.no === diffKe) ?? null;
  const hasilBanding =
    revisiDari && revisiKe ? bandingkanRevisi(revisiDari, revisiKe) : null;
  const periksaLengkap = DAFTAR_PERIKSA_ADMIN.every((item) =>
    periksa.includes(item.id),
  );
  const layakKoreksi =
    artikel !== null && artikel.statusTinjau === "disetujui";

  function pilihArtikel(id: string) {
    setArtikelId(id);
    setRevisiNo(null);
    const dipilih = dalam.find((item) => item.id === id);
    setStatus(
      dipilih
        ? `Menampilkan “${dipilih.judul}” — revisi ${dipilih.revisiKerja}, risiko ${dipilih.risiko}.`
        : "Artikel tidak ditemukan dalam cakupan.",
    );
    detailRef.current?.focus({ preventScroll: false });
  }

  function alihkanPeriksa(id: string, aktif: boolean) {
    setPeriksa((sebelum) =>
      aktif
        ? [...sebelum, id]
        : sebelum.filter((item) => item !== id),
    );
    const jumlah = aktif ? periksa.length + 1 : periksa.length - 1;
    setStatus(
      `Daftar periksa: ${jumlah} dari ${DAFTAR_PERIKSA_ADMIN.length} lengkap.`,
    );
  }

  return (
    <>
      <p role="status">{status}</p>

      <section className="panel" aria-labelledby="antrean">
        <h2 id="antrean">Antrean — desk:bangli</h2>
        <ul>
          {dalam.map((item) => (
            <li key={item.id}>
              <strong>{item.judul}</strong>
              <br />
              <small>
                {STATUS_TINJAU_LABEL[item.statusTinjau]}
                {" · Revisi "}
                {item.revisiKerja}
                {" · Risiko "}
                {item.risiko}
                {item.embargoPada
                  ? ` · Embargo ${item.embargoPada}`
                  : " · Tanpa embargo"}
              </small>{" "}
              <button type="button" onClick={() => pilihArtikel(item.id)}>
                Buka
              </button>
            </li>
          ))}
        </ul>
        {luar.length > 0 && (
          <>
            <h3>Terkunci — di luar cakupan</h3>
            <ul>
              {luar.map((item) => (
                <li key={item.id}>
                  <strong>{item.judul}</strong>
                  <br />
                  <small id={`kunci-${item.id}`}>
                    {ALASAN_NONAKTIF.diLuarCakupan} (desk:{item.desk})
                  </small>{" "}
                  <button
                    type="button"
                    disabled
                    aria-describedby={`kunci-${item.id}`}
                  >
                    Buka
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      {artikel ? (
        <section className="panel" aria-labelledby="detail-artikel">
          <h2 id="detail-artikel" ref={detailRef} tabIndex={-1}>
            Detail — {artikel.judul}
          </h2>
          <p>
            <small>
              {SIMULASI_LABEL} · Slug {artikel.slug} · Pemilik {artikel.pemilik}
            </small>
          </p>
          <h3>Tahapan persetujuan</h3>
          <ul>
            {artikel.tahap.map((tahap) => (
              <li key={tahap.kunci}>
                <strong>{tahap.label}</strong> —{" "}
                {tahap.status === "selesai"
                  ? "selesai"
                  : tahap.status === "menunggu"
                    ? "menunggu"
                    : "diblokir"}
                <br />
                <small>{tahap.catatan}</small>
              </li>
            ))}
          </ul>

          <h3>Pratinjau revisi pasti</h3>
          {daftarRevisi.length === 0 ? (
            <p>
              Tidak ada fixture revisi untuk artikel ini. Pratinjau pasti
              menunggu layanan Lane A/B.
            </p>
          ) : (
            <>
              <label>
                Pilih revisi pasti
                <select
                  value={revisiAktif ? revisiAktif.no : ""}
                  onChange={(event) => {
                    setRevisiNo(Number(event.target.value));
                    setStatus(
                      `Pratinjau revisi ${event.target.value} (simulasi lokal).`,
                    );
                  }}
                >
                  {daftarRevisi.map((revisi) => (
                    <option key={revisi.no} value={revisi.no}>
                      Revisi {revisi.no} · {revisi.ringkasDigest}
                    </option>
                  ))}
                </select>
              </label>
              {revisiAktif ? (
                <div>
                  <p>
                    <small>
                      Digest {revisiAktif.ringkasDigest} ·{" "}
                      {revisiAktif.tersegel
                        ? "Segel sintetik — bukan bukti gerbang M04-00"
                        : "Belum tersegel"}
                    </small>
                  </p>
                  <h4>{revisiAktif.judul}</h4>
                  {revisiAktif.paragraf.map((paragraf, index) => (
                    <p key={index}>{paragraf}</p>
                  ))}
                </div>
              ) : null}

              <h3>Banding revisi</h3>
              <div className="row">
                <label>
                  Dari revisi
                  <select
                    value={diffDari}
                    onChange={(event) =>
                      setDiffDari(Number(event.target.value))
                    }
                  >
                    {daftarRevisi.map((revisi) => (
                      <option key={revisi.no} value={revisi.no}>
                        Revisi {revisi.no}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Ke revisi
                  <select
                    value={diffKe}
                    onChange={(event) => setDiffKe(Number(event.target.value))}
                  >
                    {daftarRevisi.map((revisi) => (
                      <option key={revisi.no} value={revisi.no}>
                        Revisi {revisi.no}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {hasilBanding && hasilBanding.length === 0 && (
                <p>Tidak ada perbedaan.</p>
              )}
              {hasilBanding && hasilBanding.length > 0 && (
                <ul className="diff">
                  {hasilBanding.map((perubahan, index) => (
                    <li
                      key={index}
                      className={
                        perubahan.jenis === "ditambah"
                          ? "diff-add"
                          : perubahan.jenis === "dihapus"
                            ? "diff-del"
                            : "diff-mod"
                      }
                    >
                      <strong>
                        {perubahan.jenis === "ditambah"
                          ? "Ditambah"
                          : perubahan.jenis === "dihapus"
                            ? "Dihapus"
                            : "Diubah"}
                        :
                      </strong>{" "}
                      {perubahan.bidang}
                      {perubahan.sebelum ? (
                        <>
                          <br />
                          <small>Sebelum: {perubahan.sebelum}</small>
                        </>
                      ) : null}
                      {perubahan.sesudah ? (
                        <>
                          <br />
                          <small>Sesudah: {perubahan.sesudah}</small>
                        </>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </section>
      ) : null}

      <section className="panel" aria-labelledby="daftar-periksa">
        <h2 id="daftar-periksa">Daftar periksa tinjauan</h2>
        <fieldset>
          <legend>Kelengkapan (simulasi lokal)</legend>
          {DAFTAR_PERIKSA_ADMIN.map((item) => (
            <label className="row" key={item.id}>
              <input
                type="checkbox"
                checked={periksa.includes(item.id)}
                onChange={(event) =>
                  alihkanPeriksa(item.id, event.target.checked)
                }
              />
              {item.label}
            </label>
          ))}
        </fieldset>
        <p role="status">
          {periksa.length} dari {DAFTAR_PERIKSA_ADMIN.length} lengkap.
          {!periksaLengkap &&
            " Tombol Setujui membutuhkan daftar periksa yang lengkap."}
        </p>
        <label>
          Alasan keputusan (wajib untuk minta perubahan atau tolak)
          <textarea
            value={alasan}
            onChange={(event) => setAlasan(event.target.value)}
            rows={3}
          />
        </label>
        <div className="row">
          <TombolNonaktif
            label="Setujui"
            alasan={
              periksaLengkap
                ? ALASAN_NONAKTIF.laneB
                : "Lengkapi daftar periksa terlebih dahulu. Setelah lengkap, tombol tetap nonaktif: " +
                  ALASAN_NONAKTIF.laneB
            }
            idAlasan="alasan-setujui"
          />
          <TombolNonaktif
            label="Minta perubahan"
            alasan={
              (alasan.trim() ? "" : "Isi alasan keputusan terlebih dahulu. ") +
              ALASAN_NONAKTIF.laneB
            }
            idAlasan="alasan-minta"
          />
          <TombolNonaktif
            label="Tolak"
            alasan={
              (alasan.trim() ? "" : "Isi alasan keputusan terlebih dahulu. ") +
              ALASAN_NONAKTIF.laneB
            }
            idAlasan="alasan-tolak"
          />
        </div>
      </section>

      <section className="panel" aria-labelledby="kelola-tugas">
        <h2 id="kelola-tugas">Kelola penugasan</h2>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            setStatus(
              "Penugasan tidak dikirim — layanan Lane A belum tersedia (simulasi lokal).",
            );
          }}
        >
          <label>
            Artikel
            <select defaultValue={dalam[0] ? dalam[0].id : ""}>
              {dalam.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.judul}
                </option>
              ))}
            </select>
          </label>
          <label>
            Penerima
            <select defaultValue={STAF_SINTETIK[0]}>
              {STAF_SINTETIK.map((nama) => (
                <option key={nama} value={nama}>
                  {nama}
                </option>
              ))}
            </select>
          </label>
          <label>
            Tenggat
            <input type="date" defaultValue="2026-12-15" />
          </label>
          <label>
            Prioritas
            <select defaultValue="normal">
              <option value="rendah">Rendah</option>
              <option value="normal">Normal</option>
              <option value="tinggi">Tinggi</option>
            </select>
          </label>
          <label>
            Ringkasan tugas
            <textarea
              rows={2}
              defaultValue="Tulis arahan liputan di sini (simulasi lokal)."
            />
          </label>
          <TombolNonaktif
            label="Tugaskan"
            alasan={ALASAN_NONAKTIF.laneA}
            idAlasan="alasan-tugaskan"
          />
        </form>
        <h3>Penugasan terbuka — desk:bangli</h3>
        <ul>
          {PENUGASAN_FIXTURE.map((tugas) => (
            <li key={tugas.id}>
              {tugas.judulArtikel} → {tugas.penerima} (tenggat {tugas.tenggat}){" "}
              <button
                type="button"
                disabled
                aria-describedby={`alasan-cabut-${tugas.id}`}
              >
                Cabut
              </button>
              <p id={`alasan-cabut-${tugas.id}`}>
                <small>{ALASAN_NONAKTIF.laneA}</small>
              </p>
            </li>
          ))}
        </ul>
      </section>

      <section className="panel" aria-labelledby="jadwal">
        <h2 id="jadwal">Jadwal dan embargo</h2>
        <p>
          Embargo artikel terpilih:{" "}
          <strong>
            {artikel && artikel.embargoPada
              ? artikel.embargoPada
              : "tanpa embargo"}
          </strong>
        </p>
        <label>
          Waktu tayang terjadwal
          <input
            type="datetime-local"
            value={jadwal}
            onChange={(event) => setJadwal(event.target.value)}
          />
        </label>
        <p>
          <small>Kunci idempotensi (sintetik, baca-saja): {KUNCI_IDEMPOTENSI}</small>
        </p>
        <TombolNonaktif
          label="Jadwalkan penerbitan"
          alasan={`${ALASAN_NONAKTIF.laneC} ${ALASAN_NONAKTIF.blokirM07}`}
          idAlasan="alasan-jadwal"
        />
        <TombolNonaktif
          label="Terbitkan sekarang"
          alasan={`${ALASAN_NONAKTIF.laneD} ${ALASAN_NONAKTIF.blokirM07}`}
          idAlasan="alasan-terbit"
        />
      </section>

      <section className="panel" aria-labelledby="tarik-koreksi">
        <h2 id="tarik-koreksi">Penarikan dan koreksi</h2>
        {layakKoreksi && artikel ? (
          <>
            <p role="status">
              {artikel.judul} berstatus disetujui (simulasi) sehingga layak
              untuk koreksi atau penarikan dalam simulasi ini.
            </p>
            <label>
              Alasan koreksi
              <textarea rows={2} defaultValue="" />
            </label>
            <label>
              Catatan koreksi untuk pembaca
              <textarea rows={2} defaultValue="" />
            </label>
            <div className="row">
              <TombolNonaktif
                label="Ajukan koreksi"
                alasan={ALASAN_NONAKTIF.laneD}
                idAlasan="alasan-koreksi"
              />
              <TombolNonaktif
                label="Tarik penerbitan"
                alasan={ALASAN_NONAKTIF.laneD}
                idAlasan="alasan-tarik"
              />
            </div>
          </>
        ) : (
          <p>
            Penarikan dan koreksi hanya untuk artikel berstatus disetujui.
            Artikel terpilih berstatus{" "}
            {artikel ? STATUS_TINJAU_LABEL[artikel.statusTinjau] : "—"}.
          </p>
        )}
      </section>
    </>
  );
}
