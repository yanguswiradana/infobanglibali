/**
 * Klien same-origin Pustaka Media — MED-05, Jalur C.
 *
 * Menembak rute nyata Jalur A (kontrak Batch 2 §6):
 *   GET         /api/v1/media                    (daftar; limit/state/kind/deskScopeKey)
 *   POST        /api/v1/media/uploads            (niat unggah JSON + presigned PUT)
 *   POST        /api/v1/media/uploads/[id]/finalize (Idempotency-Key wajib)
 *   GET/PATCH   /api/v1/media/[id]               (detail + metadata, If-Match)
 *   POST        /api/v1/media/[id]/archive       (arsip, If-Match)
 *   GET         /api/v1/media/[id]/preview       (pratinjau resmi privat, no-store)
 *
 * Bentuk persis mengikuti `packages/validation/src/media.ts` dan
 * `packages/auth/src/media-assets.ts` milik Jalur A (skema strict: tanpa
 * parameter tambahan). Bila backend menjawab 404 HTML (seam belum terdaftar)
 * pemanggil menerima ApiError BACKEND_UNAVAILABLE dan UI menonaktifkan aksi
 * dengan alasan eksplisit. Tidak ada data contoh; semua nilai dari layanan.
 */

import type { MediaKind, MediaState } from "./media-support";

export type MediaRetention = "standard" | "long" | "legal_hold";

/** Cermin MediaAssetDto milik Jalur A. */
export interface MediaAsset {
  id: string;
  ownerUserId: string;
  deskScopeKey: string;
  kind: string;
  state: MediaState;
  checksum: string;
  byteSize: number;
  mimeType: string;
  width: number | null;
  height: number | null;
  license: string;
  credit: string;
  altText: string;
  caption: string;
  sourceNote: string;
  retention: MediaRetention;
  version: number;
  rightsComplete: boolean;
  referenced: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UploadIntent {
  id: string;
  uploadUrl: string;
  uploadMethod: string;
  expiresAt: string;
  expectedBytes: number;
  expectedFormat: "jpeg" | "png" | "webp" | "gif";
  expectedChecksum: string;
  kind: string;
  deskScopeKey: string;
}

export interface FinalizeResult {
  asset: MediaAsset;
  replay: boolean;
}

export class ApiError extends Error {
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
    this.name = "ApiError";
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

function isBackendMissing(status: number, payload: Envelope<unknown> | null) {
  // Rute backend belum terdaftar → Next menjawab 404 HTML (payload null).
  return status === 404 && payload === null;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("accept", "application/json");
  if (init?.body && typeof init.body === "string") {
    headers.set("content-type", "application/json");
  }
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      credentials: "same-origin",
      headers,
    });
  } catch {
    throw new ApiError(
      0,
      "BACKEND_UNAVAILABLE",
      "Layanan media tidak dapat dihubungi.",
    );
  }

  let payload: Envelope<T> | null;
  try {
    payload = (await response.json()) as Envelope<T>;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    if (isBackendMissing(response.status, payload)) {
      throw new ApiError(
        response.status,
        "BACKEND_UNAVAILABLE",
        "Rute media backend belum tersedia (jalur A/B belum aktif).",
      );
    }
    throw new ApiError(
      response.status,
      payload?.error?.code ?? "UNKNOWN_ERROR",
      payload?.error?.message ?? "Permintaan media gagal.",
      payload?.error?.fieldErrors,
    );
  }
  if (!payload || payload.data === undefined) {
    throw new ApiError(
      response.status,
      "BACKEND_UNAVAILABLE",
      "Layanan media mengembalikan respons kosong.",
    );
  }
  return payload.data;
}

export function describeMediaError(error: unknown): {
  tone: "denied" | "unavailable" | "validation" | "conflict";
  message: string;
} {
  if (error instanceof ApiError) {
    if (error.code === "BACKEND_UNAVAILABLE") {
      return { tone: "unavailable", message: error.message };
    }
    if (error.status === 401) {
      return { tone: "denied", message: "Sesi tidak valid. Masuk kembali." };
    }
    if (error.status === 403) {
      return {
        tone: "denied",
        message: "Akses ditolak untuk tindakan ini.",
      };
    }
    if (error.code === "MEDIA_PREVIEW_REVOKED" || error.status === 410) {
      return { tone: "denied", message: error.message };
    }
    if (error.status === 429) {
      return { tone: "unavailable", message: error.message };
    }
    if (error.status === 409) {
      return { tone: "conflict", message: error.message };
    }
    if (error.status === 422 || error.status === 400) {
      const field = error.fieldErrors
        ? Object.values(error.fieldErrors).flat()[0]
        : undefined;
      return {
        tone: "validation",
        message: field ?? error.message,
      };
    }
    if (error.status === 0 || error.status >= 500) {
      return { tone: "unavailable", message: error.message };
    }
    return { tone: "unavailable", message: error.message };
  }
  return {
    tone: "unavailable",
    message: "Terjadi kesalahan yang tidak terduga.",
  };
}

export interface ListMediaInput {
  state: MediaState | "all";
  kind: MediaKind | "all";
  deskScopeKey?: string | null;
  limit: number;
}

/** Daftar: larik DTO langsung (tanpa kursor) sesuai Jalur A. */
export function listMedia(input: ListMediaInput): Promise<MediaAsset[]> {
  const params = new URLSearchParams();
  if (input.state !== "all") params.set("state", input.state);
  if (input.kind !== "all") params.set("kind", input.kind);
  if (input.deskScopeKey) params.set("deskScopeKey", input.deskScopeKey);
  params.set("limit", String(Math.min(Math.max(input.limit, 1), 50)));
  const query = params.toString();
  return request<MediaAsset[]>(`/api/v1/media${query ? `?${query}` : ""}`);
}

export interface CreateIntentInput {
  expectedBytes: number;
  expectedFormat: "jpeg" | "png" | "webp" | "gif";
  expectedChecksum: string;
  kind: string;
  deskScopeKey?: string;
}

export function createUploadIntent(
  input: CreateIntentInput,
): Promise<UploadIntent> {
  const body: Record<string, unknown> = {
    expectedBytes: input.expectedBytes,
    expectedFormat: input.expectedFormat,
    expectedChecksum: input.expectedChecksum,
    kind: input.kind,
  };
  if (input.deskScopeKey) body.deskScopeKey = input.deskScopeKey;
  return request<UploadIntent>("/api/v1/media/uploads", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function finalizeUpload(
  intentId: string,
  idempotencyKey: string,
): Promise<FinalizeResult> {
  return request<FinalizeResult>(
    `/api/v1/media/uploads/${encodeURIComponent(intentId)}/finalize`,
    {
      method: "POST",
      headers: { "idempotency-key": idempotencyKey },
      body: JSON.stringify({}),
    },
  );
}

export function getMedia(id: string): Promise<MediaAsset> {
  return request<MediaAsset>(`/api/v1/media/${encodeURIComponent(id)}`);
}

export interface UpdateMetadataInput {
  license: string;
  credit: string;
  altText: string;
  caption: string;
  sourceNote: string;
  retention?: MediaRetention;
}

/** Versi ekspektasi hanya lewat If-Match (skema PATCH strict). */
export function updateMediaMetadata(
  id: string,
  expectedVersion: number,
  input: UpdateMetadataInput,
): Promise<MediaAsset> {
  const body: Record<string, string> = {
    license: input.license,
    credit: input.credit,
    altText: input.altText,
    caption: input.caption,
    sourceNote: input.sourceNote,
  };
  if (input.retention) body.retention = input.retention;
  return request<MediaAsset>(`/api/v1/media/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "if-match": String(expectedVersion) },
    body: JSON.stringify(body),
  });
}

export function archiveMedia(
  id: string,
  expectedVersion: number,
  reason: string,
): Promise<MediaAsset> {
  return request<MediaAsset>(
    `/api/v1/media/${encodeURIComponent(id)}/archive`,
    {
      method: "POST",
      headers: { "if-match": String(expectedVersion) },
      body: JSON.stringify(reason.trim() ? { reason: reason.trim() } : {}),
    },
  );
}

/**
 * Pratinjau resmi: diambil memakai sesi yang sama, tidak disimpan
 * (`no-store`), dan diubah menjadi object URL yang dicabut pemakai.
 * Tidak ada URL publik; original/karantina tidak pernah dirender.
 */
export async function fetchMediaPreview(id: string): Promise<{
  objectUrl: string;
  revoke: () => void;
}> {
  let response: Response;
  try {
    response = await fetch(`/api/v1/media/${encodeURIComponent(id)}/preview`, {
      cache: "no-store",
      credentials: "same-origin",
    });
  } catch {
    throw new ApiError(
      0,
      "BACKEND_UNAVAILABLE",
      "Pratinjau tidak dapat dihubungi.",
    );
  }
  if (response.status === 404) {
    const probe = (await response
      .clone()
      .json()
      .catch(() => null)) as Envelope<unknown> | null;
    if (!probe || probe.data === undefined) {
      throw new ApiError(
        404,
        "BACKEND_UNAVAILABLE",
        "Rute pratinjau backend belum tersedia (jalur A/B belum aktif).",
      );
    }
  }
  if (!response.ok) {
    const payload = (await response
      .json()
      .catch(() => null)) as Envelope<unknown> | null;
    throw new ApiError(
      response.status,
      payload?.error?.code ?? "PREVIEW_FAILED",
      payload?.error?.message ?? "Pratinjau gagal dimuat.",
    );
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  return { objectUrl, revoke: () => URL.revokeObjectURL(objectUrl) };
}

/** SHA-256 heksadesimal dari berkas (syarat niat unggah Jalur A). */
export async function sha256HexOfFile(file: File | Blob): Promise<string> {
  const bytes = await file.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** Tebak format dari magic bytes (cermin penapisan Jalur A). */
export function sniffUploadFormat(
  bytes: Uint8Array,
): "jpeg" | "png" | "webp" | "gif" | null {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "webp";
  }
  return null;
}

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB"];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const text = size >= 100 ? String(Math.round(size)) : size.toFixed(1);
  return `${text} ${units[unit]}`;
}

export function formatDateTime(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("id-ID", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Makassar",
  }).format(date);
}

export function newIdempotencyKey(prefix: string): string {
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}-${random}`.replace(/[^A-Za-z0-9._:-]/g, "-");
}
