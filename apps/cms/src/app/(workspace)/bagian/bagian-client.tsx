/**
 * Registri bagian beranda M07 (Jalur B, UI saja).
 *
 * Daftar, buat, ubah nama, atur spesifikasi kueri dan pilihan manual.
 * Seluruh nilai dari rute /api/v1/sections (Jalur A/orchestrator);
 * bila rute belum mendarat, aksi dinonaktifkan dengan alasan jujur.
 */
"use client";

import { useCallback, useEffect, useState } from "react";
import {
  createSection,
  describeM07Error,
  listSections,
  newM07IdempotencyKey,
  renameSection,
  sectionCapabilities,
  updateSectionPicks,
  updateSectionQuery,
  validateManualPicks,
  validateQuerySpec,
  validateSectionKey,
  validateSectionTitle,
  type HomepageSection,
  type SectionQuerySpec,
} from "@/lib/m07-sections";

export function BagianClient({
  role,
  actorId,
  deskScopeKey,
}: {
  role: string;
  actorId: string;
  deskScopeKey: string;
}) {
  void actorId;
  void deskScopeKey;
  const caps = sectionCapabilities(role);
  const [items, setItems] = useState<HomepageSection[]>([]);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const [newKey, setNewKey] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [editTitle, setEditTitle] = useState("");
  const [query, setQuery] = useState<SectionQuerySpec>({});
  const [picksText, setPicksText] = useState("");

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    setUnavailable(null);
    try {
      const data = await listSections();
      setItems(data);
      setSelectedKey((prev) =>
        prev && data.some((s) => s.key === prev)
          ? prev
          : (data[0]?.key ?? null),
      );
    } catch (err) {
      const described = describeM07Error(err);
      if (described.tone === "unavailable") setUnavailable(described.message);
      else setError(described.message);
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const selected = items.find((s) => s.key === selectedKey) ?? null;

  useEffect(() => {
    if (selected) {
      setEditTitle(selected.title);
      setQuery(selected.querySpec ?? {});
      setPicksText((selected.manualPicks ?? []).join("\n"));
    }
  }, [selected?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submitCreate(event: React.FormEvent) {
    event.preventDefault();
    const keyError = validateSectionKey(newKey);
    const titleError = validateSectionTitle(newTitle);
    if (keyError ?? titleError) {
      setError(keyError ?? titleError ?? "Masukan belum valid.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const created = await createSection({
        key: newKey.trim().toLowerCase(),
        title: newTitle.trim(),
        idempotencyKey: newM07IdempotencyKey("section"),
      });
      setNewKey("");
      setNewTitle("");
      setNotice(`Bagian “${created.title}” dibuat.`);
      await reload();
      setSelectedKey(created.key);
    } catch (err) {
      setError(describeM07Error(err).message);
    } finally {
      setBusy(false);
    }
  }

  async function submitRename() {
    if (!selected) return;
    const titleError = validateSectionTitle(editTitle);
    if (titleError) {
      setError(titleError);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await renameSection(selected.key, {
        title: editTitle.trim(),
        expectedVersion: selected.version,
      });
      setNotice("Judul bagian disimpan.");
      await reload();
    } catch (err) {
      setError(describeM07Error(err).message);
    } finally {
      setBusy(false);
    }
  }

  async function submitQuery() {
    if (!selected) return;
    const issues = validateQuerySpec(query);
    if (issues.length > 0) {
      setError(issues[0] ?? "Spesifikasi kueri belum valid.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await updateSectionQuery(selected.key, {
        querySpec: query,
        expectedVersion: selected.version,
      });
      setNotice("Spesifikasi kueri disimpan.");
      await reload();
    } catch (err) {
      setError(describeM07Error(err).message);
    } finally {
      setBusy(false);
    }
  }

  async function submitPicks() {
    if (!selected) return;
    const picks = picksText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const picksError = validateManualPicks(picks);
    if (picksError) {
      setError(picksError);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await updateSectionPicks(selected.key, {
        manualPicks: picks,
        expectedVersion: selected.version,
      });
      setNotice("Pilihan manual disimpan.");
      await reload();
    } catch (err) {
      setError(describeM07Error(err).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <p>
        <a href="/">Beranda</a> / Bagian beranda
      </p>
      <h1>Bagian beranda</h1>
      <p role="note">
        <small>
          Registri tetap (fixed-shell) M07: kunci, judul, spesifikasi kueri,
          pilihan manual, dan versi. Penayang membaca proyeksi yang sama.
        </small>
      </p>

      {caps.readOnly && (
        <p role="note">
          <small>{caps.manageDisabledReason}</small>
        </p>
      )}

      {unavailable && (
        <section
          className="panel"
          role="status"
          aria-label="Layanan belum tersedia"
        >
          <h2>Layanan bagian belum tersedia</h2>
          <p>{unavailable}</p>
          <div className="row">
            <button type="button" onClick={() => void reload()}>
              Muat ulang
            </button>
          </div>
        </section>
      )}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}

      {loading ? (
        <p role="status" aria-busy="true">
          Memuat bagian…
        </p>
      ) : !unavailable && items.length === 0 ? (
        <section className="panel" aria-label="Kosong">
          <h2>Belum ada bagian</h2>
          <p>Registri masih kosong. Buat bagian pertama di bawah.</p>
        </section>
      ) : (
        !unavailable && (
          <section className="panel" aria-label="Daftar bagian">
            <h2>Daftar bagian</h2>
            <ul>
              {items.map((section) => (
                <li key={section.key}>
                  <button
                    type="button"
                    aria-pressed={section.key === selectedKey}
                    onClick={() => setSelectedKey(section.key)}
                  >
                    {section.title} ({section.key} · v{section.version})
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )
      )}

      {!unavailable && caps.canManage && (
        <section className="panel" aria-label="Buat bagian">
          <h2>Buat bagian</h2>
          <form onSubmit={submitCreate}>
            <label>
              Kunci
              <input
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
                maxLength={48}
                placeholder="mis. sorotan-bangli"
                required
              />
            </label>
            <label>
              Judul
              <input
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                maxLength={120}
                placeholder="mis. Sorotan Bangli"
                required
              />
            </label>
            <div className="row">
              <button type="submit" disabled={busy}>
                {busy ? "Menyimpan…" : "Buat bagian"}
              </button>
            </div>
          </form>
        </section>
      )}

      {selected && !unavailable && (
        <section className="panel" aria-label="Ubah bagian">
          <h2>
            Ubah — {selected.title} (v{selected.version})
          </h2>
          {caps.canManage ? (
            <>
              <label>
                Judul bagian
                <input
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  maxLength={120}
                />
              </label>
              <div className="row">
                <button type="button" onClick={submitRename} disabled={busy}>
                  Simpan judul
                </button>
              </div>

              <h3>Spesifikasi kueri</h3>
              <label>
                Slug kategori
                <input
                  value={query.categorySlug ?? ""}
                  onChange={(e) => {
                    const value = e.target.value;
                    setQuery((prev) => {
                      const next: SectionQuerySpec = { ...prev };
                      if (value) next.categorySlug = value;
                      else delete next.categorySlug;
                      return next;
                    });
                  }}
                  maxLength={160}
                  placeholder="mis. berita"
                />
              </label>
              <label>
                Slug wilayah
                <input
                  value={query.regionSlug ?? ""}
                  onChange={(e) => {
                    const value = e.target.value;
                    setQuery((prev) => {
                      const next: SectionQuerySpec = { ...prev };
                      if (value) next.regionSlug = value;
                      else delete next.regionSlug;
                      return next;
                    });
                  }}
                  maxLength={160}
                  placeholder="mis. bangli"
                />
              </label>
              <label>
                Tagar (pisahkan koma)
                <input
                  value={(query.tagSlugs ?? []).join(", ")}
                  onChange={(e) =>
                    setQuery((prev) => ({
                      ...prev,
                      tagSlugs: e.target.value
                        .split(",")
                        .map((t) => t.trim())
                        .filter(Boolean),
                    }))
                  }
                  maxLength={400}
                  placeholder="mis. upacara, pasar"
                />
              </label>
              <div className="row">
                <label>
                  Batas tampil
                  <input
                    type="number"
                    min={1}
                    max={30}
                    value={query.limit ?? ""}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setQuery((prev) => {
                        const next: SectionQuerySpec = { ...prev };
                        if (raw) next.limit = Number(raw);
                        else delete next.limit;
                        return next;
                      });
                    }}
                  />
                </label>
                <label>
                  Urutan
                  <select
                    value={query.sort ?? "terbaru"}
                    onChange={(e) =>
                      setQuery((prev) => ({
                        ...prev,
                        sort: e.target.value as "terbaru" | "terpopuler",
                      }))
                    }
                  >
                    <option value="terbaru">Terbaru</option>
                    <option value="terpopuler">Terpopuler</option>
                  </select>
                </label>
              </div>
              <div className="row">
                <button type="button" onClick={submitQuery} disabled={busy}>
                  Simpan kueri
                </button>
              </div>

              <h3>Pilihan manual</h3>
              <label>
                ID artikel (satu per baris, maks. 20)
                <textarea
                  rows={4}
                  value={picksText}
                  onChange={(e) => setPicksText(e.target.value)}
                  placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                />
              </label>
              <div className="row">
                <button type="button" onClick={submitPicks} disabled={busy}>
                  Simpan pilihan
                </button>
              </div>
              <p role="note">
                <small>
                  Setiap simpan memakai versi {selected.version} (If-Match).
                  Bila versi berubah di server, muat ulang lalu ulangi.
                </small>
              </p>
            </>
          ) : (
            <dl>
              <dt>Kunci</dt>
              <dd>{selected.key}</dd>
              <dt>Judul</dt>
              <dd>{selected.title}</dd>
              <dt>Versi</dt>
              <dd>{selected.version}</dd>
            </dl>
          )}
        </section>
      )}
    </>
  );
}
