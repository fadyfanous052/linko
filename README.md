# LINKO

Meet people worldwide: serious relationship & marriage, friendship & chat, or both.
Black & white, English by default with Arabic in Settings, anonymous random chat with
in-chat games, plus a games section. Adults 18+ only.

## How it runs

- Static PWA (`index.html`, `manifest.webmanifest`, `sw.js`) + one Vercel
  serverless function (`api/app.js`).
- Shared data (profiles, matches, chats, random pairing) lives in a free
  Turso (libSQL) database, so every visitor sees the same people.
- Identity is a device token stored in the visitor's browser — no email or
  password accounts in v1.

## Deploy

1. Create a free Turso database and copy its URL + auth token.
2. Import this repo into Vercel (framework preset: Other, root `./`).
3. Set environment variables in Vercel (Production + Preview):
   - `TURSO_DATABASE_URL`
   - `TURSO_AUTH_TOKEN`
4. Deploy. Tables are created automatically on first request.

Never commit real keys to this repo.
