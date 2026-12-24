# Changelog

Releases after 0.1.1 are listed in
[GitHub releases](https://github.com/synapsync/ghostfile/releases).

## Unreleased

- A cleaned image now reads as clean: fields that are part of the image format
  (palette, transparency, colour, animation and layout) are no longer reported
- XMP, PNG text and HEIF keys that reuse one of those names are now reported,
  where they were hidden
- `read` reports the data tracks in a video, such as GPS telemetry, which
  `clean` removes
- `read` shows the XMP in videos (including GPS location), chapter titles,
  attached files and cover art, which `clean` removes
- New `check` command: a pass/fail privacy check of files or of what is staged
  in Git, counting the same fields `read` shows
- `read` no longer lists ExifTool's own warnings as image fields
- `clean` removes the camera, author and software tags that stayed in TIFF files
- On Windows, names and values with non-ASCII characters reach ExifTool intact

## 0.1.1

- PNG print resolution is no longer reported as metadata

## 0.1.0

- `read` and `clean` for photos and videos, with JSON output and a list of the
  removed fields
- Choose what to remove or keep by category
- A skill for AI agents
