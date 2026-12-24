# Contributing

Thanks for helping. Small, focused pull requests are the easiest to merge.

## Setup

```sh
git clone https://github.com/synapsync/ghostfile
cd ghostfile
npm ci
npm test            # video tests run only if ffmpeg is installed
node bin/ghostfile.js --help
```

There is no build step: the code is plain ES modules.

## Where things are

| Path | What it does |
|---|---|
| `src/rules.json` | Formats, categories, ignored fields, ffmpeg guards |
| `src/media.js` | Reading and cleaning |
| `src/cli.js` | Commands, options and output |
| `src/tools.js`, `src/ffmpeg-binaries.js` | exiftool and ffmpeg |
| `skills/ghostfile/SKILL.md` | Instructions for AI agents |

A field reported in the wrong category is usually a one-line change in
`rules.json` plus a case in `test/category_cases.json`.

## Promises that a change must keep

- Original files are never modified.
- Nothing is uploaded. The only network access is the checksum-verified ffmpeg
  download.
- Files and their metadata are hostile input: never run them through a shell or
  let a tag name become an option.
- A file is only reported as clean after reading the copy back.
- `--json` output is an interface: adding fields is fine, renaming them is not.

Never attach personal photos or videos to an issue. Make a synthetic file that
reproduces the problem.

## Pull requests

Add a test for the behaviour you change and run `npm test`. CI runs on Linux,
macOS and Windows.

Merging to `main` publishes a new patch version to npm automatically when the
package changed, so do not bump `version` yourself (maintainers raise it for
minor and major releases).
