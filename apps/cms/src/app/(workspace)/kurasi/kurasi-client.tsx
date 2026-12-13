/**
 * Kurasi dan navigasi M07 (Jalur C, UI saja).
 *
 * Tab Kurasi: antrean per ruang redaksi dengan mode
 * manual/otomatis/campuran. Tab Navigasi: label, jalur internal,
 * induk, dan pindah. Jalur luar mustahil secara konstruksi:
 * validasi menolak awalan selain / dan pola :// .
 */
"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CURATION_MODE_LABEL,
  createNavigationEntry,
  describeM07Error,
  isInternalPath,
  listCuration,
  listNavigation,
  moveNavigationEntry,
  newM07IdempotencyKey,
  sectionCapabilities,
  setCurationMode,
  validateNavigationPath,
  type CurationMode,
  type CurationQueue,
  type NavigationEntry,
} from "@/lib/m07-sections";

type Tab = "kurasi" | "navigasi";

export function KurasiClient({
  role,
  deskScopeKey,
  actorId,
}: {
  role: string;
  deskScopeKey: string;
  actorId: string;
}) {
  void actorId;
  const caps = sectionCapabilities(role);
  const [tab, setTab] = useState<Tab>("kurasi");
  return (
    <>
      <p>
        <a href="/">Beranda</a> / Kurasi dan navigasi
      </p>
      <h1>Kurasi dan navigasi</h1>
      <p role="note">
        <small>
          Ruang redaksi aktif: {deskScopeKey || "—"}. Kurasi mengikuti cakupan
          grant Anda; navigasi hanya menerima jalur internal.
        </small>
      </p>
      {caps.readOnly && (
        <p role="note">
          <small>{caps.manageDisabledReason}</small>
        </p>
      )}
      <div className="row" role="tablist" aria-label="Bagian kurasi">
        {(
          [
            { id: "kurasi", label: "Antrean kurasi" },
            { id: "navigasi", label: "Entri navigasi" },
          ] as { id: Tab; label: string }[]
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={tab === item.id ? "selected" : undefined}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {tab === "kurasi" ? (
        <KurasiPanel deskScopeKey={deskScopeKey} canManage={caps.canManage} />
      ) : (
        <NavigasiPanel canManage={caps.canManage} />
      )}
    </>
  );
}

function KurasiPanel({
  deskScopeKey,
  canManage,
}: {
  deskScopeKey: string;
  canManage: boolean;
}) {
  const [queues, setQueues] = useState<CurationQueue[]>([]);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [modeDraft, setModeDraft] = useState<Record<string, CurationMode>>({});

  const reload = useCallback(async () => {
    setLoading(true);
    setUnavailable(null);
    setError(null);
    try {
      const data = await listCuration(deskScopeKey || undefined);
      setQueues(data);
      setModeDraft(Object.fromEntries(data.map((q) => [q.id, q.mode])));
    } catch (err) {
      const described = describeM07Error(err);
      if (described.tone === "unavailable") setUnavailable(described.message);
      else setError(described.message);
      setQueues([]);
    } finally {
      setLoading(false);
    }
  }, [deskScopeKey]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function submitMode(queue: CurationQueue) {
    const next = modeDraft[queue.id] ?? queue.mode;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await setCurationMode(queue.id, {
        mode: next,
        expectedVersion: queue.version,
      });
      setNotice(
        `Mode antrean ${queue.deskScopeKey} menjadi ${CURATION_MODE_LABEL[next]}.`,
      );
      await reload();
    } catch (err) {
      setError(describeM07Error(err).message);
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <p role="status" aria-busy="true">
        Memuat antrean kurasi…
      </p>
    );
  }
  if (unavailable) {
    return (
      <section
        className="panel"
        role="status"
        aria-label="Layanan belum tersedia"
      >
        <h2>Layanan kurasi belum tersedia</h2>
        <p>{unavailable}</p>
        <div className="row">
          <button type="button" onClick={() => void reload()}>
            Muat ulang
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="panel" aria-label="Antrean kurasi">
      <h2>Antrean per ruang redaksi</h2>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {queues.length === 0 ? (
        <p role="status">Belum ada antrean kurasi pada cakupan ini.</p>
      ) : (
        <ul>
          {queues.map((queue) => (
            <li key={queue.id}>
              <strong>{queue.deskScopeKey}</strong>{" "}
              <small>
                · {CURATION_MODE_LABEL[queue.mode]} · v{queue.version}
              </small>
              {canManage ? (
                <div className="row">
                  <label>
                    Mode
                    <select
                      value={modeDraft[queue.id] ?? queue.mode}
                      onChange={(e) =>
                        setModeDraft((prev) => ({
                          ...prev,
                          [queue.id]: e.target.value as CurationMode,
                        }))
                      }
                      aria-label={`Mode antrean ${queue.deskScopeKey}`}
                    >
                      {(Object.keys(CURATION_MODE_LABEL) as CurationMode[]).map(
                        (mode) => (
                          <option key={mode} value={mode}>
                            {CURATION_MODE_LABEL[mode]}
                          </option>
                        ),
                      )}
                    </select>
                  </label>
                  <button
                    type="button"
                    onClick={() => void submitMode(queue)}
                    disabled={busy}
                  >
                    Simpan mode
                  </button>
                </div>
              ) : (
                <p>
                  <small>Perubahan mode memerlukan peran Admin.</small>
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      <p role="note">
        <small>
          Manual: hanya pilihan editor. Otomatis: hanya hasil kueri bagian.
          Campuran: kueri ditambah pilihan manual.
        </small>
      </p>
    </section>
  );
}

function NavigasiPanel({ canManage }: { canManage: boolean }) {
  const [entries, setEntries] = useState<NavigationEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState("");
  const [path, setPath] = useState("");
  const [parentId, setParentId] = useState("");

  const reload = useCallback(async () => {
    setLoading(true);
    setUnavailable(null);
    setError(null);
    try {
      setEntries(await listNavigation());
    } catch (err) {
      const described = describeM07Error(err);
      if (described.tone === "unavailable") setUnavailable(described.message);
      else setError(described.message);
      setEntries([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const options = useMemo(
    () => entries.map((e) => ({ id: e.id, label: `${e.label} (${e.path})` })),
    [entries],
  );

  async function submitCreate(event: React.FormEvent) {
    event.preventDefault();
    const pathError = validateNavigationPath(path);
    if (!label.trim()) {
      setError("Label wajib diisi.");
      return;
    }
    if (pathError) {
      setError(pathError);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await createNavigationEntry({
        label: label.trim(),
        path: path.trim(),
        parentId: parentId || null,
        idempotencyKey: newM07IdempotencyKey("nav"),
      });
      setLabel("");
      setPath("");
      setParentId("");
      setNotice("Entri navigasi dibuat.");
      await reload();
    } catch (err) {
      setError(describeM07Error(err).message);
    } finally {
      setBusy(false);
    }
  }

  async function submitMove(entry: NavigationEntry, nextParent: string) {
    if (nextParent === entry.id) {
      setError("Entri tidak dapat menjadi induk bagi dirinya sendiri.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await moveNavigationEntry(entry.id, {
        parentId: nextParent || null,
        expectedVersion: entry.version,
      });
      setNotice(`Entri “${entry.label}” dipindahkan.`);
      await reload();
    } catch (err) {
      setError(describeM07Error(err).message);
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <p role="status" aria-busy="true">
        Memuat navigasi…
      </p>
    );
  }
  if (unavailable) {
    return (
      <section
        className="panel"
        role="status"
        aria-label="Layanan belum tersedia"
      >
        <h2>Layanan navigasi belum tersedia</h2>
        <p>{unavailable}</p>
        <div className="row">
          <button type="button" onClick={() => void reload()}>
            Muat ulang
          </button>
        </div>
      </section>
    );
  }

  return (
    <>
      <section className="panel" aria-label="Daftar navigasi">
        <h2>Entri navigasi</h2>
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {entries.length === 0 ? (
          <p role="status">Belum ada entri navigasi.</p>
        ) : (
          <ul>
            {entries.map((entry) => (
              <li key={entry.id}>
                <strong>{entry.label}</strong>{" "}
                <small>
                  · {entry.path} · v{entry.version}
                </small>
                {!isInternalPath(entry.path) && (
                  <p role="alert">
                    <small>
                      Jalur tersimpan tidak valid; laporkan ke Admin.
                    </small>
                  </p>
                )}
                {canManage ? (
                  <MoveControl
                    entry={entry}
                    options={options.filter((o) => o.id !== entry.id)}
                    busy={busy}
                    onMove={(nextParent) => void submitMove(entry, nextParent)}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <p role="note">
          <small>
            Hanya jalur internal yang diterima (diawali / tanpa ://). Tautan
            luar mustahil disimpan; server menolaknya dan UI menolak lebih dulu.
          </small>
        </p>
      </section>

      {canManage && (
        <section className="panel" aria-label="Tambah entri">
          <h2>Tambah entri</h2>
          <form onSubmit={submitCreate}>
            <label>
              Label
              <input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                maxLength={80}
                placeholder="mis. Kabar Bangli"
                required
              />
            </label>
            <label>
              Jalur internal
              <input
                value={path}
                onChange={(e) => setPath(e.target.value)}
                maxLength={200}
                placeholder="mis. /kabar-bangli"
                required
                aria-describedby="bantuan-jalur"
              />
            </label>
            <small id="bantuan-jalur">
              Diawali / , tanpa spasi, tanpa :// . Contoh: /kabar-bangli.
            </small>
            <label>
              Induk
              <select
                value={parentId}
                onChange={(e) => setParentId(e.target.value)}
              >
                <option value="">Tanpa induk</option>
                {options.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="row">
              <button type="submit" disabled={busy}>
                {busy ? "Menyimpan…" : "Tambah entri"}
              </button>
            </div>
          </form>
        </section>
      )}
    </>
  );
}

function MoveControl({
  entry,
  options,
  busy,
  onMove,
}: {
  entry: NavigationEntry;
  options: { id: string; label: string }[];
  busy: boolean;
  onMove: (parentId: string) => void;
}) {
  const [draft, setDraft] = useState(entry.parentId ?? "");
  return (
    <form
      className="row"
      onSubmit={(e) => {
        e.preventDefault();
        onMove(draft);
      }}
    >
      <label>
        Induk baru
        <select value={draft} onChange={(e) => setDraft(e.target.value)}>
          <option value="">Akar (tanpa induk)</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" disabled={busy}>
        Pindahkan
      </button>
    </form>
  );
}
