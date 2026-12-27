import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { promisify } from "node:util";

import { FfmpegUnavailable, ffmpegPaths, ffprobePathNoDownload } from "./ffmpeg-binaries.js";
import rules from "./rules.js";

const run = promisify(execFile);
const require = createRequire(import.meta.url);

const MAX_BUFFER = 64 * 1024 * 1024;
const TIMEOUT_MS = 300_000;
const EXIFTOOL_MISSING_HINT = "exiftool could not run. On Linux and macOS it needs Perl installed.";

export class MissingTool extends Error {}

let resolvedVideoPaths = null;

async function videoToolPaths() {
  try {
    return await ffmpegPaths();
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
  const running = run(command, args, { maxBuffer: MAX_BUFFER, timeout: TIMEOUT_MS });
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

// ExifTool parses -@ argfile lines (stripping leading whitespace, ignoring #
// comments, splitting on newlines, handling -execute/-stay_open/-@). Fall back
// to one-shot execFile whenever any argument could be altered by that parser.
function canUseStayOpen(args) {
  return args.every(
    (arg) =>
      typeof arg === "string" &&
      arg.length > 0 &&
      !/[\r\n\0]/.test(arg) &&
      !/^[\s#]/.test(arg) &&
      arg !== "--" &&
      !/^-(execute\d*|stay_open|@)$/i.test(arg) &&
      !/^-[-_0-9a-z:]+#?\s*[-+<]?= /i.test(arg),
  );
}

class ExifToolWorker {
  constructor() {
    this.nonce = randomBytes(12).toString("hex");
    this.seq = 0;
    this.isDead = false;
    this.fatalError = null;
    this.active = null;
    this.child = spawn(
      bundledExiftool(),
      ["-stay_open", "True", "-@", "-", "-common_args", "-charset", "filename=utf8"],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.#setRef(false);

    this.child.stdin.on("error", (err) => this.#failFatal(err));
    this.child.on("error", (err) =>
      this.#failFatal(err.code === "ENOENT" ? new MissingTool(EXIFTOOL_MISSING_HINT) : err),
    );
    this.child.on("close", (code, signal) =>
      this.#failFatal(new Error(`exiftool exited unexpectedly (${signal || code})`)),
    );
    this.child.stdout.on("data", (chunk) => this.#onData("stdout", chunk));
    this.child.stderr.on("data", (chunk) => this.#onData("stderr", chunk));
  }

  #setRef(active) {
    const fn = active ? "ref" : "unref";
    this.child[fn]?.();
    this.child.stdin[fn]?.();
    this.child.stdout[fn]?.();
    this.child.stderr[fn]?.();
  }

  #onData(stream, chunk) {
    const state = this.active;
    if (!state) return;
    if (stream === "stdout") {
      state.stdoutBuf += chunk;
      if (state.stdoutBuf.length > MAX_BUFFER) {
        this.#failFatal(new Error("exiftool stdout maxBuffer length exceeded"));
        return;
      }
      if (!state.stdoutDone && state.stdoutBuf.includes(state.marker)) {
        const match = state.stdoutRe.exec(state.stdoutBuf);
        if (match) {
          state.stdoutDone = true;
          state.status = Number(match[1]);
          state.stdout = state.stdoutBuf.slice(0, match.index);
        }
      }
    } else {
      state.stderrBuf += chunk;
      if (state.stderrBuf.length > MAX_BUFFER) {
        this.#failFatal(new Error("exiftool stderr maxBuffer length exceeded"));
        return;
      }
      if (!state.stderrDone && state.stderrBuf.includes(state.marker)) {
        const match = state.stderrRe.exec(state.stderrBuf);
        if (match) {
          state.stderrDone = true;
          state.stderr = state.stderrBuf.slice(0, match.index);
        }
      }
    }
    if (state.stdoutDone && state.stderrDone) {
      clearTimeout(state.timer);
      this.active = null;
      const result = { stdout: state.stdout, stderr: state.stderr, code: state.status };
      if (state.capture) {
        state.resolve(result);
      } else if (state.status === 0) {
        state.resolve(state.stdout);
      } else {
        const last = state.stderr.trim().split(/\r?\n/).pop();
        state.reject(new Error(last || `exiftool exited with code ${state.status}`));
      }
    }
  }

  execute(args, { capture = false } = {}) {
    if (this.isDead) {
      return Promise.reject(this.fatalError ?? new Error("exiftool exited unexpectedly"));
    }
    const id = ++this.seq;
    const marker = `__GHOSTFILE_${this.nonce}_${id}__`;
    const payload = [
      "-echo3",
      `${marker}:\${status}`,
      "-echo4",
      `${marker}:\${status}`,
      ...args,
      `-execute${id}`,
      "",
    ].join("\n");

    this.#setRef(true);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#failFatal(new Error("exiftool timed out"));
      }, TIMEOUT_MS);
      timer.unref?.();

      this.active = {
        capture,
        marker,
        stdoutRe: new RegExp(`${marker}:(\\d+)\\r?\\n\\{ready${id}\\}\\r?\\n`),
        stderrRe: new RegExp(`${marker}:(\\d+)\\r?\\n`),
        stdoutBuf: "",
        stderrBuf: "",
        stdout: "",
        stderr: "",
        stdoutDone: false,
        stderrDone: false,
        status: 0,
        timer,
        resolve,
        reject,
      };
      try {
        this.child.stdin.write(payload, "utf8");
      } catch (err) {
        this.#failFatal(err);
      }
    }).finally(() => {
      if (!this.isDead && !this.active) this.#setRef(false);
    });
  }

  #failFatal(error) {
    if (this.isDead) return;
    this.isDead = true;
    this.fatalError = error;
    this.killNow();
    const state = this.active;
    if (state) {
      clearTimeout(state.timer);
      this.active = null;
      state.reject(error);
    }
  }

  killNow() {
    try {
      this.child.kill();
    } catch {
      // Already exited.
    }
  }

  close() {
    if (this.isDead || this.child.exitCode !== null || this.child.signalCode !== null) {
      this.isDead = true;
      return Promise.resolve();
    }
    this.isDead = true;
    // Keep the event loop alive until exiftool exits so main() returns cleanly.
    this.#setRef(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        this.killNow();
        finish();
      }, 1000);
      this.child.once("close", finish);
      try {
        this.child.stdin.end("-stay_open\nFalse\n", "utf8");
      } catch {
        this.killNow();
        finish();
      }
    });
  }
}

let exiftoolQueue = Promise.resolve();
let exiftoolWorker = null;
let exitHookRegistered = false;

function registerExitHook() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => exiftoolWorker?.killNow());
}

function withExiftoolWorker(action) {
  registerExitHook();
  const task = exiftoolQueue.then(() => {
    if (!exiftoolWorker || exiftoolWorker.isDead) {
      exiftoolWorker = new ExifToolWorker();
    }
    return action(exiftoolWorker);
  });
  exiftoolQueue = task.catch(() => {});
  return task;
}

export function exiftool(args) {
  if (!canUseStayOpen(args)) {
    const invocation = exiftoolInvocation(["-charset", "filename=utf8", ...args]);
    return call(bundledExiftool(), invocation.args, EXIFTOOL_MISSING_HINT, invocation.input);
  }
  return withExiftoolWorker((worker) => worker.execute(args));
}

export async function closeExiftool() {
  await exiftoolQueue;
  const worker = exiftoolWorker;
  exiftoolWorker = null;
  if (worker) await worker.close();
}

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

export function exiftoolCapture(args) {
  if (canUseStayOpen(args)) {
    return withExiftoolWorker((worker) => worker.execute(args, { capture: true }));
  }
  const invocation = exiftoolInvocation(["-charset", "filename=utf8", ...args]);
  return capture(bundledExiftool(), invocation.args, EXIFTOOL_MISSING_HINT, invocation.input);
}

// Only local files and only the containers behind the supported extensions, so
// a playlist-style input cannot make ffmpeg read other files or fetch URLs.
const GUARDS = rules.ffmpegInputGuards;

async function callVideo(name, args, hint, runner = call) {
  try {
    return await runner(resolvedVideoPaths ? resolvedVideoPaths[name] : name, args, hint);
  } catch (error) {
    if (!(error instanceof MissingTool) || resolvedVideoPaths) throw error;
    resolvedVideoPaths = await videoToolPaths();
    return runner(resolvedVideoPaths[name], args, hint);
  }
}

export const ffprobe = async (path) =>
  JSON.parse(
    await callVideo(
      "ffprobe",
      ["-v", "error", ...GUARDS, "-print_format", "json", "-show_format", "-show_streams", "-show_chapters", path],
      "ffprobe could not run.",
    ),
  );

export const ffmpeg = async (input, args) =>
  callVideo(
    "ffmpeg",
    ["-nostdin", "-v", "error", "-y", ...GUARDS, "-i", input, ...args],
    "ffmpeg could not run.",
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
    ["-v", "level+warning", ...GUARDS, "-print_format", "json", "-show_format", "-show_streams", "-show_chapters", path],
    "ffprobe could not run.",
  );
};
