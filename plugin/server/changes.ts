/**
 * What changed in a workspace, for a review. Git runs only to read: the state of the working tree is
 * written to a private object store and index outside the repository, so the repository's own index,
 * objects, branches and files are never touched.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT = 64 * 1024 * 1024;
/** Characters of diff a review message holds; the reviewer reads the rest from its copy. */
export const DIFF_LIMIT = 150_000;
/** Files that often hold secrets. Leave them out of both the review diff and the copy. */
const PRIVATE = ["**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/*.p12", "**/*.pfx", "**/id_rsa*", "**/id_ed25519*"];
const PUBLIC_PATHS = ["--", ":/", ...PRIVATE.map((glob) => `:(top,exclude,glob)${glob}`)];

async function removePrivateFiles(top: string, env: NodeJS.ProcessEnv): Promise<void> {
  await git(top, ["rm", "--cached", "-rf", "--ignore-unmatch", "--", ...PRIVATE.map((glob) => `:(top,glob)${glob}`)], env);
}

/** Why a workspace's changes cannot be read, in words for the chat. */
export class ChangesError extends Error {}

export interface Repository {
  top: string;
  /** Holds this workspace's snapshots. Removed with `close`. */
  store: string;
  env: NodeJS.ProcessEnv;
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await exec("git", ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", ...args], {
    cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_OUTPUT, encoding: "utf8", windowsHide: true,
  });
  return stdout;
}

/** The workspace's repository, with a private store in `dir`. */
export async function openRepository(cwd: string, dir: string): Promise<Repository> {
  // A GIT_ variable from the daemon's own surroundings could point at another repository.
  const base: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1", LC_ALL: "C",
  };
  let top: string;
  try {
    top = (await git(cwd, ["rev-parse", "--show-toplevel"], base)).replace(/\n$/, "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ChangesError("Git is not installed on this machine, or the workspace folder is gone");
    throw new ChangesError("this workspace is not a Git repository");
  }
  const objects = (await git(top, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], base)).replace(/\n$/, "");
  await mkdir(join(dir, "objects"), { recursive: true, mode: 0o700 });
  return { top, store: dir, env: { ...base, GIT_OBJECT_DIRECTORY: join(dir, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects } };
}

/** The working tree as it is now, new files included and ignored ones left out, as a tree ID. */
export async function snapshot({ top, store, env }: Repository): Promise<string> {
  const index = join(store, `index-${randomUUID()}`);
  try {
    // Starting from the real index saves reading every unchanged file again.
    const real = (await git(top, ["rev-parse", "--path-format=absolute", "--git-path", "index"], env)).replace(/\n$/, "");
    await copyFile(real, index).catch(() => undefined);
    const own = { ...env, GIT_INDEX_FILE: index };
    await removePrivateFiles(top, own);
    await git(top, ["add", "-A", ...PUBLIC_PATHS], own);
    return (await git(top, ["write-tree"], own)).trim();
  } catch (error) {
    if (error instanceof ChangesError) throw error;
    throw new ChangesError(`Git could not read the workspace's changes${(error as { killed?: boolean }).killed ? " in time" : ""}`);
  } finally {
    await rm(index, { force: true });
  }
}

export interface Changes {
  /** The state the changes start from, and the one a reviewer reads. */
  from: string;
  to: string;
  files: string[];
  diff: string;
  /** Changed files whose diff did not fit. */
  left: string[];
}

export async function changesBetween({ top, env }: Repository, from: string, to: string): Promise<Changes> {
  const plain = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
  try {
    const files = (await git(top, ["diff", ...plain, "--name-only", "-z", from, to, ...PUBLIC_PATHS], env)).split("\0").filter(Boolean);
    const whole = files.length ? await git(top, ["diff", ...plain, from, to, ...PUBLIC_PATHS], env) : "";
    const parts = whole.split(/^(?=diff --git )/m).filter(Boolean);
    let diff = "";
    const left: string[] = [];
    parts.forEach((part, index) => {
      if (diff.length + part.length <= DIFF_LIMIT) diff += part;
      else left.push(files[index] ?? "");
    });
    return { from, to, files, diff, left: left.filter(Boolean) };
  } catch {
    throw new ChangesError("Git could not compare the workspace with its earlier state");
  }
}

/** Without a build to go by: uncommitted changes, or else what the branch adds to its base. */
export async function pendingChanges(repository: Repository): Promise<Changes & { scope: string }> {
  const { top, env } = repository;
  const quiet = (...args: string[]) => git(top, args, env).then((out) => out.trim(), () => "");
  const now = await snapshot(repository);
  const head = await quiet("rev-parse", "--verify", "--quiet", "HEAD^{tree}");
  // The tree of a repository with no commits yet.
  const start = head || (await git(top, ["hash-object", "-t", "tree", "-w", "/dev/null"], env)).trim();
  const uncommitted = await changesBetween(repository, start, now);
  if (uncommitted.files.length || !head) return { ...uncommitted, scope: "the uncommitted changes" };
  const main = await quiet("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD");
  for (const name of [main, "origin/main", "origin/master", "main", "master"].filter(Boolean)) {
    const base = await quiet("merge-base", "HEAD", name);
    if (base) return { ...(await changesBetween(repository, `${base}^{tree}`, now)), scope: `the branch's changes since ${name}` };
  }
  return { ...uncommitted, scope: "the uncommitted changes" };
}

/** Writes the state in `tree` to `dir`, so a reviewer reads a copy and cannot change the workspace. */
export async function copyTo({ top, store, env }: Repository, tree: string, dir: string): Promise<void> {
  const index = join(store, `index-${randomUUID()}`);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const own = { ...env, GIT_INDEX_FILE: index };
    await git(top, ["read-tree", tree], own);
    await removePrivateFiles(top, own);
    await git(top, ["checkout-index", "--all", "--quiet", `--prefix=${dir}/`], own);
  } catch {
    throw new ChangesError("Git could not copy the workspace for the reviewer");
  } finally {
    await rm(index, { force: true });
  }
}
