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

test("every known key lands in its category", () => {
  const cases = new URL("./category_cases.json", import.meta.url);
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

test("mixed batch preserves order and keeps working after errors", { skip: !hasFfmpeg }, async () => {
  const root = join(scratch(), "mixed");
  const out = `${root}_out`;
  mkdirSync(root, { recursive: true });
  await makePhoto(join(root, "a.jpg"));
  writeFileSync(join(root, "b-bad.jpg"), "not a jpeg");
  await makePhoto(join(root, "c.jpg"));
  writeFileSync(join(root, "d-bad.mp4"), "not a video");
  const video = join(root, "e.mp4");
  ffmpeg(
    "-f", "lavfi", "-i", "testsrc=size=64x64:rate=5", "-t", "1", "-c:v", "mpeg4",
    "-metadata", "title=Viaje", "-metadata", "location=+40.7000-074.0000/", video,
  );

  const readResult = ghostfile("read", root, "--json");
  assert.equal(readResult.status, 1, readResult.stdout + readResult.stderr);
  const readEntries = JSON.parse(readResult.stdout);
  assert.deepEqual(
    readEntries.map((entry) => entry.file),
    ["a.jpg", "b-bad.jpg", "c.jpg", "d-bad.mp4", "e.mp4"].map((name) => join(root, name)),
  );
  assert.deepEqual(readEntries[0].location, { latitude: 40.7, longitude: -74 });
  assert.deepEqual(readEntries[2].location, { latitude: 40.7, longitude: -74 });
  assert.ok(readEntries[3].error, "corrupt video should report an error");
  assert.deepEqual(readEntries[4].location, { latitude: 40.7, longitude: -74 });

  const cleanAllResult = ghostfile("clean", root, "-o", out, "--json");
  assert.equal(cleanAllResult.status, 1, cleanAllResult.stdout + cleanAllResult.stderr);
  const cleanAllEntries = JSON.parse(cleanAllResult.stdout);
  assert.deepEqual(
    cleanAllEntries.map((entry) => entry.file),
    ["a.jpg", "b-bad.jpg", "c.jpg", "d-bad.mp4", "e.mp4"].map((name) => join(root, name)),
  );
  assert.ok(cleanAllEntries[1].error, "corrupt photo should report an error");
  assert.ok(cleanAllEntries[3].error, "corrupt video should report an error");
  for (const name of ["a.jpg", "c.jpg", "e.mp4"]) {
    assert.deepEqual(keys(join(out, name)), []);
  }

  const outPartial = `${root}_partial`;
  const cleanResult = ghostfile("clean", root, "-o", outPartial, "--remove", "location", "--json");
  assert.equal(cleanResult.status, 1, cleanResult.stdout + cleanResult.stderr);
  const cleanEntries = JSON.parse(cleanResult.stdout);
  assert.ok(cleanEntries[3].error, "corrupt video should report an error");
  for (const name of ["a.jpg", "c.jpg"]) {
    const cleaned = read(join(outPartial, name));
    assert.equal(cleaned.location, null);
    assert.ok(cleaned.fields.some((field) => field.key === "Artist"));
  }
  const cleanedVideo = read(join(outPartial, "e.mp4"));
  assert.equal(cleanedVideo.location, null);
  assert.ok(cleanedVideo.fields.some((field) => field.key === "title"));
});

test("tricky filenames with spaces, # and Unicode work", async () => {
  const photo = join(scratch(), "#café photo.jpg");
  await makePhoto(photo);

  const before = read(photo);
  assert.deepEqual(before.location, { latitude: 40.7, longitude: -74 });

  const cleaned = ghostfile("clean", photo, "--json");
  assert.equal(cleaned.status, 0, cleaned.stdout + cleaned.stderr);
  const [{ output, residual }] = JSON.parse(cleaned.stdout);
  assert.deepEqual(residual, []);
  assert.deepEqual(keys(output), []);
});

test("filenames with newlines fall back cleanly from stay_open", { skip: process.platform === "win32" }, async () => {
  const photo = join(scratch(), "line1\nline2.jpg");
  await makePhoto(photo);

  assert.deepEqual(read(photo).location, { latitude: 40.7, longitude: -74 });
  const cleaned = ghostfile("clean", photo, "--json");
  assert.equal(cleaned.status, 0, cleaned.stdout + cleaned.stderr);
  const [{ output, residual }] = JSON.parse(cleaned.stdout);
  assert.deepEqual(residual, []);
  assert.deepEqual(keys(output), []);
});
