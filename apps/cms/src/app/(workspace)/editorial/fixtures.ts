/**
 * Fixture sintetik untuk layar editorial M04 Lane D-ui.
 *
 * Seluruh data di berkas ini adalah SIMULASI LOKAL — bukan status publik,
 * bukan hasil layanan Lane A/B/C/D, dan tidak pernah memanggil kode
 * layanan yang belum digabung. Bentuk rute yang dirujuk mengikuti
 * docs/development/M04_WF_CONTRACT.md §6 (jalur CMS same-origin /api/v1).
 */

export const SIMULASI_LABEL = "Simulasi lokal — bukan status publik";

export const SIMULASI_CATATAN =
  "Seluruh status di layar ini adalah simulasi lokal untuk keperluan " +
  "perancangan. Tidak ada satu pun status tayang publik di sini.";

export type TingkatRisiko = "standar" | "tinggi" | "breaking";

export type StatusTinjau =
  | "draf"
  | "dalam_tinjauan"
  | "perubahan_diminta"
  | "ditolak"
  | "disetujui";

export const STATUS_TINJAU_LABEL: Record<StatusTinjau, string> = {
  draf: "Draf",
  dalam_tinjauan: "Dalam tinjauan",
  perubahan_diminta: "Perubahan diminta",
  ditolak: "Ditolak",
  disetujui: "Disetujui (simulasi)",
};

export interface Tahap {
  kunci: string;
  label: string;
  status: "selesai" | "menunggu" | "diblokir";
  catatan: string;
}

export interface ArtikelFixture {
  id: string;
  slug: string;
  judul: string;
  desk: string;
  pemilik: string;
  risiko: TingkatRisiko;
  statusTinjau: StatusTinjau;
  revisiKerja: number;
  embargoPada: string | null;
  tahap: Tahap[];
}

export interface PenugasanFixture {
  id: string;
  artikelId: string;
  judulArtikel: string;
  penerima: string;
  pemberi: string;
  tenggat: string;
  prioritas: "rendah" | "normal" | "tinggi";
  status: "terbuka" | "selesai" | "dicabut";
  ringkasan: string;
}

export interface UmpanBalikFixture {
  id: string;
  artikelId: string;
  revisi: number;
  penulis: string;
  keputusan: "komentar" | "perubahan_diminta" | "ditolak";
  isi: string;
  waktu: string;
}

export interface RevisiFixture {
  artikelId: string;
  no: number;
  judul: string;
  ringkasan: string;
  ringkasDigest: string;
  tersegel: boolean;
  embargoPada: string | null;
  paragraf: string[];
}

export interface Perubahan {
  bidang: string;
  jenis: "ditambah" | "dihapus" | "diubah";
  sebelum?: string;
  sesudah?: string;
}

export interface CakupanBeku {
  kunci: string;
  label: string;
  beku: boolean;
}

/** Bentuk rute kontrak M04 §6 yang dipakai sebagai label tombol nonaktif. */
export const BENTUK_RUTE = {
  laneA: [
    "POST articles/:id/submit",
    "POST articles/:id/assignments",
    "POST articles/:id/reviews",
  ],
  laneB: ["POST articles/:id/approvals", "GET articles/:id/approvals"],
  laneC: [
    "POST articles/:id/schedule",
    "DELETE articles/:id/schedule",
    "POST system/freeze/:scope",
  ],
  laneD: [
    "POST articles/:id/publish",
    "POST articles/:id/withdrawals",
    "POST articles/:id/corrections",
  ],
} as const;

export const ALASAN_NONAKTIF = {
  laneA:
    "Nonaktif — menunggu layanan penugasan dan tinjauan Lane A. " +
    "Rute kontrak: " +
    BENTUK_RUTE.laneA.join(", ") +
    ".",
  laneB:
    "Nonaktif — menunggu layanan persetujuan Lane B beserta gerbang " +
    "requireSealedRevision. Rute kontrak: " +
    BENTUK_RUTE.laneB.join(", ") +
    ".",
  laneC:
    "Nonaktif — menunggu layanan penjadwalan dan pembekuan Lane C. " +
    "Rute kontrak: " +
    BENTUK_RUTE.laneC.join(", ") +
    ".",
  laneD:
    "Nonaktif — menunggu layanan penerbitan, penarikan, dan koreksi " +
    "Lane D. Rute kontrak: " +
    BENTUK_RUTE.laneD.join(", ") +
    ".",
  blokirM07:
    "Diblokir hingga M07 — pemeriksaan media dan taksonomi wajib lolos " +
    "sebelum penjadwalan atau penerbitan nyata.",
  diLuarCakupan:
    "Di luar cakupan peran aktif — antrean admin hanya menampilkan " +
    "ruang redaksi (desk) yang tercakup grant aktif.",
  peranPemilik:
    "Peran Pemilik bersifat tata kelola — tidak melakukan mutasi " +
    "editorial langsung (tanpa tulis, setujui, jadwalkan, atau terbitkan).",
} as const;

export const DAFTAR_PERIKSA_ADMIN: { id: string; label: string }[] = [
  { id: "fakta", label: "Fakta utama terverifikasi dari dua sumber" },
  { id: "nama", label: "Nama, gelar, dan kutipan ditulis akurat" },
  { id: "atribusi", label: "Atribusi penulis dan kontributor benar" },
  { id: "embargo", label: "Embargo dan sensitivitas waktu diperiksa" },
  { id: "sponsor", label: "Tidak ada klaim berbayar atau sponsor tersembunyi" },
];

export const ARTIKEL_FIXTURE: ArtikelFixture[] = [
  {
    id: "art-pasar-kidul",
    slug: "pasar-kidul-bangli-ramai-jelang-galungan",
    judul: "Pasar Kidul Bangli Kembali Ramai Jelang Galungan",
    desk: "bangli",
    pemilik: "Made (staf)",
    risiko: "standar",
    statusTinjau: "dalam_tinjauan",
    revisiKerja: 3,
    embargoPada: null,
    tahap: [
      {
        kunci: "standard",
        label: "Persetujuan standar (1 persetujuan)",
        status: "menunggu",
        catatan: "Menunggu 1 persetujuan admin dalam cakupan.",
      },
    ],
  },
  {
    id: "art-ngaben-massal",
    slug: "ngaben-massal-desa-adat-bangli",
    judul: "Ngaben Massal di Desa Adat Bangli Diikuti 40 Keluarga",
    desk: "bangli",
    pemilik: "Made (staf)",
    risiko: "standar",
    statusTinjau: "perubahan_diminta",
    revisiKerja: 2,
    embargoPada: null,
    tahap: [
      {
        kunci: "standard",
        label: "Persetujuan standar (1 persetujuan)",
        status: "diblokir",
        catatan: "Terblokir hingga perubahan yang diminta dikirim ulang.",
      },
    ],
  },
  {
    id: "art-jalur-batur",
    slug: "jalur-pendakian-batur-ditutup-sementara",
    judul: "Jalur Pendakian Gunung Batur Ditutup Sementara",
    desk: "bangli",
    pemilik: "Made (staf)",
    risiko: "breaking",
    statusTinjau: "draf",
    revisiKerja: 1,
    embargoPada: "2026-12-12T06:00",
    tahap: [
      {
        kunci: "high1",
        label: "Persetujuan breaking 1 (tanpa fakta)",
        status: "menunggu",
        catatan: "Menunggu persetujuan pertama.",
      },
      {
        kunci: "breaking2",
        label: "Persetujuan breaking 2 (fakta terverifikasi)",
        status: "menunggu",
        catatan: "Persetujuan kedua wajib menandai fakta terverifikasi.",
      },
    ],
  },
  {
    id: "art-embung-bukti",
    slug: "embung-desa-bukti-dukun",
    judul: "Embung Desa Bukti Selesai, Petani Lega Sambut Musim Tanam",
    desk: "bangli",
    pemilik: "Komang (staf)",
    risiko: "tinggi",
    statusTinjau: "disetujui",
    revisiKerja: 4,
    embargoPada: null,
    tahap: [
      {
        kunci: "high1",
        label: "Persetujuan risiko-tinggi 1",
        status: "selesai",
        catatan: "Disetujui Dewi (admin) — simulasi.",
      },
      {
        kunci: "high2",
        label: "Persetujuan risiko-tinggi 2 (fakta terverifikasi)",
        status: "selesai",
        catatan: "Disetujui Ayu (admin) dengan fakta terverifikasi — simulasi.",
      },
    ],
  },
  {
    id: "art-denpasar-luar",
    slug: "festival-kuliner-denpasar",
    judul: "Festival Kuliner Denpasar Diikuti Ratusan UMKM",
    desk: "denpasar",
    pemilik: "Nyoman (staf)",
    risiko: "standar",
    statusTinjau: "dalam_tinjauan",
    revisiKerja: 2,
    embargoPada: null,
    tahap: [
      {
        kunci: "standard",
        label: "Persetujuan standar (1 persetujuan)",
        status: "menunggu",
        catatan: "Di luar cakupan desk bangli.",
      },
    ],
  },
];

export const PENUGASAN_FIXTURE: PenugasanFixture[] = [
  {
    id: "tgs-1",
    artikelId: "art-pasar-kidul",
    judulArtikel: "Pasar Kidul Bangli Kembali Ramai Jelang Galungan",
    penerima: "Made (staf)",
    pemberi: "Dewi (admin)",
    tenggat: "2026-12-13",
    prioritas: "tinggi",
    status: "terbuka",
    ringkasan:
      "Lengkapi liputan harga kebutuhan pokok dan sertakan dua narasumber pedagang.",
  },
  {
    id: "tgs-2",
    artikelId: "art-ngaben-massal",
    judulArtikel: "Ngaben Massal di Desa Adat Bangli Diikuti 40 Keluarga",
    penerima: "Made (staf)",
    pemberi: "Dewi (admin)",
    tenggat: "2026-12-12",
    prioritas: "normal",
    status: "terbuka",
    ringkasan:
      "Perbaiki urutan prosesi sesuai masukan tinjauan, lalu kirim ulang revisi.",
  },
  {
    id: "tgs-3",
    artikelId: "art-jalur-batur",
    judulArtikel: "Jalur Pendakian Gunung Batur Ditutup Sementara",
    penerima: "Made (staf)",
    pemberi: "Dewi (admin)",
    tenggat: "2026-12-14",
    prioritas: "tinggi",
    status: "terbuka",
    ringkasan:
      "Konfirmasi batas waktu penutupan ke pengelola dan cantumkan embargo.",
  },
];

export const UMPAN_BALIK_FIXTURE: UmpanBalikFixture[] = [
  {
    id: "fb-1",
    artikelId: "art-ngaben-massal",
    revisi: 2,
    penulis: "Dewi (admin)",
    keputusan: "perubahan_diminta",
    isi: "Urutan prosesi masih terbalik: mepadik mendahului ngaskara. Perbaiki sesuai catatan desa adat, lalu kirim ulang.",
    waktu: "2026-12-10 14:20 WITA",
  },
  {
    id: "fb-2",
    artikelId: "art-pasar-kidul",
    revisi: 3,
    penulis: "Ayu (admin)",
    keputusan: "komentar",
    isi: "Harga cabai mohon dicek ulang ke dua pedagang berbeda sebelum disetujui.",
    waktu: "2026-12-11 09:05 WITA",
  },
];

export const REVISI_FIXTURE: RevisiFixture[] = [
  {
    artikelId: "art-ngaben-massal",
    no: 1,
    judul: "Ngaben Massal di Desa Adat Bangli",
    ringkasan: "Draf awal liputan ngaben massal.",
    ringkasDigest: "sim-a41f",
    tersegel: true,
    embargoPada: null,
    paragraf: [
      "Puluhan keluarga mengikuti ngaben massal di desa adat.",
      "Prosesi dimulai pagi hari dengan persiapan banten.",
    ],
  },
  {
    artikelId: "art-ngaben-massal",
    no: 2,
    judul: "Ngaben Massal di Desa Adat Bangli Diikuti 40 Keluarga",
    ringkasan: "Menambahkan jumlah keluarga dan tahapan prosesi.",
    ringkasDigest: "sim-9c02",
    tersegel: true,
    embargoPada: null,
    paragraf: [
      "Sebanyak 40 keluarga mengikuti ngaben massal di desa adat.",
      "Prosesi mepadik, ngaskara, lalu ngaben berlangsung sejak pagi.",
      "Panitia mencatat kehadiran lebih dari 500 krama.",
    ],
  },
  {
    artikelId: "art-pasar-kidul",
    no: 3,
    judul: "Pasar Kidul Bangli Kembali Ramai Jelang Galungan",
    ringkasan: "Harga kebutuhan pokok dan wawancara pedagang.",
    ringkasDigest: "sim-77bd",
    tersegel: true,
    embargoPada: null,
    paragraf: [
      "Pasar Kidul Bangli kembali ramai dua pekan menjelang Galungan.",
      "Harga cabai tercatat naik, sementara beras relatif stabil.",
    ],
  },
];

export const CAKUPAN_BEKU_FIXTURE: CakupanBeku[] = [
  { kunci: "org", label: "Organisasi (org)" },
  { kunci: "desk:bangli", label: "Ruang redaksi Bangli (desk:bangli)" },
  { kunci: "desk:denpasar", label: "Ruang redaksi Denpasar (desk:denpasar)" },
].map((cakupan) => ({ ...cakupan, beku: false }));

export const STAF_SINTETIK = ["Made (staf)", "Komang (staf)", "Nyoman (staf)"];

export function revisiUntukArtikel(artikelId: string): RevisiFixture[] {
  return REVISI_FIXTURE.filter((revisi) => revisi.artikelId === artikelId).sort(
    (a, b) => a.no - b.no,
  );
}

export function bandingkanRevisi(
  sebelum: RevisiFixture,
  sesudah: RevisiFixture,
): Perubahan[] {
  const hasil: Perubahan[] = [];
  if (sebelum.judul !== sesudah.judul) {
    hasil.push({
      bidang: "judul",
      jenis: "diubah",
      sebelum: sebelum.judul,
      sesudah: sesudah.judul,
    });
  }
  if (sebelum.ringkasan !== sesudah.ringkasan) {
    hasil.push({
      bidang: "ringkasan",
      jenis: "diubah",
      sebelum: sebelum.ringkasan,
      sesudah: sesudah.ringkasan,
    });
  }
  const maks = Math.max(sebelum.paragraf.length, sesudah.paragraf.length);
  for (let i = 0; i < maks; i++) {
    const lama: string | undefined = sebelum.paragraf[i];
    const baru: string | undefined = sesudah.paragraf[i];
    if (lama === undefined && baru !== undefined) {
      hasil.push({
        bidang: `paragraf ${i + 1}`,
        jenis: "ditambah",
        sesudah: baru,
      });
    } else if (lama !== undefined && baru === undefined) {
      hasil.push({
        bidang: `paragraf ${i + 1}`,
        jenis: "dihapus",
        sebelum: lama,
      });
    } else if (lama !== undefined && baru !== undefined && lama !== baru) {
      hasil.push({
        bidang: `paragraf ${i + 1}`,
        jenis: "diubah",
        sebelum: lama,
        sesudah: baru,
      });
    }
  }
  return hasil;
}
