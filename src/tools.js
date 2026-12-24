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

/**
 * Windows hands a program its arguments in the ANSI code page, which garbles
 * other characters. exiftool reads them intact as UTF-8 from stdin.
 */
export function exiftoolInvocation(args, platform = process.platform) {
  if (platform !== "win32" || args.every((arg) => /^[\x20-\x7e]*$/.test(arg))) return { args };
  // -common_args is not applied from an argument file: repeat them per command.
  const at = args.indexOf("-common_args");
  const common = at < 0 ? [] : args.slice(at + 1);
  const commands = (at < 0 ? args : args.slice(0, at)).flatMap((arg) => (arg === "-execute" ? [...common, arg] : [arg]));
  // In an argument file, leading blanks are dropped and "#" starts a comment.
  const lines = [...commands, ...common].map((arg) => (/^[#\s]/.test(arg) ? `./${arg}` : arg));
  return { args: ["-@", "-"], input: `${lines.join("\n")}\n` };
}

function execute(command, args, input) {
  const running = run(command, args, { maxBuffer: 64 * 1024 * 1024, timeout: 300_000 });
  if (input) {
    running.child.stdin.on("error", () => {}); // a reader that exited reports itself
    running.child.stdin.end(input);
  }
  return running;
}

async function call(command, args, hint, input) {
  try {
    const { stdout } = await execute(command, args, input);
    return stdout;
  } catch (error) {
    if (error.code === "ENOENT") throw new MissingTool(hint);
    throw new Error((error.stderr || error.message).trim().split("\n").pop());
  }
}

export const exiftool = (args) => {
  const invocation = exiftoolInvocation(["-charset", "filename=utf8", ...args]);
  return call(
    bundledExiftool(),
    invocation.args,
    "exiftool could not run. On Linux and macOS it needs Perl installed.",
    invocation.input,
  );
};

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
async function capture(command, args, hint, input) {
  try {
    const { stdout, stderr } = await execute(command, args, input);
    return { stdout, stderr, code: 0 };
  } catch (error) {
    if (error.code === "ENOENT") throw new MissingTool(hint);
    if (typeof error.code !== "number" || error.killed || error.signal) {
      throw new Error("the metadata reader could not finish");
    }
    return { stdout: error.stdout ?? "", stderr: error.stderr ?? "", code: error.code };
  }
}

export const exiftoolCapture = (args) => {
  const invocation = exiftoolInvocation(args);
  return capture(
    bundledExiftool(),
    invocation.args,
    "exiftool could not run. On Linux and macOS it needs Perl installed.",
    invocation.input,
  );
};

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
    ["-v", "level+warning", ...GUARDS, "-print_format", "json", "-show_format", "-show_streams", "-show_chapters", path],
    "ffprobe could not run.",
  );
};
