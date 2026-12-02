import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import {
  assertAuthorizedScopeCommand,
  selectLocalEnvironment,
} from "./local-env-scope.mjs";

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
if (!scope || !command) throw new Error("Pass a credential scope and command.");
assertAuthorizedScopeCommand(scope, command, args);

const child = spawn(command, args, {
  env: selectLocalEnvironment(scope, process.env, localEnvironment),
  stdio: "inherit",
  shell: false,
});
child.on("error", (error) => {
  console.error(`Could not start ${command}: ${error.message}`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
