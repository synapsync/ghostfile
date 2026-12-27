import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { CATEGORIES, classifyKey, parseCategories } from "./categories.js";
import { alwaysDropped, cleanFile, kindOf, locationOf, readMetadata, readMetadataWithProbe, residual } from "./media.js";
import { closeExiftool, MissingTool } from "./tools.js";

const VIDEO_CONCURRENCY = Math.max(2, Math.min(os.availableParallelism?.() ?? os.cpus().length, 4));

async function runPool(items, concurrency, worker) {
  if (items.length === 0) return;
  let next = 0;
  let firstError = null;
  const count = Math.min(concurrency, items.length);
  const runners = Array.from({ length: count }, async () => {
    while (!firstError && next < items.length) {
      const item = items[next++];
      try {
        await worker(item);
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
  ghostfile skill                             Print the instructions for AI agents

Options for clean
  -o, --output <folder>   Where to write. Default: photo-clean.jpg next to the file,
                          or <folder>_clean/ for a folder
  -r, --remove <list>     Remove only these categories
  -k, --keep <list>       Remove everything except these categories
  -n, --dry-run           Show what would be written
  -f, --force             Overwrite existing cleaned copies

Common
  --json                  Machine-readable output, errors included
  -h, --help              This help
  -v, --version           Version

Categories: ${CATEGORIES.join(", ")}

Exit codes: 0 done, 1 some file failed or kept metadata, 2 nothing was done

Examples
  ghostfile read vacation.jpg
  ghostfile clean ~/Pictures/trip
  ghostfile clean photo.jpg --keep author,description
  ghostfile clean video.mov --remove location
`;

class UsageError extends Error {}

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

export async function main(argv) {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        output: { type: "string", short: "o" },
        remove: { type: "string", short: "r" },
        keep: { type: "string", short: "k" },
        "dry-run": { type: "boolean", short: "n" },
        force: { type: "boolean", short: "f" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });

    if (values.version) {
      const manifest = await readFile(new URL("../package.json", import.meta.url), "utf8");
      console.log(JSON.parse(manifest).version);
      return 0;
    }
    const [command, ...inputs] = positionals;
    if (values.help || !command) {
      console.log(HELP);
      return 0;
    }
    if (command === "skill") {
      const skill = await readFile(new URL("../skills/ghostfile/SKILL.md", import.meta.url), "utf8");
      process.stdout.write(skill);
      return 0;
    }
    if (command !== "read" && command !== "clean") throw new UsageError(`Unknown command: ${command}`);
    if (inputs.length === 0) throw new UsageError(`Give at least one file or folder to ${command}.`);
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
    if (argv.includes("--json")) console.log(JSON.stringify({ error: error.message }));
    console.error(`ghostfile: ${error.message}`);
    return 2;
  } finally {
    await closeExiftool();
  }
}
