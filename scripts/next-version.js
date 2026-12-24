// Prints the version to publish, or nothing when npm already has this content.
// Releases are automatic: a change to the published files gets the next patch.
// Raise "version" in package.json by hand only for a minor or major release.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** The files of a packed tarball, ignoring the version number. */
function contents(spec) {
  const scratch = mkdtempSync(join(tmpdir(), "ghostfile-release-"));
  const [{ filename }] = JSON.parse(
    execFileSync("npm", ["pack", spec, "--json", "--pack-destination", scratch], {
      cwd: root,
      encoding: "utf8",
    }),
  );
  execFileSync("tar", ["-xzf", join(scratch, filename), "-C", scratch]);
  const base = join(scratch, "package");
  return readdirSync(base, { recursive: true })
    .filter((name) => statSync(join(base, name)).isFile())
    .sort()
    .map((name) => {
      let text = readFileSync(join(base, name), "utf8");
      // npm rewrites package.json when packing, so compare it without formatting.
      if (name === "package.json") text = JSON.stringify({ ...JSON.parse(text), version: null });
      return `${name}\n${text}`;
    })
    .join("\n");
}

const parts = (version) => version.split(".").map(Number);
const newer = (a, b) => {
  const [x, y] = [parts(a), parts(b)];
  const index = x.findIndex((part, i) => part !== y[i]);
  return index >= 0 && x[index] > y[index];
};

export function nextVersion(local, published, changed) {
  if (newer(local, published)) return local;
  if (!changed) return null;
  const [major, minor, patch] = parts(published);
  return `${major}.${minor}.${patch + 1}`;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const local = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const published = execFileSync("npm", ["view", "ghostfile", "version"], { encoding: "utf8" }).trim();
  const version = nextVersion(local, published, contents(".") !== contents(`ghostfile@${published}`));
  if (version) console.log(version);
}
