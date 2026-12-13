/**
 * M07 canonical public payload (`public-payload/1`).
 *
 * The exact bytes the portal serves, built ONLY from sealed, eligible data:
 * no storage keys, no quarantine/original bytes, no captions/source notes
 * (studio-only metadata, never part of the digest), no grant/session data.
 * The publisher binds `sha256(canonicalPublicPayloadJson(...))` at publish
 * time and re-verifies it independently of the revision digest at schedule
 * claim, publish execute, and projection write (SEC-16).
 *
 * Domain stays crypto-free (hash computed by the Node service); this module
 * fixes the exact byte payload and its TypeScript shape. Keep the shape
 * stable: changing it invalidates every stored `payload_digest`.
 */
import type { CanonicalDoc } from "./articles.js";
import { canonicalJson, type ArticleType } from "./articles.js";

export const PUBLIC_PAYLOAD_VERSION = "public-payload/1" as const;

/** Sealed media binding as served publicly (subset of the v3 manifest). */
export interface PublicPayloadMedia {
  asset: string;
  version: number;
  variant: string;
  checksum: string;
  license: string;
  credit: string;
  alt: string;
}

/** Sealed taxonomy binding as served publicly (slugs for stable URLs). */
export interface PublicPayloadTaxonomy {
  categories: Array<{ term: string; slug: string; primary: boolean }>;
  regions: Array<{ term: string; slug: string; primary: boolean }>;
  tags: Array<{ term: string; slug: string }>;
}

export interface CanonicalPublicPayloadInput {
  articleId: string;
  revisionId: string;
  revisionNo: number;
  sealedDigest: string;
  title: string;
  summary: string;
  content: CanonicalDoc;
  articleType: ArticleType;
  riskFlags: readonly string[];
  embargoAt: string | null;
  publishedAt: string;
  media: readonly PublicPayloadMedia[];
  taxonomy: PublicPayloadTaxonomy;
  section: string | null;
}

export interface CanonicalPublicPayload {
  v: "public-payload/1";
  article: string;
  revision: string;
  revisionNo: number;
  sealedDigest: string;
  title: string;
  summary: string;
  content: CanonicalDoc;
  articleType: ArticleType;
  riskFlags: string[];
  embargoAt: string | null;
  publishedAt: string;
  media: PublicPayloadMedia[];
  taxonomy: PublicPayloadTaxonomy;
  section: string | null;
}

/**
 * Builds the canonical public payload with deterministic ordering: media
 * sorted by (asset, variant), categories/regions sorted by (primary first,
 * then term), tags sorted. Any ordering drift changes the digest, so the
 * sort is part of the contract.
 */
export function buildCanonicalPublicPayload(
  input: CanonicalPublicPayloadInput,
): CanonicalPublicPayload {
  const media = [...input.media]
    .map((entry) => ({
      asset: entry.asset,
      version: entry.version,
      variant: entry.variant,
      checksum: entry.checksum,
      license: entry.license,
      credit: entry.credit,
      alt: entry.alt,
    }))
    .sort(
      (left, right) =>
        left.asset.localeCompare(right.asset) ||
        left.variant.localeCompare(right.variant),
    );
  const byTerm = (
    left: { term: string; primary: boolean },
    right: { term: string; primary: boolean },
  ) =>
    Number(right.primary) - Number(left.primary) ||
    left.term.localeCompare(right.term);
  return {
    v: PUBLIC_PAYLOAD_VERSION,
    article: input.articleId,
    revision: input.revisionId,
    revisionNo: input.revisionNo,
    sealedDigest: input.sealedDigest,
    title: input.title,
    summary: input.summary,
    content: input.content,
    articleType: input.articleType,
    riskFlags: [...input.riskFlags].sort(),
    embargoAt: input.embargoAt,
    publishedAt: input.publishedAt,
    media,
    taxonomy: {
      categories: [...input.taxonomy.categories].sort(byTerm),
      regions: [...input.taxonomy.regions].sort(byTerm),
      tags: [...input.taxonomy.tags]
        .map((entry) => ({ term: entry.term, slug: entry.slug }))
        .sort((left, right) => left.term.localeCompare(right.term)),
    },
    section: input.section,
  };
}

/**
 * Canonical byte payload: `canonicalJson({v:"public-payload/1", ...})`.
 * Hash with sha256 hex to obtain the `payload_digest`.
 */
export function canonicalPublicPayloadJson(
  input: CanonicalPublicPayloadInput,
): string {
  return canonicalJson(buildCanonicalPublicPayload(input));
}
