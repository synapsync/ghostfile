import { readFile, rm, writeFile } from "node:fs/promises";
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
    } else if (group === "ExifTool" && name === "Warning") {
      damaged ||= /XMP/.test(String(value));
    } else if (name === "XMP") {
      packet = true;
    } else if (group.startsWith("XMP")) {
      xmp[name] ??= tagValue(value);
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

// Keys of the fields whose content was not read, so no category filter can
// rule them out: check counts them whatever was selected.
const OPAQUE = Symbol("opaque");
export const isOpaque = (metadata, key) => Boolean(metadata[OPAQUE]?.has(key));

const isDataTrackKey = (key) => /^data track \(stream \d+\)$/.test(key);

function videoMetadata(data, exiftoolTags) {
  const found = {};
  const dropped = new Set();
  const opaque = new Set();
  const drop = (key, value) => {
    found[key] = value;
    dropped.add(key);
  };
  for (const [key, value] of Object.entries(data.format?.tags ?? {})) {
    if (isVideoMetadata(key, value)) found[key] = value;
  }
  const { xmp, chapterTracks } = exiftoolFacts(exiftoolTags);
  for (const [name, value] of Object.entries(xmp)) {
    const key = name in found ? `XMP:${name}` : name;
    drop(key, value);
    if (name === "XMP") opaque.add(key); // the packet that did not decode
  }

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
      opaque.add(`${label} ${suffix}`);
    } else if (isDataTrack(stream) && !(chapters.length && isChapterTrack(stream, chapterTracks))) {
      drop(`data track ${suffix}`, describeDataTrack(stream));
    }
    for (const [key, value] of Object.entries(stream.tags ?? {})) {
      // The attachment field already names the file and its type.
      if (attachment && (key === "filename" || key === "mimetype")) continue;
      if (isVideoMetadata(key, value)) found[`${key} ${suffix}`] = value;
    }
  }
  return Object.defineProperties(found, { [DROPPED]: { value: dropped }, [OPAQUE]: { value: opaque } });
}

async function readImage(path, args = []) {
  const [data = {}] = JSON.parse((await exiftool(["-j", ...args, path])) || "[]");
  return data;
}

/** With -D, detail values are `{ id, val }`; without it they are plain values. */
function tagValue(entry) {
  return entry && typeof entry === "object" && "val" in entry ? entry.val : entry;
}

/** The reportable fields of an image, from a plain read and a DETAILED one. */
function imageFields(data, detailed) {
  const found = Object.fromEntries(Object.entries(data ?? {}).filter(([key]) => !STRUCTURAL_IMAGE.has(key)));
  // Reader diagnostics use the same names as possible file fields. Only the
  // ExifTool group is a reader diagnostic; XMP or PNG text may use any name.
  for (const tag of Object.keys(detailed ?? {})) {
    const [group, name] = splitTag(tag);
    if (group === "ExifTool" && (name === "Warning" || name === "Error")) delete found[name];
  }
  for (const [tag, entry] of Object.entries(detailed ?? {})) {
    const [group, name] = splitTag(tag);
    const hidden = STRUCTURAL_IMAGE.has(name) || name === "Warning" || name === "Error";
    if (hidden && isFreeText(group, entry?.id)) found[name] = tagValue(entry);
  }
  return found;
}

async function readImageMetadata(path) {
  const [data, detailed] = await Promise.all([readImage(path), readImage(path, DETAILED)]);
  return imageFields(data, detailed);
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

// ExifTool continues reading these containers after reporting the warning.
const IMAGE_HARMLESS = [
  // PNG.pm reads the text/EXIF chunks; the warning is about other readers.
  /^Text\/EXIF chunk\(s\) found after PNG IDAT \(may be ignored by some readers\)$/,
  // Samsung.pm backs up past stray Gallery bytes and resumes parsing the trailer.
  /^Trailer likely corrupted by Samsung Gallery$/,
  // MakerNotes.pm applies this base correction before reading the directory.
  /^Adjusted [\w-]+ base by [+-]?\d+$/,
  // Photoshop.pm compares two digests after reading every resource: the IPTC
  // was edited without refreshing it. Nothing is skipped.
  /^IPTCDigest is not current\. XMP may be out of sync$/,
];

// Validation also checks conventions. Only damage to the file or a metadata
// container is grounds for rejecting a warning seen exclusively in this pass.
const IMAGE_DAMAGE = [
  /^(?:JPEG format error|Missing JPEG (?:SOI|SOS|EOI)|Missing PNG IEND)\b/i,
  /^Bad CRC for /i, // PNG.pm can print a blank name for a damaged chunk type.
  /^(?:Truncated (?:PNG|MNG|JNG) (?:image|\w+ chunk)|Corrupted (?:PNG|MNG|JNG) image|Invalid (?:PNG|MNG|JNG) chunk size)\b/i,
  /^(?:Truncated data|(?:PNG|MNG|JNG) image did not start with|Invalid (?:IHDR|PLTE|IDAT|IEND) chunk)\b/i,
  /^(?:Seek error|Error seeking (?:in file|to end of file)|Error reading RIFF file|Invalid chunk length|Incorrect RIFF chunk size)\b/i,
  /^(?:Bad [\w-]+ directory|Short directory size for |Invalid offset for |Bad format \(\d+\) for [\w-]+ entry \d+)\b/i,
  /^IFD0:(?:StripOffsets|TileOffsets)(?:\+\w+)? (?:is|runs) past end of file\b/i,
  /^(?:Invalid (?:atom|extended) size|Truncated atom header|Truncated '[^']+' data)\b/i,
];

// EXIF directories that can hold personal data: how validation names them, and
// the family 1 keys that show the normal read got something out of them.
const IMAGE_DIRECTORIES = [
  { named: /\bGPS\w*\b/i, field: /(?:^|:)GPS[^:]*$/ },
  { named: /\bExifIFD\b/, field: /(?:^|:)ExifIFD:/ },
];

const matches = (patterns, message) => patterns.some((pattern) => pattern.test(message));

const imageNote = (note) => String(note).trim()
  .replace(/^Warning:\s*/i, "").replace(/^\[minor\]\s*/i, "").replace(/ \[x\d+\]$/, "");

/** Warnings or errors that ExifTool itself reported, not fields from the file. */
function readerIssueValues(data, name) {
  return Object.entries(data ?? {})
    .filter(([tag]) => {
      const [group, field] = splitTag(tag);
      return group === "ExifTool" && field === name;
    })
    .map(([, entry]) => String(tagValue(entry)));
}

const hasReaderError = (data, stderr) =>
  readerIssueValues(data, "Error").length > 0 || /^Error:/im.test(String(stderr ?? ""));

function imageWarnings(data, stderr) {
  return [
    ...readerIssueValues(data, "Warning"),
    ...String(stderr ?? "").split(/\r?\n/).filter((line) => line.trim()),
  ].map(imageNote);
}

const UNSUPPORTED_CODEC = /^Unsupported codec with id \d+ for input stream (\d+)$/;
const MEDIA_CODEC_PARAMETERS = /^Could not find codec parameters for stream (\d+) \((?:Audio|Video|Subtitle|Attachment): [^\r\n]+\)(?:: [^\r\n]+)?(?:\r?\nConsider increasing the value for the 'analyzeduration' \(\d+\) and 'probesize' \(\d+\) options)?$/;
const TIMECODE_CODEC_PARAMETERS = /^Could not find codec parameters for stream (\d+) \(Data: [^()]*\)(?:: (?:unknown codec|unspecified size))?$/;

// An attachment is never opened: it is counted as a field instead.
const MEDIA_STREAM_TYPES = new Set(["audio", "video", "subtitle", "attachment"]);
const isTimecode = (stream) => stream.codec_type === "data" && stream.codec_tag_string === "tmcd";

const VIDEO_HARMLESS = [
  // These warnings concern presentation or estimates, after container parsing.
  /^deprecated pixel format used(?:, make sure you did set range correctly)?$/,
  /^Estimating duration from bitrate, this may be inaccurate$/,
  /^Using non-standard frame rate \d+\/\d+$/,
  /^(?:Stream #\d+: )?not enough frames to estimate rate; consider increasing probesize$/,
  // mov.c fix_timescale() falls back to the movie time scale, as for cover art.
  // Only timing is affected; tags and streams are still read.
  /^stream \d+, timescale not set$/,
];

// The XMP and chapter pass over a video; data tracks are judged from ffprobe.
const VIDEO_EXIFTOOL_HARMLESS = [/^The ExtractEmbedded option may find more tags in the media data$/];

const VIDEO_DAMAGE = [
  /^(?:stream \d+, offset \S+: )?partial file\b/i,
  /^(?:file ended prematurely|unexpected end of file|premature end of file|packet corrupt|corrupt(?:ed)? (?:file|packet|header)|truncated (?:file|packet|header|atom)|moov atom not found)\b/i,
  /^(?:error reading (?:header|packet|file)|(?:could not|failed to) read (?:the )?(?:header|packet|atom|file)|read error|input\/output error)\b/i,
  /^(?:invalid (?:atom size|EBML (?:header|number))|EBML header parsing failed|element at .* exceeds containing master element)\b/i,
  /^(?:Read FLV header error,|UDTA parsing failed retrying raw$)/,
];

const onlyCoverJpegs = (streams) => {
  const jpegs = streams.filter((stream) => stream.codec_name === "mjpeg");
  return jpegs.length > 0 && jpegs.every(isAttachment);
};

function videoProblem(line, streams, chapters) {
  if (!line.trim()) return;
  // The context's address is "0x..." on Linux and macOS, bare hex on Windows.
  const [, level, message] = /^(?:\[[^\]]+ @ (?:0x)?[\da-f]+\]\s*)?(?:\[(\w+)\]\s*)?([\s\S]*)$/i.exec(line.trim());
  if (/^(?:info|verbose|debug|trace)$/.test(level)) return;
  if (matches(VIDEO_DAMAGE, message)) return DAMAGED;
  if (level && level !== "warning") return INCOMPLETE;
  if (matches(VIDEO_HARMLESS, message)) return;
  // Codec availability for these streams does not affect container tags.
  const unsupported = UNSUPPORTED_CODEC.exec(message);
  const media = MEDIA_CODEC_PARAMETERS.exec(message);
  const timecode = TIMECODE_CODEC_PARAMETERS.exec(message);
  const index = (unsupported ?? media ?? timecode)?.[1];
  const stream = streams.find((stream) => stream.index === Number(index));
  // Older ffmpeg says this while decoding the picture of a cover, which is never
  // inspected: the cover is counted as a field. Other JPEG video is not excused.
  if (message === "EOI missing, emulating" && onlyCoverJpegs(streams)) return;
  // A chapter title track has no codec; its titles are listed as chapters.
  if (unsupported && chapters && stream?.codec_tag_string === "text") return;
  if (stream && ((unsupported || media) && MEDIA_STREAM_TYPES.has(stream.codec_type) ||
    (unsupported || timecode) && isTimecode(stream))) return;
  return INCOMPLETE;
}

const DATA_TRACK = "the file contains a data track that cannot be inspected; ghostfile clean removes it";
const DAMAGED = "the file is damaged or incomplete";
const INCOMPLETE = "the file could not be fully inspected";

/** Why ffprobe's output rules out a full inspection, if it does. */
export function probeFailure(stderr, data) {
  const streams = data?.streams ?? [];
  // ffprobe prints this suggestion on the next line without a log prefix.
  const diagnostics = stderr.split(/\r?\n(?!Consider increasing the value for the 'analyzeduration' )/);
  const chapters = Boolean(data?.chapters?.length);
  const problems = diagnostics.map((line) => videoProblem(line, streams, chapters));
  if (problems.includes(DAMAGED)) return DAMAGED;
  // Without chapters no data track can be a chapter track.
  if (!chapters && streams.some(isDataTrack)) return DATA_TRACK;
  if (problems.includes(INCOMPLETE)) return INCOMPLETE;
}

function parseImageReport(stdout) {
  const [data] = JSON.parse(stdout || "[]");
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
  return data;
}

/**
 * Count the metadata of a file without writing anything or downloading tools.
 * Resolves to the reportable `{ key: value }` pairs; throws when the file is
 * unreadable or invalid, or the reader could not complete the inspection.
 */
export async function inspectFile(path, kind) {
  const unreadable = "the file could not be read";
  if (kind === "image") {
    // Validation can discover additional tags. Family 4 preserves duplicate
    // warnings and identifies duplicate fields; family 1 identifies the
    // directory of each field. The plain read matches what `read` shows.
    const detailed = await exiftoolCapture(["-j", ...DETAILED, path]);
    const validation = await exiftoolCapture(["-j", "-a", "-G4:1", "-validate", "-Warning", "-Error", path]);
    const plain = await exiftoolCapture(["-j", path]);
    let detailedData;
    let validationData;
    let plainData;
    try {
      detailedData = parseImageReport(detailed.stdout);
      validationData = parseImageReport(validation.stdout);
      plainData = parseImageReport(plain.stdout);
    } catch {
      throw new Error(unreadable);
    }
    const readWarnings = [
      ...imageWarnings(detailedData, detailed.stderr),
      ...imageWarnings({}, plain.stderr),
    ];
    const validationWarnings = imageWarnings(validationData, validation.stderr);
    if (hasReaderError(detailedData, detailed.stderr) || hasReaderError(validationData, validation.stderr) ||
      hasReaderError(plainData, plain.stderr) || detailed.code !== 0 || plain.code !== 0) {
      throw new Error(unreadable);
    }
    if ([...readWarnings, ...validationWarnings].some((message) => matches(IMAGE_DAMAGE, message))) {
      throw new Error(DAMAGED);
    }
    if (readWarnings.some((message) => !matches(IMAGE_HARMLESS, message))) throw new Error(INCOMPLETE);
    // Some ExifTool versions use exit 1 for validation warnings.
    if (validation.code !== 0 && !(validation.code === 1 && validationWarnings.length)) throw new Error(unreadable);
    // A validation-only warning can be about the format of metadata we did read.
    // A directory it names without any field of its own may have been skipped.
    const keys = Object.keys(detailedData);
    const skipped = ({ named, field }) => validationWarnings.some((message) => named.test(message)) &&
      !keys.some((key) => field.test(key));
    if (IMAGE_DIRECTORIES.some(skipped)) throw new Error(INCOMPLETE);
    const mime = plainData.MIMEType ?? tagValue(detailedData["File:MIMEType"]);
    if (!/^image\//.test(String(mime))) throw new Error("not a valid image");
    return imageFields(plainData, detailedData);
  }

  const { stdout, stderr, code } = await ffprobeCapture(path);
  if (code !== 0) throw new Error(unreadable);
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new Error(unreadable);
  }
  const failure = probeFailure(stderr, data);
  if (failure) throw new Error(failure);
  const streams = data?.streams ?? [];
  if (!data?.format || streams.length === 0) throw new Error("no readable streams found");
  const found = videoMetadata(data, await inspectVideoTags(path));
  if (Object.keys(found).some(isDataTrackKey)) throw new Error(DATA_TRACK);
  return found;
}

/** The exiftool pass of `read` over a video, refusing whatever it could not finish. */
async function inspectVideoTags(path) {
  const { stdout, stderr, code } = await exiftoolCapture(["-j", ...VIDEO_EXIFTOOL_ARGS, "-Error", path]);
  let tags;
  try {
    [tags] = JSON.parse(stdout);
    if (!tags || typeof tags !== "object" || Array.isArray(tags)) tags = undefined;
  } catch {
    tags = undefined;
  }
  if (!tags || code !== 0 || hasReaderError(tags, stderr)) throw new Error("the file could not be read");
  const warnings = [
    // XMP trouble shows up as an "XMP" field, which is counted.
    ...readerIssueValues(tags, "Warning").map(imageNote).filter((message) => !/XMP/.test(message)),
    ...stderr.split(/\r?\n/).filter((line) => line.trim()).map(imageNote),
  ];
  if (warnings.some((message) => matches(IMAGE_DAMAGE, message))) throw new Error(DAMAGED);
  if (warnings.some((message) => !matches(VIDEO_EXIFTOOL_HARMLESS, message))) throw new Error(INCOMPLETE);
  return tags;
}
