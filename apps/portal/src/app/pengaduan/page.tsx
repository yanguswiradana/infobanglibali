import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Pengaduan & Hak Jawab",
  description:
    "Formulir pengaduan pembaca, koreksi berita, dan hak jawab Info Bangli Bali.",
};

export default function ComplaintIntakePage() {
  const cmsBase = process.env.CMS_PUBLIC_BASE_URL?.trim() || "";
  const actionUrl = cmsBase
    ? `${cmsBase.replace(/\/$/, "")}/api/v1/complaints`
    : "";

  return (
    <section style={{ maxWidth: "60ch" }}>
      <h1>Pengaduan Pembaca &amp; Hak Jawab</h1>
      <p>
        Gunakan formulir ini untuk menyampaikan koreksi berita, permohonan hak
        jawab, atau pengaduan editorial. Pengiriman hanya membuat tiket baru
        tanpa menampilkan data kasus pihak lain.
      </p>
      {actionUrl ? (
        <form
          method="post"
          action={actionUrl}
          style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}
        >
          <label>
            Kategori
            <select name="category" defaultValue="correction" required>
              <option value="correction">Koreksi Berita</option>
              <option value="hak_jawab">Hak Jawab</option>
              <option value="editorial">Pengaduan Editorial</option>
              <option value="privacy">Privasi</option>
              <option value="other">Lainnya</option>
            </select>
          </label>
          <label>
            Nama Pelapor
            <input
              name="reporterName"
              type="text"
              minLength={2}
              maxLength={120}
              required
            />
          </label>
          <label>
            Kontak (Email / Telepon)
            <input
              name="reporterContact"
              type="text"
              minLength={3}
              maxLength={160}
              required
            />
          </label>
          <label>
            Ringkasan Pengaduan
            <textarea
              name="summary"
              rows={5}
              minLength={10}
              maxLength={2000}
              required
            />
          </label>
          <button
            type="submit"
            className="ibb-menu-btn"
            style={{ alignSelf: "flex-start" }}
          >
            Kirim Pengaduan
          </button>
        </form>
      ) : (
        <p role="status">
          Layanan pengaduan belum terkonfigurasi di lingkungan ini.
        </p>
      )}
    </section>
  );
}
