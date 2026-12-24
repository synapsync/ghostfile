// rules.json is a copy of the one in packages/core; `npm run sync-rules` updates
// it and the tests fail if the two differ.
import { readFileSync } from "node:fs";

export default JSON.parse(readFileSync(new URL("./rules.json", import.meta.url), "utf8"));
