import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const sourceExtensions = new Set([".ts", ".tsx", ".js", ".mjs", ".jsx"]);
const forbiddenImports = [
  /^@ibb\/(?:auth|db|cms|worker)(?:\/|$)/,
  /(?:^|\/)apps\/(?:portal|cms|worker)(?:\/|$)/,
  /(?:^|\/)packages\/(?:auth|db)(?:\/|$)/,
];
const forbiddenCalls =
  /\b(?:fetch|WebSocket|XMLHttpRequest|EventSource|sendBeacon)\s*\(/;

function filesUnder(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith(".") || entry.name === "node_modules") return [];
    const absolute = path.join(folder, entry.name);
    return entry.isDirectory()
      ? filesUnder(absolute)
      : sourceExtensions.has(path.extname(entry.name))
        ? [absolute]
        : [];
  });
}

export function inspectDemoSource(
  filename,
  text,
  workspaceRoot,
  production = false,
) {
  const errors = [];
  const source = ts.createSourceFile(
    filename,
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const inspect = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const specifier = node.moduleSpecifier.text;
      const resolved = specifier.startsWith(".")
        ? path.resolve(path.dirname(filename), specifier)
        : specifier;
      if (
        production &&
        (specifier.includes("@ibb/demo") ||
          resolved.includes(path.join(workspaceRoot, "apps", "demo")))
      )
        errors.push(`production app imports demo: ${specifier}`);
      if (
        !production &&
        forbiddenImports.some(
          (pattern) => pattern.test(specifier) || pattern.test(resolved),
        )
      )
        errors.push(`demo imports privileged module: ${specifier}`);
    }
    if (!production && ts.isCallExpression(node)) {
      const call = node.expression.getText(source);
      if (forbiddenCalls.test(`${call}(`))
        errors.push(`demo attempts external network call: ${call}`);
      if (call === "require" || call === "import")
        errors.push(`demo uses dynamic loader: ${call}`);
    }
    if (!production && ts.isNewExpression(node)) {
      const constructor = node.expression.getText(source);
      if (["WebSocket", "XMLHttpRequest", "EventSource"].includes(constructor))
        errors.push(
          `demo attempts external network connection: ${constructor}`,
        );
    }
    ts.forEachChild(node, inspect);
  };
  inspect(source);
  return errors;
}

export function checkDemoIsolation(workspaceRoot) {
  const errors = [];
  const manifest = JSON.parse(
    readFileSync(path.join(workspaceRoot, "apps/demo/package.json"), "utf8"),
  );
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    if (!["next", "react", "react-dom"].includes(name))
      errors.push(`demo manifest depends on unexpected package: ${name}`);
  }
  const demoRoot = path.join(workspaceRoot, "apps/demo/src");
  for (const file of filesUnder(demoRoot)) {
    for (const error of inspectDemoSource(
      file,
      readFileSync(file, "utf8"),
      workspaceRoot,
    ))
      errors.push(`${path.relative(workspaceRoot, file)}: ${error}`);
  }
  for (const app of ["portal", "cms", "worker"]) {
    const root = path.join(workspaceRoot, "apps", app);
    const appManifest = readFileSync(path.join(root, "package.json"), "utf8");
    if (appManifest.includes("@ibb/demo"))
      errors.push(`apps/${app}/package.json depends on demo`);
    for (const file of filesUnder(path.join(root, "src"))) {
      for (const error of inspectDemoSource(
        file,
        readFileSync(file, "utf8"),
        workspaceRoot,
        true,
      ))
        errors.push(`${path.relative(workspaceRoot, file)}: ${error}`);
    }
  }
  return errors;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename)
) {
  const errors = checkDemoIsolation(path.resolve(import.meta.dirname, ".."));
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else console.log("Demo isolation checks passed.");
}
