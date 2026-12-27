import { spawn } from "node:child_process";
import { mkdtempSync, openSync, closeSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

import { kindOf } from "./media.js";

/** Run git, collecting stdout as bytes. Rejects with a message when git fails. */
function git(args, { toFd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      stdio: ["ignore", toFd ?? "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
    });
    const out = [];
    const err = [];
    child.stdout?.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => reject(new Error(error.code === "ENOENT" ? "git is not installed." : error.message)));
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(Buffer.concat(err).toString().trim().split("\n").pop() || `git failed (${code})`));
    });
  });
}

/** True inside a worktree; false in a bare repository, a .git folder or outside Git. */
export async function insideWorktree() {
  try {
    return (await git(["rev-parse", "--is-inside-work-tree"])).toString().trim() === "true";
  } catch (error) {
    if (error.message === "git is not installed.") throw error;
    return false;
  }
}

/**
 * Staged regular photos and videos: added, copied, modified, renamed (by their
 * destination) or type-changed into regular files. Deletions are skipped.
 * Names are the repository-relative paths Git reports.
 */
export async function stagedFiles() {
  const raw = await git([
    "diff", "--cached", "--raw", "-z", "--no-renames", "--no-relative", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=all", "--diff-filter=ACMRT", "--no-abbrev", "--ita-invisible-in-index",
  ]);
  const parts = raw.toString("utf8").split("\0");
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [, mode, , oid] = parts[i].split(" ");
    const name = parts[i + 1];
    if (mode !== "100644" && mode !== "100755") continue; // symlinks, submodules
    if (!kindOf(name)) continue;
    files.push({ name, oid });
  }
  return files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

// Concurrent staged checks share one set of signal listeners. A signal removes
// every temporary copy before letting the default action terminate the process.
const activeDirs = new Set();
const signalHandlers = new Map();

function removeSignalHandlers() {
  for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
  signalHandlers.clear();
}

function cleanupAll() {
  for (const dir of activeDirs) rmSync(dir, { recursive: true, force: true });
  activeDirs.clear();
  removeSignalHandlers();
}

function installSignalHandlers() {
  if (signalHandlers.size > 0) return;
  for (const signal of SIGNALS) {
    const handler = () => {
      try {
        cleanupAll();
      } finally {
        process.kill(process.pid, signal);
      }
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }
}

function cleanupDir(dir) {
  activeDirs.delete(dir);
  rmSync(dir, { recursive: true, force: true });
  if (activeDirs.size === 0) removeSignalHandlers();
}

/**
 * Give `use` a temporary file holding the staged bytes of a blob, named only
 * by a safe extension. The copy is always removed afterwards.
 */
export async function withStagedCopy(file, use) {
  let dir;
  try {
    dir = mkdtempSync(join(tmpdir(), "ghostfile-staged-"));
  } catch {
    throw new Error("could not create a temporary folder for the staged file");
  }
  activeDirs.add(dir);
  installSignalHandlers();
  try {
    const extension = extname(file.name).toLowerCase();
    const path = join(dir, `staged${/^\.[a-z0-9]+$/.test(extension) ? extension : ""}`);
    const fd = openSync(path, "w", 0o600);
    try {
      await git(["cat-file", "blob", file.oid], { toFd: fd }).catch(() => {
        throw new Error("the staged blob could not be read");
      });
    } finally {
      closeSync(fd);
    }
    return await use(path);
  } finally {
    cleanupDir(dir);
  }
}
