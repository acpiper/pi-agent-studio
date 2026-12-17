import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addChangelogEntry,
  applyToPackageJson,
  applyToReadme,
  bumpPatch,
  compareVersions,
  monthsBefore,
  parseReleases,
  pickFloor,
  readFloor,
  updateFloor,
  type Release,
} from "../scripts/update-vscode-floor.ts";

const SCRIPT = resolve(import.meta.dirname, "../scripts/update-vscode-floor.ts");

const release = (version: string, publishedAt: string): Release => ({
  version,
  publishedAt: new Date(publishedAt),
});

const NOW = new Date("2026-12-17T00:00:00Z");
const RELEASES = [
  release("1.151.0", "2026-12-15T00:00:00Z"),
  release("1.150.0", "2026-12-09T00:00:00Z"),
  release("1.149.1", "2026-12-08T00:00:00Z"),
  release("1.110.0", "2026-06-17T00:00:00Z"),
  release("1.109.0", "2026-06-10T00:00:00Z"),
  release("1.109.2", "2026-06-12T00:00:00Z"),
  release("1.108.0", "2026-06-03T00:00:00Z"),
  release("1.111.0", "2026-06-18T00:00:00Z"),
];
const allTypes = () => true;

const PACKAGE_JSON = `{
  "name": "x",
  "version": "1.4.3",
  "devDependencies": {
    "@types/vscode": "1.100.0"
  },
  "engines": {
    "vscode": "^1.100.0"
  }
}
`;
const README = "- **VS Code ≥ 1.100.0** (the extension engine requirement is `^1.100.0`)\n";
const README_ZH = "- **VS Code ≥ 1.100.0**（扩展的 engine 要求为 `^1.100.0`）\n";
const CHANGELOG = `# Changelog

Intro.

## [1.4.3] - 2026-12-17

- older
`;

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vscode-floor-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createRepo(packageJson = PACKAGE_JSON) {
  const dir = tempDir();
  writeFileSync(join(dir, "package.json"), packageJson);
  writeFileSync(join(dir, "README.md"), README);
  writeFileSync(join(dir, "README.zh-CN.md"), README_ZH);
  writeFileSync(join(dir, "CHANGELOG.md"), CHANGELOG);
  return dir;
}
const read = (dir: string, name: string) => readFileSync(join(dir, name), "utf8");

describe("compareVersions", () => {
  it("orders numerically, not lexically", () => {
    expect(compareVersions("1.99.0", "1.100.0")).toBeLessThan(0);
    expect(compareVersions("1.100.0", "1.100.0")).toBe(0);
    expect(compareVersions("1.101.0", "1.100.0")).toBeGreaterThan(0);
  });
});

describe("monthsBefore", () => {
  it("subtracts calendar months across a year boundary", () => {
    expect(monthsBefore(new Date("2026-03-15T00:00:00Z"), 6).toISOString()).toBe(
      "2025-09-15T00:00:00.000Z",
    );
  });
});

describe("pickFloor", () => {
  it("picks the newest minor release at least 6 months old, cutoff included", () => {
    expect(pickFloor(RELEASES, NOW, 6, allTypes)).toBe("1.110.0");
  });

  it("ignores patch releases", () => {
    const releases = [
      release("1.109.2", "2026-01-01T00:00:00Z"),
      release("1.108.0", "2026-01-01T00:00:00Z"),
    ];
    expect(pickFloor(releases, NOW, 6, allTypes)).toBe("1.108.0");
  });

  it("skips a release without @types/vscode", () => {
    expect(pickFloor(RELEASES, NOW, 6, (v) => v !== "1.110.0")).toBe("1.109.0");
  });

  it("returns undefined when no release is old enough", () => {
    expect(
      pickFloor([release("1.151.0", "2026-12-15T00:00:00Z")], NOW, 6, allTypes),
    ).toBeUndefined();
  });
});

describe("parseReleases", () => {
  it("reads tag names and dates", () => {
    const [first] = parseReleases('[{"tag_name":"1.150.0","published_at":"2026-12-09T10:54:01Z"}]');
    expect(first).toEqual(release("1.150.0", "2026-12-09T10:54:01Z"));
  });

  it("throws on an entry without a date", () => {
    expect(() => parseReleases('[{"tag_name":"1.150.0"}]')).toThrow(/unexpected release entry/);
  });

  it("throws on an invalid date", () => {
    expect(() => parseReleases('[{"tag_name":"1.150.0","published_at":"nope"}]')).toThrow(
      /invalid date/,
    );
  });
});

describe("readFloor", () => {
  it("returns the engines.vscode version without the caret", () => {
    expect(readFloor(PACKAGE_JSON)).toBe("1.100.0");
  });

  it("throws when engines.vscode is missing", () => {
    expect(() => readFloor("{}")).toThrow(/engines.vscode/);
  });

  it("throws when engines.vscode is not a caret range", () => {
    expect(() => readFloor('{"engines":{"vscode":">=1.100.0"}}')).toThrow(/caret range/);
  });
});

describe("bumpPatch", () => {
  it("increments the patch number", () => {
    expect(bumpPatch("1.4.9")).toBe("1.4.10");
  });

  it("throws on a prerelease version", () => {
    expect(() => bumpPatch("1.4.3-beta")).toThrow(/plain semver/);
  });
});

describe("applyToPackageJson", () => {
  it("sets the pin and the engine and bumps the version, leaving other text alone", () => {
    const { text, version } = applyToPackageJson(PACKAGE_JSON, "1.110.0");
    expect(version).toBe("1.4.4");
    expect(text).toBe(
      PACKAGE_JSON.replace('"1.4.3"', '"1.4.4"')
        .replace('"@types/vscode": "1.100.0"', '"@types/vscode": "1.110.0"')
        .replace('"^1.100.0"', '"^1.110.0"'),
    );
  });

  it("throws when the @types/vscode pin is missing", () => {
    expect(() =>
      applyToPackageJson(
        '{\n  "version": "1.0.0",\n  "engines": { "vscode": "^1.0.0" }\n}',
        "1.1.0",
      ),
    ).toThrow(/@types\/vscode pin not found/);
  });
});

describe("applyToReadme", () => {
  it("replaces both versions on the requirement line", () => {
    expect(applyToReadme(`intro\n${README}outro\n`, "1.110.0")).toBe(
      "intro\n- **VS Code ≥ 1.110.0** (the extension engine requirement is `^1.110.0`)\noutro\n",
    );
  });

  it("throws when the requirement line is missing", () => {
    expect(() => applyToReadme("nothing\n", "1.110.0")).toThrow(/found 0/);
  });
});

describe("addChangelogEntry", () => {
  it("inserts the entry above the newest section", () => {
    const out = addChangelogEntry(
      CHANGELOG,
      { from: "1.100.0", to: "1.110.0", version: "1.4.4" },
      "2026-12-18",
    );
    expect(out.indexOf("## [1.4.4] - 2026-12-18")).toBeGreaterThan(out.indexOf("Intro."));
    expect(out.indexOf("## [1.4.4]")).toBeLessThan(out.indexOf("## [1.4.3]"));
    expect(out).toContain("from `^1.100.0` to `^1.110.0`");
  });
});

describe("updateFloor", () => {
  it("raises the floor in every file and reports the update", () => {
    const dir = createRepo();
    expect(updateFloor(dir, NOW, RELEASES, allTypes)).toEqual({
      from: "1.100.0",
      to: "1.110.0",
      version: "1.4.4",
    });
    expect(read(dir, "package.json")).toContain('"vscode": "^1.110.0"');
    expect(read(dir, "package.json")).toContain('"@types/vscode": "1.110.0"');
    expect(read(dir, "README.md")).toContain("≥ 1.110.0");
    expect(read(dir, "README.zh-CN.md")).toContain("≥ 1.110.0");
    expect(read(dir, "CHANGELOG.md")).toContain("## [1.4.4] - 2026-12-17");
  });

  it("changes nothing when the floor is already the target", () => {
    const dir = createRepo(PACKAGE_JSON.replaceAll("1.100.0", "1.110.0"));
    expect(updateFloor(dir, NOW, RELEASES, allTypes)).toBeUndefined();
    expect(read(dir, "CHANGELOG.md")).toBe(CHANGELOG);
  });

  it("never lowers a floor that is newer than the target", () => {
    const dir = createRepo(PACKAGE_JSON.replaceAll("1.100.0", "1.120.0"));
    expect(updateFloor(dir, NOW, RELEASES, allTypes)).toBeUndefined();
    expect(read(dir, "package.json")).toContain('"vscode": "^1.120.0"');
  });

  it("throws when no release qualifies", () => {
    expect(() => updateFloor(createRepo(), NOW, [], allTypes)).toThrow(/no VS Code release/);
  });
});

describe("script", () => {
  it("fails with usage when GITHUB_OUTPUT is unset", () => {
    const env = { ...process.env };
    delete env.GITHUB_OUTPUT;
    const result = spawnSync("node", [SCRIPT], { encoding: "utf8", env });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("usage: GITHUB_OUTPUT=");
  });
});
