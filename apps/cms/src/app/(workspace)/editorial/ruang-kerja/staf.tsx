"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  describeApiError,
  formatDate,
  formatDateTime,
  getPreview,
  listArticleAssignments,
  listArticles,
  listAssignmentBoard,
  listReviews,
  submitForReview,
  REVIEW_STATE_LABEL,
  type ArticleMeta,
  type Assignment,
  type AssignmentBoardItem,
  type Review,
  type ReviewState,
  type ViewInfo,
} from "../api";
import { PesanStatus } from "../simulasi";

interface Ringkasan {
  article: ArticleMeta;
  title: string;
  reviewState: ReviewState;
  revisionId: string;
}

interface Pesan {
  nada: "sukses" | "ditolak" | "tidak-tersedia" | "info";
  teks: string;
}

const PRIORITAS_LABEL: Record<Assignment["priority"], string> = {
  low: "Rendah",
  normal: "Normal",
  high: "Tinggi",
  urgent: "Mendesak",
};

const PENUGASAN_STATUS: Record<Assignment["state"], string> = {
  open: "Terbuka",
  done: "Selesai",
  revoked: "Dicabut",
};

const KEPUTUSAN_LABEL: Record<Review["decision"], string> = {
  submitted: "Diajukan untuk tinjauan",
  commented: "Komentar",
  changes_requested: "Perubahan diminta",
  rejected: "Ditolak",
};

function nadaUntukError(error: unknown): Pesan {
  const d = describeApiError(error);
  return {
    nada: d.tone === "denied" ? "ditolak" : "tidak-tersedia",
    teks: d.message,
  };
}

export function RuangKerjaStaf({ viewer }: { viewer: ViewInfo }) {
  const [ringkasan, setRingkasan] = useState<Ringkasan[]>([]);
  const [terkunci, setTerkunci] = useState(0);
  const [papan, setPapan] = useState<AssignmentBoardItem[]>([]);
  const [detailPenugasan, setDetailPenugasan] = useState<Assignment[]>([]);
  const [terpilihId, setTerpilihId] = useState("");
  const [umpanBalik, setUmpanBalik] = useState<Review[]>([]);
  const [memuat, setMemuat] = useState(true);
  const [gagal, setGagal] = useState<Pesan | null>(null);
  const [pesan, setPesan] = useState<Pesan | null>(null);
  const [catatan, setCatatan] = useState("");
  const [sibuk, setSibuk] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let aktif = true;
    setMemuat(true);
    setGagal(null);
    (async () => {
      try {
        const [daftar, papanTugas] = await Promise.all([
          listArticles("own"),
          listAssignmentBoard({ state: "open" }),
        ]);
        const hasil = await Promise.allSettled(
          daftar.items.map(async (article) => {
            const preview = await getPreview(article.id);
            return {
              article,
              title: preview.title,
              reviewState: preview.reviewState,
              revisionId: preview.id,
            } satisfies Ringkasan;
          }),
        );
        if (!aktif) return;
        const terbaca: Ringkasan[] = [];
        let jumlahTerkunci = 0;
        for (const hasilSatu of hasil) {
          if (hasilSatu.status === "fulfilled") terbaca.push(hasilSatu.value);
          else jumlahTerkunci += 1;
        }
        setRingkasan(terbaca);
        setTerkunci(jumlahTerkunci);
        setPapan(papanTugas);
        setTerpilihId((sebelum) =>
          sebelum && terbaca.some((item) => item.article.id === sebelum)
            ? sebelum
            : (terbaca[0]?.article.id ?? ""),
        );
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

  useEffect(() => {
    if (!terpilihId) {
      setUmpanBalik([]);
      setDetailPenugasan([]);
      return;
    }
    let aktif = true;
    (async () => {
      const [balik, tugas] = await Promise.allSettled([
        listReviews(terpilihId),
        listArticleAssignments(terpilihId),
      ]);
      if (!aktif) return;
      setUmpanBalik(balik.status === "fulfilled" ? balik.value : []);
      setDetailPenugasan(tugas.status === "fulfilled" ? tugas.value : []);
    })();
    return () => {
      aktif = false;
    };
  }, [terpilihId, refresh]);

  const terpilih = useMemo(
    () => ringkasan.find((item) => item.article.id === terpilihId) ?? null,
    [ringkasan, terpilihId],
  );

  const penugasanTerpilih = useMemo(
    () =>
      detailPenugasan.find((tugas) => tugas.articleId === terpilihId) ?? null,
    [detailPenugasan, terpilihId],
  );

  const bisaAjukan =
    terpilih !== null &&
    terpilih.reviewState === "draft" &&
    terpilih.article.workingRevisionId !== null;

  const ajukan = useCallback(async () => {
    if (!terpilih || !terpilih.article.workingRevisionId) return;
    setSibuk(true);
    setPesan(null);
    try {
      await submitForReview(terpilih.article.id, {
        expectedVersion: terpilih.article.version,
        revisionId: terpilih.article.workingRevisionId,
        ...(catatan.trim() ? { note: catatan.trim() } : {}),
      });
      setCatatan("");
      setPesan({
        nada: "sukses",
        teks: "Revisi tersegel berhasil diajukan untuk tinjauan.",
      });
      setRefresh((nilai) => nilai + 1);
    } catch (error) {
      setPesan(nadaUntukError(error));
    } finally {
      setSibuk(false);
    }
  }, [catatan, terpilih]);

  return (
    <>
      {memuat ? (
        <PesanStatus nada="memuat">Memuat artikel dan penugasan…</PesanStatus>
      ) : null}
      {gagal ? <PesanStatus nada={gagal.nada}>{gagal.teks}</PesanStatus> : null}
      {pesan ? <PesanStatus nada={pesan.nada}>{pesan.teks}</PesanStatus> : null}

      <section className="panel" aria-labelledby="artikel-saya">
        <h2 id="artikel-saya">Artikel saya</h2>
        {!memuat && !gagal && ringkasan.length === 0 && papan.length === 0 ? (
          <p>Belum ada artikel milik sendiri atau penugasan untuk Anda.</p>
        ) : null}
        <ul>
          {ringkasan.map((item) => {
            const ditugaskan = papan.some(
              (tugas) => tugas.articleId === item.article.id,
            );
            const terkait = papan.find(
              (tugas) => tugas.articleId === item.article.id,
            );
            return (
              <li key={item.article.id}>
                <strong>{item.title}</strong>
                <br />
                <small>
                  Milik saya
                  {ditugaskan || terkait ? " · Ditugaskan kepada saya" : ""}
                  {" · "}
                  {REVIEW_STATE_LABEL[item.reviewState]}
                  {" · Revisi "}
                  {item.article.workingRevisionNo ?? "—"}
                  {" · Ruang redaksi "}
                  {item.article.deskScopeKey}
                </small>{" "}
                <button
                  type="button"
                  onClick={() => setTerpilihId(item.article.id)}
                >
                  Buka
                </button>
              </li>
            );
          })}
          {Array.from({ length: terkunci }).map((_, index) => (
            <li key={`terkunci-${index}`}>
              <strong>[Terkunci]</strong>
              <br />
              <small>
                Rincian artikel disembunyikan karena akses ditolak atau layanan
                tidak tersedia.
              </small>
            </li>
          ))}
        </ul>
      </section>

      <section className="panel" aria-labelledby="detail-penugasan">
        <h2 id="detail-penugasan">Detail penugasan</h2>
        {penugasanTerpilih ? (
          <dl>
            <dt>Penerima</dt>
            <dd>{viewer.actor.name}</dd>
            <dt>Status penugasan</dt>
            <dd>{PENUGASAN_STATUS[penugasanTerpilih.state]}</dd>
            <dt>Tenggat</dt>
            <dd>{formatDate(penugasanTerpilih.deadline)}</dd>
            <dt>Prioritas</dt>
            <dd>{PRIORITAS_LABEL[penugasanTerpilih.priority]}</dd>
            <dt>Ringkasan tugas</dt>
            <dd>{penugasanTerpilih.brief || "—"}</dd>
          </dl>
        ) : (
          <p>
            {terpilih
              ? "Tidak ada penugasan terbuka untuk artikel ini."
              : "Pilih artikel untuk melihat detail penugasan."}
          </p>
        )}
        {papan.length > 0 ? (
          <>
            <h3>Penugasan terbuka</h3>
            <ul>
              {papan.map((tugas) => (
                <li key={tugas.id}>
                  <button
                    type="button"
                    onClick={() => setTerpilihId(tugas.articleId)}
                  >
                    {tugas.articleTitle}
                  </button>{" "}
                  <small>
                    tenggat {formatDate(tugas.deadline)} ·{" "}
                    {PRIORITAS_LABEL[tugas.priority]}
                  </small>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>

      <section className="panel" aria-labelledby="umpan-balik">
        <h2 id="umpan-balik">Umpan balik tinjauan</h2>
        {!terpilih ? (
          <p>Pilih artikel untuk melihat umpan balik.</p>
        ) : umpanBalik.length === 0 ? (
          <p>Belum ada catatan tinjauan untuk artikel ini.</p>
        ) : (
          <ul>
            {umpanBalik.map((item) => (
              <li key={item.id}>
                <p>
                  <strong>{KEPUTUSAN_LABEL[item.decision]}</strong> ·{" "}
                  {formatDateTime(item.createdAt)}
                </p>
                <p>{item.body || "—"}</p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel" aria-labelledby="ajukan">
        <h2 id="ajukan">Ajukan untuk tinjauan</h2>
        {terpilih ? (
          <>
            <p>
              Status revisi kerja:{" "}
              <strong>{REVIEW_STATE_LABEL[terpilih.reviewState]}</strong>. Hanya
              revisi tersegel berstatus draf yang dapat diajukan.
            </p>
            <label>
              Catatan pengajuan (opsional)
              <textarea
                rows={2}
                value={catatan}
                onChange={(event) => setCatatan(event.target.value)}
                disabled={!bisaAjukan || sibuk}
              />
            </label>
            <button
              type="button"
              onClick={ajukan}
              disabled={!bisaAjukan || sibuk}
              aria-describedby="status-ajukan"
            >
              {sibuk ? "Mengajukan…" : "Ajukan untuk tinjauan"}
            </button>
            <p id="status-ajukan">
              <small>
                {bisaAjukan
                  ? "Pengajuan memakai revisi kerja tersegel saat ini."
                  : "Tidak dapat diajukan: revisi kerja bukan draf atau layanan menolak status ini."}
              </small>
            </p>
          </>
        ) : (
          <p>Pilih artikel terlebih dahulu.</p>
        )}
      </section>
    </>
  );
}
