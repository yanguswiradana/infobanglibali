import { describe, expect, it } from "vitest";
import {
  formatSisaWaktu,
  isInternalPath,
  remainingSeconds,
  validateManualPicks,
  validateNavigationPath,
  validateQuerySpec,
  validateSectionKey,
  validateSectionTitle,
} from "../apps/cms/src/lib/m07-sections";

describe("jalur internal navigasi (M07, tanpa ://)", () => {
  it("menerima jalur internal sederhana", () => {
    expect(isInternalPath("/kabar-bangli")).toBe(true);
    expect(validateNavigationPath("/kabar-bangli")).toBeNull();
  });

  it("menolak tautan luar walau diawali garis miring", () => {
    expect(isInternalPath("/https://luar.example")).toBe(false);
    expect(validateNavigationPath("https://luar.example/x")).toMatch(
      /garis miring/,
    );
    expect(validateNavigationPath("/jalan://palsu")).toMatch(/luar/);
  });

  it("menolak jalur tanpa awalan /", () => {
    expect(validateNavigationPath("kabar-bangli")).toMatch(/garis miring/);
    expect(isInternalPath("kabar-bangli")).toBe(false);
  });
});

describe("registri bagian (kunci, judul, kueri, pilihan)", () => {
  it("memvalidasi kunci huruf kecil", () => {
    expect(validateSectionKey("sorotan-bangli")).toBeNull();
    expect(validateSectionKey("Sorotan Bangli")).not.toBeNull();
    expect(validateSectionKey("ab")).not.toBeNull();
  });

  it("memvalidasi judul wajib isi", () => {
    expect(validateSectionTitle("Sorotan Bangli")).toBeNull();
    expect(validateSectionTitle("  ")).not.toBeNull();
  });

  it("membatasi kueri dan pilihan manual", () => {
    expect(validateQuerySpec({ limit: 0 })).toHaveLength(1);
    expect(validateQuerySpec({ limit: 10 })).toEqual([]);
    expect(validateManualPicks(["a", "a"])).toMatch(/ganda/);
    expect(
      validateManualPicks(Array.from({ length: 21 }, (_, i) => `id-${i}`)),
    ).toMatch(/20/);
  });
});

describe("hitung mundur pratinjau (≤15 menit)", () => {
  it("menghitung sisa detik dari kedaluwarsa", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const expires = new Date(now + 5 * 60 * 1000).toISOString();
    expect(remainingSeconds(expires, now)).toBe(300);
    expect(formatSisaWaktu(300)).toMatch(/mnt/);
    expect(formatSisaWaktu(20)).toMatch(/detik/);
    expect(remainingSeconds(new Date(now - 1000).toISOString(), now)).toBe(0);
  });
});
