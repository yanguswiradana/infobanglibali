/**
 * Klien bertipe untuk M07 Publikasi & Tata letak (Jalur B+D, UI saja).
 *
 * Seluruh baca/tulis menembak rute CMS masa depan:
 *   GET/POST /api/v1/sections, PATCH /api/v1/sections/:key
 *   GET/PUT  /api/v1/curation, GET/POST/PATCH /api/v1/navigation
 * Bila rute belum mendarat (404), pemanggil menerima M07ApiError
 * berkode BACKEND_UNAVAILABLE dan UI menonaktifkan aksi dengan alasan
 * yang jujur — tidak ada data contoh dan tidak ada keberhasilan palsu.
 *
 * Bentuk DTO mengikuti docs/development/M07_CONTRACT.md §9:
 * PublishedArticleDto adalah satu-satunya bentuk yang dibaca portal.
 * Versi optimistis memakai If-Match; tulis memakai Idempotency-Key
 * bila diberikan.
 */

export interface PublishedMediaRef {
  assetId: string;
  version: number;
  variant: string;
  checksum: string;
  license: string;
  credit: string;
  altText: string;
}

export interface PublishedTaxonomy {
  categorySlug: string;
  regionSlug: string | null;
  tagSlugs: string[];
}

export interface PublishedArticleDto {
  articleId: string;
  revisionId: string;
  revisionNo: number;
  sealedDigest: string;
  payloadDigest: string;
  payloadPolicyVersion: string;
  title: string;
  summary: string;
  seo: { title: string; description: string };
  slug: string;
  urlPath: string;
  authors: Array<{ name: string; slug: string; position: string }>;
  articleType: string;
  riskFlags: string[];
  embargoAt: string | null;
  publishedAt: string;
  media: PublishedMediaRef[];
  taxonomy: PublishedTaxonomy;
  section: string | null;
  layout: {
    sectionKey: string | null;
    sectionVersion: number | null;
    navigationDigest: string;
  };
}

export interface SectionQuerySpec {
  categorySlug?: string;
  regionSlug?: string;
  tagSlugs?: string[];
  limit?: number;
  sort?: "terbaru" | "terpopuler";
}

export interface HomepageSection {
  key: string;
  title: string;
  querySpec: SectionQuerySpec;
  manualPicks: string[];
  version: number;
  updatedAt?: string;
}

export type CurationMode = "manual" | "automatic" | "hybrid";

export const CURATION_MODE_LABEL: Record<CurationMode, string> = {
  manual: "Manual",
  automatic: "Otomatis",
  hybrid: "Campuran",
};

export interface CurationQueue {
  id: string;
  deskScopeKey: string;
  mode: CurationMode;
  version: number;
  updatedAt?: string;
}

export interface NavigationEntry {
  id: string;
  label: string;
  path: string;
  parentId: string | null;
  position: number;
  version: number;
}

export interface ReviewerGrantInfo {
  role: string;
  scopeType: string;
  scopeKey: string;
  userId: string;
}

export class M07ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fieldErrors?: Record<string, string[]>;

  constructor(
    status: number,
    code: string,
    message: string,
    fieldErrors?: Record<string, string[]>,
  ) {
    super(message);
    this.name = "M07ApiError";
    this.status = status;
    this.code = code;
    if (fieldErrors) this.fieldErrors = fieldErrors;
  }
}

interface Envelope<T> {
  data?: T;
  error?: {
    code?: string;
    message?: string;
    fieldErrors?: Record<string, string[]>;
  };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("accept", "application/json");
  if (init?.body) headers.set("content-type", "application/json");
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      credentials: "same-origin",
      headers,
    });
  } catch {
    throw new M07ApiError(
      0,
      "NETWORK_UNAVAILABLE",
      "Layanan tidak dapat dihubungi.",
    );
  }
  let payload: Envelope<T> | null;
  try {
    payload = (await response.json()) as Envelope<T>;
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const code = payload?.error?.code ?? "UNKNOWN_ERROR";
    const message = payload?.error?.message ?? "Permintaan gagal.";
    if (response.status === 404) {
      throw new M07ApiError(
        404,
        "BACKEND_UNAVAILABLE",
        "Rute M07 belum tersedia pada cabang ini. Layar menunggu rute tersebut; tidak ada data yang diubah.",
      );
    }
    throw new M07ApiError(
      response.status,
      code,
      message,
      payload?.error?.fieldErrors,
    );
  }
  if (!payload || payload.data === undefined) {
    throw new M07ApiError(
      response.status,
      "EMPTY_RESPONSE",
      "Layanan mengembalikan respons kosong.",
    );
  }
  return payload.data;
}

function matchHeader(version: number): Record<string, string> {
  return { "if-match": String(version) };
}

export function describeM07Error(error: unknown): {
  tone: "denied" | "unavailable" | "validation" | "conflict";
  message: string;
} {
  if (error instanceof M07ApiError) {
    if (error.status === 401 || error.status === 403) {
      return { tone: "denied", message: "Akses ditolak untuk tindakan ini." };
    }
    if (error.status === 409) {
      return {
        tone: "conflict",
        message: `${error.message} Muat ulang daftar lalu ulangi.`,
      };
    }
    if (error.status === 400 || error.status === 422) {
      const field = error.fieldErrors
        ? Object.values(error.fieldErrors).flat()[0]
        : undefined;
      return { tone: "validation", message: field ?? error.message };
    }
    return { tone: "unavailable", message: error.message };
  }
  return {
    tone: "unavailable",
    message: "Terjadi kesalahan yang tidak terduga.",
  };
}

// ---- Validasi murni (diuji unit, tanpa efek samping) ----

/** Jalur internal: wajib diawali / dan tidak boleh mengandung :// . */
export function isInternalPath(value: string): boolean {
  if (!value.startsWith("/")) return false;
  if (value.includes("://")) return false;
  if (value.includes("\\")) return false;
  if (/\s/.test(value)) return false;
  return value.length >= 2 && value.length <= 200;
}

export function validateNavigationPath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return "Jalur wajib diisi.";
  if (!trimmed.startsWith("/")) return "Jalur harus diawali garis miring (/).";
  if (trimmed.includes("://"))
    return "Tautan luar tidak diizinkan; gunakan jalur internal.";
  if (trimmed.includes("\\"))
    return "Jalur tidak boleh mengandung garis miring terbalik.";
  if (/\s/.test(trimmed)) return "Jalur tidak boleh mengandung spasi.";
  if (trimmed.length < 2) return "Jalur terlalu pendek.";
  if (trimmed.length > 200)
    return "Jalur terlalu panjang (maks. 200 karakter).";
  return null;
}

export function validateSectionKey(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return "Kunci wajib diisi.";
  if (!/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/.test(trimmed))
    return "Kunci memakai huruf kecil, angka, atau tanda hubung (3–48 karakter).";
  return null;
}

export function validateSectionTitle(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return "Judul wajib diisi.";
  if (trimmed.length > 120)
    return "Judul terlalu panjang (maks. 120 karakter).";
  return null;
}

export function validateQuerySpec(spec: SectionQuerySpec): string[] {
  const issues: string[] = [];
  if (
    spec.limit !== undefined &&
    (!Number.isInteger(spec.limit) || spec.limit < 1 || spec.limit > 30)
  ) {
    issues.push("Batas tampil harus bilangan 1–30.");
  }
  if (spec.tagSlugs && spec.tagSlugs.length > 10) {
    issues.push("Tagar pada kueri dibatasi 10.");
  }
  if (spec.tagSlugs && spec.tagSlugs.some((t) => !t.trim())) {
    issues.push("Tagar tidak boleh kosong.");
  }
  return issues;
}

export function validateManualPicks(picks: string[]): string | null {
  if (picks.length > 20) return "Pilihan manual dibatasi 20 artikel.";
  const seen = new Set<string>();
  for (const pick of picks) {
    if (!pick.trim()) return "ID artikel tidak boleh kosong.";
    if (seen.has(pick)) return "ID artikel tidak boleh ganda.";
    seen.add(pick);
  }
  return null;
}

export function remainingSeconds(expiresAt: string, nowMs: number): number {
  const target = new Date(expiresAt).getTime();
  if (Number.isNaN(target)) return 0;
  return Math.max(0, Math.floor((target - nowMs) / 1000));
}

export function formatSisaWaktu(totalDetik: number): string {
  const menit = Math.floor(totalDetik / 60);
  const detik = totalDetik % 60;
  if (menit <= 0) return `${detik} detik`;
  return `${menit} mnt ${detik} dtk`;
}

export function newM07IdempotencyKey(prefix: string): string {
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `ui-m07-${prefix}-${random}`;
}

// ---- Kemampuan peran (cerminan layout.* / article.*) ----

export function sectionCapabilities(role: string): {
  canRead: boolean;
  canManage: boolean;
  readOnly: boolean;
  manageDisabledReason: string | null;
} {
  if (role === "admin") {
    return {
      canRead: true,
      canManage: true,
      readOnly: false,
      manageDisabledReason: null,
    };
  }
  if (role === "owner") {
    return {
      canRead: true,
      canManage: false,
      readOnly: true,
      manageDisabledReason: "Peran Owner hanya membaca susunan bagian.",
    };
  }
  return {
    canRead: false,
    canManage: false,
    readOnly: true,
    manageDisabledReason: "Peran Staf tidak memegang izin tata letak.",
  };
}

// ---- Panggilan rute masa depan ----

export function listSections(): Promise<HomepageSection[]> {
  return request<HomepageSection[]>("/api/v1/sections?limit=50");
}

export function createSection(input: {
  key: string;
  title: string;
  idempotencyKey: string;
}): Promise<HomepageSection> {
  return request<HomepageSection>("/api/v1/sections", {
    method: "POST",
    headers: { "idempotency-key": input.idempotencyKey },
    body: JSON.stringify({ key: input.key, title: input.title }),
  });
}

export function renameSection(
  key: string,
  input: { title: string; expectedVersion: number },
): Promise<HomepageSection> {
  return request<HomepageSection>(
    `/api/v1/sections/${encodeURIComponent(key)}`,
    {
      method: "PATCH",
      headers: matchHeader(input.expectedVersion),
      body: JSON.stringify({
        title: input.title,
        expectedVersion: input.expectedVersion,
      }),
    },
  );
}

export function updateSectionQuery(
  key: string,
  input: { querySpec: SectionQuerySpec; expectedVersion: number },
): Promise<HomepageSection> {
  return request<HomepageSection>(
    `/api/v1/sections/${encodeURIComponent(key)}`,
    {
      method: "PATCH",
      headers: matchHeader(input.expectedVersion),
      body: JSON.stringify({
        querySpec: input.querySpec,
        expectedVersion: input.expectedVersion,
      }),
    },
  );
}

export function updateSectionPicks(
  key: string,
  input: { manualPicks: string[]; expectedVersion: number },
): Promise<HomepageSection> {
  return request<HomepageSection>(
    `/api/v1/sections/${encodeURIComponent(key)}`,
    {
      method: "PATCH",
      headers: matchHeader(input.expectedVersion),
      body: JSON.stringify({
        manualPicks: input.manualPicks,
        expectedVersion: input.expectedVersion,
      }),
    },
  );
}

export function listCuration(deskScopeKey?: string): Promise<CurationQueue[]> {
  const suffix = deskScopeKey
    ? `?desk=${encodeURIComponent(deskScopeKey)}`
    : "";
  return request<CurationQueue[]>(`/api/v1/curation${suffix}`);
}

export function setCurationMode(
  id: string,
  input: { mode: CurationMode; expectedVersion: number },
): Promise<CurationQueue> {
  return request<CurationQueue>(`/api/v1/curation/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: matchHeader(input.expectedVersion),
    body: JSON.stringify({
      mode: input.mode,
      expectedVersion: input.expectedVersion,
    }),
  });
}

export function listNavigation(): Promise<NavigationEntry[]> {
  return request<NavigationEntry[]>("/api/v1/navigation?limit=100");
}

export function createNavigationEntry(input: {
  label: string;
  path: string;
  parentId: string | null;
  idempotencyKey: string;
}): Promise<NavigationEntry> {
  const pathError = validateNavigationPath(input.path);
  if (pathError) {
    return Promise.reject(new M07ApiError(422, "VALIDATION_ERROR", pathError));
  }
  return request<NavigationEntry>("/api/v1/navigation", {
    method: "POST",
    headers: { "idempotency-key": input.idempotencyKey },
    body: JSON.stringify({
      label: input.label,
      path: input.path,
      parentId: input.parentId,
    }),
  });
}

export function moveNavigationEntry(
  id: string,
  input: { parentId: string | null; expectedVersion: number },
): Promise<NavigationEntry> {
  return request<NavigationEntry>(
    `/api/v1/navigation/${encodeURIComponent(id)}/move`,
    {
      method: "POST",
      headers: matchHeader(input.expectedVersion),
      body: JSON.stringify({
        parentId: input.parentId,
        expectedVersion: input.expectedVersion,
      }),
    },
  );
}
