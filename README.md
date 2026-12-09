# StreamFirst

StreamFirst runs a loopback dispatch desk for two sample field editions. A local HTTP server sends HTML over several writes. The browser reads the real response stream, inserts complete articles as they form, and unlocks a column's full read only after that column's current draft has remained continuously visible in the reading window for a short preview dwell. The desk records receive ranges, article arrival, viewport intersection, dwell completion, Resource Timing and actual reading requests.

## Windows setup

Use Node.js 22.13 or later. The browser probe uses a local Chromium installation and defaults to Google Chrome or Microsoft Edge at their usual Program Files locations.

```powershell
npm ci
npm start
```

Open http://127.0.0.1:4077 in Chrome or Edge. Choose **Tidal crossing** and **Narrow crossing**, then select **Receive edition**. The first column previews as it arrives; keep it in the reading window for about a second and its **Read column** control enables on its own. Use **Reveal column** for an article below the reading window — scrolling a column away before the threshold discards its partial dwell, and opening the Pocket digest pauses the same clock. When all required columns have entered the window and the dispatch is sealed, **Read collected edition** opens the materialized volume. **Short dispatch** leaves a required column available as a digest. **Interrupted crossing** closes the response partway through a card and shows the remaining columns as digests.

Expand **Delivery measurements** to see milestones, the browser timeline and sender byte accounting. **Save delivery receipt** downloads JSON for the run. To compare, receive the same edition in two profiles, then choose **Compare two deliveries**. Use **Reading history** to review or clear visits for the selected edition.

### Preview dwell gate

A column does not unlock **Read column** on the first IntersectionObserver hit. Its current draft must stay continuously inside the reading window for `READ_DWELL_MS` (1200 ms, defined in `observe/dwell.js`). The row shows **Previewing · keep in view** with the button disabled while the spell runs; when the deadline is reached a timer re-renders the row, so the unlock happens without another scroll or input event.

The spell restarts from zero whenever the column leaves the window or a reader surface (the Pocket digest or the full reader dialog) covers it and it is exposed again. Qualification is bound to the exact delivered draft token (`reading/book.js#draftToken`): when the same slot switches manuscripts — for example the shared `crossing` column of **Tidal crossing** ("Crossing log") and **Ridge traverse** ("Saddle crossing") — time earned by draft A never counts toward draft B, and a fresh dispatch builds a fresh tracker. Once a draft has qualified, the full-read credit stays with that draft even if the reader scrolls away. The dwell completion appears as the **Dwell ready** milestone column and the amber `dwell` point on the browser waterfall.

```powershell
npm test
npm run build
npm run test:browser
```

The unit and HTTP tests use Node's test runner. The Chromium test runs the delivered desk against an ephemeral loopback server, clicks the reading controls and captures the app's saved receipts. Set `STREAMFIRST_CHROMIUM` to the path to another local Chromium binary if needed. Set `STREAMFIRST_EVIDENCE` to a file path to save the evidence elsewhere. The default is `.browser-run/evidence.json`. Build output runs with `node .build/transport/main.js`, serves its own assets and includes a deterministic manifest of runtime files and sample plans.

## Entrypoints

- `transport/main.js` listens on `127.0.0.1`. Set `PORT` to change the default.
- `POST /api/runs?edition=tidal&profile=narrow` reserves a single-use dispatch and returns the catalogue, stream URL and write journal URL.
- `GET /api/stream/<id>` sends framed HTML. `GET /api/journal/<id>` returns the local sender's offsets and outcome.
- `GET /api/read?edition=tidal&tier=digest&column=pier` returns the materialized reading. The desk chooses the route from the current dispatch, exposure and visit history.
- `desk/app.js` starts the browser application. `desk/session.js` owns each delivery, `intake/receiver.js` reads it, and `reading/navigation.js` selects the next reading route.

A resource entry measures the network request and IntersectionObserver measures geometry in the page. The sender and browser use separate clocks. Match their byte ranges to reconcile writes with reads. Chromium controls how writes combine into reads, so live timings and per-read byte counts may vary between runs.
