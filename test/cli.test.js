import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

import { nextVersion } from "../scripts/next-version.js";
import { classifyKey, parseCategories } from "../src/categories.js";
import { verified } from "../src/ffmpeg-binaries.js";
import { imageDeleteArgs, probeFailure } from "../src/media.js";
import { exiftool, exiftoolInvocation } from "../src/tools.js";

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

const scratchDirs = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "ghostfile-test-"));
  scratchDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

const gitEnv = {
  ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_CONFIG_COUNT: "0", GIT_NO_REPLACE_OBJECTS: "",
};
delete gitEnv.GIT_CONFIG_PARAMETERS;
delete gitEnv.GIT_NO_REPLACE_OBJECTS;
const gitIn = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
const withTemp = (env, dir) => ({ ...env, TMPDIR: dir, TMP: dir, TEMP: dir });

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

test("PNG free text before a format chunk is still metadata", async () => {
  const png = join(scratch(), "before.png");
  const words = (...values) => Buffer.concat(values.map((value) => {
    const word = Buffer.alloc(4);
    word.writeUInt32BE(value);
    return word;
  }));
  writeFileSync(png, Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([words(1, 1), Buffer.from([8, 3, 0, 0, 0])])),
    // Spec allows text chunks before PLTE; a duplicate-key group hides this.
    chunk("tEXt", Buffer.from("Palette\0Ana Palette", "latin1")),
    chunk("PLTE", [255, 0, 0]),
    chunk("tRNS", [128]),
    chunk("IDAT", deflateSync(Buffer.from([0, 0]))),
    chunk("IEND", []),
  ]));

  const found = Object.fromEntries(read(png).fields.map((field) => [field.key, field.value]));
  assert.equal(found.Palette, "Ana Palette");

  const result = ghostfile("clean", png, "--remove", "other", "--json");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout)[0].residual, []);
  assert.deepEqual(keys(png.replace(/(\.\w+)$/, "-clean$1")), []);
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

test("exiftool gets non-ASCII arguments through stdin on Windows only", () => {
  const args = ["-charset", "filename=utf8", "#ñ.jpg", "C:\\a b\\ñ.jpg"];
  assert.deepEqual(exiftoolInvocation(args, "linux"), { args });
  assert.deepEqual(exiftoolInvocation(["-j", "a.jpg"], "win32"), { args: ["-j", "a.jpg"] });
  assert.equal(
    exiftoolInvocation(["-a", "-execute", "-b", "-common_args", "ñ.jpg"], "win32").input,
    "-a\nñ.jpg\n-execute\n-b\nñ.jpg\n",
  );
  assert.deepEqual(exiftoolInvocation(args, "win32"), {
    args: ["-@", "-"], input: "-charset\nfilename=utf8\n./#ñ.jpg\nC:\\a b\\ñ.jpg\n",
  });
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

test("check: MOV with a timecode track is readable", { skip: !hasFfmpeg }, () => {
  const video = join(scratch(), "timecode.mov");
  ffmpeg("-f", "lavfi", "-i", "color=s=64x64:d=1", "-c:v", "mpeg4", "-timecode", "01:00:00:00", video);
  const result = check(video, "--categories", "location");
  assert.equal(result.out[0].status, "clean");
  assert.equal(result.status, 0);
});

test("check: opaque video data tracks must be cleaned", { skip: !hasFfmpeg }, () => {
  const dir = scratch();
  const blob = join(dir, "telemetry.bin");
  const video = join(dir, "telemetry.mov");
  writeFileSync(blob, "synthetic telemetry");
  ffmpeg("-f", "lavfi", "-i", "color=s=32x32:r=5:d=1", "-f", "data", "-i", blob,
    "-map", "0:v", "-map", "1:0", "-c:v", "mpeg4", "-c:d", "copy", "-tag:d", "gpmd", video);

  const result = check(video, "--categories", "dates");
  assert.equal(result.status, 1);
  assert.equal(result.out[0].status, "error");
  assert.equal(result.out[0].error, "the file contains a data track that cannot be inspected; ghostfile clean removes it");
  assert.equal(ghostfile("clean", video).status, 0);

  const cleaned = join(dir, "telemetry-clean.mov");
  const streams = execFileSync("ffprobe", [
    "-v", "error", "-show_entries", "stream=codec_type", "-of", "json", cleaned,
  ], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(streams).streams.map((stream) => stream.codec_type), ["video"]);
  assert.equal(check(cleaned).status, 0);
});

test("check: unknown audio codec still allows inspection of MOV tags", { skip: !hasFfmpeg }, () => {
  const video = join(scratch(), "unknown-audio.mov");
  ffmpeg("-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "1", "-c:a", "pcm_s16le",
    "-metadata", "title=fixture", video);
  const bytes = readFileSync(video);
  const tag = bytes.indexOf("sowt");
  assert.ok(tag >= 0);
  bytes.write("zzzz", tag);
  writeFileSync(video, bytes);

  const filtered = check(video, "--categories", "location");
  assert.equal(filtered.out[0].status, "clean");
  assert.equal(filtered.status, 0);
  assert.equal(check(video).out[0].status, "dirty");
});

test("check: FLV with a corrupt first PreviousTagSize fails", { skip: !hasFfmpeg }, () => {
  const video = join(scratch(), "header.flv");
  ffmpeg("-f", "lavfi", "-i", "testsrc2=size=32x32:rate=5", "-t", "1", "-c:v", "flv", video);
  const bytes = readFileSync(video);
  assert.equal(bytes.readUInt32BE(9), 0);
  bytes[12] ^= 1;
  writeFileSync(video, bytes);
  const result = check(video, "--categories", "location");
  assert.equal(result.out[0].error, "the file is damaged or incomplete");
  assert.equal(result.status, 1);
});

test("check: FLV with a damaged onMetaData header is not a timecode stream", { skip: !hasFfmpeg }, () => {
  const video = join(scratch(), "metadata.flv");
  ffmpeg("-f", "lavfi", "-i", "testsrc2=size=32x32:rate=5", "-t", "1", "-c:v", "flv",
    "-metadata", "location=+40.7-074.0/", video);
  const bytes = readFileSync(video);
  const offset = bytes.indexOf("onMetaData");
  assert.ok(offset >= 0);
  bytes.fill(0, offset, offset + "onMetaData".length);
  writeFileSync(video, bytes);
  const result = check(video, "--categories", "location");
  assert.equal(result.out[0].error, "the file contains a data track that cannot be inspected; ghostfile clean removes it");
  assert.equal(result.status, 1);
});

test("check: MOV cut by five bytes fails on a partial UDTA atom", { skip: !hasFfmpeg }, () => {
  const video = join(scratch(), "partial-udta.mov");
  ffmpeg("-f", "lavfi", "-i", "testsrc2=size=32x32:rate=10", "-t", "1", "-c:v", "mpeg4",
    "-metadata", "title=fixture", video);
  writeFileSync(video, readFileSync(video).subarray(0, -5));
  const result = check(video, "--categories", "location");
  assert.equal(result.out[0].error, "the file is damaged or incomplete");
  assert.equal(result.status, 1);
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
    const r = spawnSync(process.execPath, [bin, "check", photo, "--json", ...args], { encoding: "utf8", cwd, env: gitEnv });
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
  const temp = scratch();
  const sh = (...args) => gitIn(repo, ...args);
  const run = (cwd, ...args) => {
    const r = spawnSync(process.execPath, [bin, "check", "--staged", "--json", ...args], {
      encoding: "utf8", cwd, env: withTemp(gitEnv, temp),
    });
    return { status: r.status, out: JSON.parse(r.stdout) };
  };
  sh("init", "-q");
  sh("config", "user.email", "t@example.com");
  sh("config", "user.name", "t");
  mkdirSync(join(repo, "sub dir"));
  assert.deepEqual(run(repo).out, [], "empty new repository");
  assert.equal(run(repo).status, 0);

  // Windows cannot put a tab or a newline in a file name.
  const name = process.platform === "win32" ? "-weird ñ.jpg" : "-we\tird\nñ.jpg";
  const dirty = join(repo, "sub dir", name);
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
    [`sub dir/${name}`, "dirty"],
  ]);
  assert.equal(run(repo, "--categories", "dates").status, 0);
  assert.equal(sh("status", "--porcelain=v1", "-z"), before, "index and tree untouched");

  // Missing on disk, renamed, deleted.
  sh("commit", "-qm", "one");
  sh("mv", "clean.jpg", "moved.jpg");
  sh("rm", "-qf", "--", `sub dir/${name}`);
  rmSync(join(repo, "moved.jpg"));
  const after = run(repo);
  assert.deepEqual(after.out.map((r) => [r.file, r.status]), [["moved.jpg", "clean"]]);
  assert.equal(after.status, 0);

  assert.deepEqual(readdirSync(temp), []);
});

test("check --staged: unreadable staged file, usage errors", async () => {
  const repo = scratch();
  const temp = scratch();
  const sh = (...args) => gitIn(repo, ...args);
  sh("init", "-q");
  writeFileSync(join(repo, "bad.jpg"), "not a jpeg");
  writeFileSync(join(repo, "ok.jpg"), PIXEL);
  sh("add", ".");
  const r = spawnSync(process.execPath, [bin, "check", "--staged", "--json"], {
    encoding: "utf8", cwd: repo, env: withTemp(gitEnv, temp),
  });
  assert.equal(r.status, 1);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.map((x) => [x.file, x.status]), [["bad.jpg", "error"], ["ok.jpg", "clean"]]);
  assert.deepEqual(readdirSync(temp), []);

  const outside = scratch();
  const bare = spawnSync(process.execPath, [bin, "check", "--staged", "--json"], { encoding: "utf8", cwd: outside });
  assert.equal(bare.status, 2);
  assert.ok(JSON.parse(bare.stdout).error);
  const withPath = spawnSync(process.execPath, [bin, "check", "--staged", "ok.jpg", "--json"], { encoding: "utf8", cwd: repo, env: gitEnv });
  assert.equal(withPath.status, 2);
  assert.ok(JSON.parse(withPath.stdout).error);
  assert.match(ghostfile("--help").stdout, /--staged/);
});

test("check --staged: a missing temp directory produces a fixed file error", () => {
  const repo = scratch();
  gitIn(repo, "init", "-q");
  writeFileSync(join(repo, "photo.jpg"), PIXEL);
  gitIn(repo, "add", "photo.jpg");
  const result = spawnSync(process.execPath, [bin, "check", "--staged", "--json"], {
    cwd: repo, encoding: "utf8", env: withTemp(gitEnv, join(repo, "private-missing-temp", "nested")),
  });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), [{
    file: "photo.jpg", status: "error", error: "could not create a temporary folder for the staged file",
  }]);
  assert.doesNotMatch(result.stdout + result.stderr, /private-missing-temp/);
});

test("check: control characters are escaped in text and preserved in JSON", { skip: process.platform === "win32" }, () => {
  const repo = scratch();
  gitIn(repo, "init", "-q");
  const name = "photo\nclean  forged\r\t\x1b[2J\u0085\u2028.jpg";
  const escaped = "photo\\nclean  forged\\r\\t\\u001b[2J\\u0085\\u2028.jpg";
  const photo = join(repo, name);
  writeFileSync(photo, PIXEL);
  gitIn(repo, "add", "--", name);
  for (const [args, expected, display] of [
    [[photo], photo, join(repo, escaped)],
    [["--staged"], name, escaped],
  ]) {
    const run = (...flags) => spawnSync(process.execPath, [bin, "check", ...args, ...flags], {
      cwd: repo, encoding: "utf8", env: gitEnv,
    });
    const normal = run();
    assert.equal(normal.status, 0);
    assert.equal(normal.stdout.split(/\r?\n/)[0], `clean  ${display}`);
    assert.doesNotMatch(normal.stdout, /[\r\t\x1b\u0085\u2028]/u);
    const json = run("--json");
    assert.equal(json.status, 0);
    assert.equal(JSON.parse(json.stdout)[0].file, expected);
  }

  const invalid = ghostfile("check", join(repo, "bad\npath.txt"));
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /bad\\npath\.txt/);
});

test("check: parse errors escape control characters", () => {
  const result = ghostfile("check", "--bad\x1b[2J\nclean fake.jpg");
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /--bad\\u001b\[2J\\nclean fake\.jpg/);
  assert.equal(result.stderr.trimEnd().split(/\r?\n/).length, 1);
  assert.doesNotMatch(result.stderr, /\x1b/);
  // Only check escapes: read keeps printing the message as it did.
  assert.match(ghostfile("read", "--bad\x1b[2J").stderr, /--bad\x1b\[2J/);
});

test("check: a Samsung Gallery trailer warning does not invalidate a JPEG", async () => {
  const photo = join(scratch(), "samsung.jpg");
  // Empty SEFH directory and a second footer with extra bytes, as handled by Samsung.pm.
  const trailer = Buffer.from("5345464865000000000000000c000000534546546a756e6b0a00000053454654", "hex");
  writeFileSync(photo, Buffer.concat([PIXEL, trailer]));
  const [validation] = JSON.parse(await exiftool(["-j", "-validate", "-Warning", photo]));
  assert.match(validation.Warning, /Trailer likely corrupted by Samsung Gallery/);
  const result = check(photo, "--categories", "location");
  assert.equal(result.out[0].status, "clean");
  assert.equal(result.status, 0);
});

test("check: JPEG without EOI is an error despite readable fields", () => {
  const dir = scratch();
  const photo = join(dir, "no-eoi.jpg");
  writeFileSync(photo, PIXEL.subarray(0, -2));
  assert.equal(check(photo).out[0].status, "error");
});

function ifdPointer(image, tag) {
  const tiff = image.indexOf("Exif\0\0") + 6;
  // ExifTool writes big-endian EXIF by default. Locate the pointer within IFD0.
  assert.equal(image.toString("ascii", tiff, tiff + 2), "MM");
  const ifd = tiff + image.readUInt32BE(tiff + 4);
  const count = image.readUInt16BE(ifd);
  const entries = Array.from({ length: count }, (_, index) => ifd + 2 + 12 * index);
  const pointer = entries.find((offset) => image.readUInt16BE(offset) === tag);
  assert.ok(pointer, "IFD pointer");
  assert.equal(image.readUInt16BE(pointer + 2), 4);
  return { tiff, pointer };
}

test("check: JPEG with a bad GPS pointer format fails", async () => {
  const photo = join(scratch(), "bad-gps.jpg");
  await makePhoto(photo);
  const image = readFileSync(photo);
  const { pointer } = ifdPointer(image, 0x8825);
  image.writeUInt16BE(255, pointer + 2);
  writeFileSync(photo, image);
  const result = check(photo, "--categories", "location");
  assert.equal(result.out[0].error, "the file is damaged or incomplete");
  assert.equal(result.status, 1);
});

test("check: an unread GPS directory fails in a path or in the index", async () => {
  const repo = scratch();
  const photo = join(repo, "gps.jpg");
  await makePhoto(photo);
  assert.equal(check(photo, "--categories", "location").out[0].status, "dirty");
  const image = readFileSync(photo);
  const { tiff, pointer } = ifdPointer(image, 0x8825);
  image.writeUInt16BE(0, tiff + image.readUInt32BE(pointer + 8));
  writeFileSync(photo, image);

  const [validation] = JSON.parse(await exiftool(["-j", "-validate", "-Warning", photo]));
  assert.match(validation.Warning, /Missing required JPEG GPS tag 0x0000 GPSVersionID/);
  assert.ok(keys(photo).every((key) => !key.startsWith("GPS")));

  gitIn(repo, "init", "-q");
  gitIn(repo, "add", "--", "gps.jpg");
  for (const [args, file] of [[[photo], photo], [["--staged"], "gps.jpg"]]) {
    const result = spawnSync(process.execPath, [bin, "check", "--json", "--categories", "location", ...args], {
      cwd: repo, env: gitEnv, encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [{
      file, status: "error", error: "the file could not be fully inspected",
    }]);
  }
});

test("check: an unread ExifIFD fails inspection", async () => {
  const photo = join(scratch(), "exif.jpg");
  writeFileSync(photo, PIXEL);
  await exiftool(["-overwrite_original", "-DateTimeOriginal=2026:12:24 10:00:00", photo]);
  assert.ok(keys(photo).includes("DateTimeOriginal"));
  const image = readFileSync(photo);
  const { tiff, pointer } = ifdPointer(image, 0x8769);
  image.writeUInt16BE(0, tiff + image.readUInt32BE(pointer + 8));
  writeFileSync(photo, image);

  const [validation] = JSON.parse(await exiftool(["-j", "-validate", "-Warning", photo]));
  assert.match(validation.Warning, /Missing required JPEG ExifIFD tag/);
  assert.ok(!keys(photo).includes("DateTimeOriginal"));
  const result = check(photo, "--categories", "dates");
  assert.equal(result.status, 1);
  assert.equal(result.out[0].error, "the file could not be fully inspected");
});

test("check: WebP with only its RIFF header fails validation", () => {
  const photo = join(scratch(), "header.webp");
  writeFileSync(photo, Buffer.from("524946469a00000057454250", "hex")); // Declares 162 bytes, has 12.
  const result = check(photo);
  assert.equal(result.out[0].error, "the file is damaged or incomplete");
  assert.equal(result.status, 1);
});

test("check: PNG with a wrong IHDR CRC is an error", () => {
  const dir = scratch();
  const photo = join(dir, "wrong-crc.png");
  const png = readFileSync(new URL("../assets/icon.png", import.meta.url));
  png[29] ^= 1; // First byte of the IHDR CRC.
  writeFileSync(photo, png);
  assert.equal(check(photo).out[0].status, "error");
});

test("check: PNG with a bad CRC and an unreadable chunk name fails", async () => {
  const photo = join(scratch(), "unnamed-chunk.png");
  writeFileSync(photo, readFileSync(new URL("../assets/icon.png", import.meta.url)));
  await exiftool(["-overwrite_original", "-GPSLatitude=40.7", "-GPSLatitudeRef=N", photo]);
  const png = readFileSync(photo);
  const offset = png.indexOf("eXIf");
  assert.ok(offset >= 0);
  png.fill(0, offset, offset + 4);
  writeFileSync(photo, png);
  const result = check(photo, "--categories", "location");
  assert.equal(result.out[0].error, "the file is damaged or incomplete");
  assert.equal(result.status, 1);
});

test("check: valid JPEG with EXIF conformance warnings keeps the read fields", async () => {
  const photo = join(scratch(), "camera.jpg");
  writeFileSync(photo, readFileSync(new URL("../assets/banner.jpg", import.meta.url)));
  await exiftool(["-overwrite_original", "-DateTimeOriginal=2026:12:24 10:00:00",
    "-IFD0:Artist=Ana", "-IFD1:Artist=Thumbnail", photo]);
  const [validation] = JSON.parse(await exiftool(["-j", "-G4", "-validate", "-Warning", photo]));
  assert.match(validation[":Warning"], /Missing required JPEG ExifIFD tag/);
  assert.deepEqual(check(photo).out[0].fields, read(photo).fields.map(({ key, category }) => ({ key, category })));
  assert.equal(check(photo, "--categories", "location").status, 0);

  const jpeg = readFileSync(photo);
  const caption = Buffer.from("comment after the scan");
  const marker = Buffer.from([0xff, 0xfe, 0, caption.length + 2]);
  writeFileSync(photo, Buffer.concat([jpeg.subarray(0, -2), marker, caption, jpeg.subarray(-2)]));
  assert.ok(!keys(photo).includes("Comment"));
  assert.deepEqual(check(photo).out[0].fields, read(photo).fields.map(({ key, category }) => ({ key, category })));
});

for (const substitution of ["tag", "replacement object"]) {
  test(`check --staged: a ${substitution} cannot redirect the index blob`, async () => {
    const repo = scratch();
    const git = (...args) => gitIn(repo, ...args);
    git("init", "-q", "--object-format=sha1");
    await makePhoto(join(repo, "gps.jpg"));
    writeFileSync(join(repo, "clean.jpg"), PIXEL);
    git("add", "--", "gps.jpg");
    const full = git("rev-parse", ":gps.jpg");
    const clean = git("hash-object", "-w", "clean.jpg");
    if (substitution === "tag") {
      const short = git("-c", "core.abbrev=12", "rev-parse", "--short", full);
      git("config", "core.abbrev", "12");
      git("tag", short, clean);
    } else {
      git("replace", full, clean);
    }
    const result = spawnSync(process.execPath, [
      bin, "check", "--staged", "--categories", "location", "--json",
    ], { cwd: repo, env: gitEnv, encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout);
    assert.equal(JSON.parse(result.stdout)[0].status, "dirty");
  });
}

test("check --staged: a missing promisor blob is never fetched", () => {
  const repo = scratch();
  const git = (...args) => gitIn(repo, ...args);
  git("init", "-q", "--object-format=sha1");
  writeFileSync(join(repo, "photo.jpg"), PIXEL);
  const oid = git("hash-object", "photo.jpg");
  git("update-index", "--add", "--cacheinfo", "100644", oid, "photo.jpg");
  git("config", "core.repositoryformatversion", "1");
  git("config", "extensions.partialClone", "origin");
  git("config", "remote.origin.promisor", "true");
  git("config", "remote.origin.url", join(repo, "missing-remote.git"));

  const trace = join(repo, "git-trace.log");
  const env = { ...gitEnv, GIT_TRACE: trace };
  delete env.GIT_NO_LAZY_FETCH;
  const result = spawnSync(process.execPath, [bin, "check", "--staged", "--json"], {
    cwd: repo, env, encoding: "utf8",
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [{
    file: "photo.jpg", status: "error", error: "the staged blob could not be read",
  }]);
  const log = readFileSync(trace, "utf8");
  assert.match(log, /built-in: git cat-file blob /);
  assert.doesNotMatch(log, /\b(?:fetch|upload-pack)\b/);
});

test("check --staged: intent-to-add leaves nothing to inspect", () => {
  const repo = scratch();
  gitIn(repo, "init", "-q");
  writeFileSync(join(repo, "intent.jpg"), PIXEL);
  gitIn(repo, "add", "-N", "--", "intent.jpg");
  const result = spawnSync(process.execPath, [bin, "check", "--staged", "--json"], {
    cwd: repo, env: gitEnv, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), []);
});

test("check: an empty argument never scans the current directory", () => {
  const cwd = scratch();
  writeFileSync(join(cwd, "photo.jpg"), PIXEL);
  const result = spawnSync(process.execPath, [bin, "check", "", "--json"], { cwd, encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.ok(JSON.parse(result.stdout).error);
});

function policyFixture() {
  const root = scratch();
  const cwd = join(root, "child");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "photo.jpg"), PIXEL);
  writeFileSync(join(root, ".ghostfile.json"), '{"categories":["location"]}');
  const path = join(cwd, ".ghostfile.json");
  const run = (...args) => spawnSync(process.execPath, [bin, "check", "photo.jpg", "--json", ...args], {
    cwd, encoding: "utf8", timeout: 3000, killSignal: "SIGKILL",
  });
  return { path, run };
}

test("check: a dangling nearest policy is an error unless overridden", { skip: process.platform === "win32" }, () => {
  const { path, run } = policyFixture();
  symlinkSync("missing.json", path);
  const result = run();
  assert.equal(result.status, 2, result.stdout);
  assert.match(JSON.parse(result.stdout).error, /\.ghostfile\.json/);
  assert.equal(run("--categories", "location").status, 0);
  writeFileSync(join(path, "..", "missing.json"), '{"categories":["location"]}');
  assert.equal(run().status, 0, "a link to a regular policy works");
});

test("check: a FIFO policy is rejected without waiting for a writer", { skip: process.platform === "win32" }, () => {
  const { path, run } = policyFixture();
  execFileSync("mkfifo", [path]);
  const result = run();
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stdout);
  assert.match(JSON.parse(result.stdout).error, /\.ghostfile\.json/);
});

test("check: an unreadable nearest policy produces a usage error", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, () => {
  const { path, run } = policyFixture();
  writeFileSync(path, '{"categories":["location"]}');
  chmodSync(path, 0);
  const result = run();
  assert.equal(result.status, 2, result.stdout);
  assert.match(JSON.parse(result.stdout).error, /\.ghostfile\.json/);
});

test("check: nearest policy may have a UTF-8 BOM", () => {
  const { path, run } = policyFixture();
  writeFileSync(path, '\uFEFF{"categories":["location"]}');
  const result = run();
  assert.equal(result.status, 0, result.stdout);
  assert.equal(JSON.parse(result.stdout)[0].status, "clean");
});

test("check: help and agent instructions explain policy and inspection limits", () => {
  const help = ghostfile("--help").stdout;
  const skill = ghostfile("skill").stdout;
  for (const doc of [help, skill]) {
    assert.match(doc, /\.ghostfile\.json/);
    assert.match(doc, /"categories"\s*:/);
    assert.match(doc, /frames/);
  }
  assert.match(skill, /missing supported (file|path)/i);
  assert.match(skill, /read.*clean.*download/i);
});

// Fake readers provide deterministic diagnostics and keep an inspection in
// progress long enough to deliver a signal. They are only used in these tests.
function fakeReader(name, source) {
  const cwd = scratch();
  const reader = join(cwd, `${name}.cjs`);
  writeFileSync(reader, source);
  writeFileSync(join(cwd, name), '#!/bin/sh\nexec "$GHOSTFILE_TEST_NODE" "$GHOSTFILE_TEST_READER" "$@"\n', { mode: 0o755 });
  const env = {
    ...gitEnv, PATH: cwd + delimiter + process.env.PATH,
    GHOSTFILE_TEST_NODE: process.execPath, GHOSTFILE_TEST_READER: reader, GHOSTFILE_NO_DOWNLOAD: "1",
  };
  const nodeArgs = [];
  if (name === "exiftool") {
    // Simulate the supported system fallback even when npm installed the optional reader.
    const preload = join(cwd, "no-vendored.cjs");
    writeFileSync(preload, `
      const Module = require("node:module");
      const resolve = Module._resolveFilename;
      Module._resolveFilename = function (name, ...args) {
        if (name === "exiftool-vendored.pl") throw new Error("optional dependency absent");
        return resolve.call(this, name, ...args);
      };
    `);
    nodeArgs.push("--require", preload);
  }
  return { cwd, env, nodeArgs };
}

function fakeExiftool(handlerSource) {
  return fakeReader("exiftool", `
    const handler = (args) => {
      ${handlerSource}
    };
    if (!process.argv.includes("-stay_open")) {
      const result = handler(process.argv.slice(2));
      process.stdout.write(result.stdout ?? "");
      process.stderr.write(result.stderr ?? "");
      process.exit(result.status ?? 0);
    }
    let buffer = "";
    let args = [];
    let waitingEcho = null;
    const echo = {};
    const send = (id) => {
      const result = handler(args);
      args = [];
      const status = result.status ?? 0;
      process.stdout.write(result.stdout ?? "");
      const marker = (format) => format.replace("\${status}", String(status));
      if (echo.echo3) process.stdout.write(marker(echo.echo3) + "\\n");
      process.stdout.write("{ready" + id + "}\\n");
      if (echo.echo4) process.stderr.write(marker(echo.echo4) + "\\n");
    };
    const line = (text) => {
      if (waitingEcho) {
        echo[waitingEcho] = text;
        waitingEcho = null;
        return;
      }
      if (text === "-echo3") {
        waitingEcho = "echo3";
        return;
      }
      if (text === "-echo4") {
        waitingEcho = "echo4";
        return;
      }
      if (text === "-stay_open") return;
      if (text === "False") process.exit(0);
      const execute = /^-execute(\\d+)$/.exec(text);
      if (execute) {
        send(execute[1]);
        return;
      }
      if (text !== "") args.push(text);
    };
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\\n")) >= 0) {
        const text = buffer.slice(0, newline).replace(/\\r$/, "");
        buffer = buffer.slice(newline + 1);
        line(text);
      }
    });
  `);
}

test("check: an unknown normal ExifTool warning fails even after a harmless warning", {
  skip: process.platform === "win32",
}, () => {
  const secret = "PRIVATE-caption-7b51";
  const { cwd, env, nodeArgs } = fakeExiftool(`
    if (args.includes("-validate")) {
      return { stdout: JSON.stringify([{ "ExifTool:Validate": "OK" }]) + "\\n" };
    }
    if (args.includes("-D")) {
      return { stdout: JSON.stringify([{
        "File:MIMEType": { id: "MIMEType", val: "image/jpeg" },
        "ExifTool:Warning": { id: "Warning", val: "Trailer likely corrupted by Samsung Gallery" },
        "Copy1:ExifTool:Warning": { id: "Warning", val: "[minor] Unexpected reader diagnostic ${secret}" },
      }]) + "\\n" };
    }
    return { stdout: JSON.stringify([{ MIMEType: "image/jpeg" }]) + "\\n" };
  `);
  writeFileSync(join(cwd, "private.jpg"), "");
  const result = spawnSync(process.execPath, [...nodeArgs, bin, "check", "private.jpg", "--json"], {
    cwd, env, encoding: "utf8",
  });
  assert.equal(result.status, 1, result.stdout);
  assert.equal(JSON.parse(result.stdout)[0].error, "the file could not be fully inspected");
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret));
});

for (const kind of ["Warning", "Error", "stderr"]) {
  test(`check: reader ${kind} never exposes a diagnostic value`, { skip: process.platform === "win32" }, () => {
    const secret = "PRIVATE-caption-7b51";
    const diagnostic = kind === "stderr" ? `[error] Invalid metadata: ${secret}` : `JPEG format error: ${secret}`;
    const video = kind === "stderr";
    const { cwd, env, nodeArgs } = video
      ? fakeReader("ffprobe", `
        console.log(JSON.stringify({ format: {}, streams: [{}] }));
        console.error(${JSON.stringify(diagnostic)});
      `)
      : fakeExiftool(`
        if (args.includes("-validate")) {
          return { stdout: JSON.stringify([{ "ExifTool:Validate": "OK" }]) + "\\n" };
        }
        const diagnostic = ${JSON.stringify(diagnostic)};
        if (args.includes("-D")) {
          return { stdout: JSON.stringify([{
            "File:MIMEType": { id: "MIMEType", val: "image/jpeg" },
            ["ExifTool:${kind}"]: { id: "${kind}", val: diagnostic },
          }]) + "\\n" };
        }
        return { stdout: JSON.stringify([{ MIMEType: "image/jpeg", ${kind}: diagnostic }]) + "\\n" };
      `);
    const file = video ? "private.mp4" : "private.jpg";
    writeFileSync(join(cwd, file), "");
    const results = [[], ["--json"]].map((args) => {
      const result = spawnSync(process.execPath, [...nodeArgs, bin, "check", file, ...args], {
        cwd, env, encoding: "utf8",
      });
      assert.equal(result.status, 1, result.stdout);
      if (args.length) assert.equal(JSON.parse(result.stdout)[0].status, "error");
      return result.stdout + result.stderr;
    });
    assert.doesNotMatch(results.join("\n"), new RegExp(secret));
  });
}

test("check: real MP4, MOV and Matroska truncations fail even when ffprobe exits 0", { skip: !hasFfmpeg }, () => {
  const dir = scratch();
  for (const [extension, marker, extra] of [
    ["mp4", Buffer.from("mdat"), 0],
    ["mov", Buffer.from("mdat"), 0],
    ["mkv", Buffer.from("1f43b675", "hex"), 4], // Matroska Cluster element ID.
  ]) {
    const full = join(dir, `full.${extension}`);
    const cut = join(dir, `cut.${extension}`);
    ffmpeg("-f", "lavfi", "-i", "testsrc2=size=32x32:rate=10", "-t", "1", "-c:v", "mpeg4",
      ...(extension === "mkv" ? [] : ["-movflags", "+faststart"]), full);
    const bytes = readFileSync(full);
    const offset = bytes.indexOf(marker);
    assert.ok(offset > 0);
    writeFileSync(cut, bytes.subarray(0, offset + extra));
    const probe = spawnSync("ffprobe", ["-v", "warning", "-show_format", "-show_streams", cut], { encoding: "utf8" });
    assert.equal(probe.status, 0, probe.stderr);
    assert.match(probe.stderr, extension === "mkv" ? /file ended prematurely/i : /partial file/i);
    const result = check(cut);
    assert.equal(result.out[0].status, "error");
    assert.equal(result.status, 1);
  }
});

const PROBE_CASES = [
  // Isolate the partial-file diagnostic from other warnings a real probe emits.
  ["[mov,mp4 @ 0x123] stream 0, offset 0x100: partial file", "error"],
  ["[mov @ 0x123] [info] invalid dates are displayed as text", "clean"],
  ["[mov @ 0x123] [warning] deprecated pixel format used", "clean"],
  ["[mov @ 0x123] [warning] Unsupported codec with id 0 for input stream 1", "clean"],
  ["[mov @ 0x123] [warning] Could not find codec parameters for stream 1 (Data: none)", "clean"],
  ["[warning] Unsupported codec with id 86125 for input stream 1", "clean", "audio", "apac"],
  ["[warning] Could not find codec parameters for stream 1 (Video: none (abcd / 0x64636261)): unspecified size", "clean", "video", "abcd"],
  ["[warning] Unsupported codec with id 0 for input stream 1", "clean", "subtitle", "text"],
  ["[warning] Unsupported codec with id 0 for input stream 2", "error", "audio", "apac", "the file could not be fully inspected"],
  ["[warning] Unsupported codec with id 0 for input stream 1", "error", "unknown", "abcd", "the file could not be fully inspected"],
  ["[warning] Unsupported codec with id 86125 for input stream 1\n[warning] Packet corrupt", "error", "audio", "apac", "the file is damaged or incomplete"],
  ["", "error", "data", "abcd", "the file contains a data track that cannot be inspected; ghostfile clean removes it"],
  ["[warning] Packet corrupt", "error", "data", "abcd", "the file is damaged or incomplete"],
  ["[mov @ 0x123] [warning] Estimating duration from bitrate, this may be inaccurate", "clean"],
  ["[mov @ 0x123] [warning] not enough frames to estimate rate; consider increasing probesize", "clean"],
  ["[mov @ 0x123] [warning] Unrecognized metadata reader diagnostic", "error"],
  ["[mov @ 0x123] [warning] Packet corrupt (stream = 0, dts = 25600)", "error"],
  ["[matroska @ 0x123] [warning] File ended prematurely", "error"],
  ["[matroska @ 0x123] [warning] Error reading header", "error"],
  ["[mov @ 0x123] [fatal] moov atom not found", "error"],
  // As ffmpeg prints them on Windows: bare hex addresses and CRLF.
  ["[mov,mp4,m4a,3gp,3g2,mj2 @ 000001F2A3B4C5D0] [warning] stream 0, timescale not set\r\n", "clean"],
  ["[mov @ 000001f2a3b4c5d0] [warning] Could not find codec parameters for stream 1 (Audio: none): unknown codec\r\nConsider increasing the value for the 'analyzeduration' (0) and 'probesize' (5000000) options\r\n", "clean", "audio", "zzzz"],
  ["[mov @ 000001f2a3b4c5d0] [warning] UDTA parsing failed retrying raw\r\n", "error", "video", "abcd", "the file is damaged or incomplete"],
  ["[flv @ 000001f2a3b4c5d0] [error] Read FLV header error, input file is not a standard flv format\r\n", "error", "video", "abcd", "the file is damaged or incomplete"],
];

const windowsStyle = (diagnostic) => diagnostic.replaceAll("@ 0x123]", "@ 000001F2A3B40123]").replace(/\r?\n/g, "\r\n");

test("check: every probe diagnostic is read the same on every platform", () => {
  for (const [diagnostic, status, codecType = "data", tag = "tmcd", error] of PROBE_CASES) {
    const data = { streams: [{ index: 1, codec_type: codecType, codec_tag_string: tag }] };
    for (const stderr of [diagnostic, windowsStyle(diagnostic)]) {
      const failure = probeFailure(stderr, data);
      assert.equal(failure ? "error" : "clean", status, JSON.stringify(stderr));
      if (error) assert.equal(failure, error, JSON.stringify(stderr));
    }
  }
});

test("check: a JPEG end marker warning is excused only for cover art", () => {
  const stderr = "[mjpeg @ 0x123] [warning] EOI missing, emulating\r\n";
  const video = { index: 0, codec_type: "video", codec_name: "mpeg4" };
  const jpeg = { index: 1, codec_type: "video", codec_name: "mjpeg" };
  const cover = { ...jpeg, disposition: { attached_pic: 1 } };
  assert.equal(probeFailure(stderr, { streams: [video, cover] }), undefined);
  for (const streams of [[video], [video, jpeg], [cover, { ...jpeg, index: 2 }]]) {
    assert.equal(probeFailure(stderr, { streams }), "the file could not be fully inspected");
  }
});

for (const [diagnostic, status, codecType = "data", tag = "tmcd", error] of PROBE_CASES) {
  test(`check: ${codecType}/${tag} with ${JSON.stringify(diagnostic)} is ${status}`, { skip: process.platform === "win32" }, () => {
    const { cwd, env } = fakeReader("ffprobe", `
      if (!process.argv.includes("-version")) {
        console.log(JSON.stringify({ format: {}, streams: ${JSON.stringify([
          { index: 1, codec_type: codecType, codec_tag_string: tag },
        ])} }));
        console.error(${JSON.stringify(diagnostic)});
      }
    `);
    // A bare MP4 header: exiftool is real here and refuses an empty file.
    writeFileSync(join(cwd, "clip.mp4"), Buffer.from("\0\0\0\x14ftypisom\0\0\x02\0isom", "latin1"));
    const result = spawnSync(process.execPath, [bin, "check", "clip.mp4", "--json"], { cwd, env, encoding: "utf8" });
    assert.equal(JSON.parse(result.stdout)[0].status, status);
    assert.equal(result.status, status === "error" ? 1 : 0);
    if (error) assert.equal(JSON.parse(result.stdout)[0].error, error);
  });
}

for (const command of ["read", "clean", "check"]) {
  test(`${command}: SIGTERM preserves the signal and cleans staged copies`, { skip: process.platform === "win32" }, async (t) => {
    const { cwd, env, nodeArgs } = fakeReader("exiftool", `
      const fs = require("node:fs");
      let buffer = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buffer += chunk;
        const lines = buffer.split("\\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (line.startsWith("/") && line.endsWith(".jpg") && !fs.existsSync("reader-ready")) {
            fs.writeFileSync("reader-ready", line);
          }
        }
      });
      process.stdin.resume();
      const timer = setInterval(() => {
        if (fs.existsSync("reader-release")) clearInterval(timer);
      }, 20);
      setTimeout(() => clearInterval(timer), 5000).unref();
    `);
    writeFileSync(join(cwd, "photo.jpg"), PIXEL);
    const temp = join(cwd, "temp");
    mkdirSync(temp);
    if (command === "check") {
      gitIn(cwd, "init", "-q");
      gitIn(cwd, "add", "--", "photo.jpg");
    }
    const child = spawn(process.execPath, [...nodeArgs, bin, command, command === "check" ? "--staged" : "photo.jpg"], {
      cwd, env: withTemp(env, temp), stdio: "ignore",
    });
    const exited = once(child, "exit");
    t.after(() => {
      child.kill("SIGKILL");
      writeFileSync(join(cwd, "reader-release"), "");
    });
    const ready = join(cwd, "reader-ready");
    const deadline = Date.now() + 4000;
    while ((!existsSync(ready) || !readFileSync(ready, "utf8")) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(existsSync(ready), "reader started");
    const input = readFileSync(ready, "utf8");
    if (command === "check") assert.ok(existsSync(input), "staged copy exists before SIGTERM");
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [null, "SIGTERM"]);
    assert.deepEqual(readdirSync(temp), []);
  });
}

const sameAsRead = (file) => {
  const result = check(file);
  assert.equal(result.out[0].status, "dirty", result.stdout ?? JSON.stringify(result.out));
  assert.deepEqual(result.out[0].fields.map(({ key }) => key).sort(), keys(file).sort(), file);
};

test("check: XMP and chapters count like any field read shows", { skip: !hasFfmpeg }, async () => {
  for (const extension of ["mp4", "mov", "mkv"]) {
    const chaptered = makeChapterVideo(scratch(), extension);
    sameAsRead(chaptered);
    assert.equal(check(chaptered, "--categories", "location").status, 0, extension);
  }

  const video = join(scratch(), "xmp.mp4");
  makePlainVideo(video);
  await exiftool(["-overwrite_original", "-XMP:GPSLatitude=40.7", "-XMP:GPSLongitude=-74", video]);
  sameAsRead(video);
  assert.equal(check(video, "--categories", "location").status, 1);
  assert.equal(ghostfile("clean", video).status, 0);
  assert.equal(check(cleanCopy(video)).status, 0);
});

test("check: attachments, cover art and broken XMP count under any selection", { skip: !hasFfmpeg }, async () => {
  const folder = scratch();
  const plain = join(folder, "plain.mp4");
  makePlainVideo(plain);
  const cover = join(folder, "cover.jpg");
  writeFileSync(cover, PIXEL);
  const notes = join(folder, "notes.txt");
  writeFileSync(notes, "home");
  const mkv = join(folder, "attached.mkv");
  ffmpeg("-i", plain, "-c", "copy", "-attach", notes, "-metadata:s:t:0", "mimetype=text/plain", mkv);
  // ffprobe warns "stream 0, timescale not set" for this valid file.
  const mp4 = join(folder, "covered.mp4");
  ffmpeg("-i", plain, "-i", cover, "-map", "0", "-map", "1", "-c", "copy", "-disposition:v:1", "attached_pic", mp4);
  const broken = join(folder, "broken.mp4");
  makePlainVideo(broken);
  await exiftool(["-overwrite_original", "-XMP:GPSLatitude=40.7", broken]);
  const bytes = readFileSync(broken);
  bytes.fill(1, bytes.indexOf("<x:xmpmeta"), bytes.indexOf("</x:xmpmeta>"));
  writeFileSync(broken, bytes);

  for (const video of [mkv, mp4, broken]) {
    sameAsRead(video);
    const result = check(video, "--categories", "location");
    assert.equal(result.out[0].status, "dirty", video);
    assert.equal(result.out[0].fields.length, 1, video);
    assert.equal(ghostfile("clean", video).status, 0);
    assert.equal(check(cleanCopy(video)).status, 0, video);
  }
});

test("check: a stale IPTC digest is not an error", async () => {
  const photo = join(scratch(), "iptc.jpg");
  writeFileSync(photo, PIXEL);
  await exiftool(["-overwrite_original", "-IPTC:Credit=Me", "-Photoshop:IPTCDigest=new", photo]);
  await exiftool(["-overwrite_original", "-IPTC:Keywords=trip", photo]);

  assert.equal(check(photo, "--categories", "location").status, 0);
  sameAsRead(photo);
  assert.ok(!keys(photo).includes("Warning"));
});

test("check: a field whose only copy is a duplicate is still listed", async () => {
  const photo = join(scratch(), "altitude.jpg");
  writeFileSync(photo, PIXEL);
  await exiftool(["-overwrite_original", "-GPSAltitude=1234.5", "-GPSAltitudeRef#=0", photo]);
  // An altitude of 0/0: exiftool lists it, under -a, only as a second copy.
  const bytes = readFileSync(photo);
  const rational = Buffer.from([0, 0, 0x09, 0xa5, 0, 0, 0, 2]);
  const offset = bytes.indexOf(rational);
  assert.ok(offset > 0);
  bytes.fill(0, offset, offset + rational.length);
  writeFileSync(photo, bytes);

  assert.ok(keys(photo).includes("GPSAltitude"));
  sameAsRead(photo);
});

const hasHeifEnc = spawnSync("heif-enc", ["--version"]).status === 0;

test("check: a HEIC with a colour description passes once cleaned", { skip: !hasHeifEnc }, async () => {
  const folder = scratch();
  const source = join(folder, "pixel.jpg");
  writeFileSync(source, PIXEL);
  const photo = join(folder, "photo.heic");
  execFileSync("heif-enc", [source, "-o", photo], { stdio: "ignore" });
  await exiftool(["-overwrite_original", "-Artist=Ana", photo]);

  assert.equal(check(photo).status, 1);
  assert.equal(ghostfile("clean", photo).status, 0);
  assert.equal(check(cleanCopy(photo)).status, 0, JSON.stringify(check(cleanCopy(photo)).out));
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
