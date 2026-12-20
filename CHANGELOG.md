# Changelog

## 1.6.0 — Unreleased

### Added

- **Cast Creator** in Studio. Start from a description or a picture you have permission
  to use. Compare eight styles, choose a look, add matching views and write or draft the
  profile. Local uploads and saves work without an image-provider key.
- **Generate** on an existing character. Choose the drawing source and append views
  without replacing the original references, profile or voice. Studio checks ownership,
  source changes, numbering and the seven-reference limit before ordering and saving.
- **Studio history** keeps previous takes and unused images until confirmed character
  deletion. Review pictures at full size with keyboard navigation and add an unused
  picture to the references without paying again.
- **Image model** in Settings → Defaults. Choose GPT Image 2.6 Sunburst, Flare or
  Nano Banana 3 on fal.ai or Segmind, use Automatic, or configure a custom endpoint.
  The creator shows estimates and records bills when providers return them.
- Terminal support for `cast-draft`, `cast-images`, `cast-profile` and a paid Wren
  comparison via `cast-smoke`. The smoke tool has its own cumulative $3 spending guard.
  [Setup](docs/SETUP.md#cast-creator) · [Costs and recovery](docs/COST.md#cast-creator)

### Changed

- Studio checks loopback hosts on reads and writes and refuses cross-site browser writes.
  Keep local clients on the Studio origin. [Request rules and draft API](web/README.md#local-requests)
- Cast drafts, profiles and references need a filesystem with hard links for exclusive
  writes. An interrupted save can resume using its recorded files. Check the owner
  before removing a stale lock. [Storage and locks](docs/SETUP.md#cast-storage)

### Fixed

- Losing a purchase reply preserves the order and quote for retry. A provider receipt
  can recover a result without buying it again. Changes in another tab invalidate stale
  selections and confirmations, while autosave preserves unrelated edits.
- The shared sticky header and step bars now paint their intended backgrounds over
  scrolling content in both themes. Navigation also fits narrow screens.

## 1.5.1 — 2026-12-12

### Changed
- **The planner model list is current again.** The curated catalog in `src/lib/models.js` — the one
  list behind the setup wizard's model question, the Settings model picker and what a blank
  `LLM_MODEL` resolves to — now defaults Claude to `claude-opus-5-5` (alternatives
  `claude-fable-5-2`, the most capable, then `claude-sonnet-5-5` and `claude-haiku-5-5`), OpenAI to
  `gpt-6.2-sol` (`gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6-luna`) and Gemini to `gemini-4-neon`
  (`gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-3.8-flash`), and offers Copilot's dotted CLI ids
  (`claude-opus-5.5`, `claude-sonnet-5.5`, `gpt-6.2-sol`, `claude-haiku-5.5`) beside its own
  default. A default is no longer listed again among its own alternatives. `.env.example` now ships
  `LLM_MODEL=` blank, and the CLI setup wizard writes it blank when you press Enter on the default
  it offers, so a fresh install follows the provider's default instead of pinning an id that ages
  out; an id you type there is saved as typed — a pin, even when it is today's default. `.env.example`
  and [docs/PROVIDERS.md](docs/PROVIDERS.md) name the new ids. A model you already saved, or
  type into **Custom…**, is used as before — nothing migrates. Every parameter the requests now leave
  out is optional on every provider's API, but an older model whose output limit is below the new
  per-provider budget (below) answers HTTP 400 until you set `LLM_MAX_TOKENS` to at most that limit.
- **The output budget is now sized per provider, and `LLM_MAX_TOKENS` overrides it.** Current models
  think before they answer, and the thinking counts against the same output budget as the answer, so
  the old single default of 8192 tokens could run out before a long plan was finished. With
  `LLM_MAX_TOKENS` unset, an API call now allows Claude 16000, OpenAI 25000 or Gemini 32768 tokens;
  set it to use your own number for every provider. It is a ceiling: you are billed for the tokens a
  call actually produces, thinking included, so a higher ceiling costs more only on a call that uses
  it. OpenAI calls now send it as `max_completion_tokens` (GPT-6 has deprecated `max_tokens`), and a
  value that is not a positive whole number (zero, negative, fractional or not a number at all) is
  refused by name before anything is sent. A model
  that rejects the budget as above its output limit gets an HTTP 400 that now says "set
  LLM_MAX_TOKENS to at most <model>'s output limit" (a 400 about the input overflowing the context
  window keeps the provider's own wording); the setup check sends a much smaller budget, so it
  passes on such a model and the first planning call is where this shows.
- **A temperature is sent only when you set one.** `LLM_TEMPERATURE` used to default to 0.7 and ride
  along on every API call; it is now unset by default and, while unset, left out of the request
  entirely for Claude, OpenAI and Gemini alike. Set it only for an older model that still takes one
  (an explicit `0` is sent as 0); a value that is not a number is refused by name before anything is
  sent, rather than silently dropped. The CLI transport never sent one and is unchanged.
- **An LLM API request may now take 290 s (was 180 s), and `LLM_TIMEOUT_MS` sets it, up to 295 s.**
  The adapters wait for the whole reply in a single response, and a thinking model writing a full
  spec can work past three minutes before it sends a byte. A value above 295000 is capped at 295 s,
  with a warning in the log: Node's built-in fetch gives up waiting for a reply's headers at 300 s
  whatever the app asks for, so a longer setting could never take effect. A plan that needs longer
  should use `LLM_TRANSPORT=cli` or a faster model. Unset, blank or anything but a positive number
  keeps the 290 s default. The setup check does not use it: it waits at most 60 s per request.
- **A curated pick in the model picker now says it is pinned.** Choosing one of the listed
  alternatives used to caption it as a comparison ("Most capable than the default."), which read as
  nonsense and left out the one thing that matters. The caption is now the hint followed by
  "Pinned — won't follow future default changes.": a saved id stays put when a later release moves
  the provider's default, so leave the picker on **Provider default** to follow it. A saved id that
  happens to equal today's default is shown as its own "current default, pinned" option with the
  same warning, instead of passing for **Provider default** (or opening as a custom id).
- **Only the answer text is read from a reply.** Claude's reply is read from its `text` blocks only
  (current models open it with thinking blocks), Gemini parts flagged `thought: true` are skipped,
  and only string content is read from an OpenAI message. The requests do not ask for Gemini's
  thought parts, so this is a safeguard: reasoning that did come back would otherwise sit in front of
  the JSON plan the next agent has to parse.

### Fixed
- **Current Claude and GPT-6 models no longer fail every API call with HTTP 400.** They reject
  sampling parameters, and every planning call — like the setup check and the wizard's AI helpers —
  carried a temperature, so an API-key setup on a current model could not plan at all. None is sent
  now unless you set `LLM_TEMPERATURE`; if you have, and the provider answers 400 about it, the error
  says "remove LLM_TEMPERATURE — <model> rejects sampling parameters" instead of only the raw HTTP
  body — or, when the model takes a temperature but not that value (Gemini or OpenAI outside 0–2),
  that the value is out of range; when the provider's message says neither clearly, only that the
  model rejected the value. Neither the HTTP layer nor the planner's "could not be parsed" re-ask
  repeats a 400, so finding that out costs one request.
- **A truncated, refused, blocked, unfinished or overflowing reply now says so, and why.** Over the
  API it used to surface as an "empty completion", or as half a JSON plan handed on as if it were
  whole. A reply
  that stopped at the output budget now fails with an error that names the budget used and the knob
  to raise ("stopped at the output budget (16000 tokens, thinking included) — raise
  LLM_MAX_TOKENS"); a Claude reply that filled the model's context window
  (`model_context_window_exceeded`) says to shorten the input — the brief, the cast profiles —
  because a larger output budget would not help, and so does an OpenAI `length` stop that came
  before the budget was used up (the usage figure in the reply tells a full context window from a
  spent budget; without one the error names both fixes); a refusal (Claude's `refusal` stop, OpenAI's
  `message.refusal`) and a blocked reply (OpenAI's `content_filter`, Gemini's safety and
  unsupported-language finish reasons, image blocks included, and blocked prompts) each say which
  it was; a reply that ended any other way than the provider's own "finished" says so and quotes
  the reason — a tool-call end such as Gemini's `UNEXPECTED_TOOL_CALL` or `MALFORMED_FUNCTION_CALL`
  (these requests send no tools), or one this app does not know — whatever text came before it;
  and a blank reply is still "returned an empty completion". Each error carries
  `err.reason` — `truncated`, `context`, `refused`, `blocked`, `stopped` or `empty`, and for the
  request itself (below) `timeout`, `interrupted`, `malformed` or `unreachable` — for callers that
  branch on it.
  The planner stops at any of these but a blank reply instead of re-asking with "your previous reply
  could not be parsed": the same prompt at the same budget stops the same way, so that second call
  was only a second bill. An unparsable or blank reply still gets its one re-ask. A revision's
  routing call follows the same rule: a router that answers without usable tags still falls back to
  the content agent, but one that hits any of these stops the revision ("Revision router: …")
  instead of buying an edit from an agent the feedback was never routed to.
- **A setup that cannot plan now says so at once.** With no API key, or an `LLM_MAX_TOKENS` or
  `LLM_TEMPERATURE` that is set but unusable, the planner sent nothing, tried again, and then
  reported that the agent "could not return a valid spec JSON" — with the real cause at the end of
  the line. It now stops on the first try with the setting's own message (`err.reason` `config`).
- **An LLM API request that runs out of time, or breaks off after the provider answered, is no
  longer sent again.** After its deadline a request used to be re-sent up to twice, each time
  possibly re-billing a call the provider had already run; and the deadline stopped at the reply's
  headers, so a reply that stalled mid-body could outlive it (the setup check's 60 s included). One
  deadline now covers the request, the headers and the whole body. When it passes, the call fails
  once with `err.reason` `timeout` and an error that says it was not retried because the provider
  may already have billed it, and names `LLM_TIMEOUT_MS` and its 295 s ceiling. A reply whose
  success status arrived but whose body then broke off was generated already, so it fails once too,
  with `err.reason` `interrupted`, instead of being bought again — as does a success status whose
  body is not a completion this app recognises (`malformed`: a reply cut short by a proxy, a captive
  portal's page, a gateway's `{}` or a renamed field), which a re-ask could not fix either.
  Still retried, up to twice: a 408, a 429 or a 5xx — after the wait its `Retry-After` header asks
  for, whether that is given in seconds or as a date — and a connection that fails before any
  answer arrives (out of attempts, that is `unreachable`). Neither usually means the
  provider ran the call — but a gateway's 502 or 504, or a connection dropped after the provider took
  the prompt, can hide one that did, and then the retry is billed a second time. The planner
  re-asks after none of these: neither after a request that ran out of time, broke off or came back
  malformed, nor after an HTTP error the retries could not clear (it used to start a second round of
  them — six requests for one agent instead of three); only an unparsable or blank reply gets its
  one re-ask. An HTTP error whose body never arrives keeps its status: a 401 that stalls is
  reported as a 401, not as a request that ran out of time. None of these errors quotes your API
  key: a body or a network error that echoes the request URL — Gemini's key rides it — has the key
  replaced by `[redacted]`.
- **The setup check no longer reports a valid key and model as broken.** The key check — in the web
  app's setup wizard and Settings → Keys, and in the CLI wizard — sent a 16-token probe at
  temperature 0, and current Claude and GPT-6 models reject the temperature outright. The probe now
  sends no temperature and allows 1024 tokens, thinking included — or your `LLM_MAX_TOKENS`, when
  you have set one below that: your ceiling holds for this call too. It is also exempt from the new rule
  that an empty reply is an error: a thinking model may spend the whole probe thinking, and a
  successful reply has already proved the key and the model id, so an empty one passes — as long as
  it is a reply this app can read: a 2xx that is not (`{}`, a proxy's page, an answer under a
  renamed field or an unknown kind of block) still fails, by the same rule planning applies — where
  such a reply is `malformed` and is not asked for again. The check still spends those tokens at
  your provider's rates, so the web app now says so under the key field before you click
  **Validate** — "sends one short request to <provider> (up to 1,024 output tokens), billed at its
  rates" — and sends exactly that one request, never a retry. A bad key or unknown model id still
  fails.
- **The CLI setup wizard's AI helpers no longer run out of budget, and the wizard asks before it
  uses your LLM.** The settings suggestion, the plain-language advice for failed checks and the
  starter ideas each asked for at most 700 tokens at temperature 0.5 — a temperature current models
  reject, and a budget a thinking model can spend before it writes a word — so each quietly fell
  back to its fixed text. They now send no temperature and allow up to 4096 output tokens each
  (not the planning budget), or an `LLM_MAX_TOKENS` you have already set when that is lower — in
  the environment or in the project's `.env` (on a first run, the `.env.example` it is seeded
  from), the lower of the two when they differ. One that is set but not a positive whole number
  turns the helpers off (with a line saying so), just as planning refuses it, rather than billing
  a larger budget in its place. The welcome text promises a confirmation before anything costs
  money, but the connection check and these helpers ran unasked; the wizard now asks once before
  the check, naming the ceilings, and a "no" skips the check and uses the menus and fixed text
  instead. What it asks for is what it sends: the check and each suggestion go out as a single
  request, never re-sent. Each call still bills your LLM usage, thinking included.
- **A 400 about the output budget only suggests a lower `LLM_MAX_TOKENS` when the value is the
  problem.** The "set LLM_MAX_TOKENS to at most <model>'s output limit" hint now needs the provider
  to say the value is over a limit; a 400 that names the field for another reason (the parameter is
  not supported, the type is wrong) keeps the provider's own message.

## 1.5.0 — 2026-08-15

### Added
- **A Segmind re-render now asks what it should change: fix this take, or a fresh one.** Segmind's
  Seedance 2.0 and 2.5 accept a `seed` — the number that decides where a generation starts — and
  every web re-render has quietly re-sent the same one since those backends landed, so a paid
  "re-render" could come back as a near-copy of the clip you had just rejected, with no way to ask
  for anything else. The re-render dialog now puts that choice under the boundary plan, with one live
  sentence saying what the selected option actually does. **Fresh take** is the default and draws a
  new seed, so the model interprets the segment from scratch — and a draw that came back equal to the
  seed already on disk is re-drawn, because a "fresh take" that repeats the old starting point is the
  exact money trap this removes. **Fix this take** re-sends the seed the clip on screen really
  rendered from: the number is read back out of that take's own `prompts.json` rather than
  recomputed from a formula, so it is a starting point that genuinely happened — including on takes
  rendered by older builds — which is what makes a prompt edit land as a change to *that* footage
  while the rest stays close. Close, and worded as close: the vendor guarantees no more, so neither
  does the copy. **Neither option is the cheaper one.** Both render the same segment at the same
  rate, the price on the paid button does not move when you switch, and each sentence about a fix
  says outright that it costs what a fresh take costs. Where the segment already carries a saved
  prompt edit, the dialog points at the pairing rather than picking it for you — the selection is
  never moved on your behalf. The choice belongs to one re-render and nothing else: no `.env` knob,
  no persisted preference, and a cascade carries no seed, so the downstream jobs are still re-rendered
  only to rebuild the chain. The rail's "the plan changed" shortcut posts an explicit fix on these
  backends — revised words on the clip's own starting point, stated in a caption — instead of
  falling back to a default that, after a fresh take, would be a starting point nobody chose. On the wire, `POST /api/runs/:id/rerender-job` takes
  `seedMode: 'fix' | 'fresh'`, reports the seed it actually sent as `seed` (null when none was
  chosen), and records it on the take row so a take says which starting point was paid for. An
  unknown mode — or any mode at all on a backend that has no seed control — is a **400 raised before
  a take directory or a ledger row exists**, never a silently ignored field, because dropping it
  would sell a "fresh take" that re-sent the same seed. Backends without the capability are
  untouched: the control is hidden rather than greyed out, no field rides along, and their requests
  go out byte for byte as before (`seedance-2.5@fal` accepts a seed and is deliberately given no
  control; fal's Seedance 2.0 rejects one outright). The setup wizard's backend cards now say which
  providers offer this *before* you commit to one, and the CLI has the same lever with none of the
  gating — `npm run render-job -- --seed <int>`, validated before anything is queued and independent
  of `--take <n>`, which varies the words rather than the starting point. Full write-up in
  [docs/PROVIDERS.md](docs/PROVIDERS.md).
- **You now pick who runs the approve-time Topaz upscale — fal.ai or Segmind — with both real
  prices on the table.** Turning the upscale toggle on in the approve bar opens a small provider
  control, defaulting to fal.ai (its per-output-second rate usually lands under Segmind's flat
  $0.125 per input second — usually, which is exactly why "trust the default" is not the offer).
  Each option carries its own live figure, quoted from that vendor's published Topaz rate, and
  switching re-quotes everything that hangs off the estimate: the paid button's price and the
  target the card promises follow the *picked* provider's delivered short side, so a Segmind pick
  honors `UPSCALE_TARGET_RESOLUTION` while fal keeps lifting toward ~1080p, and neither can promise
  a target the other would deliver. Whether the upscale is *offered* at all is decided per vendor
  against that same figure: the toggle is withheld only when no reachable vendor aims above the cut
  you are approving, and the default falls to the first one that can actually lift it. A provider
  that cannot serve this cut — no key on file, or a target the cut has already reached — renders
  disabled with the reason in plain words instead of failing after the click; when only one vendor
  can, that one is the default and the approval can never die on a missing key. The pick rides the approve payload (`provider: fal|segmind`, anything else is a 400 before
  any money moves), is pinned into that one finalize child as an explicit `UPSCALE_PROVIDER` —
  never written to `.env`, so it cannot leak into the next run — and the cost ledger's upscale
  line records the vendor that actually billed. Approving without the toggle sends no provider at
  all: the free finalize names no vendor because it pays none.
- **The resolution you pick now actually governs the render — end to end, and per run.** It used
  to be written to `KLING_RESOLUTION` no matter which backend you chose, so a Seedance default
  (Seedance reads `SEEDANCE_RESOLUTION` / `SEEDANCE25_RESOLUTION`) silently ignored the wizard's
  pick and rendered at its own `.env` default. The knob each model reads now lives in the model
  registry, and every surface resolves it from there: the wizard and Settings offer the chosen
  model's *own* tiers (Seedance 2.5 is 480p/720p only; Kling starts at 720p) and write that
  model's own variable, and both read back the value the default backend will actually use — never
  a stale Kling setting a Seedance render ignores. The create page gains a **Resolution** control
  beside Aspect: the pick is validated against the model's ladder before anything spawns (a tier
  the model cannot render is a 400, not a paid surprise), stored on the run, re-applied to every
  child spawn — plan, render, revise, re-render — and priced by the estimate and cost ledger, so a
  run created at 480p is never quoted 720p money or vice versa. The tier you picked also outranks
  anything the plan itself carries: a spec that pins `seedance.resolution` — written by hand, or
  inherited from a plan made on another tier or another model — no longer decides the render and
  the bill behind your back, and a stale pin naming a tier the current model cannot render at all
  (a 1080p value carried across a Seedance 2.0 → 2.5 switch) is now simply outranked instead of
  failing the run. A hand-authored pin still governs a CLI run, which makes no per-run pick. The
  estimate and the render child resolve the tier through one shared rule rather than two mirrored
  copies of it, so the price you are quoted and the tier that renders cannot disagree. The
  planner's context stops hardcoding Kling's `4k/1080p/720p` enum too, so it can never suggest a
  tier the renderer would refuse.
- **A delivered run can be reopened for changes — and until it is, the server itself refuses to
  spend on it.** Approving used to lock a run in the interface only: a stale tab, a second browser
  window, or a double-click that landed just after the approval still reached `POST /render` and
  billed you against a film you already had. `render`, `revise`, `rerender-job` and `assemble` now
  refuse a finalized run outright — 409, no child spawned, nothing submitted — with a message that
  names the way forward instead of just saying no. `POST /api/runs/:id/reopen` is that way forward:
  it moves one timestamp and deletes nothing. **Your delivered file stays exactly where it is**, and
  stays the run's linked final until a newer approval supersedes it; every delivery is kept in the
  manifest's `finals` history with the id of whatever replaced it, so a second approval writes a new
  file *beside* the first and never over it. A reopened run reads as `review` again — "complete"
  now means the approval is newer than the last reopen — so the ordinary render/revise/re-render
  path simply works again. Reopening is refused while a paid upscale is still running (that job is
  writing the very file being delivered) and on a run that was never approved. The reopen itself
  costs nothing at all: one line written to the run's manifest, no render, no model call.
  On screen, the way back is in the deliver card itself rather than behind an overflow menu:
  *Make changes* asks once, and the entire question is about what does **not** happen — it names
  your file and says it stays on disk and stays downloadable. A run that has delivered more than
  once shows which final is on screen and what it replaced (`final-2 · replaced final-1`), with
  every earlier file one click away under *Earlier finals*. Coming back in, the run explains itself
  where you land instead of in a toast that expires six seconds later: a standing notice above the
  stage names the file still on disk, and the approve button reads *Replace final* with the same
  promise underneath it. The history panel gains a leading glyph column and the rows that are not
  renders — what was delivered and whether it was upscaled, when the run was reopened, and every
  prompt edit or discard along the way.
- **Re-rendering one segment now shows you what it will do to its two joins, in plain words, before
  it spends anything.** Picking a clip in the review strip (or the rail's *Re-render one segment*
  row — both open the same dialog and post to the same endpoint) shows the neighbour it would start
  on, the clip that gets replaced, and the neighbour it would end on, with one live sentence
  underneath: *"K2 will start from K1's last frame and end on K3's opening frame — both joins stay
  seamless."* That last word is the point. **"Seamless" is said only where the model has a real
  first/last-frame anchor**; where a boundary frame rides as an extra reference image plus a prompt
  pin — every Seedance render on fal, and any Segmind segment carrying cast references — the
  sentence reads *"reference-guided, near-seamless"* and an amber row says plainly that the pin is
  close but not guaranteed frame-perfect. Nothing pinned reads as a scene cut. The strength comes
  from the renderer's own rule, so the sentence and the render cannot disagree. `Auto` mirrors the
  joins the cut already has and `Custom` opens on exactly what Auto would have done, so the first
  click changes nothing by surprise. Where the next clip really does start on this one's last frame,
  a warn row offers to re-render the tail as well and re-prices the button; where the ending is
  being pinned it says so instead of predicting a break it is preventing. On Segmind, a segment with
  cast references cannot have both an exact frame and its cast — the trade the renderer made, and
  why, is stated rather than swallowed. Every figure on the screen belongs to the paid button, which
  says `rate not on file` rather than invent one, and the one-time "this spends real money"
  confirmation appears *inside* the dialog: never a second scrim over the first.
- **A re-render can now be pinned to the clips on either side of it, and by default it keeps the
  joins the cut already has.** `POST /api/runs/:id/rerender-job` takes `boundaries` —
  `auto` · `both` · `start` · `end` · `none`. `auto` mirrors the cut as it stands: a joint that is
  whole today stays whole, and one that is already broken stays broken. It never quietly repairs a
  break, because repairing one costs money and is a thing you should be choosing, not discovering on
  the invoice. `both`/`start`/`end` ask outright, `none` renders the segment on its own. The new
  ability is the closing pin: pinning a segment's *ending* to the next clip's opening frame keeps the
  join downstream of it alive **without** re-rendering everything after it — until now the only way
  to keep that join was to pay for the whole tail. Whichever ends are pinned, the child is told both
  which frame (`--first-frame-from`) and which take it came off (`--seam-from`), so the joint stays
  readable afterwards and the seamless stitcher can still act on it. During a cascade the closing pin
  belongs to the last job in the chain and to no other — every earlier one's ending is defined by the
  job that follows it, so pinning it would fight the chain it was queued to rebuild. How strongly
  each end is actually held comes from the renderer's own `chooseSeamMode`, so only a native anchor
  is ever reported as a true seam; a reference-guided pin says so.
- **The prompt sheet now has an editor, and it meters what you type in the unit the model actually
  counts.** `Edit prompt` opens the words themselves — the authored scene body, not the composed
  prompt, because the style directive, the identity clause, the speech rules and the frame pins are
  re-composed on top at render time and re-composing them over themselves would send them twice. The
  meter draws against `maxBytes − pinBytes` wherever the model has a cap: the room left for *your*
  words once the system's share is taken out, in UTF-8 **bytes**, so an em dash costs 3 and an emoji
  4 — counting characters is how a 480-character edit sails past a 500-byte cap and dies at the
  provider instead of on screen. Kling gets one textarea and one meter per shot (its cap is per
  shot; fal rejects a 512-byte segment) and Seedance one for the whole job — uncapped, so that one
  counts bytes without a denominator (see *Changed*). Over budget, nothing is ever truncated for
  you: every byte you typed stays in the box, Save refuses, and the line says by how much — text cut
  behind your back is text you cannot fix. When the agents revise the plan under a saved edit, a banner says the one
  thing that matters first — *your edit is still what we'll send, word for word* — and offers
  `Refresh from plan` (loads the new text into the editor, **unsaved**) or `Discard edit` (confirmed
  first, and only then). An edit whose segment the agents re-cut away is listed with its text and a
  `Copy the text` before anything can discard it. Edited segments wear a pen in the review strip, and
  a warning beside it when the plan has moved. Saving is genuinely free — one local file write —
  which is exactly why the caption says so and says nothing renders until you re-render the segment.
- **You can now edit the words we send, and they are kept word for word.** `PUT /api/runs/:id/prompt`
  saves one job's prompt to `<runDir>/prompt-overrides.json`; `DELETE …/prompt?job=K2` goes back to
  the agents' text. What is stored is **only what you typed** — the style directive, the identity
  clause, the text and speech rules and the seam pin sentences are re-composed on top at render
  time, from that render's own settings. That is not tidiness: a seam pin names a reference label
  (`@Image3`) that only exists once a particular render has laid its references out, so a stored pin
  would eventually point a future take at the wrong image. The sidecar lives at the run root, so a
  revise — which rewrites `spec.json` underneath it — leaves it untouched; if the plan really moved,
  the prompt view says `stale` and offers the new plan text alongside, while still sending your
  words verbatim. Each render snapshots the sidecar into the take it reserves and passes
  `--prompt-overrides` to the CLI, so a past take can answer "what did we send, and whose words were
  they?" from its own directory (`takes[].promptSource`, `prompts.json`'s `prompt_source`). Over
  budget is refused with the byte numbers rather than silently truncated — text cut behind your back
  is text you cannot fix — and an edit whose job the agents later re-cut away is kept and reported
  as orphaned, never dropped. Saving is genuinely free: one local file write, nothing submitted —
  nothing changes on screen until you re-render that segment, which does cost money.
  See [docs/PROMPTS.md](docs/PROMPTS.md).
- **You can now read the prompt before it is sent, from wherever the segment is on screen.** A
  `Prompt` control on the plan card (every job at once), on each job card, and on a clip you pick in
  the review strip opens one panel under the stage — an inline disclosure, not a modal, because
  reading is neither destructive nor paid. It shows the words themselves, the reference legend that
  rides along with them (`@Element1 = the lighthouse keeper`) and what else is pinned into every
  prompt for that job, and it meters the text against the model's real budget where the model has
  one: on Kling one counter per shot segment against the 500 bytes fal actually enforces
  (`380 / 500 B`, amber from 90%), and on uncapped Seedance the byte count alone. Every number is
  the server's own count — nothing is recounted in the browser, because a second implementation of
  "how big is this prompt" is exactly how a preview starts lying. A version
  picker switches between the current plan and any past take that kept a `prompts.json`, and a past
  take is shown verbatim as it was sent, named with the provider **that take** recorded and the time
  it went out. Read-only in this step: no editing, and nothing here spends.
- **The prompt each segment will be sent is now readable from the server — composed by the same
  builder the renderer uses.** `GET /api/runs/:id/prompts` (every job of the current plan) and
  `GET /api/runs/:id/prompt?job=K2` return the exact text that would leave for the provider, the
  reference legend it cites (`@Image1`, `@Audio1`, the boundary pins), its UTF-8 byte count, the
  model's byte budget (`null` where the model has none), and how much of it the SYSTEM already owns
  (front matter, guards, frame pins) so an editor can draw a real meter. This is not a second
  implementation: the server calls `src/lib/prompt-compose.js` — the same pure function the renderers call — and an
  integration test composes the same job independently and compares buffers, because a preview that
  differs from what is sent by a single byte is a lie. `&take=t2` serves that take's `prompts.json`
  verbatim instead: what was actually sent, when, and to which provider, never recomposed (the
  settings may have moved since). Reading spends nothing — no model is called and no render is
  queued. The run's `.env` is read as **data** for the byte budgets and never sourced into the
  server process, and the service is lazy-imported so web/server's static import graph stays
  config-free.
- **Per-joint seam lineage — every clip now records which clip it continues from.** `prompts.json`
  becomes `schema: 2` on both renderers and carries `seam_in { mode, frame, from: {take, job, clip} }`
  and `seam_out { mode, frame, frameSource, to }`; `render.json` carries the same per job, and it
  survives both the wholesale rewrite at the end of a render and a later `assemble --from`. Knowing
  *that* a seam frame was used said nothing about **which clip** it came from, so a cut mixing take
  2's first segment with take 1's second looked exactly like an intact chain — this is what the
  seam-invisible stitcher needs to stop falling back to a hard cut on mixed timelines.
- **Seamless stitching now reads that lineage, joint by joint.** `readContinuity` no longer answers
  "was this whole run chained?" from a single flag — it derives one verdict per joint from each
  clip's own recorded seam, using the same source-clip identity rule as the review read model (a
  unit test runs both implementations over the same fixtures and requires identical verdicts). A cut
  with one re-rendered segment therefore colour-matches and crossfades the joints that survived and
  hard-cuts only the one the re-render broke, where before the mixed timeline lost the seamless
  stitch entirely. Runs made before the lineage existed still read their run-level `chained` flag
  exactly as they did, an unknown run is still unknown (never guessed as "all cuts"), and
  `STITCH_ASSUME_CONTINUOUS=1` still forces all-true. A timeline whose every joint is a genuine cut
  is now assembled as a plain concat without a "seamless stitch skipped" warning — nothing was
  downgraded — and `STITCH_SEAMLESS=force` no longer fails on it. Local ffmpeg only: free.
- **The review read model answers, per segment, whether it really continues from the one before
  it.** `GET /api/runs/:id` (and the library list) now carry `continuity[]`, one entry per clip in
  the cut, computed by a pure rule: a segment continues from its predecessor **iff the clip its
  opening frame was taken off is the clip currently at that position** — not merely "a seam frame
  was used". Re-rendering one segment therefore breaks exactly the joint after it and nothing else.
  Runs made before the lineage existed are reconstructed from take history and marked
  `confidence: 'derived'`, so the UI can say *join unknown* instead of claiming a link it cannot
  see. Take/job ids only: no filesystem path is ever serialized. The manifest gained `clipLineage`
  (which take each job's newest clip came out of, with its seams), and a composed cut now carries
  every clip's own `seamIn`/`seamOut` into `render.json` instead of dropping them.
- **The review page draws that continuity.** The clip row under the player became a proper
  continuity strip: each segment is a tile (fixed height, width from the run's aspect, so all six
  ratios work), and *between* the tiles the join itself is drawn — a solid rule with a chevron where
  a clip really does start on its neighbour's last frame, two offset stubs where that link is
  broken, a divider where the cut is a scene cut by design, a dashed rule where the answer was
  reconstructed. Each tile carries a chip saying which of those it is in words (*joined* · *join
  broken* · *scene cut* · *join unknown*), and one shared line under the strip explains the hovered
  clip's joins in plain language — no legend, no popovers. A reconstructed (pre-lineage) run says so
  and never claims a link it cannot see. The strip no longer wraps: a chain folded onto a second
  line lies about which clip follows which, so it scrolls instead. Read-only — nothing here spends.
- **Boundary frames are applied honestly, per model.** One decision (`chooseSeamMode`) now answers
  "how is this clip pinned to its neighbours?" for the renderers, the prompt preview and the UI
  copy: `native` (a real first/last-frame anchor — the only mode anything may call *seamless*),
  `soft` (the frame rides as an extra reference image plus a prompt pin — near-seamless,
  reference-guided), `none`, and the runtime-only `unsupported`. fal's Seedance endpoints can never
  report native — they carry no frame anchors at all — and Segmind goes native only on a cast-less
  segment, because its native slots exclude reference images. At the reference cap the closing pin
  is dropped first, then the opening one, and only then a cast reference: identity outranks a hint.
  Where the provider offers it and the clip feeds another segment we now keep the **generator's own
  closing still** (`return_last_frame`) instead of an ffmpeg re-encode, recorded as `frameSource`.
- **Kling's closing frame (`end_image_url`) ships with a one-shot fallback.** The input is
  documented but unverified in practice, so a validation rejection naming it re-submits the
  identical payload once without it and records `seam_out.mode: 'unsupported'` — anything else
  propagates on the first attempt. fal bills per accepted submit, so nothing here retries blindly.
- **`--first-frame-from` / `--last-frame-from` / `--prompt-overrides` on `render` and `render-job`.**
  Point a boundary flag at a still and it is used as-is; point it at a **clip** and the frame that
  touches this segment is grabbed (the neighbour's last frame for an opening pin, its first frame
  for a closing pin). Opening-frame precedence is `--first-frame-from` > the spec's authored
  `job.first_frame` > the chained seam frame, and the recorded lineage follows the frame that was
  actually used — a clip that opened on an authored or hand-picked frame no longer names a source
  clip it did not continue from. All three flags are validated before anything is queued — a typo
  costs nothing.
- **Settings › Keys holds the Segmind key too.** Setup could ask for it, but afterwards there was
  nowhere in the app to rotate or add one — a Segmind install had to hand-edit `.env`. The field
  sits beside the fal one with the same masked placeholder and the same live *Validate*, which
  probes the model your default backend actually names (a 2.0 install is no longer judged against
  the 2.5 slug). **An empty field never clears a stored key**: only keys you actually type are
  written, so saving a new fal key leaves a configured `SEGMIND_API_KEY` exactly where it was. The
  card's blurb now names the provider that bills *this* install rather than assuming fal, and says
  which key each part of the pipeline needs — a fal-only and a Segmind-only install are both
  ordinary setups. Now that the field exists, a failing Segmind key in the health list carries a
  *Fix in Keys* button that lands you on it, instead of only naming the `.env` variable — but only
  when the check is hard (your backend really does render on Segmind); a fal install still sees the
  quiet optional note it saw before.
- **The health check now tells you when your ffmpeg is too old to stitch a seam, instead of you
  finding out in the finished film.** It only ever proved that ffmpeg *runs* — and a build older
  than **4.3** runs perfectly well, then can't crossfade, because the filter the seamless stitcher
  uses (`xfade`) doesn't exist before 4.3; the stitch falls back to a hard cut at every seam.
  `npm run doctor` and the web health card now read the version off `ffmpeg -version`, show it when
  it's fine, and when it isn't say what it costs and give you the upgrade command for your OS. It is
  a **warning, never a blocker**: the video still delivers, and the app never installs or upgrades
  ffmpeg for you — you run that command, as you always have. A version we can't read (a git snapshot
  like `N-1234-gabcdef`) is reported as unknown and passes; a binary that works but won't label
  itself is no evidence of a problem. The minimum is written down in `docs/SETUP.md` beside the
  install commands.

### Fixed
- **The app never upscales without being asked, whatever your `.env` says.** `UPSCALE_ENABLED=true`
  is a terminal convenience — it means "act as if `--upscale` had been typed", which is an honest
  bargain when the person typing the command is the person choosing to spend. The app never offered
  that bargain, but it could not stop it either: every piece of work it starts runs as
  its own process, and each one read your `.env` for itself and found a flag the app had not passed
  it. So a paid Topaz pass ran in two places nobody had priced. It ran on the stitch that happens by
  itself the moment clips land — the lane the app offers as "Finish free", and the one lane it both
  calls free and writes no line in the run's money history for, because there was never anything to
  write. And it ran on top of every full render, whose estimate and whose ledger row
  covered the render alone, adding one paid job per sub-1080p clip to a figure you had already agreed
  to. Unquoted, unrecorded and called free: three ways of saying you were charged for something nobody
  offered you. The flag is now switched off in the environment of every job the app queues — planning,
  revising, rendering, probing, re-rendering one job, stitching, and the upscale at approve itself,
  which is everything that can reach a render — bar two that cannot spend on an upscale at all, named
  just below. So it governs what you finish from a *terminal*, which is every CLI render and every
  `npm run assemble` too, and nothing in the app that could act on it. The app's upscale
  is still exactly where it always was — at approve, where you choose
  it, see the price before you press the button, pick which vendor performs it, and get a line in the
  run's cost ledger recording what it cost. Two of the app's own CLIs are deliberately left reading
  your own `.env`, and neither can spend on an upscale: the `npm run doctor` button (spawned straight
  from its route rather than queued like the rest), because a doctor that
  reported the app's setting instead of yours would disagree with the same doctor run from a terminal
  on the same machine, and `mint-voice`, which mints a voice and renders no clip at all.
- **"Live updates dropped" now only appears when updates were actually live first.** The notice
  went up whenever the page had a run to show and the event stream was not open — but the page gets
  that run from an ordinary request, which routinely answers before the stream finishes opening. So
  a perfectly healthy page said the connection had dropped for the moment in between, and said it
  indefinitely wherever the stream is slow to open or blocked outright (a proxy, or simply too many
  run tabs at once for the browser's per-origin connection limit). The page now waits until *this*
  run's stream has actually been open before it can call anything a drop, and a stream that goes
  away mid-run still says so at once — while moving to another run starts silent again, since the
  run you left having been connected says nothing about the one you opened.
- **Opening a second run no longer opens it with the first run's prompt sheet.** Moving from one
  run to another keeps the same page in place (only the address changes), and the sheet's open
  target — a job id — went along for the ride. The new run would then read its prompt API with the
  previous run's job, and its selected take, answering with a 404 or "take t2 sent nothing for this
  segment" where that run's own plan belongs. The sheet is now scoped to the run it was opened on:
  a new run starts with it closed, while anything you have open on the run you are *on* — including
  an edit in progress — survives the page's ordinary redraws exactly as before.
- **The upscale you approve is billed at the settings it was quoted at.** Approve reads the Topaz
  target resolution, the model and the factor cap to price the cost-ledger row it writes — and then
  the finalize child read `UPSCALE_TARGET_RESOLUTION`, `FAL_TOPAZ_MODEL` and `FAL_TOPAZ_MAX_FACTOR`
  out of `.env` all over again when it started. Two readings of one decision can disagree, and the
  window between them is real: a paid upscale waits its turn in the spend queue. Saving Settings in
  that window moved the charge away from the figure already written into the run's money history —
  a 4k Segmind lift (four times the pixels, four times the bill) against a row priced at 1080p, or a
  4× fal factor against a row priced at 2×, or Gaia 2 output against a rate quoted for Proteus. Each
  vendor is now pinned exactly what it consumes, resolved once, at the same moment its vendor is:
  what approve priced is what the child spends. Editing `.env` after that changes the *next* upscale,
  as it always should have.
- **…and a quoted setting no longer strands it.** `.env` lets a value be quoted, and everything
  inside the quotes belongs to the value — so `UPSCALE_TARGET_RESOLUTION=" 720p "` is a perfectly
  legal line whose spaces travel with it. Approve priced that as `720p` and handed the child the
  padded text, which the upscaler refuses by name: the run stopped, needing attention, with a priced
  upscale row in its money history and no upscaled film to show for it. The value approve prices is
  now the exact value the child is given — the target, the Topaz model and the factor cap alike —
  and the estimate on the button reads it the same way, so the target you are quoted is the one that
  runs. A setting left unset is still recorded as unset, so adding one while the job waits its turn
  still cannot move the charge.
- **A render renders the plan you were quoted for.** The estimate on the button, the take's recorded
  cost, the cost-ledger row and the prompt overrides that ride along are all computed from the plan
  as it stands when you click — while the render child re-read the run's `spec.json` when it started.
  Revisions run on their own lane, beside the paid one, so a revision that landed while a render was
  queued swapped the plan underneath a take that had already been quoted and recorded against the old
  one: you paid for jobs nobody priced, or a scoped re-render died looking for a job the new plan no
  longer had — after the money row was written. Each take now freezes the plan it was paid to render,
  beside the prompt overrides it already froze, and the child renders that. A revision still governs
  the *next* render, and the take you can still open says what it was actually charged for.
- **Setup reads your `.env` in ordinary dotenv style — and still asks the right question of it.**
  The wizard's "on file" badges and the `complete` gate that lets you out of Setup read `.env`
  through the settings *line editor*, which reports the FIRST assignment where dotenv keeps the last
  and does not recognise an `export ` prefix at all. So a key set with `export`, or an old line left
  above a new one, could show a keyed provider whose very first paid call dies for want of a key — or
  trap a perfectly good install in Setup forever. The same reading decided which LLM provider's key
  to look for, so an `export LLM_PROVIDER=openai` had the wizard checking Anthropic. And the Segmind
  model probe validated `SEGMIND_SEEDANCE25_SLUG="my-slug"` with its quotes still attached — a 404
  that blamed your key for a setup that was fine. All of these now read the file with dotenv's own
  grammar. What Setup asks of it stays a question about your *file*, though: a key exported in the
  shell that launched the studio is not a key this installation has stored, and must not mark a fresh
  install complete and skip the wizard whose whole job is to write that file. A first run with no
  `.env` yet is still seeded from `.env.example`, unchanged.
- **A `.env` written in ordinary dotenv style now decides the defaults the create page starts
  from — quotes, `export`, trailing comments and repeated keys included.** The endpoints that report
  your effective defaults read the file through the *settings editor*, which exists to rewrite one
  line without touching another byte and so answers a different question: it keeps a trailing
  `# comment` inside the value, does not recognise an `export ` prefix, hands the quotes back, and
  reports the FIRST assignment where dotenv keeps the last. A perfectly valid
  `SEEDANCE25_RESOLUTION="480p"` therefore came back as `"480p"`, failed the ladder check in the
  browser, and the create page fell back to 720p — and then posted 720p as an explicit per-run pin,
  moving both the output and the bill away from the 480p you had configured. Those defaults are now
  read exactly as the render child reads them: dotenv's own grammar over your `.env`, with an
  already-set environment variable ahead of the file, the same rule the estimate and the prompt
  preview already use. What the page offers is what the render does. The Settings env editor still
  reads and writes your file verbatim — that *is* its job.
- **An approve-time upscale now runs on the vendor the server actually validated, priced and
  recorded.** Approving *with* a provider pick already pinned that vendor into the finalize child.
  Approving without one did not. The server still resolved a vendor before it touched anything —
  that one decision gates the API-key check, prices the estimate and is the name written into the
  run's cost ledger — and then left the child to work it out again for itself at spawn time. Two
  readings of the same setting, taken moments apart, can disagree: a `.env` edited in between would
  bill a vendor the key check never cleared and the ledger line does not name, and a typo'd
  `UPSCALE_PROVIDER` — which the estimate's reader deliberately forgives, so a bad setting can never
  take a run page down — reached the child as a hard error, i.e. *after* "queued" came back and the
  priced ledger line was written. The vendor resolved once at approve time is now the vendor the
  child is handed, pick or no pick.
- **An upscale on a vendor with no API key is now refused outright, instead of being billed to a
  history it never happened in.** The approve bar already disables a provider it has no key for,
  but that is presentation: a stale tab, or a click that lands while the setup check is still
  loading, could still name it. The server accepted that approval — it recorded a *priced* line in
  the run's cost ledger and returned "queued", and only then did the child fail on the missing key
  before a single frame was ever sent for upscaling. So the one durable record of what a run cost
  showed a charge that never occurred. The key is now checked before anything is written: a
  provider with no `FAL_KEY`/`FAL_API_KEY` (or `SEGMIND_API_KEY`) is a 400 that names the missing
  variable and points at the free finalize, the ledger is untouched, and the run stays exactly as
  reviewable as it was.
- **The prompt preview measures a voice clip with the render's own `ffprobe`, not the server's.**
  Seedance 2.5 on Segmind states a two-second floor for a reference audio clip, so the renderer
  drops a shorter one rather than pay for a rejected submit — which makes a clip's *duration* a
  prompt input: it decides the `@Audio` labels, the prompt bytes and how many of the model's
  reference slots the job spends. The preview probed the clip with whatever `ffprobe` **the web
  server** started with, while the render child uses the `FFPROBE_BIN` from your run's `.env`. On a
  machine where only the configured binary can read the clip — an ffmpeg build kept outside `PATH`,
  which is the reason to set the knob at all — the preview kept a reference the paid render then
  dropped, and every promise on that screen was about a different prompt from the one that shipped.
  The preview now resolves the binary the same way the child does (an explicit value in the child's
  environment first, then the run's `.env`, a relative path anchored at the project root) and runs
  the identical probe.
- **A custom `VOICES_DIR` now counts in the seam budget it actually affects.** `VOICES_DIR` is the
  documented way to keep character voice clips somewhere other than `<project>/voices`, and the
  render child honors it — but the server's continuity budget scanned the default folder anyway. On
  fal's Seedance 2.5, where images, audio and video all draw on one 50-reference cap, that made the
  re-render dialog wrong in *both* directions right at the cap: a project that had moved its voices
  was promised a soft seam the paid take then dropped as over-cap, and one whose override folder
  holds no clip for a speaker was refused a seam that take would have kept. The folder is now
  resolved exactly as the renderer resolves it — an explicit value in the child's environment
  first, then the run's `.env`, a relative path anchored at the project root — through the one
  lookup the prompt preview already used, so the preview, the budget and the render cannot name
  three different folders.
- **The boundary you choose for a segment re-render is now the boundary that renders.** The
  re-render dialog names each end before you pay — "the join from K1 becomes a scene cut", "K1 opens
  the cut, so nothing pins its start" — but where the plan authored a `first_frame`/`last_frame` for
  that job, the end you left out still rendered conditioned on that frame: the renderers treat an
  authored frame as a pin, and only a *replacement* pin displaced it. So a plan bought to break a
  join could quietly keep it, and a cascade rebuilding the chain across such a job broke it instead
  (an authored opening frame outranks the chained seam frame). Every end of a paid re-render now
  leaves the server decided out loud — pinned to a named frame, or cleared — so the sentence you
  agreed to and the take you get describe the same joins, and the reply's "no pin" is the whole
  truth about that end. A **full** render is unchanged: seeding a job with an authored frame is what
  it is for, and `npm run render` still honors it. `npm run render-job` gains `--no-first-frame` /
  `--no-last-frame` to say the same thing by hand.
- **The price beside the create controls now follows the resolution you picked.** The per-run
  Resolution control pins the render to the tier on screen, but the hint next to it still quoted
  the model's *default* tier — so picking 4k on fal's Seedance 2.0 read "roughly $0.14 per second"
  for a render that bills about $1.56, an order-of-magnitude under-quote on the one control that
  decides the spend. The hint is now composed per pick: the figure comes from the same rate table
  the run page's estimate prices against (`web/server/lib/prices.json`) at the tier you selected,
  and the claims that ride with it follow too — it no longer says "renders at 480p" while 4k is
  picked, and it only offers the approve-time lift to 1080p on a cut that is still under it. The
  setup wizard's backend cards read from that table as well, at the tier each card would render at
  if picked, so no screen carries a hand-copied rate that can drift from the estimate.
- **A quoted, padded `true` in your `.env` now means the same thing to the preview as it does to
  the render.** `dotenv` keeps the padding inside a quoted value, so `KLING_CHAIN_FRAMES=" true "`
  reaches the render child as `" true "` — and `config.js` trims it before testing, which turns the
  option **on**. The web server's mirrors of those knobs tested the raw value instead, read it as
  **off**, and quietly described a different render than the one you would pay for: an unchained
  opening pin in the prompt sheet's seam line, and — through `SEEDANCE_GENERATE_AUDIO` — a prompt
  preview and voice-reference budget with the speech rule and every dialogue clause missing. The
  coercion now has exactly one implementation (`src/lib/env-file.js`), which `config.js` itself
  calls, so a mirrored flag cannot be trimmed on one side of the promise and not the other.
- **A character whose name starts with another character's name no longer borrows their reference
  images — including into a paid render.** References are linked to a character by filename
  (`elements/references/<slug>-01.png`), and ownership used to be decided one name at a time: does
  this file start with *this* character's slug? With two real characters whose slugs prefix one
  another — Ann and Ann Marie, Jack and Jack Jr — `ann-marie-01.png` answered yes for **Ann** too.
  On the Cast page the junior's photos showed on both cards; worse, the engine shares that rule, so
  starring Ann could attach Ann Marie's face to the plan, label it *Ann*, upload it and render it —
  money spent on a video conditioned on the wrong person, with nothing on screen to say so.
  Ownership is now resolved against the whole cast at once and the **longest** matching name wins,
  so `ann-marie-01.png` is Ann Marie's everywhere it is read: the Cast page's grouping and
  Unassigned pool, linking and unlinking (which strips the right name off the file), deleting a
  character with its references, the inventory the planning agents read, and the reference top-up a
  starred cast gets before rendering. Where the naming genuinely leaves a character nothing of their
  own, the top-up attaches **nothing** for them rather than someone else: a less-pinned render is a
  disappointment, a stranger's face is a paid mistake.
- **A prompt edit that opens or closes on a blank line now sends those blank lines too.** The editor
  promises your words go out exactly as written, and the file behind it stores them exactly as
  written — but the composer still ran a tidy-up over the body on its way to the provider, so
  deliberate spacing (a beat before the first line, a trailing pause, indentation) was quietly
  dropped from what was actually sent and billed. Only the plan's own text is normalized now; a
  saved edit is used byte for byte, and its byte meter counts the bytes that will really go — so an
  edit whose padding pushes it over the model's limit is refused with numbers, as an over-long edit
  always was, rather than silently shaved to fit. An edit that is *nothing but* whitespace still
  counts as no edit at all, and leaves that shot on the agents' text.
- **A crash while saving a prompt edit can no longer wipe the edits you had already saved.** All of
  a run's prompt edits live in one small file, and saving rewrote it in place — so a process killed
  (or a disk filled) partway through left bytes that no longer parse. The preview reads an
  unreadable file as *no edits*, so the next save wrote a fresh file with every earlier job's words
  missing. The new words now go to a temporary file that is swapped into place in one step: a save
  either lands completely or leaves the previous one exactly as it was, which is the same guarantee
  the run manifest has always had (they now share the one implementation).
- **First-run setup now offers every aspect ratio the backend you just picked can render.** The
  backend card says Seedance 2.5 — and Seedance 2.0 on Segmind — renders six ratios, and the very
  next step then showed the same three tiles it always had, so 4:3, 3:4 and 21:9 could not be saved
  as a default during setup at all; you had to finish the wizard and change it in Settings. The
  tiles now come from the chosen model's own list, exactly as the create page and the Settings
  defaults card already did. Switching backend trims an aspect the new pair cannot render to that
  pair's first, the same way the resolution tier already snapped — the wizard can no longer write a
  default aspect the renderer would refuse.
- **A plan is now trimmed to the model's reference budget whether or not you starred anyone.** On
  fal's Seedance 2.5 a single 50-reference budget covers images and voice clips together, and the
  engine layer that subtracts what a job's registered voices will spend only ran when the run had a
  starred cast. A run with nobody starred could therefore be planned with all 50 image slots filled
  *and* carry a voiced line — 51 references, waved through by the final check (which counts images
  against the image cap alone) and refused by the renderer the instant it went to submit, after the
  planning was paid for. The same hole sat one level down inside a starred plan: a job that named
  its own references and named only un-starred ones — a props shot — was skipped by the per-job trim
  for exactly the same reason, so it could ride 49 pins beside two voice clips. Trimming to what the
  model will accept is now unconditional, because the budget is the *model's*; who is starred decides
  only how the room left over is shared out. A job that named its own references still never ends up
  with none of them.
- **The fal.ai Topaz upscale quote now matches what fal actually bills.** It was a single flat
  ballpark rate for every upscale, so a 15-second clip was quoted **$1.80** — while the real charge
  for a 15-second 480p vertical clip came to **≈ $1.28**. fal does not bill Topaz flat: it charges
  per second **by the resolution of the frame it hands back** ($0.01/s up to 720p, $0.02/s for
  720p–1080p, $0.08/s above 1080p). That is now what the estimate does — it works out the frame the
  upscale will really deliver, from the measured frame of each clip the upscale is handed (Topaz
  runs per clip, before the stitch, and each clip's size is written down when the take is
  assembled), and prices the tier that frame lands in. Reading the *master's* size instead would
  under-quote the one case that matters most: an upscale rewrites the take's record with the HD
  master it delivered while the clips on file stay the originals, so re-opening a delivered run and
  upscaling that cut again — a real charge, in full — was quoted at **$0**. The vertical default is
  the expensive case and always was: lifting
  a 480p 9:16 clip to a 1080 short side delivers a **1080×1920** frame, which fal bills above 1080p
  — the same clip in landscape comes back 1920×1080 and costs a quarter as much. Clips already at
  the target are quoted at nothing, because the upscaler skips them, and `FAL_TOPAZ_MAX_FACTOR` is
  read from your `.env` the way the render reads it — lowering the cap lowers how far a small clip
  is lifted, and the quote follows it down instead of pricing a 4× the render would not do. Where
  the size cannot be known
  — nothing rendered yet, or no dimensions on record — the quote deliberately takes the **dearest**
  tier rather than the cheapest: an estimate that reads a little high costs far less than a bill
  that arrives high. The figure beside the toggle, the one on the paid button and the row written
  into the run's cost ledger are now one number, computed one way, and the approve card says which
  tier a price came from when it is not the one the "~1080p" label implies. The exact tier
  boundary for vertical output is **inferred from that real invoice** rather than documented by
  fal; `web/server/lib/prices.json` records the reasoning, the observed charge and the deliberate
  round-up so a future invoice can correct it without re-deriving any of it. Segmind's Topaz is
  genuinely flat ($0.125 per input second) and is unchanged.
- **…and it counts the seconds in the clips, not in the plan.** Both vendors bill Topaz by the
  length of the video they are handed, and the quote took that length from the plan — which a cut
  can outlive. Compose a cut, revise the plan so a shot is shorter, and the clips you kept are still
  the long ones: a reused 10-second clip was quoted, and written into the run's cost ledger, as the
  5 seconds the new plan asks for, while the upscale processed and billed all 10. Each clip's own
  duration is now measured when the take is assembled — off the very file the upscale is handed,
  before it is lifted — and that is what the figure beside the toggle, the paid button and the
  ledger row all count, whichever take the cut borrowed the clip from. Part seconds round up (a
  vendor bills a whole one), and a clip too old to carry a measurement still falls back to the plan
  rather than to nothing, so no route through a take can quote a real charge as free.
- **Prices, tiers and continuity promises now read your `.env` the way the render actually does.**
  The server had its own reader for the settings file, and it disagreed with the renderer's on
  three perfectly ordinary ways of writing one: it took the *first* assignment of a key where the
  render keeps the *last*, ignored a line written as `export KEY=value`, and cut a value at the
  first space instead of at a trailing `# comment`. So a file where you had changed your mind
  further down — `SEEDANCE_GENERATE_AUDIO=false` early, `=true` later — had the interface quoting a
  resolution the render would not use, naming an upscale vendor it would not bill, and, on Seedance
  2.5 (where images, audio and video all draw on one reference budget), promising a re-rendered
  seam a continuity pin the renderer then had to drop for a voice clip it had not counted — a paid
  re-render that came back as a scene cut. Every `.env`-derived answer on the server now comes from
  one reader, the same grammar the render child loads the file with.
- **A broken prompt-edit file is refused before the render, not after you have paid for it.** The
  check that runs before a render only asked whether the saved edits *parsed* and held a jobs
  object — so a file whose entries were malformed (a prompt that is a number, a segment list that
  is not a list of strings) sailed through, the take was reserved, a cost-ledger row was written
  and a paid render was queued. The render child reads the very same file with the stricter reader
  the command line has always used, so it then failed on those bytes: what should have been an
  immediate refusal became a failed render and a take in the run's history that never rendered
  anything. Both surfaces now read the file through that one reader, so nothing the child would
  reject can start a render, and nothing it would accept is refused. The refusal still says what is
  wrong with the file and offers discarding the edit as the way forward.
- **Approving a probe no longer quotes you for clips it never rendered.** A probe renders the
  first job only, and the upscale runs on exactly the clips that take holds — but the approve
  bar's default quote (the one you get without switching to an older cut) priced *every* job in
  the plan, so a two-job probe advertised roughly twice the charge Topaz would bill. An
  over-quote is the same dishonesty as an under-quote: the price now comes from the latest
  render take itself — its own saved spec for the durations, and only the jobs that actually
  produced a clip — which is how picking a cut explicitly has always been priced. A full render
  quotes exactly what it did before; a probe, or a take some jobs failed in, now quotes what you
  will really pay.
- **A queued re-render no longer shows the previous take's clips as finished.** The server
  deliberately reports "no current render" the moment a full or probe render is launched after a
  completed take — the old take's clips are not the new one's — but the live page treated that
  answer as a gap in the payload and put the finished take straight back on screen. So the render
  page showed green, completed segments for work that was still sitting in the queue. The refreshed
  run is now taken as it is sent, so a queued take shows its jobs waiting, and the first real tick
  from the new render is the first thing that goes green.
- **A shot written for one prop can no longer be sent the entire cast.** When a plan's references
  do not fit the model's budget, the engine trims the roster — and if what it took was the last
  reference a job had explicitly named, that job's list was left empty. An empty list means "use
  the whole roster", so the cheapest job in the plan quietly became the most expensive one in the
  run: every surviving reference uploaded and sent for a shot that asked for a single object. A job
  that named its own references now always keeps at least one. The characters it cast are re-seated
  on references that survived — including characters the casting pass never starred — and a job
  that named only props falls back to a single surviving stand-in, with a log line saying so rather
  than swapping it in silently.
- **A run rendered from the CLI keeps its prompt history in the web UI.** `render.js --out <dir>`
  writes each job's sidecar beside the spec rather than inside a take directory, and the version
  picker only knew the two nested layouts — so for those runs it was permanently empty and the
  immutable "what we actually sent" view could not be opened at all, even though the same run's
  status was read off that very layout. It is now offered as the unnumbered take, under the same
  rule as every other: only if that job really reached a provider.
- **The prompt preview reads your `.env` the way the render will.** Settings written in perfectly
  ordinary dotenv syntax reached the preview differently than they reach the renderer: a trailing
  `# note` stayed inside the value, an `export ` prefix made the line invisible, and a key assigned
  twice was read as its first value while the render used its last. The sheet's whole promise is
  that what you read is what gets sent, so it now parses that file with dotenv's own grammar —
  which also means the byte meter that decides whether an edit fits is metering the real budget.
- **A voice clip no longer costs you a boundary pin you were promised.** On fal's Seedance 2.5 one
  50-reference budget covers images, audio and video together, so a registered voice clip and a
  soft boundary pin want the same slot — and only the pin is given up (nothing ever drops a voice).
  The re-render dialog and the server's reply both counted the cast alone, so a segment with a big
  reference set and one voiced speaker was sold a "near-seamless (reference-guided)" opening that
  the render dropped: you paid for a take that came back on a scene cut, and the strip then offered
  a downstream cascade to repair it. Both now subtract what the job's voice clips will really spend
  — the speakers with a registered clip, capped by the model's audio slots, and zero when audio is
  off or voices are model-native — so the promise matches the render or is not made at all. Audio
  being "off" is read the way the renderer reads it, plan first: a spec that sets
  `generate_audio: false` sends no voice clip whatever your `.env` says, so that plan keeps the
  boundary pin its cast alone could afford instead of paying for a seam nobody was going to spend.
- **The prompt sheet keeps up with the run: a finished re-render and a revise both refresh it.**
  It stays open through the whole review while everything in it is composed by the server, and it
  was only ever refreshed when *you* edited a prompt. So the take you had just paid for was missing
  from the version picker until you reloaded the page, and a revise that rewrote the plan left the
  sheet quoting the words from before it — with the "edited before the plan changed" banner
  measured against them. Both now refresh it.
- **Switching to a past take closes the editor instead of carrying your draft onto it.** Opening a
  take you had already viewed once reused the editor that was open on the current plan, so a page
  whose own footer says past takes can't be edited showed a draft box, Save, and a byte meter
  reading zero — and saving from there would have written that text over the *current* plan.
  Changing versions now always lands on a clean read of the version you picked.
- **An edit is marked stale when the CAST changes, not only when the shots do.** Re-casting a
  segment — a different reference set, an element handed to another character, a job's cast
  re-picked — rewrites the identity line and the speaker mapping in the prompt we send, but a
  saved edit went on reporting itself as up to date, so the banner that offers "Refresh from plan"
  or "Discard" never appeared. Changing the picture behind an element still doesn't stale an edit:
  it changes which image is uploaded, not a word of the prompt.
- **A plan can no longer be approved with more references than the model will actually send.** When
  casting attached a full reference set *and* a segment had a voiced line, the plan validated at the
  image limit and then the renderer refused it — one reference over the combined budget, after the
  first upload had already begun. Over-budget reference sets are now trimmed to what the model
  carries, the same way undersized ones are topped up: evenly, from the biggest set first, and never
  below one reference per character. When that floor is reached and the plan is *still* over — the
  excess being un-starred relevance pins rather than cast images — the pins are what give way, from
  the end of the list: a reference the model is never sent is worth less than a plan it refuses.
- **Giving a reference back no longer writes a character out of the segment that cast them.** A job
  that names its own reference subset renders exactly what it names, and when the one image it
  carried for a character was the image the trim gave back, the job simply went on with whoever was
  left — so a segment you paid for came back without a character the plan had cast in it, and
  nothing said so. Every character a subset names now keeps a seat on a reference that survived, and
  is filled back up to that job's share from there.
- **Approving a reopened run again really does write a new final beside the old one.** When nothing
  had been re-rendered and no upscale was asked for, the second approval delivered the *same file*:
  the delivery history grew a second row pointing at the first row's path, the genuine first
  delivery was stamped as replaced by a file identical to it, and both "Earlier finals" downloads
  handed you the same mp4 — against a card that promises the earlier final stays put. The
  unchanged re-delivery now gets its own file (`<name>-final.mp4`, then `-final-2`, …, never
  overwriting anything), so every row in the history is a file you can still download and compare.
  That copy is also described honestly: when the run's current master came out of an upscale — which
  is what re-opening a delivered, upscaled run leaves you holding — the new row says **upscaled**,
  because that is what the file is. It used to say no, on the grounds that *this* approval had not
  run Topaz, and the Final card's "Upscaled" line reported a 1080p Topaz master as a plain cut.
- **Kling no longer advertises resolution tiers it cannot render.** fal's Kling o3 endpoint takes
  no resolution parameter — the old `KLING_RESOLUTION` knob was parsed, displayed and even priced,
  but never sent. The pickers now hide the control for Kling (the registry declares an empty
  ladder), a Kling run created with a resolution is refused up front, and the delivered size shown
  everywhere is measured off the master instead of promised up front. Legacy `.env` values and old
  specs stay valid as the no-ops they always were.
- **An end-pinned segment re-render now records where its closing frame points — and both continuity
  judges read it.** A joint has two records, one per side, and only the successor's was ever
  consulted: re-rendering a middle segment with a closing pin left the untouched successor still
  naming the clip it was rendered against takes ago, so the stitcher hard-cut (and the clip strip
  called "broken") the very join the re-render dialog had just charged for. The rule now lives in
  one place (`src/lib/seam-rule.js`) that the stitcher and the review UI both import: a joint is
  intact when *either* side recorded it against the clip really sitting opposite. A pin the
  reference budget dropped still counts for nothing, and a destination whose clip has since been
  replaced is still no evidence at all.
- **A manual cut that reaches back to an older take refreshes the run's clip lineage**, so a later
  "match the current joins" re-render pins against the neighbours actually in the cut, not the
  newest take's seams.
- **The prompt preview drops the same too-short voice clips the renderer drops** (under the model's
  per-clip minimum), so the preview's @Audio references always match the wire prompt.
- **…and it now REFUSES the jobs the renderer refuses, instead of trimming them into a prompt that
  cannot be sent.** A job with more voiced speakers than the model has @Audio slots was silently
  sliced to fit, and a cast whose images plus voice clips overran a shared reference budget (fal
  Seedance 2.5's 50 — say 49 cast images and two voice refs) quietly lost cast references to the
  layout. Both are hard errors in the renderer, raised before it uploads anything, so the sheet was
  presenting a ready-looking prompt — citing @Image labels no render would ever send — for a job
  that was deterministically unrenderable. The preview now shows the renderer's own message on that
  job ("the render would fail on the same message: …"); both surfaces call the same check, so the
  wording cannot drift.
- **An edit saved right up to the meter's limit is no longer cut short by the re-render that spends
  the money.** The editor's "room left for your words" counted only the boundary pins a *full*
  render applies, but a segment re-render pins more: `Auto` ends a middle segment on its
  successor's opening frame the moment that join is on record, and that extra pin sentence comes
  out of the same byte cap. An edit accepted at the displayed limit was therefore clamped during
  the paid re-render — the tail of the user's text silently gone, on the one screen that promises
  "exactly what we send, word for word". The meter now reserves room for the widest pin set any
  render of that segment can really apply (a segment with no neighbour to join to reserves nothing
  for a join), so what the editor accepts is what the wire carries.
- **And where the meter cannot see it coming, the render now refuses instead of quietly cutting.**
  Some of what the system writes ahead of your words is only decided at render time: *Alternate
  take N* on a re-roll, *Director note:* when you send feedback, a longer voice or identity clause
  after a revise. None of it existed when the editor measured your budget, so an edit saved near
  the limit could still be clamped mid-render — the tail of it gone, on a render you paid for, with
  nothing on screen saying so. A saved edit is now sent whole or not at all: if the contract has
  outgrown it, the render stops before it submits and says how many bytes over it is and what to do
  (shorten it, or discard it), and the prompt sheet's byte meter shows it over budget beforehand.
  The agents' own text is still trimmed to fit — nobody promised *them* word for word.
- **A take that never left the machine is no longer offered as a version, or read back as "sent".**
  The renderer writes each take's prompt to disk *before* it submits, on purpose — a render that
  dies still leaves its prompt behind — so the version picker was reading the file's existence as
  proof the take had been sent. A render that failed before submission (no `SEGMIND_API_KEY`, no
  `FAL_KEY`, a payload the endpoint rejected) was therefore listed alongside the real ones and
  opened with *sent · take t3* over text no provider ever received. A take now appears only once
  its request was accepted, and reaching for one by hand that never went is a plain miss. Takes
  rendered before this was recorded are listed exactly as they always were.
- **"sent 20 minutes ago" now dates the moment the provider *took* the job, not the moment it
  finished.** The time came from the prompt file's last-modified stamp, and that file is rewritten
  when the completion receipt lands — so a long Segmind render read as though it had been sent the
  instant it was done, and a queue that sat for ten minutes left no trace of the wait at all. Each
  take now records its own submission time, written once when the provider accepts the request and
  never moved again (a retry after a transient failure is the same take trying again, not a new
  sending). Takes rendered before this was recorded read exactly as they always did.
- **The starred-cast top-up no longer holds a reference slot back for the seam frame** — seam pins
  yield to cast references at render (a pin is a nicety, identity is not), so reserving the slot
  only starved a starred character of one view without saving the pin. The instructions the casting
  step actually reads now say the same thing — they still reserved that slot, both in the rule and
  in the worked example the arithmetic is copied from — so a relevant subject or object reference is
  no longer left out of a plan to keep room for a pin the render gives up first. Voice references are the
  opposite case and are now reserved: on a model that counts images and audio against ONE budget
  (fal Seedance 2.5's 50), a starred character used to be topped up into all 50 image slots, and a
  single voiced line with a minted clip then made the renderer count 51 references and throw before
  uploading anything — an engine-produced, validated plan that could not render. Each job's voiced
  speakers that really have a registered clip (capped by the model's audio-ref cap, counted exactly
  as the renderer counts them) now come out of the roster budget, and a job naming its own element
  subset is filled to its own. Models with per-kind budgets are untouched — there a voice clip never
  takes an image slot. The reservation asks the renderer's own gate rather than counting speakers:
  with audio off, or `SEEDANCE_VOICE_MODE=native`, no `@Audio` reference is sent at all, so nothing
  is held back and the starred cast keeps every slot the image budget has.

- **Paying to fix one clip no longer tears down the review room.** Clicking *Re-render K2* used to
  flip the whole page back to the render-phase job list: the video you were just watching vanished,
  and three job cards appeared — two of them "Done" for clips you never touched. A segment re-render
  now keeps the review stage mounted: the current cut keeps playing while the new clip is rendered
  (the stage falls back to the cut's own file while the master is rebuilt), a banner names the
  segment in flight with a ticking elapsed ("Re-rendering K2 — you're watching the current cut; the
  new clip takes its place here when it lands"), the tile sweeps, and the strip's *Re-render* button
  is disabled with the one-render-at-a-time reason on the button itself. Full renders, probes and
  first renders keep the job-card view — there, everything really is being replaced. Around that
  fix, the same pass makes the run page answer the questions it used to leave open: the resolution
  you picked (and the cast with its reference counts) now shows in the run facts, the plan summary
  (`… · 16:9 · 720p · …`), the approve bar's upscale caption (the cut's *actual* short side), and
  the final card's facts; the money captions at plan-ready name the run's real provider — never a
  hardcoded "fal" — and explain what a probe buys; the review rail leads with the free exit
  (Approve → Change something → History) and the History header keeps the running "≈$ so far"
  total on screen; the post-approve card says what Topaz is actually lifting toward (720p/1080p/4K
  from the run's own estimate, not a hardcoded 1080p) with an elapsed line; the phase spine reads
  **Plan ✓ / waiting on you** at plan-ready instead of pulsing "active" at the user; a dropped
  live stream says so under the spine while paid work is in flight; revising from review says the
  clips, takes and cut are untouched; and *Cancel render* states what cancelling keeps and that
  the clip in flight may still bill.
- **A cascading re-render no longer loses track of itself halfway through.** A cascade replaces a
  segment and everything downstream of it in ONE take, writing its record after each clip lands —
  so from the first landing the take looks finished, and the server's clip list held only the
  segments already done. The banner read "Re-rendering undefined" and the strip collapsed to the
  partial take, hiding the rest of the cut while it was being paid for. The stage now rebuilds the
  strip from the PLAN for the duration of the cascade: every segment stays on screen, the segments
  this take is replacing read as pending, and the banner names the one really on the wire. Those
  pending tiles now say so themselves: a clip counts as **done** only once it is really on disk, the
  first one that is not is the one rendering, and the rest read **queued** — instead of wearing the
  join badge of the very clip they are about to replace, with a solid connector drawn between two
  clips that do not exist yet.
- **The deliver card states the size of the file it is showing.** Approving with the Topaz upscale
  writes a bigger file than the cut it came from, but the card read the approved CUT's short side —
  so a delivered 1080p (or 4K) master was labelled with its 480p/720p source size, on the one line
  a user is most likely to act on. Each delivery now records the short side measured off the file
  that was actually written, and the card reads that; the cut (then the latest render, then the
  run's resolution pick) stands in only for runs delivered before it was recorded.
- **The re-render offer is withheld while you are watching an older cut, and says why.** The cut
  switcher changes the video on the stage, but a segment re-render has no way to build on anything
  except the latest cut: the endpoint takes a segment id and resolves both neighbouring frames — and
  the composition it writes — from the run's current clips. Offered on an older cut, confirming it
  spent real money rebuilding a composition that was not the master playing above. The button now
  refuses with the reason on it ("You're watching an older cut. A re-render always rebuilds the
  latest one, so switch back to it first"), the same way it already refuses while a render is in
  flight. Reading a prompt stays free from either cut.
- **The review room now survives the whole re-render, not just the middle of it.** A segment
  re-render is three intervals — the wait in the queue behind another run, the model process, and
  the free stitch that rebuilds the master — and only the middle one has a running child. Keyed on
  that child, the page tore the review stage down and rebuilt it on both sides of it: the video you
  paid to improve disappeared into a job-card list twice per re-render. The page and the stage now
  read the take being worked on, which exists from the moment the re-render is accepted, so the cut
  keeps playing throughout; while the clips are back and only the stitch is left, the banner says
  that ("Stitching the new cut …") instead of naming a segment that has already finished.
- **A re-render reports an opening pin only when the frame it would pin to is really on disk.** When
  the previous segment's own take carries no closing still, the request falls back to the latest
  cut's take directory — which, for a cut assembled from several takes, need not hold that segment
  at all. The renderer then warns and renders without cross-job continuity, but the reply still said
  the join was pinned, so the dialog sold a seam the take was never going to have and the strip
  reported it broken afterwards for no visible reason. The reply now states what was applied.
- **Approving a run that is already delivered is refused, instead of quietly re-delivering it.**
  Every other spending route already refused a finalized run; approve did not, so a stale tab or a
  retried request appended a duplicate entry to the delivery history and stamped the genuine final
  as "replaced" by something that had replaced nothing — and, with the upscale toggle on, billed
  Topaz a second time for a master already on disk. It now answers 409 and names *reopen* as the way
  forward, exactly as `render`, `revise`, `rerender-job` and `assemble` do; after a reopen, a second
  delivery works as before and lands as exactly one more final.
- **A segment pinned only at its ENDING frame keeps its character voices.** Seedance attaches voice
  reference clips only to a job the model is conditioned on, and the check counted cast images and an
  opening frame — but not a closing one. A cast-less segment re-rendered against the next clip's
  opening frame therefore sent its ending image and dropped every registered voice, and the dialogue
  came back in model-native voices with nothing on screen saying why. Both ends now count, and the
  prompt preview asks the renderer's own function rather than a copy of it, so what the sheet shows
  stays what the wire carries.
- **Starring a cast now sends the character's FULL reference set, not one image each.** A run with
  three starred characters — each carrying seven reference views — could reach a Seedance render
  with a single image per character: the Casting agent's "pick the smallest set" guidance biased it
  toward a sample, exactly the habit starring exists to override (the per-model cast caps were sized
  around each cast bringing its whole set). Three layers fix it: the casting brief now carries a
  STARRED-cast rule with the budget arithmetic spelled out (all of a starred character's images, the
  per-job reference budget split evenly across the starred cast, the seam slot left free on chained
  renders); the agents' element inventory groups references per starred character with a count, and
  the Hard caps line states the combined-reference budget (fal Seedance 2.5's 50) and Kling's
  per-character ceiling so the arithmetic has its numbers; and — because a paid render must not hang
  on prompt adherence — the engine now tops the plan up **deterministically** after the QC gate:
  any starred character with fewer element entries than its available references gets the rest
  attached mechanically, within the same caps the validator and renderers enforce, with one log
  line saying what was added.
- **The money copy on the plan screen now tells the truth about who bills you and what a probe
  buys.** The estimate caption and the first-spend dialog said "fal bills per rendered second" on
  every run — including runs that render on Segmind, where that sentence named the wrong company at
  the exact moment you decide to spend. Both now name the run's own provider. On a multi-job plan
  the same caption finally explains the cheapest de-risking tool in the flow — *"A probe renders
  only K1 — a cheap look before the full spend"* — instead of leaving "Probe ≈$0.49" to explain
  itself. And the probe banner in review no longer says "free" next to a paid button: it says what
  the full render actually does (replaces the probe with all clips, as a new take); the free action
  — approving — keeps that word where it is true. Smaller honesty fixes ride along: the plan
  summary names the model in words ("Seedance 2.5", not a raw backend id), the prompt sheet counts
  a starred character's reference set as one line (`@Image1–@Image3 — marie (3 refs)`) and titles
  itself in active voice ("What we send, segment by segment"), the review stage says when the plan
  has changed after the cut on screen, and a failed agent's *Retry* writes a system-authored line
  into history instead of a quote you never typed.
- **The prompt preview's byte budget is now pinned to the renderer's own defaults, for installs
  with no `.env` at all.** The server may not import `config.js` (that would let a request
  reconfigure the running process), so it re-declares the prompt-shaping defaults by hand. Every
  test that compared preview against wire wrote an explicit `.env` first, so both sides read the
  same number and the *defaults* path — the one a fresh install actually takes — was never
  exercised: a budget changed in `config.js` alone would have shown you a meter measuring against
  one cap while the render used another. The two sets of defaults are now composed against each
  other byte for byte, so a drift fails the suite instead of reaching a user's screen.
- **A pin the reference budget is about to drop is no longer sold as a join.** The re-render dialog
  and the prompt sheet asked the model *"can you pin this end?"* but not the budget *"is there a slot
  left for it?"* — so on a segment carrying a full cast (a Seedance model takes nine images; two
  characters with seven references each fill that on their own) both screens promised
  *"near-seamless (reference-guided)"* and the render, correctly, dropped the pin and delivered a
  scene cut. Both now read the same composed answer the renderer acts on, so a boundary that cannot
  be pinned says so **before** the paid button, not afterwards in the clip strip. The seam rule and
  its budget arithmetic now live in one module that the renderers, the server and the browser all
  import, replacing the hand-kept TypeScript copy of the rule.
- **Replanning a delivered run was still possible.** `render`, `revise`, `rerender-job` and
  `assemble` refuse a finalized run, but `POST /api/runs/:id/plan` — a full engine pass that also
  rewrites `spec.json` — did not, leaving the plan behind your delivered file rewritable from a
  stale tab. It is guarded like the rest now.
- **A prompt edit can no longer be silently dropped from a render you paid for.** If the saved-edits
  sidecar existed but could not be read or copied into the take, the web path used to fall back to
  the agents' words, label the take `plan`, and say nothing. It now refuses the render (409) and
  names the file — the same refusal the command line has always made.
- **A transient fal fetch race no longer looks like an unsupported field.** fal answers HTTP 422
  both when a Kling argument is wrong *and* when its worker briefly cannot fetch a reference URL we
  just uploaded — and the second message names the field too. The closing-frame fallback read that
  as a rejection, permanently recorded `seam_out: unsupported` (a lie the continuity strip and the
  seamless stitcher then acted on) and submitted a **second billed render**. It now tells the two
  apart, exactly as the ordinary retry loop already did.
- **The provider's own closing still is kept under the name the seam reads.** The downloaded frame
  was matched by the URL's filename, which real CDNs content-hash — so outside the test mocks the
  paid-for frame was never found, every seam fell back to an ffmpeg grab, and a stray PNG was left
  in the take. The transport now names that file at download time (and the mocks serve hashed URLs,
  so the test can fail again).
- A re-approval landing in the **same millisecond** as the reopen that enabled it was read as
  superseded: the run sat out of `complete` forever while every spending endpoint stayed unlocked on
  a delivered file. An approval cannot precede its own reopen, so equal timestamps now count as
  delivered.
- `DELETE /api/runs/:id/prompt?job=__proto__` (or `constructor`, or `toString`) answered 200,
  broadcast a prompt-override event to every open tab and filed a history row for a job that never
  existed. Inherited object members are no longer mistaken for saved edits.
- A provider's **closing still is a courtesy, not the purchase**: a `return_last_frame` image that is
  advertised and then fails to download (an expired CDN record) no longer throws away the render it
  came with. The clip has already been generated and billed by that point, and the same frame is
  reproducible locally, so the download is skipped with a warning and the seam frame is grabbed with
  ffmpeg instead (`seam_out.frameSource: 'ffmpeg'`). A missing **video** is still a hard error.
- The first-run wizard's end-to-end walkthrough followed the old step order and stalled on a key
  field that had moved: the backend picker comes **before** the render key now (which key you are
  asked for depends on which provider your backend bills), and the test walks it that way.
- **A 4K upscale is no longer unreachable because the other vendor was already at its target.** The
  approve card judged "already HD" by the *picked* provider alone, so a 1080p cut with fal picked
  (the default) read as at-target and disabled the upscale toggle — and the provider control only
  renders while that toggle is on, so a Segmind install with `UPSCALE_TARGET_RESOLUTION=4k` had no
  way in at all. Each vendor is judged against its own delivered target now, both for the toggle
  and for its own option in the picker.
- **A re-render that can afford only one boundary pin reports each end on its own terms.** When the
  reference budget kept the opening pin and dropped the closing one (eight cast references on a
  nine-image Seedance model), the dialog collapsed both ends to the weaker answer: it called the
  reference-guided opening a scene cut, hid the soft-pin caveat that belonged to it, and still told
  you the ending you asked for would hold the join into the next segment. Each boundary now carries
  its own strength into the words — a sentence per end when they differ — the *"near-seamless
  (reference-guided)"* caveat appears whenever either end rides on a reference, and the downstream
  warning keys on the pin that will really be applied rather than the one that was requested.
- **The clip strip says which cut its badges describe.** The cut switcher changes the master on the
  stage, but the strip keeps drawing the latest render's clips with the continuity the server
  aligned to that render — no older cut's composition is recorded to draw instead. A joint
  re-rendered since could therefore claim the opposite of the video playing. While an older cut is
  on the stage the strip now names the cut its clips and joins belong to, and its region label says
  the same to assistive tech; the joins stay readable, because a blank strip trades one wrong
  impression for another.
- **An opening pin taken off a neighbouring CLIP keeps its lineage.** Pointing
  `--first-frame-from` at a clip is the documented way to say "start where that one ended", and it
  is what the interface falls back to when the neighbour's closing still was never written — with
  frame chaining switched off, or on a cleaned or older take. The frame was applied, but the record
  of where it came from was dropped, so the joint read as a hard cut: the clip strip called it
  broken and the seamless stitcher cut the very join the re-render had just paid for. A pin that
  names a take's job — its clip, or the `last_frame.png` beside it — now records that
  take/job/clip, exactly as the chain would have. A hand-picked still still points nowhere, because
  it genuinely does.
- **A segment re-rendered onto its neighbour's opening frame no longer advises a cascade it does not
  need.** `render-job` listed every later job as stale whenever it re-rendered a middle segment —
  even when `--last-frame-from` had just made this clip *arrive* on the next one's first frame and
  recorded that it lands there, which is the joint both continuity judges read as intact. The advice
  and the lineage now tell one story: an applied closing pin leaves the downstream list empty, and a
  pin that was absent, dropped by the reference budget or refused by the provider still lists every
  job whose seam was chained from the take just replaced.
- **A re-render you paid to open on the previous clip really opens on it.** When that neighbour had
  no closing still on disk — a run rendered with frame chaining off, a cleaned run, or a take from
  before those stills were kept — the request was still priced, reserved and queued, and the clip
  then rendered with no opening condition at all: you were charged for a join nobody applied. The
  neighbour's clip is now handed to the renderer instead, which reads its last frame — the very
  image that missing still held. Only when neither the still nor the clip is on disk is there
  nothing to pin, and the reply says so up front rather than selling a join the take cannot have.
- **Props no longer eat a starred character's reference slots.** The top-up split the whole
  reference budget between the starred cast, then filled against a limit that also counted the
  un-starred elements already in the plan — so on a nine-image model with three props and two stars,
  the first character took four views and the second was left with two. Same plan, different result
  depending on the order the cast happened to be listed in. The split is now taken over what is
  actually left after the un-starred elements, so those two characters get three views each.
- **A shot that names its own elements now sends the starred character's whole reference set.** The
  top-up filled the roster and pushed each *newly added* reference into the shots that character
  already appeared in — so when the plan arrived with the full set already on the roster and a shot
  naming just one of them, nothing was added anywhere and that shot rendered the character from a
  single image. Explicit element lists are now filled from the roster whichever way the plan was
  written, in equal shares of that shot's own reference budget. Which characters a shot contains is
  still the plan's call: nobody is cast into a shot they were not in.
- **The re-render dialog stops selling a downstream cascade it has already prevented.** When the
  ending is pinned to the next segment's opening frame, that join is kept — the clip is rendered to
  arrive there and the joint is recorded — yet the dialog still called re-rendering every later clip
  "the exact fix" and offered it, pre-priced, as a paid extra. It was charging to replace footage
  nothing had changed, for a chain no stronger than the pin already bought. The offer now appears
  only where it repairs something real: an ending left unpinned, or one the reference budget
  dropped. Ticking it and then pinning the ending withdraws the offer and the charge with it.
  The rail's "the plan changed since this cut" block follows the same rule now, from the same
  derivation rather than a second reading of the cut: it posts the same `auto` boundaries to the
  same endpoint, so where that pin keeps the join it says so ("K2 and everything after it can stay
  exactly as they are") instead of predicting a seam, and its **+ downstream** button — and the
  price quoted on it — appear only where the join really breaks.
- **A whole render pinned to a neighbouring clip keeps that join on record too.** The opening pin
  brackets the run: it starts the first segment, and when the frame comes off a neighbouring clip —
  the clip itself, or the `last_frame.png` beside it — that segment really does continue where the
  other one ended. The frame was applied, but where it came from went unrecorded, so putting the two
  clips next to each other read the join as broken: the strip called it a cut and the seamless
  stitcher hard-cut the very seam the run had been pinned to keep. The run's opening pin now records
  the take/job/clip it points at, exactly as a single re-rendered segment already did. A hand-picked
  still still points nowhere, and the pin stays on the one segment it brackets.

### Changed
- **The docs now answer "which provider?" where you pick one, and ship a lowest-cost recipe.** The
  one thing only Segmind can do — re-render a segment on the clip's own seed to *fix this take* —
  was written up in its own section and nowhere near the decision, and the cheapest way to run the
  project was never stated anywhere. [docs/PROVIDERS.md](docs/PROVIDERS.md) now opens the
  render-backend section with a decision table (half the per-second rate, the fix-vs-fresh re-render, Kling 3.0 Omni
  and minted voices, the lowest end-to-end bill, one account only), and the README says the same in
  its backend paragraph and as its own "what you get" bullet. A new **The lowest-cost setup (Segmind
  renders, fal upscales)** section carries the exact `.env` lines and reads as a sibling of the
  Segmind-only recipe; [docs/COST.md](docs/COST.md) prices it leg by leg, and both README and
  [docs/SETUP.md](docs/SETUP.md) point at the pair from where the question comes up — Step 4, the
  upscale command, and the "it cost more than expected" answer. Nothing is sold as free: planning
  always bills your LLM usage, a CLI planner bills through that CLI's own sign-in, and the only free
  tier named is the one Google publishes for its Gemini CLI. This also corrected a contradiction both
  docs carried — `UPSCALE_PROVIDER=auto` was endorsed as though following the render provider were
  also the cheaper finish, when after a Segmind render it is the dearer one: fal's tiered Topaz sits
  under Segmind's $0.125/s flat rate for every shape this app prices, so `auto` is now described as
  the fewest moving parts and the approve card's live two-vendor quote is named as where the real
  comparison happens. The README's cost table pairs each Segmind row under the fal row it undercuts
  (rates unchanged), and the setup wizard's welcome, planner, backend and fal steps now say the same
  things the docs do. Two stale Kling-only lines in SETUP.md were swept out along the way (reference
  images go "to the render model", the Job Planner packs "render jobs within the model's limits").
- **Long Seedance prompts are no longer silently shortened.** The whole-prompt byte clamp defaulted
  to 5000 bytes, so a rich multi-shot prompt — the kind Seedance is best at — was cut off mid-sentence
  and sent with an ellipsis where the last shots used to be, with nothing on screen saying so. That
  number was a house rule, not a provider limit: Segmind's Seedance 2.0/2.5 API pages declare no
  prompt-length ceiling, and fal's published Seedance schemas declare no maximum length on `prompt`
  while bounding their other fields (ByteDance only *recommends* staying under about 1000 words,
  which is quality advice about what the model attends to, not an API limit). It now ships **off**,
  and your prompt reaches fal/Segmind byte for byte. Because there is no cap, the prompt editor's
  meter has no denominator to draw: it shows the byte **count** alone,
  and Save no longer refuses on length — an editor that invented a limit would just be the cap
  again, moved into the browser. `SEEDANCE_PROMPT_MAX_BYTES` is still the lever if a provider ever
  answers 422 on prompt length: set it to a number and the old behaviour comes back exactly as it
  was — the agents' own text is re-cut to fit, a saved edit that no longer fits is *refused* rather
  than trimmed behind your back, and the meter gets its denominator back. Unset, empty and `0` all
  mean uncapped. **Kling is untouched**: its 500 bytes per shot segment is fal's own Kling o3 schema
  limit (it rejects at 512), so it is still measured, still metered per shot, and still enforced.
  Two edges came with removing the default. A *mistyped* `SEEDANCE_PROMPT_MAX_BYTES` (`5,000`,
  `5kb`) used to fall back to 5000 and would now read as no cap at all — the lever quietly doing
  nothing for the person who just met a 422 — so an unreadable value is refused out loud, in the
  render and in the prompt sheet, instead of being mistaken for "unset". And the web server's JSON
  body limit is now stated rather than inherited: **8 MiB**, refused with the number in the message,
  so the only ceiling left on an edit is one you can see (it was Fastify's undocumented 1 MiB and a
  generic 413).
- **Segmind's prices are on file — and they are roughly half fal's for the same model.** Every
  Segmind surface used to say the rate was "not on file yet", because it genuinely wasn't: the price
  table shipped three `PRICE CHECK REQUIRED` rows and the interface refused to guess. Those rows are
  now filled in from segmind.com's own pricing pages, checked **2026-08-10** and recorded (with the
  date) in each row's `_source`: **Seedance 2.0** at `$0.0703/s` (480p), `$0.1512/s` (720p),
  `$0.34/s` (1080p) and `$1.3721/s` (4k); **Seedance 2.5** at `$0.1065/s` (480p) and `$0.2389/s`
  (720p), with **no 1080p or 4k tier published** — pinning one is refused rather than priced at a
  tier that does not exist; and **Topaz** at a flat `$0.125/s` billed on the *input* clip's duration,
  with no per-target breakdown, so `UPSCALE_TARGET_RESOLUTION` changes what you get and not what you
  pay. Comparable fal rates are `$0.135/$0.3024` and `$0.2205/$0.4730` — the gap is real, and each
  row says so in prose so a future reader does not "correct" it back. Rows stay independent (no
  aliasing), so filling one in can never silently reprice another. Setup cards, the create-page hint,
  the plan and re-render buttons, the approve-time upscale and the run's cost ledger all quote real
  Segmind money now instead of the amber *Price not set* note. A Segmind 2.5 render carrying **video
  references** bills a ~40% cheaper video-to-video tier that the estimate does not model, so it reads
  high rather than low for those runs — noted in the row, as fal's 2.5 row already notes its own.
- **An upscale is flagged "no published rate" only when that is actually true.** The approve-time
  ledger decided by provider *name* — anything that was not fal was recorded as unpriced — so a
  Segmind upscale would have been written into the cost ledger as "estimate unavailable" while the
  estimate endpoint quoted it a real figure. It now asks the estimator instead of naming providers,
  and stays correct the next time a rate lands.
- **The unknown-price path is kept honest by a synthetic vendor, not by a real one.** Warning without
  blocking, never inventing a figure, and flagging unpriced spend so it can't read as free are all
  still exactly right for a vendor that publishes nothing — but every test proving it pointed at
  Segmind, so pricing Segmind would have quietly deleted the coverage. `prices.json` now carries two
  clearly-marked synthetic `examplevendor` rows for that purpose, a guard test fails on any *real*
  row still shipping unpriced or carrying a `_todo`, and no registry backend may point at the fake
  vendor.
- **The library list no longer pays for continuity.** Per-segment join facts are read from disk, and
  the list re-fetches on every progress tick during a render — so a busy library was doing dozens of
  synchronous reads a second on the same loop that streams progress, for a field only the run page
  uses. `GET /api/runs/:id` (and the run's live stream) still carry it; the library list does not.
- **The delivery history reaches the browser as file names, not host paths.** `finals[]` and the
  reopen entries in `history[]` used to ship absolute paths from the machine running the server; the
  interface only ever showed the file name. The current final keeps its full path, which is what
  *Reveal in Finder* and *Copy path* are for.
- Prompt-edit and prompt-discard rows in the history panel are capped at the most recent twenty.
  Editing a prompt is free and iterative, and every save used to be filed forever — in the run's
  manifest and in every state payload the page received. Reopens, takes and cuts are never compacted.
- **The zero-spend demo boots with a run whose cut has a broken join.**
  `npm --prefix web/server run demo` seeds a three-segment cut in which the middle clip was
  re-rendered under its neighbour — so the join chips, the prompt sheet's "as sent" take versions,
  the segment re-render dialog and the reopen path are one click from the banner instead of two
  minutes of mock rendering away. It is re-seeded on every boot (and on `POST /__demo/reseed`), so a
  walkthrough that approves or reopens it still starts from the same place next time. `/__demo/submits`
  reports each provider mock's render-submit count, which is how the Playwright walkthrough proves
  that reading a prompt, saving an edit and cancelling a paid dialog move nothing.
- A boundary frame that has to travel as a reference no longer **reserves** an image slot from the
  cast: it is a droppable soft pin, so a full-cast job is valid again. An authored `last_frame` on
  Segmind alongside cast references now soft-pins instead of failing validation, and `last_frame` no
  longer requires `first_frame`.
- The prompt builders moved into pure, config-free modules (`src/lib/prompt-compose.js`,
  `src/lib/prompt-settings.js`), byte-for-byte identical to what shipped — `kling.js`/`seedance.js`
  keep every export and become thin shims. This is what lets the web server show the exact bytes a
  render will send without pulling a developer's `.env` into its import graph.
- **Seam-invisible stitching.** A video over the model's window renders as several *chained* jobs —
  each seeded with the previous clip's last frame — and the local stitch now colour-matches every
  chained joint, drops the duplicated boundary frame (trimming one frame of audio to match) and
  crossfades, instead of hard-cutting and leaving a lighting "pop" plus a 1-frame hitch. Scene cuts
  in the same timeline stay cuts. It is pure local ffmpeg: no API call, no spend. The stitcher
  (`tools/seamstitch`, vendored — see its `PROVENANCE.md`) is extended here with per-joint continuity,
  per-joint crossfade lengths and a JSON report; the Node side adds `src/lib/seamstitch.js`,
  `src/lib/stitch-math.js` (an independent re-derivation of the offset math, used to check the
  tool's output), a `stitch` config block (`STITCH_*`), a SOFT doctor check,
  `npm run assemble -- --continuity/--stitcher`, and `stitcher`/`joints`/`matched` on cut records.
  See [docs/STITCHING.md](docs/STITCHING.md).

  It is **optional and self-disabling**: without python3 + numpy + pillow — or if anything at all
  goes wrong — assembly logs one warning and falls back to the hard-cut stitch, unchanged.
  **Per-joint seam lineage has since landed** (below), so the all-or-nothing flag this shipped with
  is gone: every joint is judged on its own recorded seam, and a timeline that mixes takes stitches
  the joints that survived instead of falling back wholesale. A run made before lineage existed
  still reads its old run-level flag, exactly as it did.
- **Segmind is a second render provider.** Both Seedance models now render on **fal.ai or Segmind** —
  `seedance-2.0@segmind` and `seedance-2.5@segmind` join the backend list, and you only need a key
  for the provider you actually use. A **Segmind-only install needs no fal account at all**: set
  `SEGMIND_API_KEY`, `SEGMIND_UPLOAD_MODE=data-uri` and `UPSCALE_PROVIDER=segmind` and the whole path
  from idea to finished 1080p master works. Kling 3.0 Omni stays fal-only, and minting persistent
  character voices still needs `FAL_KEY` — Segmind's own voice model is not wired up, so a
  Segmind-only setup has no minted voices. The same model can differ per provider and the planner is
  told the right numbers: Seedance 2.0 renders three aspect ratios on fal and six on Segmind, takes a
  `seed` on Segmind but not on fal, and has real first/last-frame slots there (mutually exclusive
  with reference images, so a job with cast refs carries the seam frame as its last reference, exactly
  as on fal). Full matrix in [docs/PROVIDERS.md](docs/PROVIDERS.md).
- **Segmind never pays twice for the same job.** Its transport resubmits only when something proves
  nothing was queued — an error Segmind answered with, or a connection that failed before the request
  could land. Once a `request_id` exists nothing re-POSTs (that would buy a second render), and a
  submit that dies mid-flight (timeout, reset socket) stops with a message pointing at the Segmind
  console, because it may already have been accepted and billed; only the polling GETs retry. Insufficient credits, content-policy rejections and expired result
  records each get their own actionable message instead of a generic failure, and every finished job
  records its `request_id`, reported cost and remaining credits in the run's `prompts.json` sidecar.
- **Seedance 2.5 on fal** (`seedance-2.5@fal`): 4–30s jobs, 4 starred cast members, all six aspect
  ratios, 480p/720p output, `[Image1]`-style reference citations, `Shot N:` prompt syntax, a `seed`
  the endpoint actually accepts, and a 50-reference combined budget across images, audio and video.
- **Topaz upscale runs on either provider.** `UPSCALE_PROVIDER=auto|fal|segmind` (default `auto` =
  wherever the run rendered, falling back to whichever provider has a key). Segmind's Topaz takes a
  `target_resolution` (`UPSCALE_TARGET_RESOLUTION`, default `1080p`) instead of fal's factor — and its
  `target_fps` is **pinned to the probed source frame rate**, because Segmind defaults it to 60 and
  would otherwise hand back a frame-interpolated clip with motion the take never had.
- **New setup checks.** `npm run doctor` gained `segmind-key` (blocking when your default backend
  renders on Segmind, informational otherwise) and `render-assets`, which catches the one broken
  combination — `SEGMIND_UPLOAD_MODE=fal-storage` with no `FAL_KEY` — instead of letting it fail on
  the first upload of a render, and recognises the keyless `data-uri` setup as valid.

### Changed
- **The estimator is provider-aware, and says so when it doesn't know a price.** Seedance 2.5 on fal
  carries real rates ($0.2205/s at 480p, $0.473/s at 720p). Segmind does **not** publish a public
  per-second rate for either Seedance model or its Topaz upscale, so those rows are deliberately
  empty: the estimate comes back as unknown rather than borrowing a sibling backend's rate or
  guessing one. The UI shows an amber **"Price not set"** note and **warns without blocking** — the
  render still costs real money, the rate just isn't on file yet. A genuinely unknown *backend* still
  fails loudly, as before.
- **Home's backend picker chooses a model and a provider.** Models with more than one provider
  (Seedance 2.0 and 2.5) offer the choice; Kling shows honestly that it runs on fal only. Cast
  ceilings, aspect lists and per-model hints follow the selected pair, and switching pairs re-picks
  anything the new one can't carry — the fal 2.5 entry shows its real per-second rate, the Segmind
  entries say the rate isn't on file rather than inventing a figure.
- **Render backends are now named `<model>@<provider>`** (`kling-o3@fal`, `seedance-2.0@fal`), and a
  planned spec records that canonical id in `render_backend` whichever spelling you typed, as does
  each rendered job's `prompts.json` sidecar — so an old clip can still say which *model* made it.
  The old one-word `kling`/`seedance` names stay accepted forever — on the CLI, in `.env`, and in every spec
  or manifest already on disk — so nothing needs migrating. Planning is now told the *rendering
  model's own* caps (Seedance 2.0's 9 reference images instead of Kling's 7, its own 4–15s job
  window and its own aspect-ratio list) instead of one hardcoded set for every backend.
- **Cost estimates follow the rename.** A CLI-created run now records the canonical id in its
  `render.json`, so the web app prices `kling-o3@fal`/`seedance-2.0@fal` off the same rate rows as
  the old one-word names — including Kling's cheaper audio-off tier, which a literal name check
  would have quietly overcharged. A model/provider pair with no rate table (`kling-o3@segmind`)
  still fails loudly instead of guessing a price.
- **Seedance renders fail fast on an argument the chosen model does not accept** — an aspect ratio or
  resolution outside that model's list, more reference images than it takes, or a kind of reference
  it has no input for — instead of paying for a provider round trip to be told the same thing.
- **Starring more characters than the chosen model can carry is now rejected before any LLM spend.**
  Each model has its own cast ceiling (Kling 3.0 Omni 1, Seedance 2.0 2) because every starred
  character costs reference-image slots. Over-starring used to plan a full 8-agent spec that could
  only ever fail at the renderer; the engine now stops at the flag with a message naming the model,
  its limit and the characters you picked, and `POST /api/runs` refuses the same request before it
  queues anything. On Home, the **Starring** row states the cap ("up to 1 for Kling 3.0 Omni"),
  greys out the pills you have no room for, and switching model unstars whoever no longer fits and
  says so — the cap is now unhittable rather than explained after the fact.
- **Aspect ratios are per model.** The app now understands six numeric ratios — `16:9`, `9:16`,
  `1:1`, `4:3`, `3:4` and `21:9` — and each run may only pick from the ones its own model renders
  (Kling 3.0 Omni and Seedance 2.0 keep today's three). Home's **Aspect** control offers exactly the
  selected model's ratios and re-picks for you if a switch invalidates your choice. The stitch canvas
  shapes itself for all six, never upscaling past the source clips. `adaptive`/`auto` are deliberately
  not offered: the stitcher needs a deterministic ratio.

### Fixed
- **Finalize/upscale now uses the cut you selected**, not always the newest. In review, switching to
  an earlier cut and clicking Approve (with or without upscale) previously finalized/upscaled the
  latest take instead — the preview selection never reached the server. The previewed cut is now
  threaded into `POST /api/runs/:id/approve`, and the finalize points at that cut's master while the
  upscale runs Topaz on that cut's own render (omitting the cut still finalizes the latest, unchanged).

## 1.4.0 — 2026-07-11

### Added
- **Environments** — a reusable, purely descriptive setting (world, mood, look): create/edit an
  environment bible (`environments/<slug>.md` — a name heading plus prose, no images or voice) in the
  new **Environments** section of the Cast page, then set exactly one per idea from Home's **Set in**
  picker and the 8-agent engine anchors the plan's look to it (its world/style takes precedence over a
  starred character's own world notes). New engine flag: `--environment <name>` (an unknown environment
  fails before any LLM spend; the spec records its environment so revisions re-inject the same setting).
  `ENVIRONMENTS_DIR` is env-overridable and the web demo isolates it; a sample environment, **Neon
  City**, ships in the box.

## 1.3.0 — 2026-07-08

### Added
- **Graceful Seedance content-policy handling.** When a benign render trips ByteDance's output
  moderation (`content_policy_violation` / "Output video has sensitive content" — a common false
  positive), the run no longer dies with an opaque "No rendered clips found". The flag surfaces a
  clear, actionable message, `finishRender` names the failed job and its reason, and — per the
  no-extra-cost rule — it is **never auto-retried** (a resubmit is a fresh paid generation).
- **"Revise to pass content check"** — a content-policy render failure now offers a one-click revise
  in the web app's Attention banner that re-plans with benign rewording + Seedance prompt guidance
  (uses your LLM, **no render spend**), so the next render dodges the false positive. New endpoint
  `POST /runs/:id/revise-content-policy`.
- **Seedance 2.0 prompt guidance during planning** — for a *guaranteed* text-to-video render
  (Seedance, no cast, no reference images on disk), the planner writes director-style shot prose
  from the start (subject + one action → one camera move → a concrete sound cue; no keyword/tag
  lists), per [fal.ai's Seedance guide](https://fal.ai/learn/tools/how-to-use-seedance-2-0).
  Image-to-video (cast/reference) and Kling planning are unchanged.

### Fixed
- `runFal` now classifies a transient fal fetch race (retryable) separately from a content-policy
  flag (fail-fast) and a genuine bad-argument 422 — a momentary "timeout while fetching resource"
  no longer kills a render.

## 1.2.0 — 2026-07-07

### Added
- **Text-to-video mode** — an idea that calls for no reference image now renders from the prompt
  alone. `kling.elements` may be empty; the Casting agent attaches only references relevant to the
  idea (and none when nothing fits), and the Seedance/Kling renderers submit to the text-to-video
  endpoint with no image refs. Previously every spec was forced to carry ≥1 reference, so an
  unrelated idea pulled in whatever images happened to sit in `elements/references/`.
- **A bundled voice clip auto-registers as a staged voice** — drop `voices/<name>.mp3` and the
  character is recognized as a staged (un-minted) voice in both the engine and the Cast page, ready
  to mint. The sample cast member **Wren** now ships with a voice.

### Changed
- **Relicensed MIT → FSL-1.1-MIT** (Functional Source License — source-available; converts to MIT
  two years after each release).
- **The Claude CLI installs via Anthropic's official native script**, not npm, in the setup wizard.
- The bundled example (ocean-lighthouse) and test fixtures now star **Wren**
  (`elements/references/wren-01.png`); the old 6 MB `subject.png` was removed.
- **Get started needs only Node.js** — the browser wizard installs and validates everything else.

### Fixed
- **Homebrew-installed ffmpeg is now detected** — the web server's child PATH gains the standard
  system tool dirs (`/opt/homebrew/bin`, `~/.local/bin`, …), so a GUI/launchd-started server finds
  brew's ffmpeg for both the health check and the render stitch.
- The live planning view no longer misses a spec block on a very short plan or when a client
  connects mid-planning (spec blocks replay on SSE connect).

## 1.1.0 — 2026-07-07

### Changed
- **Renamed the project to Filmcrew Studio** (`filmcrew-studio`). The old `kling-video-agents`
  name predated Seedance support and implied a Kling-only, Kuaishou-affiliated tool; the project
  is backend-neutral (Kling 3.0 Omni **or** Seedance 2.0) and the 8-agent planning engine is the
  star. All brand strings (package name + CLI bin, README, web app title/wordmark/About, CLI
  banners, LICENSE) now read Filmcrew Studio; every Kling/Seedance **model/backend** reference
  (`--backend`, `FAL_KLING_ENDPOINT`, `RENDER_BACKEND`, the spec's `kling` field, `src/lib/fal-kling.js`)
  is unchanged. Repo moved to `github.com/mali90/filmcrew-studio` (GitHub redirects the old path).

### Added
- **Library page** — the run library is its own top-nav destination (`/library`): intent filters
  with live counts (All / Waiting on you / Complete), runs needing attention pinned above the rest
  with a one-line error hint on their cards, and per-card delete. Home keeps the create hero, the
  queue strip, and a read-only Recent row (4 newest) with a See-all link.
- **Character profiles** — first-class characters (Cast page): create/edit a subject bible
  (`profiles/<slug>.md`), link reference images (filename-prefix convention the engine already
  matches), and attach a minted voice — then optionally **star characters in an idea** and the
  8-agent engine builds the plan around exactly those profiles. New engine flag: `--cast "a,b"`
  (filters injected profiles; unknown names fail before any LLM spend; the spec records its cast
  so revisions re-inject the same characters). All cast paths (`PROFILES_DIR`,
  `ELEMENTS_REFERENCES_DIR`, `VOICES_DIR`) are env-overridable; the web demo isolates them.
- **Settings, not .env** — the Seedance render resolution (480p/720p/1080p, priced) is now a
  first-class control on the web app's Settings page; nothing in the normal flow requires
  hand-editing `.env`.
- **Web app** (`npm run web`): a localhost studio UI over the whole pipeline — first-run setup
  wizard, idea → live 8-agent planning view (agent rail + spec inspector), backend/aspect/duration
  controls, cost estimates on every paid button, per-job render monitor with live logs, review
  player with per-clip strip and take history, change requests that re-run the planning engine,
  scoped job re-renders with seam-cascade warnings, approve + optional Topaz upscale, cast
  management (references, voice minting), settings with live key validation and health checks.
  See `web/README.md`.
- `npm run revise` (`src/cli/revise.js`): revise an existing spec from director feedback — routed
  back through the owning agents (explicit `--owners` > block `--scope` > an LLM router) + QC.
- `npm run render-job` (`src/cli/render-job.js`): re-render ONE job as a new take, with seam
  chaining from a prior render (`--seam-from`) and per-take `--feedback` (Seedance director note).
- `--aspect` on `npm run engine` — plans for 16:9 / 9:16 / 1:1 and stamps it onto the spec.
- `--out-name` on `render`/`assemble` — name the `out/` master explicitly.
- `doctor --json` — machine-readable health checks (used by the web app).
- `RUNS_DIR` / `OUT_DIR` / `WORK_DIR` / `CACHE_DIR` env overrides for the working paths.

### Changed
- **Probes are multi-job-only.** A probe renders just the first job, so on a single-job plan it
  was the full render at the same price shown twice. The plan-ready screen now offers only
  **Full render** on single-job plans (the server refuses `mode: probe` with a 409), the `--probe`
  CLI flag errors on a single-job spec, and `engine --render --probe` downgrades to a full render
  with a warning when the plan comes out single-job.
- **The zero-spend demo is no longer a user-facing mode** — it never produced a real video, so
  `npm run web:demo` is gone. The mock server lives on as the dev/e2e harness
  (`web/server/dev/demo.js`, started automatically by the Playwright suite).
- **Kling renders on the o3 STANDARD endpoint by default** (~720p at $0.112/s with audio,
  $0.084/s without — ~20% under pro) — approve's optional Topaz upscale delivers the 1080p final.
  `FAL_KLING_ENDPOINT` restores the pro endpoint (native 1080p, $0.14/s). With this, Kling is now
  the cheaper backend per second.
- **Resolution pickers are gone from Settings** for both backends: renders are deliberately small
  (Kling ~720p, Seedance 480p) and full quality comes from the approve-time upscale.
  `SEEDANCE_RESOLUTION` remains as an advanced env override.
- **Masters keep their aspect.** The stitch canvas was a fixed 1080x1920 portrait (inherited from
  the original 9:16-shorts pipeline) — every 16:9 and 1:1 master was silently center-cropped into
  9:16. The canvas now takes the run's aspect shape at `VIDEO_SHORT_SIDE` scale (default 1080);
  setting BOTH `VIDEO_WIDTH`/`VIDEO_HEIGHT` remains a full explicit override. Existing runs are
  repairable for free: `npm run assemble -- --from runs/<id>/renders/<take>` re-stitches from the
  intact clips.
- **The Kling resolution setting is gone — it never did anything.** fal's Kling o3 endpoints
  accept no resolution parameter (verified against the live API schema); output is the model's
  native 1080p at a flat price. The Settings/wizard controls that pretended otherwise were
  removed and replaced with a truthful note. Seedance resolution (a real API knob) is unchanged.
- **Approve's upscale disables itself when the master is already ≥1080p** — assembly now stamps
  the delivered size (`masterShortSide` in render.json, `shortSide` on cut records), and the UI
  refuses to sell a paid no-op ("This video is already 1080p — there's nothing to upscale.").
- **Seedance defaults to 480p** (`SEEDANCE_RESOLUTION`, was 1080p). fal bills Seedance 2.0 by
  pixel-seconds, so native 1080p is ≈ $0.68/s — about twice Kling — while 480p is ≈ $0.14/s; the
  approve step's Topaz upscale still delivers a 1080p master. Set `SEEDANCE_RESOLUTION=1080p` to
  restore native rendering. Probes now use the **standard** endpoint at 480p — the mini/fast tiers
  are no longer used anywhere (they drift character fidelity). The web app's cost estimates are
  resolution-aware and reflect the configured `SEEDANCE_RESOLUTION`.
- **Specs now remember their backend.** The engine stamps `render_backend` into every spec it
  plans (and revisions preserve it), so a spec planned for Seedance renders on Seedance even when
  your `.env` default says Kling. An explicit `--backend` flag still wins.
- Revisions default their aspect context to the aspect **the spec was planned with** (previously
  the config default could contradict the spec mid-revision), and a typo'd `--scope` now errors
  instead of silently widening to a whole-spec revision.
- `render-job` merges its result into the take's `render.json` instead of clobbering it (a cascade
  renders several jobs into one take dir), and Kling re-renders warn loudly that per-render
  `--feedback` is ignored (route feedback through `revise` — Kling has no prompt budget for notes).
- **`out/` masters are never overwritten.** Repeat renders of the same title now get `-2`, `-3`, …
  suffixes (previously the newest silently clobbered the file). If you scripted around the old
  fixed name, read the `master` path from the render's JSON output instead.
- `--upscale` now Topaz-lifts **each sub-1080p clip before stitching** (previously the post-stitch
  upscale silently no-opped because assembly had already scaled the master). This makes the
  480p-render + upscale path real — and it is real per-clip spend; see `docs/COST.md`.

## Earlier
- Seedance 2.0 (fal.ai) render backend alongside Kling — `--backend kling|seedance`,
  spec `render_backend`, `RENDER_BACKEND` env; per-job prompts, prompt-pinned seam frames,
  lip-sync from minted voice clips, `--take` retake nonce. (2026-07-02)
- Complete automated test suite (node:test) + CI; fal.ai as the only render backend; AI-guided
  `npm run init` setup wizard.
