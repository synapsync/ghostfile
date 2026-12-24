import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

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

// Tiny files made with ImageMagick: 2x2 pixels (HEIC: 96x64), no metadata, only
// the fields each format needs to be decoded (palette, animation, colour...).
const FORMAT_SAMPLES = {
  "gif":
    "R0lGODlhAgACAPAAAP8AAAAAACH/C05FVFNDQVBFMi4wAwECAAAh+QQACgAAACwAAAAAAgACAAACAoRRACH5BAAKAAAALAAAAAACAAIAgAAA/wAAAAIChFEAOw==",
  "webp":
    "UklGRsAAAABXRUJQVlA4WAoAAAACAAAAAQAAAQAAQU5JTQYAAAD/////AABBTk1GSAAAAAAAAAAAAAEAAAEAAGQAAAJWUDggMAAAANABAJ0BKgIAAgACADQloAJ0ugH4AAOwAP7wxAv/ILlhdcjX/yA/5Af8gP/48gAAAEFOTUZEAAAAAAAAAAAAAQAAAQAAZAAAAFZQOCAsAAAAlAEAnQEqAgACAAAANCWgAnS6AAOYAP75k2//kB//kB//kB//ID/iF3sgMAA=",
  "tif":
    "SUkqABYAAAB42vvPAAL/wSQAEfoB/xAAAAEDAAEAAAACAAAAAQEDAAEAAAACAAAAAgEDAAMAAADcAAAAAwEDAAEAAAAIAAAABgEDAAEAAAACAAAACgEDAAEAAAABAAAAEQEEAAEAAAAIAAAAEgEDAAEAAAABAAAAFQEDAAEAAAADAAAAFgEDAAEAAAACAAAAFwEEAAEAAAAOAAAAHAEDAAEAAAABAAAAKQEDAAIAAAAAAAEAPQEDAAEAAAACAAAAPgEFAAIAAAASAQAAPwEFAAYAAADiAAAAAAAAAAgACAAIAIXrUQAAAIAAw/WoAAAAAALNzEwAAAAAAc3MTAAAAIAAzcxMAAAAAAKPwvUAAAAAEDcaoAAAAAACK4cKAAAAIAA=",
  "jpg":
    "/9j/7gAOQWRvYmUAZAAAAAAC/9sAQwADAgICAgIDAgICAwMDAwQGBAQEBAQIBgYFBgkICgoJCAkJCgwPDAoLDgsJCQ0RDQ4PEBAREAoMEhMSEBMPEBAQ/9sAQwEDAwMEAwQIBAQIEAsJCxAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/8AAFAgAAgACBAERAAIRAQMRAQQRAP/EABUAAQEAAAAAAAAAAAAAAAAAAAgJ/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/EABUBAQEAAAAAAAAAAAAAAAAAAAcJ/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAA4EAQACEQMRBAAAPwA6AxVNVN//2Q==",
  "heic":
    "AAAAGGZ0eXBoZWl4AAAAAG1pZjFoZWl4AAABQW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAAImlsb2MAAAAAREAAAQABAAAAAAFhAAEAAAAAAAAAOwAAACNpaW5mAAAAAAABAAAAFWluZmUCAAAAAAEAAGh2YzEAAAAADnBpdG0AAAAAAAEAAADBaXBycAAAAKNpcGNvAAAAd2h2Y0MBBAgAAACZuAAAAAAe8AD8/fz8AAAPA2AAAQAXQAEMAf//BAgAAAMAmbgAAAMAAB66AkBhAAEAK0IBAQQIAAADAJm4AAADAAAeoDCBBFKW6kkprm4CGgwIAAADAMgAAAMACEBiAAEAB0QBwXKwIkAAAAAUaXNwZQAAAAAAAABgAAAAQAAAABBwaXhpAAAAAAMMDAwAAAAWaXBtYQAAAAAAAAABAAEDgQIDAAAAQ21kYXQAAAA3KAGvE4DlfHvqes9H/dol9Ssy3vwEzUzkZ0bgXRP5K9DB+ayaV67mgEVCqNFzU/2lXRqhK2B1wA==",
};

const CRC = Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit += 1) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), Buffer.from(data)]);
  let crc = 0xffffffff;
  for (const byte of body) crc = CRC[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  const frame = Buffer.alloc(body.length + 8);
  frame.writeUInt32BE(data.length, 0);
  body.copy(frame, 4);
  frame.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
  return frame;
}

/** A 1x1 palette PNG with every structural chunk, plus optional text chunks. */
function makePng(path, text = {}) {
  const words = (...values) => Buffer.concat(values.map((value) => {
    const word = Buffer.alloc(4);
    word.writeUInt32BE(value);
    return word;
  }));
  writeFileSync(path, Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([words(1, 1), Buffer.from([8, 3, 0, 0, 0])])),
    chunk("cHRM", words(31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000)),
    chunk("sBIT", [8, 8, 8]),
    chunk("PLTE", [255, 0, 0]),
    chunk("tRNS", [128]),
    chunk("bKGD", [0]),
    chunk("oFFs", Buffer.concat([words(0, 0), Buffer.from([0])])),
    ...Object.entries(text).map(([key, value]) => chunk("tEXt", Buffer.from(`${key}\0${value}`, "latin1"))),
    chunk("IDAT", deflateSync(Buffer.from([0, 0]))),
    chunk("IEND", []),
  ]));
}

test("fields that are part of the image format are not metadata", async () => {
  const folder = scratch();
  const files = Object.entries(FORMAT_SAMPLES).map(([extension, data]) => {
    const file = join(folder, `sample.${extension}`);
    writeFileSync(file, Buffer.from(data, "base64"));
    return file;
  });
  makePng(join(folder, "sample.png"));
  files.push(join(folder, "sample.png"));

  for (const file of files) {
    assert.deepEqual(keys(file), [], file);
    const result = ghostfile("clean", file);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(keys(file.replace(/(\.\w+)$/, "-clean$1")), [], file);
  }
});

test("free text under the name of a format field is still metadata", async () => {
  const folder = scratch();
  const png = join(folder, "text.png");
  const names = ["Palette", "Transparency", "BackgroundColor", "ImageWidth", "MajorBrand"];
  makePng(png, Object.fromEntries(names.map((name) => [name, `Ana ${name}`])));
  const xmp = join(folder, "xmp.gif");
  writeFileSync(xmp, Buffer.from(FORMAT_SAMPLES.gif, "base64"));
  await exiftool(["-overwrite_original", "-XMP-tiff:ImageWidth=999", "-Comment=hola", xmp]);

  const found = Object.fromEntries(read(png).fields.map((field) => [field.key, field.value]));
  for (const name of names) assert.equal(found[name], `Ana ${name}`);
  assert.ok(["Comment", "ImageWidth"].every((key) => keys(xmp).includes(key)));

  for (const file of [png, xmp]) {
    assert.equal(ghostfile("clean", file).status, 0);
    assert.deepEqual(keys(file.replace(/(\.\w+)$/, "-clean$1")), []);
  }
});

test("clean removes the tags exiftool -all= leaves in every TIFF page", async () => {
  const photo = join(scratch(), "scan.tif");
  writeFileSync(photo, Buffer.from(FORMAT_SAMPLES.tif, "base64"));
  await exiftool([
    "-overwrite_original", "-Make=Canon", "-Artist=Ana", "-Software=scanner", "-HostComputer=anas-pc",
    "-DocumentName=passport", "-ImageDescription=home", "-XPAuthor=Ana", photo,
  ]);

  const result = ghostfile("clean", photo);

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(keys(photo.replace(".tif", "-clean.tif")), []);
});

test("--keep removes XMP that shares its name with a format field", async () => {
  const photo = join(scratch(), "photo.jpg");
  await makePhoto(photo);
  await exiftool(["-overwrite_original", "-XMP-tiff:ImageWidth=999", photo]);

  const result = ghostfile("clean", photo, "--keep", "author", "--json");

  assert.equal(result.status, 0, result.stdout);
  assert.ok(JSON.parse(result.stdout)[0].removedFields.some((field) => field.key === "ImageWidth"));
  assert.deepEqual(keys(photo.replace(".jpg", "-clean.jpg")), ["Artist"]);
});

// ffmpeg cannot write telemetry tracks, so relabel the timecode track it can write.
function makeTrackVideo(path, type) {
  ffmpeg(
    "-f", "lavfi", "-i", "testsrc=size=64x64:rate=5", "-t", "1", "-c:v", "mpeg4",
    "-timecode", "01:02:03:04", path,
  );
  const bytes = readFileSync(path).toString("latin1");
  writeFileSync(path, Buffer.from(bytes.replaceAll("tmcd", type), "latin1"));
}

test("video: data tracks are reported and removed", { skip: !hasFfmpeg }, () => {
  for (const type of ["gpmd", "mebx"]) {
    const video = join(scratch(), "clip.mp4");
    makeTrackVideo(video, type);
    const field = read(video).fields.find(({ key }) => key.startsWith("data track"));
    assert.equal(field?.category, "other");
    assert.match(field.value, new RegExp(`^${type} `));
    assert.match(ghostfile("read", video).stdout, new RegExp(`data track \\(stream 1\\): ${type}`));

    // Dropped even when its category was not selected, and said so.
    const result = ghostfile("clean", video, "--remove", "location", "--json");
    assert.equal(result.status, 0, result.stdout);
    assert.ok(JSON.parse(result.stdout)[0].removedFields.some(({ key }) => key === field.key));
    assert.ok(!keys(video.replace(".mp4", "-clean.mp4")).some((key) => key.startsWith("data track")));
  }
});

test("video: a timecode track is shown as its timecode only", { skip: !hasFfmpeg }, () => {
  const video = join(scratch(), "clip.mp4");
  makeTrackVideo(video, "tmcd");
  assert.ok(keys(video).includes("timecode (stream 1)"));
  assert.ok(!keys(video).some((key) => key.startsWith("data track")));
});

function makePlainVideo(path, ...extra) {
  ffmpeg("-f", "lavfi", "-i", "testsrc=size=64x64:rate=5", ...extra, "-t", "1", "-c:v", "mpeg4", path);
}

/** Two chapters, the first one named; returns the video's path. */
function makeChapterVideo(folder, extension) {
  const chapters = join(folder, "chapters.txt");
  writeFileSync(chapters, [
    ";FFMETADATA1",
    "[CHAPTER]", "TIMEBASE=1/1000", "START=0", "END=500", "title=Home 12 Oak Street",
    "[CHAPTER]", "TIMEBASE=1/1000", "START=500", "END=1000", "",
  ].join("\n"));
  const video = join(folder, `chapters.${extension}`);
  ffmpeg(
    "-f", "lavfi", "-i", "testsrc=size=64x64:rate=5", "-i", chapters, "-map", "0",
    "-map_chapters", "1", "-t", "1", "-c:v", "mpeg4", video,
  );
  return video;
}

const fields = (file) => Object.fromEntries(read(file).fields.map((field) => [field.key, field.value]));
const cleanCopy = (file) => file.replace(/(\.\w+)$/, "-clean$1");

test("video: XMP is reported, with its location, and removed", { skip: !hasFfmpeg }, async () => {
  for (const extension of ["mp4", "mov"]) {
    const video = join(scratch(), `xmp.${extension}`);
    makePlainVideo(video);
    await exiftool([
      "-overwrite_original", "-XMP:GPSLatitude=40.7", "-XMP:GPSLongitude=-74", "-XMP:Creator=Ana", video,
    ]);

    const found = read(video);
    assert.deepEqual(found.location, { latitude: 40.7, longitude: -74 });
    const category = Object.fromEntries(found.fields.map((field) => [field.key, field.category]));
    assert.equal(category.GPSLatitude, "location");
    assert.equal(category.Creator, "author");

    assert.equal(ghostfile("clean", video).status, 0);
    assert.deepEqual(keys(cleanCopy(video)), []);

    // XMP cannot be kept in part: what is kept by category is still listed as removed.
    for (const selection of [["--remove", "location"], ["--keep", "author,location"]]) {
      const result = ghostfile("clean", video, ...selection, "--force", "--json");
      assert.equal(result.status, 0, result.stdout);
      const [{ removedFields, residual }] = JSON.parse(result.stdout);
      assert.deepEqual(residual, []);
      assert.ok(["GPSLatitude", "Creator"].every((key) => removedFields.some((field) => field.key === key)));
      assert.deepEqual(keys(cleanCopy(video)), []);
    }
  }
});

test("video: an XMP packet that cannot be decoded is still reported", { skip: !hasFfmpeg }, async () => {
  const video = join(scratch(), "broken.mp4");
  makePlainVideo(video);
  await exiftool(["-overwrite_original", "-XMP:GPSLatitude=40.7", video]);
  const bytes = readFileSync(video);
  const start = bytes.indexOf("<x:xmpmeta");
  const end = bytes.indexOf("</x:xmpmeta>");
  assert.ok(start > 0 && end > start);
  bytes.fill(1, start, end);
  writeFileSync(video, bytes);

  assert.ok(keys(video).includes("XMP"));
  assert.equal(ghostfile("clean", video).status, 0);
  assert.deepEqual(keys(cleanCopy(video)), []);
});

test("video: chapters are listed as chapters and removed", { skip: !hasFfmpeg }, () => {
  for (const extension of ["mp4", "mov", "mkv"]) {
    const video = makeChapterVideo(scratch(), extension);
    const found = fields(video);
    assert.equal(found["chapter 1"], "Home 12 Oak Street", extension);
    assert.equal(found["chapter 2"], "(untitled chapter marker)", extension);
    assert.ok(!keys(video).some((key) => key.startsWith("data track")), extension);

    const result = ghostfile("clean", video, "--remove", "location", "--json");
    assert.equal(result.status, 0, result.stdout);
    assert.ok(JSON.parse(result.stdout)[0].removedFields.some(({ key }) => key === "chapter 1"));
    assert.ok(!keys(cleanCopy(video)).some((key) => key.startsWith("chapter")), extension);
  }
});

test("video: attachments and cover art are listed and removed", { skip: !hasFfmpeg }, () => {
  const folder = scratch();
  const plain = join(folder, "plain.mp4");
  makePlainVideo(plain);
  const cover = join(folder, "cover.jpg");
  writeFileSync(cover, PIXEL);
  const notes = join(folder, "notes.txt");
  writeFileSync(notes, "home");
  const mkv = join(folder, "attached.mkv");
  ffmpeg(
    "-i", plain, "-c", "copy", "-attach", cover, "-metadata:s:t:0", "mimetype=image/jpeg",
    "-attach", notes, "-metadata:s:t:1", "mimetype=text/plain", mkv,
  );
  const mp4 = join(folder, "covered.mp4");
  ffmpeg("-i", plain, "-i", cover, "-map", "0", "-map", "1", "-c", "copy", "-disposition:v:1", "attached_pic", mp4);

  // On Windows ffmpeg stores the whole path as the name, so it is shown whole.
  assert.match(fields(mkv)["cover art (stream 1)"], /(^|\\)cover\.jpg \(image\/jpeg/);
  assert.match(fields(mkv)["attachment (stream 2)"], /(^|\\)notes\.txt \(text\/plain/);
  assert.ok("cover art (stream 1)" in fields(mp4));

  for (const video of [mkv, mp4]) {
    const result = ghostfile("clean", video, "--remove", "location", "--json");
    assert.equal(result.status, 0, result.stdout);
    const [{ removedFields }] = JSON.parse(result.stdout);
    assert.ok(removedFields.some(({ key }) => key.startsWith("cover art")));
    assert.ok(!keys(cleanCopy(video)).some((key) => /^(cover art|attachment)/.test(key)));
    assert.equal(ghostfile("clean", video, "--force").status, 0);
    assert.deepEqual(keys(cleanCopy(video)).filter((key) => !key.startsWith("DURATION")), []);
  }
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

const check = (...args) => {
  const result = ghostfile("check", ...args, "--json");
  return { status: result.status, out: JSON.parse(result.stdout) };
};

test("check: dirty, clean and categories", async () => {
  const dir = scratch();
  const photo = join(dir, "my photo ñ.jpg");
  await makePhoto(photo);
  const original = readFileSync(photo);

  const dirty = check(photo);
  assert.equal(dirty.status, 1);
  assert.equal(dirty.out[0].file, photo);
  assert.equal(dirty.out[0].status, "dirty");
  assert.ok(dirty.out[0].fields.some((f) => f.key === "Make" && f.category === "device"));
  assert.ok(dirty.out[0].fields.every((f) => Object.keys(f).sort().join() === "category,key"));
  assert.doesNotMatch(JSON.stringify(dirty.out), /Canon|hola|Ana/);

  const text = ghostfile("check", photo);
  assert.equal(text.status, 1);
  assert.match(text.stdout, /dirty/);
  assert.match(text.stdout, /location/);
  assert.doesNotMatch(text.stdout, /Canon|hola|Ana|40\.7/);

  const subset = check(photo, "--categories", " Dates , DESCRIPTION");
  assert.equal(subset.out[0].status, "dirty");
  assert.ok(subset.out[0].fields.every((f) => ["dates", "description"].includes(f.category)));

  assert.equal(ghostfile("clean", photo, "--keep", "author").status, 0);
  const cleaned = photo.replace(".jpg", "-clean.jpg");
  const filtered = check(cleaned, "--categories", "location,device");
  assert.equal(filtered.status, 0);
  assert.deepEqual(filtered.out[0], { file: cleaned, status: "clean", fields: [] });
  assert.equal(check(cleaned).status, 1);
  assert.deepEqual(readFileSync(photo), original);
  assert.ok(!existsSync(join(dir, "my photo ñ-clean-clean.jpg")));
});

test("check: usage errors and file errors", async () => {
  const dir = scratch();
  const photo = join(dir, "a.jpg");
  await makePhoto(photo);
  writeFileSync(join(dir, "notes.txt"), "x");
  symlinkSync(photo, join(dir, "link.jpg"));
  mkdirSync(join(dir, "empty"));

  for (const args of [
    [],
    [join(dir, "notes.txt")],
    [join(dir, "link.jpg")],
    [join(dir, "empty")],
    [photo, "--categories", "locatoin"],
    [photo, "--categories", " , "],
    [photo, "--remove", "dates"],
    [photo, "--output", dir],
  ]) {
    const result = ghostfile("check", ...args, "--json");
    assert.equal(result.status, 2, args.join(" "));
    assert.ok(JSON.parse(result.stdout).error);
  }
  assert.equal(ghostfile("read", photo, "--categories", "dates").status, 2);

  const missing = check(join(dir, "gone.jpg"), photo);
  assert.equal(missing.status, 1);
  assert.equal(missing.out[0].status, "error");
  assert.ok(missing.out[0].error);
  assert.equal(missing.out[1].status, "dirty");

  writeFileSync(join(dir, "fake.png"), "not an image");
  writeFileSync(join(dir, "truncated.jpg"), PIXEL.subarray(0, 60));
  const broken = check(join(dir, "fake.png"), join(dir, "truncated.jpg"));
  assert.equal(broken.status, 1);
  for (const item of broken.out) assert.equal(item.status, "error", JSON.stringify(item));
});

test("check: folders are scanned recursively; symlinks and other files ignored; -- works", async () => {
  const root = join(scratch(), "album");
  mkdirSync(join(root, "sub"), { recursive: true });
  await makePhoto(join(root, "sub", "-dash.jpg"));
  writeFileSync(join(root, "readme.txt"), "x");
  symlinkSync(join(root, "sub", "-dash.jpg"), join(root, "link.jpg"));

  const result = check(root);
  assert.deepEqual(result.out.map((item) => item.file), [join(root, "sub", "-dash.jpg")]);

  const spawned = spawnSync(process.execPath, [bin, "check", "--json", "--", "sub/-dash.jpg"], {
    encoding: "utf8", cwd: root,
  });
  assert.equal(spawned.status, 1);
  assert.equal(JSON.parse(spawned.stdout)[0].status, "dirty");
});

test("check: videos", { skip: !hasFfmpeg }, () => {
  const dir = scratch();
  const video = join(dir, "clip.mp4");
  ffmpeg("-f", "lavfi", "-i", "testsrc=size=64x64:rate=5", "-t", "1", "-c:v", "mpeg4", "-metadata", "title=Viaje", video);
  assert.equal(check(video).out[0].status, "dirty");
  assert.equal(check(video, "--categories", "location").status, 0);

  const bare = join(dir, "bare.mp4");
  ffmpeg("-i", video, "-map_metadata", "-1", "-c", "copy", "-fflags", "+bitexact", "-flags:v", "+bitexact", bare);
  assert.equal(check(bare).status, 0);

  writeFileSync(join(dir, "bad.mp4"), "not a video");
  assert.equal(check(join(dir, "bad.mp4")).out[0].status, "error");
});

test("check: help lists the command", () => {
  const help = ghostfile("--help").stdout;
  assert.match(help, /ghostfile check/);
  assert.match(help, /--categories/);
});

test("check: nearest .ghostfile.json policy", async () => {
  const root = scratch();
  const photo = join(root, "p.jpg");
  await makePhoto(photo);
  const sub = join(root, "a", "b");
  mkdirSync(sub, { recursive: true });
  const run = (cwd, ...args) => {
    const r = spawnSync(process.execPath, [bin, "check", photo, "--json", ...args], { encoding: "utf8", cwd });
    return { status: r.status, out: JSON.parse(r.stdout) };
  };
  const policy = (dir, text) => writeFileSync(join(dir, ".ghostfile.json"), text);

  assert.equal(run(sub).status, 1);
  policy(root, '{"categories":[" Location "]}');
  assert.equal(run(sub).status, 1);
  policy(join(root, "a"), '{"categories":["dates"]}');
  assert.equal(run(sub).status, 0, "nearest policy wins");
  assert.equal(run(sub, "--categories", "location").status, 1, "flag replaces policy");

  for (const bad of ["{", "[]", "{}", '{"categories":[]}', '{"categories":["location"],"x":1}',
    '{"categories":["nope"]}', '{"categories":["location,dates"]}', '{"categories":[1]}', '{"categories":"location"}']) {
    policy(join(root, "a"), bad);
    const r = run(sub);
    assert.equal(r.status, 2, bad);
    assert.ok(r.out.error, bad);
    assert.equal(run(sub, "--categories", "location").status, 1, "flag ignores bad policy");
    assert.equal(run(sub, "--categories", "nope").status, 2);
  }
  rmSync(join(root, "a", ".ghostfile.json"));
  mkdirSync(join(root, "a", ".ghostfile.json"));
  assert.equal(run(sub).status, 2);

  const r = spawnSync(process.execPath, [bin, "read", photo, "--json"], { encoding: "utf8", cwd: sub });
  assert.equal(r.status, 0);
});

test("check --staged: reads the index, not the disk", async () => {
  const repo = scratch();
  const sh = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  const run = (cwd, ...args) => {
    const r = spawnSync(process.execPath, [bin, "check", "--staged", "--json", ...args], { encoding: "utf8", cwd });
    return { status: r.status, out: JSON.parse(r.stdout) };
  };
  sh("init", "-q");
  sh("config", "user.email", "t@example.com");
  sh("config", "user.name", "t");
  mkdirSync(join(repo, "sub dir"));
  assert.deepEqual(run(repo).out, [], "empty new repository");
  assert.equal(run(repo).status, 0);

  const dirty = join(repo, "sub dir", "-we\tird\nñ.jpg");
  await makePhoto(dirty);
  const cleanPhoto = join(repo, "clean.jpg");
  writeFileSync(cleanPhoto, PIXEL);
  writeFileSync(join(repo, "notes.txt"), "x");
  writeFileSync(join(repo, "untracked.jpg"), PIXEL);
  sh("add", "--", "sub dir", "clean.jpg", "notes.txt");
  // Disk differs from the index: dirty file now clean, clean file now dirty.
  writeFileSync(dirty, PIXEL);
  await makePhoto(cleanPhoto);

  const before = sh("status", "--porcelain=v1", "-z");
  const result = run(join(repo, "sub dir"));
  assert.equal(result.status, 1);
  assert.deepEqual(result.out.map((r) => [r.file, r.status]), [
    ["clean.jpg", "clean"],
    ["sub dir/-we\tird\nñ.jpg", "dirty"],
  ]);
  assert.equal(run(repo, "--categories", "dates").status, 0);
  assert.equal(sh("status", "--porcelain=v1", "-z"), before, "index and tree untouched");

  // Missing on disk, renamed, deleted.
  sh("commit", "-qm", "one");
  sh("mv", "clean.jpg", "moved.jpg");
  sh("rm", "-qf", "--", "sub dir/-we\tird\nñ.jpg");
  rmSync(join(repo, "moved.jpg"));
  const after = run(repo);
  assert.deepEqual(after.out.map((r) => [r.file, r.status]), [["moved.jpg", "clean"]]);
  assert.equal(after.status, 0);

  const leftovers = readdirSyncTmp();
  assert.deepEqual(leftovers, []);
});

function readdirSyncTmp() {
  return readdirSync(tmpdir()).filter((name) => name.startsWith("ghostfile-staged-"));
}

test("check --staged: unreadable staged file, usage errors", async () => {
  const repo = scratch();
  const sh = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  sh("init", "-q");
  writeFileSync(join(repo, "bad.jpg"), "not a jpeg");
  writeFileSync(join(repo, "ok.jpg"), PIXEL);
  sh("add", ".");
  const r = spawnSync(process.execPath, [bin, "check", "--staged", "--json"], { encoding: "utf8", cwd: repo });
  assert.equal(r.status, 1);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.map((x) => [x.file, x.status]), [["bad.jpg", "error"], ["ok.jpg", "clean"]]);
  assert.deepEqual(readdirSyncTmp(), []);

  const outside = scratch();
  const bare = spawnSync(process.execPath, [bin, "check", "--staged", "--json"], { encoding: "utf8", cwd: outside });
  assert.equal(bare.status, 2);
  assert.ok(JSON.parse(bare.stdout).error);
  const withPath = spawnSync(process.execPath, [bin, "check", "--staged", "ok.jpg", "--json"], { encoding: "utf8", cwd: repo });
  assert.equal(withPath.status, 2);
  assert.ok(JSON.parse(withPath.stdout).error);
  assert.match(ghostfile("--help").stdout, /--staged/);
});
