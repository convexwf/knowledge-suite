import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (process.env.CI || !existsSync(join(repositoryRoot, ".git"))) {
  process.exit(0);
}

const safeRepositoryPath = repositoryRoot.replaceAll("\\", "/");
execFileSync("git", [
  "-c",
  `safe.directory=${safeRepositoryPath}`,
  "config",
  "--local",
  "core.hooksPath",
  ".githooks"
], { cwd: repositoryRoot, stdio: "inherit" });

console.log("Git pre-push hook enabled from .githooks.");
