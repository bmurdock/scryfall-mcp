import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

it("starts the HTTP entrypoint when its main path contains spaces", async () => {
  const workingDirectory = await mkdtemp(join(tmpdir(), "scryfall mcp entrypoint-"));
  temporaryDirectories.push(workingDirectory);
  const linkedSource = join(workingDirectory, "src");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await symlink(join(projectRoot, "src"), linkedSource, linkType);
  await symlink(join(projectRoot, "node_modules"), join(workingDirectory, "node_modules"), linkType);
  await copyFile(join(projectRoot, "package.json"), join(workingDirectory, "package.json"));
  const portReservation = createServer();
  await new Promise<void>((resolve) => portReservation.listen(0, "127.0.0.1", resolve));
  const port = (portReservation.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => portReservation.close((error) => error ? reject(error) : resolve()));

  const child = spawn(process.execPath, [
    "--preserve-symlinks-main",
    "--import",
    "tsx",
    join(linkedSource, "http.ts"),
  ], {
    cwd: projectRoot,
    env: { ...process.env, HTTP_PORT: String(port), LOG_LEVEL: "info", NODE_ENV: "test" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = once(child, "exit");
  let stderr = "";
  let timeout: NodeJS.Timeout | undefined;

  try {
    await Promise.race([
      new Promise<void>((resolve) => {
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString();
          if (stderr.includes("HTTP server started")) {
            resolve();
          }
        });
      }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`HTTP entrypoint did not start: ${stderr}`)), 5_000);
      }),
      exited.then(([code, signal]) => Promise.reject(
        new Error(`HTTP entrypoint exited before startup (${code}, ${signal}): ${stderr}`)
      )),
    ]);
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(200);
    await health.text();
    child.kill("SIGTERM");
    await exited;
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null) {
      child.kill("SIGTERM");
    }
    await exited;
  }
});
