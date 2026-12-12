import { describe, expect, it } from "vitest";
import {
  MEDIA_STATES,
  buildAttribution,
  buildMediaListParams,
  isMediaState,
  isRowEditable,
  mediaCapabilities,
  mediaScopesForRole,
  previewAvailability,
  validateUploadFile,
} from "../apps/cms/src/app/(workspace)/media/media-support";

describe("status media MED-05", () => {
  it("mencakup delapan status kontrak", () => {
    expect(MEDIA_STATES).toEqual([
      "pending",
      "quarantined",
      "scanning",
      "processing",
      "ready",
      "rejected",
      "failed",
      "archived",
    ]);
  });

  it("memvalidasi status yang dikenal", () => {
    expect(isMediaState("quarantined")).toBe(true);
    expect(isMediaState("published")).toBe(false);
    expect(isMediaState(null)).toBe(false);
  });

  it("hanya mengizinkan pratinjau untuk turunan aman (ready)", () => {
    expect(previewAvailability("ready").allowed).toBe(true);
    for (const state of [
      "pending",
      "quarantined",
      "scanning",
      "processing",
    ] as const) {
      const result = previewAvailability(state);
      expect(result.allowed).toBe(false);
      expect(result.reason ?? "").toMatch(/karantina|sanitasi/i);
    }
    expect(previewAvailability("rejected").allowed).toBe(false);
    expect(previewAvailability("failed").allowed).toBe(false);
    expect(previewAvailability("archived").allowed).toBe(false);
  });
});

describe("hak peran MED-05", () => {
  it("owner hanya-baca penuh", () => {
    const caps = mediaCapabilities("owner");
    expect(caps).toEqual({
      canUpload: false,
      canEdit: false,
      canArchive: false,
      canView: true,
      readOnly: true,
    });
  });

  it("admin mengelola dan mengarsipkan sesuai kebijakan", () => {
    const caps = mediaCapabilities("admin");
    expect(caps.canUpload).toBe(true);
    expect(caps.canEdit).toBe(true);
    expect(caps.canArchive).toBe(true);
    expect(caps.readOnly).toBe(false);
  });

  it("staf tanpa arsip; cakupan milik/ditugaskan saja", () => {
    const caps = mediaCapabilities("staff");
    expect(caps.canArchive).toBe(false);
    expect(caps.canUpload).toBe(true);
    expect(caps.canEdit).toBe(true);
    expect(mediaScopesForRole("staff")).toEqual(["own", "assigned"]);
  });

  it("kecocokan meja saja tidak cukup bagi staf", () => {
    const denied = isRowEditable("staff", "user-1", {
      ownerUserId: "user-2",
      deskScopeKey: "desk:berita",
    });
    expect(denied.editable).toBe(false);
    expect(
      isRowEditable("staff", "user-1", { ownerUserId: "user-1" }).editable,
    ).toBe(true);
    expect(
      isRowEditable("staff", "user-1", {
        ownerUserId: "user-2",
        deskScopeKey: "desk:berita",
      }).reason ?? "",
    ).toMatch(/milik Anda/);
    expect(
      isRowEditable("admin", "user-9", { ownerUserId: "user-2" }).editable,
    ).toBe(true);
    expect(
      isRowEditable("owner", "user-9", { ownerUserId: "user-9" }).editable,
    ).toBe(false);
  });
});

describe("validasi unggah MED-05", () => {
  it("menolak SVG eksplisit", () => {
    expect(
      validateUploadFile({
        name: "logo.svg",
        size: 1024,
        type: "image/svg+xml",
      }),
    ).toEqual({ ok: false, reason: expect.stringMatching(/SVG/i) });
    expect(
      validateUploadFile({ name: "foto.svg", size: 1024, type: "image/png" })
        .ok,
    ).toBe(false);
  });

  it("menerima jenis yang diizinkan dalam batas", () => {
    for (const type of ["image/jpeg", "image/png", "image/webp", "image/gif"]) {
      expect(
        validateUploadFile({ name: "foto.jpg", size: 1024, type }),
      ).toEqual({ ok: true, reason: null });
    }
  });

  it("menolak jenis asing dan berkas raksasa", () => {
    expect(
      validateUploadFile({ name: "vid.mp4", size: 1024, type: "video/mp4" }).ok,
    ).toBe(false);
    expect(
      validateUploadFile({
        name: "besar.jpg",
        size: 26 * 1024 * 1024,
        type: "image/jpeg",
      }).ok,
    ).toBe(false);
  });
});

describe("atribusi aman-disalin MED-05", () => {
  it("tidak pernah memuat URL", () => {
    const text = buildAttribution({
      credit: "Made Wirawan",
      license: "CC-BY 4.0",
      caption: "Upacara di Bangli",
    });
    expect(text).toContain("Made Wirawan");
    expect(text).toContain("CC-BY 4.0");
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toMatch(/\/api\/v1\//);
  });

  it("tetap bermakna saat kredit/lisensi kosong", () => {
    const text = buildAttribution({ credit: "", license: null });
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toMatch(/https?:\/\//);
  });
});

describe("kueri daftar terbatas MED-05", () => {
  it("membangun parameter skema strict Jalur A", () => {
    const query = buildMediaListParams({
      state: "ready",
      kind: "image",
      deskScopeKey: "desk:berita",
      limit: 20,
    });
    expect(query).toContain("state=ready");
    expect(query).toContain("kind=image");
    expect(query).toContain("deskScopeKey=desk%3Aberita");
    expect(query).not.toContain("scope=");
    expect(query).not.toContain("q=");
  });

  it("membatasi jumlah dan menghilangkan saringan 'semua'", () => {
    const query = buildMediaListParams({
      state: "all",
      kind: "all",
      limit: 500,
    });
    expect(query).toContain("limit=50");
    expect(query).not.toContain("state=");
    expect(query).not.toContain("kind=");
  });
});
