import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { changesBetween, copyTo, DIFF_LIMIT, openRepository, pendingChanges, snapshot } from "./changes";

function repository(commit = true) {
  const dir = mkdtempSync(join(tmpdir(), "auto-router-changes-"));
  const cwd = join(dir, "work tree");
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
  const write = (name: string, text: string) => writeFileSync(join(cwd, name), text);
  git("init", "-q", "-b", "main");
  if (commit) {
    write("kept.txt", "one\n");
    write("gone.txt", "bye\n");
    write(".gitignore", "ignored.log\n");
    git("add", "-A");
    git("commit", "-qm", "first");
  }
  return { cwd, store: join(dir, "store"), git, write };
}
/** Everything Git keeps in the repository, so that a test can see it untouched. */
const inside = (cwd: string) => {
  const files = readdirSync(join(cwd, ".git"), { recursive: true, withFileTypes: true }).filter((item) => item.isFile()).map((item) => join(item.parentPath, item.name)).sort();
  return files.map((file) => [file, readFileSync(file, "base64")]);
};

describe("workspace changes", () => {
  it("tells a build's changes from what was there before, committed or not, without touching the repository", async () => {
    const { cwd, store, git, write } = repository();
    write("mine.txt", "already here\n");
    write("kept.txt", "one\nmy own edit\n");
    git("add", "kept.txt");
    const status = git("status", "--porcelain");
    const before = inside(cwd);
    const repo = await openRepository(cwd, store);
    const from = await snapshot(repo);
    expect(inside(cwd)).toEqual(before);
    expect(git("status", "--porcelain")).toBe(status);

    write("new é.txt", "built\n");
    write("ignored.log", "noise\n");
    git("add", "-A");
    git("commit", "-qm", "the builder commits");
    rmSync(join(cwd, "gone.txt"));
    const changes = await changesBetween(repo, from, await snapshot(repo));
    expect(changes.files.sort()).toEqual(["gone.txt", "new é.txt"]);
    expect(changes.diff).toContain("+built");
    expect(changes.diff).not.toContain("my own edit");
  });

  it("copies the reviewed state, apart from ignored files and untracked secrets", async () => {
    const { cwd, store, write } = repository();
    write("ignored.log", "noise\n");
    write(".env.local", "TOKEN=1\n");
    write("server.pem", "key\n");
    write("new.txt", "x\n");
    const repo = await openRepository(cwd, store);
    const { to, files } = await pendingChanges(repo);
    expect(files).toEqual(["new.txt"]);
    const copy = join(store, "copy");
    await copyTo(repo, to, copy);
    expect(readdirSync(copy).sort()).toEqual([".gitignore", "gone.txt", "kept.txt", "new.txt"]);
    writeFileSync(join(copy, "kept.txt"), "the reviewer's edit");
    expect(readFileSync(join(cwd, "kept.txt"), "utf8")).toBe("one\n");
  });

  it("keeps staged and committed secret files out of the review diff and copy", async () => {
    const { cwd, store, git, write } = repository();
    mkdirSync(join(cwd, "config"));
    write("config/deploy.key", "committed secret\n");
    git("add", "config/deploy.key");
    git("commit", "-qm", "add private key");
    const head = git("rev-parse", "HEAD^{tree}").trim();
    write("config/deploy.key", "updated private key\n");
    write(".env", "staged secret\n");
    write("new.txt", "public change\n");
    git("add", ".env");
    const before = inside(cwd);
    const repo = await openRepository(cwd, store);
    const changes = await pendingChanges(repo);
    expect(changes.files).toEqual(["new.txt"]);
    expect(changes.diff).toContain("+public change");
    expect(changes.diff).not.toMatch(/secret|private key/);

    for (const [name, tree] of [["snapshot", changes.to], ["original", head]]) {
      const copy = join(store, name);
      await copyTo(repo, tree, copy);
      expect(existsSync(join(copy, ".env"))).toBe(false);
      expect(existsSync(join(copy, "config/deploy.key"))).toBe(false);
    }
    expect(inside(cwd)).toEqual(before);
  });

  it("falls back to the branch's changes when nothing is uncommitted", async () => {
    const { cwd, store, git, write } = repository();
    git("switch", "-qc", "topic");
    write("topic.txt", "x\n");
    git("add", "-A");
    git("commit", "-qm", "topic");
    const changes = await pendingChanges(await openRepository(cwd, store));
    expect(changes).toMatchObject({ files: ["topic.txt"], scope: "the branch's changes since main" });
    git("switch", "-q", "main");
    expect((await pendingChanges(await openRepository(cwd, store))).files).toEqual([]);
  });

  it("works from a subfolder and in a repository with no commits", async () => {
    const { cwd, store, write } = repository(false);
    mkdirSync(join(cwd, "sub"));
    write("top.txt", "x\n");
    write("sub/in.txt", "x\n");
    expect((await pendingChanges(await openRepository(join(cwd, "sub"), store))).files.sort()).toEqual(["sub/in.txt", "top.txt"]);
  });

  it("names the files whose diff does not fit", async () => {
    const { cwd, store, write } = repository();
    write("a-big.txt", "x\n".repeat(DIFF_LIMIT));
    write("b-small.txt", "small\n");
    const changes = await pendingChanges(await openRepository(cwd, store));
    expect(changes.left).toEqual(["a-big.txt"]);
    expect(changes.diff).toContain("+small");
    expect(changes.diff.length).toBeLessThan(DIFF_LIMIT);
  });

  it("does not run commands the repository configures", async () => {
    const { cwd, store, git, write } = repository();
    const mark = join(store, "..", "ran");
    git("config", "diff.external", `touch '${mark}'`);
    git("config", "core.fsmonitor", `touch '${mark}'`);
    write("new.txt", "x\n");
    await pendingChanges(await openRepository(cwd, store));
    expect(existsSync(mark)).toBe(false);
  });

  it("says when there is no repository", async () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-router-plain-"));
    await expect(openRepository(dir, join(dir, "store"))).rejects.toThrow("not a Git repository");
  });
});
