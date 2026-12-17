# Make a Christmas Card for Someone

Create a warm, personal Christmas card with minimal friction.

1. Read `christmas-card/assets/card.json` and check `context/me.md` for any saved details (such as the sender's name or preferred language).
2. If the user hasn't mentioned their relationship with the recipient yet, ask **one quick question**: *How do you know them (e.g., family, close friend, coworker), and is there anything special you'd like to mention?* (Skip asking if they already told you.)
3. Whenever the user shares context during the conversation (their own name, how they sign off, preferred style, or notes about people they're writing to), save it right away in `context/me.md` (or `context/`) so they never have to repeat it.
4. Write concise, heartfelt copy matching the user's language (`to`, `greeting`, 2–3 short sentences in `message`, `from`, and a fitting `theme` from `winter-pine`, `classic-crimson`, `cozy-parchment`, or `midnight-gold`).
5. Update `christmas-card/assets/card.json` and reply with a clickable link to [christmas-card/index.html](christmas-card/index.html) so they can watch the animation right away, edit text or color, or click **Save MP4** to save a 9:16 video straight into `christmas-card/cards/`.
