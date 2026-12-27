import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

const run = promisify(execFile);

// Static builds from https://github.com/eugeneware/ffmpeg-static (GPL-3.0).
// The digests are the SHA-256 GitHub publishes for each release asset: a
// download that does not match is thrown away and never executed.
const RELEASE = "b6.1.1";
const DIGESTS = {
  "linux-x64": {
    ffmpeg: "bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa",
    ffprobe: "25d9b6ccb05e3d9de9e04e31e2506d8dd7f9f0418981965ac6df12e8d3afd067",
  },
  "linux-arm64": {
    ffmpeg: "754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0",
    ffprobe: "2ab6aba60ee84412dff9188720703376cb4e7aaf7e0b5e43aa8249f2acae5bf8",
  },
  "darwin-x64": {
    ffmpeg: "929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106",
    ffprobe: "d4da574d6e2e197bd259b47d69cf262df9e312af24ad960444f6d806d3d4c186",
  },
  "darwin-arm64": {
    ffmpeg: "8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa",
    ffprobe: "d986a8ec7b030899fe66a8a288ed809a3543338705a3ce178cfb85869c5d80be",
  },
  "win32-x64": {
    ffmpeg: "8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77",
    ffprobe: "f309e6223ad89d2fe54bccd420a7709b66fd27540674e92309578ed491a43c8d",
  },
};

export class FfmpegUnavailable extends Error {}

function cacheDir() {
  const base =
    process.env.GHOSTFILE_CACHE ??
    (process.platform === "win32"
      ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "ghostfile")
      : join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "ghostfile"));
  return join(base, `ffmpeg-${RELEASE}`);
}

export function verified(bytes, expected) {
  return createHash("sha256").update(bytes).digest("hex") === expected;
}

async function install(tool, target, digest) {
  const asset = `${tool}-${process.platform}-${process.arch}.gz`;
  const url = `https://github.com/eugeneware/ffmpeg-static/releases/download/${RELEASE}/${asset}`;
  // stderr, so --json output on stdout stays clean.
  console.error(`ghostfile: downloading ${tool} (about 30 MB, only the first time)...`);
  const response = await fetch(url, { signal: AbortSignal.timeout(600_000) });
  if (!response.ok) throw new FfmpegUnavailable(`download failed (HTTP ${response.status})`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (!verified(archive, digest)) throw new FfmpegUnavailable(`${asset} does not match its checksum`);
  const partial = `${target}.${process.pid}.part`;
  try {
    await writeFile(partial, gunzipSync(archive), { mode: 0o755 });
    await rename(partial, target);
  } finally {
    await rm(partial, { force: true });
  }
}

async function onPath(tool) {
  return run(tool, ["-version"]).then(
    () => true,
    () => false,
  );
}

async function locate() {
  // A system install wins: it is the one its owner keeps updated.
  const [hasFfmpeg, hasFfprobe] = await Promise.all([onPath("ffmpeg"), onPath("ffprobe")]);
  if (hasFfmpeg && hasFfprobe) {
    return { ffmpeg: "ffmpeg", ffprobe: "ffprobe" };
  }

  const digests = DIGESTS[`${process.platform}-${process.arch}`];
  const manual = "Install ffmpeg yourself: https://ffmpeg.org/download.html";
  if (!digests) throw new FfmpegUnavailable(`No bundled ffmpeg for this system. ${manual}`);
  if (process.env.GHOSTFILE_NO_DOWNLOAD) {
    throw new FfmpegUnavailable(`Videos need ffmpeg and downloads are disabled. ${manual}`);
  }

  const directory = cacheDir();
  const paths = {};
  try {
    await mkdir(directory, { recursive: true });
    for (const tool of ["ffmpeg", "ffprobe"]) {
      paths[tool] = join(directory, process.platform === "win32" ? `${tool}.exe` : tool);
      if (!(await stat(paths[tool]).catch(() => null))) await install(tool, paths[tool], digests[tool]);
    }
  } catch (error) {
    throw new FfmpegUnavailable(`Could not get ffmpeg: ${error.message}. ${manual}`);
  }
  return paths;
}

let found;

/** Paths of ffmpeg and ffprobe, downloading them the first time if needed. */
export function ffmpegPaths() {
  found ??= locate();
  return found;
}

let foundProbe;

/**
 * ffprobe from the system or from the cache, never downloaded: for commands
 * that only inspect files and must not fetch anything.
 */
export function ffprobePathNoDownload() {
  foundProbe ??= (async () => {
    if (await onPath("ffprobe")) return "ffprobe";
    const cached = join(cacheDir(), process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
    if (await stat(cached).catch(() => null)) return cached;
    throw new FfmpegUnavailable(
      "Videos need ffprobe (part of ffmpeg), which is not installed or cached. " +
        "check does not download it: install ffmpeg or run ghostfile read/clean on a video once.",
    );
  })();
  return foundProbe;
}
