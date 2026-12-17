#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

export function readVersion(packageJson: string): string {
  const { version } = JSON.parse(packageJson) as { version?: unknown };
  if (typeof version !== "string" || !SEMVER.test(version)) {
    throw new Error(`package.json version is missing or not semver: ${JSON.stringify(version)}`);
  }
  return version;
}

export function extractChangelogSection(changelog: string, version: string): string {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  if (start === -1) throw new Error(`CHANGELOG.md has no "## [${version}]" section`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  const body = (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
  if (body === "") throw new Error(`CHANGELOG.md section "## [${version}]" is empty`);
  return body;
}

export function remoteTagExists(tag: string, cwd: string): boolean {
  const result = spawnSync(
    "git",
    ["ls-remote", "--exit-code", "--tags", "origin", `refs/tags/${tag}`],
    {
      cwd,
      encoding: "utf8",
    },
  );
  // `git ls-remote --exit-code` exits 2 when no ref matches.
  if (result.status === 0) return true;
  if (result.status === 2) return false;
  throw new Error(
    `git ls-remote failed (exit ${result.status}): ${result.error ?? result.stderr.trim()}`,
  );
}

export interface ReleasePlan {
  tag: string;
  release: boolean;
}

export function prepareRelease(
  rootDir: string,
  notesPath: string,
  tagExists: (tag: string) => boolean,
): ReleasePlan {
  const version = readVersion(readFileSync(join(rootDir, "package.json"), "utf8"));
  const tag = `v${version}`;
  if (tagExists(tag)) {
    console.log(`::notice::Tag ${tag} already exists; skipping release`);
    return { tag, release: false };
  }
  const notes = extractChangelogSection(
    readFileSync(join(rootDir, "CHANGELOG.md"), "utf8"),
    version,
  );
  writeFileSync(notesPath, `${notes}\n`);
  return { tag, release: true };
}

function main(): void {
  const [notesPath] = process.argv.slice(2);
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!notesPath || !outputPath) {
    throw new Error("usage: GITHUB_OUTPUT=<file> node scripts/prepare-release.ts <notes-file>");
  }
  const rootDir = process.cwd();
  const plan = prepareRelease(rootDir, notesPath, (tag) => remoteTagExists(tag, rootDir));
  appendFileSync(outputPath, `tag=${plan.tag}\nrelease=${plan.release}\n`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
