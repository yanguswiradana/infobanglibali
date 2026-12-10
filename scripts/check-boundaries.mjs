import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const restrictedRuntimeNames = [
  "module",
  "process",
  "Object",
  "global",
  "globalThis",
  "self",
  "window",
  "frames",
  "top",
  "parent",
  "valueOf",
  "getOwnPropertyDescriptor",
  "getOwnPropertyDescriptors",
  "getOwnPropertyNames",
  "getOwnPropertySymbols",
  "getPrototypeOf",
  "setPrototypeOf",
  "defineProperty",
  "defineProperties",
  "__lookupGetter__",
  "__lookupSetter__",
  "__defineGetter__",
  "__defineSetter__",
  "getBuiltinModule",
  "require",
  "constructor",
  "eval",
  "Function",
  "Reflect",
];
const restrictedBuiltinNames = new Set([
  "module",
  "process",
  "vm",
  "child_process",
  "worker_threads",
  "inspector",
  "repl",
  "cluster",
]);

function isRestrictedModuleSpecifier(specifier) {
  if (/^(data|file|https?):/i.test(specifier)) return true;
  for (const name of restrictedBuiltinNames) {
    if (
      specifier === name ||
      specifier === `node:${name}` ||
      specifier.startsWith(`node:${name}/`)
    ) {
      return true;
    }
  }
  return false;
}

// Human-readable messages are reported with POSIX separators so that output is
// identical across platforms. Detection logic must use the native path helpers.
export function toPortablePath(value) {
  return value.split(path.sep).join("/");
}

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

function staticStringValue(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const left = staticStringValue(node.left);
    const right = staticStringValue(node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  return undefined;
}

function isRestrictedBindingName(node) {
  if (ts.isIdentifier(node)) {
    return restrictedRuntimeNames.includes(node.text);
  }
  if (ts.isStringLiteralLike(node)) {
    return restrictedRuntimeNames.includes(node.text);
  }
  if (ts.isComputedPropertyName(node)) {
    const value = staticStringValue(node.expression);
    return value === undefined || restrictedRuntimeNames.includes(value);
  }
  return false;
}

function isAllowedGlobalObjectProperty(node) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    return !restrictedRuntimeNames.includes(parent.name.text);
  }
  if (ts.isElementAccessExpression(parent) && parent.expression === node) {
    const propertyName = staticStringValue(parent.argumentExpression);
    return (
      propertyName !== undefined &&
      !restrictedRuntimeNames.includes(propertyName)
    );
  }
  return false;
}

function isAllowedObjectReference(node) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    return (
      !restrictedRuntimeNames.includes(parent.name.text) &&
      !["__proto__", "prototype"].includes(parent.name.text)
    );
  }
  if (ts.isElementAccessExpression(parent) && parent.expression === node) {
    const propertyName = staticStringValue(parent.argumentExpression);
    return (
      propertyName !== undefined &&
      !restrictedRuntimeNames.includes(propertyName) &&
      !["__proto__", "prototype"].includes(propertyName)
    );
  }
  return (
    (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
    parent.expression === node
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
      node.text === "process" &&
      !(
        ts.isPropertyAccessExpression(node.parent) &&
        node.parent.expression === node &&
        node.parent.name.text === "env"
      )
    ) {
      found.push(nonStaticModuleAccess);
    } else if (
      ts.isIdentifier(node) &&
      ["global", "globalThis", "self", "window"].includes(node.text) &&
      !isAllowedGlobalObjectProperty(node)
    ) {
      found.push(nonStaticModuleAccess);
    } else if (
      ts.isIdentifier(node) &&
      node.text === "Object" &&
      !isAllowedObjectReference(node)
    ) {
      found.push(nonStaticModuleAccess);
    } else if (
      ts.isIdentifier(node) &&
      node.text !== "process" &&
      !["global", "globalThis", "self", "window"].includes(node.text) &&
      node.text !== "Object" &&
      restrictedRuntimeNames.includes(node.text)
    ) {
      found.push(nonStaticModuleAccess);
    } else if (
      ts.isBindingElement(node) &&
      node.propertyName &&
      isRestrictedBindingName(node.propertyName)
    ) {
      found.push(nonStaticModuleAccess);
    } else if (
      ts.isPropertyAccessExpression(node) &&
      restrictedRuntimeNames.includes(node.name.text)
    ) {
      found.push(nonStaticModuleAccess);
    } else if (
      ts.isElementAccessExpression(node) &&
      node.argumentExpression &&
      restrictedRuntimeNames.includes(
        staticStringValue(node.argumentExpression),
      )
    ) {
      found.push(nonStaticModuleAccess);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return [...new Set(found)];
}

export function inspectPortalFile(
  filePath,
  sourceText,
  workspaceRoot,
  sourceRoot = path.join(workspaceRoot, "apps", "portal"),
) {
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
    if (isRestrictedModuleSpecifier(specifier)) return true;
    if (isPrivilegedPackage(specifier)) return true;
    const resolved = specifier.startsWith("@/")
      ? path.resolve(sourceRoot, "src", specifier.slice(2))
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
  const dependencySets = [
    manifest.dependencies,
    manifest.devDependencies,
    manifest.optionalDependencies,
    manifest.peerDependencies,
  ];
  const forbidden = [];
  for (const dependencies of dependencySets) {
    for (const [name, version] of Object.entries(dependencies ?? {})) {
      if (isPrivilegedPackage(name)) forbidden.push(name);
      const alias =
        /^(?:npm:|workspace:)(@ibb\/(?:auth|db|cms))(?:@|\/|$)/.exec(version);
      if (alias) forbidden.push(`${name} aliases ${alias[1]}`);
    }
  }
  return [
    ...forbidden,
    ...(
      manifest.bundledDependencies ??
      manifest.bundleDependencies ??
      []
    ).filter(isPrivilegedPackage),
  ];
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
  const packagesRoot = path.join(workspaceRoot, "packages");
  const workspacePackages = new Map(
    readdirSync(packagesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const root = path.join(packagesRoot, entry.name);
        const manifest = JSON.parse(
          readFileSync(path.join(root, "package.json"), "utf8"),
        );
        return [manifest.name, root];
      }),
  );
  const pending = [portalRoot];
  const visited = new Set();
  const enqueue = (root) => {
    if (root && !visited.has(root) && !pending.includes(root))
      pending.push(root);
  };

  while (pending.length > 0) {
    const root = pending.shift();
    if (visited.has(root)) continue;
    visited.add(root);
    const manifest = JSON.parse(
      readFileSync(path.join(root, "package.json"), "utf8"),
    );
    const relativeRoot = toPortablePath(path.relative(workspaceRoot, root));
    for (const name of inspectPortalManifest(manifest)) {
      errors.push(
        `${relativeRoot}/package.json declares forbidden dependency ${name}`,
      );
    }
    const dependencies = [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.optionalDependencies,
      manifest.peerDependencies,
    ];
    for (const dependencySet of dependencies) {
      for (const [name, version] of Object.entries(dependencySet ?? {})) {
        const alias = /^(?:npm:|workspace:)(@ibb\/[^@/]+)(?:@|\/|$)/.exec(
          version,
        );
        enqueue(workspacePackages.get(alias?.[1] ?? name));
      }
    }

    for (const filePath of sourceFiles(root)) {
      const sourceText = readFileSync(filePath, "utf8");
      const relativeFile = toPortablePath(
        path.relative(workspaceRoot, filePath),
      );
      for (const specifier of inspectPortalFile(
        filePath,
        sourceText,
        workspaceRoot,
        root,
      )) {
        errors.push(`${relativeFile} imports privileged module ${specifier}`);
      }
      const sourceFile = ts.createSourceFile(
        filePath,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
      );
      for (const specifier of readModuleSpecifiers(sourceFile)) {
        if (specifier.startsWith("@ibb/")) {
          enqueue(
            workspacePackages.get(specifier.split("/").slice(0, 2).join("/")),
          );
        } else if (specifier.startsWith(".") || specifier.startsWith("@/")) {
          const resolved = specifier.startsWith("@/")
            ? path.resolve(root, "src", specifier.slice(2))
            : path.resolve(path.dirname(filePath), specifier);
          for (const packageRoot of workspacePackages.values()) {
            if (isInside(packageRoot, resolved)) enqueue(packageRoot);
          }
        }
      }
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
