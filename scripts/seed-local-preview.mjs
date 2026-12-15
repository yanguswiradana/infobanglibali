import { randomUUID } from "node:crypto";
import { Pool } from "pg";

const connectionString = process.env.CMS_RUNTIME_DATABASE_URL;
if (!connectionString) {
  throw new Error("CMS_RUNTIME_DATABASE_URL is missing.");
}

const pool = new Pool({ connectionString });

const legalPages = [
  [
    "tentang-kami",
    "Tentang Kami",
    [
      "Info Bangli Bali adalah portal berita lokal Kabupaten Bangli dan Bali yang menyajikan jurnalisme terverifikasi.",
    ],
  ],
  [
    "redaksi",
    "Susunan Redaksi",
    [
      "Redaksi Info Bangli Bali dikelola oleh tim editorial independen sesuai kode etik jurnalistik.",
    ],
  ],
  [
    "pedoman-media-siber",
    "Pedoman Media Siber",
    [
      "Seluruh pemberitaan mematuhi Pedoman Pemberitaan Media Siber Dewan Pers, termasuk mekanisme hak jawab dan koreksi.",
    ],
  ],
  [
    "privasi",
    "Kebijakan Privasi",
    [
      "Analitik halaman hanya dicatat setelah persetujuan pengguna, dan permintaan privasi diproses oleh admin berwenang.",
    ],
  ],
];

try {
  for (const [slug, title, blocks] of legalPages) {
    await pool.query(
      `INSERT INTO public_read.published_legal_pages
         (slug, page_id, version, title, body_blocks, effective_at)
       VALUES ($1, $2, 1, $3, $4::jsonb, now())
       ON CONFLICT (slug) DO UPDATE SET
         title = EXCLUDED.title,
         body_blocks = EXCLUDED.body_blocks,
         withdrawn_at = NULL`,
      [slug, randomUUID(), title, JSON.stringify(blocks)],
    );
  }
  await pool.query(
    `INSERT INTO public_read.homepage_sections
       (section_key, title, query_spec, manual_picks, version)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, 1)
     ON CONFLICT (section_key) DO NOTHING`,
    [
      "berita-utama",
      "Berita Utama Bangli",
      JSON.stringify({ limit: 6 }),
      JSON.stringify([]),
    ],
  );
  console.log("Seeded local legal pages and homepage section.");
} finally {
  await pool.end();
}
