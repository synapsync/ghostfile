import { rm } from "node:fs/promises";
import { extname } from "node:path";

import { CATEGORIES, classifyKey } from "./categories.js";
import rules from "./rules.js";
import { exiftool, exiftoolCapture, ffmpeg, ffprobe, ffprobeCapture } from "./tools.js";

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

/** `tag` is "Group:Name" as printed by exiftool -G1; `id` its tag ID (-D). */
function isStructural(tag, id) {
  const [group, name] = tag.includes(":") ? tag.split(":") : ["", tag];
  return STRUCTURAL_IMAGE.has(name) && !isFreeText(group, id);
}

// Every tag, duplicates included, with the group and ID that say where it is from.
const DETAILED = ["-a", "-G1", "-D"];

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
const VIDEO_EXIFTOOL_ARGS = ["-a", "-G1", "-XMP:all", "-XMP", "-ChapterListTrackID", "-Warning"];

function exiftoolFacts(tags) {
  const xmp = {};
  const chapterTracks = new Set();
  let packet = false;
  let damaged = false;
  for (const [tag, value] of Object.entries(tags)) {
    const [group, name] = tag.split(":");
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

export async function readMetadata(path, kind) {
  if (kind === "image") {
    const [data, detailed] = await Promise.all([readImage(path), readImage(path, DETAILED)]);
    const found = Object.fromEntries(Object.entries(data).filter(([key]) => !STRUCTURAL_IMAGE.has(key)));
    for (const [tag, { id, val } = {}] of Object.entries(detailed)) {
      const name = tag.split(":").pop();
      if (STRUCTURAL_IMAGE.has(name) && !isStructural(tag, id)) found[name] = val;
    }
    return found;
  }
  const data = await ffprobe(path);
  return videoMetadata(data, await readImage(path, VIDEO_EXIFTOOL_ARGS));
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
    const [group, name] = key.includes(":") ? key.split(":") : ["", key];
    if (["Composite", "ExifTool", "System"].includes(group) || name === "SourceFile") continue;
    if (isStructural(key, tags[key]?.id) || !remove.has(classifyKey(key)) || !SAFE_TAG.test(key)) continue;
    // Deleting tag by tag would leave GPSVersionID and the refs behind.
    if (group === "GPS") gpsBlock = true;
    else args.push(`-${key}=`);
  }
  if (gpsBlock) args.push("-GPS:all=");
  return args;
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
      const [group, name] = key.split(":");
      return /^(IFD|SubIFD)\d*$/.test(group) && TIFF_DESCRIPTIVE.has(name);
    })
    .map((key) => `-${key}=`);
}

async function videoKeptArgs(path, remove, keepSubtitles) {
  const data = await ffprobe(path);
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
export async function cleanFile(source, target, kind, remove) {
  try {
    if (kind === "image") {
      let args;
      if (everything(remove)) {
        const tiff = [".tif", ".tiff"].includes(extname(source).toLowerCase());
        const extra = tiff ? tiffDeleteArgs(await readImage(source, DETAILED)) : [];
        args = ["-all=", ...extra, "-tagsfromfile", "@", "-Orientation"];
      } else {
        args = imageDeleteArgs(await readImage(source, DETAILED), remove);
      }
      await exiftool([...args, "-o", target, source]);
      return;
    }
    const keepSubtitles = [".mkv", ".webm"].includes(extname(target).toLowerCase());
    // Data tracks (and MP4 subtitle tracks) can carry GPS telemetry: left out.
    const maps = ["-map", "0:V?", "-map", "0:a?", ...(keepSubtitles ? ["-map", "0:s?"] : [])];
    const kept = everything(remove) ? [] : await videoKeptArgs(source, remove, keepSubtitles);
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

// Match failures of the image structure or its metadata reader. Warnings about
// optional parts (maker notes, color profiles and trailers) can accompany a
// readable image. ExifTool also reports missing recommended tags under -validate.
const IMAGE_DAMAGE = [
  /^(?:JPEG format error|Missing JPEG (?:SOI|SOS|EOI)|Missing PNG IEND|Bad CRC for \w+ chunk)\b/i,
  /^(?:Truncated (?:PNG|MNG|JNG) (?:image|\w+ chunk)|Corrupted (?:PNG|MNG|JNG) image|Invalid (?:PNG|MNG|JNG) chunk size)\b/i,
  /^(?:Truncated data|(?:PNG|MNG|JNG) image did not start with|Invalid (?:IHDR|PLTE|IDAT|IEND) chunk)\b/i,
  /^(?:Seek error|Error seeking (?:in file|to end of file)|Error reading RIFF file|Invalid chunk length)\b/i,
  /^(?:Bad (?:IFD0|ExifIFD|GPS) directory|Short directory size for (?:IFD0|ExifIFD|GPS)|Invalid offset for (?:IFD0|ExifIFD|GPS))\b/i,
  /^IFD0:(?:StripOffsets|TileOffsets)(?:\+\w+)? (?:is|runs) past end of file\b/i,
  /^(?:Invalid (?:atom|extended) size|Truncated atom header|Truncated '[^']+' data)\b/i,
];

function imageProblem(note) {
  const message = note.replace(/^\[minor\]\s*/i, "");
  return IMAGE_DAMAGE.some((pattern) => pattern.test(message));
}

const asList = (value) => (value === undefined ? [] : [value].flat().map(String));

// At warning level, look for an actual read failure or damage to the container.
// A codec or a probing limitation alone says nothing about container integrity.
const VIDEO_DAMAGE = [
  /^(?:stream \d+, offset \S+: )?partial file\b/i,
  /^(?:file ended prematurely|unexpected end of file|premature end of file|packet corrupt|corrupt(?:ed)? (?:file|packet|header)|truncated (?:file|packet|header|atom)|moov atom not found)\b/i,
  /^(?:error reading (?:header|packet|file)|(?:could not|failed to) read (?:the )?(?:header|packet|atom|file)|read error|input\/output error)\b/i,
  /^(?:invalid (?:atom size|EBML (?:header|number))|EBML header parsing failed|element at .* exceeds containing master element)\b/i,
];

function videoProblem(line) {
  const prefixes = line.match(/^(?:\s*\[[^\]]*\])*/)[0];
  if (/\[(?:fatal|panic|error)\]/i.test(prefixes)) return true;
  if (/\[(?:info|verbose|debug|trace)\]/i.test(prefixes)) return false;
  const message = line.slice(prefixes.length).trimStart();
  return VIDEO_DAMAGE.some((pattern) => pattern.test(message));
}

/**
 * Count the metadata of a file without writing anything or downloading tools.
 * Resolves to the reportable `{ key: value }` pairs; throws when the file is
 * unreadable or invalid, or the reader could not complete the inspection.
 */
export async function inspectFile(path, kind) {
  const unreadable = "the file could not be read";
  const malformed = "the file is malformed or truncated";
  if (kind === "image") {
    // Validation can discover additional tags. Keep the normal read and the
    // validation separate, sharing a process. Family 4 preserves duplicate warnings.
    const { stdout, stderr, code } = await exiftoolCapture([
      "-j", "-echo3", "ghostfile-validation ${status}", "-execute",
      "-j", "-a", "-G4", "-validate", "-Warning", "-Error",
      "-common_args", "-charset", "filename=utf8", path,
    ]);
    const [metadataJson, readCode, validationJson] = stdout.split(/\r?\nghostfile-validation (\d+)\r?\n/);
    let data;
    let validation;
    try {
      [data] = JSON.parse(metadataJson);
      [validation] = JSON.parse(validationJson);
    } catch {
      throw new Error(unreadable);
    }
    if (!data || !validation || readCode !== "0" || data.Error !== undefined || /^Error:/im.test(stderr)) {
      throw new Error(unreadable);
    }
    const warnings = asList(data.Warning);
    for (const [name, value] of Object.entries(validation)) {
      if (/(?:^|:)Error$/.test(name)) throw new Error(unreadable);
      if (/(?:^|:)Warning$/.test(name)) warnings.push(...asList(value));
    }
    if (warnings.some(imageProblem)) {
      throw new Error(malformed);
    }
    // Some ExifTool versions use exit 1 for validation warnings.
    if (code !== 0 && !(code === 1 && warnings.length)) throw new Error(unreadable);
    if (!/^image\//.test(String(data.MIMEType))) throw new Error("not a valid image");
    const { Warning, ...fields } = data;
    return Object.fromEntries(Object.entries(fields).filter(([key]) => !STRUCTURAL_IMAGE.has(key)));
  }

  const { stdout, stderr, code } = await ffprobeCapture(path);
  if (code !== 0) throw new Error(unreadable);
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new Error(unreadable);
  }
  if (stderr.split("\n").some(videoProblem)) throw new Error(malformed);
  if (!data?.format || (data.streams ?? []).length === 0) throw new Error("no readable streams found");
  return videoMetadata(data, {});
}
