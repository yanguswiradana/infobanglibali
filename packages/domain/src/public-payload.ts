/**
 * M07 canonical public payload (`public-payload/2`).
 *
 * v2 binds every approval-relevant public field independently of the
 * revision digest: SEO title/description, canonical slug + internal URL path,
 * ordered public author attribution (profile public names only — never
 * private contributor identities), and the approved layout binding
 * (section key + section version + navigation snapshot digest).
 *
 * The exact bytes the portal serves, built ONLY from sealed, eligible data:
 * no storage keys, no quarantine/original bytes, no captions/source notes
 * (studio-only metadata, never part of the digest), no grant/session data,
 * no user IDs. The publisher binds `sha256(canonicalPublicPayloadJson(...))`
 * at publish time and re-verifies it independently of the revision digest at
 * schedule claim, publish execute, and projection write (SEC-16).
 *
 * v1 (`public-payload/1`) is NOT accepted by readers: it binds neither SEO,
 * authorship, slug, nor layout, so a v1 row fails closed to 404 rather than
 * being silently reinterpreted. M07 never persisted production rows, so no
 * data migration exists — only synthetic fixtures, updated in-tree.
 *
 * Domain stays crypto-free (hash computed by the Node service); this module
 * fixes the exact byte payload and its TypeScript shape. Changing the shape
 * requires a new versioned format, never a silent reinterpretation.
 */
import type { CanonicalDoc } from "./articles.js";
import { canonicalJson, type ArticleType } from "./articles.js";

export const PUBLIC_PAYLOAD_VERSION = "public-payload/2" as const;

/** Superseded v1 marker: readers fail closed on it, never serve it. */
export const SUPERSEDED_PUBLIC_PAYLOAD_VERSION = "public-payload/1" as const;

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

/** Public SEO metadata bound at publish (approval-relevant). */
export interface PublicPayloadSeo {
  title: string;
  description: string;
}

/**
 * Ordered public author attribution. `position` is the editorial profile's
 * public position label. Ordering is semantic (first author first) and is
 * fixed by the service query — the builder preserves array order and must
 * never re-sort it. No user IDs, never private contributor rows.
 */
export interface PublicPayloadAuthor {
  name: string;
  slug: string;
  position: string;
}

/**
 * Approved layout binding. `sectionKey` duplicates the top-level `section`
 * (kept for jsonb queryability); `sectionVersion` is the registry row
 * version at publish. `navigationDigest` is the sha256 of the canonical
 * navigation snapshot at publish. A later layout/navigation change does not
 * rewrite served bytes — it invalidates stale schedule claims and requires
 * a fresh publish to take effect.
 */
export interface PublicPayloadLayout {
  sectionKey: string | null;
  sectionVersion: number | null;
  navigationDigest: string;
}

export interface CanonicalPublicPayloadInput {
  articleId: string;
  revisionId: string;
  revisionNo: number;
  sealedDigest: string;
  title: string;
  summary: string;
  seoTitle: string;
  seoDescription: string;
  slug: string;
  content: CanonicalDoc;
  articleType: ArticleType;
  authors: readonly PublicPayloadAuthor[];
  riskFlags: readonly string[];
  embargoAt: string | null;
  media: readonly PublicPayloadMedia[];
  taxonomy: PublicPayloadTaxonomy;
  section: string | null;
  sectionVersion: number | null;
  navigationDigest: string;
}

export interface CanonicalPublicPayload {
  v: "public-payload/2";
  article: string;
  revision: string;
  revisionNo: number;
  sealedDigest: string;
  title: string;
  summary: string;
  seo: PublicPayloadSeo;
  slug: string;
  urlPath: string;
  content: CanonicalDoc;
  articleType: ArticleType;
  authors: PublicPayloadAuthor[];
  riskFlags: string[];
  embargoAt: string | null;
  media: PublicPayloadMedia[];
  taxonomy: PublicPayloadTaxonomy;
  section: string | null;
  layout: PublicPayloadLayout;
}

/**
 * Byte-wise comparator: deterministic across ICU locales/locales versions
 * (String.prototype.localeCompare is locale-dependent and can equate
 * canonically distinct strings). Combined with ORDER BY in loaders, the
 * digest no longer depends on physical row order.
 */
function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Canonical navigation snapshot for layout binding. Ordered by
 * (position, id) with code-unit comparison; semantic content only
 * (kind/label/targetPath) plus the stable entry id so delete-and-recreate
 * cycles invalidate rather than alias.
 */
export interface NavigationSnapshotEntry {
  id: string;
  kind: string;
  label: string;
  targetPath: string;
  position: number;
}

export function canonicalNavigationSnapshotJson(
  entries: readonly NavigationSnapshotEntry[],
): string {
  const ordered = [...entries]
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      label: entry.label,
      targetPath: entry.targetPath,
      position: entry.position,
    }))
    .sort(
      (left, right) =>
        left.position - right.position || compareCodeUnits(left.id, right.id),
    );
  return canonicalJson(ordered).normalize("NFC");
}

/**
 * Builds the canonical public payload with deterministic ordering: media
 * sorted by (asset, variant), categories/regions sorted by (primary first,
 * then term), tags sorted. Author order is semantic and preserved exactly
 * as supplied (service loads ORDER BY author_order). `publishedAt` is
 * transport metadata on purpose OUTSIDE the digest: schedule claim and
 * republish must reproduce the same digest without carrying a timestamp
 * forward. `urlPath` is derived from `slug` so the two cannot disagree.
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
        compareCodeUnits(left.asset, right.asset) ||
        compareCodeUnits(left.variant, right.variant),
    );
  const byTerm = (
    left: { term: string; primary: boolean },
    right: { term: string; primary: boolean },
  ) =>
    Number(right.primary) - Number(left.primary) ||
    compareCodeUnits(left.term, right.term);
  return {
    v: PUBLIC_PAYLOAD_VERSION,
    article: input.articleId,
    revision: input.revisionId,
    revisionNo: input.revisionNo,
    sealedDigest: input.sealedDigest,
    title: input.title,
    summary: input.summary,
    seo: { title: input.seoTitle, description: input.seoDescription },
    slug: input.slug,
    urlPath: `/artikel/${input.slug}`,
    content: input.content,
    articleType: input.articleType,
    authors: input.authors.map((entry) => ({
      name: entry.name,
      slug: entry.slug,
      position: entry.position,
    })),
    riskFlags: [...input.riskFlags].sort(compareCodeUnits),
    embargoAt: input.embargoAt,
    media,
    taxonomy: {
      categories: [...input.taxonomy.categories].sort(byTerm),
      regions: [...input.taxonomy.regions].sort(byTerm),
      tags: [...input.taxonomy.tags]
        .map((entry) => ({ term: entry.term, slug: entry.slug }))
        .sort((left, right) => compareCodeUnits(left.term, right.term)),
    },
    section: input.section,
    layout: {
      sectionKey: input.section,
      sectionVersion: input.sectionVersion,
      navigationDigest: input.navigationDigest,
    },
  };
}

/**
 * Canonical byte payload. Normalized to NFC so canonically equivalent
 * Unicode spellings hash identically regardless of input normalization form.
 * Seals (v1/v2/v3 digests) are untouched — this normalization lives only on
 * the public-payload path.
 */
export function canonicalPublicPayloadJson(
  input: CanonicalPublicPayloadInput,
): string {
  return canonicalJson(buildCanonicalPublicPayload(input)).normalize("NFC");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    out.push(entry);
  }
  return out;
}

function readPayloadMedia(value: unknown): PublicPayloadMedia[] | null {
  if (!Array.isArray(value)) return null;
  const out: PublicPayloadMedia[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const asset = readText(entry.asset);
    const version = entry.version;
    const variant = readText(entry.variant);
    const checksum = readText(entry.checksum);
    const license = readText(entry.license);
    const credit = readText(entry.credit);
    const alt = readText(entry.alt);
    if (
      asset === null ||
      typeof version !== "number" ||
      !Number.isInteger(version) ||
      variant === null ||
      checksum === null ||
      license === null ||
      credit === null ||
      alt === null
    ) {
      return null;
    }
    out.push({ asset, version, variant, checksum, license, credit, alt });
  }
  return out;
}

function readPayloadTerms(
  value: unknown,
  withPrimary: boolean,
): Array<{ term: string; slug: string; primary?: boolean }> | null {
  if (!Array.isArray(value)) return null;
  const out: Array<{ term: string; slug: string; primary?: boolean }> = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const term = readText(entry.term);
    const slug = readText(entry.slug);
    if (term === null || slug === null) return null;
    if (withPrimary) {
      if (typeof entry.primary !== "boolean") return null;
      out.push({ term, slug, primary: entry.primary });
      continue;
    }
    out.push({ term, slug });
  }
  return out;
}

function readPayloadTaxonomy(value: unknown): PublicPayloadTaxonomy | null {
  if (!isRecord(value)) return null;
  const categories = readPayloadTerms(value.categories, true);
  const regions = readPayloadTerms(value.regions, true);
  const tags = readPayloadTerms(value.tags, false);
  if (!categories || !regions || !tags) return null;
  return {
    categories: categories.map((entry) => ({
      term: entry.term,
      slug: entry.slug,
      primary: entry.primary ?? false,
    })),
    regions: regions.map((entry) => ({
      term: entry.term,
      slug: entry.slug,
      primary: entry.primary ?? false,
    })),
    tags,
  };
}

function readPayloadAuthors(value: unknown): PublicPayloadAuthor[] | null {
  if (!Array.isArray(value)) return null;
  const out: PublicPayloadAuthor[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const name = readText(entry.name);
    const slug = readText(entry.slug);
    const position = readText(entry.position);
    if (name === null || slug === null || position === null) return null;
    out.push({ name, slug, position });
  }
  return out;
}

/**
 * Strict structural parse of a stored canonical payload. Returns `null`
 * for anything that is not exactly a `public-payload/2` document — including
 * the superseded v1 shape, which is never silently reinterpreted. The
 * `urlPath` must equal the slug-derived path and the layout section key must
 * equal the top-level section; disagreement is a binding break, not a
 * formatting quirk.
 */
export function parseCanonicalPublicPayload(
  value: unknown,
): CanonicalPublicPayload | null {
  if (!isRecord(value)) return null;
  if (value.v !== PUBLIC_PAYLOAD_VERSION) return null;
  const article = readText(value.article);
  const revision = readText(value.revision);
  const revisionNo = value.revisionNo;
  const sealedDigest = readText(value.sealedDigest);
  const title = readText(value.title);
  const summary = readText(value.summary);
  const slug = readText(value.slug);
  const urlPath = readText(value.urlPath);
  const content = value.content;
  const articleType = readText(value.articleType);
  const authors = readPayloadAuthors(value.authors);
  const riskFlags = readStringArray(value.riskFlags);
  const embargoAt = value.embargoAt === null ? null : readText(value.embargoAt);
  const media = readPayloadMedia(value.media);
  const taxonomy = readPayloadTaxonomy(value.taxonomy);
  const section = value.section === null ? null : readText(value.section);
  const seoRecord = isRecord(value.seo)
    ? {
        title: readText(value.seo.title),
        description: readText(value.seo.description),
      }
    : null;
  const layoutValue: unknown = value.layout;
  const layoutSectionKeyRaw: unknown = isRecord(layoutValue)
    ? layoutValue.sectionKey
    : undefined;
  const layoutSectionVersionRaw: unknown = isRecord(layoutValue)
    ? layoutValue.sectionVersion
    : undefined;
  const layoutNavigationDigest = isRecord(layoutValue)
    ? readText(layoutValue.navigationDigest)
    : null;
  // The bound section key must equal the top-level section (no silent
  // cross-section aliasing); a version is bound if and only if a section
  // is bound.
  if (
    article === null ||
    revision === null ||
    typeof revisionNo !== "number" ||
    !Number.isInteger(revisionNo) ||
    sealedDigest === null ||
    title === null ||
    summary === null ||
    slug === null ||
    urlPath === null ||
    urlPath !== `/artikel/${slug}` ||
    !isRecord(content) ||
    articleType === null ||
    authors === null ||
    riskFlags === null ||
    (value.embargoAt !== null && embargoAt === null) ||
    media === null ||
    taxonomy === null ||
    (value.section !== null && section === null) ||
    seoRecord === null ||
    seoRecord.title === null ||
    seoRecord.description === null ||
    layoutSectionKeyRaw === undefined ||
    (layoutSectionKeyRaw === null && section !== null) ||
    (typeof layoutSectionKeyRaw === "string" &&
      layoutSectionKeyRaw !== section) ||
    (typeof layoutSectionKeyRaw !== "string" && layoutSectionKeyRaw !== null) ||
    layoutSectionVersionRaw === undefined ||
    (section === null && layoutSectionVersionRaw !== null) ||
    (section !== null &&
      (typeof layoutSectionVersionRaw !== "number" ||
        !Number.isInteger(layoutSectionVersionRaw) ||
        layoutSectionVersionRaw < 1)) ||
    layoutNavigationDigest === null ||
    !/^[0-9a-f]{64}$/.test(layoutNavigationDigest)
  ) {
    return null;
  }
  return {
    v: PUBLIC_PAYLOAD_VERSION,
    article,
    revision,
    revisionNo,
    sealedDigest,
    title,
    summary,
    seo: { title: seoRecord.title, description: seoRecord.description },
    slug,
    urlPath,
    content: content as unknown as CanonicalDoc,
    articleType: articleType as ArticleType,
    authors,
    riskFlags,
    embargoAt,
    media,
    taxonomy,
    section,
    layout: {
      sectionKey: section,
      sectionVersion:
        typeof layoutSectionVersionRaw === "number"
          ? layoutSectionVersionRaw
          : null,
      navigationDigest: layoutNavigationDigest,
    },
  };
}
