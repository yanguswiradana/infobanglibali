/**
 * Penunjang murni (pure) Pustaka Media — MED-05, Jalur C.
 *
 * Modul ini TIDAK mengimpor layanan, basis data, validasi paket, atau
 * komponen React apa pun sehingga dapat diuji unit tanpa DOM dan tanpa
 * data fiktif. Semua teks antarmuka berbahasa Indonesia.
 *
 * Status aset mengikuti kontrak Batch 2 (`media_assets.state`):
 * pending | quarantined | scanning | processing | ready | rejected |
 * failed | archived.
 */

import type { Role } from "@ibb/domain";

export type MediaState =
  | "pending"
  | "quarantined"
  | "scanning"
  | "processing"
  | "ready"
  | "rejected"
  | "failed"
  | "archived";

export const MEDIA_STATES: readonly MediaState[] = [
  "pending",
  "quarantined",
  "scanning",
  "processing",
  "ready",
  "rejected",
  "failed",
  "archived",
] as const;

export function isMediaState(value: unknown): value is MediaState {
  return (
    typeof value === "string" &&
    (MEDIA_STATES as readonly string[]).includes(value)
  );
}

export const MEDIA_STATE_LABEL: Record<MediaState, string> = {
  pending: "Menunggu",
  quarantined: "Dikarantina",
  scanning: "Dipindai",
  processing: "Diproses",
  ready: "Siap dipakai",
  rejected: "Ditolak",
  failed: "Gagal diproses",
  archived: "Diarsipkan",
};

/** Penjelasan operasional tiap status untuk pembaca (bukan hanya warna). */
export const MEDIA_STATE_HINT: Record<MediaState, string> = {
  pending: "Berkas diterima dan menunggu pemeriksaan keamanan.",
  quarantined: "Berkas ditahan karantina; tidak dapat dipakai sebelum lolos pindai.",
  scanning: "Berkas sedang diperiksa keamanannya.",
  processing: "Turunan aman sedang dibuat; pratinjau belum tersedia.",
  ready: "Turunan aman tersedia dan boleh dipakai di naskah.",
  rejected: "Berkas ditolak pemeriksaan; tidak dapat dipakai.",
  failed: "Pemrosesan gagal; unggah ulang berkas yang valid.",
  archived: "Arsip sesuai kebijakan; tidak tampil di pemilih naskah.",
};

export type MediaKind = "image";

export const MEDIA_KINDS: readonly MediaKind[] = ["image"] as const;

export const MEDIA_KIND_LABEL: Record<MediaKind, string> = {
  image: "Gambar",
};

export function isMediaKind(value: unknown): value is MediaKind {
  return value === "image";
}

/** Cakupan daftar yang boleh diminta tiap peran (dipaksa ulang di server). */
export type MediaScope = "own" | "assigned" | "desk" | "all";

export const MEDIA_SCOPE_LABEL: Record<MediaScope, string> = {
  own: "Milik saya",
  assigned: "Ditugaskan ke saya",
  desk: "Meja saya",
  all: "Semua",
};

export function mediaScopesForRole(role: Role): MediaScope[] {
  // Staf hanya milik/ditugaskan — kecocokan meja saja tidak cukup.
  if (role === "staff") return ["own", "assigned"];
  if (role === "admin") return ["all", "desk", "own"];
  return ["all"];
}

export interface MediaCapabilities {
  /** Boleh membuka dialog unggah dan mengirim berkas. */
  canUpload: boolean;
  /** Boleh menyunting metadata/hak (dibatasi per baris untuk staf). */
  canEdit: boolean;
  /** Boleh mengarsipkan sesuai kebijakan (hanya admin). */
  canArchive: boolean;
  /** Boleh melihat daftar dan pratinjau resmi. */
  canView: boolean;
  /** Selalu benar untuk owner: seluruh layar bersifat hanya-baca. */
  readOnly: boolean;
}

export function mediaCapabilities(role: Role): MediaCapabilities {
  if (role === "owner") {
    return {
      canUpload: false,
      canEdit: false,
      canArchive: false,
      canView: true,
      readOnly: true,
    };
  }
  if (role === "admin") {
    return {
      canUpload: true,
      canEdit: true,
      canArchive: true,
      canView: true,
      readOnly: false,
    };
  }
  return {
    canUpload: true,
    canEdit: true,
    canArchive: false,
    canView: true,
    readOnly: false,
  };
}

export interface EditableRow {
  ownerUserId?: string | null;
  deskScopeKey?: string | null;
}

/**
 * Kelayakan sunting per baris. Staf hanya boleh menyunting milik sendiri;
 * kecocokan meja saja tidak cukup (dipaksa ulang di layanan).
 */
export function isRowEditable(
  role: Role,
  actorId: string,
  row: EditableRow,
): { editable: boolean; reason: string | null } {
  if (role === "owner") {
    return { editable: false, reason: "Peran Owner hanya-baca." };
  }
  if (role === "admin") return { editable: true, reason: null };
  if (row.ownerUserId && row.ownerUserId === actorId) {
    return { editable: true, reason: null };
  }
  return {
    editable: false,
    reason: "Hanya berkas milik Anda yang dapat disunting.",
  };
}

/** Pratinjau resmi hanya untuk turunan aman (ready). */
export function previewAvailability(state: MediaState): {
  allowed: boolean;
  reason: string | null;
} {
  if (state === "ready") return { allowed: true, reason: null };
  if (state === "archived") {
    return {
      allowed: false,
      reason: "Berkas arsip tidak menyediakan pratinjau.",
    };
  }
  if (state === "rejected" || state === "failed") {
    return {
      allowed: false,
      reason: "Berkas tidak lolos pemrosesan; tidak ada pratinjau.",
    };
  }
  return {
    allowed: false,
    reason:
      "Berkas masih dalam karantina/pemrosesan; original yang belum " +
      "disanitasi tidak pernah ditampilkan di peramban.",
  };
}

export interface AttributionInput {
  credit?: string | null;
  license?: string | null;
  caption?: string | null;
}

/**
 * Atribusi aman-disalin: teks polos tanpa URL apa pun (tidak ada URL
 * publik untuk original/karantina; pratinjau resmi tidak disimpan).
 */
export function buildAttribution(input: AttributionInput): string {
  const credit = (input.credit ?? "").trim();
  const license = (input.license ?? "").trim();
  const creditPart =
    credit.length > 0 ? credit : "Kredit tidak tersedia";
  const licensePart =
    license.length > 0 ? `Lisensi ${license}` : "Lisensi belum dilengkapi";
  return `${creditPart} — ${licensePart}`;
}

export interface UploadCandidate {
  name: string;
  size: number;
  type: string;
}

const ALLOWED_UPLOAD_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_QUERY_LENGTH = 120;

export type MediaRetention = "standard" | "long" | "legal_hold";

export const MEDIA_RETENTION_LABEL: Record<MediaRetention, string> = {
  standard: "Standar",
  long: "Panjang",
  legal_hold: "Tahan hukum",
};

export function validateUploadFile(file: UploadCandidate): {
  ok: boolean;
  reason: string | null;
} {
  const name = file.name.trim().toLowerCase();
  if (name.endsWith(".svg") || file.type === "image/svg+xml") {
    return { ok: false, reason: "Berkas SVG tidak diterima (ditolak)." };
  }
  if (!ALLOWED_UPLOAD_MIME.has(file.type)) {
    return {
      ok: false,
      reason: "Jenis berkas tidak didukung. Gunakan JPG, PNG, atau WebP.",
    };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, reason: "Ukuran berkas tidak valid." };
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return {
      ok: false,
      reason: "Berkas melebihi batas 10 MB. Kecilkan dahulu.",
    };
  }
  return { ok: true, reason: null };
}

export interface MediaListParams {
  state: MediaState | "all";
  kind: MediaKind | "all";
  deskScopeKey?: string | null;
  limit: number;
}

/** Parameter daftar sesuai skema strict Jalur A (tanpa kunci lain). */
export function buildMediaListParams(input: MediaListParams): string {
  const params = new URLSearchParams();
  if (input.state !== "all") params.set("state", input.state);
  if (input.kind !== "all") params.set("kind", input.kind);
  if (input.deskScopeKey) params.set("deskScopeKey", input.deskScopeKey);
  const limit = Math.min(
    Math.max(Math.floor(input.limit) || 20, 1),
    50,
  );
  params.set("limit", String(limit));
  return params.toString();
}

/** Batas panjang kolom metadata agar permintaan tetap terbatas. */
export const MEDIA_FIELD_LIMITS = {
  license: 80,
  credit: 160,
  altText: 240,
  caption: 280,
  sourceNote: 280,
  archiveReason: 280,
} as const;

export function clampField(value: string, max: number): string {
  return value.slice(0, max);
}
