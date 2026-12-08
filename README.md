# Axiom walkthroughs

`record.mjs` records a captioned video of the Axiom app
([axiom.org/app](https://axiom.org/app)) running encoded
rules on scenarios. One YAML file describes one video: the rules to open, the
steps to take, the captions and the results each run must show. The recorder
drives headless Chromium, checks every result against the calculate API and
the result panel, and burns the captions into a band under the page with
ffmpeg.

A take fails, and no video counts, unless each run's calculate answer and the
result panel's headline (`<Rule Name> <True|False|value>`) both match the
scenario's expected values.

## Record a video

Renders run in GitHub Actions. Open **Actions → Record walkthroughs → Run
workflow**, give the scenario path (and an app origin if not production), and
download the `walkthrough-<run id>` artifact: the `.mp4`, one still per
caption under `frames/`, and `run-log.json`.

A successful rerender replaces the previous run log and the artifacts listed
in it after verifying their hashes. Each failed take saves its run log and
any artifacts it produced under `failed-take-*/`. A `--no-video` run against
a folder with a passing video saves its stills and log under `stills-*/`.
If the recorder reports `re-record: unsupported take layout`, choose a fresh
output folder; interrupted publications whose artifact ownership cannot be
verified leave the existing artifacts untouched.

A scenario kept elsewhere (a private one, say) renders from another
repository's workflow that checks this one out at a commit, runs `bun install`
in it, and runs its `record.mjs` on the scenario.

To check a scenario without recording, run it with `--check`. It validates
the file, fetches any companion tests, asks the app's compose API whether each
link narrows to its rule and whether each fact feeds it, and prints the facts
and expected values it would use. It needs no browser.

```bash
bun install
node record.mjs --scenario scenarios/reg-f-1006.yaml --check
```

## Write a scenario

```yaml
name: reg-f-1006            # the output file name
regression: true           # also record nightly, and on recorder PRs

rules:                      # each link opens one rule: compose=<file>#<rule>
  time_barred:
    file: us:regulations/12-cfr/1006/26
    rule: legal_action_prohibited
    period: "2027-01"       # optional: the month the run computes

captions:                   # at most two lines of 62 characters
  title: "12 CFR 1006.26(b): suing or threatening to sue over a time-barred debt"
  result: "The collector broke the rule (True)"

steps:
  - open: time_barred
    caption: title
  - tab: Run
  - set:                    # form label or input name: value
      Applicable Statute Of Limitations Has Expired: true
      Debt Collector Action Concerns Consumer: true
      Debt Collector Brings Or Threatens Legal Action To Collect Debt: true
  - run:
      expect: { legal_action_prohibited: true }
    caption: result
```

Steps, one action each:

| Step | Does |
| --- | --- |
| `open: <rule key>` | Loads the rule's page. The caption band is blank while it loads. |
| `tab: Graph \| Read \| Relationships \| Run` | Clicks a workspace tab. |
| `set: {fact: value}` | Sets facts on the Run form: `true`/`false`, a number, or an option label. |
| `set_case: <case name>` | Sets the facts of a case in the rule's companion `.test.yaml`. `skip_false: true` omits false and zero answers that match their catalog defaults, unless an earlier step on the open rule already set that fact. |
| `month: "YYYY-MM"` | Sets the Month field. |
| `run: {expect: {output: value}}` | Clicks Run scenario and checks the result. `expect` must name the open rule. |
| `run: {case: <case name>}` | Takes the expected values from a companion-test case; `outputs: [...]` checks more than the open rule. |
| `edit_inputs: true` | Clicks Edit inputs on the result panel. |
| `caption: <id>` | Shows a caption on its own. |
| `blank: true` | Clears the caption band. |
| `pause: <seconds>` | Waits. |

Any step can carry `caption: <id>` and `hold: <seconds>` (the wait after the
step). On `open` and `run` the caption shows once the page or result is on
screen — immediately after the first `open` finishes loading, and after
`video.settle` seconds (default 1.0) on later `open` and `run` steps — so the
viewer sees it first. On other steps it shows first, and the action follows
after `lead` seconds (default 0.9). On `set` and `set_case` the first field
scrolls into view before its caption shows.

To seed facts from companion tests, give the rule a tests source pinned to a
full 40-hex commit SHA, so the video can't drift with the tests:

```yaml
rules:
  frailty:
    file: us:regulations/42-cfr/435/554
    rule: medically_frail_or_special_medical_needs
    tests: { ref: <rulespec-us commit sha> }   # repo and path derive for us: ids
```

`video:` takes `width`, `height` (of the page; the band goes below it),
`band`, `font_size`, `line_gap`, `max_line`, `single_line_max`, `settle` and
`fps` (default 25: in takes on 2026-12-01 a 30 fps encode repeated every
sixth frame while the page moved, and a 25 fps encode repeated none;
`video.capture` in the run log records the screencast's frame gaps).

The caption band takes the site's look from its design tokens
(axiom.org's `packages/ui/src/styles/tokens.css`): paper text (`#faf9f6`) on an ink band
(`#1c1917`), with a 4 px accent rule (`#92400e`) along the band's top edge, in
Geist Sans SemiBold at 30 px. `video:` can change `band_color`, `text_color`
and `rule_color` (each `"#rrggbb"`), `rule_height` (0 drops the rule) and
`side_margin` (default 64 px). The font file comes from this repository's `geist`
dependency (`node_modules/geist/dist/fonts/geist-sans/Geist-SemiBold.ttf`,
so run `bun install` first); the `CAPTION_FONT` environment variable names
another. A missing font fails the take; there is no fallback face.

## What a take checks

- Before recording (and under `--check`): each caption line, measured in the
  caption font (ceiling advance width plus ascent-to-descent line height,
  requiring renderable TrueType `glyf`/`loca` or OpenType `CFF`/`CFF2` outline
  tables), fits the band with `video.side_margin` to spare at either side, and
  the font has a glyph for every character, so write captions with plain spaces
  and no invisible characters. Otherwise nothing is recorded. FFmpeg runs with
  an empty Fontconfig configuration so an unusable font fails instead of
  falling back to a system face. The run log keeps each line's width under
  `captionFont.lines`. The band must also hold two lines (at least two times
  `font_size`, plus `line_gap`) under the rule.
- Also before recording: each link's compose graph has the rule as its only own and
  terminal output (so the result panel headlines it), and every fact feeds the
  rule (matching canonical input names or registry presentation labels from
  `/api/axiom/runtime/root-inputs`).
- An unrecorded warm-up run per rule (using the rule's configured period or
  first scripted `month` step), so no cold compile shows on camera. Both
  warm-up and recorded pages fail on uncaught `pageerror` exceptions. A
  recorded run that takes longer than 6 seconds end-to-end (click through
  calculate response and rendered headline) fails the take.
- Runs wait for room under the calculate API's limit of 20 requests a minute
  (reserving 14 slots for the app's worst-case recovery path, and sharing
  request history across scenarios via `--rate-log`). Any HTTP 429 fails
  immediately on response headers.
- Each run: the adopted calculate answer (never a discarded chunk probe) and
  the fresh result headline both match, and the calculate response period
  matches the expected period.
- Every fact the run sent shows its sent value in the result panel: direct
  inputs of the open rule must appear in `Calculation overview` (missing rows
  fail the take), and transitive inputs must appear with their sent value in
  `Inputs to review` while their direct parent rule row in `Calculation
  overview` shows on screen. The result panel scrolls, as little as it can, so
  the headline and required overview rows (both label and value cells, checked
  horizontally and vertically, including painted `pointer-events: none`
  overlays) sit on screen uncovered before and when the result caption starts.
  A fact left at its default goes unsent, and the table may call it
  "Not reported" (axiom.org#438); the run log notes it under
  `runs[].table.notReported`, so set only facts the run sends.
- Before each run, every field the scenario set must still show its value. The
  run must send each answered fact as the form shows it (with no unexpected
  extra facts), and the engine's `applied` list must confirm it.
- Each control the recorder clicks or sets sits on screen with nothing drawn
  over it. The recorder scrolls a hidden one to the middle of the screen first,
  with a sine ease over 0.4 to 2 seconds (1.5 s for 1,000 px; `scrollMillis`
  in `lib.mjs`), so it reads as a scroll, not a jump, and moves evenly from
  frame to frame; nested scroll containers that still leave the control off
  screen fall back to `scrollIntoView`.
- Caption windows are half-open and bound to exact integer output frame indices
  (`between(n,first,last)` / `gte(n,first)` at `video.fps`), so no frame shows
  two captions, every caption window covers at least one output frame, and each
  still is extracted from an exact frame inside its window.
- The video is built from Chrome's screencast frames (a JPEG each time the
  page changes, stamped with when Chrome drew it) sampled at exact `video.fps`
  intervals, not Playwright's `recordVideo`, whose VP8 keyframes washed the
  page out for a frame or two every 5.12 seconds. Each scripted captioned
  action and each fact entry needs a painted frame that survives resampling;
  stalled screencasts and CDP ack/stop errors fail the take. A finished video
  whose page flashes for one or two frames (whole-frame, chroma-only, localized tile, or during smooth
  scrolling) fails the take (`findFlashes` in `lib.mjs`; `video.flashes` in
  the run log).

## Tests and schedule

`lib.test.ts` (vitest) checks the pure logic, that every scenario here is
valid and fits the band, and that the DOM anchors the recorder relies on
(`SOURCE_ANCHORS` in `lib.mjs`) are still in axiom.org's components. It reads
those from a checkout of axiom.org named by `AXIOM_APP` (default `./app`):

```bash
git clone --depth 1 https://github.com/TheAxiomFoundation/axiom.org app
bun run test
```

CI (`.github/workflows/test.yml`) runs the tests on pushes to `main`, pull
requests, manual dispatch, and a daily schedule against axiom.org's master.
`.github/workflows/record.yml` recursively discovers `regression: true` scenarios
under `scenarios/` and records them against production on recorder pull requests
and on a daily schedule
(best-effort under GitHub Actions scheduling), and records the single supplied
scenario path on manual dispatch. Failed takes upload diagnostics under
`failed-walkthrough-<run id>` rather than the passing `walkthrough-<run id>`
artifact name.

The recorder came from axiom.org#437, closed unmerged at 718453e1 when it
moved here.
