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
| `set_case: <case name>` | Sets the facts of a case in the rule's companion `.test.yaml`. `skip_false: true` leaves false and zero answers at their defaults. |
| `month: "YYYY-MM"` | Sets the Month field. |
| `run: {expect: {output: value}}` | Clicks Run scenario and checks the result. `expect` must name the open rule. |
| `run: {case: <case name>}` | Takes the expected values from a companion-test case; `outputs: [...]` checks more than the open rule. |
| `edit_inputs: true` | Clicks Edit inputs on the result panel. |
| `caption: <id>` | Shows a caption on its own. |
| `blank: true` | Clears the caption band. |
| `pause: <seconds>` | Waits. |

Any step can carry `caption: <id>` and `hold: <seconds>` (the wait after the
step). On `open` and `run` the caption shows once the page or result is on
screen, after `video.settle` seconds (default 1.0), so the viewer sees it
first. On other steps it shows first, and the action follows after `lead`
seconds (default 0.9). On `set` and `set_case` the first field scrolls into
view before its caption shows.

To seed facts from companion tests, give the rule a tests source pinned to a
commit, so the video can't drift with the tests:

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
  caption font, fits the band with `video.side_margin` to spare at either
  side, and the font has a glyph for every character, so write captions with
  plain spaces and no invisible characters. Otherwise nothing is recorded. The
  run log keeps each line's width under `captionFont.lines`. The band must
  also hold two lines (two times `font_size`, plus `line_gap`) under the rule.
- Also before recording: each link's compose graph has the rule as its only own and
  terminal output (so the result panel headlines it), and every fact feeds the
  rule.
- An unrecorded warm-up run per rule, so no cold compile shows on camera. A
  recorded calculation slower than 6 seconds fails the take.
- Runs wait for room under the calculate API's limit of 20 requests a minute.
- Each run: the calculate answer and the result headline both match.
- Each fact the run sent shows the value sent in the result table, and the
  result panel scrolls, as little as it can, so those rows show with the
  headline, with nothing drawn over them, before the result caption. A take
  whose rows can't show with the headline fails; raise `video.height`. Two
  rows with a sent fact's label fail it too. A fact left at its default goes
  unsent, and the table may call it "Not reported" (axiom.org#438); the run
  log notes it under `runs[].table.notReported`, so set only facts the run
  sends. A fact deeper than the rule's own inputs has no row
  (`runs[].table.missing`).
- Before each run, every field the scenario set must still show its value. The
  run must send each answered fact as the form shows it, and the engine must
  apply it.
- Each control the recorder clicks or sets sits on screen with nothing drawn
  over it. The recorder scrolls a hidden one to the middle of the screen first,
  with a sine ease over 0.4 to 2 seconds (1.5 s for 1,000 px; `scrollMillis`
  in `lib.mjs`), so it reads as a scroll, not a jump, and moves evenly from
  frame to frame.
- Caption windows are half-open (`gte(t,from)*lt(t,to)`), so no frame shows
  two captions.
- The video is built from Chrome's screencast frames (a JPEG each time the
  page changes, stamped with when Chrome drew it), not Playwright's
  `recordVideo`, whose VP8 keyframes washed the page out for a frame or two
  every 5.12 seconds. A finished video whose page flashes for one or two
  frames and then returns to what it showed before fails the take
  (`findFlashes` in `lib.mjs`; `video.flashes` in the run log).

## Tests and schedule

`lib.test.ts` (vitest) checks the pure logic, that every scenario here is
valid and fits the band, and that the DOM anchors the recorder relies on
(`SOURCE_ANCHORS` in `lib.mjs`) are still in axiom.org's components. It reads
those from a checkout of axiom.org named by `AXIOM_APP` (default `./app`):

```bash
git clone --depth 1 https://github.com/TheAxiomFoundation/axiom.org app
bun run test
```

CI (`.github/workflows/test.yml`) runs the tests on every push and pull
request and nightly against axiom.org's master, and `record.yml` records every
`regression: true` scenario against production on recorder pull requests and
nightly. So an app change that breaks a recording fails here within a day.

The recorder came from axiom.org#437, closed unmerged at 718453e1 when it
moved here.
