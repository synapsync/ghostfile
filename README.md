# ghostfile

See and remove the metadata hidden in your photos and videos. Runs locally:
nothing is uploaded, originals are never modified.

```sh
npx ghostfile read vacation.jpg
npx ghostfile clean ~/Pictures/trip
npx ghostfile clean photo.jpg --keep author,description
```

`npx ghostfile --help` lists every option. Images work out of the box (Linux and
macOS need Perl, which they normally ship).

Videos use the `ffmpeg` on your system. If there is none, the first video
downloads it once (about 60 MB, from
[ffmpeg-static](https://github.com/eugeneware/ffmpeg-static), GPL-3.0),
verified against a pinned checksum. Set `GHOSTFILE_NO_DOWNLOAD=1` to forbid it.

## For AI agents

Every command takes `--json`; `clean` lists what it took out in `removedFields`.
The package ships a skill that teaches an agent
when and how to use it:

```sh
mkdir -p ~/.claude/skills/ghostfile
npx ghostfile skill > ~/.claude/skills/ghostfile/SKILL.md
```
