import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildCanonicalPublicPayload,
  canonicalPublicPayloadJson,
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
    content: doc("Isi"),
    articleType: "news",
    riskFlags: ["zeta", "alpha"],
    embargoAt: null,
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
  };
}

describe("M07 canonical public payload", () => {
  it("stamps the version and sorts every collection deterministically", () => {
    const payload = buildCanonicalPublicPayload(baseInput());
    expect(payload.v).toBe("public-payload/1");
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
      "content",
      "embargoAt",
      "media",
      "revision",
      "revisionNo",
      "riskFlags",
      "sealedDigest",
      "section",
      "summary",
      "taxonomy",
      "title",
      "v",
    ]);
  });

  it("changes digest on any byte change", () => {
    const before = sha256(canonicalPublicPayloadJson(baseInput()));
    const edited = baseInput();
    edited.title = "Judul berubah";
    const after = sha256(canonicalPublicPayloadJson(edited));
    expect(after).not.toBe(before);
    expect(after).toMatch(/^[0-9a-f]{64}$/);
  });
});
