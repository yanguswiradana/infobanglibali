import { readFileSync, writeFileSync } from "node:fs";

const file = "tests/m07-breaking.test.ts";
let text = readFileSync(file, "utf8");
function sub(oldT, newT) {
  if (!text.includes(oldT)) throw new Error("anchor missing: " + JSON.stringify(oldT.slice(0, 60)));
  text = text.replace(oldT, newT);
}
sub(
  "      bindings.push({ assetId, variantId, checksum: variantChecksum });",
  "      bindings.push({ assetId, variantId, checksum: variantChecksum, n });",
);
sub(
  "    const mediaManifest = bindings.map((entry, index) => ({\n      asset: entry.assetId,\n      version: 1,\n      variant: entry.variantId,\n      checksum: entry.checksum,\n      license: 'CC BY 4.0',\n      credit: 'Foto sintetis',\n      alt: 'Gambar uji ' + (index + 1),\n    }));",
  "    const mediaManifest = [...bindings]\n      .sort((left, right) =>\n        left.assetId < right.assetId\n          ? -1\n          : left.assetId > right.assetId\n            ? 1\n            : left.variantId < right.variantId\n              ? -1\n              : left.variantId > right.variantId\n                ? 1\n                : 0,\n      )\n      .map((entry) => ({\n        asset: entry.assetId,\n        version: 1,\n        variant: entry.variantId,\n        checksum: entry.checksum,\n        license: 'CC BY 4.0',\n        credit: 'Foto sintetis',\n        alt: 'Gambar uji ' + entry.n,\n      }));",
);
writeFileSync(file, text);
console.log("patched");
