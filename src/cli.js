import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { CATEGORIES, classifyKey, parseCategories } from "./categories.js";
import {
  alwaysDropped,
  cleanFile,
  inspectFile,
  isOpaque,
  kindOf,
  locationOf,
  readMetadata,
  readMetadataWithProbe,
  residual,
} from "./media.js";
import { insideWorktree, stagedFiles, withStagedCopy } from "./staged.js";
import { closeExiftool, MissingTool } from "./tools.js";

const VIDEO_CONCURRENCY = Math.max(2, Math.min(os.availableParallelism?.() ?? os.cpus().length, 4));

async function runPool(items, concurrency, worker) {
  if (items.length === 0) return;
  let next = 0;
  let firstError = null;
  const count = Math.min(concurrency, items.length);
  const runners = Array.from({ length: count }, async () => {
    while (!firstError && next < items.length) {
      const index = next++;
      const item = items[index];
      try {
        await worker(item, index);
      } catch (error) {
        firstError ??= error;
        return;
      }
    }
  });
  await Promise.all(runners);
  if (firstError) throw firstError;
}

const HELP = `ghostfile - see and remove metadata from photos and videos (runs locally)

Usage
  ghostfile read  <file|folder>...            Show what each file reveals
  ghostfile clean <file|folder>...            Write cleaned copies (originals untouched)
  ghostfile check <file|folder>...            Pass/fail: does anything still carry metadata?
  ghostfile check --staged                    Same, for the photos and videos staged in Git
  ghostfile skill                             Print the instructions for AI agents

Options for clean
  -o, --output <folder>   Where to write. Default: photo-clean.jpg next to the file,
                          or <folder>_clean/ for a folder
  -r, --remove <list>     Remove only these categories
  -k, --keep <list>       Remove everything except these categories
  -n, --dry-run           Show what would be written
  -f, --force             Overwrite existing cleaned copies

Options for check
  --staged                Check what is about to be committed: the staged bytes of added,
                          changed and renamed photos and videos (not the files on disk).
                          Run inside a Git worktree, without paths; names are reported
                          relative to the repository root.
  --categories <list>     Count only these categories. By default, use the nearest .ghostfile.json
                          in the working directory or its ancestors, else all categories.
                          Policy example: {"categories": ["location", "dates"]}
                          Attachments, cover art and undecodable XMP always count.
                          Check keeps metadata values private and downloads no tools.
                          Check reads metadata without decoding video frames. A video
                          cut off in a way ffprobe does not report can pass.

Common
  --json                  Machine-readable output, errors included
  -h, --help              This help
  -v, --version           Version

Categories: ${CATEGORIES.join(", ")}

Exit codes: 0 done (check: all clean), 1 some file failed or kept metadata
(check: metadata found or unreadable), 2 nothing was done (usage error; for
--staged also outside a Git worktree or combined with paths). check --staged
with nothing eligible staged exits 0 with []

Examples
  ghostfile read vacation.jpg
  ghostfile clean ~/Pictures/trip
  ghostfile clean photo.jpg --keep author,description
  ghostfile clean video.mov --remove location
  ghostfile check album/ --categories location,dates
  ghostfile check --staged --json
`;

class UsageError extends Error {}

const POLICY_FILE = ".ghostfile.json";

/** Categories from the nearest .ghostfile.json above the working directory, or undefined. */
async function policyCategories() {
  let dir = process.cwd();
  for (;;) {
    const file = join(dir, POLICY_FILE);
    try {
      await lstat(file);
    } catch (error) {
      if (error.code !== "ENOENT") throw new UsageError(`Cannot read ${file}: ${error.code ?? error.message}`);
      const parent = dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
      continue;
    }
    const bad = (why) => new UsageError(`Invalid policy ${file}: ${why}`);
    let text;
    try {
      if (!(await stat(file)).isFile()) throw bad("expected a regular file.");
      // Nonblocking open also avoids hanging if a file is swapped for a FIFO.
      const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
      try {
        if (!(await handle.stat()).isFile()) throw bad("expected a regular file.");
        text = await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error instanceof UsageError) throw error;
      throw new UsageError(`Cannot read ${file}: ${error.code ?? error.message}`);
    }
    let policy;
    try {
      policy = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch {
      throw bad("not valid JSON.");
    }
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) throw bad("expected an object.");
    const names = Object.keys(policy);
    if (names.length !== 1 || names[0] !== "categories") throw bad('the only property must be "categories".');
    const list = policy.categories;
    if (!Array.isArray(list) || list.length === 0) throw bad('"categories" must be a nonempty array.');
    const chosen = list.map((item) => (typeof item === "string" ? item.trim().toLowerCase() : item));
    const unknown = chosen.filter((item) => !CATEGORIES.includes(item));
    if (unknown.length > 0) throw bad(`unknown category. Valid: ${CATEGORIES.join(", ")}`);
    return new Set(chosen);
  }
}

async function walk(directory, skip) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink() || path === skip) continue;
    if (entry.isDirectory()) files.push(...(await walk(path, skip)));
    else if (entry.isFile() && kindOf(path)) files.push(path);
  }
  return files.sort();
}

/** Expand the arguments into files, each with the path its copy should take. */
async function plan(inputs, output) {
  const jobs = [];
  for (const input of inputs) {
    const path = resolve(input);
    const info = await lstat(path).catch(() => null);
    if (!info) throw new UsageError(`Not found: ${input}`);
    if (info.isSymbolicLink()) throw new UsageError(`Symbolic links are not followed: ${input}`);

    if (info.isDirectory()) {
      const target = output ? resolve(output) : `${path}_clean`;
      if (target === path || path.startsWith(target + sep)) {
        throw new UsageError("The output folder cannot be the input folder or contain it.");
      }
      for (const file of await walk(path, target)) {
        jobs.push({ source: file, target: join(target, relative(path, file)) });
      }
    } else if (kindOf(path)) {
      const extension = extname(path);
      const name = `${basename(path, extension)}-clean${extension}`;
      jobs.push({ source: path, target: join(output ? resolve(output) : dirname(path), name) });
    } else {
      throw new UsageError(`Unsupported format: ${input}`);
    }
  }
  if (jobs.length === 0) throw new UsageError("No supported photos or videos found.");
  return jobs;
}

async function read(files, json) {
  const results = new Array(files.length);
  const imageItems = [];
  const videoItems = [];
  files.forEach(({ source }, index) => {
    const kind = kindOf(source);
    (kind === "image" ? imageItems : videoItems).push({ source, kind, index });
  });
  let failed = 0;
  let missing = null;
  const handle = async ({ source, kind, index }) => {
    if (missing) return;
    try {
      const metadata = await readMetadata(source, kind);
      results[index] = {
        file: source,
        location: locationOf(metadata),
        fields: Object.entries(metadata).map(([key, value]) => ({
          key,
          value,
          category: classifyKey(key),
        })),
      };
    } catch (error) {
      if (error instanceof MissingTool) {
        missing ??= error;
        throw error;
      }
      failed += 1;
      results[index] = { file: source, error: error.message };
    }
  };
  await Promise.allSettled([
    runPool(imageItems, 1, handle),
    runPool(videoItems, VIDEO_CONCURRENCY, handle),
  ]);
  if (missing) throw missing;

  if (json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    for (const { file, location, fields, error } of results) {
      console.log(`\n${file}`);
      if (error) console.log(`  error: ${error}`);
      else if (fields.length === 0) console.log("  clean: no metadata found");
      else {
        if (location) console.log(`  ! reveals where it was taken: ${location.latitude}, ${location.longitude}`);
        for (const category of CATEGORIES) {
          const group = fields.filter((field) => field.category === category);
          if (group.length === 0) continue;
          console.log(`  ${category} (${group.length})`);
          for (const { key, value } of group) console.log(`    ${key}: ${String(value).slice(0, 120)}`);
        }
      }
    }
  }
  return failed ? 1 : 0;
}

/** Explicit paths and folders to check; a bad argument is a usage error, a missing file is not. */
async function planCheck(inputs) {
  const items = [];
  const seen = new Set();
  const add = (path, error) => {
    if (seen.has(path)) return;
    seen.add(path);
    items.push({ path, error });
  };
  const scan = async (directory) => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      add(directory, `could not read the folder: ${error.code || error.message}`);
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await scan(path);
      else if (entry.isFile() && kindOf(path)) add(path);
    }
  };

  const found = [];
  for (const input of inputs) {
    if (input === "") throw new UsageError("Empty path.");
    const path = resolve(input);
    const info = await lstat(path).catch((error) => ({ failure: error }));
    if (info.failure) {
      if (!kindOf(path)) throw new UsageError(`Unsupported format or not found: ${input}`);
      found.push({ path, error: `could not be read: ${info.failure.code || info.failure.message}` });
    } else if (info.isSymbolicLink()) {
      throw new UsageError(`Symbolic links are not followed: ${input}`);
    } else if (info.isDirectory()) {
      found.push({ path, directory: true });
    } else if (!kindOf(path)) {
      throw new UsageError(`Unsupported format: ${input}`);
    } else {
      found.push({ path, error: info.isFile() ? undefined : "not a regular file" });
    }
  }
  for (const entry of found) {
    if (entry.directory) await scan(entry.path);
    else add(entry.path, entry.error);
  }
  if (items.length === 0) throw new UsageError("No supported photos or videos found.");
  return items;
}

function checkText(text) {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, (character) => {
    const escaped = JSON.stringify(character).slice(1, -1);
    return escaped === character ? `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}` : escaped;
  });
}

async function check(items, counted, json) {
  const results = new Array(items.length);
  const handle = async ({ path, error: planned, staged }, index) => {
    try {
      if (planned) throw new Error(planned);
      const metadata = staged
        ? await withStagedCopy(staged, (copy) => inspectFile(copy, kindOf(path)))
        : await inspectFile(path, kindOf(path));
      const fields = Object.keys(metadata)
        .map((key) => ({ key, category: classifyKey(key) }))
        .filter(({ key, category }) => counted.has(category) || isOpaque(metadata, key));
      results[index] = { file: path, status: fields.length ? "dirty" : "clean", fields };
    } catch (error) {
      results[index] = { file: path, status: "error", error: error.message || "the file could not be checked" };
    }
  };
  await runPool(items, VIDEO_CONCURRENCY, handle);

  if (json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    for (const { file, status, fields, error } of results) {
      const name = checkText(file);
      if (status === "clean") console.log(`clean  ${name}`);
      else if (status === "dirty") {
        const found = CATEGORIES.filter((category) => fields.some((field) => field.category === category));
        console.log(`dirty  ${name}  (${found.join(", ")})`);
      } else console.log(`error  ${name}: ${checkText(error)}`);
    }
    const count = (status) => results.filter((result) => result.status === status).length;
    console.log(`\n${results.length} checked: ${count("clean")} clean, ${count("dirty")} dirty, ${count("error")} error`);
  }
  return results.every((result) => result.status === "clean") ? 0 : 1;
}

async function clean(jobs, { remove, dryRun, force, json }) {
  const results = new Array(jobs.length);
  const taken = new Set();
  const imageItems = [];
  const videoItems = [];
  for (let index = 0; index < jobs.length; index += 1) {
    const { source, target } = jobs[index];
    const result = { file: source, output: target };
    results[index] = result;
    try {
      const kind = kindOf(source);
      if (taken.has(target)) throw new Error("another input already writes to this output");
      taken.add(target);
      if (await lstat(target).catch(() => null)) {
        if (!force) throw new Error("output already exists (use --force to overwrite)");
        if (!dryRun) await rm(target);
      }
      if (dryRun) continue;
      (kind === "image" ? imageItems : videoItems).push({ source, target, kind, result });
    } catch (error) {
      result.error = error.message;
    }
  }
  const handle = async ({ source, target, kind, result }) => {
    try {
      const { metadata: before, probe } = await readMetadataWithProbe(source, kind);
      await mkdir(dirname(target), { recursive: true });
      await cleanFile(source, target, kind, remove, { probe });
      result.residual = await residual(target, kind, remove);
      result.removedFields = Object.entries(before)
        .map(([key, value]) => ({ key, value, category: classifyKey(key) }))
        // Data tracks, XMP, chapters and attachments are dropped from a video
        // whatever the selection, so they are always listed.
        .filter(({ key, category }) => !remove || remove.has(category) || alwaysDropped(before, key))
        .filter(({ key }) => !result.residual.includes(key));
      result.removed = result.removedFields.length;
    } catch (error) {
      result.error = error.message;
    }
  };
  await Promise.all([
    runPool(imageItems, 1, handle),
    runPool(videoItems, VIDEO_CONCURRENCY, handle),
  ]);

  if (json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    for (const { file, output, removed, residual: left, error } of results) {
      if (error) console.log(`x ${file}: ${error}`);
      else if (dryRun) console.log(`- ${file} -> ${output}`);
      else {
        const warning = left.length ? `  (still present: ${left.join(", ")})` : "";
        console.log(`+ ${file} -> ${output}  ${removed} field(s) removed${warning}`);
      }
    }
  }
  return results.some((result) => result.error || result.residual?.length) ? 1 : 0;
}

const OPTIONS = {
  output: { type: "string", short: "o" },
  remove: { type: "string", short: "r" },
  keep: { type: "string", short: "k" },
  "dry-run": { type: "boolean", short: "n" },
  force: { type: "boolean", short: "f" },
  categories: { type: "string" },
  staged: { type: "boolean" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
};

export async function main(argv) {
  let command;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: OPTIONS,
    });

    if (values.version) {
      const manifest = await readFile(new URL("../package.json", import.meta.url), "utf8");
      console.log(JSON.parse(manifest).version);
      return 0;
    }
    command = positionals[0];
    const inputs = positionals.slice(1);
    if (values.help || !command) {
      console.log(HELP);
      return 0;
    }
    if (command === "skill") {
      const skill = await readFile(new URL("../skills/ghostfile/SKILL.md", import.meta.url), "utf8");
      process.stdout.write(skill);
      return 0;
    }
    if (command !== "read" && command !== "clean" && command !== "check") {
      throw new UsageError(`Unknown command: ${command}`);
    }
    if (values.staged && command !== "check") throw new UsageError(`${command} does not accept --staged.`);
    if (values.staged && inputs.length > 0) throw new UsageError("--staged cannot be combined with file or folder paths.");
    if (inputs.length === 0 && !values.staged) throw new UsageError(`Give at least one file or folder to ${command}.`);
    if (command === "check") {
      const foreign = ["output", "remove", "keep", "dry-run", "force"].filter((name) => values[name] !== undefined);
      if (foreign.length > 0) throw new UsageError(`check does not accept --${foreign[0]}.`);
      const counted =
        values.categories !== undefined
          ? parseCategories(values.categories)
          : ((await policyCategories()) ?? new Set(CATEGORIES));
      if (values.staged) {
        if (!(await insideWorktree())) throw new UsageError("--staged needs a Git worktree.");
        const items = (await stagedFiles()).map((file) => ({ path: file.name, staged: file }));
        return await check(items, counted, values.json);
      }
      return await check(await planCheck(inputs), counted, values.json);
    }
    if (values.categories !== undefined) throw new UsageError(`${command} does not accept --categories.`);
    if (values.remove !== undefined && values.keep !== undefined) {
      throw new UsageError("Use --remove or --keep, not both.");
    }

    let remove;
    if (values.remove !== undefined) remove = parseCategories(values.remove);
    if (values.keep !== undefined) {
      const keep = parseCategories(values.keep);
      remove = new Set(CATEGORIES.filter((category) => !keep.has(category)));
    }

    const jobs = await plan(inputs, command === "clean" ? values.output : undefined);
    if (command === "read") return await read(jobs, values.json);
    return await clean(jobs, { remove, dryRun: values["dry-run"], force: values.force, json: values.json });
  } catch (error) {
    // Agents parse stdout, so a --json call always answers with JSON.
    const separator = argv.indexOf("--");
    const options = separator === -1 ? argv : argv.slice(0, separator);
    if (options.includes("--json")) console.log(JSON.stringify({ error: error.message }));
    // When parsing itself failed, look again, leniently, for the command.
    command ??= parseArgs({ args: argv, options: OPTIONS, strict: false }).positionals[0];
    const message = command === "check" ? checkText(error.message) : error.message;
    console.error(`ghostfile: ${message}`);
    return 2;
  } finally {
    await closeExiftool();
  }
}
