"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArticleBody } from "@ibb/content-renderer";
import { Blockquote } from "@tiptap/extension-blockquote";
import { Bold } from "@tiptap/extension-bold";
import { BulletList } from "@tiptap/extension-bullet-list";
import { Document } from "@tiptap/extension-document";
import { HardBreak } from "@tiptap/extension-hard-break";
import { Heading } from "@tiptap/extension-heading";
import { History } from "@tiptap/extension-history";
import { Italic } from "@tiptap/extension-italic";
import { Link } from "@tiptap/extension-link";
import { ListItem } from "@tiptap/extension-list-item";
import { OrderedList } from "@tiptap/extension-ordered-list";
import { Paragraph } from "@tiptap/extension-paragraph";
import { Text } from "@tiptap/extension-text";
import type { JSONContent } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import {
  canonicalToTiptap,
  tiptapToCanonical,
  type CanonicalBlock,
} from "@/lib/article-content";
import { authMessage, CmsRequestError } from "@/lib/client-auth";

interface RevisionSummary {
  id: string;
  revisionNo: number;
  title: string;
  createdAt: string;
}

interface RevisionDetail extends RevisionSummary {
  summary: string;
  seoTitle: string;
  seoDescription: string;
  articleType: string;
  riskFlags: string[];
  embargoAt: string | null;
  contentHash: string;
  creatorUserId: string;
  content: unknown;
  authors: {
    profileId: string;
    publicName: string;
    slug: string;
    order: number;
  }[];
  reviewState?: string;
  draftState?: boolean;
  noop?: boolean;
  version?: number;
}

interface ArticleMeta {
  id: string;
  slug: string;
  deskScopeKey: string;
  ownerUserId: string;
  workingRevisionId: string | null;
  workingRevisionNo: number | null;
  version: number;
  publicationState: string;
}

type SaveState = "idle" | "dirty" | "saving" | "saved" | "error" | "conflict";

function asTiptapContent(doc: unknown): JSONContent {
  return canonicalToTiptap(doc) as unknown as JSONContent;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { cache: "no-store", ...init });
  const payload = (await response.json().catch(() => null)) as {
    data?: T;
    error?: { code?: string; message?: string };
  } | null;
  if (!response.ok || !payload || !("data" in payload)) {
    throw new CmsRequestError(payload?.error?.code ?? "", response.status);
  }
  return payload.data as T;
}

export function StudioEditor({
  article,
  revision,
  history,
  canEdit,
}: {
  article: ArticleMeta;
  revision: RevisionDetail;
  history: RevisionSummary[];
  canEdit: boolean;
}) {
  const [mounted, setMounted] = useState(false);
  const [title, setTitle] = useState(revision.title);
  const [summary, setSummary] = useState(revision.summary);
  const [articleType, setArticleType] = useState(revision.articleType);
  const [seoTitle, setSeoTitle] = useState(revision.seoTitle);
  const [seoDescription, setSeoDescription] = useState(revision.seoDescription);
  const [riskFlags, setRiskFlags] = useState(revision.riskFlags.join(", "));
  const [embargoAt, setEmbargoAt] = useState(revision.embargoAt ?? "");
  const [status, setStatus] = useState<SaveState>("idle");
  const [message, setMessage] = useState("");
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [baseRevisionId, setBaseRevisionId] = useState(revision.id);
  const [version, setVersion] = useState(article.version);
  const [workingNo, setWorkingNo] = useState(article.workingRevisionNo);
  const [serverInfo, setServerInfo] = useState<{
    version: number;
    workingRevisionNo: number | null;
  } | null>(null);
  const [tab, setTab] = useState<"tulis" | "pratinjau" | "riwayat" | "banding">(
    "tulis",
  );
  const [previewContent, setPreviewContent] = useState<unknown>(
    revision.content,
  );
  const [previewTitle, setPreviewTitle] = useState(revision.title);
  const [previewLabel, setPreviewLabel] = useState(
    `Draf · Revisi ${revision.revisionNo} · ID ${String(revision.id).slice(0, 8)}…`,
  );
  const [linkMode, setLinkMode] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const [diffFrom, setDiffFrom] = useState("1");
  const [diffTo, setDiffTo] = useState(String(article.workingRevisionNo ?? 1));
  const [historyItems, setHistoryItems] = useState(history);
  const [diff, setDiff] = useState<
    { field: string; kind: string; before?: unknown; after?: unknown }[] | null
  >(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setMounted(true);
  }, []);

  const editor = useEditor(
    {
      extensions: [
        Document,
        Paragraph,
        Text,
        Heading.configure({ levels: [1, 2, 3] }),
        Bold,
        Italic,
        BulletList,
        OrderedList,
        ListItem,
        Blockquote,
        Link.configure({ openOnClick: false, defaultProtocol: "https" }),
        History,
        HardBreak,
      ],
      content: asTiptapContent({
        version: 1,
        blocks: Array.isArray(
          (revision.content as { blocks?: unknown })?.blocks,
        )
          ? (
              revision.content as {
                blocks: CanonicalBlock[];
              }
            ).blocks
          : [],
      }),
      editable: canEdit,
      immediatelyRender: false,
      editorProps: {
        attributes: {
          class: "editor-surface",
          "aria-label": "Isi artikel",
        },
      },
    },
    [canEdit],
  );

  const markDirty = useCallback(() => {
    if (!canEdit) return;
    setStatus((current) => (current === "saving" ? current : "dirty"));
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      void saveRef.current?.(false);
    }, 2000);
  }, [canEdit]);

  useEffect(() => {
    if (!editor) return;
    const handler = () => markDirty();
    editor.on("update", handler);
    return () => {
      editor.off("update", handler);
    };
  }, [editor, markDirty]);

  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (status === "dirty" || status === "saving") event.preventDefault();
    };
    window.addEventListener("beforeunload", guard);
    return () => {
      window.removeEventListener("beforeunload", guard);
    };
  }, [status]);

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  async function save(manual: boolean) {
    if (!editor || !canEdit || status === "saving") return;
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    setStatus("saving");
    setMessage("");
    try {
      const content = tiptapToCanonical(editor.getJSON());
      const saved = await api<{
        id: string;
        revisionNo: number;
        version: number;
        noop?: boolean;
        reviewState?: string;
      }>(`/api/v1/articles/${article.id}/revisions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "If-Match": String(version),
        },
        body: JSON.stringify({
          expectedVersion: version,
          baseRevisionId,
          content,
          metadata: {
            title,
            summary,
            seoTitle,
            seoDescription,
            articleType,
            riskFlags: riskFlags
              .split(",")
              .map((flag) => flag.trim())
              .filter(Boolean)
              .slice(0, 10),
            embargoAt: embargoAt || null,
          },
        }),
      });
      setBaseRevisionId(saved.id);
      setVersion(saved.version);
      setWorkingNo(saved.revisionNo);
      setPreviewContent(content);
      setPreviewTitle(title);
      setPreviewLabel(
        `Draf · Revisi ${saved.revisionNo} · ID ${String(saved.id).slice(0, 8)}…`,
      );
      setDiffTo(String(saved.revisionNo));
      try {
        const fresh = await api<{ items: RevisionSummary[] }>(
          `/api/v1/articles/${article.id}/revisions?limit=20`,
        );
        setHistoryItems(fresh.items);
      } catch {
        /* Riwayat akan dimuat ulang saat halaman dibuka kembali. */
      }
      setSavedAt(
        new Date().toLocaleTimeString("id-ID", { timeZone: "Asia/Makassar" }),
      );
      setStatus("saved");
      if (manual) {
        setMessage(
          saved.noop
            ? "Tersimpan. Tidak ada perubahan."
            : `Revisi ${saved.revisionNo} tersimpan.`,
        );
      }
    } catch (error) {
      if (error instanceof CmsRequestError && error.status === 409) {
        setStatus("conflict");
        try {
          const current = await api<{
            version: number;
            workingRevisionNo: number | null;
          }>(`/api/v1/articles/${article.id}`);
          setServerInfo({
            version: current.version,
            workingRevisionNo: current.workingRevisionNo,
          });
        } catch {
          setServerInfo(null);
        }
        setMessage("Versi server lebih baru. Tinjau sebelum menyimpan ulang.");
      } else {
        setStatus("error");
        setMessage(authMessage(error, "Gagal menyimpan. Coba lagi."));
      }
    }
  }

  const saveRef = useRef<(manual: boolean) => Promise<void>>(save);
  saveRef.current = save;

  async function reloadFromServer() {
    try {
      const meta = await api<{
        id: string;
        workingRevisionId: string | null;
        version: number;
        workingRevisionNo: number | null;
      }>(`/api/v1/articles/${article.id}`);
      if (!meta.workingRevisionId) throw new CmsRequestError("NO_BASE", 500);
      const fresh = await api<RevisionDetail>(
        `/api/v1/articles/${article.id}/preview`,
      );
      editor?.commands.setContent(asTiptapContent(fresh.content));
      setTitle(fresh.title);
      setSummary(fresh.summary);
      setSeoTitle(fresh.seoTitle);
      setSeoDescription(fresh.seoDescription);
      setArticleType(fresh.articleType);
      setRiskFlags(fresh.riskFlags.join(", "));
      setEmbargoAt(fresh.embargoAt ?? "");
      setBaseRevisionId(meta.workingRevisionId);
      setVersion(meta.version);
      setWorkingNo(meta.workingRevisionNo);
      setStatus("idle");
      setServerInfo(null);
      setMessage("Draf dimuat ulang dari server.");
    } catch (error) {
      setMessage(authMessage(error, "Tidak dapat memuat versi server."));
    }
  }

  async function rebaseOntoServer() {
    if (!serverInfo) return;
    try {
      const meta = await api<{
        id: string;
        workingRevisionId: string | null;
        version: number;
      }>(`/api/v1/articles/${article.id}`);
      if (!meta.workingRevisionId) throw new CmsRequestError("NO_BASE", 500);
      setBaseRevisionId(meta.workingRevisionId);
      setVersion(meta.version);
      setWorkingNo(serverInfo.workingRevisionNo);
      setStatus("dirty");
      setServerInfo(null);
      setMessage(
        "Basis diperbarui ke versi server. Simpan untuk menerapkan ulang.",
      );
    } catch (error) {
      setMessage(authMessage(error, "Tidak dapat memperbarui basis."));
    }
  }

  async function previewRevision(revisionNo: number) {
    try {
      const data = await api<RevisionDetail>(
        `/api/v1/articles/${article.id}/preview?revision=${revisionNo}`,
      );
      setPreviewContent(data.content);
      setPreviewTitle(data.title);
      setPreviewLabel(`Draf · Revisi ${data.revisionNo} (arsip)`);
      setTab("pratinjau");
    } catch (error) {
      setMessage(authMessage(error, "Pratinjau revisi tidak dapat dimuat."));
    }
  }

  async function loadDiff() {
    setDiff(null);
    setMessage("");
    try {
      const result = await api<{
        changes: {
          field: string;
          kind: string;
          before?: unknown;
          after?: unknown;
        }[];
      }>(
        `/api/v1/articles/${article.id}/diff?from=${encodeURIComponent(diffFrom)}&to=${encodeURIComponent(diffTo)}`,
      );
      setDiff(result.changes);
    } catch (error) {
      setMessage(authMessage(error, "Banding tidak dapat dimuat."));
    }
  }

  function applyLink() {
    if (!editor) return;
    if (!linkUrl) {
      editor.chain().focus().unsetLink().run();
    } else if (/^https?:\/\//i.test(linkUrl.trim())) {
      editor
        .chain()
        .focus()
        .setLink({ href: linkUrl.trim(), target: "_blank" })
        .run();
    } else {
      setMessage("Tautan harus diawali http:// atau https://.");
      return;
    }
    setLinkMode(false);
    setLinkUrl("");
  }

  if (!mounted || !editor) {
    return (
      <section className="panel" aria-busy="true">
        <h2>Memuat editor…</h2>
      </section>
    );
  }

  return (
    <>
      <p>
        Status:{" "}
        <strong role="status">
          {status === "idle" && "Siap"}
          {status === "dirty" && "Ada perubahan"}
          {status === "saving" && "Menyimpan…"}
          {status === "saved" && `Tersimpan${savedAt ? ` ${savedAt}` : ""}`}
          {status === "error" && "Gagal menyimpan"}
          {status === "conflict" && "Konflik versi"}
        </strong>
        {workingNo !== null && ` · Revisi ${workingNo} · Versi ${version}`}
      </p>
      {message && (
        <p
          role={
            status === "error" || status === "conflict" ? "alert" : "status"
          }
        >
          {message}
        </p>
      )}
      {status === "conflict" && (
        <section className="panel" aria-labelledby="konflik">
          <h2 id="konflik">Konflik penyimpanan</h2>
          <p>
            {serverInfo
              ? `Server berada pada versi ${serverInfo.version} (revisi ${serverInfo.workingRevisionNo ?? "-"}).`
              : "Server memiliki versi yang lebih baru."}{" "}
            Perubahan lokal tidak hilang dan tidak menimpa server.
          </p>
          <div className="row">
            <button type="button" onClick={reloadFromServer}>
              Muat ulang dari server
            </button>
            <button
              type="button"
              className="secondary"
              onClick={rebaseOntoServer}
            >
              Terapkan ulang di atas versi server
            </button>
          </div>
        </section>
      )}
      <div className="row" role="tablist" aria-label="Tampilan studio">
        {(["tulis", "pratinjau", "riwayat", "banding"] as const).map((name) => (
          <button
            key={name}
            type="button"
            role="tab"
            aria-selected={tab === name}
            className={tab === name ? "selected" : undefined}
            onClick={() => setTab(name)}
          >
            {name === "tulis"
              ? "Tulis"
              : name === "pratinjau"
                ? "Pratinjau"
                : name === "riwayat"
                  ? "Riwayat"
                  : "Banding"}
          </button>
        ))}
      </div>

      {tab === "tulis" && (
        <div className="studio">
          <div>
            <div className="toolbar" role="toolbar" aria-label="Format teks">
              <button
                type="button"
                aria-pressed={editor.isActive("bold")}
                onClick={() => editor.chain().focus().toggleBold().run()}
              >
                Tebal
              </button>
              <button
                type="button"
                aria-pressed={editor.isActive("italic")}
                onClick={() => editor.chain().focus().toggleItalic().run()}
              >
                Miring
              </button>
              {[1, 2, 3].map((level) => (
                <button
                  key={level}
                  type="button"
                  aria-pressed={editor.isActive("heading", { level })}
                  onClick={() =>
                    editor
                      .chain()
                      .focus()
                      .toggleHeading({ level: level as 1 | 2 | 3 })
                      .run()
                  }
                >
                  H{level}
                </button>
              ))}
              <button
                type="button"
                aria-pressed={editor.isActive("bulletList")}
                onClick={() => editor.chain().focus().toggleBulletList().run()}
              >
                Daftar
              </button>
              <button
                type="button"
                aria-pressed={editor.isActive("orderedList")}
                onClick={() => editor.chain().focus().toggleOrderedList().run()}
              >
                Bernomor
              </button>
              <button
                type="button"
                aria-pressed={editor.isActive("blockquote")}
                onClick={() => editor.chain().focus().toggleBlockquote().run()}
              >
                Kutipan
              </button>
              <button
                type="button"
                onClick={() => setLinkMode((value) => !value)}
              >
                Tautan
              </button>
              <button
                type="button"
                onClick={() => editor.chain().focus().undo().run()}
              >
                Urung
              </button>
              <button
                type="button"
                onClick={() => editor.chain().focus().redo().run()}
              >
                Ulangi
              </button>
            </div>
            {linkMode && (
              <div className="row">
                <label>
                  URL tautan (https://…)
                  <input
                    value={linkUrl}
                    onChange={(event) => setLinkUrl(event.target.value)}
                    placeholder="https://"
                    inputMode="url"
                  />
                </label>
                <button type="button" onClick={applyLink}>
                  Terapkan
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    setLinkMode(false);
                    setLinkUrl("");
                  }}
                >
                  Batal
                </button>
              </div>
            )}
            <EditorContent editor={editor} />
            <div className="row">
              <button
                type="button"
                disabled={!canEdit || status === "saving"}
                onClick={() => void save(true)}
              >
                {status === "saving" ? "Menyimpan…" : "Simpan revisi"}
              </button>
            </div>
          </div>
          <aside className="panel" aria-label="Metadata">
            <h2>Metadata</h2>
            <label>
              Judul
              <input
                value={title}
                onChange={(event) => {
                  setTitle(event.target.value);
                  markDirty();
                }}
                maxLength={200}
                disabled={!canEdit}
              />
            </label>
            <label>
              Ringkasan
              <input
                value={summary}
                onChange={(event) => {
                  setSummary(event.target.value);
                  markDirty();
                }}
                maxLength={500}
                disabled={!canEdit}
              />
            </label>
            <label>
              Jenis artikel
              <select
                value={articleType}
                onChange={(event) => {
                  setArticleType(event.target.value);
                  markDirty();
                }}
                disabled={!canEdit}
              >
                <option value="news">Berita</option>
                <option value="feature">Feature</option>
                <option value="opinion">Opini</option>
                <option value="interview">Wawancara</option>
                <option value="analysis">Analisis</option>
              </select>
            </label>
            <label>
              Judul SEO
              <input
                value={seoTitle}
                onChange={(event) => {
                  setSeoTitle(event.target.value);
                  markDirty();
                }}
                maxLength={160}
                disabled={!canEdit}
              />
            </label>
            <label>
              Deskripsi SEO
              <input
                value={seoDescription}
                onChange={(event) => {
                  setSeoDescription(event.target.value);
                  markDirty();
                }}
                maxLength={300}
                disabled={!canEdit}
              />
            </label>
            <label>
              Penanda risiko (koma)
              <input
                value={riskFlags}
                onChange={(event) => {
                  setRiskFlags(event.target.value);
                  markDirty();
                }}
                disabled={!canEdit}
              />
            </label>
            <label>
              Embargo (opsional)
              <input
                type="datetime-local"
                value={embargoAt}
                onChange={(event) => {
                  setEmbargoAt(event.target.value);
                  markDirty();
                }}
                disabled={!canEdit}
              />
            </label>
            <p>
              <small>
                Ruang redaksi: {article.deskScopeKey} · Slug: {article.slug}
              </small>
            </p>
            <h3>Penulis</h3>
            <ul>
              {revision.authors.map((author) => (
                <li key={author.profileId}>
                  {author.publicName} ({author.slug})
                </li>
              ))}
            </ul>
          </aside>
        </div>
      )}

      {tab === "pratinjau" && (
        <section className="panel" aria-label="Pratinjau terlindungi">
          <h2>Pratinjau terlindungi</h2>
          <p>
            <small>{previewLabel}</small>
          </p>
          <h3>{previewTitle}</h3>
          <ArticleBody
            doc={{
              version: 1,
              blocks: Array.isArray(
                (previewContent as { blocks?: unknown })?.blocks,
              )
                ? (
                    previewContent as {
                      blocks: CanonicalBlock[];
                    }
                  ).blocks
                : [],
            }}
          />
        </section>
      )}

      {tab === "riwayat" && (
        <section className="panel">
          <h2>Riwayat revisi</h2>
          <ul>
            {historyItems.map((item) => (
              <li key={item.id}>
                Revisi {item.revisionNo} ·{" "}
                {new Intl.DateTimeFormat("id-ID", {
                  timeZone: "Asia/Makassar",
                  dateStyle: "medium",
                  timeStyle: "short",
                }).format(new Date(item.createdAt))}{" "}
                WITA · {item.title}{" "}
                <button
                  type="button"
                  onClick={() => void previewRevision(item.revisionNo)}
                >
                  Pratinjau
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {tab === "banding" && (
        <section className="panel">
          <h2>Banding terstruktur</h2>
          <div className="row">
            <label>
              Dari revisi
              <input
                value={diffFrom}
                onChange={(event) => setDiffFrom(event.target.value)}
                inputMode="numeric"
              />
            </label>
            <label>
              Ke revisi
              <input
                value={diffTo}
                onChange={(event) => setDiffTo(event.target.value)}
                inputMode="numeric"
              />
            </label>
            <button type="button" onClick={loadDiff}>
              Bandingkan
            </button>
          </div>
          {diff && diff.length === 0 && <p>Tidak ada perbedaan.</p>}
          {diff && diff.length > 0 && (
            <ul className="diff">
              {diff.map((change, index) => (
                <li
                  key={index}
                  className={
                    change.kind === "added"
                      ? "diff-add"
                      : change.kind === "removed"
                        ? "diff-del"
                        : "diff-mod"
                  }
                >
                  <strong>
                    {change.kind === "added"
                      ? "Ditambah"
                      : change.kind === "removed"
                        ? "Dihapus"
                        : "Diubah"}
                    :
                  </strong>{" "}
                  {change.field}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </>
  );
}
