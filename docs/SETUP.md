# Manual setup & everyday use

The fastest way to set up is `npm run init` (see the [README](../README.md)) — it detects your
system, guides account/key setup, validates keys live, and writes `.env` for you. This document is
the **manual walkthrough** for people who prefer to do it by hand, or who need to troubleshoot.

Provider/key specifics live in [PROVIDERS.md](PROVIDERS.md); limits and cost in [COST.md](COST.md).

> This guide assumes you have never opened a terminal before.
>
> **Open a terminal:** macOS — Applications → Utilities → **Terminal** (or Cmd-Space, type `Terminal`).
> Windows — Start → type **PowerShell** → Enter. To run a command, paste it and press Return/Enter.

---

## Step 1 — Install the prerequisites

### 1a. Node.js (version 20 or newer; **22+** if you'll use GitHub Copilot)

Installing Node also installs **npm**.

- **macOS:** download the **LTS** `.pkg` from https://nodejs.org/en/download and run it
  (Continue → Agree → Install). *(Homebrew users: `brew install node`.)*
- **Windows:** download the **LTS** `.msi` and click through, keeping "Add to PATH".
  *(Or PowerShell: `winget install OpenJS.NodeJS.LTS`.)*

Check (reopen the terminal first if you just installed):
```
node -v
npm -v
```
✅ Each prints a version; `node -v` is **v20+** (v22+ for Copilot).

### 1b. ffmpeg (includes ffprobe)

- **macOS (Homebrew):** if you don't have Homebrew, run
  `/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"`,
  then `brew install ffmpeg`.
  *(No Homebrew? Download a static build via https://ffmpeg.org/download.html — e.g.
  https://evermeet.cx/ffmpeg/ — and put `ffmpeg`/`ffprobe` on your PATH, e.g. `/usr/local/bin`.)*
- **Windows (winget):** `winget install -e --id Gyan.FFmpeg`, then **close and reopen** PowerShell.
  *(No winget? Get "ffmpeg-release-full" from https://www.gyan.dev/ffmpeg/builds/, unzip, add its
  `bin` folder to your PATH.)*

**Minimum version: ffmpeg 4.3.** Anything you install today is far newer — the one to watch is an
older Linux machine, which can be stuck on 4.2 for years. Below 4.3 videos still render, but ffmpeg
lacks the crossfade the [seamless stitcher](STITCHING.md) uses, so a long shot joins with a **hard
cut at every seam**. `npm run doctor` warns you if yours is too old. The app never installs or
upgrades ffmpeg itself — you run the upgrade: `brew upgrade ffmpeg` (macOS),
`winget upgrade -e --id Gyan.FFmpeg` (Windows), or your package manager (Linux).

Check (in a **new** terminal):
```
ffmpeg -version
ffprobe -version
```
✅ Both print version info, and ffmpeg's first line reads **4.3 or newer**. "command not found" /
"not recognized" → reopen the terminal (PATH hasn't updated yet).

---

## Step 2 — Get the project

- **Download ZIP:** on the project's GitHub page click green **Code → Download ZIP**, then unzip
  (macOS: double-click; Windows: right-click → Extract All). Move the folder somewhere easy, like
  Documents.
- **git:** `git clone https://github.com/mali90/filmcrew-studio.git`

**Open a terminal inside that folder** (the step most beginners miss):
- **macOS:** type `cd ` (with a space), drag the project folder from Finder into the Terminal window,
  press Return. *(Or right-click the folder → Services → New Terminal at Folder, if enabled.)*
- **Windows:** open the folder in File Explorer, click the address bar, type `powershell`, Enter.
  *(Or right-click inside the folder → Open in Terminal.)*

✅ `ls` (macOS) / `dir` (Windows) lists `package.json`, `config.js`, `.env.example`, and folders like
`elements` and `examples`. Keep this terminal open.

---

## Step 3 — Install dependencies

```
npm install
```
Downloads the one helper library (`dotenv`). ✅ Finishes with no red `ERR!` lines and a `node_modules`
folder appears. (Yellow `warn` notes are harmless.) When it finishes it prints a reminder to run
`npm run init`.

---

## Step 4 — Keys and settings (`.env`)

The tool reads your keys and choices from a text file named `.env`. The easiest path is
**`npm run init`**, which writes it for you. To do it by hand:

1. Copy the template: `cp .env.example .env` (Windows: `Copy-Item .env.example .env`).
2. Open it: macOS `open -e .env` (TextEdit; Format → Make Plain Text) · Windows `notepad .env` ·
   or `code .env`.
3. Fill in your keys — see **[PROVIDERS.md](PROVIDERS.md)** for exactly which accounts to create, the
   key URLs, and every `.env` line (render backend, LLM provider, voices, optional overrides).
   Remember: value right after `=`, no spaces, no quotes, no `<placeholder>` brackets, no trailing
   spaces. **Save** the file.

> **Want the cheapest setup?** Three lines decide most of your bill — the planner, the render
> provider and who upscales. The recipe (with the exact `.env` lines) is
> [The lowest-cost setup](PROVIDERS.md#the-lowest-cost-setup-segmind-renders-fal-upscales); why each
> leg is the cheap one is [in COST.md](COST.md#the-lowest-cost-setup-priced).

---

## Step 5 — Health check

```
npm run doctor
```
Checks Node, ffmpeg/ffprobe, your `.env` keys, and your chosen provider. ✅ Every line passes. ❌ A
failing line names exactly what's missing — fix it and re-run. See [Troubleshooting](#troubleshooting).

---

## Step 6 — Make your first video

The bundled example ships with its reference image at `elements/references/wren-01.png` (the sample
cast member Wren, an old lighthouse keeper) — nothing to add.

**Render the example:** the bundled example plans as a single ~13s job, so it renders whole — at the
economical default resolution this doubles as the cheap way to confirm keys/credits. (`--` separates
npm's options from the tool's — always include it.)
```
npm run render -- --spec examples/ocean-lighthouse/spec.json
```
✅ Writes `out/ocean-lighthouse.mp4`. Open the project folder in Finder/File Explorer → `out/` →
double-click the `.mp4`. 🎬

**Your own idea, start to finish** (plans *and* renders):
```
npm run engine -- --brief "a lighthouse keeper watches a storm roll in over the ocean at dusk" --render
```
Replace the quoted text with your idea. `--render` actually makes the video. On a long video that
plans into several render jobs, add `--probe` to render only the first job as a cheap test (a short
single-job video has no probe — it renders whole either way).

---

## Everyday use

All commands run from a terminal inside the project folder. Note the **double dash** `--` before flags.

**Plan + render from one line:**
```
npm run engine -- --brief "your idea here" --render
```
- `--brief "text"` (or `--brief-file path.txt`) — your idea.
- `--render` — actually generate (omit to only write the plan/spec).
- `--probe` — multi-job plans only: render just the first job, no stitch (a single-job plan
  renders fully, with a warning that `--probe` was ignored).
- `--upscale` — also upscale (extra cost).
- `--out runs/NAME` — where working files go.
- `--duration N` — target length in seconds.

**Render an existing plan:** `npm run render -- --spec runs/<id>/spec.json`
*(also accepts `--upscale`, and — on multi-job specs — `--probe`).*

**Voiced video on fal (consistent character + voice):**
```
npm run mint-voice -- <name> path/to/<name>_reference.wav        # once per character
npm run engine -- --brief "your idea featuring <name>" --render
```
See [PROVIDERS.md](PROVIDERS.md#character-voices) and
[../voices/README.md](../voices/README.md).

**Finish a prior run without re-rendering (no cost):**
```
npm run assemble -- --from runs/<run-id>
```
Stitches already-generated clips into `out/<title>.mp4` — the main use is promoting a `--probe` take
you liked (a probe prints the exact `--from` path). Add `--upscale` for higher quality (that step does
cost — and `UPSCALE_ENABLED=true` in your `.env` adds it, unasked, to everything you finish from a
terminal, so this stitch costs then too). A probe renders only the first of a plan's several jobs, so the stitched
result covers just that first job.

**Upscale a finished video:**
```
npm run upscale -- --in out/ocean-lighthouse.mp4
```
optional `--provider fal|segmind|auto`. This standalone command has no render to follow, so `auto`
here picks fal whenever a fal key is set, Segmind otherwise — which is also the cheaper Topaz in
every case this repo prices ([COST.md](COST.md#the-lowest-cost-setup-priced)). Only the
render/assemble/approve flows know which provider rendered a clip, and there `auto` follows it —
after a Segmind render that is Segmind's flat per-second rate, so set `UPSCALE_PROVIDER=fal` if you
want those flows on fal's tiered one. `--factor <1-4>` (auto-picks to reach ~1080p when
omitted) and `--model Proteus` are **fal-only**; Segmind's Topaz takes a target resolution instead (`UPSCALE_TARGET_RESOLUTION`,
default `1080p`) and keeps the source frame rate.

> You can also run `node src/cli/engine.js …` directly instead of `npm run …`.

---

## Add your own characters / look (Elements & profiles)

### Cast Creator

Select **Open Cast** on the welcome screen or use **Cast** in Studio. Choose
**New character**. You can use your own images, write a profile and save a character
before configuring a provider. **Open Settings** lets you add keys. Saving an image key
on a fresh install leaves the video planner choice open. **Create** takes you back
to video setup if you have not finished it.

For a character from words, add a description, pick an art style and image model, then review the quote and generate looks. Pick a look and add matching views. Review or edit the character's profile before saving. **Draft profile** makes one text-only request through your configured planner. You can write the profile yourself or save the local template. **Create a blank character** on the Describe step opens the manual editor. [Image models and defaults](PROVIDERS.md#cast-image-models) · [Costs](COST.md#cast-creator)

To start with your own picture, choose **Use my own image** and confirm that you have consent to use it. The creator accepts PNG, JPEG and WebP with a short side of at least 512 px and a file size of up to 20 MiB. Local FFmpeg prepares a copy when a wide or tall hero needs a centered square crop or when transparency needs a flat background. The original stays in history alongside the prepared copy. You can also upload directly into an individual view slot. Choose **Match my image** and **Use my image as the look** to keep the input style. Uploads and selections work without an image key. **Make a clean front view**, **Restyle**, and generating views each send paid requests only after you place an order. A paid edit or generated view can send the chosen input image to the provider. [Image transfer settings](PROVIDERS.md#cast-image-models)

Open a saved character and choose **Generate** to add views. Choose which existing reference is the drawing source. Existing images, their order, the profile, and the voice are preserved when new views are appended. For a character with no references, **Generate a look** opens a shorter flow with the profile notes available for the brief. A character can have up to seven references, including the hero. Use **Studio history** to inspect old batches, open full-size images or add an unused image locally if there is room. Character deletion requires confirmation of the current history and separate confirmation if recoverable requests would be discarded.

A draft with image or profile work can be reopened under **In progress**. To reopen an extension, return to the character's **Generate** page. **Check again** uses a saved request receipt to fetch an existing result without ordering another image. A request with an unknown outcome and no receipt can still appear on the provider bill. Check the provider's dashboard before placing a fresh order. **Cancel** stops pending work where possible, and a request already in flight or accepted can still incur a charge.

### Cast Creator from a terminal

These commands use the same drafts and saved characters as Studio. Use the draft ID printed by `new` in the following commands.

```bash
npm run cast-draft -- new --name "Keeper" --description "A retired lighthouse keeper"
npm run cast-draft -- show --draft <draft-id>
npm run cast-images -- --draft <draft-id> --looks --count 1
npm run cast-images -- --draft <draft-id> --views three-quarter,profile,full-body --hero <image-id>
npm run cast-profile -- --draft <draft-id>
npm run cast-draft -- commit --draft <draft-id> --hero <image-id> --views <comma-separated-image-ids>
```

Replace the angle-bracket placeholders with IDs from the command output. `cast-draft` supports `list` and `discard` as well. The image and profile commands can incur provider charges. The standalone image CLI leaves its estimate unknown and records a billed amount when one is available. Use `npm run cast-images -- --draft <draft-id> --retrieve` to recover accepted images with receipts. [Costs](COST.md)

The profile command sends one text request. If the connection drops or the gateway fails, check your provider's usage before trying again. Each successful run writes a new `profile/draft-N.md`. A nonblank `profile/edited.md` takes priority at save, so the terminal command stops before purchase when that edit exists. To replace it, draft the profile from Studio or move the edit somewhere safe before running the command. Wait for an active Studio profile job to finish before changing the style from the terminal.

### Cast storage

By default, `elements/studio/` holds drafts, source images, job receipts, and character history. It is Git-ignored and outside the render inventory. Saving copies selected pictures to `elements/references/` and creates a profile in `profiles/` for a new character. Keep the Studio directory with your character backups. `CAST_STUDIO_DIR`, `ELEMENTS_REFERENCES_DIR`, and `PROFILES_DIR` can point at different directories. Restart Studio after changing a storage path so the server and its child processes point at the same locations. Keep a custom Studio directory out of version control.

Cast operations use hard links for exclusive file placement. Use a filesystem with hard-link support for the Studio, references, and profiles, such as APFS, ext4, or NTFS. FAT/exFAT and some network mounts refuse these writes. Keep the existing draft files and receipts if a write fails.

For a lock error, wait and retry first. The error identifies the lock directory and reports its owner when available. A missing or unreadable `owner.json` can mean a writer is starting. If the error persists, stop Studio and verify that all relevant cast commands and workers have exited. Only then remove the exact stale lock directory named in the error, such as `drafts/<id>/.writer.lock` or `characters/.saves.lock`, and retry. Keep the surrounding draft, character data, and receipts.

### Manual references and profiles

For a manually managed cast, put PNG, JPEG or WebP files in `elements/references/` and a character's Markdown profile in `profiles/<slug>.md`. In Studio, assign library images from the Character page. Star the character on Home, or pass `--cast <names>` at the terminal, so the planner includes their references within the render backend's limits. The plan's elements determine the references sent for a render. Optional opening and closing frames go in `elements/first-frame/` and `elements/last-frame/`. [Bundled Wren profile](../profiles/wren.md)

**Environments** — a reusable *setting* (world, mood, look) is a short, purely descriptive Markdown
file in `environments/` (`environments/<slug>.md`): a `# Name` heading followed by prose (mood, time,
weather, light, palette — no images, no voice). One environment is picked per idea, so it is reusable
across videos and orthogonal to your characters. Select it on Home's **Set in** picker or pass
`--environment <slug>` on the CLI, and the engine injects it into the plan to steer every shot's look
(put the people in Cast). Copy the bundled `environments/neon-city.md` to start.

> Common defaults (resolution, aspect, audio…) are the **Optional overrides** in `.env` — see
> [PROVIDERS.md](PROVIDERS.md#optional-overrides-env). The full list lives in `config.js`.

---

## Troubleshooting

**Studio returns 403** — open it at `http://127.0.0.1:5177` or `http://localhost:5177`, using your configured port. The server binds to IPv4 loopback and requires a loopback host for reads and writes. It also refuses state-changing requests marked as cross-origin by the browser. Send API calls from Studio's origin or use a local CLI.

**"command not found" / "is not recognized"** (node, npm, ffmpeg, or a CLI) — not installed, or the
terminal hasn't noticed it yet. Finish the relevant install (or `npm install -g …`), then **close and
reopen** the terminal. Re-check with `node -v`, `ffmpeg -version`.

**`npm run doctor` reports failures** — read the line; it names the problem (a blank key, a provider
picked without its key/CLI login, ffmpeg off PATH). Fix that item and re-run.

**`npm run doctor` fails `render-assets` on a Segmind setup** — `SEGMIND_UPLOAD_MODE=fal-storage`
uploads your reference images to fal's CDN for Segmind to download, so it needs a `FAL_KEY`. Either
set one, or set `SEGMIND_UPLOAD_MODE=data-uri` to send the references inline and keep the install
fal-free. (Caught here on purpose: otherwise it fails on the first upload of your first render.)

**`.env` not filled in** — make sure you created `.env` (not just `.env.example`), values have no
spaces around `=`, no quotes, no `<...>` brackets, no trailing spaces, and you **saved**.

**The example won't render / "no reference image"** — restore a PNG to
`elements/references/wren-01.png`.

**Copilot won't work** — it's CLI-only: `LLM_TRANSPORT=cli`, active subscription, installed with
Node 22+, logged in via `copilot` → `/login` (or a PAT with "Copilot Requests").

**It cost more than expected** — you ran a full render (or `--upscale`). While experimenting with
long multi-job videos, use `--probe` (first job only) and finish a liked probe for free with
`npm run assemble` — free unless `UPSCALE_ENABLED=true` is in your `.env` (the init wizard writes it
when you answer yes to the upscale question, or when you accept an AI-suggested preset that says
upscale=yes — including under `npm run init -- --yes --brief "…"`, which accepts the suggestion
without asking you anything), which adds the paid Topaz pass, unasked, to everything
you finish from a terminal — renders and stitches alike — so that stitch costs then too. See
[COST.md](COST.md). Cheaper by construction:
[the lowest-cost setup](PROVIDERS.md#the-lowest-cost-setup-segmind-renders-fal-upscales).

---

## How it works (for the curious)

The **engine** is 8 small AI "agents," each filling in one block of the movie plan ("spec"):

| # | Agent | What it decides |
|---|-------|-----------------|
| 0 | Showrunner / Concept | The overall idea and tone |
| 1 | Storyboard Writer | The sequence of beats/scenes |
| 2 | Scene Director | What happens in each scene |
| 3 | Cinematographer | Camera angles, movement, framing |
| 4 | Casting / Elements | Which subjects and reference images to use |
| 5 | Sound / Voice | Audio and any spoken lines |
| 6 | Job Planner | Splits the work into render jobs within the model's limits |
| 7 | Continuity / QC | Checks everything is consistent and valid |

A **QC** step re-runs any agent whose block fails validation, so the plan is sound before a single
(paid) frame is rendered.

**Config vs. spec:** `config.js` holds your *defaults* (resolution, aspect…) for every project; the
**spec** is the *plan for one specific video* (JSON written by the engine, or a file like
`examples/ocean-lighthouse/spec.json`).


## Config vs. spec — two kinds of settings

- **`config.js`** — your *defaults* (aspect ratio, budgets, endpoints) that apply to every project,
  each overridable per-key in `.env`.
- the **spec** — the *plan for one specific video*, written by the engine (or read from a file like
  `examples/ocean-lighthouse/spec.json`). It's just a JSON file describing the shots.
