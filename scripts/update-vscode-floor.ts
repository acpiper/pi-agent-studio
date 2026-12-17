#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MIN_AGE_MONTHS = 6;
const MINOR_RELEASE = /^\d+\.\d+\.0$/;

export interface Release {
  version: string;
  publishedAt: Date;
}

export interface FloorUpdate {
  from: string;
  to: string;
  version: string;
}

export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function monthsBefore(now: Date, months: number): Date {
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
  return cutoff;
}

// Newest minor release at least `months` old whose @types/vscode exists.
export function pickFloor(
  releases: Release[],
  now: Date,
  months: number,
  typesExist: (version: string) => boolean,
): string | undefined {
  const cutoff = monthsBefore(now, months);
  return releases
    .filter((r) => MINOR_RELEASE.test(r.version) && r.publishedAt <= cutoff)
    .map((r) => r.version)
    .filter(typesExist)
    .sort(compareVersions)
    .at(-1);
}

export function parseReleases(json: string): Release[] {
  const entries = JSON.parse(json) as { tag_name?: unknown; published_at?: unknown }[];
  const releases: Release[] = [];
  for (const entry of entries) {
    if (typeof entry.tag_name !== "string" || typeof entry.published_at !== "string") {
      throw new Error(`unexpected release entry: ${JSON.stringify(entry)}`);
    }
    const publishedAt = new Date(entry.published_at);
    if (Number.isNaN(publishedAt.getTime())) {
      throw new Error(`release ${entry.tag_name} has an invalid date: ${entry.published_at}`);
    }
    releases.push({ version: entry.tag_name, publishedAt });
  }
  return releases;
}

export function readFloor(packageJson: string): string {
  const { engines } = JSON.parse(packageJson) as { engines?: { vscode?: unknown } };
  const range = engines?.vscode;
  const match = typeof range === "string" ? /^\^(\d+\.\d+\.\d+)$/.exec(range) : null;
  if (!match?.[1]) {
    throw new Error(`engines.vscode is missing or not a caret range: ${JSON.stringify(range)}`);
  }
  return match[1];
}

export function bumpPatch(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`version is not plain semver: ${version}`);
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

function replaceOnce(text: string, pattern: RegExp, replacement: string, what: string): string {
  if (!pattern.test(text)) throw new Error(`${what} not found`);
  return text.replace(pattern, replacement);
}

export function applyToPackageJson(text: string, floor: string): { text: string; version: string } {
  const current = (JSON.parse(text) as { version?: unknown }).version;
  if (typeof current !== "string") throw new Error("package.json version is missing");
  const version = bumpPatch(current);
  let out = replaceOnce(text, /("version": ")[^"]+(")/, `$1${version}$2`, "package.json version");
  out = replaceOnce(out, /("@types\/vscode": ")[^"]+(")/, `$1${floor}$2`, "@types/vscode pin");
  out = replaceOnce(out, /("vscode": "\^)[^"]+(")/, `$1${floor}$2`, "engines.vscode");
  return { text: out, version };
}

export function applyToReadme(text: string, floor: string): string {
  const lines = text.split("\n");
  const matches = lines.flatMap((line, i) => (line.includes("VS Code ≥") ? [i] : []));
  if (matches.length !== 1) {
    throw new Error(`expected one "VS Code ≥" line, found ${matches.length}`);
  }
  const index = matches[0] as number;
  lines[index] = (lines[index] as string).replace(/\d+\.\d+\.\d+/g, floor);
  return lines.join("\n");
}

export function addChangelogEntry(changelog: string, update: FloorUpdate, date: string): string {
  const entry =
    `## [${update.version}] - ${date}\n\n` +
    `- **VS Code floor**: the minimum VS Code version is raised from \`^${update.from}\` to ` +
    `\`^${update.to}\`, the newest release that is at least ${MIN_AGE_MONTHS} months old. ` +
    `\`@types/vscode\` is pinned to \`${update.to}\`.\n\n`;
  return replaceOnce(changelog, /^## \[/m, `${entry}## [`, "first CHANGELOG section");
}

export function updateFloor(
  rootDir: string,
  now: Date,
  releases: Release[],
  typesExist: (version: string) => boolean,
): FloorUpdate | undefined {
  const read = (name: string) => readFileSync(join(rootDir, name), "utf8");
  const write = (name: string, text: string) => writeFileSync(join(rootDir, name), text);

  const from = readFloor(read("package.json"));
  const to = pickFloor(releases, now, MIN_AGE_MONTHS, typesExist);
  if (to === undefined) throw new Error("no VS Code release is old enough with @types/vscode");
  if (compareVersions(to, from) <= 0) return undefined;

  const pkg = applyToPackageJson(read("package.json"), to);
  const update = { from, to, version: pkg.version };
  write("package.json", pkg.text);
  write("README.md", applyToReadme(read("README.md"), to));
  write("README.zh-CN.md", applyToReadme(read("README.zh-CN.md"), to));
  write(
    "CHANGELOG.md",
    addChangelogEntry(read("CHANGELOG.md"), update, now.toISOString().slice(0, 10)),
  );
  return update;
}

async function fetchJson(url: string, headers: Record<string, string>): Promise<string> {
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`GET ${url} failed: ${response.status}`);
  return response.text();
}

async function main(): Promise<void> {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath)
    throw new Error("usage: GITHUB_OUTPUT=<file> node scripts/update-vscode-floor.ts");
  const token = process.env.GITHUB_TOKEN;
  const releases = parseReleases(
    await fetchJson("https://api.github.com/repos/microsoft/vscode/releases?per_page=100", {
      accept: "application/vnd.github+json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    }),
  );
  const types = JSON.parse(
    await fetchJson("https://registry.npmjs.org/@types%2Fvscode", {
      accept: "application/vnd.npm.install-v1+json",
    }),
  ) as { versions?: Record<string, unknown> };
  const published = new Set(Object.keys(types.versions ?? {}));

  const update = updateFloor(process.cwd(), new Date(), releases, (v) => published.has(v));
  appendFileSync(
    outputPath,
    update ? `changed=true\nfloor=${update.to}\nversion=${update.version}\n` : "changed=false\n",
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
