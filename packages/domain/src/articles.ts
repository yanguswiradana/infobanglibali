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
