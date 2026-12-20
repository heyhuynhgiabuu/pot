---
name: media-tools
description: "Inspect, extract frames, convert audio, or read scanned PDFs inside the bot's VM using ffmpeg, ffprobe, pdftotext, and pdftoppm without adding custom tools."
---

## Goal
Analyze and process video, audio, and PDF files attached or saved in `/workspace` using standard CLI tools inside the VM (`bash` + `read`) while staying well inside the 1 GiB VM memory budget.

## Check tools first
Before running media commands, check which binaries are installed in this VM:
```bash
command -v ffmpeg ffprobe pdftoppm pdftotext jq rg git sqlite3
```
If a required binary is missing (for example on the stock Gondolin image before `pot-alpine` is installed), say plainly which tool is missing and what you could not inspect. Never guess media contents.

## Scratch space rule (important)
The VM's `/tmp` is RAM-backed (`tmpfs`, ~492 MiB) inside a 1 GiB VM. Always write temporary frames, audio clips, and rendered PDF pages to `/workspace/.tmp/` and remove them when finished:
```bash
mkdir -p /workspace/.tmp
# ... work ...
rm -rf /workspace/.tmp
```

## Video inspection workflow
1. Probe duration, resolution, codec, and audio streams first:
   ```bash
   ffprobe -v error -show_format -show_streams -of json "/workspace/<file>"
   ```
2. Extract a compact contact sheet PNG with `-threads 2` (do not dump dozens of full-res frames):
   ```bash
   ffmpeg -y -loglevel error -threads 2 -i "/workspace/<file>" \
     -vf "fps=1,scale=640:-1,tile=2x3" -frames:v 1 "/workspace/.tmp/sheet.png"
   ```
   For longer videos, lower `fps` (for example `fps=6/<duration_sec>`) so the contact sheet covers the whole clip in one image.
3. Call `read` on `/workspace/.tmp/sheet.png` to inspect the frames visually, then delete `/workspace/.tmp/`.
4. **Memory limit note:** Decoding 1080p H.264/HEVC 10-bit and 4K H.264 contact sheets works comfortably (~85–165 MiB peak RSS). Avoid heavy 4K 10-bit HEVC *re-encoding* with `libx265` inside the 1 GiB VM (it can hit OOM exit 137); keep edits to stream copy (`-c copy`), downscaling (`scale=1280:-2`), or `libx264`.

## Audio workflow
- Probe metadata with `ffprobe` as above.
- Extract or trim audio into `/workspace/`:
  ```bash
  ffmpeg -y -loglevel error -threads 2 -i "/workspace/<in>" -vn -ss 0 -t 60 -c:a aac "/workspace/<out>.m4a"
  ```

## PDF workflow
1. Try text extraction first (fast and token-cheap):
   ```bash
   pdftotext -layout "/workspace/<file>.pdf" - | head -n 400
   ```
2. For scanned, chart-heavy, or layout-sensitive pages, render a bounded page range at 150 DPI and inspect with `read`:
   ```bash
   pdftoppm -png -r 150 -f 1 -l 5 "/workspace/<file>.pdf" "/workspace/.tmp/page"
   ```
3. Delete `/workspace/.tmp/` after reading.
