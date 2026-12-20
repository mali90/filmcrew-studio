# The web app

![Mid-plan: the agent rail, spec inspector and live log](../docs/assets/studio-planning.png)

A localhost studio UI over the CLI pipeline — type one line, watch the 8-agent engine write the
plan, render it on Kling or Seedance, review every clip, request changes (they go back through the
engine), then approve with an optional Topaz upscale. Nothing here is a second pipeline: the server
spawns the same CLIs you run by hand, and every state the UI shows is derived from the artifacts on
disk (`runs/`), so a restart recovers every run from disk. (The work queue itself is in-memory: an interrupted child is flagged for recovery on the run page, but queued-not-yet-started work must be re-triggered.)

```
npm run web                    # http://127.0.0.1:5177 — serves the built UI + API on one port
node web/server/dev/demo.js    # http://127.0.0.1:5178 — dev harness: mock fal + fake LLM, zero spend
```

Install and build once before `npm run web`: `npm run web:install && npm --prefix web/ui run build` (from the repo root).
For UI development: `npm --prefix web/ui run dev` (Vite on 5173, proxying `/api` to 5177).

## Local requests

The production server binds to `127.0.0.1`. The request hook checks the Host on all requests, including `GET`, and accepts `localhost`, its subdomains, IPv4 loopback addresses, and `[::1]`. Use the configured local port. For writes, browsers must send `Sec-Fetch-Site: same-origin` or `none`. If that header is absent and `Origin` is present, the Origin's host and port must match Host. The Vite proxy preserves the browser request host. Local scripts without either browser header can call the API with a loopback Host.

## Layout

```
web/
  shared/api-types.ts   the single source of truth for API shapes (UI imports it; server mirrors it)
  shared/render-models.ts  typed facade over src/lib/render-models.js and src/lib/seam-rule.js —
                        per-model labels, cast caps, aspect lists and the seam rule itself, so the UI
                        never re-declares a cap or re-implements a join's strength in TypeScript
  server/               Fastify 5, plain ESM + JSDoc, tested with node:test
    app.js              buildApp() factory — all deps injectable (fastify.inject tests)
    lib/                run-scan (disk→status), run-service (orchestration), job-manager (CLI
                        children in 4 FIFO lanes), ring-log, artifact-watch, estimator, env-settings,
                        lineage (pure per-joint continuity from recorded seams), prompt-service
                        (prompt preview + the overrides sidecar; itself lazy-imported by the routes,
                        and it lazy-imports the composer so no engine module joins the static graph)
    routes/             setup/settings/doctor · runs · actions · media (range-served) · SSE · cast · environments
    dev/demo.js         the zero-spend dev server (mock fal + fake LLM; drives the Playwright e2e).
                        dev/seed-demo-run.js boots it with a rendered three-segment cut whose middle
                        clip was re-rendered, so the join chips, prompt sheet, re-render dialog and
                        reopen path are one click away — its seam modes come from chooseSeamMode and
                        its sidecars from the server's own composer, so the fixture cannot promise a
                        seam the renderer would not make
  ui/                   React 18 + TypeScript + Tailwind (CSS-variable tokens), vitest + Testing
                        Library + MSW, Playwright e2e; fonts vendored locally (no CDN)
```

## Principles

- **Plan before spend.** Creating a run only plans (LLM cost ≈ cents). Every money-bearing button
  carries its estimated price (`≈ $4.20`); estimates come from `web/server/lib/prices.json` —
  editable ballparks, clearly labeled, never billing.
- **Artifacts are truth.** Run status is derived by `run-scan.js` from what exists on disk
  (`spec-NN.json`, clips, `render.json`, masters) plus the small per-run `web.json` manifest
  (lineage, costs, approval). No database; restart-safe by construction.
- **Stitch precedes review.** A full render ends assembled; probes and job re-renders are
  auto-assembled (free) the moment clips land — the review player always has a current master.
  Approve only finalizes (and optionally Topaz-upscales below 1080p), and it is the app's **only**
  upscale path: `UPSCALE_ENABLED`, the CLI flag meaning "upscale every sub-1080p clip of anything you
  finish from a terminal" (a render, or a bare `npm run assemble`), is pinned off in
  `run-service`'s `env(runId)` — the one environment every job the service enqueues is built from
  (plan, revise, render, probe, job re-render, assemble, and the approve-time upscale itself), which
  is every child that can reach a render. So the flag can never turn the free lane — or a render
  priced as a render — into an unquoted Topaz bill. The upscale you pay for is the one you asked for.
  Exactly two of the repo's own CLIs start outside that env, both deliberately: `POST /api/doctor` spawns
  `src/cli/doctor.js` on the **box's own** environment, because doctor's job is to report what *this
  machine's* `.env` says — pinned, it would tell you the flag is off while `npm run doctor` in a
  terminal on the same box read the same file and told you it is on — and `mint-voice`, which mints a
  voice and renders no clip, so it has no upscale to suppress.
  `server/test/integration/upscale-flag-pin.test.js` reads **`web/server`'s** source as text and
  fails, naming the file *and* what it starts, on anything there that starts a child and is neither
  built from `env(runId)` nor licensed by name — so a second, different child added inside either of
  those two files fails too, because each licence covers one file-and-child pair and nothing else.
  The net is deliberately coarser than "repo CLIs", so its licence list is longer than two: it also
  names the children that were never candidates for the pin — the browser opener, `open -R`, the
  provider installer, `ffmpeg`, and the server restarting itself. Being a text scanner it can be
  written around by a path computed at runtime; it is here to catch the ordinary mistake, not an
  adversary.
  It is a coarse net, and deliberately so: it trips on every `enqueue`/`spawn`/`execFile`/`fork` it
  can see, whatever they name, and asks each one to prove itself. A false positive costs one line in
  its `EXEMPT` map; a false negative costs somebody money. What it cannot do is worth knowing before
  you lean on it — it is a text scanner, not a parser, so a callee computed at runtime, a spawn
  inside a dependency, or work handed to a shell all walk past it. It is there to catch the ordinary
  mistake, not a determined author.
- **Finalized means finalized, on the server.** Once a run is approved, `render`, `revise`,
  `rerender-job`, `assemble` and `plan` refuse it with a 409 — the guard lives in `run-service`, not
  in the buttons, so a stale tab cannot spend against a delivered film. `POST /reopen` is the way
  back: it moves one timestamp in the manifest, deletes nothing, and is itself refused while a paid
  upscale is still writing the file being delivered. Every delivery is kept in the manifest's
  `finals` history; "complete" means the approval is newer than the last reopen.
- **A joint is chained by identity, not by a flag.** `lib/lineage.js` is pure: segment *i* continues
  from *i−1* iff the seam it recorded was taken off the clip that is *actually* at position *i−1* in
  this cut. Runs from before seam records existed are replayed from take history and marked
  `confidence: 'derived'`. It shares fixtures with `src/lib/seamstitch.js`, because a stitcher and a
  UI that disagreed about a join would mean one of them is lying. `serializeRun` exposes continuity
  as take/job ids only — never filesystem paths.
- **Engine configuration.** The host `config.js` freezes environment variables on import. Provider work runs in CLI children that read current settings. The server can statically import configuration-free modules and their configuration-free dependencies, including the model registries and pure cast draft helpers. Leak-canary tests check the transitive static imports. The server uses the same local commit engine as the CLI.
- **One SSE stream per run** (`snapshot` first, then typed events; `Last-Event-ID` resumes log
  lines) + one global stream (queue, run status). Progress is never a fake percentage.

## API

See `web/shared/api-types.ts` for shapes. Routes: `GET /api/health`, setup
(`/api/setup/status|validate-llm|validate-fal`), settings (`/api/settings/env[/preview]|defaults`),
`POST /api/doctor`, `GET /api/storage`, runs CRUD (`/api/runs[/:id]`, `spec`, `log?cursor`,
`estimate`), prompts (`GET /api/runs/:id/prompts`, `GET …/prompt?job=K2[&take=t1]`, and editing via
`PUT …/prompt` / `DELETE …/prompt?job=K2`),
actions (`render|revise|rerender-job|assemble|approve|reopen|cancel|dismiss-error|plan|reveal`), SSE
(`/api/runs/:id/events`, `/api/events`), media (`/api/media/runs/*|out/*|elements/*|studio/*|references/*`, range-served),
cast (`/api/cast/characters|references|voices|profiles`, profile CRUD via
`POST/PUT/DELETE /api/cast/profiles[/:slug]`, asset linking via
`POST /api/cast/references/:id/assign` and `POST /api/cast/voices/:key/assign`),
environments (`GET /api/environments`, descriptive-only setting CRUD via
`POST /api/environments` and `PUT/DELETE /api/environments/:slug`; a run's optional
`environment` slug is validated against disk before any LLM spend).
`POST /api/runs` takes a backend id as `<model>@<provider>` (legacy `kling`/`seedance` still
accepted) and rejects — before any child spawns — a cast larger than that model's ceiling or an
aspect ratio the model does not render.
Errors are always `{error, hint}`.
`POST /api/runs/:id/assemble` also accepts a `{composition: {jobId: takeId}}` body to stitch a
mixed cut from existing takes without re-rendering — an API-level feature for now (the UI's
re-render flow composes cuts automatically).
`POST /api/runs/:id/rerender-job` takes `boundaries` — `auto` (default: mirror the joins the cut
already has, never silently repair a broken one) · `both` · `start` · `end` · `none`. In a cascade
the closing pin belongs to the last job in the chain and to no other.
Every spending action returns **409** on a finalized run, with `POST /api/runs/:id/reopen` named as
the way forward; the run's serialized shape carries `continuity` (per joint) and each take's
`promptSource`, and prompt saves/discards arrive on the run stream as a `prompt-override` event.
Reading or editing a prompt spends nothing — no model call, no render — and edits are stored
verbatim in `<runDir>/prompt-overrides.json`; the system's share (style, identity, seam pins) is
never stored, only re-composed at render time. See [../docs/PROMPTS.md](../docs/PROMPTS.md).

### Cast Creator

The setup welcome screen links to **Open Cast**. Cast and Settings are available before video setup so a local character can be saved without provider keys. Video creation still opens the wizard until setup is complete.

The creator lives at `/cast/new` and `/cast/drafts/:id`. Existing characters use `/cast/:slug/generate` and reopen their own extension sessions there. The cast service manages local draft state and merges per-job journals into it. The image worker executes a saved request in the serial `cast` queue lane with one provider request per image. Profile jobs share the `plan` lane. Draft files and character history live under `CAST_STUDIO_DIR` (default `elements/studio/`). Media URLs come from the server. Studio manifests and receipts stay on disk. [Storage and lock recovery](../docs/SETUP.md#cast-storage)

The table uses `/api/cast/drafts/:id` as the base for draft-specific paths. See [shared types](shared/api-types.ts) and [client methods](ui/src/api/client.ts).

| Route | Contract |
|---|---|
| `GET /api/cast/image-models` | Returns image model IDs, provider key presence, per-shape `prices`, optional `editPrices` when one reference changes the estimate, default and custom configuration. |
| `GET /api/cast/drafts[?status=…]`, `GET /api/cast/drafts/:id` | Returns `{drafts}` or `{draft}`. The generic list includes profiles written outside Studio and omits bound sessions, which are listed by character. `hasProfileDraft` distinguishes a numbered LLM answer from a manual edit alone. |
| `POST /api/cast/drafts` | Accepts `scratch` (default), `upload`, or `extend`. Scratch requires a description, while upload accepts an empty description. Extend takes the character slug in `target` and optional `heroRef`. For a session at a capacity limit, send its ID in `replace` and its `expectUpdatedAt` to start a successor while keeping the old history. Returns `201 {draft}`. |
| `PATCH` draft | Updates the brief, style or model. Send field-level `expect` values and optional `pending` values from a prior save with no response. A conflicting edit returns 409. |
| `POST /uploads` | Multipart with `consent=true`, `expectUpdatedAt`, and one `file` (last). A view also needs `view`, `heroId`, and `expectImageId` (empty string for an empty slot) and accepts `expression` or `text`. For a hero upload, optional `style` overrides the draft style and `select=false` stores an unselected candidate. Returns `201 {draft,image}` after the local write. |
| `POST /estimate`, `POST /batches` | A free estimate returns `quote`, `updatedAt`, `model`, `provider`, `perImage` and `estUsd`, with `unknownPrice` for an unpriced order. Send the same batch body, the quote, `expectUpdatedAt` from the estimate, and one `clientToken` per confirmed order. A fresh accepted order returns 202. A replay of the same token returns 200 with `duplicate: true` and the original batch. A changed quote or supplied revision returns 409 before purchase. |
| `POST /batches/:bid/cancel`, `POST /batches/:bid/retrieve` | Send an empty request. Cancel may race with acceptance. Retrieve uses the original receipts for result fetches and returns 202 when queued. |
| `PUT /selection` | Sends the full `{hero, views, descriptions?}` set with optional `expect: {hero, views}`. The server folds completed matching views into the selection subject to capacity and take order. Refresh after a 409. |
| `GET /profile`, `PUT /profile`, `POST /profile` | GET returns text, its `textRev` and the commit `rev`. PUT takes `{markdown, expect?, pending?}` where `expect` is the prior `textRev` and `pending` is the text from a save with no response. It returns `{draft,textRev}`. POST queues one LLM call and accepts `{clientToken, expect: {updatedAt, textRev}}` to bind it to the reviewed brief and text. The same token returns the original job. A successful redraft archives the reviewed edit beside the answer. If a newer edit appeared during generation, Studio keeps it active and identifies the saved answer. |
| `POST /commit` | Requires `expect: {name, style, hero, views, descriptions, profile}`. Use the reviewed profile `rev` for creation, or `null` for an append. The local write returns `{slug, files, profile, mode}` with 201 on the first save and 200 on replay. |
| `POST /discard`, `DELETE` draft | An empty POST soft-discards an idle draft. Hard deletion requires the confirmed `images`, `done` and `updatedAt` query values. Include `profileVersion` whenever the draft or its list row supplies it. This covers numbered answers and local edits to `profile/edited.md`, even when `updatedAt` stays the same. A stale confirmation returns 409. Drafts held in Studio history belong to the character. |
| `GET /events` | Starts with a `snapshot` then emits draft, batch, image, and profile updates. Clients refetch on changes. Global `/api/events` also emits cast status and character change events. |

`CastBatchBody` has `looks`, `views`, `edit`, `more`, `restyle` and `retrieve` variants. Use `{kind: 'edit', imageId, preset: 'clean-front'}` for the clean-front edit. An order retry after a missing response reuses the original body, token, quote and revision. A later fresh order uses a new confirmation and token. The worker checks every paid request against the fingerprint stored in the draft before claiming the batch or uploading files. A changed order or a queued order from an older build without a fingerprint stops before submission. Check prior receipts and review a fresh estimate before ordering again. A provider timeout before a receipt can leave an uncertain charge. GET-only retrieval needs an accepted request receipt and may fail after the provider expires the result. [Image pricing and billing](../docs/COST.md)

Character endpoints use the base `/api/cast/profiles/:slug`.

- `GET /drafts` lists the bound sessions. `GET /history` returns drafts, counts, current references and a history `version`, plus recovery information when applicable. `used` maps each draft to the images already present in current references.
- `POST /references` takes `{draftId, imageId, version}` to append a history image locally and returns `201` with a `CastCommitResult`. The seven-reference cap and current ownership are checked before the write.
- `DELETE` with `draftImages` and `historyVersion` confirms the reviewed Studio history. Add `abandonRequests` with the exact positive count when confirming deletion of recoverable requests. `deleteRefs=1` also deletes owned references. A deletion without the history count takes the legacy path and keeps Studio history. Refresh and reconfirm after a 409.
- `GET /api/settings/defaults` returns the saved `imageModel` or `null` for Automatic. `POST /api/settings/defaults` accepts a model ID or `imageModel: ""` to clear it.
- `POST /api/queue/:queueId/cancel` accepts optional `{runId}`. When supplied, the queue ID and run ID must match the same live job. Send both when cancelling from the UI.

## Testing

```
npm --prefix web/server test     # unit (status derivation, queue, sentinels, estimator, paths)
                                 # + integration (fastify.inject over the REAL CLIs with the mock
                                 #   fal server + fake LLM in tmp dirs — full loops, SSE, media)
npm --prefix web/ui test         # vitest + Testing Library + MSW component/page tests
npm --prefix web/ui run e2e      # Playwright (chromium) — starts dev/demo.js itself, zero spend
```

Everything runs without keys, network, or spend. The separate [developer image checks](../docs/COST.md#developer-smoke-checks) use real providers only when explicitly requested.
