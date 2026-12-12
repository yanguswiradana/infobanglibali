import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  buildSealV3,
  isApprovalDigestCurrent,
  loadLiveManifestV3,
  parseRevisionManifestV3,
  sealV3Digest,
  verifyRevisionSealV3,
  verifyRevisionSealV3WithDeps,
  type MediaAssetSnapshot,
  type MediaVariantSnapshot,
  type RevisionMediaSource,
  type RevisionTaxonomySource,
  type SealV3Deps,
  type StoredSealV3Row,
  type TaxonomyManifestEntry,
  type TaxonomyTermSnapshot,
} from "../packages/auth/src/seal-v3.js";
import {
  createMediaGate,
  createTaxonomyGate,
  type MediaGateDeps,
  type PublicationGateInput,
  type TaxonomyGateDeps,
} from "../packages/auth/src/publication-gates.js";
import { revisionSealPayload } from "../packages/domain/src/articles.js";
import {
  isSafePlainText,
  mediaReferenceSchema,
  taxonomyAliasSchema,
  taxonomyTermNameSchema,
} from "../packages/validation/src/references.js";

/**
 * Batch 2 / Lane F — v3 seal + M04 eligibility gates.
 *
 * Pure-function suite: no database, no S3. The orchestrator wires the same
 * builders/verifiers into `createArticle`/`saveRevision` and the gates into the
 * publication cascade; this suite fixes the binding semantics the wiring must
 * preserve.
 */

function checksum(seed: string): string {
  return createHash("sha256").update(seed).digest("hex");
}

const CONTENT_HASH = checksum("content");
const AUTHORS = ["user-author-1"];
const CONTRIBUTORS = ["user-contributor-1"];

function media(
  assetId: string,
  overrides: Partial<RevisionMediaSource> = {},
): RevisionMediaSource {
  return {
    assetId,
    assetVersion: 3,
    variantId: "w1200",
    variantChecksum: checksum(`${assetId}:w1200`),
    license: "CC-BY-4.0",
    credit: "Fotografer IBB",
    alt: "Pemandangan Bangli",
    ...overrides,
  };
}

function term(
  kind: RevisionTaxonomySource["kind"],
  termId: string,
  overrides: Partial<RevisionTaxonomySource> = {},
): RevisionTaxonomySource {
  return {
    kind,
    termId,
    version: 1,
    slug: `${kind}-${termId.slice(-4)}`,
    ...overrides,
  };
}

const CATEGORY = term("category", "00000000-0000-4000-8000-000000000001");
const REGION = term("region", "00000000-0000-4000-8000-000000000002");
const TAG = term("tag", "00000000-0000-4000-8000-000000000003");

const MEDIA_A = media("10000000-0000-4000-8000-000000000001");
const MEDIA_B = media("10000000-0000-4000-8000-000000000002");

function baseBinding() {
  return {
    contentHash: CONTENT_HASH,
    authors: AUTHORS,
    contributors: CONTRIBUTORS,
    schemaVersion: "cms-blocks/1",
    media: [MEDIA_A],
    taxonomy: [CATEGORY, REGION, TAG],
  };
}

function sealedRow(sealed: ReturnType<typeof buildSealV3>): StoredSealV3Row {
  return {
    contentHash: CONTENT_HASH,
    schemaVersion: "cms-blocks/1",
    integrityVersion: sealed.integrityVersion,
    sealedAt: new Date("2026-12-12T00:00:00.000Z"),
    sealedDigest: sealed.sealedDigest,
    mediaManifest: sealed.mediaManifest,
    taxonomyManifest: sealed.taxonomyManifest,
  };
}

function liveFrom(sealed: ReturnType<typeof buildSealV3>) {
  return { media: sealed.mediaManifest, taxonomy: sealed.taxonomyManifest };
}

function gateInput(
  revisionId: string,
  sealedDigest: string,
): PublicationGateInput {
  return {
    articleId: "20000000-0000-4000-8000-000000000001",
    revisionId,
    sealedDigest,
    revision: {
      id: revisionId,
      articleId: "20000000-0000-4000-8000-000000000001",
      revisionNo: 2,
      title: "Judul",
      summary: "",
      articleType: "news",
      riskFlags: [],
      embargoAt: null,
      sealedAt: "2026-12-12T00:00:00.000Z",
      sealedDigest,
      integrityVersion: "v3",
    },
    manifest: { authors: AUTHORS, contributors: CONTRIBUTORS },
  };
}

describe("v3 seal binding", () => {
  it("is deterministic and order-insensitive for media/taxonomy/contributors", () => {
    const base = {
      ...baseBinding(),
      media: [MEDIA_A, MEDIA_B],
    };
    const reordered = {
      ...base,
      contributors: [...CONTRIBUTORS].reverse(),
      media: [MEDIA_B, MEDIA_A],
      taxonomy: [TAG, REGION, CATEGORY],
    };
    const first = buildSealV3(base);
    const second = buildSealV3(reordered);
    expect(second.sealedDigest).toBe(first.sealedDigest);
    expect(second.sealedDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("binds authors in order but sorts contributors", () => {
    const base = baseBinding();
    const digest = sealV3Digest(base);
    expect(
      sealV3Digest({ ...base, authors: ["user-author-2", "user-author-1"] }),
    ).not.toBe(digest);
    expect(
      sealV3Digest({
        ...base,
        contributors: ["user-contributor-2", ...CONTRIBUTORS],
      }),
    ).not.toBe(digest);
  });

  it("binds every media and taxonomy approval-relevant field", () => {
    const mutations: Array<ReturnType<typeof baseBinding>> = [
      {
        ...baseBinding(),
        media: [media(MEDIA_A.assetId, { assetVersion: 4 })],
      },
      {
        ...baseBinding(),
        media: [media(MEDIA_A.assetId, { variantChecksum: checksum("other") })],
      },
      {
        ...baseBinding(),
        media: [media(MEDIA_A.assetId, { license: "ALL-RIGHTS-RESERVED" })],
      },
      { ...baseBinding(), media: [media(MEDIA_A.assetId, { credit: "Lain" })] },
      { ...baseBinding(), media: [media(MEDIA_A.assetId, { alt: "Lain" })] },
      {
        ...baseBinding(),
        taxonomy: [{ ...CATEGORY, version: 2 }, REGION, TAG],
      },
      {
        ...baseBinding(),
        taxonomy: [{ ...CATEGORY, slug: "kategori-baru" }, REGION, TAG],
      },
      { ...baseBinding(), taxonomy: [CATEGORY, REGION] },
    ];
    const base = sealV3Digest(baseBinding());
    for (const mutation of mutations) {
      expect(sealV3Digest(mutation)).not.toBe(base);
    }
  });

  it("does not reinterpret legacy v1/v2 rows as v3", () => {
    const sealed = buildSealV3(baseBinding());
    const row = sealedRow(sealed);
    expect(
      verifyRevisionSealV3(
        { ...row, integrityVersion: "v2" },
        { authors: AUTHORS, contributors: CONTRIBUTORS },
        liveFrom(sealed),
      ),
    ).toEqual({ ok: false, reason: "LEGACY_INTEGRITY_VERSION" });
    expect(
      verifyRevisionSealV3(
        { ...row, integrityVersion: "v1", sealedDigest: null },
        { authors: AUTHORS, contributors: CONTRIBUTORS },
        liveFrom(sealed),
      ),
    ).toEqual({ ok: false, reason: "LEGACY_INTEGRITY_VERSION" });
    expect(
      verifyRevisionSealV3(
        { ...row, integrityVersion: "v9" },
        { authors: AUTHORS, contributors: CONTRIBUTORS },
        liveFrom(sealed),
      ),
    ).toEqual({ ok: false, reason: "UNSUPPORTED_INTEGRITY_VERSION" });
    // v2 payload shape is unchanged and distinct from v3.
    const v2 = revisionSealPayload({
      contentHash: CONTENT_HASH,
      authors: AUTHORS,
      contributors: CONTRIBUTORS,
      schemaVersion: "cms-blocks/1",
    });
    expect(v2).not.toContain('"v":3');
    expect(sealed.sealedDigest).not.toBe(
      createHash("sha256").update(v2).digest("hex"),
    );
  });

  it("accepts a matching v3 seal and normalized manifests", () => {
    const sealed = buildSealV3(baseBinding());
    const verdict = verifyRevisionSealV3(
      sealedRow(sealed),
      { authors: AUTHORS, contributors: [...CONTRIBUTORS].reverse() },
      liveFrom(sealed),
    );
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.digest).toBe(sealed.sealedDigest);
  });

  it("denies late media/taxonomy inserts after the seal", () => {
    const sealed = buildSealV3(baseBinding());
    const withLateMedia = {
      media: [
        ...sealed.mediaManifest,
        buildSealV3(baseBinding()).mediaManifest[0]!,
      ],
      taxonomy: sealed.taxonomyManifest,
    };
    expect(
      verifyRevisionSealV3(
        sealedRow(sealed),
        { authors: AUTHORS, contributors: CONTRIBUTORS },
        withLateMedia,
      ),
    ).toEqual({ ok: false, reason: "MANIFEST_MISMATCH" });

    const withLateTerm = {
      media: sealed.mediaManifest,
      taxonomy: [
        ...sealed.taxonomyManifest,
        { kind: "tag" as const, term: "late", version: 1, slug: "late" },
      ],
    };
    expect(
      verifyRevisionSealV3(
        sealedRow(sealed),
        { authors: AUTHORS, contributors: CONTRIBUTORS },
        withLateTerm,
      ),
    ).toEqual({ ok: false, reason: "MANIFEST_MISMATCH" });
  });

  it("denies live rights/name/version changes and tampered manifests", () => {
    const sealed = buildSealV3(baseBinding());
    const changedRights = {
      media: [{ ...sealed.mediaManifest[0]!, credit: "Kredit baru" }],
      taxonomy: sealed.taxonomyManifest,
    };
    expect(
      verifyRevisionSealV3(
        sealedRow(sealed),
        { authors: AUTHORS, contributors: CONTRIBUTORS },
        changedRights,
      ),
    ).toEqual({ ok: false, reason: "MANIFEST_MISMATCH" });

    const changedSlug = {
      media: sealed.mediaManifest,
      taxonomy: [{ ...sealed.taxonomyManifest[0]!, slug: "slug-baru" }],
    };
    expect(
      verifyRevisionSealV3(
        sealedRow(sealed),
        { authors: AUTHORS, contributors: CONTRIBUTORS },
        changedSlug,
      ),
    ).toEqual({ ok: false, reason: "MANIFEST_MISMATCH" });

    // Stored + live agree, but the digest was never rebuilt: tamper detection.
    const tampered = {
      ...sealedRow(sealed),
      mediaManifest: [{ ...sealed.mediaManifest[0]!, credit: "Kredit baru" }],
    };
    expect(
      verifyRevisionSealV3(
        tampered,
        { authors: AUTHORS, contributors: CONTRIBUTORS },
        {
          media: tampered.mediaManifest as typeof sealed.mediaManifest,
          taxonomy: sealed.taxonomyManifest,
        },
      ),
    ).toEqual({ ok: false, reason: "DIGEST_MISMATCH" });
  });

  it("rejects malformed and ambiguous manifests", () => {
    expect(parseRevisionManifestV3(null, []).ok).toBe(false);
    expect(parseRevisionManifestV3([], "nope").ok).toBe(false);
    const sealed = buildSealV3(baseBinding());
    expect(
      parseRevisionManifestV3(
        [sealed.mediaManifest[0], sealed.mediaManifest[0]],
        sealed.taxonomyManifest,
      ).ok,
    ).toBe(false);
    expect(
      parseRevisionManifestV3(
        [{ ...sealed.mediaManifest[0], extra: "x" }],
        sealed.taxonomyManifest,
      ).ok,
    ).toBe(false);
  });

  it("treats a classification-only edit as a new approval binding", () => {
    const before = buildSealV3(baseBinding());
    const after = buildSealV3({
      ...baseBinding(),
      taxonomy: [
        { ...CATEGORY, version: 2 },
        REGION,
        { ...TAG, slug: "tag-baru" },
      ],
    });
    expect(after.sealedDigest).not.toBe(before.sealedDigest);
    expect(
      isApprovalDigestCurrent(before.sealedDigest, after.sealedDigest),
    ).toBe(false);
    // A stale approval sees the old digest against new live rows → mismatch.
    expect(
      verifyRevisionSealV3(
        sealedRow(before),
        { authors: AUTHORS, contributors: CONTRIBUTORS },
        liveFrom(after),
      ),
    ).toEqual({ ok: false, reason: "MANIFEST_MISMATCH" });
  });

  it("loads live manifests through deps and fails closed when rows vanish", async () => {
    const sealed = buildSealV3(baseBinding());
    const deps = liveDeps(sealed);
    const live = await loadLiveManifestV3(deps, "rev-1");
    expect(live.ok).toBe(true);

    const verdict = await verifyRevisionSealV3WithDeps(
      deps,
      "rev-1",
      sealedRow(sealed),
      { authors: AUTHORS, contributors: CONTRIBUTORS },
    );
    expect(verdict.ok).toBe(true);

    const missing: SealV3Deps = {
      ...deps,
      async loadMediaAsset() {
        return null;
      },
    };
    expect(await loadLiveManifestV3(missing, "rev-1")).toEqual({
      ok: false,
      missing: [`media_asset:${MEDIA_A.assetId}`],
    });
    expect(
      await verifyRevisionSealV3WithDeps(missing, "rev-1", sealedRow(sealed), {
        authors: AUTHORS,
        contributors: CONTRIBUTORS,
      }),
    ).toEqual({ ok: false, reason: "MANIFEST_MISMATCH" });
  });
});

function liveDeps(sealed: ReturnType<typeof buildSealV3>): SealV3Deps {
  const mediaEntry = sealed.mediaManifest[0]!;
  const assets = new Map<string, MediaAssetSnapshot>([
    [
      mediaEntry.asset,
      {
        id: mediaEntry.asset,
        version: mediaEntry.version,
        license: mediaEntry.license,
        credit: mediaEntry.credit,
        altText: mediaEntry.alt,
      },
    ],
  ]);
  const variants = new Map<string, MediaVariantSnapshot>([
    [
      `${mediaEntry.asset}:${mediaEntry.variant}`,
      {
        id: mediaEntry.variant,
        assetId: mediaEntry.asset,
        checksum: mediaEntry.checksum,
      },
    ],
  ]);
  const terms = new Map<string, TaxonomyTermSnapshot>();
  for (const entry of sealed.taxonomyManifest) {
    terms.set(`${entry.kind}:${entry.term}`, {
      id: entry.term,
      kind: entry.kind,
      version: entry.version,
      slug: entry.slug,
    });
  }
  return {
    async loadRevisionMediaBindings() {
      return [{ assetId: mediaEntry.asset, variantId: mediaEntry.variant }];
    },
    async loadMediaAsset(assetId) {
      return assets.get(assetId) ?? null;
    },
    async loadMediaVariant(assetId, variantId) {
      return variants.get(`${assetId}:${variantId}`) ?? null;
    },
    async loadRevisionTaxonomyBindings() {
      return sealed.taxonomyManifest.map((entry) => ({
        kind: entry.kind,
        termId: entry.term,
      }));
    },
    async loadTaxonomyTerm(kind, termId) {
      return terms.get(`${kind}:${termId}`) ?? null;
    },
  };
}

function mediaGateDeps(
  sealed: ReturnType<typeof buildSealV3>,
): MediaGateDeps & {
  assets: Map<string, MediaAssetSnapshot & { state: string }>;
} {
  const assets = new Map<string, MediaAssetSnapshot & { state: string }>();
  const variants = new Map<string, MediaVariantSnapshot & { state: string }>();
  for (const entry of sealed.mediaManifest) {
    assets.set(entry.asset, {
      id: entry.asset,
      version: entry.version,
      license: entry.license,
      credit: entry.credit,
      altText: entry.alt,
      state: "ready",
    });
    variants.set(`${entry.asset}:${entry.variant}`, {
      id: entry.variant,
      assetId: entry.asset,
      checksum: entry.checksum,
      state: "ready",
    });
  }
  return {
    assets,
    async loadRevisionSeal() {
      return { ...sealed, integrityVersion: "v3" };
    },
    async loadRevisionMediaBindings() {
      return sealed.mediaManifest.map((entry) => ({
        assetId: entry.asset,
        variantId: entry.variant,
      }));
    },
    async loadMediaAsset(assetId) {
      return assets.get(assetId) ?? null;
    },
    async loadMediaVariant(assetId, variantId) {
      return variants.get(`${assetId}:${variantId}`) ?? null;
    },
  };
}

function taxonomyGateDeps(
  sealed: ReturnType<typeof buildSealV3>,
  classification: {
    categories: { termId: string; isPrimary: boolean }[];
    regions: { termId: string; isPrimary: boolean }[];
    tags: { termId: string }[];
  },
): TaxonomyGateDeps & {
  terms: Map<string, TaxonomyTermSnapshot & { state: string }>;
} {
  const terms = new Map<string, TaxonomyTermSnapshot & { state: string }>();
  for (const entry of sealed.taxonomyManifest) {
    terms.set(`${entry.kind}:${entry.term}`, {
      id: entry.term,
      kind: entry.kind,
      version: entry.version,
      slug: entry.slug,
      state: "active",
    });
  }
  return {
    terms,
    async loadRevisionSeal() {
      return { ...sealed, integrityVersion: "v3" };
    },
    async loadRevisionClassification() {
      return classification;
    },
    async loadTaxonomyTerms(kind, termIds) {
      return termIds.flatMap((termId) => {
        const row = terms.get(`${kind}:${termId}`);
        return row ? [row] : [];
      });
    },
  };
}

function classification() {
  return {
    categories: [{ termId: CATEGORY.termId, isPrimary: true }],
    regions: [{ termId: REGION.termId, isPrimary: true }],
    tags: [{ termId: TAG.termId }],
  };
}

function taxonomySealed() {
  return buildSealV3({
    ...baseBinding(),
    media: [],
    taxonomy: [CATEGORY, REGION, TAG],
  });
}

describe("mediaGate", () => {
  it("passes ready assets and variants, complete rights and bound refs", async () => {
    const sealed = buildSealV3(baseBinding());
    const gate = createMediaGate(mediaGateDeps(sealed));
    expect(await gate.check(gateInput("rev-1", sealed.sealedDigest))).toEqual({
      ok: true,
    });
  });

  it("blocks non-ready assets, incomplete rights, wrong version/checksum", async () => {
    const sealed = buildSealV3(baseBinding());
    const deps = mediaGateDeps(sealed);
    const assetId = sealed.mediaManifest[0]!.asset;
    const asset = deps.assets.get(assetId)!;

    deps.assets.set(assetId, { ...asset, state: "processing" });
    expect(
      await createMediaGate(deps).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toMatchObject({ ok: false, blockers: ["MEDIA_NOT_READY"] });

    deps.assets.set(assetId, { ...asset, altText: null });
    expect(
      await createMediaGate(deps).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining([
        "MEDIA_RIGHTS_INCOMPLETE",
        "MEDIA_RIGHTS_MISMATCH",
      ]),
    });

    deps.assets.set(assetId, { ...asset, version: 99 });
    expect(
      await createMediaGate(deps).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining(["MEDIA_ASSET_VERSION_MISMATCH"]),
    });
  });

  it("blocks mutable variants, checksum changes and unbound refs", async () => {
    const sealed = buildSealV3(baseBinding());
    const deps = mediaGateDeps(sealed);
    const entry = sealed.mediaManifest[0]!;
    const variantKey = `${entry.asset}:${entry.variant}`;

    // Replace the loader output through a wrapper deps object.
    const notReady: MediaGateDeps = {
      ...deps,
      async loadMediaVariant() {
        return {
          id: entry.variant,
          assetId: entry.asset,
          checksum: entry.checksum,
          state: "processing",
        };
      },
    };
    expect(
      await createMediaGate(notReady).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toMatchObject({
      ok: false,
      blockers: ["MEDIA_VARIANT_NOT_READY"],
    });

    const checksumChanged: MediaGateDeps = {
      ...deps,
      async loadMediaVariant() {
        return {
          id: entry.variant,
          assetId: entry.asset,
          checksum: checksum("different"),
          state: "ready",
        };
      },
    };
    expect(
      await createMediaGate(checksumChanged).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining(["MEDIA_CHECKSUM_MISMATCH"]),
    });

    const unbound: MediaGateDeps = {
      ...deps,
      async loadRevisionMediaBindings() {
        return [{ assetId: "extra", variantId: variantKey }];
      },
    };
    expect(
      await createMediaGate(unbound).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining(["MEDIA_REF_UNBOUND"]),
    });
  });

  it("defers legacy v2 revisions to their M04 path instead of failing closed", async () => {
    const sealed = buildSealV3(baseBinding());
    const deps = mediaGateDeps(sealed);
    const legacy: MediaGateDeps = {
      ...deps,
      async loadRevisionSeal() {
        return { ...sealed, integrityVersion: "v2" };
      },
    };
    expect(
      await createMediaGate(legacy).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toEqual({ ok: true });
  });
});

describe("taxonomyGate", () => {
  it("passes complete counts, active terms and a valid binding", async () => {
    const sealed = taxonomySealed();
    const gate = createTaxonomyGate(taxonomyGateDeps(sealed, classification()));
    expect(await gate.check(gateInput("rev-1", sealed.sealedDigest))).toEqual({
      ok: true,
    });
  });

  it("blocks missing/duplicate primary category, excess secondary and tags", async () => {
    const sealed = taxonomySealed();

    const missingPrimary = classification();
    missingPrimary.categories[0]!.isPrimary = false;
    expect(
      await createTaxonomyGate(taxonomyGateDeps(sealed, missingPrimary)).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining(["TAXONOMY_PRIMARY_CATEGORY_MISSING"]),
    });

    const duplicatePrimary = classification();
    duplicatePrimary.categories.push({
      termId: "00000000-0000-4000-8000-000000000009",
      isPrimary: true,
    });
    expect(
      await createTaxonomyGate(
        taxonomyGateDeps(sealed, duplicatePrimary),
      ).check(gateInput("rev-1", sealed.sealedDigest)),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining(["TAXONOMY_PRIMARY_CATEGORY_DUPLICATE"]),
    });

    const tooManySecondary = classification();
    for (let index = 0; index < 4; index += 1) {
      tooManySecondary.categories.push({
        termId: `00000000-0000-4000-8000-00000000001${index}`,
        isPrimary: false,
      });
    }
    expect(
      await createTaxonomyGate(
        taxonomyGateDeps(sealed, tooManySecondary),
      ).check(gateInput("rev-1", sealed.sealedDigest)),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining(["TAXONOMY_SECONDARY_LIMIT"]),
    });

    const tooManyTags = classification();
    for (let index = 0; index < 11; index += 1) {
      tooManyTags.tags.push({
        termId: `00000000-0000-4000-8000-00000000002${index}`,
      });
    }
    expect(
      await createTaxonomyGate(taxonomyGateDeps(sealed, tooManyTags)).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining([
        "TAXONOMY_TAG_LIMIT",
        "TAXONOMY_TERM_MISSING",
      ]),
    });
  });

  it("requires a primary region only when policy says so", async () => {
    const sealed = taxonomySealed();
    const noRegion = classification();
    noRegion.regions = [];
    const deps = taxonomyGateDeps(sealed, noRegion);
    expect(
      await createTaxonomyGate(deps).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining(["TAXONOMY_MANIFEST_MISMATCH"]),
    });
    expect(
      await createTaxonomyGate(deps, { primaryRegionRequired: true }).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining(["TAXONOMY_PRIMARY_REGION_MISSING"]),
    });
  });

  it("blocks archived terms, renames and late term inserts", async () => {
    const sealed = taxonomySealed();
    const deps = taxonomyGateDeps(sealed, classification());
    const key = `category:${CATEGORY.termId}`;
    deps.terms.set(key, { ...deps.terms.get(key)!, state: "archived" });
    expect(
      await createTaxonomyGate(deps).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining(["TAXONOMY_TERM_INELIGIBLE"]),
    });

    const renamed = taxonomyGateDeps(sealed, classification());
    renamed.terms.set(key, { ...renamed.terms.get(key)!, slug: "slug-baru" });
    expect(
      await createTaxonomyGate(renamed).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining(["TAXONOMY_MANIFEST_MISMATCH"]),
    });

    const late = taxonomyGateDeps(sealed, classification());
    const lateTerm: TaxonomyManifestEntry = {
      kind: "tag",
      term: "late",
      version: 1,
      slug: "late",
    };
    late.terms.set("tag:late", {
      id: "late",
      kind: "tag",
      version: 1,
      slug: "late",
      state: "active",
    });
    const lateSeal: TaxonomyGateDeps = {
      ...late,
      async loadRevisionSeal() {
        return {
          ...sealed,
          taxonomyManifest: [...sealed.taxonomyManifest, lateTerm],
        };
      },
    };
    expect(
      await createTaxonomyGate(lateSeal).check(
        gateInput("rev-1", sealed.sealedDigest),
      ),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining(["TAXONOMY_MANIFEST_MISMATCH"]),
    });
  });

  it("defers legacy v2 seals and fails closed on unknown versions/stale digests", async () => {
    const sealed = taxonomySealed();
    const deps = taxonomyGateDeps(sealed, classification());
    expect(
      await createTaxonomyGate({
        ...deps,
        async loadRevisionSeal() {
          return { ...sealed, integrityVersion: "v2" };
        },
      }).check(gateInput("rev-1", sealed.sealedDigest)),
    ).toEqual({ ok: true });

    expect(
      await createTaxonomyGate({
        ...deps,
        async loadRevisionSeal() {
          return { ...sealed, integrityVersion: "v9" };
        },
      }).check(gateInput("rev-1", sealed.sealedDigest)),
    ).toEqual({ ok: false, blockers: ["TAXONOMY_SEAL_UNSUPPORTED"] });

    expect(
      await createTaxonomyGate(deps).check(gateInput("rev-1", "0".repeat(64))),
    ).toMatchObject({
      ok: false,
      blockers: expect.arrayContaining(["TAXONOMY_SEAL_DIGEST_STALE"]),
    });
  });
});

describe("shared plain-text policy (preview/diff)", () => {
  const validMedia = {
    asset: "10000000-0000-4000-8000-000000000001",
    version: 1,
    variant: "w1200",
    checksum: "a".repeat(64),
    license: "CC-BY-4.0",
    credit: "Fotografer IBB",
    alt: "Pemandangan Bangli",
    caption: "Suba di pagi hari",
    sourceNote: "Dokumentasi redaksi",
  };

  it("accepts inert text and http(s) references in metadata", () => {
    expect(isSafePlainText("Teks biasa dengan tanda hubung - 2026")).toBe(true);
    expect(isSafePlainText("Sumber: https://bangli.go.id/foto")).toBe(true);
    expect(mediaReferenceSchema.safeParse(validMedia).success).toBe(true);
    expect(taxonomyTermNameSchema.safeParse("Pariwisata").success).toBe(true);
    expect(taxonomyAliasSchema.safeParse("Wisata Alam").success).toBe(true);
  });

  it("rejects markup and unsafe URL schemes in media fields", () => {
    for (const field of [
      "license",
      "credit",
      "alt",
      "caption",
      "sourceNote",
    ] as const) {
      expect(
        mediaReferenceSchema.safeParse({
          ...validMedia,
          [field]: "<script>alert(1)</script>",
        }).success,
      ).toBe(false);
      expect(
        mediaReferenceSchema.safeParse({
          ...validMedia,
          [field]: "javascript:alert(1)",
        }).success,
      ).toBe(false);
      expect(
        mediaReferenceSchema.safeParse({
          ...validMedia,
          [field]: "data:image/svg+xml;base64,AAAA",
        }).success,
      ).toBe(false);
    }
  });

  it("rejects markup/unsafe URLs in term names, slugs and aliases", () => {
    expect(taxonomyTermNameSchema.safeParse("<b>Bangli</b>").success).toBe(
      false,
    );
    expect(taxonomyTermNameSchema.safeParse("file:///etc/passwd").success).toBe(
      false,
    );
    expect(taxonomyAliasSchema.safeParse("javascript:alert(1)").success).toBe(
      false,
    );
  });
});
