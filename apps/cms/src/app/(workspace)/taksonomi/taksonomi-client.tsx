/**
 * Layar taksonomi Lane E (Bahasa Indonesia, data runtime saja).
 *
 * Admin mengelola (buat/ubah/pindah/gabung/alias/arsip + putusan usulan);
 * Staf membaca + mengusulkan; Owner hanya membaca. Setiap nilai dimuat
 * dari layanan `/api/v1/taxonomy/**` (Lane D). Bila titik layanan belum
 * mendarat, aksi dinonaktifkan dengan alasan — tidak ada keberhasilan
 * palsu dan tidak ada data contoh.
 */
"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  archiveTerm,
  createSuggestion,
  createTerm,
  decideSuggestion,
  getMergePreview,
  listAliases,
  listMerges,
  listSuggestions,
  listTerms,
  moveTerm,
  proposeMerge,
  publishMerge,
  removeAlias,
  addAlias,
  updateTerm,
  TaxonomyApiError,
  type MergeProposal,
  type Suggestion,
  type TagAlias,
  type Term,
} from "@/lib/taxonomy-api";
import {
  buildTree,
  describeTaxonomyError,
  flattenTree,
  normalizeSlugPreview,
  roleCapabilities,
  validateMoveLocal,
  type Role,
  type TermKind,
} from "@/lib/taxonomy-tree";

type Tab = "kategori" | "wilayah" | "tagar" | "usulan" | "gabung";

const TABS: { id: Tab; label: string }[] = [
  { id: "kategori", label: "Kategori" },
  { id: "wilayah", label: "Wilayah" },
  { id: "tagar", label: "Tagar" },
  { id: "usulan", label: "Usulan" },
  { id: "gabung", label: "Gabung" },
];

type LoadStatus = "idle" | "loading" | "ready" | "error";

interface LoadError {
  tone: "denied" | "unavailable" | "validation" | "conflict";
  message: string;
  status: number;
}

function toLoadError(error: unknown): LoadError {
  if (error instanceof TaxonomyApiError) {
    const described = describeTaxonomyError({
      status: error.status,
      code: error.code,
    });
    return { ...described, status: error.status };
  }
  return {
    tone: "unavailable",
    message: "Terjadi kesalahan yang tidak terduga.",
    status: 0,
  };
}

function useTermList(kind: TermKind | null) {
  const [terms, setTerms] = useState<Term[]>([]);
  const [status, setStatus] = useState<LoadStatus>("idle");
  const [error, setError] = useState<LoadError | null>(null);
  const [search, setSearch] = useState("");
  const [showArchived, setShowArchived] = useState(false);

  const load = useCallback(
    async (override?: { search?: string; archived?: boolean }) => {
      if (!kind) return;
      setStatus("loading");
      setError(null);
      const q = override?.search ?? search;
      const archived = override?.archived ?? showArchived;
      try {
        const data = await listTerms(kind, {
          search: q.trim() ? q.trim() : undefined,
          state: archived ? "all" : "active",
        });
        setTerms(data);
        setStatus("ready");
      } catch (err) {
        setError(toLoadError(err));
        setStatus("error");
      }
    },
    [kind, search, showArchived],
  );

  useEffect(() => {
    if (kind) void load();
    // Pemuatan awal per jenis; pencarian ulang via tombol Cari.
  }, [kind]);

  return {
    terms,
    status,
    error,
    search,
    setSearch,
    showArchived,
    setShowArchived,
    load,
  };
}

function StateNotice({
  error,
  onRetry,
  context,
}: {
  error: LoadError;
  onRetry: () => void;
  context: string;
}) {
  return (
    <section
      className="panel"
      role={error.tone === "denied" ? "alert" : "status"}
      aria-label={`${context} tidak dapat dimuat`}
    >
      <h3>
        {error.tone === "denied"
          ? "Akses ditolak"
          : error.tone === "conflict"
            ? "Konflik versi"
            : error.status === 404
              ? "Layanan belum tersedia"
              : "Layanan tidak tersedia"}
      </h3>
      <p>{error.message}</p>
      {error.status === 404 && (
        <p>
          <small>
            Alasan: titik layanan taksonomi (Lane D) belum mendarat pada cabang
            ini. Layar ini menunggu seam tersebut; tidak ada data yang diubah.
          </small>
        </p>
      )}
      <div className="row">
        <button type="button" onClick={onRetry}>
          Muat ulang
        </button>
      </div>
    </section>
  );
}

function TermNodeView({
  node,
  roots,
  kind,
  kindLabel,
  canManage,
  manageDisabledReason,
  flatOptions,
  onChanged,
}: {
  node: ReturnType<typeof buildTree>[number];
  roots: ReturnType<typeof buildTree>;
  kind: Exclude<TermKind, "tag">;
  kindLabel: string;
  canManage: boolean;
  manageDisabledReason: string | null;
  flatOptions: { id: string; label: string }[];
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(node.depth < 1);
  const [mode, setMode] = useState<"none" | "edit" | "move" | "archive">(
    "none",
  );
  const [name, setName] = useState(node.name);
  const [slug, setSlug] = useState(node.slug);
  const [parentId, setParentId] = useState<string>(node.parentId ?? "");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [tone, setTone] = useState<"ok" | "fail">("ok");

  async function submitEdit() {
    if (!name.trim()) {
      setTone("fail");
      setMessage("Nama tidak boleh kosong.");
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await updateTerm(kind, node.id, {
        name: name.trim(),
        slug: slug.trim() || undefined,
        expectedVersion: node.version,
      });
      setTone("ok");
      setMessage(`${kindLabel} diperbarui.`);
      setMode("none");
      onChanged();
    } catch (err) {
      const described =
        err instanceof TaxonomyApiError
          ? describeTaxonomyError({ status: err.status, code: err.code })
          : { message: "Gagal menyimpan." };
      setTone("fail");
      setMessage(described.message);
    } finally {
      setBusy(false);
    }
  }

  async function submitMove() {
    const nextParent = parentId === "" ? null : parentId;
    const check = validateMoveLocal(roots, kind, node.id, nextParent);
    if (!check.ok) {
      setTone("fail");
      setMessage(check.reason ?? "Pemindahan ditolak.");
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await moveTerm(kind, node.id, {
        parentId: nextParent,
        expectedVersion: node.version,
      });
      setTone("ok");
      setMessage(`${kindLabel} dipindahkan.`);
      setMode("none");
      onChanged();
    } catch (err) {
      const described =
        err instanceof TaxonomyApiError
          ? describeTaxonomyError({ status: err.status, code: err.code })
          : { message: "Gagal memindahkan." };
      setTone("fail");
      setMessage(described.message);
    } finally {
      setBusy(false);
    }
  }

  async function submitArchive() {
    if (!reason.trim()) {
      setTone("fail");
      setMessage("Alasan pengarsipan wajib diisi.");
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await archiveTerm(kind, node.id, {
        expectedVersion: node.version,
        reason: reason.trim(),
      });
      setTone("ok");
      setMessage(`${kindLabel} diarsipkan. Tautan lama dipertahankan.`);
      setMode("none");
      onChanged();
    } catch (err) {
      const described =
        err instanceof TaxonomyApiError
          ? describeTaxonomyError({ status: err.status, code: err.code })
          : { message: "Gagal mengarsipkan." };
      setTone("fail");
      setMessage(described.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <li>
      <div className="row">
        {node.children.length > 0 ? (
          <button
            type="button"
            aria-expanded={open}
            aria-label={open ? `Tutup ${node.name}` : `Buka ${node.name}`}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? "▾" : "▸"}
          </button>
        ) : (
          <span aria-hidden="true">·</span>
        )}
        <span>
          <strong>{node.name}</strong>{" "}
          <small>
            /{node.slug} · v{node.version}
          </small>{" "}
          {node.state === "archived" && <small>· Diarsipkan</small>}
        </span>
      </div>
      {canManage ? (
        <div className="row">
          <button type="button" onClick={() => setMode("edit")}>
            Ubah
          </button>
          <button type="button" onClick={() => setMode("move")}>
            Pindah
          </button>
          <button type="button" onClick={() => setMode("archive")}>
            Arsipkan
          </button>
        </div>
      ) : (
        <p>
          <small>{manageDisabledReason}</small>
        </p>
      )}
      {message && (
        <p role={tone === "fail" ? "alert" : "status"}>{message}</p>
      )}
      {mode === "edit" && canManage && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitEdit();
          }}
        >
          <label>
            Nama
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
              required
            />
          </label>
          <label>
            Slug
            <input
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              maxLength={160}
            />
          </label>
          <div className="row">
            <button type="submit" disabled={busy}>
              {busy ? "Menyimpan…" : "Simpan"}
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => setMode("none")}
            >
              Batal
            </button>
          </div>
        </form>
      )}
      {mode === "move" && canManage && (
        <MoveForm
          currentParentId={node.parentId}
          parentId={parentId}
          setParentId={setParentId}
          options={flatOptions.filter((o) => o.id !== node.id)}
          busy={busy}
          onCancel={() => setMode("none")}
          onSubmit={() => void submitMove()}
        />
      )}
      {mode === "archive" && canManage && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitArchive();
          }}
        >
          <p>
            Mengarsipkan mempertahankan tautan dan riwayat; istilah yang
            dirujuk tidak dihapus.
          </p>
          <label>
            Alasan pengarsipan
            <input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={280}
              required
            />
          </label>
          <div className="row">
            <button type="submit" disabled={busy}>
              {busy ? "Mengarsipkan…" : "Arsipkan"}
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => setMode("none")}
            >
              Batal
            </button>
          </div>
        </form>
      )}
      {open && node.children.length > 0 && (
        <ul>
          {node.children.map((child) => (
            <TermNodeView
              key={child.id}
              node={child}
              roots={roots}
              kind={kind}
              kindLabel={kindLabel}
              canManage={canManage}
              manageDisabledReason={manageDisabledReason}
              flatOptions={flatOptions}
              onChanged={onChanged}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function MoveForm({
  currentParentId,
  parentId,
  setParentId,
  options,
  busy,
  onCancel,
  onSubmit,
}: {
  currentParentId: string | null;
  parentId: string;
  setParentId: (v: string) => void;
  options: { id: string; label: string }[];
  busy: boolean;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        // Validasi lokal memakai pohon penuh di induk; penolakan akhir
        // oleh layanan (kunci baris + If-Match).
        onSubmit();
      }}
    >
      <p>
        <small>
          Induk saat ini:{" "}
          {currentParentId
            ? (options.find((o) => o.id === currentParentId)?.label ??
              currentParentId)
            : "Akar"}
          . Siklus dan batas kedalaman ditolak.
        </small>
      </p>
      <label>
        Induk baru
        <select
          value={parentId}
          onChange={(e) => setParentId(e.target.value)}
        >
          <option value="">Akar (tanpa induk)</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <div className="row">
        <button type="submit" disabled={busy}>
          {busy ? "Memindahkan…" : "Pindahkan"}
        </button>
        <button type="button" className="secondary" onClick={onCancel}>
          Batal
        </button>
      </div>
    </form>
  );
}

function CreateTermForm({
  kind,
  kindLabel,
  flatOptions,
  disabled,
  disabledReason,
  onCreated,
}: {
  kind: TermKind;
  kindLabel: string;
  flatOptions: { id: string; label: string }[];
  disabled: boolean;
  disabledReason: string | null;
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [parentId, setParentId] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function submit() {
    if (!name.trim()) {
      setMessage("Nama tidak boleh kosong.");
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await createTerm(kind, {
        name: name.trim(),
        slug: slug.trim() || undefined,
        ...(kind === "tag"
          ? {}
          : { parentId: parentId === "" ? null : parentId }),
      });
      setName("");
      setSlug("");
      setParentId("");
      setMessage(`${kindLabel} dibuat.`);
      onCreated();
    } catch (err) {
      const described =
        err instanceof TaxonomyApiError
          ? describeTaxonomyError({ status: err.status, code: err.code })
          : { message: "Gagal membuat." };
      setMessage(described.message);
    } finally {
      setBusy(false);
    }
  }

  if (disabled) {
    return (
      <p role="note">
        <small>{disabledReason}</small>
      </p>
    );
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <h3>Buat {kindLabel.toLowerCase()} baru</h3>
      <label>
        Nama
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={120}
          required
        />
      </label>
      <label>
        Slug (opsional, dinormalisasi otomatis)
        <input
          value={slug}
          onChange={(e) => setSlug(e.target.value)}
          maxLength={160}
          placeholder={normalizeSlugPreview(name) || "contoh-slug"}
        />
      </label>
      {kind !== "tag" && (
        <label>
          Induk
          <select
            value={parentId}
            onChange={(e) => setParentId(e.target.value)}
          >
            <option value="">Akar (tanpa induk)</option>
            {flatOptions.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="row">
        <button type="submit" disabled={busy}>
          {busy ? "Menyimpan…" : "Buat"}
        </button>
      </div>
      {message && <p role="status">{message}</p>}
    </form>
  );
}

function TagAliasManager({
  tag,
  canManage,
  manageDisabledReason,
}: {
  tag: Term;
  canManage: boolean;
  manageDisabledReason: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [aliases, setAliases] = useState<TagAlias[]>([]);
  const [status, setStatus] = useState<LoadStatus>("idle");
  const [namespace, setNamespace] = useState("umum");
  const [alias, setAlias] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    setStatus("loading");
    try {
      setAliases(await listAliases(tag.id));
      setStatus("ready");
    } catch (err) {
      setMessage(toLoadError(err).message);
      setStatus("error");
    }
  }

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && status === "idle") void load();
        }}
      >
        Alias ({tag.slug})
      </button>
      {open && (
        <div>
          {status === "loading" && (
            <p role="status" aria-busy="true">
              Memuat alias…
            </p>
          )}
          {status === "ready" && aliases.length === 0 && (
            <p role="status">Belum ada alias untuk tagar ini.</p>
          )}
          {status === "ready" && aliases.length > 0 && (
            <ul>
              {aliases.map((a) => (
                <li key={`${a.namespace}:${a.alias}`}>
                  {a.namespace}:{a.alias}{" "}
                  {canManage && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setBusy(true);
                        removeAlias(tag.id, a.namespace, a.alias)
                          .then(() => load())
                          .catch((err: unknown) =>
                            setMessage(toLoadError(err).message),
                          )
                          .finally(() => setBusy(false));
                      }}
                    >
                      Hapus
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {canManage ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!alias.trim()) {
                  setMessage("Alias tidak boleh kosong.");
                  return;
                }
                setBusy(true);
                addAlias(tag.id, {
                  namespace: namespace.trim() || "umum",
                  alias: alias.trim(),
                })
                  .then(() => {
                    setAlias("");
                    return load();
                  })
                  .catch((err: unknown) =>
                    setMessage(toLoadError(err).message),
                  )
                  .finally(() => setBusy(false));
              }}
            >
              <label>
                Ruang nama
                <input
                  value={namespace}
                  onChange={(e) => setNamespace(e.target.value)}
                  maxLength={40}
                />
              </label>
              <label>
                Alias
                <input
                  value={alias}
                  onChange={(e) => setAlias(e.target.value)}
                  maxLength={120}
                  required
                />
              </label>
              <div className="row">
                <button type="submit" disabled={busy}>
                  Tambah alias
                </button>
              </div>
            </form>
          ) : (
            <p role="note">
              <small>{manageDisabledReason}</small>
            </p>
          )}
          {message && <p role="status">{message}</p>}
        </div>
      )}
    </div>
  );
}

function SuggestionPanel({
  canSuggest,
  canManage,
  suggestDisabledReason,
  manageDisabledReason,
}: {
  canSuggest: boolean;
  canManage: boolean;
  suggestDisabledReason: string | null;
  manageDisabledReason: string | null;
}) {
  const [items, setItems] = useState<Suggestion[]>([]);
  const [status, setStatus] = useState<LoadStatus>("idle");
  const [error, setError] = useState<LoadError | null>(null);
  const [kind, setKind] = useState<TermKind>("category");
  const [name, setName] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setStatus("loading");
    setError(null);
    try {
      setItems(await listSuggestions("all"));
      setStatus("ready");
    } catch (err) {
      setError(toLoadError(err));
      setStatus("error");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function submit() {
    if (!name.trim() || !reason.trim()) {
      setMessage("Nama dan alasan usulan wajib diisi.");
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await createSuggestion({
        kind,
        name: name.trim(),
        reason: reason.trim(),
      });
      setName("");
      setReason("");
      setMessage("Usulan terkirim untuk ditinjau Admin.");
      await load();
    } catch (err) {
      setMessage(toLoadError(err).message);
    } finally {
      setBusy(false);
    }
  }

  async function decide(item: Suggestion, decision: "approved" | "rejected") {
    setBusy(true);
    try {
      await decideSuggestion(item.id, {
        decision,
        expectedVersion: item.version,
      });
      await load();
    } catch (err) {
      setMessage(toLoadError(err).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <h2>Usulan istilah</h2>
      {canSuggest ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label>
            Jenis
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value as TermKind)}
            >
              <option value="category">Kategori</option>
              <option value="region">Wilayah</option>
              <option value="tag">Tagar</option>
            </select>
          </label>
          <label>
            Nama yang diusulkan
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
              required
            />
          </label>
          <label>
            Alasan
            <input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={280}
              required
            />
          </label>
          <div className="row">
            <button type="submit" disabled={busy}>
              {busy ? "Mengirim…" : "Kirim usulan"}
            </button>
          </div>
        </form>
      ) : (
        <p role="note">
          <small>{suggestDisabledReason}</small>
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {status === "loading" && (
        <p role="status" aria-busy="true">
          Memuat usulan…
        </p>
      )}
      {status === "error" && error && (
        <StateNotice error={error} onRetry={() => void load()} context="Usulan" />
      )}
      {status === "ready" && items.length === 0 && (
        <p role="status">Belum ada usulan.</p>
      )}
      {status === "ready" && items.length > 0 && (
        <ul>
          {items.map((item) => (
            <li key={item.id}>
              <strong>{item.name}</strong>{" "}
              <small>
                ({item.kind} ·{" "}
                {item.state === "open"
                  ? "Menunggu"
                  : item.state === "approved"
                    ? "Disetujui"
                    : "Ditolak"}
                )
              </small>
              <br />
              <small>{item.reason}</small>
              {canManage && item.state === "open" && (
                <div className="row">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void decide(item, "approved")}
                  >
                    Setujui
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => void decide(item, "rejected")}
                  >
                    Tolak
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {!canManage && (
        <p role="note">
          <small>{manageDisabledReason}</small>
        </p>
      )}
    </div>
  );
}

function MergePanel({
  canManage,
  manageDisabledReason,
  categories,
  regions,
  tags,
  reloadAll,
}: {
  canManage: boolean;
  manageDisabledReason: string | null;
  categories: Term[];
  regions: Term[];
  tags: Term[];
  reloadAll: () => void;
}) {
  const [kind, setKind] = useState<TermKind>("category");
  const [sourceId, setSourceId] = useState("");
  const [targetId, setTargetId] = useState("");
  const [proposals, setProposals] = useState<MergeProposal[]>([]);
  const [status, setStatus] = useState<LoadStatus>("idle");
  const [error, setError] = useState<LoadError | null>(null);
  const [preview, setPreview] = useState<MergeProposal | null>(null);
  const [previewNote, setPreviewNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const options = kind === "category" ? categories : kind === "region" ? regions : tags;

  const load = useCallback(async () => {
    setStatus("loading");
    setError(null);
    try {
      setProposals(await listMerges());
      setStatus("ready");
    } catch (err) {
      setError(toLoadError(err));
      setStatus("error");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function submitPropose() {
    if (!sourceId || !targetId || sourceId === targetId) {
      setMessage("Pilih sumber dan tujuan yang berbeda.");
      return;
    }
    setBusy(true);
    setMessage(null);
    setPreview(null);
    setPreviewNote(null);
    try {
      const proposal = await proposeMerge({ kind, sourceId, targetId });
      setMessage("Usulan gabung dibuat. Tinjau dampak sebelum menerbitkan.");
      try {
        setPreview(await getMergePreview(proposal.id));
      } catch (err) {
        const loaded = toLoadError(err);
        setPreview({ ...proposal, impact: null });
        setPreviewNote(
          loaded.status === 404
            ? "Pratinjau dampak server belum tersedia (menunggu Lane D); ringkasan lokal ditampilkan."
            : loaded.message,
        );
      }
      await load();
    } catch (err) {
      setMessage(toLoadError(err).message);
    } finally {
      setBusy(false);
    }
  }

  async function submitPublish(proposal: MergeProposal) {
    setBusy(true);
    setMessage(null);
    try {
      await publishMerge(proposal.id, { expectedVersion: proposal.version });
      setMessage("Gabung diterbitkan. Sumber diarsipkan; pengalihan dibuat.");
      setPreview(null);
      await load();
      reloadAll();
    } catch (err) {
      setMessage(toLoadError(err).message);
    } finally {
      setBusy(false);
    }
  }

  const sourceName =
    options.find((t) => t.id === sourceId)?.name ?? sourceId ?? "—";
  const targetName =
    options.find((t) => t.id === targetId)?.name ?? targetId ?? "—";

  return (
    <div>
      <h2>Gabung istilah</h2>
      <p>
        <small>
          Penggabungan bersifat kondisional: pengusul tidak boleh menyetujui
          sendiri dan penerbitan memerlukan verifikasi langkah kedua. Tindakan
          akhir tetap diotorisasi server.
        </small>
      </p>
      {!canManage ? (
        <p role="note">
          <small>{manageDisabledReason}</small>
        </p>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitPropose();
          }}
        >
          <label>
            Jenis
            <select
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as TermKind);
                setSourceId("");
                setTargetId("");
                setPreview(null);
              }}
            >
              <option value="category">Kategori</option>
              <option value="region">Wilayah</option>
              <option value="tag">Tagar</option>
            </select>
          </label>
          <label>
            Sumber (akan diarsipkan)
            <select
              value={sourceId}
              onChange={(e) => setSourceId(e.target.value)}
              required
            >
              <option value="">Pilih sumber</option>
              {options
                .filter((t) => t.state === "active")
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} (/{t.slug} · v{t.version})
                  </option>
                ))}
            </select>
          </label>
          <label>
            Tujuan (dipertahankan)
            <select
              value={targetId}
              onChange={(e) => setTargetId(e.target.value)}
              required
            >
              <option value="">Pilih tujuan</option>
              {options
                .filter((t) => t.state === "active")
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} (/{t.slug} · v{t.version})
                  </option>
                ))}
            </select>
          </label>
          <div className="row">
            <button type="submit" disabled={busy}>
              {busy ? "Memproses…" : "Buat pratinjau gabung"}
            </button>
          </div>
        </form>
      )}
      {message && <p role="status">{message}</p>}
      {preview && (
        <section className="panel" aria-label="Pratinjau dampak gabung">
          <h3>Pratinjau dampak</h3>
          <p>
            {sourceName} → {targetName}
          </p>
          {preview.impact ? (
            <ul>
              <li>
                Revisi terdampak: {preview.impact.affectedRevisions}
              </li>
              <li>
                Pengalihan dibuat: {preview.impact.affectedRedirects}
              </li>
            </ul>
          ) : (
            <p role="status">
              Dampak server belum tersedia — pastikan tidak ada revisi yang
              masih merujuk sumber sebelum menerbitkan.
            </p>
          )}
          {previewNote && (
            <p role="note">
              <small>{previewNote}</small>
            </p>
          )}
          {canManage && (
            <div className="row">
              <button
                type="button"
                disabled={busy}
                onClick={() => void submitPublish(preview)}
              >
                Terbitkan gabung
              </button>
            </div>
          )}
        </section>
      )}
      <h3>Riwayat usulan gabung</h3>
      {status === "loading" && (
        <p role="status" aria-busy="true">
          Memuat usulan gabung…
        </p>
      )}
      {status === "error" && error && (
        <StateNotice
          error={error}
          onRetry={() => void load()}
          context="Usulan gabung"
        />
      )}
      {status === "ready" && proposals.length === 0 && (
        <p role="status">Belum ada usulan gabung.</p>
      )}
      {status === "ready" && proposals.length > 0 && (
        <ul>
          {proposals.map((p) => (
            <li key={p.id}>
              {p.kind}: {p.sourceId} → {p.targetId} ·{" "}
              {p.state === "proposed"
                ? "Diusulkan"
                : p.state === "previewed"
                  ? "Dit pratinjau"
                  : p.state === "published"
                    ? "Diterbitkan"
                    : "Ditolak"}{" "}
              <small>(v{p.version})</small>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function TaksonomiClient({ role }: { role: Role }) {
  const caps = useMemo(() => roleCapabilities(role), [role]);
  const [tab, setTab] = useState<Tab>("kategori");
  const categories = useTermList("category");
  const regions = useTermList("region");
  const tags = useTermList("tag");

  const active =
    tab === "kategori" ? categories : tab === "wilayah" ? regions : tags;
  const roots = useMemo(
    () =>
      tab === "tagar"
        ? []
        : buildTree(
            active.terms.map((t) => ({
              id: t.id,
              parentId: t.parentId,
              name: t.name,
              slug: t.slug,
              state: t.state,
              version: t.version,
            })),
          ),
    [active.terms, tab],
  );
  const flat = useMemo(() => flattenTree(roots), [roots]);

  const reloadAll = useCallback(() => {
    void categories.load();
    void regions.load();
    void tags.load();
  }, [categories, regions, tags]);

  const kind: TermKind =
    tab === "kategori" ? "category" : tab === "wilayah" ? "region" : "tag";
  const kindLabel =
    tab === "kategori" ? "Kategori" : tab === "wilayah" ? "Wilayah" : "Tagar";

  return (
    <>
      <p>
        <a href="/">Beranda</a> / Kategori dan wilayah
      </p>
      <h1>Taksonomi</h1>
      <p role="note">
        <small>
          Peran aktif: {role === "owner" ? "Owner (baca saja)" : role === "admin" ? "Admin (kelola)" : "Staf (baca + usul)"}.
          Seluruh data dimuat dari layanan runtime; tanpa data contoh.
        </small>
      </p>
      <div className="row" role="tablist" aria-label="Bagian taksonomi">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={tab === t.id ? "selected" : undefined}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {(tab === "kategori" || tab === "wilayah") && (
        <section className="panel" aria-label={`${kindLabel}`}>
          <h2>
            Pohon {kindLabel.toLowerCase()} — {kindLabel === "Kategori" ? "maks. 2 tingkat + akar" : "maks. 4 tingkat"}
          </h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void active.load();
            }}
          >
            <label>
              Cari istilah
              <input
                value={active.search}
                onChange={(e) => active.setSearch(e.target.value)}
                placeholder="Ketik kata kunci…"
                maxLength={120}
              />
            </label>
            <label className="row">
              <input
                type="checkbox"
                checked={active.showArchived}
                onChange={(e) => {
                  active.setShowArchived(e.target.checked);
                  void active.load({
                    search: active.search,
                    archived: e.target.checked,
                  });
                }}
              />{" "}
              Tampilkan yang diarsipkan
            </label>
            <div className="row">
              <button type="submit">Cari</button>
            </div>
          </form>
          {active.status === "loading" && (
            <p role="status" aria-busy="true">
              Memuat {kindLabel.toLowerCase()}…
            </p>
          )}
          {active.status === "error" && active.error && (
            <StateNotice
              error={active.error}
              onRetry={() => void active.load()}
              context={kindLabel}
            />
          )}
          {active.status === "ready" && active.terms.length === 0 && (
            <p role="status">
              Belum ada {kindLabel.toLowerCase()} yang dapat ditampilkan.
              {caps.canManage
                ? " Buat istilah pertama di bawah."
                : ""}
            </p>
          )}
          {active.status === "ready" && active.terms.length > 0 && (
            <ul>
              {roots.map((node) => (
                <TermNodeView
                  key={node.id}
                  node={node}
                  roots={roots}
                  kind={kind as Exclude<TermKind, "tag">}
                  kindLabel={kindLabel}
                  canManage={caps.canManage}
                  manageDisabledReason={caps.manageDisabledReason}
                  flatOptions={flat.map((f) => ({
                    id: f.id,
                    label: f.label,
                  }))}
                  onChanged={() => void active.load()}
                />
              ))}
            </ul>
          )}
          <CreateTermForm
            kind={kind}
            kindLabel={kindLabel}
            flatOptions={flat.map((f) => ({ id: f.id, label: f.label }))}
            disabled={!caps.canManage}
            disabledReason={caps.manageDisabledReason}
            onCreated={() => void active.load()}
          />
        </section>
      )}

      {tab === "tagar" && (
        <section className="panel" aria-label="Daftar tagar terkendali">
          <h2>Daftar tagar terkendali</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void tags.load();
            }}
          >
            <label>
              Cari tagar
              <input
                value={tags.search}
                onChange={(e) => tags.setSearch(e.target.value)}
                placeholder="Ketik kata kunci…"
                maxLength={120}
              />
            </label>
            <div className="row">
              <button type="submit">Cari</button>
            </div>
          </form>
          {tags.status === "loading" && (
            <p role="status" aria-busy="true">
              Memuat tagar…
            </p>
          )}
          {tags.status === "error" && tags.error && (
            <StateNotice
              error={tags.error}
              onRetry={() => void tags.load()}
              context="Tagar"
            />
          )}
          {tags.status === "ready" && tags.terms.length === 0 && (
            <p role="status">
              Belum ada tagar yang dapat ditampilkan. Tagar baru hanya lewat
              usulan terkendali.
            </p>
          )}
          {tags.status === "ready" && tags.terms.length > 0 && (
            <ul>
              {tags.terms.map((tag) => (
                <li key={tag.id}>
                  <strong>{tag.name}</strong>{" "}
                  <small>
                    /{tag.slug} · v{tag.version}
                  </small>{" "}
                  {tag.state === "archived" && <small>· Diarsipkan</small>}
                  <TagAliasManager
                    tag={tag}
                    canManage={caps.canManage}
                    manageDisabledReason={caps.manageDisabledReason}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {tab === "usulan" && (
        <section className="panel" aria-label="Alur usulan">
          <SuggestionPanel
            canSuggest={caps.canSuggest}
            canManage={caps.canManage}
            suggestDisabledReason={caps.suggestDisabledReason}
            manageDisabledReason={caps.manageDisabledReason}
          />
        </section>
      )}

      {tab === "gabung" && (
        <section className="panel" aria-label="Penggabungan">
          <MergePanel
            canManage={caps.canManage}
            manageDisabledReason={caps.manageDisabledReason}
            categories={categories.terms}
            regions={regions.terms}
            tags={tags.terms}
            reloadAll={reloadAll}
          />
        </section>
      )}
    </>
  );
}
