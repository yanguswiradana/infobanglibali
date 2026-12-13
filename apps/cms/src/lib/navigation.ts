import { roleHasPermission, type Permission, type Role } from "@ibb/domain";

const modules = [
  {
    id: "berita",
    label: "Berita",
    permission: "article.create",
    available: true,
  },
  {
    id: "tinjauan",
    label: "Tinjau berita",
    permission: "article.review",
    available: false,
  },
  {
    id: "penugasan",
    label: "Penugasan",
    permission: "article.create",
    available: true,
  },
  {
    id: "bagian",
    label: "Bagian beranda",
    permission: "layout.read",
    available: true,
  },
  {
    id: "kurasi",
    label: "Kurasi dan navigasi",
    permission: "layout.read",
    available: true,
  },
  {
    id: "pratinjau",
    label: "Pratinjau terbit",
    permission: "article.read",
    available: true,
  },
  { id: "media", label: "Media", permission: "media.upload", available: false },
  {
    id: "taksonomi",
    label: "Kategori dan wilayah",
    permission: "taxonomy.read",
    available: false,
  },
  {
    id: "akun",
    label: "Kelola akun",
    permission: "roles.manage",
    available: false,
  },
  {
    id: "konfirmasi",
    label: "Konfirmasi tata kelola",
    permission: "governance.confirm",
    available: false,
  },
  {
    id: "audit",
    label: "Aktivitas dan audit",
    permission: "audit.read",
    available: true,
  },
  {
    id: "pengaturan",
    label: "Pengaturan organisasi",
    permission: "roles.manage",
    available: false,
  },
  {
    id: "notifikasi",
    label: "Notifikasi",
    permission: "notifications.read",
    available: true,
  },
  {
    id: "preferensi",
    label: "Preferensi pribadi",
    permission: "preferences.manage",
    available: false,
  },
] satisfies {
  id: string;
  label: string;
  permission: Permission;
  available: boolean;
}[];

export function destinations(role: Role) {
  return modules.filter((item) => roleHasPermission(role, item.permission));
}
