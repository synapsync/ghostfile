<p align="center">
  <img src="https://raw.githubusercontent.com/synapsync/ghostfile/main/assets/banner.jpg" alt="Ghostfile" width="800">
</p>

# ghostfile

[![npm](https://img.shields.io/npm/v/ghostfile)](https://www.npmjs.com/package/ghostfile)
[![CI](https://github.com/synapsync/ghostfile/actions/workflows/release.yml/badge.svg)](https://github.com/synapsync/ghostfile/actions/workflows/release.yml)
[![license](https://img.shields.io/npm/l/ghostfile)](LICENSE)

See and remove the metadata hidden in your photos and videos: GPS location,
camera, dates, author, software and comments. It runs on your machine: nothing
is uploaded and originals are never modified.

```sh
npx ghostfile read vacation.jpg
npx ghostfile clean ~/Pictures/trip
npx ghostfile clean photo.jpg --keep author,description
npx ghostfile clean video.mov --remove location
npx ghostfile check album/ --categories location,dates
npx ghostfile check --staged
```

Prefer a browser? Try [ghostfile.synapsynclabs.com](https://ghostfile.synapsynclabs.com).

## Options

| | |
|---|---|
| `-o, --output <folder>` | Where to write. Default: `photo-clean.jpg`, or `<folder>_clean/` |
| `-r, --remove <list>` | Remove only these categories |
| `-k, --keep <list>` | Remove everything except these categories |
| `-n, --dry-run` | Show what would be written |
| `-f, --force` | Overwrite existing cleaned copies |
| `--categories <list>` | `check` only: count only these categories (default: nearest `.ghostfile.json` policy, else all) |
| `--staged` | `check` only: check the photos and videos staged in Git instead of paths |
| `--json` | Machine-readable output, errors included |

Categories: `location`, `device`, `dates`, `author`, `software`, `description`,
`thumbnail`, `other`.

`check` is a pass/fail pass that writes nothing, downloads nothing and never prints
metadata values: `0` all clean, `1` metadata found or a file could not be read.

`check <file|folder>...` reads the files on disk. `check --staged` takes no paths: from
anywhere in a Git worktree (even before the first commit) it checks the staged bytes of
added, changed and renamed photos and videos, whatever the file on disk holds, and ignores
deletions, unsupported, untracked, unstaged and intent-to-add files. Results use repository-relative paths
with `/`. Categories come from `--categories`, else from the nearest `.ghostfile.json`
(`{"categories": ["location", "dates"]}`) above the working directory, else all. With nothing
to check it exits `0` with `[]` under `--json`; `2` outside a worktree or combined with paths.
It never touches the index or working tree and leaves no temporary copies.
`check` counts the same fields `read` shows. Attachments, cover art and an XMP packet
that cannot be decoded count whatever the category selection, because their content is
not read. Video data tracks other than timecode and chapter titles are an error,
also whatever the selection. `ghostfile clean` removes all of these.

Reader warnings fail the check unless known to leave metadata inspection complete.
Validation-only image warnings are errors when they indicate structural damage, or when
they name a GPS or ExifIFD directory from which no field could be read.

Video checks read metadata without decoding frames. A video cut off in a way
ffprobe does not report can pass.

Pre-commit hook (`.git/hooks/pre-commit`, executable):

```sh
#!/bin/sh
exec npx ghostfile check --staged
```

Exit codes: `0` done, `1` some file failed or kept metadata, `2` nothing was done.

## What `read` shows

Metadata, not the fields a file needs to be decoded or drawn, such as its size,
palette, transparency or animation settings.

In videos this includes the XMP packet that editing tools write (location
included), chapter titles, attached files and cover art. Attached files and
pictures are listed by name and type but not opened. `clean` always removes all
of them, whatever `--keep` or `--remove` say.

A video can also carry data tracks, such as the GPS telemetry of action cameras
and phones. `read` lists each one as `data track (stream N)` without decoding
it, and `clean` always removes them, whatever `--keep` or `--remove` say. A
timecode track shows up as its `timecode` field.

## Formats

- **Images:** JPG, PNG, TIFF, WebP, HEIC, HEIF, GIF
- **Videos:** MP4, MOV, MKV, AVI, M4V, WebM, WMV, FLV, 3GP

## Requirements

Node 18.11 or newer. Images work out of the box. Linux and macOS need Perl,
which they normally ship, for images and videos.

For video, `check` uses an installed or cached `ffprobe`. `read` and `clean` use
the `ffmpeg` on your system. If there is none, the first video
downloads it once (about 60 MB, from
[ffmpeg-static](https://github.com/eugeneware/ffmpeg-static), GPL-3.0),
verified against a pinned checksum. Set `GHOSTFILE_NO_DOWNLOAD=1` to forbid it.

## For AI agents

Every command takes `--json`; `clean` lists what it took out in `removedFields`.
The package ships a skill that teaches an agent when and how to use it:

```sh
mkdir -p ~/.claude/skills/ghostfile
npx ghostfile skill > ~/.claude/skills/ghostfile/SKILL.md
```

## Limits

Cleaning removes metadata, not what is visible in the picture: faces, licence
plates or street signs stay. Videos are remuxed without re-encoding, so data
embedded inside the video stream itself is not touched.

## Contributing

Bug reports, formats and fixes are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).
Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
