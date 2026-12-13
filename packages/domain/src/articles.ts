export const ARTICLE_SCHEMA_VERSION = "cms-blocks/1" as const;

export const ARTICLE_TYPES = [
  "news",
  "feature",
  "opinion",
  "interview",
  "analysis",
] as const;
export type ArticleType = (typeof ARTICLE_TYPES)[number];

export const ARTICLE_LIMITS = {
  maxBlocks: 100,
  maxNodes: 200,
  maxDepth: 3,
  maxTextLength: 50_000,
  maxBlockTextLength: 5_000,
  maxAttributeLength: 2_048,
  maxUrlLength: 2_048,
  maxTitleLength: 200,
  maxSummaryLength: 500,
  maxSeoTitleLength: 160,
  maxSeoDescriptionLength: 300,
  maxRiskFlags: 10,
  maxAuthors: 8,
  pageSize: 20,
  maxPageSize: 50,
} as const;

export type InlineMark =
  { type: "bold" } | { type: "italic" } | { type: "link"; href: string };

export interface InlineText {
  text: string;
  marks: InlineMark[];
}

export type CanonicalBlock =
  | { type: "paragraph"; text: InlineText[] }
  | { type: "heading"; level: 1 | 2 | 3; text: InlineText[] }
  | { type: "bulletList"; items: CanonicalListItem[] }
  | { type: "orderedList"; items: CanonicalListItem[] }
  | {
      type: "blockquote";
      blocks: Extract<CanonicalBlock, { type: "paragraph" }>[];
    };

export interface CanonicalListItem {
  text: InlineText[];
  children?: CanonicalBlock[];
}

export interface CanonicalDoc {
  version: 1;
  blocks: CanonicalBlock[];
}

export interface CanonicalMetadata {
  title: string;
  summary: string;
  seoTitle: string;
  seoDescription: string;
  articleType: ArticleType;
  riskFlags: string[];
  embargoAt: string | null;
}

export interface CanonicalSnapshotInput extends CanonicalMetadata {
  content: CanonicalDoc;
}

const ALLOWED_URL_SCHEMES = ["http:", "https:"];

export function hasDisallowedControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a) return true;
    if (code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
  }
  return false;
}

function isBlockedIpHostname(hostname: string): boolean {
  // Node's WHATWG URL keeps IPv6 literals bracketed in `hostname`
  // ("[::1]"); strip brackets (and any zone id) before matching so the
  // IPv6 branch below is reachable.
  let lower = hostname.toLowerCase();
  if (lower.startsWith("[") && lower.endsWith("]")) {
    lower = lower.slice(1, -1);
  }
  const zoneAt = lower.indexOf("%");
  if (zoneAt >= 0) lower = lower.slice(0, zoneAt);
  // Local names that never resolve to public content.
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower === "localhost." ||
    lower.endsWith(".localhost.")
  ) {
    return true;
  }
  // WHATWG URL parsing already normalizes decimal/octal/hex IPv4 forms
  // (e.g. "0x7f.0.0.1", "2130706433") to dotted decimal, so matching the
  // parsed hostname closes the common obfuscation bypasses.
  const v4 = lower.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    if (octets.some((part) => Number.isNaN(part) || part < 0 || part > 255)) {
      return true;
    }
    const [a, b] = octets as [number, number, number, number];
    // Loopback, private use, link-local, and "this host".
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  if (lower.includes(":")) {
    // IPv6 loopback, unspecified, link-local, ULA, and IPv4-mapped forms.
    // Fail closed: any mapped form is rejected (no legitimate article link
    // uses an IPv4-mapped IPv6 literal).
    if (lower === "::1" || lower === "::") return true;
    if (/^fe[89ab][0-9a-f]{0,4}:/.test(lower)) return true;
    if (/^f[cd][0-9a-f]{0,2}:/.test(lower)) return true;
    if (lower.includes("::ffff:")) return true;
    return false;
  }
  return false;
}

export function isAllowedArticleUrl(href: string): boolean {
  if (href.length === 0 || href.length > ARTICLE_LIMITS.maxUrlLength) {
    return false;
  }
  // Reject control characters, whitespace tricks and obfuscated schemes.
  if (hasDisallowedControlChars(href) || /\s/.test(href)) return false;
  const lowered = href.trim().toLowerCase();
  if (!lowered.startsWith("http://") && !lowered.startsWith("https://")) {
    return false;
  }
  try {
    const url = new URL(href);
    if (!ALLOWED_URL_SCHEMES.includes(url.protocol)) return false;
    if (!url.hostname) return false;
    // Credential-bearing URLs (`user:password@host`) are never article links:
    // they can leak embedded secrets through history, logs and previews, and
    // the CMS never fetches remote URLs, so no legitimate use exists.
    if (url.username.length > 0 || url.password.length > 0) return false;
    // Credentialed URLs already rejected above; private/loopback/link-local
    // destinations are never legitimate article links and the CMS never
    // fetches remote URLs on behalf of the client.
    if (isBlockedIpHostname(url.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = stableValue((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

export function canonicalSnapshotJson(input: CanonicalSnapshotInput): string {
  return canonicalJson({
    schemaVersion: ARTICLE_SCHEMA_VERSION,
    content: input.content,
    title: input.title,
    summary: input.summary,
    seoTitle: input.seoTitle,
    seoDescription: input.seoDescription,
    articleType: input.articleType,
    riskFlags: [...input.riskFlags].sort(),
    embargoAt: input.embargoAt,
  });
}

// ---- M04-00 revision seal (single v2 digest) ----
// One digest binds the canonical content hash, the ordered author user ids and
// the sorted contributor user ids for a revision. The same payload is stored
// as `attribution_manifest` for auditability, while the digest is the value an
// approval must bind. Keep this shape stable: changing it invalidates every
// sealed `v2` revision.

export const REVISION_INTEGRITY_VERSIONS = ["v1", "v2"] as const;
export type RevisionIntegrityVersion =
  (typeof REVISION_INTEGRITY_VERSIONS)[number];

export const SEALED_REVISION_INTEGRITY_VERSION = "v2" as const;

export interface RevisionAttributionManifest {
  /** Author user ids exactly in the sealed display order. */
  authors: string[];
  /** Contributor user ids, deduplicated and lexicographically sorted. */
  contributors: string[];
}

export function normalizeRevisionContributors(
  contributorIds: readonly string[],
): string[] {
  return Array.from(new Set(contributorIds)).sort();
}

export function buildRevisionAttributionManifest(input: {
  authors: readonly string[];
  contributors: readonly string[];
}): RevisionAttributionManifest {
  return {
    authors: [...input.authors],
    contributors: normalizeRevisionContributors(input.contributors),
  };
}

export interface RevisionSealPayloadInput {
  contentHash: string;
  authors: readonly string[];
  contributors: readonly string[];
  schemaVersion: string;
}

/**
 * Canonical digest input for the M04-00 `v2` seal:
 * `sha256(stableStringify({ v: 2, contentHash, authors, contributors, schemaVersion }))`.
 * The hash itself is computed by the Node service (domain stays crypto-free so
 * client bundles can import it); this function fixes the exact byte payload.
 */
export function revisionSealPayload(input: RevisionSealPayloadInput): string {
  const manifest = buildRevisionAttributionManifest({
    authors: input.authors,
    contributors: input.contributors,
  });
  return canonicalJson({
    v: 2,
    contentHash: input.contentHash,
    authors: manifest.authors,
    contributors: manifest.contributors,
    schemaVersion: input.schemaVersion,
  });
}

export function isValidSlug(value: string): boolean {
  return (
    value.length >= 3 &&
    value.length <= 120 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
  );
}

export function isValidDeskScopeKey(value: string): boolean {
  return (
    value.length >= 6 && value.length <= 64 && /^desk:[a-z0-9-]+$/.test(value)
  );
}
