import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import path, { extname, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertAuthorizedScopeCommand,
  selectLocalEnvironment,
} from "./local-env-scope.mjs";

const batchSuffix = /\.(cmd|bat)$/i;
const defaultWindowsPathExtensions = [".COM", ".EXE", ".BAT", ".CMD"];

// Quote one argument so CommandLineToArgvW reproduces it unchanged: wrap when
// it contains whitespace or quotes, escape embedded quotes with backslashes,
// and double backslash runs that precede a quote or the closing quote.
export function quoteWindowsArgument(argument) {
  if (argument === "") return '""';
  if (!/[\s"]/.test(argument)) return argument;
  let quoted = '"';
  let backslashes = 0;
  for (const character of argument) {
    if (character === "\\") {
      backslashes += 1;
      continue;
    }
    if (character === '"') {
      quoted += `${"\\".repeat(backslashes * 2 + 1)}"`;
      backslashes = 0;
      continue;
    }
    quoted += "\\".repeat(backslashes) + character;
    backslashes = 0;
  }
  return `${quoted}${"\\".repeat(backslashes * 2)}"`;
}

function isBatchCommand(command) {
  return batchSuffix.test(command);
}

function hasExtension(command) {
  return extname(command).length > 0;
}

function resolveCommandOnPath(command, environment, cwd, fileExists, pathImpl) {
  const pathValue = environment.PATH ?? environment.Path ?? "";
  const extensions = (
    environment.PATHEXT ?? defaultWindowsPathExtensions.join(";")
  )
    .split(";")
    .map((extension) => extension.trim())
    .filter((extension) => extension.length > 0);

  const candidatesFor = (directory) => {
    const base = pathImpl.isAbsolute(command)
      ? command
      : pathImpl.join(directory, command);
    return extensions.map((extension) => `${base}${extension}`);
  };

  if (
    command.includes("/") ||
    command.includes("\\") ||
    pathImpl.isAbsolute(command)
  ) {
    const [candidate] = candidatesFor(cwd);
    return candidate && fileExists(candidate) ? candidate : undefined;
  }

  for (const directory of pathValue.split(pathImpl.delimiter)) {
    if (directory.length === 0) continue;
    for (const candidate of candidatesFor(directory)) {
      if (fileExists(candidate)) return candidate;
    }
  }
  return undefined;
}

function batchSpawnPlan(target, args, environment) {
  const commandLine = [
    quoteWindowsArgument(target),
    ...args.map(quoteWindowsArgument),
  ].join(" ");
  return {
    file: environment.ComSpec ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${commandLine}"`],
    windowsVerbatimArguments: true,
    shell: false,
  };
}

// Decide how to spawn without altering the command or its arguments. POSIX
// keeps a direct, unquoted spawn. Windows routes batch shims through cmd.exe
// because CreateProcess cannot execute .cmd/.bat files directly.
export function resolveSpawnPlan(
  command,
  args,
  {
    platform = process.platform,
    environment = process.env,
    cwd = process.cwd(),
    fileExists = existsSync,
  } = {},
) {
  if (platform !== "win32") {
    return {
      file: command,
      args,
      windowsVerbatimArguments: false,
      shell: false,
    };
  }

  if (isBatchCommand(command))
    return batchSpawnPlan(command, args, environment);

  if (!hasExtension(command)) {
    const pathImpl = platform === "win32" ? win32 : path;
    const resolved = resolveCommandOnPath(
      command,
      environment,
      cwd,
      fileExists,
      pathImpl,
    );
    if (resolved && isBatchCommand(resolved)) {
      return batchSpawnPlan(resolved, args, environment);
    }
  }

  return {
    file: command,
    args,
    windowsVerbatimArguments: false,
    shell: false,
  };
}

function main() {
  const envText = readFileSync(resolve(".env.local"), "utf8");
  const localEnvironment = Object.fromEntries(
    envText
      .split(/\r?\n/)
      .filter((line) => line.length > 0 && !line.startsWith("#"))
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
  const [scope, command, ...args] = process.argv.slice(2);
  if (!scope || !command)
    throw new Error("Pass a credential scope and command.");
  assertAuthorizedScopeCommand(scope, command, args);

  const plan = resolveSpawnPlan(command, args);
  const child = spawn(plan.file, plan.args, {
    env: selectLocalEnvironment(scope, process.env, localEnvironment),
    stdio: "inherit",
    shell: false,
    windowsVerbatimArguments: plan.windowsVerbatimArguments,
  });
  child.on("error", (error) => {
    console.error(`Could not start ${command}: ${error.message}`);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
}

const invokedDirectly =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) main();
