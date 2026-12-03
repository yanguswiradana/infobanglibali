export const DEMO_NOW = "2026-11-27T10:00:00+08:00";

export const articleTypes = [
  { slug: "opini", label: "Opini" },
  { slug: "budaya", label: "Budaya" },
  { slug: "edukasi", label: "Edukasi" },
  { slug: "gaya-hidup", label: "Gaya Hidup" },
  { slug: "feature", label: "Feature" },
] as const;

export type ArticleType = (typeof articleTypes)[number]["label"];

export type Story = {
  id: string;
  title: string;
  deck: string;
  category: string;
  articleType: ArticleType;
  region: string;
  author: string;
  date: string;
  image: string;
  imageAlt: string;
  excerpt: string;
  tags: string[];
  minutes: number;
};

export const stories: Story[] = [
  {
    id: "pagi-di-kintamani",
    title: "Pagi yang tenang di jalur kebun Kintamani",
    deck: "Catatan ilustratif tentang warga yang menata jalur jalan kaki di sekitar kebun kopi.",
    category: "Lingkungan",
    articleType: "Gaya Hidup",
    region: "Kintamani",
    author: "Maya Arinata",
    date: "27 Nov 2026, 09.15 WITA",
    image: "/illustrations/kintamani.svg",
    imageAlt: "Ilustrasi gunung dan teras kebun di Kintamani",
    excerpt:
      "Sebuah cerita simulasi tentang ruang bersama, kebun, dan perjalanan pagi di dataran tinggi.",
    tags: ["Kebun", "Warga", "Kintamani"],
    minutes: 4,
  },
  {
    id: "ruang-baca-bangli",
    title: "Ruang baca warga membuka meja cerita akhir pekan",
    deck: "Agenda rekaan yang mempertemukan pembaca muda dan cerita kampung.",
    category: "Komunitas",
    articleType: "Edukasi",
    region: "Bangli",
    author: "Putu Nadi",
    date: "26 Nov 2026, 16.40 WITA",
    image: "/illustrations/bangli.svg",
    imageAlt: "Ilustrasi bale terbuka dan pepohonan di Bangli",
    excerpt:
      "Meja baca, catatan kecil, dan percakapan warga menjadi pusat kisah ilustratif ini.",
    tags: ["Literasi", "Bangli"],
    minutes: 3,
  },
  {
    id: "pasar-pagi-susut",
    title: "Dari pasar pagi, sayur lokal menuju dapur keluarga",
    deck: "Kisah simulasi tentang jalur pendek hasil kebun di Susut.",
    category: "Ekonomi",
    articleType: "Feature",
    region: "Susut",
    author: "Maya Arinata",
    date: "25 Nov 2026, 07.20 WITA",
    image: "/illustrations/susut.svg",
    imageAlt: "Ilustrasi lapak pasar dan hasil kebun di Susut",
    excerpt:
      "Pedagang dan pembeli dalam cerita fiksi ini bertemu di pasar sebelum matahari meninggi.",
    tags: ["Pasar", "Susut"],
    minutes: 5,
  },
  {
    id: "jalur-air-tembuku",
    title: "Menjaga aliran air di tepi sawah Tembuku",
    deck: "Pengantar ilustratif tentang kerja bersama merawat saluran air.",
    category: "Lingkungan",
    articleType: "Opini",
    region: "Tembuku",
    author: "Putu Nadi",
    date: "24 Nov 2026, 14.10 WITA",
    image: "/illustrations/kintamani.svg",
    imageAlt: "Ilustrasi sawah dan pegunungan",
    excerpt:
      "Cerita simulasi ini menunjukkan cara sebuah lingkungan membahas pemeliharaan saluran.",
    tags: ["Sawah", "Tembuku"],
    minutes: 4,
  },
  {
    id: "panggung-sore-bangli",
    title: "Panggung sore memberi tempat bagi suara muda",
    deck: "Rancangan liputan fiksi mengenai kegiatan seni komunitas.",
    category: "Budaya",
    articleType: "Budaya",
    region: "Bangli",
    author: "Made Sari",
    date: "23 Nov 2026, 18.30 WITA",
    image: "/illustrations/bangli.svg",
    imageAlt: "Ilustrasi panggung komunitas di Bangli",
    excerpt:
      "Dalam contoh ini, peserta berbagi musik dan cerita tanpa menyebut acara nyata.",
    tags: ["Budaya", "Komunitas"],
    minutes: 3,
  },
  {
    id: "kopi-dan-kebun",
    title: "Mengenal perjalanan kopi dari kebun ke cangkir",
    deck: "Panduan fiksi tentang proses panen dan pengolahan sederhana.",
    category: "Jelajah Bangli",
    articleType: "Feature",
    region: "Kintamani",
    author: "Made Sari",
    date: "22 Nov 2026, 11.00 WITA",
    image: "/illustrations/susut.svg",
    imageAlt: "Ilustrasi hasil kebun dalam keranjang",
    excerpt:
      "Contoh konten jelajah kawasan yang memakai data rekaan untuk demonstrasi.",
    tags: ["Kopi", "Kintamani"],
    minutes: 6,
  },
];

export const categories = [
  "Semua",
  "Komunitas",
  "Budaya",
  "Lingkungan",
  "Ekonomi",
  "Jelajah Bangli",
];
export const regions = ["Bangli", "Kintamani", "Susut", "Tembuku"];
export const actors = [
  { id: "maya", name: "Maya Arinata", tier: "Reporter", grants: ["Reporter"] },
  { id: "surya", name: "Surya Adi", tier: "Editor", grants: ["Editor"] },
  {
    id: "wira",
    name: "Wira Pradana",
    tier: "Chief",
    grants: ["Chief", "Editor", "Reporter"],
  },
  { id: "ayu", name: "Ayu Wangi", tier: "Marketing", grants: ["Marketing"] },
  {
    id: "darma",
    name: "Darma Putra",
    tier: "Owner",
    grants: ["Owner", "Admin", "Chief", "Editor", "Reporter", "Marketing"],
  },
] as const;
export type Role =
  "Owner" | "Admin" | "Chief" | "Editor" | "Reporter" | "Marketing";
export type ActorId = (typeof actors)[number]["id"];
