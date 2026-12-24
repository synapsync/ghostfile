// Formats, categories, ignored fields and ffmpeg guards live in rules.json.
import { readFileSync } from "node:fs";

export default JSON.parse(readFileSync(new URL("./rules.json", import.meta.url), "utf8"));
