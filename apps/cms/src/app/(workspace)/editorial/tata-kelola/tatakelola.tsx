"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  approveUnfreeze,
  describeApiError,
  formatDateTime,
  freezeScope,
  getFreezeStatus,
  listArticles,
  type ArticleMeta,
  type FreezeStatus,
  type UnfreezeResult,
  type ViewInfo,
} from "../api";
import { PesanStatus } from "../simulasi";

interface Pesan {
  nada: "sukses" | "ditolak" | "tidak-tersedia" | "info";
  teks: string;
}

function nadaUntukError(error: unknown): Pesan {
  const d = describeApiError(error);
  return {
    nada: d.tone === "denied" ? "ditolak" : "tidak-tersedia",
    teks: d.message,
  };
}

export function TataKelolaPemilik({ viewer }: { viewer: ViewInfo }) {
  const [artikel, setArtikel] = useState<ArticleMeta[]>([]);
  const [beku, setBeku] = useState<FreezeStatus[]>([]);
  const [memuat, setMemuat] = useState(true);
  const [gagal, setGagal] = useState<Pesan | null>(null);
  const [pesan, setPesan] = useState<Pesan | null>(null);
  const [sibuk, setSibuk] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [cakupan, setCakupan] = useState("org");
  const [alasan, setAlasan] = useState("");
  const [catatanBuka, setCatatanBuka] = useState("");
  const [hasilBuka, setHasilBuka] = useState<UnfreezeResult | null>(null);

  useEffect(() => {
    let aktif = true;
    setMemuat(true);
    setGagal(null);
    (async () => {
      try {
        const daftar = await listArticles("all");
        if (!aktif) return;
        setArtikel(daftar.items);
        const scopes = Array.from(
          new Set(["org", ...daftar.items.map((item) => item.deskScopeKey)]),
        );
        const status = await Promise.allSettled(scopes.map(getFreezeStatus));
        if (!aktif) return;
        const terkumpul: FreezeStatus[] = [];
        for (const satu of status) {
          if (satu.status === "fulfilled") terkumpul.push(satu.value);
        }
        setBeku(terkumpul);
        setMemuat(false);
      } catch (error) {
        if (!aktif) return;
        setMemuat(false);
        setGagal(nadaUntukError(error));
      }
    })();
    return () => {
      aktif = false;
    };
  }, [refresh]);

  const scopes = useMemo(() => beku.map((item) => item.scopeKey), [beku]);

  const jalankan = useCallback(
    async (aksi: () => Promise<unknown>, sukses: string) => {
      setSibuk(true);
      setPesan(null);
      try {
        await aksi();
        setPesan({ nada: "sukses", teks: sukses });
        setRefresh((nilai) => nilai + 1);
      } catch (error) {
        setPesan(nadaUntukError(error));
      } finally {
        setSibuk(false);
      }
    },
    [],
  );

  const bekukan = useCallback(() => {
    const reason = alasan.trim();
    if (!reason) {
      setPesan({ nada: "info", teks: "Isi alasan pembekuan terlebih dahulu." });
      return;
    }
    void jalankan(
      () => freezeScope({ scopeKey: cakupan, reason }),
      `Cakupan ${cakupan} dibekukan dan tercatat pada audit.`,
    );
  }, [alasan, cakupan, jalankan]);

  const mintaBuka = useCallback(() => {
    void jalankan(async () => {
      const hasil = await approveUnfreeze({
        scopeKey: cakupan,
        ...(catatanBuka.trim() ? { note: catatanBuka.trim() } : {}),
      });
      setHasilBuka(hasil);
    }, `Persetujuan pembukaan untuk ${cakupan} direkam.`);
  }, [cakupan, catatanBuka, jalankan]);

  return (
    <>
      {memuat ? (
        <PesanStatus nada="memuat">
          Memuat metadata dan status pembekuan…
        </PesanStatus>
      ) : null}
      {gagal ? <PesanStatus nada={gagal.nada}>{gagal.teks}</PesanStatus> : null}
      {pesan ? <PesanStatus nada={pesan.nada}>{pesan.teks}</PesanStatus> : null}

      <section className="panel" aria-labelledby="pengawasan">
        <h2 id="pengawasan">Pengawasan metadata (hanya-baca)</h2>
        <p>
          <small>
            Ringkasan metadata seluruh artikel pada organisasi. Tidak ada status
            publik di sini dan tidak ada tindakan editorial.
          </small>
        </p>
        {!memuat && artikel.length === 0 ? (
          <p>Belum ada artikel untuk diawasi.</p>
        ) : (
          <ul>
            {artikel.map((item) => (
              <li key={item.id}>
                <strong>{item.slug}</strong>
                <br />
                <small>
                  Ruang redaksi {item.deskScopeKey} · pemilik {item.ownerUserId}{" "}
                  · revisi kerja {item.workingRevisionNo ?? "—"} · status{" "}
                  {item.publicationState} · diperbarui{" "}
                  {formatDateTime(item.updatedAt)}
                </small>
              </li>
            ))}
          </ul>
        )}
        <p>
          <small>
            Peran {viewer.activeGrant.role} bersifat tata kelola: tanpa menulis,
            menyetujui, menjadwalkan, atau menerbitkan.
          </small>
        </p>
      </section>

      <section className="panel" aria-labelledby="beku">
        <h2 id="beku">Penahanan pembekuan</h2>
        <p>
          Status di bawah dibaca dari kontrol darurat yang durabel. Cakupan yang
          belum diinisialisasi diperlakukan beku (gagal-tertutup).
        </p>
        {beku.length === 0 ? (
          <p>Status pembekuan tidak tersedia.</p>
        ) : (
          <ul>
            {beku.map((item) => (
              <li key={item.scopeKey}>
                <strong>{item.scopeKey}</strong> —{" "}
                {item.frozen ? "BEKU" : "tidak beku"}
                {item.initialized
                  ? ` · epoch ${item.freezeEpoch}`
                  : " · belum diinisialisasi"}
                {item.reason ? ` · ${item.reason}` : ""}
              </li>
            ))}
          </ul>
        )}

        <label>
          Cakupan
          <select
            value={cakupan}
            onChange={(event) => setCakupan(event.target.value)}
          >
            {scopes.map((scope) => (
              <option key={scope} value={scope}>
                {scope}
              </option>
            ))}
          </select>
        </label>
        <label>
          Alasan pembekuan (wajib)
          <textarea
            rows={2}
            value={alasan}
            onChange={(event) => setAlasan(event.target.value)}
          />
        </label>
        <button type="button" onClick={bekukan} disabled={sibuk}>
          Bekukan cakupan
        </button>

        <h3>Buka pembekuan</h3>
        <p>
          Pembukaan membutuhkan kuorum Owner dan Admin yang saling independen
          pada cakupan dan epoch yang sama. Persetujuan epoch lama tidak dapat
          dipakai ulang.
        </p>
        <label>
          Catatan pembukaan (opsional)
          <textarea
            rows={2}
            value={catatanBuka}
            onChange={(event) => setCatatanBuka(event.target.value)}
          />
        </label>
        <button type="button" onClick={mintaBuka} disabled={sibuk}>
          Minta buka pembekuan
        </button>
        {hasilBuka ? (
          <PesanStatus nada={hasilBuka.unfrozen ? "sukses" : "info"}>
            {hasilBuka.unfrozen
              ? `Cakupan ${cakupan} dibuka pada epoch ${hasilBuka.freezeEpoch}.`
              : `Persetujuan tercatat (${hasilBuka.approvals.length}). Kuorum Owner+Admin belum terpenuhi.`}
          </PesanStatus>
        ) : null}
      </section>
    </>
  );
}
