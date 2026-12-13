import { readFileSync, writeFileSync } from "node:fs";

const file = "tests/m07-public-delivery.test.ts";
let text = readFileSync(file, "utf8");
function sub(oldText, newText) {
  if (!text.includes(oldText)) throw new Error("anchor missing: " + JSON.stringify(oldText.slice(0, 80)));
  text = text.replace(oldText, newText);
}

// 1. Drop publishedAt from the builder input (digest no longer covers transport time).
sub(
  "    embargoAt: null,\n    publishedAt,\n    media: [",
  "    embargoAt: null,\n    media: [",
);
// 2. Fixture published_media rows bypass the guard trigger (projection_owner
//    owns the table; the guard needs live private_core reads the fixture role
//    lacks here). Integrity of the guard itself is covered by the service path.
sub(
  "  await cmsPool.query(\n    `INSERT INTO public_read.published_media",
  "  await withProjectionOwner(async (client) => {\n    await client.query(`ALTER TABLE public_read.published_media DISABLE TRIGGER USER`);\n    try {\n      await client.query(\n        `INSERT INTO public_read.published_media",
);
sub(
  "    [core.articleId, core.assetId, variantId, checksum],\n  );\n\n  return {",
  "    [core.articleId, core.assetId, variantId, checksum],\n      );\n    } finally {\n      await client.query(`ALTER TABLE public_read.published_media ENABLE TRIGGER USER`);\n    }\n  });\n\n  return {",
);
writeFileSync(file, text);
console.log("patched ok");
