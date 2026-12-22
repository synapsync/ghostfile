import { rm } from "node:fs/promises";
import { extname } from "node:path";

import { CATEGORIES, classifyKey } from "./categories.js";
import { exiftool, ffmpeg, ffprobe } from "./tools.js";

const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".tiff", ".tif", ".webp", ".heic", ".heif", ".gif"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".mkv", ".avi", ".m4v", ".webm", ".wmv", ".flv", ".3gp"]);

export function kindOf(path) {
  const extension = extname(path).toLowerCase();
  if (IMAGE_EXTS.has(extension)) return "image";
  if (VIDEO_EXTS.has(extension)) return "video";
  return null;
}

// File system facts and encoding markers: not personal data, and they survive
// cleaning, so reporting them would make every file look dirty.
const STRUCTURAL_IMAGE = new Set(
  ("SourceFile ExifToolVersion FileName Directory FileSize FileModifyDate FileAccessDate " +
    "FileInodeChangeDate FileCreateDate FilePermissions FileType FileTypeExtension MIMEType ImageWidth " +
    "ImageHeight BitsPerSample ColorComponents Compression Orientation XResolution YResolution " +
    "ResolutionUnit ExifByteOrder JFIFVersion JFIFResolution ColorSpace PixelAspectRatio Duration " +
    "AvgBitrate BitDepth ColorType Filter Interlace ImageSize Megapixels EncodingProcess " +
    "YCbCrPositioning YCbCrSubSampling ComponentsConfiguration ExifVersion FlashpixVersion " +
    "InteropIndex InteropVersion").split(" "),
);

const STRUCTURAL_VIDEO = new Set(
  ("major_brand minor_version compatible_brands handler_name vendor_id encoder language filename " +
    "nb_streams nb_programs format_name format_long_name start_time duration size bit_rate probe_score").split(" "),
);

// The ASF/WMV muxer always writes a creation_time, using the epoch as "unknown".
const isVideoMetadata = (key, value) =>
  !STRUCTURAL_VIDEO.has(key.toLowerCase()) &&
  !(key.toLowerCase() === "creation_time" && String(value).startsWith("1970-01-01T00:00:00"));

async function readImage(path, args = []) {
  const [data = {}] = JSON.parse((await exiftool(["-j", ...args, path])) || "[]");
  return data;
}

export async function readMetadata(path, kind) {
  if (kind === "image") {
    const data = await readImage(path);
    return Object.fromEntries(Object.entries(data).filter(([key]) => !STRUCTURAL_IMAGE.has(key)));
  }
  const data = await ffprobe(path);
  const found = {};
  for (const [key, value] of Object.entries(data.format?.tags ?? {})) {
    if (isVideoMetadata(key, value)) found[key] = value;
  }
  for (const stream of data.streams ?? []) {
    for (const [key, value] of Object.entries(stream.tags ?? {})) {
      if (isVideoMetadata(key, value)) found[`${key} (stream ${stream.index})`] = value;
    }
  }
  return found;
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
    if (STRUCTURAL_IMAGE.has(name) || !remove.has(classifyKey(key)) || !SAFE_TAG.test(key)) continue;
    // Deleting tag by tag would leave GPSVersionID and the refs behind.
    if (group === "GPS") gpsBlock = true;
    else args.push(`-${key}=`);
  }
  if (gpsBlock) args.push("-GPS:all=");
  return args;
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
      const args = everything(remove)
        ? ["-all=", "-tagsfromfile", "@", "-Orientation"]
        : imageDeleteArgs(await readImage(source, ["-G1"]), remove);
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
  const left = Object.keys(await readMetadata(path, kind));
  return everything(remove) ? left : left.filter((key) => remove.has(classifyKey(key)));
}
