import { readFile, rm, writeFile } from "node:fs/promises";
import { extname } from "node:path";

import { CATEGORIES, classifyKey } from "./categories.js";
import rules from "./rules.js";
import { exiftool, ffmpeg, ffprobe } from "./tools.js";

const IMAGE_EXTS = new Set(rules.imageExtensions);
const VIDEO_EXTS = new Set(rules.videoExtensions);

export function kindOf(path) {
  const extension = extname(path).toLowerCase();
  if (IMAGE_EXTS.has(extension)) return "image";
  if (VIDEO_EXTS.has(extension)) return "video";
  return null;
}

// File system facts and encoding markers: not personal data, and they survive
// cleaning, so reporting them would make every file look dirty.
const STRUCTURAL_IMAGE = new Set(rules.structuralImageKeys);
const STRUCTURAL_VIDEO = new Set(rules.structuralVideoKeys);

// The ASF/WMV muxer always writes a creation_time, using the epoch as "unknown".
const isVideoMetadata = (key, value) =>
  !STRUCTURAL_VIDEO.has(key.toLowerCase()) &&
  !(key.toLowerCase() === "creation_time" && String(value).startsWith(rules.epochPlaceholder));

// A listed name is only structural when the image format wrote the field. XMP
// properties, PNG text chunks and HEIF key/value atoms can use any name and hold
// any text.
const PNG_CHUNKS = new Set(["PLTE", "tRNS", "bKGD", "sBIT", "oFFs"]);
const FREE_TEXT_GROUP = /^(XMP|Keys|ItemList|UserData)/;
const isFreeText = (group, id) =>
  FREE_TEXT_GROUP.test(group) ||
  (group.startsWith("PNG") && typeof id === "string" && !PNG_CHUNKS.has(id));

/** `tag` is "Group:Name" as printed by exiftool -G4:1; duplicates gain "CopyN:". */
function splitTag(tag) {
  const parts = String(tag).replace(/^Copy\d+:/, "").split(":");
  return parts.length > 1 ? [parts[0], parts.slice(1).join(":")] : ["", parts[0]];
}

/** `tag` is "Group:Name" as printed by exiftool -G4:1; `id` its tag ID (-D). */
function isStructural(tag, id) {
  const [group, name] = splitTag(tag);
  return STRUCTURAL_IMAGE.has(name) && !isFreeText(group, id);
}

// Every tag, duplicates included, with the group and ID that say where it is from.
const DETAILED = ["-a", "-G4:1", "-D"];

// Timecode tracks are left to their "timecode" tag. Any other data track is an
// unreadable payload (gpmd, mebx...) that clean always drops.
const isDataTrack = (stream) => stream.codec_type === "data" && stream.codec_tag_string !== "tmcd";

// Attached files and cover pictures are listed but not opened.
const isAttachment = (stream) =>
  stream.codec_type === "attachment" || Boolean(stream.disposition?.attached_pic);

// MP4 and MOV keep chapter titles in a text track, which ffprobe shows as data.
const isChapterTrack = (stream, chapterTracks) =>
  stream.codec_tag_string === "text" && chapterTracks.has(Number(stream.id));

function describeDataTrack({ codec_tag_string: tag, codec_name: codec }) {
  const type = /^[\w ]+$/.test(tag ?? "") ? tag.trim() : codec || "unknown type";
  return `${type} (not decoded; may record location or sensor readings)`;
}

function describeAttachment({ codec_name: codec, tags: { filename, mimetype } = {} }) {
  const type = mimetype || codec;
  return `${filename ? `${filename} ` : ""}(${type ? `${type}; ` : ""}contents not inspected)`;
}

// ffmpeg's readers miss the XMP in videos (GPS written by editing tools) and do
// not say which track holds the chapters; exiftool does both.
const VIDEO_EXIFTOOL_ARGS = ["-a", "-G4:1", "-XMP:all", "-XMP", "-ChapterListTrackID", "-Warning"];

function exiftoolFacts(tags) {
  const xmp = {};
  const chapterTracks = new Set();
  let packet = false;
  let damaged = false;
  for (const [tag, value] of Object.entries(tags)) {
    const [group, name] = splitTag(tag);
    if (name === "ChapterListTrackID") {
      for (const id of String(value).match(/\d+/g) ?? []) chapterTracks.add(Number(id));
    } else if (name === "Warning") {
      damaged ||= /XMP/.test(String(value));
    } else if (name === "XMP") {
      packet = true;
    } else if (group.startsWith("XMP")) {
      xmp[name] ??= value;
    }
  }
  // A packet that is there but did not decode must not read as clean.
  if (damaged || (packet && Object.keys(xmp).length === 0)) {
    xmp.XMP = "(XMP packet that could not be fully decoded)";
  }
  return { xmp, chapterTracks };
}

// Keys of the fields that a video remux drops whatever the selection.
const DROPPED = Symbol("dropped");
export const alwaysDropped = (metadata, key) => Boolean(metadata[DROPPED]?.has(key));

function videoMetadata(data, exiftoolTags) {
  const found = {};
  const dropped = new Set();
  const drop = (key, value) => {
    found[key] = value;
    dropped.add(key);
  };
  for (const [key, value] of Object.entries(data.format?.tags ?? {})) {
    if (isVideoMetadata(key, value)) found[key] = value;
  }
  const { xmp, chapterTracks } = exiftoolFacts(exiftoolTags);
  for (const [name, value] of Object.entries(xmp)) drop(name in found ? `XMP:${name}` : name, value);

  const chapters = data.chapters ?? [];
  chapters.forEach(({ tags = {} }, index) => {
    const entries = Object.entries(tags).filter(([, value]) => String(value) !== "");
    const text =
      entries.length === 1 && entries[0][0] === "title"
        ? entries[0][1]
        : entries.map(([key, value]) => `${key}: ${value}`).join("; ");
    drop(`chapter ${index + 1}`, text || "(untitled chapter marker)");
  });

  for (const stream of data.streams ?? []) {
    const attachment = isAttachment(stream);
    const suffix = `(stream ${stream.index})`;
    if (attachment) {
      const label = stream.codec_type === "attachment" ? "attachment" : "cover art";
      drop(`${label} ${suffix}`, describeAttachment(stream));
    } else if (isDataTrack(stream) && !(chapters.length && isChapterTrack(stream, chapterTracks))) {
      drop(`data track ${suffix}`, describeDataTrack(stream));
    }
    for (const [key, value] of Object.entries(stream.tags ?? {})) {
      // The attachment field already names the file and its type.
      if (attachment && (key === "filename" || key === "mimetype")) continue;
      if (isVideoMetadata(key, value)) found[`${key} ${suffix}`] = value;
    }
  }
  return Object.defineProperty(found, DROPPED, { value: dropped });
}

async function readImage(path, args = []) {
  const [data = {}] = JSON.parse((await exiftool(["-j", ...args, path])) || "[]");
  return data;
}

async function readImageMetadata(path) {
  const [data, detailed] = await Promise.all([readImage(path), readImage(path, DETAILED)]);
  const found = Object.fromEntries(Object.entries(data).filter(([key]) => !STRUCTURAL_IMAGE.has(key)));
  for (const [tag, { id, val } = {}] of Object.entries(detailed)) {
    const [, name] = splitTag(tag);
    if (STRUCTURAL_IMAGE.has(name) && !isStructural(tag, id)) found[name] = val;
  }
  return found;
}

export async function readMetadataWithProbe(path, kind) {
  if (kind === "image") {
    return { metadata: await readImageMetadata(path), probe: null };
  }
  const [probe, exiftoolTags] = await Promise.all([
    ffprobe(path),
    readImage(path, VIDEO_EXIFTOOL_ARGS),
  ]);
  return { metadata: videoMetadata(probe, exiftoolTags), probe };
}

export async function readMetadata(path, kind) {
  return (await readMetadataWithProbe(path, kind)).metadata;
}

export function locationOf(metadata) {
  const coordinate = (value, ref) => {
    const match = /(\d+)\s+deg\s+(\d+)'\s+([\d.]+)"\s*([NSEW])?/.exec(value ?? "");
    if (!match) return null;
    const decimal = Number(match[1]) + Number(match[2]) / 60 + Number(match[3]) / 3600;
    const hemisphere = String(ref || match[4] || "").charAt(0).toUpperCase();
    return Number((hemisphere === "S" || hemisphere === "W" ? -decimal : decimal).toFixed(6));
  };
  let latitude = coordinate(metadata.GPSLatitude, metadata.GPSLatitudeRef);
  let longitude = coordinate(metadata.GPSLongitude, metadata.GPSLongitudeRef);

  if (latitude === null || longitude === null) {
    // Videos store one ISO 6709 string: "+40.7000-074.0000/".
    const iso = /^([+-]\d{1,2}(?:\.\d+)?)([+-]\d{1,3}(?:\.\d+)?)(?:[+-]\d+(?:\.\d+)?)?\/?$/;
    const match = Object.entries(metadata)
      .filter(([key]) => /^(location|com\.apple\.quicktime\.location\.iso6709)/i.test(key))
      .map(([, value]) => iso.exec(String(value).trim()))
      .find(Boolean);
    if (!match) return null;
    latitude = Number(match[1]);
    longitude = Number(match[2]);
  }
  return { latitude, longitude };
}

const everything = (remove) => !remove || CATEGORIES.every((category) => remove.has(category));

// Tag names come from the (untrusted) file, so only plain names reach exiftool.
const SAFE_TAG = /^[A-Za-z0-9][\w.-]*(:[A-Za-z0-9][\w.-]*)?$/;

export function imageDeleteArgs(tags, remove) {
  const args = [];
  let gpsBlock = false;
  for (const key of Object.keys(tags)) {
    const [group, name] = splitTag(key);
    if (["Composite", "ExifTool", "System"].includes(group) || name === "SourceFile") continue;
    const target = group ? `${group}:${name}` : name;
    if (isStructural(key, tags[key]?.id) || !remove.has(classifyKey(key)) || !SAFE_TAG.test(target)) continue;
    // ExifTool cannot write a PNG text keyword that collides with a format
    // chunk name; those are dropped from the chunks directly in cleanFile.
    if (isPngTextCollision(group, name, tags[key]?.id)) continue;
    // Deleting tag by tag would leave GPSVersionID and the refs behind.
    if (group === "GPS") gpsBlock = true;
    else args.push(`-${target}=`);
  }
  if (gpsBlock) args.push("-GPS:all=");
  return args;
}

const isPngTextCollision = (group, name, id) =>
  group.startsWith("PNG") && STRUCTURAL_IMAGE.has(name) && isFreeText(group, id);

function pngTextStrip(tags, remove) {
  const strip = new Set();
  for (const key of Object.keys(tags)) {
    const [group, name] = splitTag(key);
    if (isPngTextCollision(group, name, tags[key]?.id) && remove.has(classifyKey(key))) strip.add(name);
  }
  return strip;
}

async function stripPngTextChunks(path, keywords) {
  const bytes = await readFile(path);
  const signature = Buffer.from("89504e470d0a1a0a", "hex");
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(signature)) return;
  const kept = [signature];
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) {
      kept.push(bytes.subarray(offset));
      break;
    }
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    let drop = false;
    if (type === "tEXt" || type === "zTXt" || type === "iTXt") {
      const data = bytes.subarray(offset + 8, offset + 8 + length);
      const zero = data.indexOf(0);
      const keyword = data.toString("latin1", 0, zero === -1 ? data.length : zero);
      drop = keywords.has(keyword);
    }
    if (!drop) kept.push(bytes.subarray(offset, end));
    offset = end;
  }
  await writeFile(path, Buffer.concat(kept));
}

// exiftool's -all= cannot drop the IFDs that hold a TIFF's image, so the tags
// that describe the file rather than its pixels are deleted one by one.
const TIFF_DESCRIPTIVE = new Set([
  "Artist", "CameraLabel", "CameraSerialNumber", "Copyright", "DocumentName", "HostComputer",
  "ImageDescription", "Make", "Model", "ModifyDate", "OriginalRawFileName", "PageName",
  "Rating", "RatingPercent", "ReelName", "SEMInfo", "Software", "TargetPrinter",
  "TimeZoneOffset", "UniqueCameraModel", "XPAuthor", "XPComment", "XPKeywords", "XPSubject",
  "XPTitle",
]);

function tiffDeleteArgs(tags) {
  return Object.keys(tags)
    .filter((key) => {
      const [group, name] = splitTag(key);
      return /^(IFD|SubIFD)\d*$/.test(group) && TIFF_DESCRIPTIVE.has(name);
    })
    .map((key) => `-${splitTag(key).filter(Boolean).join(":")}=`);
}

async function videoKeptArgs(path, remove, keepSubtitles, probe) {
  const data = probe ?? (await ffprobe(path));
  const args = [];
  const keep = (key, value) =>
    !key.includes("=") && isVideoMetadata(key, value) && !remove.has(classifyKey(key));

  for (const [key, value] of Object.entries(data.format?.tags ?? {})) {
    if (keep(key, value)) args.push("-metadata", `${key}=${value}`);
  }
  // Output stream order follows the -map order below: video, audio, subtitles.
  const streams = data.streams ?? [];
  const ordered = [
    ...streams.filter((s) => s.codec_type === "video" && !s.disposition?.attached_pic),
    ...streams.filter((s) => s.codec_type === "audio"),
    ...(keepSubtitles ? streams.filter((s) => s.codec_type === "subtitle") : []),
  ];
  ordered.forEach((stream, index) => {
    for (const [key, value] of Object.entries(stream.tags ?? {})) {
      if (keep(key, value)) args.push(`-metadata:s:${index}`, `${key}=${value}`);
    }
  });
  return args;
}

/**
 * Write a cleaned copy of `source` to `target` (which must not exist).
 * `remove` is a Set of categories; leave it out to remove everything.
 */
export async function cleanFile(source, target, kind, remove, { probe } = {}) {
  try {
    if (kind === "image") {
      if (everything(remove)) {
        const tiff = [".tif", ".tiff"].includes(extname(source).toLowerCase());
        const extra = tiff ? tiffDeleteArgs(await readImage(source, DETAILED)) : [];
        await exiftool(["-all=", ...extra, "-tagsfromfile", "@", "-Orientation", "-o", target, source]);
        return;
      }
      const detailed = await readImage(source, DETAILED);
      const strip = pngTextStrip(detailed, remove);
      await exiftool([...imageDeleteArgs(detailed, remove), "-o", target, source]);
      if (strip.size > 0) await stripPngTextChunks(target, strip);
      return;
    }
    const keepSubtitles = [".mkv", ".webm"].includes(extname(target).toLowerCase());
    // Data tracks (and MP4 subtitle tracks) can carry GPS telemetry: left out.
    const maps = ["-map", "0:V?", "-map", "0:a?", ...(keepSubtitles ? ["-map", "0:s?"] : [])];
    const kept = everything(remove) ? [] : await videoKeptArgs(source, remove, keepSubtitles, probe);
    await ffmpeg(source, [
      ...maps, "-map_metadata", "-1", ...kept, "-map_chapters", "-1",
      "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact",
      "-c", "copy", target,
    ]);
  } catch (error) {
    await rm(target, { force: true }); // never leave a half-written "clean" file
    throw error;
  }
}

/** Fields that should be gone from a cleaned file but are not. */
export async function residual(path, kind, remove) {
  const left = await readMetadata(path, kind);
  if (everything(remove)) return Object.keys(left);
  return Object.keys(left).filter((key) => alwaysDropped(left, key) || remove.has(classifyKey(key)));
}
