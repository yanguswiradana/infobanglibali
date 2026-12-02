import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const child = spawn(
  "docker",
  ["compose", "--env-file", ".env.local", ...args],
  {
    stdio: "inherit",
    shell: false,
  },
);
child.on("error", (error) => {
  console.error(`Could not start Docker Compose: ${error.message}`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
