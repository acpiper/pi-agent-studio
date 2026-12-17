import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractChangelogSection,
  prepareRelease,
  readVersion,
  remoteTagExists,
} from "../scripts/prepare-release.ts";

const SCRIPT = resolve(import.meta.dirname, "../scripts/prepare-release.ts");

const CHANGELOG = `# Changelog

## [1.4.20] - 2026-01-03

- twenty

## [1.4.2] - 2026-01-02

- **Release workflow**: merging to main publishes a GitHub release.
- Second line.

## [1.4.1] - 2026-01-01

- older
`;

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-prepare-release-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// A work repo whose `origin` is a local bare repo, like the CI checkout.
function createRepo(version: string, changelog: string) {
  const origin = tempDir();
  git(origin, "init", "--bare", "--initial-branch=main");
  const work = tempDir();
  git(work, "init", "--initial-branch=main");
  git(work, "remote", "add", "origin", origin);
  writeFileSync(join(work, "package.json"), JSON.stringify({ version }));
  writeFileSync(join(work, "CHANGELOG.md"), changelog);
  git(work, "add", ".");
  git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "init");
  git(work, "push", "origin", "main");
  return work;
}

const pushTag = (work: string, tag: string) => {
  git(work, "tag", tag);
  git(work, "push", "origin", tag);
};

describe("readVersion", () => {
  it("returns the package.json version", () => {
    expect(readVersion('{"version":"1.4.2"}')).toBe("1.4.2");
  });

  it("throws when the version is missing", () => {
    expect(() => readVersion("{}")).toThrow(/missing or not semver/);
  });

  it("throws when the version is not semver", () => {
    expect(() => readVersion('{"version":"1.4"}')).toThrow(/missing or not semver/);
  });
});

describe("extractChangelogSection", () => {
  it("returns only the body of the requested version", () => {
    expect(extractChangelogSection(CHANGELOG, "1.4.2")).toBe(
      "- **Release workflow**: merging to main publishes a GitHub release.\n- Second line.",
    );
  });

  it("does not match a longer version that starts with the same digits", () => {
    expect(extractChangelogSection(CHANGELOG, "1.4.20")).toBe("- twenty");
  });

  it("reads the last section to the end of the file", () => {
    expect(extractChangelogSection(CHANGELOG, "1.4.1")).toBe("- older");
  });

  it("throws when the version has no section", () => {
    expect(() => extractChangelogSection(CHANGELOG, "9.9.9")).toThrow(
      /no "## \[9\.9\.9\]" section/,
    );
  });

  it("throws when the section has no entries", () => {
    expect(() =>
      extractChangelogSection("## [1.0.0] - x\n\n## [0.9.0] - y\n- a\n", "1.0.0"),
    ).toThrow(/is empty/);
  });
});

describe("remoteTagExists", () => {
  it("is true for a tag on origin and false for another tag", () => {
    const work = createRepo("1.4.2", CHANGELOG);
    pushTag(work, "v1.4.1");
    expect(remoteTagExists("v1.4.1", work)).toBe(true);
    expect(remoteTagExists("v1.4.2", work)).toBe(false);
  });

  it("throws when origin cannot be read", () => {
    const work = createRepo("1.4.2", CHANGELOG);
    git(work, "remote", "set-url", "origin", join(tempDir(), "missing"));
    expect(() => remoteTagExists("v1.4.2", work)).toThrow(/git ls-remote failed/);
  });
});

describe("prepareRelease", () => {
  const setup = (version: string, changelog: string) => {
    const dir = tempDir();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(dir, "CHANGELOG.md"), changelog);
    return { dir, notesPath: join(dir, "release-notes.md") };
  };

  it("writes the changelog section as release notes for a new tag", () => {
    const { dir, notesPath } = setup("1.4.2", CHANGELOG);
    expect(prepareRelease(dir, notesPath, () => false)).toEqual({ tag: "v1.4.2", release: true });
    expect(readFileSync(notesPath, "utf8")).toBe(
      "- **Release workflow**: merging to main publishes a GitHub release.\n- Second line.\n",
    );
  });

  it("skips without notes when the tag exists, even without a changelog section", () => {
    const { dir, notesPath } = setup("9.9.9", CHANGELOG);
    expect(prepareRelease(dir, notesPath, () => true)).toEqual({ tag: "v9.9.9", release: false });
    expect(existsSync(notesPath)).toBe(false);
  });

  it("fails for a new tag without a changelog section", () => {
    const { dir, notesPath } = setup("9.9.9", CHANGELOG);
    expect(() => prepareRelease(dir, notesPath, () => false)).toThrow(
      /no "## \[9\.9\.9\]" section/,
    );
  });

  it("asks about the tag built from the package version", () => {
    const { dir, notesPath } = setup("1.4.2", CHANGELOG);
    const asked: string[] = [];
    prepareRelease(dir, notesPath, (tag) => {
      asked.push(tag);
      return true;
    });
    expect(asked).toEqual(["v1.4.2"]);
  });
});

describe("prepare-release CLI", () => {
  const run = (cwd: string) => {
    const outputPath = join(tempDir(), "github-output");
    writeFileSync(outputPath, "");
    const result = spawnSync("node", [SCRIPT, "release-notes.md"], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: outputPath },
    });
    return { result, output: readFileSync(outputPath, "utf8") };
  };

  it("writes notes and outputs release=true when the tag is new", () => {
    const work = createRepo("1.4.2", CHANGELOG);
    const { result, output } = run(work);
    expect(result.status).toBe(0);
    expect(output).toBe("tag=v1.4.2\nrelease=true\n");
    expect(readFileSync(join(work, "release-notes.md"), "utf8")).toContain("Second line.");
  });

  it("logs a notice and outputs release=false when the tag exists", () => {
    const work = createRepo("1.4.2", CHANGELOG);
    pushTag(work, "v1.4.2");
    const { result, output } = run(work);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("::notice::Tag v1.4.2 already exists; skipping release");
    expect(output).toBe("tag=v1.4.2\nrelease=false\n");
  });

  it("exits non-zero with an error annotation when the changelog section is missing", () => {
    const work = createRepo("1.4.3", CHANGELOG);
    const { result, output } = run(work);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('::error::CHANGELOG.md has no "## [1.4.3]" section');
    expect(output).toBe("");
  });
});
