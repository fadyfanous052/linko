# LINKO

Anonymous random chat with people worldwide. No profile, no name, no photo —
choose your country, choose who to talk to, press start, and chat with a
stranger online right now. Messages are deleted when the chat ends.
Black & white, English by default with Arabic in Settings, in-chat games
(rock-paper-scissors, tic-tac-toe, would-you-rather, truth-or-dare) plus a
games section against the computer. Adults 18+ only.

## How it runs

- Static installable PWA (`index.html`, `manifest.webmanifest`, `sw.js`) —
  works in Chrome on Android and installs to the home screen; on iPhone,
  open in Safari and use Share → Add to Home Screen.
- One Vercel serverless function (`api/app.js`) backed by a free Turso
  (libSQL) database for random pairing, chat relay, blocks and reports.
- Identity is a device token stored in the visitor's browser; only its
  hash is used server-side. No profile data is stored — a session row holds
  country / wanted country / interest only.

## Deploy

1. Create a free Turso database and copy its URL + auth token.
2. Import this repo into Vercel (framework preset: Other, root `./`).
3. Set environment variables in Vercel (Production + Preview):
   - `TURSO_DATABASE_URL`
   - `TURSO_AUTH_TOKEN`
4. Deploy. Tables are created automatically on first request.

Never commit real keys to this repo.
