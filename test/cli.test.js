import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { nextVersion } from "../scripts/next-version.js";
import { classifyKey, parseCategories } from "../src/categories.js";
import { verified } from "../src/ffmpeg-binaries.js";
import { imageDeleteArgs } from "../src/media.js";
import { exiftool } from "../src/tools.js";

const bin = fileURLToPath(new URL("../bin/ghostfile.js", import.meta.url));
const ghostfile = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" });
const read = (file) => JSON.parse(ghostfile("read", file, "--json").stdout)[0];
const keys = (file) => read(file).fields.map((field) => field.key);
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);

// 8x8 JPEG, so image tests need nothing but the bundled exiftool.
const PIXEL = Buffer.from(
  "/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABKAAEAAAAAAAAAAAAAAAAAAAAAAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgACAAIAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AAA//2Q==",
  "base64",
);

async function makePhoto(path) {
  writeFileSync(path, PIXEL);
  await exiftool([
    "-overwrite_original", "-Make=Canon", "-Artist=Ana", "-Comment=hola",
    "-GPSLatitude=40.7", "-GPSLatitudeRef=N", "-GPSLongitude=74", "-GPSLongitudeRef=W", path,
  ]);
}

const scratch = () => mkdtempSync(join(tmpdir(), "ghostfile-test-"));

test("rules.json is the same as the Python core's (npm run sync-rules)", () => {
  const core = new URL("../../core/src/metadata_remover/rules.json", import.meta.url);
  const copy = new URL("../src/rules.json", import.meta.url);
  assert.equal(readFileSync(copy, "utf8"), readFileSync(core, "utf8"));
});

test("classification matches the Python core", () => {
  const cases = new URL("../../core/tests/category_cases.json", import.meta.url);
  for (const [key, expected] of JSON.parse(readFileSync(cases, "utf8"))) {
    assert.equal(classifyKey(key), expected, key);
  }
});

test("unknown categories are rejected", () => {
  assert.throws(() => parseCategories("locatoin"), /Unknown categories/);
});

test("hostile tag names never reach exiftool", () => {
  const tags = { "XMP:Evil=-o": "x", "-execute": "y" };
  assert.deepEqual(imageDeleteArgs(tags, new Set(["other"])), []);
});

test("read reports fields and location; clean removes all and keeps the original", async () => {
  const photo = join(scratch(), "photo.jpg");
  await makePhoto(photo);
  assert.deepEqual(read(photo).location, { latitude: 40.7, longitude: -74 });
  const original = readFileSync(photo);

  const result = ghostfile("clean", photo);

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(keys(photo.replace(".jpg", "-clean.jpg")), []);
  assert.deepEqual(readFileSync(photo), original);
});

test("--keep removes everything else", async () => {
  const photo = join(scratch(), "photo.jpg");
  await makePhoto(photo);

  const result = ghostfile("clean", photo, "--keep", "author", "--json");
  assert.equal(result.status, 0);
  const [{ removed, removedFields }] = JSON.parse(result.stdout);

  assert.equal(removed, removedFields.length);
  assert.deepEqual(removedFields.find((field) => field.key === "Make"), {
    key: "Make", value: "Canon", category: "device",
  });
  assert.ok(!removedFields.some((field) => field.key === "Artist"), "kept fields are not reported");
  assert.deepEqual(keys(photo.replace(".jpg", "-clean.jpg")), ["Artist"]);
});

test("folders are mirrored and existing copies are not overwritten", async () => {
  const root = join(scratch(), "album");
  mkdirSync(join(root, "sub"), { recursive: true });
  await makePhoto(join(root, "sub", "a.jpg"));

  assert.equal(ghostfile("clean", root).status, 0);
  assert.ok(existsSync(join(`${root}_clean`, "sub", "a.jpg")));
  assert.equal(ghostfile("clean", root).status, 1);
  assert.equal(ghostfile("clean", root, "--force").status, 0);
});

test("usage errors exit with 2", () => {
  assert.equal(ghostfile("clean", "/does/not/exist.jpg").status, 2);
  assert.equal(ghostfile("clean", "x", "--keep", "author", "--remove", "dates").status, 2);
});

test("video: --remove location keeps the title", { skip: !hasFfmpeg }, () => {
  const video = join(scratch(), "clip.mp4");
  ffmpeg(
    "-f", "lavfi", "-i", "testsrc=size=64x64:rate=5", "-t", "1", "-c:v", "mpeg4",
    "-metadata", "title=Viaje", "-metadata", "location=+40.7000-074.0000/", video,
  );

  assert.equal(ghostfile("clean", video, "--remove", "location").status, 0);

  const cleaned = read(video.replace(".mp4", "-clean.mp4"));
  assert.equal(cleaned.location, null);
  assert.ok(cleaned.fields.some((field) => field.key === "title"));
});

test("with --json, errors are JSON too", () => {
  const result = ghostfile("read", "/does/not/exist.jpg", "--json");
  assert.equal(result.status, 2);
  assert.match(JSON.parse(result.stdout).error, /Not found/);
});

test("skill prints the agent instructions", () => {
  const result = ghostfile("skill");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^---\nname: ghostfile\n/);
});

test("a downloaded binary must match its pinned checksum", () => {
  const sha256OfAbc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  assert.equal(verified(Buffer.from("abc"), sha256OfAbc), true);
  assert.equal(verified(Buffer.from("abd"), sha256OfAbc), false);
});

test("a release gets the next patch only when the package changed", () => {
  assert.equal(nextVersion("0.1.0", "0.1.0", false), null);
  assert.equal(nextVersion("0.1.0", "0.1.3", true), "0.1.4");
  assert.equal(nextVersion("0.2.0", "0.1.3", true), "0.2.0");
});
