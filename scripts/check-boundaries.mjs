import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

function isInside(basePath, candidatePath) {
  const relativePath = path.relative(basePath, candidatePath);
  return (
    relativePath === "" ||
    (!relativePath.startsWith(`..${path.sep}`) &&
      relativePath !== ".." &&
      !path.isAbsolute(relativePath))
  );
}

function isPrivilegedPackage(specifier) {
  return ["@ibb/auth", "@ibb/db", "@ibb/cms"].some(
    (name) => specifier === name || specifier.startsWith(`${name}/`),
  );
}

function isPrivilegedPackagePath(candidatePath) {
  const segments = path.resolve(candidatePath).split(path.sep);
  return segments.some(
    (segment, index) =>
      segment === "node_modules" &&
      segments[index + 1] === "@ibb" &&
      ["auth", "db", "cms"].includes(segments[index + 2]),
  );
}

function readModuleSpecifiers(sourceFile) {
  const found = [];
  const nonStaticModuleAccess = "<non-literal-module-specifier>";
  const addString = (node, rejectNonLiteral = false) => {
    if (node && ts.isStringLiteralLike(node)) found.push(node.text);
    else if (rejectNonLiteral) found.push(nonStaticModuleAccess);
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      addString(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      addString(node.moduleReference.expression, true);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1
    ) {
      addString(node.arguments[0], true);
    } else if (
      ts.isIdentifier(node) &&
      ["eval", "Function", "require"].includes(node.text)
    ) {
      found.push(nonStaticModuleAccess);
    } else if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "getBuiltinModule"
    ) {
      found.push(nonStaticModuleAccess);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return [...new Set(found)];
}

export function inspectPortalFile(filePath, sourceText, workspaceRoot) {
  const scriptKind =
    filePath.endsWith(".tsx") || filePath.endsWith(".jsx")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const cmsRoot = path.join(workspaceRoot, "apps", "cms");
  const privilegedRoot = [
    path.join(workspaceRoot, "packages", "auth"),
    path.join(workspaceRoot, "packages", "db"),
  ];

  return readModuleSpecifiers(sourceFile).filter((specifier) => {
    if (specifier === "<non-literal-module-specifier>") return true;
    if (specifier === "module" || specifier === "node:module") return true;
    if (isPrivilegedPackage(specifier)) return true;
    const resolved = specifier.startsWith("@/")
      ? path.resolve(workspaceRoot, "apps", "portal", "src", specifier.slice(2))
      : specifier.startsWith(".")
        ? path.resolve(path.dirname(filePath), specifier)
        : undefined;
    if (!resolved) return false;

    return (
      isInside(cmsRoot, resolved) ||
      privilegedRoot.some((root) => isInside(root, resolved)) ||
      isPrivilegedPackagePath(resolved)
    );
  });
}

export function inspectPortalManifest(manifest) {
  const declaredPackages = [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
    ...(manifest.bundledDependencies ?? manifest.bundleDependencies ?? []),
  ];
  return declaredPackages.filter(isPrivilegedPackage);
}

function sourceFiles(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      if ([".next", "coverage", "dist", "node_modules"].includes(entry.name)) {
        return [];
      }
      return sourceFiles(entryPath);
    }
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [entryPath] : [];
  });
}

export function checkWorkspace(workspaceRoot) {
  const errors = [];
  const portalRoot = path.join(workspaceRoot, "apps", "portal");
  const portalManifest = JSON.parse(
    readFileSync(path.join(portalRoot, "package.json"), "utf8"),
  );

  for (const name of inspectPortalManifest(portalManifest)) {
    errors.push(
      `apps/portal/package.json declares forbidden dependency ${name}`,
    );
  }

  for (const filePath of sourceFiles(portalRoot)) {
    const sourceText = readFileSync(filePath, "utf8");
    for (const specifier of inspectPortalFile(
      filePath,
      sourceText,
      workspaceRoot,
    )) {
      const relativeFile = path.relative(workspaceRoot, filePath);
      errors.push(`${relativeFile} imports privileged module ${specifier}`);
    }
  }

  return errors;
}

const executedPath = process.argv[1]
  ? path.resolve(process.argv[1])
  : undefined;
if (executedPath === fileURLToPath(import.meta.url)) {
  const workspaceRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const errors = checkWorkspace(workspaceRoot);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("Portal package boundary checks passed.");
  }
}
