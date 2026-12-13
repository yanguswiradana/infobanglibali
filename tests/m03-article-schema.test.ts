import { describe, expect, it } from "vitest";
import {
  ARTICLE_LIMITS,
  canonicalSnapshotJson,
  isAllowedArticleUrl,
  isValidDeskScopeKey,
  isValidSlug,
} from "../packages/domain/src/articles.js";
import {
  articleListQuerySchema,
  articleMetadataSchema,
  canonicalDocSchema,
  canonicalDocStructureIssues,
  createArticleSchema,
  revisionListQuerySchema,
  revisionNumberParamSchema,
  saveRevisionSchema,
} from "../packages/validation/src/articles.js";

const para = (text: string) => ({
  type: "paragraph",
  text: [{ text, marks: [] }],
});

const VALID_UUID = "123e4567-e89b-12d3-a456-426614174000";

const validMetadata = {
  title: "Valid",
  summary: "",
  seoTitle: "",
  seoDescription: "",
  articleType: "news" as const,
  riskFlags: [] as string[],
  embargoAt: null,
};

const validSave = (overrides: Record<string, unknown> = {}) => ({
  expectedVersion: 1,
  baseRevisionId: VALID_UUID,
  content: { version: 1, blocks: [para("x")] },
  metadata: { ...validMetadata },
  authorProfileIds: [],
  requestId: "r1",
  ...overrides,
});

describe("M03 canonical schema", () => {
  it("accepts a valid typed document", () => {
    const doc = {
      version: 1,
      blocks: [
        para("Bangli literacy drive expands."),
        { type: "heading", level: 2, text: [{ text: "Details", marks: [] }] },
        {
          type: "bulletList",
          items: [{ text: [{ text: "One", marks: [{ type: "bold" }] }] }],
        },
        {
          type: "blockquote",
          blocks: [para("A village chief confirmed the schedule.")],
        },
      ],
    };
    expect(canonicalDocSchema.safeParse(doc).success).toBe(true);
  });

  it("rejects unknown nodes, marks and attributes", () => {
    expect(
      canonicalDocSchema.safeParse({
        version: 1,
        blocks: [{ type: "image", src: "https://x.test/a.png" }],
      }).success,
    ).toBe(false);
    expect(
      canonicalDocSchema.safeParse({
        version: 1,
        blocks: [
          {
            type: "paragraph",
            text: [{ text: "x", marks: [{ type: "underline" }] }],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      canonicalDocSchema.safeParse({
        version: 1,
        blocks: [{ ...para("x"), style: "color:red" }],
      }).success,
    ).toBe(false);
  });

  it("keeps raw HTML as inert text, never as executable structure", () => {
    const html = "<img src=x onerror=alert(1)><script>alert(1)</script>";
    const parsed = canonicalDocSchema.parse({
      version: 1,
      blocks: [para(html)],
    }) as {
      blocks: { type: string; text: { text: string }[] }[];
    };
    expect(parsed.blocks).toHaveLength(1);
    expect(parsed.blocks[0]?.type).toBe("paragraph");
    expect(parsed.blocks[0]?.text[0]?.text).toBe(html);
    // Escaping is the renderer's job (ART-05); storage keeps inert text.
    expect(typeof parsed.blocks[0]?.text[0]?.text).toBe("string");
  });

  it("rejects unsafe and obfuscated links", () => {
    const bad = [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html,<h1>x</h1>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "//evil.test/x",
      "https://ok.test/\u0007x",
      "https://",
    ];
    for (const href of bad) expect(isAllowedArticleUrl(href)).toBe(false);
    expect(isAllowedArticleUrl("https://bangli.go.id/berita/1")).toBe(true);
    // Batch 2 SEC-09: loopback/private/link-local destinations are never
    // legitimate article links.
    expect(isAllowedArticleUrl("http://localhost:3000/x")).toBe(false);
    // Bracketed IPv6 literals (zone ids, ULA, link-local, unspecified and
    // every IPv4-mapped form) must stay rejected exactly like their
    // unbracketed hostnames.
    const badIpv6 = [
      "http://[::]/x",
      "http://[fe80::1]/x",
      "http://[fd00::1]/x",
      "http://[fc00::1]/x",
      "http://[::ffff:127.0.0.1]/x",
      "http://[::ffff:7f00:1]/x",
      "http://[fe80::1%eth0]/x",
    ];
    for (const href of badIpv6) expect(isAllowedArticleUrl(href)).toBe(false);
    // Public IPv6 and ordinary hostnames remain valid links.
    expect(isAllowedArticleUrl("http://[2001:db8::1]/x")).toBe(true);
    expect(isAllowedArticleUrl("https://bangli.go.id/info")).toBe(true);
    const linked = {
      version: 1,
      blocks: [
        {
          type: "paragraph",
          text: [
            {
              text: "x",
              marks: [{ type: "link", href: "javascript:alert(1)" }],
            },
          ],
        },
      ],
    };
    expect(canonicalDocSchema.safeParse(linked).success).toBe(false);
  });

  it("rejects unsupported schema versions and deep nesting", () => {
    expect(
      canonicalDocSchema.safeParse({ version: 2, blocks: [para("x")] }).success,
    ).toBe(false);
    const deep: unknown = {
      type: "paragraph",
      text: [{ text: "x", marks: [] }],
    };
    let nested: Record<string, unknown> = {
      type: "bulletList",
      items: [{ text: [], children: [deep] }],
    };
    for (let i = 0; i < 5; i += 1) {
      nested = {
        type: "bulletList",
        items: [{ text: [], children: [nested] }],
      };
    }
    expect(
      canonicalDocSchema.safeParse({ version: 1, blocks: [nested] }).success,
    ).toBe(false);
  });

  it("rejects excessive payloads", () => {
    const blocks = Array.from({ length: 101 }, (_, i) => para(`b${i}`));
    expect(canonicalDocSchema.safeParse({ version: 1, blocks }).success).toBe(
      false,
    );
  });

  it("keeps hash input stable across key order and unicode", () => {
    const a = canonicalSnapshotJson({
      title: "Judi di Bangli",
      summary: "Liputan penegakan hukum",
      seoTitle: "",
      seoDescription: "",
      articleType: "news",
      riskFlags: ["gambling", "crime"],
      embargoAt: null,
      content: { version: 1, blocks: [para("Satpol PP menertibkan.")] },
    });
    const b = canonicalSnapshotJson({
      embargoAt: null,
      riskFlags: ["crime", "gambling"],
      articleType: "news",
      seoDescription: "",
      seoTitle: "",
      summary: "Liputan penegakan hukum",
      title: "Judi di Bangli",
      content: { version: 1, blocks: [para("Satpol PP menertibkan.")] },
    });
    expect(a).toBe(b);
    expect(a).toContain("Satpol PP menertibkan.");
  });

  it("detects content changes in the snapshot hash input", () => {
    const base = {
      title: "T",
      summary: "",
      seoTitle: "",
      seoDescription: "",
      articleType: "news" as const,
      riskFlags: [] as string[],
      embargoAt: null,
      content: { version: 1 as const, blocks: [para("one")] },
    };
    const changed = canonicalSnapshotJson({
      ...base,
      content: { version: 1 as const, blocks: [para("two")] },
    });
    expect(changed).not.toBe(canonicalSnapshotJson(base));
  });

  it("validates metadata, slug and desk scope", () => {
    expect(
      articleMetadataSchema.safeParse({
        title: "",
        summary: "",
        seoTitle: "",
        seoDescription: "",
        articleType: "news",
        riskFlags: [],
        embargoAt: null,
      }).success,
    ).toBe(false);
    expect(
      articleMetadataSchema.safeParse({
        title: "Valid",
        summary: "",
        seoTitle: "x".repeat(200),
        seoDescription: "",
        articleType: "news",
        riskFlags: [],
        embargoAt: null,
      }).success,
    ).toBe(false);
    expect(isValidSlug("Berita Pagi")).toBe(false);
    expect(isValidSlug("berita-pagi-1")).toBe(true);
    expect(isValidDeskScopeKey("bangli")).toBe(false);
    expect(isValidDeskScopeKey("desk:bangli")).toBe(true);
    expect(
      createArticleSchema.safeParse({
        slug: "berita-pagi-1",
        deskScopeKey: "desk:bangli",
        title: "Berita",
        requestId: "r1",
      }).success,
    ).toBe(true);
  });

  it("permits legitimate gambling journalism without keyword blocking", () => {
    const doc = {
      version: 1,
      blocks: [
        para("Polisi menutup arena judi sabung ayam ilegal di Bangli."),
        {
          type: "heading",
          level: 2,
          text: [{ text: "Penegakan hukum", marks: [] }],
        },
      ],
    };
    expect(canonicalDocSchema.safeParse(doc).success).toBe(true);
    expect(
      articleMetadataSchema.safeParse({
        title: "Penindakan judi ilegal",
        summary: "Aparat menindak perjudian",
        seoTitle: "",
        seoDescription: "",
        articleType: "news",
        riskFlags: ["gambling-enforcement"],
        embargoAt: null,
      }).success,
    ).toBe(true);
  });
});

describe("M03 bounded input hardening", () => {
  it("accepts bounded nested list content and rejects deeper nesting", () => {
    const nesting = (levels: number): Record<string, unknown> => {
      let block: Record<string, unknown> = para("Leaf");
      for (let level = 0; level < levels; level += 1) {
        block = {
          type: "bulletList",
          items: [{ text: [], children: [block] }],
        };
      }
      return block;
    };

    const allowedLevels = ARTICLE_LIMITS.maxDepth;
    expect(
      canonicalDocSchema.safeParse({
        version: 1,
        blocks: [nesting(allowedLevels)],
      }).success,
    ).toBe(true);
    expect(
      canonicalDocSchema.safeParse({
        version: 1,
        blocks: [nesting(allowedLevels + 1)],
      }).success,
    ).toBe(false);
  });

  it("rejects control characters in metadata fields", () => {
    for (const metadata of [
      { ...validMetadata, title: "Bad\u0000title" },
      { ...validMetadata, summary: "ok\u0007" },
      { ...validMetadata, seoTitle: "x\u007f" },
      { ...validMetadata, seoDescription: "x\u001f" },
      { ...validMetadata, riskFlags: ["ok", "bad\u0001"] },
    ]) {
      expect(articleMetadataSchema.safeParse(metadata).success).toBe(false);
    }
    expect(articleMetadataSchema.safeParse(validMetadata).success).toBe(true);
  });

  it("caps oversized metadata collections", () => {
    expect(
      articleMetadataSchema.safeParse({
        ...validMetadata,
        riskFlags: Array.from({ length: 11 }, (_, i) => `flag-${i}`),
      }).success,
    ).toBe(false);
    expect(
      createArticleSchema.safeParse({
        slug: "berita-pagi-1",
        deskScopeKey: "desk:bangli",
        title: "Berita",
        authorProfileIds: Array.from({ length: 9 }, () => VALID_UUID),
        requestId: "r1",
      }).success,
    ).toBe(false);
  });

  it("bounds pagination cursors by format and length", () => {
    const validArticleCursor = "A".repeat(116);
    expect(
      articleListQuerySchema.safeParse({ cursor: validArticleCursor }).success,
    ).toBe(true);
    for (const cursor of [
      "A".repeat(200),
      "abc+def",
      "abc/def",
      "eyJhIjoxfQ==",
      "has space",
      "x".repeat(160) + "-",
    ]) {
      expect(articleListQuerySchema.safeParse({ cursor }).success).toBe(false);
    }

    expect(revisionListQuerySchema.safeParse({ cursor: "3" }).success).toBe(
      true,
    );
    for (const cursor of ["0", "12a", "1.5", "1".repeat(11), " 1"]) {
      expect(revisionListQuerySchema.safeParse({ cursor }).success).toBe(false);
    }
  });

  it("bounds numeric version and revision parameters", () => {
    expect(revisionNumberParamSchema.safeParse("3").success).toBe(true);
    expect(revisionNumberParamSchema.safeParse("0").success).toBe(false);
    expect(revisionNumberParamSchema.safeParse("2147483648").success).toBe(
      false,
    );
    expect(saveRevisionSchema.safeParse(validSave()).success).toBe(true);
    expect(
      saveRevisionSchema.safeParse(validSave({ expectedVersion: 2147483648 }))
        .success,
    ).toBe(false);
    expect(
      saveRevisionSchema.safeParse(validSave({ expectedVersion: 1.5 })).success,
    ).toBe(false);
  });
});

describe("M03 canonical traversal hardening (Gate A item 4)", () => {
  const nesting = (levels: number): Record<string, unknown> => {
    let block: Record<string, unknown> = para("Leaf");
    for (let level = 0; level < levels; level += 1) {
      block = {
        type: "bulletList",
        items: [{ text: [], children: [block] }],
      };
    }
    return block;
  };

  it("preserves depth semantics: one nested list level passes, six fail", () => {
    expect(
      canonicalDocSchema.safeParse({ version: 1, blocks: [nesting(1)] })
        .success,
    ).toBe(true);
    expect(
      canonicalDocSchema.safeParse({
        version: 1,
        blocks: [nesting(ARTICLE_LIMITS.maxDepth)],
      }).success,
    ).toBe(true);
    expect(
      canonicalDocSchema.safeParse({ version: 1, blocks: [nesting(6)] })
        .success,
    ).toBe(false);
    expect(
      canonicalDocSchema.safeParse({
        version: 1,
        blocks: [nesting(ARTICLE_LIMITS.maxDepth + 1)],
      }).success,
    ).toBe(false);
  });

  it("rejects deeply nested list blocks without exhausting the call stack", () => {
    // 100k nested bullet-list levels: a recursive walk would blow the stack
    // before the depth cap trips; the iterative walk stops at the cap.
    const deepList = nesting(100_000);
    expect(() => canonicalDocStructureIssues(deepList)).not.toThrow();
    expect(canonicalDocStructureIssues(deepList)).toContain(
      "Content nesting exceeds the allowed depth.",
    );
  });

  it("rejects 100k-deep pure-array nesting without exhausting the call stack", () => {
    const root: unknown[] = [];
    let cursor = root;
    for (let index = 0; index < 100_000; index += 1) {
      const next: unknown[] = [];
      cursor.push(next);
      cursor = next;
    }

    // Arrays consume no depth budget and count no nodes, so the structural walk
    // returns cleanly — but it must do so iteratively, never recursively.
    expect(() => canonicalDocStructureIssues(root)).not.toThrow();
    expect(canonicalDocStructureIssues(root)).toEqual([]);

    // The full schema still rejects an array where a typed block is expected,
    // again without a stack overflow.
    expect(() =>
      canonicalDocSchema.safeParse({ version: 1, blocks: [root] }),
    ).not.toThrow();
    expect(
      canonicalDocSchema.safeParse({ version: 1, blocks: [root] }).success,
    ).toBe(false);
  });

  it("keeps node-count and text-length caps unchanged", () => {
    // 100 paragraph blocks × 3 text runs = 400 plain objects > maxNodes.
    const manyNodes = Array.from({ length: 100 }, (_, i) => ({
      type: "paragraph",
      text: [
        { text: `a${i}`, marks: [] },
        { text: `b${i}`, marks: [] },
        { text: `c${i}`, marks: [] },
      ],
    }));
    expect(canonicalDocStructureIssues(manyNodes)).toContain(
      "Content exceeds the allowed node count.",
    );
    expect(
      canonicalDocSchema.safeParse({ version: 1, blocks: manyNodes }).success,
    ).toBe(false);

    // 11 × maxBlockTextLength chars = 55k > maxTextLength, node count bounded.
    const longText = Array.from({ length: 11 }, () => ({
      type: "paragraph",
      text: [
        { text: "x".repeat(ARTICLE_LIMITS.maxBlockTextLength), marks: [] },
      ],
    }));
    expect(canonicalDocStructureIssues(longText)).toContain(
      "Content exceeds the allowed text length.",
    );
    expect(
      canonicalDocSchema.safeParse({ version: 1, blocks: longText }).success,
    ).toBe(false);
  });
});
