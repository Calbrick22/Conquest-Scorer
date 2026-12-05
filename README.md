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
