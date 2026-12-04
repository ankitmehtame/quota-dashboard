import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const version = process.argv[2];

if (!version || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(version)) {
  throw new Error("Usage: node scripts/package-remote-agent.mjs <version>");
}

const archivePath = path.join(rootDir, `quota-dashboard-remote-agent-${version}.tar.gz`);
const stageDir = await mkdtemp(path.join(os.tmpdir(), "quota-dashboard-remote-agent-"));
const remoteDir = path.join(stageDir, "remote");
const runtimeFiles = ["index.js", "publisher.js", "ccusage.js", "protocol.js", "http-client.js", "trigger-server.js"];

try {
  await mkdir(remoteDir, { recursive: true });
  for (const file of runtimeFiles) {
    const source = await readFile(path.join(rootDir, "src", "dist", "remote", file), "utf8");
    // The standalone archive flattens dist/remote, so shared imports move with it.
    await writeFile(path.join(remoteDir, file), source.replaceAll('"../lib/', '"./lib/'));
  }
  await mkdir(path.join(remoteDir, "lib"), { recursive: true });
  await cp(path.join(rootDir, "src", "dist", "lib", "daily-logger.js"), path.join(remoteDir, "lib", "daily-logger.js"));
  await cp(path.join(rootDir, "src", "remote", "setup.sh"), path.join(remoteDir, "setup.sh"));
  await chmod(path.join(remoteDir, "setup.sh"), 0o755);
  await cp(path.join(rootDir, "src", "remote", "package.json"), path.join(remoteDir, "package.json"));
  await cp(path.join(rootDir, "src", "remote", "package-lock.json"), path.join(remoteDir, "package-lock.json"));

  // The agent uses only Node.js built-ins, so there is nothing to install.
  await rm(archivePath, { force: true });
  await execFileAsync("tar", ["-czf", archivePath, "-C", stageDir, "remote"]);
} finally {
  await rm(stageDir, { recursive: true, force: true });
}

console.log(`Created ${path.basename(archivePath)}.`);
