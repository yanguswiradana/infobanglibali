"use client";

import { useState } from "react";
import {
  ALASAN_NONAKTIF,
  ARTIKEL_FIXTURE,
  CAKUPAN_BEKU_FIXTURE,
  STATUS_TINJAU_LABEL,
  type CakupanBeku,
} from "../fixtures";
import { TombolNonaktif } from "../simulasi";

export function TataKelolaPemilik() {
  const [cakupan] = useState<CakupanBeku[]>(CAKUPAN_BEKU_FIXTURE);
  const [status, setStatus] = useState(
    "Ringkasan tata kelola dimuat sebagai simulasi lokal.",
  );

  return (
    <>
      <p role="status">{status}</p>

      <section className="panel" aria-labelledby="pengawasan">
        <h2 id="pengawasan">Pengawasan metadata (hanya-baca)</h2>
        <p>
          <small>
            Ringkasan sintetik seluruh artikel — bukan status publik.
          </small>
        </p>
        <ul>
          {ARTIKEL_FIXTURE.map((artikel) => (
            <li key={artikel.id}>
              <strong>{artikel.judul}</strong>
              <br />
              <small>
                Slug {artikel.slug} · Ruang redaksi {artikel.desk} · Pemilik{" "}
                {artikel.pemilik} · Risiko {artikel.risiko} ·{" "}
                {STATUS_TINJAU_LABEL[artikel.statusTinjau]} · Revisi{" "}
                {artikel.revisiKerja}
              </small>
            </li>
          ))}
        </ul>
        <p>
          <small>
            Tidak ada tindakan editorial pada tabel ini.{" "}
            {ALASAN_NONAKTIF.peranPemilik}
          </small>
        </p>
      </section>

      <section className="panel" aria-labelledby="beku">
        <h2 id="beku">Penahanan pembekuan (simulasi lokal)</h2>
        <ul>
          {cakupan.map((item) => (
            <li key={item.kunci}>
              <strong>{item.label}</strong> —{" "}
              {item.beku ? "BEKU" : "tidak beku"} (simulasi)
            </li>
          ))}
        </ul>
        <p>
          Pembukaan pembekuan nyata membutuhkan kuorum Owner dan Admin yang
          saling independen pada cakupan dan epoch yang sama. Permintaan
          kedaluwarsa tidak dapat dibuka dengan persetujuan lama.
        </p>
        <div className="row">
          <TombolNonaktif
            label="Bekukan cakupan"
            alasan={ALASAN_NONAKTIF.laneC}
            idAlasan="alasan-beku"
          />
          <TombolNonaktif
            label="Minta buka pembekuan"
            alasan={ALASAN_NONAKTIF.laneC}
            idAlasan="alasan-buka"
          />
        </div>
        <p>
          <button
            type="button"
            onClick={() =>
              setStatus(
                "Status penahanan dibaca ulang dari fixture simulasi lokal — tetap tidak beku.",
              )
            }
          >
            Muat ulang status penahanan
          </button>
        </p>
      </section>
    </>
  );
}
