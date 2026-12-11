"use client";

import { useState, type FormEvent } from "react";
import { authMessage, CmsRequestError, postCms } from "@/lib/client-auth";

export function NewArticleForm() {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setMessage("");
    try {
      const created = (await postCms("/api/v1/articles", {
        slug: String(fields.get("slug") ?? "").trim(),
        deskScopeKey: String(fields.get("desk") ?? "").trim(),
        title: String(fields.get("title") ?? "").trim(),
        summary: String(fields.get("summary") ?? "").trim(),
        articleType: String(fields.get("type") ?? "news"),
      })) as { data?: { id?: unknown } };
      const id = created.data?.id;
      if (typeof id !== "string" || id.length === 0) {
        throw new CmsRequestError("NO_ID", 500);
      }
      location.assign(`/berita/${id}`);
    } catch (error) {
      setMessage(
        authMessage(
          error,
          "Draf tidak dapat dibuat. Periksa slug dan ruang redaksi.",
        ),
      );
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <form method="post" onSubmit={submit}>
        <label>
          Judul
          <input name="title" required maxLength={200} autoComplete="off" />
        </label>
        <label>
          Slug (huruf kecil, angka, tanda hubung)
          <input
            name="slug"
            required
            minLength={3}
            maxLength={120}
            autoComplete="off"
            spellCheck={false}
            placeholder="berita-bangli-1"
          />
        </label>
        <label>
          Ruang redaksi (format desk:slug)
          <input
            name="desk"
            required
            autoComplete="off"
            spellCheck={false}
            placeholder="desk:bangli"
          />
        </label>
        <label>
          Ringkasan
          <input name="summary" maxLength={500} autoComplete="off" />
        </label>
        <label>
          Jenis artikel
          <select name="type" defaultValue="news">
            <option value="news">Berita</option>
            <option value="feature">Feature</option>
            <option value="opinion">Opini</option>
            <option value="interview">Wawancara</option>
            <option value="analysis">Analisis</option>
          </select>
        </label>
        {message && <p role="alert">{message}</p>}
        <div>
          <button disabled={busy}>{busy ? "Memproses…" : "Buat draf"}</button>
        </div>
      </form>
    </section>
  );
}
