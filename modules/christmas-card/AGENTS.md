# Christmas Card

A simple, animated 9:16 Christmas card project. Keep every interaction light, warm, and effortless for first-time users—no setup questionnaire required.

## Files

*(Files live at the project root on current installs, or inside `christmas-card/` on older installs—use whichever layout exists and keep every edit, command, and link relative to it.)*

* **Live card**: [index.html](index.html) plays the 9:16 particle Christmas tree animation with *We Wish You a Merry Christmas* background music ([assets/bgm.mp3](assets/bgm.mp3)), loads its text, color theme, and music toggle from [assets/card.json](assets/card.json), and has a **Save MP4** button that saves a 9:16 `.mp4` video (with music when unmuted) directly into `cards/`.
* **Card data**: [assets/card.json](assets/card.json) holds `to`, `greeting`, `message`, `from`, `theme` (`winter-pine`, `classic-crimson`, `cozy-parchment`, or `midnight-gold`), and `music` (`true` by default).
* **Video export script**: [scripts/export-video.js](scripts/export-video.js) renders the current card into a phone-ready 720×1280 H.264 + AAC `.mp4` with background music inside `cards/` in ~1–2 seconds.
* **Saved videos**: [cards/](cards/) stores exported 9:16 `.mp4` videos ready to share on phones.

## Workflows

| I say | Follow | What to do |
| --- | --- | --- |
| "Make a Christmas card for …" | [workflows/make-card.md](workflows/make-card.md) | Ask one quick question about our relationship if needed, personalize the card, and update the live preview |
| "Export card to video" | [workflows/export-card.md](workflows/export-card.md) | Run `node scripts/export-video.js` to save a 9:16 `.mp4` directly in `cards/` |

## Rules

* **Remember context automatically**: whenever the user mentions their name, preferred language or tone, or details about friends and family while chatting, save it right away in [context/me.md](context/me.md) (or a short file in `context/`) without asking them to run a setup step.
* **Keep it easy**: ask at most one short, natural question at a time—never overwhelm the user with a long form.
* **Warm and genuine**: match the user's language automatically and write like a real handwritten Christmas note.
* **Link every change**: end replies with a clickable link to the updated preview or saved video (for example: `[index.html](index.html)` or `[mom-christmas-card.mp4](cards/mom-christmas-card.mp4)`).
