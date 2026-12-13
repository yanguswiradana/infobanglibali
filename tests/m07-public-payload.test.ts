import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildCanonicalPublicPayload,
  canonicalNavigationSnapshotJson,
  canonicalPublicPayloadJson,
  parseCanonicalPublicPayload,
  type CanonicalPublicPayloadInput,
} from "../packages/domain/src/public-payload.js";

const sha256 = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

const doc = (text: string) => ({
  version: 1 as const,
  blocks: [{ type: "paragraph" as const, text: [{ text, marks: [] }] }],
});

function baseInput(): CanonicalPublicPayloadInput {
  return {
    articleId: "11111111-1111-4111-8111-111111111111",
    revisionId: "22222222-2222-4222-8222-222222222222",
    revisionNo: 3,
    sealedDigest: "a".repeat(64),
    title: "Judul",
    summary: "Ringkasan",
    seoTitle: "Judul SEO",
    seoDescription: "Deskripsi SEO",
    slug: "publikasi-sintetis",
    content: doc("Isi"),
    articleType: "news",
    riskFlags: ["zeta", "alpha"],
    embargoAt: null,
    authors: [
      { name: "Penulis Kedua", slug: "penulis-kedua", position: "Kontributor" },
      {
        name: "Penulis Pertama",
        slug: "penulis-pertama",
        position: "Jurnalis",
      },
    ],
    media: [
      {
        asset: "b0000000-0000-4000-8000-000000000001",
        version: 2,
        variant: "w1200",
        checksum: "c".repeat(64),
        license: "CC BY 4.0",
        credit: "Foto",
        alt: "Alt",
      },
      {
        asset: "a0000000-0000-4000-8000-000000000001",
        version: 1,
        variant: "w1200",
        checksum: "d".repeat(64),
        license: "CC BY 4.0",
        credit: "Foto",
        alt: "Alt",
      },
    ],
    taxonomy: {
      categories: [
        {
          term: "22222222-2222-4222-8222-222222222222",
          slug: "sekunder",
          primary: false,
        },
        {
          term: "11111111-1111-4111-8111-111111111111",
          slug: "primer",
          primary: true,
        },
      ],
      regions: [],
      tags: [
        { term: "44444444-4444-4444-8444-444444444444", slug: "b-tag" },
        { term: "33333333-3333-4333-8333-333333333333", slug: "a-tag" },
      ],
    },
    section: "berita",
    sectionVersion: 3,
    navigationDigest: "e".repeat(64),
  };
}

describe("M07 canonical public payload", () => {
  it("stamps the version and sorts every collection deterministically", () => {
    const payload = buildCanonicalPublicPayload(baseInput());
    expect(payload.v).toBe("public-payload/2");
    expect(payload.urlPath).toBe("/artikel/publikasi-sintetis");
    expect(payload.seo).toEqual({
      title: "Judul SEO",
      description: "Deskripsi SEO",
    });
    // Author order is semantic and preserved exactly as supplied.
    expect(payload.authors.map((entry) => entry.slug)).toEqual([
      "penulis-kedua",
      "penulis-pertama",
    ]);
    expect(payload.layout).toEqual({
      sectionKey: "berita",
      sectionVersion: 3,
      navigationDigest: "e".repeat(64),
    });
    expect(payload.media.map((entry) => entry.asset)).toEqual([
      "a0000000-0000-4000-8000-000000000001",
      "b0000000-0000-4000-8000-000000000001",
    ]);
    expect(payload.taxonomy.categories.map((entry) => entry.slug)).toEqual([
      "primer",
      "sekunder",
    ]);
    expect(payload.taxonomy.tags.map((entry) => entry.slug)).toEqual([
      "a-tag",
      "b-tag",
    ]);
    expect(payload.riskFlags).toEqual(["alpha", "zeta"]);
  });

  it("is byte-stable regardless of input key order", () => {
    const first = canonicalPublicPayloadJson(baseInput());
    const shuffled = {
      ...baseInput(),
      taxonomy: {
        tags: [...baseInput().taxonomy.tags].reverse(),
        regions: [],
        categories: [...baseInput().taxonomy.categories].reverse(),
      },
      media: [...baseInput().media].reverse(),
    };
    expect(canonicalPublicPayloadJson(shuffled)).toBe(first);
  });

  it("carries no studio-only or secret fields", () => {
    const raw = JSON.parse(canonicalPublicPayloadJson(baseInput())) as Record<
      string,
      unknown
    >;
    const serialized = JSON.stringify(raw);
    for (const banned of [
      "caption",
      "sourceNote",
      "storage_key",
      "storageKey",
      "quarantine",
      "grant",
      "session",
      "token",
    ]) {
      expect(serialized).not.toContain(banned);
    }
    expect(Object.keys(raw).sort()).toEqual([
      "article",
      "articleType",
      "authors",
      "content",
      "embargoAt",
      "layout",
      "media",
      "revision",
      "revisionNo",
      "riskFlags",
      "sealedDigest",
      "section",
      "seo",
      "slug",
      "summary",
      "taxonomy",
      "title",
      "urlPath",
      "v",
    ]);
    // Private contributor identities never leak into the bound bytes.
    for (const banned of ["user_id", "userId", "creator", "contributor"]) {
      expect(serialized).not.toContain(banned);
    }
  });

  it("changes digest on any byte change", () => {
    const before = sha256(canonicalPublicPayloadJson(baseInput()));
    const edited = baseInput();
    edited.title = "Judul berubah";
    const after = sha256(canonicalPublicPayloadJson(edited));
    expect(after).not.toBe(before);
    expect(after).toMatch(/^[0-9a-f]{64}$/);
  });

  it("binds every approval-relevant field to the digest", () => {
    const before = sha256(canonicalPublicPayloadJson(baseInput()));
    for (const mutate of [
      (input: CanonicalPublicPayloadInput) => {
        input.seoTitle = "SEO berubah";
      },
      (input: CanonicalPublicPayloadInput) => {
        input.slug = "slug-berubah";
      },
      (input: CanonicalPublicPayloadInput) => {
        input.authors = [];
      },
      (input: CanonicalPublicPayloadInput) => {
        input.sectionVersion = 4;
      },
      (input: CanonicalPublicPayloadInput) => {
        input.navigationDigest = "f".repeat(64);
      },
    ]) {
      const input = baseInput();
      mutate(input);
      expect(sha256(canonicalPublicPayloadJson(input))).not.toBe(before);
    }
  });
});

describe("M07 canonical payload parser", () => {
  it("accepts a well-formed v2 document", () => {
    const payload = buildCanonicalPublicPayload(baseInput());
    expect(
      parseCanonicalPublicPayload(JSON.parse(JSON.stringify(payload))),
    ).toEqual(payload);
  });

  it("fails closed on the superseded v1 shape", () => {
    const payload = {
      ...JSON.parse(JSON.stringify(buildCanonicalPublicPayload(baseInput()))),
      v: "public-payload/1",
    };
    delete payload.seo;
    delete payload.slug;
    delete payload.urlPath;
    delete payload.authors;
    delete payload.layout;
    expect(parseCanonicalPublicPayload(payload)).toBeNull();
  });

  it("fails closed on binding breaks", () => {
    const good = JSON.parse(
      JSON.stringify(buildCanonicalPublicPayload(baseInput())),
    ) as Record<string, unknown>;
    const tamperedUrl = { ...good, urlPath: "/artikel/lain" };
    expect(parseCanonicalPublicPayload(tamperedUrl)).toBeNull();
    const tamperedLayout = {
      ...good,
      layout: {
        sectionKey: "lain",
        sectionVersion: 3,
        navigationDigest: "e".repeat(64),
      },
    };
    expect(parseCanonicalPublicPayload(tamperedLayout)).toBeNull();
    const tamperedVersion = {
      ...good,
      layout: {
        sectionKey: "berita",
        sectionVersion: 99,
        navigationDigest: "e".repeat(64),
      },
    };
    // A well-formed document with a different bound version still parses —
    // the version IS the binding; drift is detected by recompute comparison,
    // not by shape rejection.
    expect(parseCanonicalPublicPayload(tamperedVersion)).not.toBeNull();
  });

  it("orders navigation snapshots deterministically", () => {
    const entries = [
      { id: "b", kind: "link", label: "B", targetPath: "/b", position: 1 },
      { id: "a", kind: "section", label: "A", targetPath: "/a", position: 1 },
    ];
    expect(canonicalNavigationSnapshotJson(entries)).toBe(
      canonicalNavigationSnapshotJson([...entries].reverse()),
    );
  });
});
