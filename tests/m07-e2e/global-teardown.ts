import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const runtimeFile = path.join(repoRoot, ".e2e/m07-runtime.json");

interface Runtime {
  containers?: { postgres?: string; s3mock?: string };
  pids?: number[];
}

function readRuntime(): Runtime {
  try {
    return JSON.parse(readFileSync(runtimeFile, "utf8")) as Runtime;
  } catch {
    return {};
  }
}

export default async function globalTeardown(): Promise<void> {
  if (!existsSync(runtimeFile)) return;
  const runtime = readRuntime();

  for (const pid of runtime.pids ?? []) {
    try {
      if (process.platform === "win32") {
        await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          windowsHide: true,
        });
      } else {
        process.kill(pid);
      }
    } catch {
      // already gone
    }
  }

  const containers = [
    runtime.containers?.postgres,
    runtime.containers?.s3mock,
  ].filter((name): name is string => typeof name === "string");
  if (runtime.containers?.postgres) {
    try {
      const { stdout, stderr } = await execFileAsync(
        "docker",
        ["logs", runtime.containers.postgres],
        { windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      );
      writeFileSync(
        path.join(repoRoot, ".e2e/m07-postgres.log"),
        `${stdout}\n${stderr}`,
        "utf8",
      );
    } catch {
      // best effort diagnostics
    }
  }
  if (containers.length > 0) {
    try {
      await execFileAsync("docker", ["rm", "-f", ...containers], {
        windowsHide: true,
      });
    } catch {
      // already gone
    }
  }

  rmSync(runtimeFile, { force: true });
}
