import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";

import { FfmpegUnavailable, ffmpegPaths, ffprobePathNoDownload } from "./ffmpeg-binaries.js";
import rules from "./rules.js";

const run = promisify(execFile);
const require = createRequire(import.meta.url);

export class MissingTool extends Error {}

async function videoTool(name) {
  try {
    return (await ffmpegPaths())[name];
  } catch (error) {
    if (error instanceof FfmpegUnavailable) throw new MissingTool(error.message);
    throw error;
  }
}

function bundledExiftool() {
  try {
    return require(process.platform === "win32" ? "exiftool-vendored.exe" : "exiftool-vendored.pl");
  } catch {
    return "exiftool"; // optional dependency not installed: use the system one
  }
}

async function call(command, args, hint) {
  try {
    const { stdout } = await run(command, args, { maxBuffer: 64 * 1024 * 1024, timeout: 300_000 });
    return stdout;
  } catch (error) {
    if (error.code === "ENOENT") throw new MissingTool(hint);
    throw new Error((error.stderr || error.message).trim().split("\n").pop());
  }
}

export const exiftool = (args) =>
  call(
    bundledExiftool(),
    ["-charset", "filename=utf8", ...args],
    "exiftool could not run. On Linux and macOS it needs Perl installed.",
  );

// Only local files and only the containers behind the supported extensions, so
// a playlist-style input cannot make ffmpeg read other files or fetch URLs.
const GUARDS = rules.ffmpegInputGuards;

export const ffprobe = async (path) =>
  JSON.parse(
    await call(
      await videoTool("ffprobe"),
      ["-v", "error", ...GUARDS, "-print_format", "json", "-show_format", "-show_streams", "-show_chapters", path],
      "ffprobe could not run.",
    ),
  );

export const ffmpeg = async (input, args) =>
  call(
    await videoTool("ffmpeg"),
    ["-nostdin", "-v", "error", "-y", ...GUARDS, "-i", input, ...args],
    "ffmpeg could not run.",
  );

/** Run a reader and keep stdout, stderr and the exit status, whatever they are. */
async function capture(command, args, hint) {
  try {
    const { stdout, stderr } = await run(command, args, { maxBuffer: 64 * 1024 * 1024, timeout: 300_000 });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    if (error.code === "ENOENT") throw new MissingTool(hint);
    if (typeof error.code !== "number" || error.killed || error.signal) {
      throw new Error(`the metadata reader could not finish (${error.signal || error.code || "failed"})`);
    }
    return { stdout: error.stdout ?? "", stderr: error.stderr ?? "", code: error.code };
  }
}

export const exiftoolCapture = (args) =>
  capture(
    bundledExiftool(),
    ["-charset", "filename=utf8", ...args],
    "exiftool could not run. On Linux and macOS it needs Perl installed.",
  );

/** Like ffprobe, but never downloads and reports warnings as well. */
export const ffprobeCapture = async (path) => {
  let command;
  try {
    command = await ffprobePathNoDownload();
  } catch (error) {
    if (error instanceof FfmpegUnavailable) throw new MissingTool(error.message);
    throw error;
  }
  return capture(
    command,
    ["-v", "warning", ...GUARDS, "-print_format", "json", "-show_format", "-show_streams", path],
    "ffprobe could not run.",
  );
};
