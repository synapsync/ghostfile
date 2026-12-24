import rules from "./rules.js";

export const CATEGORIES = rules.categories;

// First match wins, in the order listed in rules.json.
const PATTERNS = rules.categoryPatterns.map(([name, pattern]) => [name, new RegExp(pattern, "i")]);

/** Strip the "(stream N)" suffix and any "Group:" prefix. */
export function bareKey(key) {
  return String(key).replace(/\s*\(stream \d+\)$/, "").split(":").pop();
}

export function classifyKey(key) {
  const name = bareKey(key);
  return PATTERNS.find(([, pattern]) => pattern.test(name))?.[0] ?? "other";
}

/** Throws on unknown names so a typo never silently leaves metadata in place. */
export function parseCategories(text) {
  const chosen = String(text)
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  const unknown = chosen.filter((item) => !CATEGORIES.includes(item));
  if (unknown.length > 0) {
    throw new Error(`Unknown categories: ${unknown.join(", ")}. Valid: ${CATEGORIES.join(", ")}`);
  }
  if (chosen.length === 0) throw new Error("Select at least one category.");
  return new Set(chosen);
}
