# Axiom walkthroughs

`record.mjs` records a captioned walkthrough of the Axiom app running encoded
rules. One explicitly named YAML file specifies the rules to open, the actions,
captions and expected results. A canonical passing video take exists only after
scenario preflight, fact identity, calculation, display, capture and artifact
verification have succeeded.

## CLI

Use Node 22–24 with the locked dependencies installed. Recording video requires
Playwright Chromium, FFmpeg and FFprobe.

```sh
node record.mjs --scenario path/to/example.yaml --out out/example-take-1
node record.mjs --scenario path/to/example.yaml --out out/example-check --check
node record.mjs --scenario path/to/example.yaml --out out/example-stills --no-video
```

- `--scenario` is required; the recorder does not discover scenarios.
- `--out` defaults to `out`. Use a fresh path for every invocation.
- `--base` overrides the scenario's app origin (default `https://axiom.org`).
- `--rate-log` (or `WALKTHROUGH_RATE_LOG`) shares calculate request timestamps
  across invocations to respect the API's rate limit.
- `--check` validates the scenario, font, companion tests and compose graph
  without opening a browser. It writes `check-log.json` on success.
- `--no-video` drives and verifies the steps and saves caption stills without
  encoding video. It writes `stills-log.json` on success.

## Fresh takes

The output directory must not exist, even if empty, incomplete or a symlink.
The recorder claims it by exclusive directory creation before preflight or
recording. An occupied destination is refused without modification; competing
invocations cannot both claim it. Choose a new path rather than re-recording in
place. There is no automatic recovery or restoration.

A successful video take contains the scenario-named `.mp4`, one PNG still per
caption under `frames/`, and `run-log.json`. Browser and capture teardown,
encoding, checks and raw-frame cleanup finish before publication. The recorder
constructs and verifies an artifact manifest, including the expected stills and
SHA-256 hashes, then atomically installs the completed `run-log.json` without
overwriting. This is the single publication point. Failed or interrupted takes
may leave partial artifacts and `failed-run-log.json`, but are not passing
videos. Check-only and still-only logs never qualify as passing videos.
`isPassingVideoTake` in `take.mjs` verifies the canonical log, mode, expected
artifacts and current hashes. Hashes detect artifact changes; they are not a
signature or independent proof of provenance.

## Scenario format

This is a synthetic example; replace its IDs and values with those of the
intended app graph. The neutral test fixtures are `test/fixtures/example.yaml`
and `test/fixtures/example.test.yaml`.

```yaml
name: example
rules:
  r:
    file: us:example
    rule: example_rule
    period: "2027-01"    # optional
captions:
  title: Open the example rule
  result: The example rule returns True
steps:
  - open: r
    caption: title
  - tab: Run
  - set: { example_fact: true }
  - run:
      expect: { example_rule: true }
    caption: result
```

Each step has one action:

| Action | Meaning |
| --- | --- |
| `open: <rule key>` | Open the focused rule. |
| `tab: Graph \| Read \| Relationships \| Run` | Click a workspace tab. |
| `set: {fact: value}` | Set a boolean, number or option label by input name or form label. |
| `set_case: <case name>` | Set feeding inputs from a companion case. `skip_false: true` skips only untouched false/zero answers matching settled catalog defaults. |
| `month: "YYYY-MM"` | Set the calculation month. |
| `run: {expect: {output: value}}` | Run and verify the named outputs, including the open rule. |
| `run: {case: <case name>}` | Verify outputs from a companion case; `outputs: [...]` selects outputs. |
| `edit_inputs: true` | Return to fact entry. |
| `caption: <id>` | Show a caption without another action. |
| `blank: true` | Clear the caption band. |
| `pause: <seconds>` | Wait. |

Steps can specify a caption and `hold` (seconds). On `open` and `run`, the
caption follows the loaded page or result; for other actions it precedes the
action by `lead` (default 0.9 seconds). For `set` and `set_case`, the first
field scrolls into view before its caption. Local companion files are contained
within the permitted scenario directory; specify `tests: {local: example.test.yaml}`
on the rule. Remote companion files require a repository, safe path and full
40-hex commit SHA (repository and path can derive from a `us:` file ID).

`video:` supports `width`, `height`, `band`, `font_size`, `line_gap`, `max_line`,
`single_line_max`, `settle`, `fps` (default 25), `band_color`, `text_color`,
`rule_color`, `rule_height` and `side_margin`. The caption font is Geist SemiBold
from the dependencies, or the file named by `CAPTION_FONT`. Missing fonts,
missing glyphs and captions that do not fit are errors.

## Verification and limits

- The compose graph must focus on the requested rule. Its feeding input IDs,
  including transitive dependencies, use `file#name` (for example,
  `us:example#example_fact`). RuleSpec companion input keys and package graph IDs
  use `file#input.name` (for example, `us:example#input.example_fact`). The spellings
  match when the module and local symbol agree, unless the key is a graph rule's
  ID. Preflight rejects a graph that lists a feeding input's ID twice in
  `inputs`, lists both spellings of one input, gives feeding inputs from
  different modules the same name, or gives two feeding inputs the same
  normalized control name.
- A qualified companion input key that shares a feeding input's name must
  identify that input; otherwise preflight fails. Preflight also refuses a
  malformed key in the open rule's own module: one whose part after `#` is
  empty, contains another `#`, or, after at most one `input.` prefix, is not a
  plain name (ASCII letters, digits and underscores, not starting with a digit).
  Other companion input keys, such as the inputs of sibling rules in the same
  module, are dropped, and `set_case` notes how many. Unqualified compatibility
  keys must identify a single graph input.
- Companion cases must give the open rule's expected result by its qualified ID
  (`us:example#example_rule`). Additional `outputs` selections can use a
  qualified ID or a bare name that matches exactly one case output key. Cases
  with the same output name qualified by different modules fail preflight in
  either key order. When present, a companion `period` must be a `YYYY-MM` string
  in 1900–2199; an empty (null) `period` is refused.
- The API reports results by bare rule name, so the recorder checks every run
  output, from `expect` or a case, by that name. Each name must belong to exactly
  one graph rule, the scenario's `rule` name must belong to the open rule's ID,
  and two case outputs cannot map to the same name.
- Each run must send exactly the answered inputs, with their verified control
  values. Both the adopted primary and overflow calculations must agree with the
  graph's qualified identities and the engine's applied list. The expected
  output and period must match the adopted response (not a discarded probe),
  and the fresh displayed headline must agree. Sent facts must be visible with
  matching values in the appropriate result rows.
- Controls and required result cells must be visible and unobscured. The
  recorder checks captions against font metrics, and caption windows and still
  positions against the integer output frame timeline.
- Chrome screencast frames use paint timestamps, not arrival times. Every
  captioned action and fact entry needs a fresh painted frame that survives
  constant-frame-rate sampling. Capture failures, stalls, timestamp errors and
  teardown errors fail the take. The recorder checks the encoded page for
  thresholded one- and two-frame flashes, including localized and chroma-only
  changes. This is not a guarantee of no flashes: changes below the thresholds
  or outside those checked durations can escape detection.
