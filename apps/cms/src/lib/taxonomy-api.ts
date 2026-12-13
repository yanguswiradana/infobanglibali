/**
 * Klien same-origin untuk layanan taksonomi Batch 2 (Lane D).
 *
 * Jalur mengikuti kontrak bersama §6 (`/api/v1/taxonomy/**`) dan
 * API_CONTRACT (`GET/POST/PATCH /taxonomy/:kind*`, penjaga dan amplop
 * yang sama dengan M04). Berkas ini tidak berisi data contoh; setiap
 * nilai berasal dari respons layanan runtime. Bila layanan Lane D belum
 * mendarat, panggilan gagal dengan 404 dan UI menonaktifkan aksi dengan
 * alasan yang jujur (tidak ada keberhasilan palsu).
 */

import type { TermKind } from "./taxonomy-tree";

export type TermState = "active" | "archived";

export interface Term {
  id: string;
  kind: TermKind;
  parentId: string | null;
  name: string;
  slug: string;
  adminCode?: string | null;
  state: TermState;
  version: number;
}

export interface TagAlias {
  namespace: string;
  alias: string;
  tagId: string;
}

export type SuggestionState = "open" | "approved" | "rejected";

export interface Suggestion {
  id: string;
  kind: TermKind;
  name: string;
  slug?: string | null;
  reason: string;
  state: SuggestionState;
  version: number;
  createdBy?: string;
  createdAt?: string;
}

export type MergeState = "proposed" | "previewed" | "published" | "rejected";

export interface MergeProposal {
  id: string;
  kind: TermKind;
  sourceId: string;
  targetId: string;
  /** Ringkasan dampak dari server bila tersedia. */
  impact?: {
    affectedRevisions: number;
    affectedRedirects: number;
    sourceName?: string;
    targetName?: string;
  } | null;
  state: MergeState;
  version: number;
}

export class TaxonomyApiError extends Error {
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
    this.name = "TaxonomyApiError";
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
    throw new TaxonomyApiError(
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
    throw new TaxonomyApiError(
      response.status,
      payload?.error?.code ?? "UNKNOWN_ERROR",
      payload?.error?.message ?? "Permintaan gagal.",
      payload?.error?.fieldErrors,
    );
  }
  if (!payload || payload.data === undefined) {
    throw new TaxonomyApiError(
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

const KIND_PLURAL: Record<TermKind, string> = {
  category: "categories",
  region: "regions",
  tag: "tags",
};

function kindPath(kind: TermKind): string {
  return `/api/v1/taxonomy/${KIND_PLURAL[kind]}`;
}

export interface TermQuery {
  search?: string | undefined;
  state?: TermState | "all";
  parentId?: string | null | undefined;
}

export function listTerms(
  kind: TermKind,
  query?: TermQuery,
  signal?: AbortSignal,
): Promise<Term[]> {
  const params = new URLSearchParams();
  if (query?.search) params.set("search", query.search);
  if (query?.state && query.state !== "all") params.set("state", query.state);
  if (query?.parentId !== undefined && query.parentId !== null) {
    params.set("parentId", query.parentId);
  }
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  const init: RequestInit = {};
  if (signal !== undefined) init.signal = signal;
  return request<Term[]>(`${kindPath(kind)}${suffix}`, init);
}

export function createTerm(
  kind: TermKind,
  input: {
    name: string;
    slug?: string | undefined;
    parentId?: string | null | undefined;
  },
): Promise<Term> {
  return request<Term>(kindPath(kind), {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateTerm(
  kind: TermKind,
  id: string,
  input: {
    name?: string | undefined;
    slug?: string | undefined;
    expectedVersion: number;
  },
): Promise<Term> {
  return request<Term>(`${kindPath(kind)}/${id}`, {
    method: "PATCH",
    headers: matchHeader(input.expectedVersion),
    body: JSON.stringify({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.slug !== undefined ? { slug: input.slug } : {}),
      expectedVersion: input.expectedVersion,
    }),
  });
}

export function moveTerm(
  kind: Exclude<TermKind, "tag">,
  id: string,
  input: { parentId: string | null; expectedVersion: number },
): Promise<Term> {
  return request<Term>(`${kindPath(kind)}/${id}/move`, {
    method: "POST",
    headers: matchHeader(input.expectedVersion),
    body: JSON.stringify({
      parentId: input.parentId,
      expectedVersion: input.expectedVersion,
    }),
  });
}

export function archiveTerm(
  kind: TermKind,
  id: string,
  input: { expectedVersion: number; reason: string },
): Promise<Term> {
  return request<Term>(`${kindPath(kind)}/${id}/archive`, {
    method: "POST",
    headers: matchHeader(input.expectedVersion),
    body: JSON.stringify(input),
  });
}

export function listAliases(tagId: string): Promise<TagAlias[]> {
  return request<TagAlias[]>(`/api/v1/taxonomy/tags/${tagId}/aliases`);
}

export function addAlias(
  tagId: string,
  input: { namespace: string; alias: string },
): Promise<TagAlias> {
  return request<TagAlias>(`/api/v1/taxonomy/tags/${tagId}/aliases`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function removeAlias(
  tagId: string,
  namespace: string,
  alias: string,
): Promise<unknown> {
  const params = new URLSearchParams({ namespace, alias });
  return request(
    `/api/v1/taxonomy/tags/${tagId}/aliases?${params.toString()}`,
    { method: "DELETE" },
  );
}

export function listSuggestions(
  state?: SuggestionState | "all",
): Promise<Suggestion[]> {
  const suffix = state && state !== "all" ? `?state=${state}` : "";
  return request<Suggestion[]>(`/api/v1/taxonomy/suggestions${suffix}`);
}

export function createSuggestion(input: {
  kind: TermKind;
  name: string;
  reason: string;
}): Promise<Suggestion> {
  return request<Suggestion>("/api/v1/taxonomy/suggestions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function decideSuggestion(
  id: string,
  input: {
    decision: "approved" | "rejected";
    expectedVersion: number;
    note?: string;
  },
): Promise<Suggestion> {
  return request<Suggestion>(`/api/v1/taxonomy/suggestions/${id}`, {
    method: "PATCH",
    headers: matchHeader(input.expectedVersion),
    body: JSON.stringify(input),
  });
}

export function listMerges(): Promise<MergeProposal[]> {
  return request<MergeProposal[]>("/api/v1/taxonomy/merges");
}

export function proposeMerge(input: {
  kind: TermKind;
  sourceId: string;
  targetId: string;
}): Promise<MergeProposal> {
  return request<MergeProposal>("/api/v1/taxonomy/merges", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function getMergePreview(id: string): Promise<MergeProposal> {
  return request<MergeProposal>(`/api/v1/taxonomy/merges/${id}/preview`);
}

export function publishMerge(
  id: string,
  input: { expectedVersion: number },
): Promise<MergeProposal> {
  return request<MergeProposal>(`/api/v1/taxonomy/merges/${id}/publish`, {
    method: "POST",
    headers: matchHeader(input.expectedVersion),
    body: JSON.stringify(input),
  });
}
