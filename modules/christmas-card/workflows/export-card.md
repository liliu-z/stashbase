# Export Card to Video

Export the current Christmas card as a 9:16 (720×1280, 30fps) H.264 + AAC `.mp4` video with *We Wish You a Merry Christmas* background music directly into `cards/`, ready to share on phones (WeChat, iMessage, WhatsApp, Instagram, etc.).

1. Run the bundled export script directly—do not write a new script from scratch:
   ```bash
   node scripts/export-video.js
   ```
   *(On older installs where the card lives under `christmas-card/`, run `node christmas-card/scripts/export-video.js` instead.)*
   (It reads `assets/card.json` automatically, includes `assets/bgm.mp3` unless `"music": false` or `--no-music` is passed, and writes `cards/<recipient>-christmas-card.mp4` in ~1–2 seconds. Pass `--output <path>` only if the user asked for a specific filename, or `--music <path>` to use a custom audio file.)
2. Reply concisely with a clickable link to the saved `.mp4` video (for example: `[christmas-card.mp4](cards/christmas-card.mp4)`), so the user can preview it in StashBase or drag it straight out to share.
3. Only if the script exits with `MISSING_DEPENDENCY` (because `ffmpeg` or `python3` Pillow is not installed on this machine): link [index.html](index.html) and tell the user in one line to click the gold **Save MP4** button right below the card to generate the same 9:16 `.mp4` directly into `cards/`.
