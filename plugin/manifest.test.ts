import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pluginDir = path.dirname(fileURLToPath(import.meta.url));
const readJson = (file: string) => JSON.parse(fs.readFileSync(path.join(pluginDir, file), "utf8"));

const SUPPORTED_MEDIA_EXT = /\.(?:png|jpe?g|webp|gif|mp4|webm)$/i;
const IMAGE_EXT = /\.(?:png|jpe?g|webp|gif)$/i;
const FORBIDDEN_OVERVIEW_PATTERNS = [
  { name: "paseo plugin add/install", pattern: /\bpaseo\s+plugin\s+(?:add|install)\b/i },
  { name: "npm install/i", pattern: /\bnpm\s+(?:install|i)\b/i },
  { name: "shields.io badge", pattern: /shields\.io/i },
  { name: "badge.svg", pattern: /badge\.svg/i },
];

const OVERVIEW_DISCLOSURES: Record<string, RegExp[]> = {
  "OVERVIEW.md": [/## Setup\b/i, /## Data and permissions\b/i, /## Limits\b/i],
  "OVERVIEW.zh-CN.md": [/## 安装与设置/, /## 数据与权限/, /## 限制说明/],
};

describe("plugin manifest and registry listing hygiene", () => {
  const manifest = readJson("paseo-plugin.json") as {
    id: string;
    name: string;
    description: string;
    icon: string;
    media: string[];
    translations?: Record<string, { name?: string; description?: string; media?: string[] }>;
    links?: Array<{ label: string; url: string }>;
  };
  const pkg = readJson("package.json") as {
    description: string;
    files: string[];
    keywords?: string[];
  };

  it("keeps manifest and package descriptions identical and non-empty", () => {
    expect(manifest.description.trim().length).toBeGreaterThan(0);
    expect(pkg.description).toBe(manifest.description);
  });

  it("declares existing icon and media assets with a card thumbnail image first", () => {
    expect(fs.existsSync(path.join(pluginDir, manifest.icon))).toBe(true);
    expect(manifest.icon).toMatch(/\.png$/i);
    expect(manifest.media.length).toBeGreaterThan(0);
    expect(manifest.media[0]).toMatch(IMAGE_EXT);
    for (const entry of manifest.media) {
      expect(entry).toMatch(SUPPORTED_MEDIA_EXT);
      expect(fs.existsSync(path.join(pluginDir, entry))).toBe(true);
    }
  });

  it("uses canonical non-English translation tags paired with OVERVIEW.<tag>.md", () => {
    const translations = manifest.translations ?? {};
    expect(Object.keys(translations).length).toBeGreaterThan(0);
    for (const [tag, entry] of Object.entries(translations)) {
      expect(tag).not.toBe("en");
      expect(Intl.getCanonicalLocales(tag)[0]).toBe(tag);
      expect(entry.name?.trim().length).toBeGreaterThan(0);
      expect(entry.description?.trim().length).toBeGreaterThan(0);
      expect(fs.existsSync(path.join(pluginDir, `OVERVIEW.${tag}.md`))).toBe(true);
    }
  });

  it("keeps OVERVIEW.md and localized overviews complete and free of rejected strings", () => {
    const overviews = ["OVERVIEW.md", ...Object.keys(manifest.translations ?? {}).map((tag) => `OVERVIEW.${tag}.md`)];
    for (const file of overviews) {
      const content = fs.readFileSync(path.join(pluginDir, file), "utf8");
      expect(content.trim().length).toBeGreaterThan(200);
      for (const { name, pattern } of FORBIDDEN_OVERVIEW_PATTERNS) {
        expect(content, `${file} must not contain ${name}`).not.toMatch(pattern);
      }
      for (const section of OVERVIEW_DISCLOSURES[file] ?? []) {
        expect(content, `${file} must match ${section}`).toMatch(section);
      }
    }
  });

  it("includes manifest, overviews, and declared media in npm pack output", () => {
    const raw = execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: pluginDir, encoding: "utf8" });
    const [pack] = JSON.parse(raw) as Array<{ files: Array<{ path: string }> }>;
    const packed = new Set(pack.files.map((file) => file.path));
    for (const expected of [
      "paseo-plugin.json",
      "OVERVIEW.md",
      ...Object.keys(manifest.translations ?? {}).map((tag) => `OVERVIEW.${tag}.md`),
      manifest.icon,
      ...manifest.media,
    ]) {
      expect(packed.has(expected), `npm pack must include ${expected}`).toBe(true);
    }
  });
});
