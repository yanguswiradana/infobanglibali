import { readFileSync, writeFileSync } from "node:fs";

const file = "tests/m07-breaking.test.ts";
let text = readFileSync(file, "utf8");
const oldText = `    const mediaManifest = bindings.map((entry, index) => ({
      asset: entry.assetId,
      version: 1,
      variant: entry.variantId,
      checksum: entry.checksum,
      license: 'CC BY 4.0',
      credit: 'Foto sintetis',
      alt: 'Gambar uji ' + (index + 1),
    }));`;
const newText = `    const ordered = [...bindings]
      .map((entry, index) => ({ entry, alt: 'Gambar uji ' + (index + 1) }))
      .sort((left, right) =>
        left.entry.assetId < right.entry.assetId
          ? -1
          : left.entry.assetId > right.entry.assetId
            ? 1
            : left.entry.variantId < right.entry.variantId
              ? -1
              : left.entry.variantId > right.entry.variantId
                ? 1
                : 0,
      );
    const mediaManifest = ordered.map(({ entry, alt }) => ({
      asset: entry.assetId,
      version: 1,
      variant: entry.variantId,
      checksum: entry.checksum,
      license: 'CC BY 4.0',
      credit: 'Foto sintetis',
      alt,
    }));`;
if (!text.includes(oldText)) throw new Error("anchor missing");
text = text.replace(oldText, newText);
writeFileSync(file, text);
console.log("manifest sort patched");
