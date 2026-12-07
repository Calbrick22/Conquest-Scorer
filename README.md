# Conquest Scenario Scorer

Round-by-round scoring for Conquest: The Last Argument of Kings scenarios
(2026 scenario pack, Chios 2025 tournament pack and core rulebook).

## Install on a phone
- **iPhone:** open the page in Safari, tap Share, then Add to Home Screen.
- **Android:** open it in Chrome and tap **Install app** on the home screen (or ⋮ menu, Install app).

Once opened with a connection, it works fully offline.

## Updating
Replace `index.html` and push. Installed copies pick up the new version the
next time they're opened with a connection, and use it from the open after that.
If you add, rename or remove other files, also change `VERSION` in `sw.js`.

## Data
Games and results are saved in each person's own browser on their own device.
Use History, then Export backup / Import backup to move them between devices.

## Hosting (GitHub Pages)
The site is served straight from the root of the `main` branch
(Settings, Pages, Source: *Deploy from a branch*, `main` / `/ (root)`).
`.nojekyll` tells Pages to serve the files as-is.

## Where things live
Everything is in `index.html`:
- Lines ~16-22: embedded fonts (base64). Lines ~25-423: embedded jsPDF library. Don't edit these.
- `// ---------- Scenario definitions` (start of the second `<script>`): the `SC` array.
  Each scenario lists its `zones` (x/y in inches on the table, `s` = size, `v` = VP,
  `t` = friendly to player 1/2), `markers`, `counters` (kill points etc.), `extras`
  (bonus rules), and the `vp` / `special` text shown in the Rules view and PDF.
- `function score(sc,g,i,p)`: works out one player's VP for one round from those definitions.

## Leagues (Vercel + Neon)
Leagues need a small server: `api/league.js`, a Vercel serverless function
that stores leagues in Postgres (Neon). The rest of the app still works
without it; the Leagues section on Home only appears once it's connected.

- **Vercel project:** import this repo (framework preset *Other*, no build
  command) and set `DATABASE_URL` to the Neon connection string. Tables are
  created on first use and all start with `cl_`, so a shared database is fine.
- **Optional `CREATE_KEY`:** if set, creating a league asks for this key.
- **Connecting the GitHub Pages copy:** set `API_URL` in `index.html`
  (search for `const API_URL`) to the Vercel address, e.g.
  `https://conquest-scorer.vercel.app`. The copy served by Vercel itself
  needs no change.
- **How it works:** no accounts. Each player gets a secret link
  (`…#league=TOKEN`) and the organiser gets a separate one. Results only count
  once the opponent confirms them; army lists stay hidden until both players
  in a game have locked theirs.

### League notifications

Each player can turn on notifications per league, per device, from the league screen. They're told when an opponent sends, confirms or disputes a result, locks an army list, or when the organiser sets a score, resets a match or changes a round's scenario. The organiser is told about disputes. Tapping a notification opens the league.

This uses standard web push, so it works on Android (Chrome, Firefox, Edge) and desktop browsers. On iPhone it needs iOS 16.4 or later and the app added to the Home Screen. The server creates its own push key pair on first use and keeps it in the `cl_config` table, so there's nothing to set up. Optionally set `VAPID_SUBJECT` (a `mailto:` or https address) in Vercel. Subscriptions live in `cl_push` and are deleted with their league, or when the push service says they've expired.

### Scoring together (live scoring on two phones)

Two phones can score the same game at once. In a league, either player taps **Score together** on the round page and the other taps **Join live game**. For a friendly, tap **Score together** on the game screen and send the invite link (`…#live=ID.KEY`).

- Each tap is sent as a small change (a zone set, a counter +1), not the whole scoreboard. The server numbers the changes in one order (`cl_live_ops`) and every phone rebuilds the board from the starting board plus the changes, so both phones always agree, and two "+1" taps at the same moment both count. Retries carry the same change id, so they never count twice.
- Your own taps show at once; the other phone's arrive within a second or two (the app checks every 1 to 1.5 seconds while a live game is open). Taps made without a connection wait and send when it's back.
- Undo only takes back your own last change. Each phone can look at a different round.
- Finishing on either phone saves the result on both. A league game goes in as an agreed (confirmed) result when both players joined; otherwise it's sent for the opponent to confirm.
- While a league live game has taps, the match's scenario can't be changed. Resetting the match or setting its score ends the live game.

## Sync across devices
`api/sync.js` (same Vercel project and database) keeps a person's results, games
in progress, names, draw settings and leagues the same on all their devices.
Turn it on under History, Sync; "Add a device" gives a link (`…#sync=ID.SECRET`).

- Everything is encrypted in the browser (AES-GCM) with a key derived from the
  secret in the link. The server only stores opaque item keys and ciphertext
  (tables `cl_sync_spaces`, `cl_sync_items`) and never sees the key.
- Each result, game and league is a separate item, so devices merge rather than
  overwrite; if the same item changed on two devices, the newer change wins.
  Deletes sync too. Display size and the sync link itself stay per device.
- Losing every device and the link means the synced copy can't be decrypted.

### Testing locally
```
npm install
DATABASE_URL=postgres://user:pass@localhost/league node scripts/dev-server.js
```
Then open http://localhost:8790/ (serves the app and the API together).
