// Same rules as packages/core/src/metadata_remover/categories.py. Both are
// checked against packages/core/tests/category_cases.json.

export const CATEGORIES = [
  "location",
  "device",
  "dates",
  "author",
  "software",
  "description",
  "thumbnail",
  "other",
];

// Order matters: thumbnails and location win over dates, device over dates.
const RULES = [
  ["thumbnail", /(thumbnail|preview|jpgfromraw|otherimage|photoshopthumbnail)/i],
  [
    "location",
    /^(gps|location|city$|state$|country|province|sub-?location|com\.apple\.quicktime\.location|xmp-?iptcext:location)/i,
  ],
  [
    "device",
    /^(make|model|lens|serialnumber|bodyserialnumber|cameraserialnumber|internalserialnumber|hostcomputer|devicemanufacturer|devicemodel|exposure|fnumber|aperture|shutterspeed|iso$|isospeed|focal|flash|whitebalance|metering|sensing|scene|subjectdistance|digitalzoom|brightness|contrast|saturation|sharpness|gain|lightsource|maxaperture|com\.apple\.quicktime\.(make|model)|manufacturer|android)/i,
  ],
  ["dates", /(date|time|timezone|offset)/i],
  [
    "software",
    /^(software|processingsoftware|creatortool|historysoftwareagent|history|derivedfrom|documentid|instanceid|originaldocumentid|xmptoolkit|encoder|encoded_by|producer|application|encodingsettings|com\.apple\.quicktime\.software)/i,
  ],
  [
    "author",
    /^(artist|author|creator$|copyright|rights|ownername|by-?line|credit|source$|writer|contact|publisher|album_artist|composer|usageterms|xpauthor|attributionname|licen[sc]e)/i,
  ],
  [
    "description",
    /^(imagedescription|description|title|comment|usercomment|caption|keywords|subject|headline|xp(comment|title|keywords|subject)|label|rating|synopsis|genre|show|episode|network|lyrics|category|instructions)/i,
  ],
];

/** Strip the "(stream N)" suffix and any "Group:" prefix. */
export function bareKey(key) {
  return String(key).replace(/\s*\(stream \d+\)$/, "").split(":").pop();
}

export function classifyKey(key) {
  const name = bareKey(key);
  return RULES.find(([, pattern]) => pattern.test(name))?.[0] ?? "other";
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
