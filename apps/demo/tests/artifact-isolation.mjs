import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { URL, fileURLToPath } from "node:url";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const workspaceRoot = path.resolve(appRoot, "../..");
const buildRoot = path.join(appRoot, ".next");

function filesUnder(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(folder, entry.name);
    return entry.isDirectory() ? filesUnder(absolute) : [absolute];
  });
}

function inside(file, folder) {
  const relative = path.relative(folder, file);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

const traceFiles = filesUnder(buildRoot).filter((file) =>
  file.endsWith(".nft.json"),
);
assert.ok(traceFiles.length > 0, "production build traces are required");
let references = 0;
for (const trace of traceFiles) {
  const files = JSON.parse(readFileSync(trace, "utf8")).files;
  assert.ok(Array.isArray(files), `${trace} has no file list`);
  for (const file of files) {
    const absolute = path.resolve(path.dirname(trace), file);
    assert.ok(
      inside(absolute, appRoot) ||
        inside(absolute, path.join(workspaceRoot, "node_modules")),
      `unexpected workspace file in server trace: ${absolute}`,
    );
    assert.ok(
      !/(?:^|\/)(?:\.env[^/]*|[^/]*credentials[^/]*|[^/]*secrets[^/]*)$/i.test(
        absolute,
      ),
      `environment or credential file in server trace: ${absolute}`,
    );
    references += 1;
  }
}

const serverFiles = filesUnder(path.join(buildRoot, "server")).filter((file) =>
  /\.(?:js|mjs)$/.test(file),
);
const forbidden = [
  "@ibb/auth",
  "@ibb/db",
  "packages/auth",
  "packages/db",
  "apps/cms",
  "apps/worker",
  "DATABASE_URL",
  "POSTGRES_PASSWORD",
  "AUTH_SECRET",
  "R2_ACCESS_KEY",
];
for (const file of serverFiles) {
  const source = readFileSync(file, "utf8");
  for (const marker of forbidden)
    assert.ok(
      !source.includes(marker),
      `server output contains ${marker}: ${file}`,
    );
}

const publicFiles = filesUnder(path.join(appRoot, "public"))
  .map((file) =>
    path.relative(path.join(appRoot, "public"), file).split(path.sep).join("/"),
  )
  .sort();
assert.deepEqual(publicFiles, [
  "favicon.ico",
  "fonts/Montserrat-OFL.txt",
  "fonts/Montserrat.ttf",
  "fonts/OpenSans-OFL.txt",
  "fonts/OpenSans.ttf",
  "illustrations/bangli.svg",
  "illustrations/kintamani.svg",
  "illustrations/susut.svg",
  "logo-demo.png",
]);

console.log(
  `Demo artifact isolation passed: ${traceFiles.length} traces, ${references} references, ${publicFiles.length} approved public assets.`,
);
