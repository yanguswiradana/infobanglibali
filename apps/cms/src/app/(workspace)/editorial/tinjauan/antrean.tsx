"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  APPROVAL_STAGE_LABEL,
  describeApiError,
  diffRevisions,
  formatDate,
  formatDateTime,
  getApprovalState,
  getArticle,
  getFreezeStatus,
  getPreview,
  listArticleAssignments,
  listRevisions,
  listReviewQueue,
  listSchedules,
  newIdempotencyKey,
  cancelSchedule,
  contentBlocks,
  createSchedule,
  decideReview,
  assignArticle,
  recordApproval,
  revokeAssignment,
  toIsoWithOffset,
  REVIEW_STATE_LABEL,
  type ApprovalEvaluation,
  type ApprovalStage,
  type ArticleMeta,
  type Assignment,
  type DiffResult,
  type FreezeStatus,
  type Preview,
  type ReviewQueueItem,
  type Revision,
  type Schedule,
} from "../api";
import { PesanStatus, TombolNonaktif } from "../simulasi";

interface Pesan {
  nada: "sukses" | "ditolak" | "tidak-tersedia" | "info";
  teks: string;
}

const PRIORITAS: Array<{ value: Assignment["priority"]; label: string }> = [
  { value: "low", label: "Rendah" },
  { value: "normal", label: "Normal" },
  { value: "high", label: "Tinggi" },
  { value: "urgent", label: "Mendesak" },
];

const JADWAL_STATUS: Record<Schedule["state"], string> = {
  active: "Aktif",
  cancelled: "Dibatalkan",
  executed: "Dieksekusi",
  blocked: "Terblokir",
  failed: "Gagal",
};

const RISIKO_LABEL: Record<ApprovalEvaluation["riskTier"], string> = {
  standard: "Standar (1 persetujuan)",
  high: "Risiko-tinggi (2 persetujuan berbeda)",
  breaking: "Breaking (2 persetujuan berbeda + fakta)",
  sponsored: "Bersponsor — diblokir hingga M10",
};

function nadaUntukError(error: unknown): Pesan {
  const d = describeApiError(error);
  return {
    nada: d.tone === "denied" ? "ditolak" : "tidak-tersedia",
    teks: d.message,
  };
}

function nilaiTeks(value: unknown): string {
  if (value === undefined || value === null) return "—";
  if (typeof value === "string") return value || "(kosong)";
  try {
    const text = JSON.stringify(value);
    return text.length > 240 ? `${text.slice(0, 240)}…` : text;
  } catch {
    return "(tidak dapat ditampilkan)";
  }
}

export function AntreanAdmin() {
  const [antrean, setAntrean] = useState<ReviewQueueItem[]>([]);
  const [terpilihId, setTerpilihId] = useState("");
  const [article, setArticle] = useState<ArticleMeta | null>(null);
  const [revisi, setRevisi] = useState<Revision[]>([]);
  const [revisiNo, setRevisiNo] = useState<number | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [approval, setApproval] = useState<ApprovalEvaluation | null>(null);
  const [penugasan, setPenugasan] = useState<Assignment[]>([]);
  const [jadwal, setJadwal] = useState<Schedule[]>([]);
  const [beku, setBeku] = useState<FreezeStatus[]>([]);
  const [diffDari, setDiffDari] = useState<number | null>(null);
  const [diffKe, setDiffKe] = useState<number | null>(null);
  const [banding, setBanding] = useState<DiffResult | null>(null);

  const [memuat, setMemuat] = useState(true);
  const [gagal, setGagal] = useState<Pesan | null>(null);
  const [pesan, setPesan] = useState<Pesan | null>(null);
  const [sibuk, setSibuk] = useState(false);
  const [refresh, setRefresh] = useState(0);

  const [alasanKeputusan, setAlasanKeputusan] = useState("");
  const [faktaTerverifikasi, setFaktaTerverifikasi] = useState(false);

  const [penerimaId, setPenerimaId] = useState("");
  const [tenggat, setTenggat] = useState("");
  const [prioritas, setPrioritas] = useState<Assignment["priority"]>("normal");
  const [ringkasTugas, setRingkasTugas] = useState("");
  const [alasanCabut, setAlasanCabut] = useState("");

  const [waktuJadwal, setWaktuJadwal] = useState("");
  const [alasanJadwal, setAlasanJadwal] = useState("");

  const itemTerpilih = useMemo(
    () => antrean.find((item) => item.articleId === terpilihId) ?? null,
    [antrean, terpilihId],
  );

  // 1) Muat antrean sesuai cakupan grant aktif.
  useEffect(() => {
    let aktif = true;
    setMemuat(true);
    setGagal(null);
    (async () => {
      try {
        const daftar = await listReviewQueue();
        if (!aktif) return;
        setAntrean(daftar);
        setTerpilihId((sebelum) =>
          sebelum && daftar.some((item) => item.articleId === sebelum)
            ? sebelum
            : (daftar[0]?.articleId ?? ""),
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

  // 2) Muat metadata artikel, daftar revisi, penugasan, dan jadwal.
  useEffect(() => {
    if (!terpilihId) {
      setArticle(null);
      setRevisi([]);
      setRevisiNo(null);
      setPenugasan([]);
      setJadwal([]);
      return;
    }
    let aktif = true;
    (async () => {
      const [artikel, daftarRevisi, tugas, jadwalList] =
        await Promise.allSettled([
          getArticle(terpilihId),
          listRevisions(terpilihId),
          listArticleAssignments(terpilihId),
          listSchedules(terpilihId),
        ]);
      if (!aktif) return;
      const meta = artikel.status === "fulfilled" ? artikel.value : null;
      setArticle(meta);
      const revs =
        daftarRevisi.status === "fulfilled" ? daftarRevisi.value.items : [];
      setRevisi(revs);
      setRevisiNo(meta?.workingRevisionNo ?? revs[0]?.revisionNo ?? null);
      setDiffKe(meta?.workingRevisionNo ?? revs[0]?.revisionNo ?? null);
      setDiffDari(
        revs.find((rev) => rev.revisionNo !== meta?.workingRevisionNo)
          ?.revisionNo ??
          meta?.workingRevisionNo ??
          null,
      );
      setBanding(null);
      setPenugasan(tugas.status === "fulfilled" ? tugas.value : []);
      setJadwal(jadwalList.status === "fulfilled" ? jadwalList.value : []);
    })();
    return () => {
      aktif = false;
    };
  }, [terpilihId, refresh]);

  // 3) Pratinjau revisi pasti yang dipilih (persis seperti tersimpan).
  useEffect(() => {
    if (!article || revisiNo === null) {
      setPreview(null);
      return;
    }
    let aktif = true;
    (async () => {
      try {
        const hasil = await getPreview(article.id, revisiNo);
        if (aktif) setPreview(hasil);
      } catch {
        if (aktif) setPreview(null);
      }
    })();
    return () => {
      aktif = false;
    };
  }, [article, revisiNo, refresh]);

  // 4) Status persetujuan untuk revisi kerja saat ini (server-derived).
  useEffect(() => {
    if (!article || !article.workingRevisionId) {
      setApproval(null);
      return;
    }
    let aktif = true;
    (async () => {
      try {
        const hasil = await getApprovalState(
          article.id,
          article.workingRevisionId ?? undefined,
        );
        if (aktif) setApproval(hasil);
      } catch {
        if (aktif) setApproval(null);
      }
    })();
    return () => {
      aktif = false;
    };
  }, [article, refresh]);

  // 5) Status pembekuan nyata untuk org dan ruang redaksi artikel.
  useEffect(() => {
    let aktif = true;
    (async () => {
      const scope = article?.deskScopeKey;
      const hasil = await Promise.allSettled([
        getFreezeStatus("org"),
        scope ? getFreezeStatus(scope) : Promise.resolve(null),
      ]);
      if (!aktif) return;
      const daftar: FreezeStatus[] = [];
      for (const satu of hasil) {
        if (satu.status === "fulfilled" && satu.value) daftar.push(satu.value);
      }
      setBeku(daftar);
    })();
    return () => {
      aktif = false;
    };
  }, [article, refresh]);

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

  const mintaPerubahan = useCallback(() => {
    if (!article || !itemTerpilih) return;
    const reason = alasanKeputusan.trim();
    if (!reason) {
      setPesan({ nada: "info", teks: "Isi alasan keputusan terlebih dahulu." });
      return;
    }
    void jalankan(
      () =>
        decideReview(article.id, {
          expectedVersion: article.version,
          revisionId: itemTerpilih.revisionId,
          decision: "changes_requested",
          reason,
        }),
      "Perubahan diminta dan tercatat pada revisi tersebut.",
    );
  }, [alasanKeputusan, article, itemTerpilih, jalankan]);

  const tolak = useCallback(() => {
    if (!article || !itemTerpilih) return;
    const reason = alasanKeputusan.trim();
    if (!reason) {
      setPesan({ nada: "info", teks: "Isi alasan keputusan terlebih dahulu." });
      return;
    }
    void jalankan(
      () =>
        decideReview(article.id, {
          expectedVersion: article.version,
          revisionId: itemTerpilih.revisionId,
          decision: "rejected",
          reason,
        }),
      "Revisi ditolak dengan alasan yang tercatat.",
    );
  }, [alasanKeputusan, article, itemTerpilih, jalankan]);

  const setujui = useCallback(() => {
    if (!article || !article.workingRevisionId || !approval) return;
    const tahapBerikut = approval.missingStages[0];
    if (!tahapBerikut) {
      setPesan({
        nada: "info",
        teks: "Semua tahap persetujuan sudah selesai.",
      });
      return;
    }
    void jalankan(
      () =>
        recordApproval(article.id, {
          revisionId: article.workingRevisionId as string,
          stage: tahapBerikut,
          factsVerified: faktaTerverifikasi,
        }),
      `Persetujuan tahap ${APPROVAL_STAGE_LABEL[tahapBerikut]} tercatat.`,
    );
  }, [approval, article, faktaTerverifikasi, jalankan]);

  const tugaskan = useCallback(() => {
    if (!article) return;
    const id = penerimaId.trim();
    if (!id) {
      setPesan({
        nada: "info",
        teks: "Masukkan ID pengguna (UUID) penerima tugas.",
      });
      return;
    }
    const deadline = tenggat ? toIsoWithOffset(`${tenggat}T23:59`) : null;
    void jalankan(
      () =>
        assignArticle(article.id, {
          expectedVersion: article.version,
          assigneeUserId: id,
          deadline,
          priority: prioritas,
          brief: ringkasTugas.trim(),
        }),
      "Penugasan tersimpan.",
    );
  }, [article, jalankan, penerimaId, prioritas, ringkasTugas, tenggat]);

  const cabut = useCallback(
    (tugas: Assignment) => {
      const reason = alasanCabut.trim();
      if (!reason) {
        setPesan({
          nada: "info",
          teks: "Isi alasan pencabutan terlebih dahulu.",
        });
        return;
      }
      void jalankan(
        () =>
          revokeAssignment(tugas.articleId, tugas.id, {
            expectedVersion: tugas.version,
            reason,
          }),
        "Penugasan dicabut.",
      );
    },
    [alasanCabut, jalankan],
  );

  const jadwalkan = useCallback(() => {
    if (!article || !article.workingRevisionId) return;
    const runAt = toIsoWithOffset(waktuJadwal);
    if (!runAt) {
      setPesan({ nada: "info", teks: "Tentukan waktu tayang yang valid." });
      return;
    }
    void jalankan(
      () =>
        createSchedule(article.id, {
          revisionId: article.workingRevisionId as string,
          runAt,
          idempotencyKey: newIdempotencyKey(),
        }),
      "Jadwal tersimpan secara durabel.",
    );
  }, [article, jalankan, waktuJadwal]);

  const batalkanJadwal = useCallback(
    (schedule: Schedule) => {
      const reason = alasanJadwal.trim();
      if (!reason) {
        setPesan({ nada: "info", teks: "Isi alasan pembatalan jadwal." });
        return;
      }
      void jalankan(
        () =>
          cancelSchedule(schedule.articleId, schedule.id, {
            expectedVersion: schedule.version,
            reason,
          }),
        "Jadwal dibatalkan.",
      );
    },
    [alasanJadwal, jalankan],
  );

  const bandingkan = useCallback(async () => {
    if (!article || diffDari === null || diffKe === null) return;
    setSibuk(true);
    setPesan(null);
    try {
      const hasil = await diffRevisions(article.id, diffDari, diffKe);
      setBanding(hasil);
      setPesan({ nada: "sukses", teks: "Perbandingan revisi dimuat." });
    } catch (error) {
      setPesan(nadaUntukError(error));
    } finally {
      setSibuk(false);
    }
  }, [article, diffDari, diffKe]);

  const tahapBerikut = approval?.missingStages[0] ?? null;
  const perluFakta =
    approval !== null &&
    tahapBerikut !== null &&
    (tahapBerikut === "high2" || tahapBerikut === "breaking2");

  return (
    <>
      {memuat ? (
        <PesanStatus nada="memuat">Memuat antrean tinjauan…</PesanStatus>
      ) : null}
      {gagal ? <PesanStatus nada={gagal.nada}>{gagal.teks}</PesanStatus> : null}
      {pesan ? <PesanStatus nada={pesan.nada}>{pesan.teks}</PesanStatus> : null}

      <section className="panel" aria-labelledby="antrean">
        <h2 id="antrean">Antrean tinjauan</h2>
        {!memuat && !gagal && antrean.length === 0 ? (
          <p>Tidak ada revisi dalam tinjauan pada cakupan Anda saat ini.</p>
        ) : null}
        <ul>
          {antrean.map((item) => (
            <li key={item.revisionId}>
              <strong>{item.articleTitle}</strong>
              <br />
              <small>
                {REVIEW_STATE_LABEL[item.reviewState]}
                {" · Revisi "}
                {item.revisionNo}
                {" · Ruang redaksi "}
                {item.articleDeskScopeKey}
                {" · Diperbarui "}
                {formatDateTime(item.updatedAt)}
              </small>{" "}
              <button
                type="button"
                onClick={() => setTerpilihId(item.articleId)}
              >
                Buka
              </button>
            </li>
          ))}
        </ul>
      </section>

      {article ? (
        <section className="panel" aria-labelledby="detail-artikel">
          <h2 id="detail-artikel">Detail — {preview?.title ?? article.slug}</h2>
          <p>
            <small>
              Slug {article.slug} · Ruang redaksi {article.deskScopeKey} · Versi
              artikel {article.version} · Revisi kerja{" "}
              {article.workingRevisionNo ?? "—"}
            </small>
          </p>

          <h3>Tahapan persetujuan</h3>
          {approval ? (
            <>
              <p>
                <small>
                  Risiko server: {RISIKO_LABEL[approval.riskTier]} · kebijakan{" "}
                  {approval.policyVersion} · digest{" "}
                  {approval.sealedDigest.slice(0, 16)}…
                </small>
              </p>
              <ul>
                {approval.requiredStages.map((stage: ApprovalStage) => {
                  const selesai = approval.recordedStages.includes(stage);
                  return (
                    <li key={stage}>
                      <strong>{APPROVAL_STAGE_LABEL[stage]}</strong> —{" "}
                      {selesai ? "selesai" : "menunggu"}
                    </li>
                  );
                })}
              </ul>
              {approval.blocked ? (
                <PesanStatus nada="ditolak">
                  Konten bersponsor diblokir hingga eligibilitas komersial M10.
                </PesanStatus>
              ) : null}
              {!approval.isCurrentWorkingRevision ? (
                <PesanStatus nada="info">
                  Persetujuan terikat revisi kerja terbaru; revisi ini bukan
                  revisi kerja saat ini.
                </PesanStatus>
              ) : null}
              {approval.stageComplete ? (
                <PesanStatus nada="sukses">
                  Semua tahap persetujuan untuk revisi kerja sudah lengkap.
                </PesanStatus>
              ) : null}
            </>
          ) : (
            <p>Status persetujuan tidak tersedia untuk artikel ini.</p>
          )}

          <h3>Pratinjau revisi pasti</h3>
          {revisi.length === 0 ? (
            <p>Tidak ada revisi yang dapat dipratinjau.</p>
          ) : (
            <>
              <label>
                Pilih revisi
                <select
                  value={revisiNo ?? ""}
                  onChange={(event) => setRevisiNo(Number(event.target.value))}
                >
                  {revisi.map((rev) => (
                    <option key={rev.id} value={rev.revisionNo}>
                      Revisi {rev.revisionNo} · {rev.title}
                    </option>
                  ))}
                </select>
              </label>
              {preview ? (
                <div>
                  <p>
                    <small>
                      Digest {preview.contentHash.slice(0, 16)}… ·{" "}
                      {preview.reviewState
                        ? REVIEW_STATE_LABEL[preview.reviewState]
                        : "—"}
                      {preview.embargoAt
                        ? ` · Embargo ${formatDateTime(preview.embargoAt)}`
                        : " · Tanpa embargo"}
                    </small>
                  </p>
                  <h4>{preview.title}</h4>
                  <p>{preview.summary || "—"}</p>
                  {contentBlocks(preview.content).map((paragraf, index) => (
                    <p key={index}>{paragraf}</p>
                  ))}
                  <p>
                    <small>
                      Risiko:{" "}
                      {preview.riskFlags.length > 0
                        ? preview.riskFlags.join(", ")
                        : "tidak ada tanda risiko"}
                    </small>
                  </p>
                </div>
              ) : (
                <p>Pratinjau revisi tidak tersedia.</p>
              )}

              <h3>Banding revisi</h3>
              <div className="row">
                <label>
                  Dari revisi
                  <select
                    value={diffDari ?? ""}
                    onChange={(event) =>
                      setDiffDari(Number(event.target.value))
                    }
                  >
                    {revisi.map((rev) => (
                      <option key={rev.id} value={rev.revisionNo}>
                        Revisi {rev.revisionNo}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Ke revisi
                  <select
                    value={diffKe ?? ""}
                    onChange={(event) => setDiffKe(Number(event.target.value))}
                  >
                    {revisi.map((rev) => (
                      <option key={rev.id} value={rev.revisionNo}>
                        Revisi {rev.revisionNo}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  onClick={bandingkan}
                  disabled={sibuk || diffDari === null || diffKe === null}
                >
                  Bandingkan
                </button>
              </div>
              {banding ? (
                banding.changes.length === 0 ? (
                  <p>Tidak ada perbedaan.</p>
                ) : (
                  <ul className="diff">
                    {banding.changes.map((perubahan, index) => (
                      <li
                        key={index}
                        className={
                          perubahan.kind === "added"
                            ? "diff-add"
                            : perubahan.kind === "removed"
                              ? "diff-del"
                              : "diff-mod"
                        }
                      >
                        <strong>
                          {perubahan.kind === "added"
                            ? "Ditambah"
                            : perubahan.kind === "removed"
                              ? "Dihapus"
                              : "Diubah"}
                          :
                        </strong>{" "}
                        {perubahan.field}
                        {perubahan.before !== undefined ? (
                          <>
                            <br />
                            <small>
                              Sebelum: {nilaiTeks(perubahan.before)}
                            </small>
                          </>
                        ) : null}
                        {perubahan.after !== undefined ? (
                          <>
                            <br />
                            <small>Sesudah: {nilaiTeks(perubahan.after)}</small>
                          </>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )
              ) : null}
            </>
          )}
        </section>
      ) : null}

      <section className="panel" aria-labelledby="keputusan">
        <h2 id="keputusan">Keputusan tinjauan</h2>
        <label>
          Alasan keputusan (wajib untuk minta perubahan atau tolak)
          <textarea
            rows={3}
            value={alasanKeputusan}
            onChange={(event) => setAlasanKeputusan(event.target.value)}
          />
        </label>
        {perluFakta ? (
          <label className="row">
            <input
              type="checkbox"
              checked={faktaTerverifikasi}
              onChange={(event) => setFaktaTerverifikasi(event.target.checked)}
            />
            Fakta utama telah terverifikasi (wajib untuk tahap ini)
          </label>
        ) : null}
        <div className="row">
          <button
            type="button"
            onClick={setujui}
            disabled={
              sibuk ||
              !approval ||
              approval.blocked ||
              approval.stageComplete ||
              !article?.workingRevisionId
            }
            aria-describedby="alasan-setujui"
          >
            Setujui
          </button>
          <button
            type="button"
            onClick={mintaPerubahan}
            disabled={sibuk || !article || !itemTerpilih}
            aria-describedby="alasan-minta"
          >
            Minta perubahan
          </button>
          <button
            type="button"
            onClick={tolak}
            disabled={sibuk || !article || !itemTerpilih}
            aria-describedby="alasan-tolak"
          >
            Tolak
          </button>
        </div>
        <p id="alasan-setujui">
          <small>
            {approval?.stageComplete
              ? "Semua tahap selesai; tidak ada persetujuan tambahan."
              : `Tahap berikutnya: ${
                  tahapBerikut ? APPROVAL_STAGE_LABEL[tahapBerikut] : "—"
                }. Risiko dan tahap dihitung server.`}
          </small>
        </p>
        <p id="alasan-minta">
          <small>Perubahan diminta mengakhiri tinjauan revisi ini.</small>
        </p>
        <p id="alasan-tolak">
          <small>Penolakan mengakhiri tinjauan revisi ini.</small>
        </p>
      </section>

      <section className="panel" aria-labelledby="kelola-tugas">
        <h2 id="kelola-tugas">Kelola penugasan</h2>
        <label>
          ID pengguna penerima (UUID)
          <input
            value={penerimaId}
            onChange={(event) => setPenerimaId(event.target.value)}
            placeholder="00000000-0000-0000-0000-000000000000"
          />
        </label>
        <p>
          <small>
            Direktori pengguna belum tersedia sebagai rute; masukkan UUID staf
            yang memiliki grant editorial aktif.
          </small>
        </p>
        <label>
          Tenggat
          <input
            type="date"
            value={tenggat}
            onChange={(event) => setTenggat(event.target.value)}
          />
        </label>
        <label>
          Prioritas
          <select
            value={prioritas}
            onChange={(event) =>
              setPrioritas(event.target.value as Assignment["priority"])
            }
          >
            {PRIORITAS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Ringkasan tugas
          <textarea
            rows={2}
            value={ringkasTugas}
            onChange={(event) => setRingkasTugas(event.target.value)}
          />
        </label>
        <button type="button" onClick={tugaskan} disabled={sibuk || !article}>
          Tugaskan
        </button>

        <h3>Penugasan artikel ini</h3>
        {penugasan.length === 0 ? (
          <p>Tidak ada penugasan tercatat untuk artikel ini.</p>
        ) : (
          <ul>
            {penugasan.map((tugas) => (
              <li key={tugas.id}>
                <small>
                  Penerima {tugas.assigneeUserId} · {tugas.state} ·{" "}
                  {formatDate(tugas.deadline)} · versi {tugas.version}
                </small>{" "}
                {tugas.state === "open" ? (
                  <button
                    type="button"
                    onClick={() => cabut(tugas)}
                    disabled={sibuk}
                  >
                    Cabut
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <label>
          Alasan pencabutan
          <textarea
            rows={2}
            value={alasanCabut}
            onChange={(event) => setAlasanCabut(event.target.value)}
          />
        </label>
      </section>

      <section className="panel" aria-labelledby="jadwal">
        <h2 id="jadwal">Jadwal, embargo, dan pembekuan</h2>
        <p>
          Embargo revisi kerja:{" "}
          <strong>
            {preview?.embargoAt ? formatDateTime(preview.embargoAt) : "—"}
          </strong>
        </p>
        <h3>Status pembekuan</h3>
        {beku.length === 0 ? (
          <p>Status pembekuan tidak tersedia.</p>
        ) : (
          <ul>
            {beku.map((item) => (
              <li key={item.scopeKey}>
                <strong>{item.scopeKey}</strong> —{" "}
                {item.frozen ? "BEKU" : "tidak beku"}
                {item.initialized
                  ? ""
                  : " (belum diinisialisasi, gagal-tertutup)"}
              </li>
            ))}
          </ul>
        )}
        <label>
          Waktu tayang terjadwal
          <input
            type="datetime-local"
            value={waktuJadwal}
            onChange={(event) => setWaktuJadwal(event.target.value)}
          />
        </label>
        <button
          type="button"
          onClick={jadwalkan}
          disabled={sibuk || !article?.workingRevisionId}
        >
          Jadwalkan penerbitan
        </button>
        <TombolNonaktif
          label="Terbitkan sekarang"
          alasan="Diblokir hingga M07 — aktivasi publik dan pemeriksaan media/taksonomi belum tersedia pada rilis ini."
          idAlasan="alasan-terbit"
        />
        <h3>Jadwal tercatat</h3>
        {jadwal.length === 0 ? (
          <p>Belum ada jadwal untuk artikel ini.</p>
        ) : (
          <ul>
            {jadwal.map((item) => (
              <li key={item.id}>
                <small>
                  {JADWAL_STATUS[item.state]} · {formatDateTime(item.runAt)} ·
                  versi {item.version}
                  {item.lastError ? ` · ${item.lastError}` : ""}
                </small>{" "}
                {item.state === "active" ? (
                  <button
                    type="button"
                    onClick={() => batalkanJadwal(item)}
                    disabled={sibuk}
                  >
                    Batalkan
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <label>
          Alasan pembatalan jadwal
          <textarea
            rows={2}
            value={alasanJadwal}
            onChange={(event) => setAlasanJadwal(event.target.value)}
          />
        </label>
      </section>

      <section className="panel" aria-labelledby="tarik-koreksi">
        <h2 id="tarik-koreksi">Penarikan dan koreksi</h2>
        <p>
          Penarikan dan koreksi hanya berlaku untuk artikel yang sudah terbit.
          Aktivasi publik masih diblokir hingga M07, sehingga belum ada tindakan
          yang dapat dijalankan di sini.
        </p>
        <TombolNonaktif
          label="Ajukan koreksi"
          alasan="Diblokir hingga M07 — belum ada penerbitan publik yang dapat dikoreksi."
          idAlasan="alasan-koreksi"
        />
        <TombolNonaktif
          label="Tarik penerbitan"
          alasan="Diblokir hingga M07 — belum ada penerbitan publik yang dapat ditarik."
          idAlasan="alasan-tarik"
        />
      </section>
    </>
  );
}
