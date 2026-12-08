// Helpers for the walkthrough recorder (record.mjs): scenario checks,
// test-case seeding, caption layout and timing, and result checks.

import fs from "node:fs";
import path from "node:path";

export const DEFAULTS = Object.freeze({
  base: "https://axiom.org",
  width: 1280,
  height: 720,
  band: 110,
  fontSize: 30,
  lineGap: 10,
  // A caption up to singleLineMax characters stays on one line; a longer one
  // splits into two lines of at most maxLine characters each.
  singleLineMax: 56,
  maxLine: 62,
  // The caption band's look, from the site's design tokens (axiom.org's
  // packages/ui/src/styles/tokens.css): paper text (--color-paper) on an ink
  // band (--color-ink), with an accent rule (--color-accent) along the band's
  // top edge, in Geist Sans (--f-body in tokens.css; the site's
  // src/app/layout.tsx loads it) at SemiBold.
  // The font file comes from this repository's geist dependency, relative to
  // the repository root; the CAPTION_FONT environment variable names another.
  captionFont: "node_modules/geist/dist/fonts/geist-sans/Geist-SemiBold.ttf",
  bandColor: "#1c1917",
  textColor: "#faf9f6",
  ruleColor: "#92400e",
  ruleHeight: 4,
  // Each caption line, measured in the caption font, must leave at least this
  // much room at either side of the video.
  sideMargin: 64,
  // A caption that describes something on screen (a loaded page, a result)
  // waits this long after it appears, so the viewer sees it first.
  settle: 1.0,
  // Frames a second in the video. In takes on 2026-12-01 a 30 fps encode
  // repeated every sixth frame while the page moved (a hitch every 0.2 s)
  // and a 25 fps encode repeated none. video.capture in the run log records
  // the screencast's frame intervals, to check this against.
  fps: 25,
  // Default holds, in seconds, after each kind of step.
  openHold: 4.6,
  runHold: 4.8,
  captionHold: 1.0,
  // Pause between a caption shown before an action and the action itself.
  lead: 0.9,
  // A recorded calculation slower than this fails the take: a cold compile
  // on camera means the warm-up missed it.
  maxCalculateSeconds: 6,
  // POST /api/axiom/runtime/calculate allows 20 requests a minute per IP.
  // Worst-case recovery sends 1 initial + up to 9 probes + 1 combined retry +
  // 1 outputs-only fallback + 1 root-only coverage fallback + 1 overflow = 14.
  rateMax: 20,
  rateWindowSeconds: 60,
  rateReserve: 14,
});

// The DOM the recorder drives. Each anchor's file is a path in the axiom.org
// repository. lib.test.ts checks that each anchor still appears in the
// component it comes from, against a checkout of axiom.org's master (CI runs it
// on PRs, pushes to main, and a daily schedule), so an app change that would
// break a recording shows up there.
export const SELECTORS = Object.freeze({
  workspaceViews: 'nav[aria-label="Workspace views"]',
  opening: ".workspace-opening",
  runSection: "section.workspace-run",
  runButton: "Run scenario",
  running: "Running…",
  editInputs: "Edit inputs",
  resultsSheet: 'section.results-sheet[role="status"]',
  resultSummary: "h3.result-summary",
  periodInput: "#run-period-input",
  resultRows: "section.result-overview tbody tr",
  resultRowLabel: 'th[scope="row"] > span',
  resultRowValue: "td.result-calculation-value",
  resultInputsReview: 'details.result-input-review section[aria-label="Inputs to review"] .result-input',
  resultInputLabel: "span",
  resultInputValue: "strong",
  inputSearch: 'input[aria-label="Find inputs across all entities"]',
});

export const SOURCE_ANCHORS = Object.freeze([
  { file: "src/components/axiom/graph-viewer/rule-workspace.tsx", text: 'aria-label="Workspace views"', why: "workspace tabs" },
  { file: "src/components/axiom/graph-viewer/rule-workspace.tsx", text: '<section className="workspace-run"', why: "Run tab section" },
  { file: "src/components/axiom/graph-viewer/rule-workspace.tsx", text: '["run", "Run", Play]', why: "Run tab button" },
  { file: "src/components/axiom/graph-viewer/viewer-app.tsx", text: '"Running…" : "Run scenario"', why: "Run scenario button" },
  { file: "src/components/axiom/graph-viewer/viewer-app.tsx", text: '<div className="workspace-opening">', why: "page-loading overlay" },
  { file: "src/components/axiom/graph-viewer/viewer-app.tsx", text: '<section className="results-sheet" role="status">', why: "result panel" },
  { file: "src/components/axiom/graph-viewer/viewer-app.tsx", text: 'id="run-period-input"', why: "Month field" },
  { file: "src/components/axiom/graph-viewer/viewer-app.tsx", text: "renderControl={(field, member) => <AnswerControl", why: "Run form fact control" },
  { file: "src/components/axiom/graph-viewer/viewer-app.tsx", text: "<option value={String(!presumed)}>{String(!presumed)}</option>", why: "true/false fact control (default option labelled by its value)" },
  { file: "src/components/axiom/graph-viewer/viewer-app.tsx", text: '<option value="false">false</option><option value="true">true</option>', why: "true/false fact control (per-member form)" },
  { file: "src/components/axiom/graph-viewer/result-explanation.tsx", text: '<h3 className="result-summary"><span>{label}</span><strong>', why: "result headline" },
  { file: "src/components/axiom/graph-viewer/result-explanation.tsx", text: ">Edit inputs</button>", why: "Edit inputs button" },
  { file: "src/components/axiom/graph-viewer/result-explanation.tsx", text: 'return value ? "True" : "False"', why: "headline value format" },
  { file: "src/components/axiom/graph-viewer/result-explanation.tsx", text: '<section className="result-overview" aria-label="Calculation overview">', why: "result table" },
  { file: "src/components/axiom/graph-viewer/result-explanation.tsx", text: '<th scope="row"><span>{label(key)}</span>', why: "result table row label" },
  { file: "src/components/axiom/graph-viewer/result-explanation.tsx", text: '<td className="result-calculation-value">{format(displayValue(key))}</td>', why: "result table row value" },
  { file: "src/components/axiom/graph-viewer/result-explanation.tsx", text: 'if (value === undefined || value === null) return "Not reported";', why: "result table value for an unanswered input" },
  { file: "src/components/axiom/graph-viewer/result-explanation.tsx", text: '<details className="result-review-section result-input-review">', why: "Inputs to review disclosure" },
  { file: "src/components/axiom/graph-viewer/result-explanation.tsx", text: '<div className="result-input" key={inputId}><span>', why: "Inputs to review entry" },
  { file: "src/components/axiom/graph-viewer/household-composer.tsx", text: "<label key={`${item.id}:${field.name}`}><span>", why: "fact label" },
  { file: "src/components/axiom/graph-viewer/household-composer.tsx", text: 'aria-label="Find inputs across all entities"', why: "cross-entity input search" },
]);

const STEP_KINDS = ["open", "caption", "blank", "tab", "set", "set_case", "month", "run", "edit_inputs", "pause"];
const STEP_OPTIONS = ["hold", "lead", "skip_false"];
const AFTER_CAPTION = new Set(["open", "run"]);

export class ScenarioError extends Error {
  constructor(problems) {
    super(`scenario has ${problems.length} problem${problems.length === 1 ? "" : "s"}:\n- ${problems.join("\n- ")}`);
    this.problems = problems;
  }
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const isPositiveInt = (value) => Number.isInteger(value) && value >= 1;
const isNonNegInt = (value) => Number.isInteger(value) && value >= 0;
// Matches axiom.org's RUN_PERIOD_RE (src/lib/axiom/runtime/run-period.ts).
const MONTH = /^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/;

function isInsideDirectory(directory, file) {
  const relative = path.relative(directory, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Resolve a regular input file against its allowed root, following symlinks
 * and resolving parent segments in the same order as the filesystem. */
export function resolveScenarioInput(root, file, relativeTo = root) {
  if (!fs.lstatSync(root).isDirectory()) throw new Error(`scenario input root must be a directory: ${root}`);
  const directory = fs.realpathSync(root);
  const requested = path.isAbsolute(file) ? file : `${relativeTo}${path.sep}${file}`;
  const canonical = fs.realpathSync.native(requested);
  if (!isInsideDirectory(directory, canonical) || !fs.statSync(canonical).isFile()) {
    throw new Error(`scenario input must be a file inside ${directory}: ${file}`);
  }
  return canonical;
}

/** An external CLI scenario can load fixtures within its own directory. */
export function resolveRecorderScenario(repo, requested) {
  const scenarios = path.join(repo, "scenarios");
  const absolute = path.resolve(requested);
  const root = isInsideDirectory(scenarios, absolute) ? scenarios : fs.realpathSync(path.dirname(absolute));
  return { root, file: resolveScenarioInput(root, requested, process.cwd()) };
}

/** Warm each distinct rule in open order and generate filenames independently
 * of its scenario-defined alias. */
export function warmupRules(steps) {
  const opened = [...new Set(steps.filter((step) => step.kind === "open").map((step) => step.arg))];
  return opened.map((key, index) => ({ key, errorScreenshot: `warmup-${index + 1}-error.png` }));
}

export function isValidOrigin(value) {
  if (typeof value !== "string") return false;
  // Reject raw inputs containing query, fragment, userinfo, or non-root path
  // segments that URL normalization would collapse (e.g. http://localhost/a/..,
  // http://localhost\a\.. or http://localhost?). WHATWG URL parsing treats a
  // backslash in an http(s) URL as a path separator.
  if (!/^https?:\/\/[^/?#@\\]+\/?$/i.test(value)) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (!parsed.hostname) return false;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  return parsed.pathname === "/";
}

/** Lower-case letters and digits only: a form label and the input or rule name
 *  it humanizes compare equal ("Example Fact" and example_fact). */
export function normalizeName(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** The repository and path of an encoding's companion tests, derived for
 *  rulespec-us ids (us:example maps to us/example.test.yaml). Other repos lay out their paths
 *  differently, so their scenarios name the repo and path. */
export function defaultTestsSource(file) {
  const match = /^us:(.+)$/.exec(file);
  if (!match) return null;
  return { repo: "TheAxiomFoundation/rulespec-us", path: `us/${match[1]}.test.yaml` };
}

function remoteTestsProblems({ repo, ref, path }) {
  const problems = [];
  if (typeof repo !== "string" || !/^[a-z0-9-]+\/[a-z0-9._-]+$/i.test(repo) || /\/\.{1,2}$/.test(repo)) {
    problems.push("repo: give a GitHub owner/name");
  }
  if (typeof ref !== "string" || !/^[0-9a-f]{40}$/i.test(ref)) {
    problems.push("ref: pin a commit sha (40 hex digits), so the seeded facts can't drift");
  }
  if (typeof path !== "string" || !path.split("/").every((part) => part && part !== "." && !part.includes("..") && !/[^a-z0-9._-]/i.test(part))) {
    problems.push("path: give a relative fixture path without parent segments or URL-special characters");
  }
  return problems;
}

export function testsUrl({ repo, ref, path }) {
  const problems = remoteTestsProblems({ repo, ref, path });
  if (problems.length) throw new Error(problems.join("; "));
  return `https://raw.githubusercontent.com/${repo}/${ref}/${path}`;
}

/** The app link that opens one rule: compose=<file>#<rule>. A bare compose
 *  link headlines the module's deepest root on the result panel, whatever the
 *  selection; naming the rule narrows the run to it. */
export function ruleUrl(base, file, rule, period) {
  const url = `${base.replace(/\/$/, "")}/app?compose=${encodeURIComponent(`${file}#${rule}`)}`;
  return period ? `${url}&period=${period}` : url;
}

export function composeApiUrl(base, file, rule) {
  return `${base.replace(/\/$/, "")}/api/axiom/graph/compose?focus=${encodeURIComponent(`${file}#${rule}`)}&v=2`;
}

export function rootInputsApiUrl(base, file) {
  return `${base.replace(/\/$/, "")}/api/axiom/runtime/root-inputs?root=${encodeURIComponent(file)}`;
}

/**
 * Checks a parsed scenario file and returns it in one shape: defaults filled,
 * each step reduced to { kind, arg, caption, captionWhen, lead, hold, rule }.
 * Throws a ScenarioError listing every problem found.
 */
export function normalizeScenario(raw) {
  const problems = [];
  if (!isObject(raw)) throw new ScenarioError(["the file is not a YAML mapping"]);
  const name = raw.name;
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(name)) problems.push("name: give a lower-case file-safe name (letters, digits, . _ -)");
  const base = raw.base ?? DEFAULTS.base;
  if (!isValidOrigin(base)) problems.push("base: give an http(s) origin (for example https://axiom.org)");

  const video = { ...DEFAULTS };
  if (raw.video !== undefined) {
    if (!isObject(raw.video)) problems.push("video: give a mapping");
    else {
      const keys = Object.assign(Object.create(null), {
        width: "width", height: "height", band: "band", font_size: "fontSize",
        line_gap: "lineGap", max_line: "maxLine", single_line_max: "singleLineMax",
        settle: "settle", fps: "fps", rule_height: "ruleHeight", side_margin: "sideMargin",
      });
      const colors = Object.assign(Object.create(null), {
        band_color: "bandColor", text_color: "textColor", rule_color: "ruleColor",
      });
      for (const [key, value] of Object.entries(raw.video)) {
        if (Object.hasOwn(colors, key)) {
          if (typeof value !== "string" || !/^#[0-9a-fA-F]{6}$/.test(value)) problems.push(`video.${key}: give a colour as "#rrggbb"`);
          else video[colors[key]] = value;
        } else if (!Object.hasOwn(keys, key)) {
          problems.push(`video.${key}: unknown option (known: ${[...Object.keys(keys), ...Object.keys(colors)].join(", ")})`);
        } else if (!isNumber(value) || value < 0) {
          problems.push(`video.${key}: give a non-negative number`);
        } else {
          video[keys[key]] = value;
        }
      }
      if (!isPositiveInt(video.width) || video.width < 2 || video.width % 2 !== 0) problems.push("video.width: give an even positive integer number of pixels");
      if (!isPositiveInt(video.height) || video.height < 2) problems.push("video.height: give a positive integer number of pixels (at least 2)");
      if (!isPositiveInt(video.band) || video.band < 2) problems.push("video.band: give a positive integer number of pixels (at least 2)");
      if (Number.isInteger(video.height) && Number.isInteger(video.band) && (video.height + video.band) % 2 !== 0) {
        problems.push("video.height + video.band: total video height must be an even number of pixels");
      }
      if (!isPositiveInt(video.fontSize)) problems.push("video.font_size: give a positive whole number of pixels");
      if (!isNonNegInt(video.lineGap)) problems.push("video.line_gap: give a whole number of pixels");
      if (!isPositiveInt(video.maxLine)) problems.push("video.max_line: give a positive whole number of characters");
      if (!isPositiveInt(video.singleLineMax)) problems.push("video.single_line_max: give a positive whole number of characters");
      if (isPositiveInt(video.maxLine) && isPositiveInt(video.singleLineMax) && video.singleLineMax > video.maxLine) {
        problems.push("video.single_line_max: must not exceed video.max_line");
      }
      if (!isNonNegInt(video.sideMargin)) problems.push("video.side_margin: give a whole number of pixels");
      if (isPositiveInt(video.width) && isNonNegInt(video.sideMargin) && 2 * video.sideMargin >= video.width) {
        problems.push("video.side_margin: leaves no horizontal room inside video.width");
      }
      if (!(Number.isInteger(video.fps) && video.fps >= 1 && video.fps <= 60)) problems.push("video.fps: give a whole number from 1 to 60");
      if (!isNonNegInt(video.ruleHeight)) problems.push("video.rule_height: give a whole number of pixels");
    }
  }
  if (isPositiveInt(video.fontSize) && isNonNegInt(video.lineGap) && isPositiveInt(video.band) && isNonNegInt(video.ruleHeight)) {
    if (2 * video.fontSize + video.lineGap > video.band - video.ruleHeight) {
      problems.push(`video.band: ${video.band} px is too short for two caption lines (2 x ${video.fontSize} + ${video.lineGap}) under a ${video.ruleHeight} px rule`);
    }
  }

  const rules = {};
  if (!isObject(raw.rules) || Object.keys(raw.rules).length === 0) problems.push("rules: name at least one rule to open");
  else {
    for (const [key, spec] of Object.entries(raw.rules)) {
      const where = `rules.${key}`;
      if (!isObject(spec)) { problems.push(`${where}: give file and rule`); continue; }
      const { file, rule, period, tests, ...rest } = spec;
      for (const extra of Object.keys(rest)) problems.push(`${where}.${extra}: unknown option`);
      if (typeof file !== "string" || !/^[a-z]{2}(-[a-z]{2})?:[^#\s]+$/.test(file)) problems.push(`${where}.file: give a file id such as us:example`);
      if (typeof rule !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(rule)) problems.push(`${where}.rule: give the rule's name`);
      if (period !== undefined && (typeof period !== "string" || !MONTH.test(period))) problems.push(`${where}.period: give a month as "YYYY-MM" in 1900–2199 (quoted)`);
      let testsSource = null;
      if (tests !== undefined) {
        if (!isObject(tests)) problems.push(`${where}.tests: give repo, ref and path, or path alone for a local file`);
        else {
          const derived = typeof file === "string" ? defaultTestsSource(file) : null;
          testsSource = { repo: tests.repo ?? derived?.repo ?? null, ref: tests.ref ?? null, path: tests.path ?? derived?.path ?? null, local: tests.local ?? null };
          if (testsSource.local !== null && typeof testsSource.local !== "string") problems.push(`${where}.tests.local: give a path relative to the scenario file`);
          if (testsSource.local === null) {
            problems.push(...remoteTestsProblems(testsSource).map((problem) => `${where}.tests.${problem}`));
          }
        }
      }
      rules[key] = { key, file, rule, period: period ?? null, tests: testsSource, legalId: `${file}#${rule}` };
    }
  }

  const captions = {};
  if (raw.captions !== undefined && !isObject(raw.captions)) problems.push("captions: give a mapping of id to text");
  for (const [id, text] of Object.entries(isObject(raw.captions) ? raw.captions : {})) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) problems.push(`captions.${id}: ids use letters, digits, - and _`);
    if (typeof text !== "string" || !text.trim()) { problems.push(`captions.${id}: give the caption text`); continue; }
    if (text !== text.trim() || /\s{2,}|\n/.test(text)) problems.push(`captions.${id}: no leading, trailing, doubled or line-break whitespace`);
    if (isPositiveInt(video.maxLine) && isPositiveInt(video.singleLineMax)) {
      const lines = splitCaption(text, video);
      if (lines.some((line) => line.length > video.maxLine)) problems.push(`captions.${id}: does not fit two lines of ${video.maxLine} characters (${lines.map((l) => l.length).join(" + ")})`);
    }
    captions[id] = text;
  }

  const steps = [];
  const used = new Set();
  let rule = null;
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) problems.push("steps: give a list of steps");
  for (const [index, step] of (Array.isArray(raw.steps) ? raw.steps : []).entries()) {
    const where = `steps[${index}]`;
    if (!isObject(step)) { problems.push(`${where}: give a mapping`); continue; }
    const actions = Object.keys(step).filter((key) => STEP_KINDS.includes(key) && !(key === "caption" && Object.keys(step).some((other) => other !== "caption" && STEP_KINDS.includes(other))));
    const unknown = Object.keys(step).filter((key) => !STEP_KINDS.includes(key) && !STEP_OPTIONS.includes(key));
    for (const key of unknown) problems.push(`${where}.${key}: unknown key (steps: ${STEP_KINDS.join(", ")}; options: ${STEP_OPTIONS.join(", ")})`);
    if (actions.length !== 1) { problems.push(`${where}: give exactly one action (${STEP_KINDS.join(", ")})`); continue; }
    const kind = actions[0];
    const arg = step[kind];
    const captionId = kind === "caption" ? arg : step.caption;
    if (captionId !== undefined) {
      if (typeof captionId !== "string" || !Object.hasOwn(captions, captionId)) problems.push(`${where}.caption: "${captionId}" is not in captions`);
      else used.add(captionId);
    }
    for (const option of ["hold", "lead"]) {
      if (step[option] !== undefined && (!isNumber(step[option]) || step[option] < 0)) problems.push(`${where}.${option}: give seconds as a non-negative number`);
    }
    if (step.skip_false !== undefined && (kind !== "set_case" || typeof step.skip_false !== "boolean")) problems.push(`${where}.skip_false: only set_case takes it, as true or false`);
    if (step.lead !== undefined && (kind === "caption" || AFTER_CAPTION.has(kind) || step.caption === undefined)) problems.push(`${where}.lead: only an action whose caption shows before it takes a lead`);
    if (kind !== "open" && kind !== "caption" && kind !== "blank" && kind !== "pause" && rule === null) problems.push(`${where}: open a rule first`);

    const out = { index, kind, arg, caption: kind === "caption" ? arg : step.caption ?? null, captionWhen: null, lead: null, hold: step.hold ?? null, rule, skipFalse: step.skip_false ?? false };
    if (kind === "caption") {
      out.hold = step.hold ?? video.captionHold;
    } else if (out.caption) {
      out.captionWhen = AFTER_CAPTION.has(kind) ? "after" : "before";
      if (out.captionWhen === "before") out.lead = step.lead ?? video.lead;
    }
    switch (kind) {
      case "open":
        if (typeof arg !== "string" || !Object.hasOwn(rules, arg)) problems.push(`${where}.open: "${arg}" is not in rules`);
        else { rule = arg; out.rule = arg; }
        if (out.caption && step.hold === undefined) out.hold = video.openHold;
        break;
      case "blank":
        if (arg !== true) problems.push(`${where}.blank: write blank: true`);
        break;
      case "pause":
        if (!isNumber(arg) || arg < 0) problems.push(`${where}.pause: give seconds`);
        break;
      case "tab":
        if (!["Graph", "Read", "Relationships", "Run"].includes(arg)) problems.push(`${where}.tab: give Graph, Read, Relationships or Run`);
        break;
      case "edit_inputs":
        if (arg !== true) problems.push(`${where}.edit_inputs: write edit_inputs: true`);
        break;
      case "month":
        if (typeof arg !== "string" || !MONTH.test(arg)) problems.push(`${where}.month: give a month as "YYYY-MM" in 1900–2199 (quoted)`);
        break;
      case "set":
        if (!isObject(arg) || Object.keys(arg).length === 0) problems.push(`${where}.set: map each fact (its form label or input name) to a value`);
        else for (const [fact, value] of Object.entries(arg)) {
          if (!(typeof value === "boolean" || isNumber(value) || typeof value === "string")) problems.push(`${where}.set.${fact}: give true, false, a number or an option label`);
        }
        break;
      case "set_case":
        if (typeof arg !== "string" || !arg) problems.push(`${where}.set_case: give a case name from the rule's .test.yaml`);
        else if (rule !== null && !rules[rule]?.tests) problems.push(`${where}.set_case: rules.${rule} has no tests source`);
        break;
      case "run": {
        if (!isObject(arg)) { problems.push(`${where}.run: give expect: {<output>: <value>} or case: <name>`); break; }
        const { expect, case: caseName, outputs, ...rest } = arg;
        for (const extra of Object.keys(rest)) problems.push(`${where}.run.${extra}: unknown option`);
        if ((expect === undefined) === (caseName === undefined)) problems.push(`${where}.run: give expect or case, not both`);
        if (expect !== undefined) {
          if (!isObject(expect) || Object.keys(expect).length === 0) problems.push(`${where}.run.expect: map each output to its expected value`);
          else {
            for (const [output, value] of Object.entries(expect)) {
              if (!(typeof value === "boolean" || isNumber(value) || typeof value === "string")) problems.push(`${where}.run.expect.${output}: give true, false, a number or a string`);
            }
            if (rule !== null && rules[rule] && !Object.hasOwn(expect, rules[rule].rule)) problems.push(`${where}.run.expect: name the open rule (${rules[rule].rule}); the result panel headlines it`);
          }
        }
        if (caseName !== undefined && (typeof caseName !== "string" || !caseName || (rule !== null && !rules[rule]?.tests))) problems.push(`${where}.run.case: needs a case name and a tests source on the open rule`);
        if (outputs !== undefined && (!Array.isArray(outputs) || outputs.some((o) => typeof o !== "string"))) problems.push(`${where}.run.outputs: give a list of output names`);
        if (out.caption && step.hold === undefined) out.hold = video.runHold;
        break;
      }
      default:
        break;
    }
    if (out.hold === null) out.hold = 0;
    steps.push(out);
  }
  if (steps.length && steps[0].kind !== "open") problems.push("steps[0]: the first step opens a rule");
  for (const id of Object.keys(captions)) if (!used.has(id)) problems.push(`captions.${id}: no step shows it`);
  if (problems.length) throw new ScenarioError(problems);
  return { name, title: typeof raw.title === "string" ? raw.title : name, regression: raw.regression === true, base, video, rules, captions, steps };
}

function localName(key) {
  return key.slice(key.lastIndexOf("#") + 1);
}

/** Bare input names from "<file>#input.<name>" or "<file>#<name>" keys. */
function bareName(key) {
  const tail = localName(String(key));
  return tail.startsWith("input.") ? tail.slice("input.".length) : tail;
}

/** A companion key's part after its first "#": at most one exact "input."
 *  prefix, then a plain name. An empty part or another "#" is not plain. */
function isPlainLocalKey(local) {
  const name = local.startsWith("input.") ? local.slice("input.".length) : local;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

// Form and result checks use bare names, which must identify one module.
function qualifiedNameProblems(keys, kind, nameOf) {
  const problems = [];
  const seen = new Map();
  for (const key of new Set(keys)) {
    const id = String(key);
    const split = id.lastIndexOf("#");
    if (split < 0) continue;
    const name = nameOf(id);
    const module = id.slice(0, split);
    if (seen.has(name) && seen.get(name) !== module) {
      const modules = [seen.get(name), module].sort();
      problems.push(`ambiguous ${kind} ${name}: qualified in both ${modules.join(" and ")}`);
    } else seen.set(name, module);
  }
  return problems;
}

function expectedValue(value) {
  if (value === "holds") return true;
  if (value === "not_holds") return false;
  return value;
}

function isValidExpectedScalar(value) {
  return typeof value === "boolean" || isNumber(value) || (typeof value === "string" && value.length > 0);
}

/**
 * One case from a parsed .test.yaml (a list of { name, period, input, output }),
 * preserving input and output keys for graph validation. Output values of
 * holds/not_holds map to true/false.
 */
export function resolveCase(doc, caseName) {
  const cases = Array.isArray(doc) ? doc : Array.isArray(doc?.cases) ? doc.cases : null;
  if (!cases) throw new Error("the tests file is not a list of cases");
  const found = cases.filter((item) => item?.name === caseName);
  if (found.length !== 1) throw new Error(`the tests file has ${found.length} cases named "${caseName}"`);
  const item = found[0];
  const period = item.period;
  if (period !== undefined && (typeof period !== "string" || !MONTH.test(period))) {
    throw new Error(`case "${caseName}" period must be a "YYYY-MM" string in 1900–2199`);
  }
  const outputs = Object.fromEntries(Object.entries(item.output ?? {}).map(([key, value]) => [key, expectedValue(value)]));
  const collisions = [
    ...qualifiedNameProblems(Object.keys(item.input ?? {}), "input", bareName),
    ...qualifiedNameProblems(Object.keys(outputs), "output", localName),
  ];
  if (collisions.length) throw new Error(collisions.join("; "));
  const inputs = { ...item.input };
  return { name: caseName, period: period ?? null, inputs, outputs };
}

/** Extract expected values by qualified ID or unique bare name. Keep the
 *  original keys for graph validation before checking API results. */
export function expectedCaseOutputs(resolved, outputNames) {
  const keys = Object.keys(resolved.outputs);
  const expect = new Map();
  const problems = [];
  for (const output of outputNames) {
    const matches = output.includes("#")
      ? keys.filter((key) => key === output)
      : keys.filter((key) => localName(key) === output);
    const [key] = matches;
    if (matches.length === 0) {
      problems.push(`case ${resolved.name} has no expected ${output}`);
    } else if (matches.length > 1) {
      problems.push(`case ${resolved.name} has ambiguous output ${output}: ${matches.join(", ")}`);
    } else if (!isValidExpectedScalar(resolved.outputs[key])) {
      problems.push(`case ${resolved.name} has invalid expected value ${JSON.stringify(resolved.outputs[key])} for ${output}`);
    } else {
      expect.set(key, resolved.outputs[key]);
    }
  }
  return { expect: Object.fromEntries(expect), problems };
}

/** The qualified input IDs that feed a rule in a compose graph, through every
 *  rule it depends on, and their unambiguous form control names. Also keeps
 *  the graph's rule IDs and the open rule's module for companion keys. */
export function feedingInputs(graph, ruleLegalId) {
  const rules = new Map((graph?.rules ?? []).map((rule) => [rule.legalId, rule]));
  const inputs = new Map();
  const duplicateIds = new Set();
  for (const input of graph?.inputs ?? []) {
    if (inputs.has(input.legalId)) duplicateIds.add(input.legalId);
    inputs.set(input.legalId, input.name);
  }
  const inputIds = new Set();
  const seen = new Set();
  const visit = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const rule = rules.get(id);
    if (!rule) return;
    for (const dep of rule.inputDeps ?? []) inputIds.add(dep);
    for (const dep of rule.ruleDeps ?? []) visit(dep);
  };
  visit(ruleLegalId);
  // file#x and file#input.x spell one identity, so a graph may list only one.
  const spellings = new Map();
  for (const id of [...inputs.keys(), ...inputIds]) {
    if (typeof id !== "string" || !id.includes("#")) continue;
    const identity = `${id.slice(0, id.lastIndexOf("#"))}#${bareName(id)}`;
    const other = spellings.get(identity);
    if (other !== undefined && other !== id) {
      throw new Error(`graph lists ${[other, id].sort().join(" and ")} as two inputs; they spell one identity`);
    }
    spellings.set(identity, id);
  }
  const collisions = qualifiedNameProblems(inputIds, "input", bareName);
  if (collisions.length) throw new Error(collisions.join("; "));
  const byId = new Map();
  const byName = new Map();
  const byNormalizedName = new Map();
  for (const id of inputIds) {
    if (typeof id !== "string" || !/^[^#\s]+#[^#\s]+$/.test(id)) {
      throw new Error(`feeding input ${JSON.stringify(id)} has no qualified ID`);
    }
    if (duplicateIds.has(id)) throw new Error(`duplicate graph input ID ${id}`);
    const name = inputs.get(id) ?? bareName(id);
    const normalized = normalizeName(name);
    if (typeof name !== "string" || !normalized) throw new Error(`feeding input ${id} has no control name`);
    if (byNormalizedName.has(normalized)) {
      throw new Error(`ambiguous control name ${JSON.stringify(name)} for ${byNormalizedName.get(normalized)} and ${id}`);
    }
    byNormalizedName.set(normalized, id);
    byId.set(id, name);
    byName.set(name, id);
  }
  const module = typeof ruleLegalId === "string" && ruleLegalId.includes("#")
    ? ruleLegalId.slice(0, ruleLegalId.indexOf("#")) : null;
  return { byId, byName, ruleIds: new Set(rules.keys()), module };
}

/** Bare keys resolve through the graph's exact control names. Qualified keys
 *  match the module and local symbol, with the optional input. prefix. A
 *  graph rule's ID never takes the alternate spelling onto an input. */
export function graphInputId(key, feeding) {
  if (typeof key !== "string") return undefined;
  const split = key.lastIndexOf("#");
  if (split < 0) return feeding.byName.get(key);
  if (feeding.byId.has(key)) return key;
  if (!(feeding.ruleIds instanceof Set) || feeding.ruleIds.has(key)) return undefined;
  const local = key.slice(split + 1);
  const name = bareName(key);
  const alternate = key.slice(0, split + 1) + (local === name ? `input.${name}` : name);
  return feeding.byId.has(alternate) && bareName(alternate) === name ? alternate : undefined;
}

/**
 * Direct dependencies of a rule in its compose graph, plus for each transitive
 * input the direct rule dependency name(s) it feeds into (so ResultOverview's
 * direct rows can be verified visible even when a sent input is transitive).
 */
export function directDependencies(graph, ruleLegalId) {
  const rules = new Map((graph?.rules ?? []).map((rule) => [rule.legalId, rule]));
  const inputs = new Map((graph?.inputs ?? []).map((input) => [input.legalId, input.name]));
  const root = rules.get(ruleLegalId);
  const directInputs = new Set((root?.inputDeps ?? []).map((dep) => inputs.get(dep) ?? bareName(dep)));
  const directRules = new Set((root?.ruleDeps ?? []).map((dep) => rules.get(dep)?.name ?? bareName(dep)));
  const ancestorByInput = new Map();
  for (const depId of root?.ruleDeps ?? []) {
    const depName = rules.get(depId)?.name ?? bareName(depId);
    for (const inputName of feedingInputs(graph, depId).byName.keys()) {
      if (!ancestorByInput.has(inputName)) ancestorByInput.set(inputName, new Set());
      ancestorByInput.get(inputName).add(depName);
    }
  }
  return { directInputs, directRules, ancestorByInput };
}

/** Problems with a compose graph for a rule-focused link: the rule must be
 *  the graph's only own and terminal output, or the result panel can headline
 *  another rule. */
export function focusProblems(graph, ruleLegalId) {
  const problems = [];
  if (!graph || !Array.isArray(graph.rules)) return ["the compose answer has no graph"];
  if (!graph.rules.some((rule) => rule.legalId === ruleLegalId)) problems.push(`${ruleLegalId} is not in the graph`);
  for (const key of ["ownOutputs", "terminalOutputs"]) {
    const list = graph[key] ?? [];
    if (list.length !== 1 || list[0] !== ruleLegalId) problems.push(`${key} is ${JSON.stringify(list)}, not just ${ruleLegalId}`);
  }
  return problems;
}

/**
 * Maps scenario fact keys (form labels, registry presentation labels, or input
 * names) to canonical input names among those that feed the rule. Rejects
 * colliding spellings within a single set.
 * Returns { facts: { inputName: value }, problems }.
 */
export function matchFacts(facts, feeding, labelsByInput = new Map()) {
  const labelEntries = labelsByInput instanceof Map
    ? [...labelsByInput.entries()]
    : Object.entries(labelsByInput ?? {});
  const labels = new Map(labelEntries);
  const byNorm = new Map();
  const addKey = (norm, name) => {
    const list = byNorm.get(norm) ?? [];
    if (!list.includes(name)) list.push(name);
    byNorm.set(norm, list);
  };
  for (const name of feeding) {
    addKey(normalizeName(name), name);
    const label = labels.get(name);
    if (typeof label === "string" && label.trim()) addKey(normalizeName(label), name);
  }
  const out = {};
  const seen = new Map();
  const problems = [];
  for (const [key, value] of Object.entries(facts)) {
    const hits = byNorm.get(normalizeName(key)) ?? [];
    if (hits.length !== 1) {
      problems.push(hits.length ? `"${key}" matches ${hits.length} inputs (${hits.join(", ")})` : `"${key}" does not feed the rule`);
      continue;
    }
    const target = hits[0];
    if (seen.has(target)) {
      problems.push(`"${key}" duplicates "${seen.get(target)}" (both match ${target})`);
      continue;
    }
    seen.set(target, key);
    out[target] = value;
  }
  return { facts: out, problems };
}

/**
 * A case's facts limited to the inputs that feed the rule. Other keys are
 * dropped, except a qualified key that shares a feeding input's name, or that
 * is in the open rule's module and is malformed, which throws. With skipFalse,
 * omit false and 0 only when they match the catalog default and no earlier
 * step on the open rule set the input.
 */
export function caseFacts(resolved, feeding, { skipFalse = false, mustReset = new Set(), inputDefaults = new Map() } = {}) {
  const facts = new Map();
  const dropped = [];
  const seen = new Set();
  for (const [key, value] of Object.entries(resolved.inputs)) {
    const id = graphInputId(key, feeding);
    if (id === undefined) {
      if (key.includes("#")) {
        const bare = bareName(key);
        const conflictingId = feeding.byName.get(bare) ?? [...feeding.byId.keys()].find((inputId) => bareName(inputId) === bare);
        if (conflictingId !== undefined) throw new Error(`qualified case input ${key} does not match feeding input ${conflictingId}`);
        // A file ID has no "#", so a key's module ends at its first "#". A
        // well-formed key there can feed a sibling rule and is dropped below.
        const split = key.indexOf("#");
        if (feeding.module != null && key.slice(0, split) === feeding.module && !isPlainLocalKey(key.slice(split + 1))) {
          throw new Error(`qualified case input ${key} is in ${feeding.module}, the open rule's module, but does not identify a feeding input`);
        }
      }
      dropped.push(key);
      continue;
    }
    if (seen.has(id)) throw new Error(`case has duplicate keys for input ${id}`);
    seen.add(id);
    const name = feeding.byId.get(id);
    if (skipFalse && (value === false || value === 0) && value === inputDefaults.get(name) && !mustReset.has(name)) continue;
    facts.set(name, value);
  }
  return { facts: Object.fromEntries(facts), dropped };
}

/** Coerces a root-inputs catalog slot default the same way viewer-app.tsx does. */
export function settledRootDefault(slot) {
  if (!slot || typeof slot !== "object") return undefined;
  if (slot.dtype === "bool") return Boolean(slot.default);
  if (slot.dtype === "integer" || slot.dtype === "decimal") return Number(slot.default) || 0;
  return slot.default;
}

/**
 * Picks the <select> option matching a scenario value:
 * - strings (option labels in YAML) match option.label (or "default — <label>"
 *   on the value="" default option) BEFORE falling back to option.value, so a
 *   quoted label like "1" never silently picks a different option whose value
 *   is "1".
 * - booleans and numbers match ONLY by option.value or the folded default
 *   option (never falling back to another option's label, so numeric 1 cannot
 *   silently select code 2 labelled "1" when catalog defaults are unavailable).
 * - the folded default option (value "") matches a boolean or number by the
 *   catalog default (defaultValue). Without it, a boolean may still match the
 *   default's label, because the app always labels a boolean default
 *   String(presumed); a number may not, because the app labels a numeric
 *   default with its display label (labels[presumed]), which can read "1"
 *   for code 2 (viewer-app.tsx, the closed-domain <select>).
 * - a selected boolean option must also display its boolean meaning; numeric
 *   enum codes may have their own display labels.
 * Throws if zero or more than one option matches at the winning tier.
 */
export function matchSelectOption(options, value, name = "field", defaultValue = undefined) {
  const target = String(value);
  const defaultLabel = `default — ${target}`;
  const isDefaultMatch = (o) => {
    if (o.value !== "") return false;
    if (typeof value !== "string" && defaultValue !== undefined) return value === defaultValue;
    if (typeof value === "number") return false;
    return o.label === target || o.label === defaultLabel;
  };
  const byLabel = options.filter((o) => o.label === target || (o.value === "" && (o.label === target || o.label === defaultLabel)));
  const byValue = options.filter((o) => o.value === target || isDefaultMatch(o));
  const tiers = typeof value === "string" ? [byLabel, byValue] : [byValue];
  for (const matches of tiers) {
    if (matches.length === 1) {
      const option = matches[0];
      const meaning = option.value === "" ? defaultValue ?? value : option.value;
      const boolean = typeof meaning === "boolean" || (option.value !== "" && ["true", "false"].includes(meaning));
      if (boolean && option.label !== String(meaning) && !(option.value === "" && option.label === `default — ${meaning}`)) {
        throw new Error(`${name}: option label ${JSON.stringify(option.label)} contradicts boolean value ${meaning}`);
      }
      return option;
    }
    if (matches.length > 1) {
      throw new Error(`${name}: ${JSON.stringify(value)} matches ${matches.length} options (${matches.map((o) => `${o.label}=${JSON.stringify(o.value)}`).join(", ")})`);
    }
  }
  throw new Error(`${name}: no option ${JSON.stringify(value)} (options: ${options.map((o) => o.label).join(", ")})`);
}

/** How the result panel prints a value (result-explanation.tsx format()). */
export function formatValue(value) {
  if (value === undefined || value === null) return "Not reported";
  if (typeof value === "boolean") return value ? "True" : "False";
  return String(value);
}

export function valuesEqual(actual, expected) {
  if (isObject(actual)) {
    const values = Object.values(actual);
    return values.length > 0 && values.every((value) => valuesEqual(value, expected));
  }
  if (isNumber(actual) && isNumber(expected)) return Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected));
  return actual === expected;
}

/** Whether the panel headline names the rule with the expected value. */
export function headlineMatches(headline, ruleName, expected) {
  if (!headline || expected === undefined || expected === null) return false;
  return normalizeName(headline.label) === normalizeName(ruleName) && String(headline.value).trim() === formatValue(expected);
}

/** A matching visible result must have rendered after the adopted response bodies arrived. */
export function freshHeadlineMatches(result, ruleName, expected, { primary, overflow }) {
  const completed = overflow ? [primary.responseEndAt, overflow.responseEndAt] : [primary.responseEndAt];
  return Number.isFinite(result?.renderedAt)
    && completed.every((end) => Number.isFinite(end) && result.renderedAt >= end)
    && headlineMatches(result.headline, ruleName, expected);
}

const isRootOnlyVariables = (variables, ruleName) =>
  !Array.isArray(variables) || variables.length === 0 || (variables.length === 1 && variables[0] === ruleName);

/**
 * Resolves the adopted calculate response(s) for a single run, mirroring
 * viewer-app.tsx's recovery & overflow-merge flow:
 * - Chunk probes that precede a failed combined trace are NEVER adopted.
 * - After the last failed request, the adopted primary response is the traced
 *   response (if it succeeded, even when followed by a single-variable root
 *   coverage check) or the outputs-only/root fallback.
 * - If no 200 follows the last failure (because an early root-only fallback was
 *   saved before probes and combined trace failed), only that saved root-only
 *   response is adopted — never a chunk probe.
 * - If a subsequent 200 overflow batch ran after the primary response with
 *   variables disjoint from the primary response (and not containing ruleName),
 *   its outputs merge into the adopted outputs.
 * Returns { primary, overflow, outputs } or null if no adopted response exists.
 */
export function pickRunResult(exchanges, ruleName, expectedRoot = null) {
  const allOrdered = exchanges
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => ((a.item.sentAt ?? a.item.at ?? a.idx) - (b.item.sentAt ?? b.item.at ?? b.idx)) || (a.idx - b.idx))
    .map(({ item }) => item);

  const matchesRoot = (item) => expectedRoot === null || item.root === expectedRoot;
  const hasRoot = (item) => matchesRoot(item) && item.status === 200 && isObject(item.outputs) && Object.hasOwn(item.outputs, ruleName);

  // Separate an optional trailing overflow request BEFORE filtering by root so
  // a wrong-root overflow is preserved on `overflow` for contract checks
  // instead of silently vanishing.
  // A wrong-root request that failed can be neither the primary nor the
  // overflow (the recorder fails every wrong-root request on its own), so it
  // must not stand in the overflow's place at the tail.
  const candidates = allOrdered.filter((item) => matchesRoot(item) || item.status === 200);
  let prefixAll = candidates;
  let overflowCandidate = null;
  if (candidates.length >= 2) {
    const tail = candidates[candidates.length - 1];
    const prior = candidates.slice(0, -1);
    const tailVars = Array.isArray(tail.variables) ? tail.variables : null;
    if (tailVars && tailVars.length > 0 && !tailVars.includes(ruleName)) {
      const priorVars = new Set(prior.filter(matchesRoot).flatMap((e) => (Array.isArray(e.variables) ? e.variables : [])));
      const disjointFromPrior = tailVars.every((v) => !priorVars.has(v));
      const priorHasPrimary = prior.some(hasRoot);
      if (disjointFromPrior && priorHasPrimary) {
        prefixAll = prior;
        overflowCandidate = tail;
      }
    }
  }

  const prefix = prefixAll.filter(matchesRoot);

  let lastFail = -1;
  for (let i = 0; i < prefix.length; i++) if (prefix[i].status !== 200) lastFail = i;

  let primaryIdx = -1;
  const afterFail = [];
  for (let i = lastFail + 1; i < prefix.length; i++) {
    if (hasRoot(prefix[i])) afterFail.push(i);
  }
  if (afterFail.length) {
    const lastIdx = afterFail[afterFail.length - 1];
    const lastItem = prefix[lastIdx];
    const isSingleRootCheck = Array.isArray(lastItem.variables) && lastItem.variables.length === 1 && lastItem.variables[0] === ruleName;
    if (isSingleRootCheck && afterFail.length >= 2) {
      const prevIdx = afterFail[afterFail.length - 2];
      if (Array.isArray(prefix[prevIdx].variables) && prefix[prevIdx].variables.length > 1) {
        primaryIdx = prevIdx;
      } else {
        primaryIdx = lastIdx;
      }
    } else {
      primaryIdx = lastIdx;
    }
  } else if (lastFail >= 0) {
    for (let i = lastFail - 1; i >= 0; i--) {
      if (hasRoot(prefix[i]) && isRootOnlyVariables(prefix[i].variables, ruleName)) {
        primaryIdx = i;
        break;
      }
    }
  }
  if (primaryIdx < 0) return null;

  const primary = prefix[primaryIdx];
  const overflow = overflowCandidate && overflowCandidate.status === 200 && isObject(overflowCandidate.outputs)
    ? overflowCandidate
    : null;
  // Matches run-request.ts mergeRunBatches: primary outputs take precedence on
  // overlap; a wrong-root overflow is returned on `overflow` for contract
  // validation without merging its outputs into the adopted rule outputs.
  const outputs = overflow && matchesRoot(overflow) ? { ...overflow.outputs, ...primary.outputs } : { ...primary.outputs };
  return { primary, overflow, outputs };
}

/** The adopted primary calculation for the open rule (see pickRunResult). */
export function pickCalculation(exchanges, ruleName) {
  return pickRunResult(exchanges, ruleName)?.primary ?? null;
}

/** A form control's value as the run should send it: "" is the default
 *  (unanswered), "true"/"false" are booleans, numerals are numbers. */
export function controlAnswer(raw) {
  if (raw === "") return { isDefault: true };
  if (raw === "true" || raw === "false") return { isDefault: false, value: raw === "true" };
  const number = Number(raw);
  return { isDefault: false, value: raw.trim() !== "" && Number.isFinite(number) ? number : raw };
}

/**
 * Problems with the facts a run sent, given the feeding graph and the expected
 * map of qualified IDs to non-default values shown by the scenario's controls.
 * The request and the applied list must each identify exactly those facts.
 */
export function sentFactProblems(expected, sent, applied, feeding) {
  const problems = [];
  if (sent != null && !isObject(sent)) problems.push("the calculate request did not send a facts mapping");
  const sentEntries = Object.entries(isObject(sent) ? sent : {});
  const sentById = new Map();
  for (const [key, value] of sentEntries) {
    const id = graphInputId(key, feeding);
    if (id === undefined) {
      problems.push(`${key}: the run sent a fact that does not identify a feeding input`);
      continue;
    }
    const name = feeding.byId.get(id);
    if (sentById.has(id)) {
      problems.push(`${name}: the run sent duplicate/conflicting keys for ${id}`);
      continue;
    }
    sentById.set(id, value);
    if (!expected.has(id)) problems.push(`${name}: the run sent ${JSON.stringify(value)}, which the scenario didn't set`);
  }
  const hasApplied = Array.isArray(applied);
  const appliedIds = new Set();
  for (const key of hasApplied ? applied : []) {
    const id = graphInputId(key, feeding);
    if (id === undefined) {
      problems.push(`${JSON.stringify(key)}: the engine applied a fact that does not identify a feeding input`);
      continue;
    }
    if (appliedIds.has(id)) problems.push(`${id}: the engine listed the same applied input more than once`);
    if (!expected.has(id)) problems.push(`${id}: the engine applied a fact which the scenario didn't set`);
    appliedIds.add(id);
  }
  for (const [id, answer] of expected) {
    const name = feeding.byId.get(id);
    if (name === undefined) {
      problems.push(`${id}: the scenario answered a control that has no qualified feeding input`);
      continue;
    }
    const value = sentById.get(id);
    if (!sentById.has(id)) problems.push(`${name}: the field shows ${JSON.stringify(answer)}, but the run didn't send it`);
    else if (!valuesEqual(value, answer)) problems.push(`${name}: the field shows ${JSON.stringify(answer)}, but the run sent ${JSON.stringify(value)}`);
    else if (hasApplied && !appliedIds.has(id)) problems.push(`${name}: the run sent it, but the engine didn't apply it`);
  }
  if ((sentEntries.length || expected.size) && !hasApplied) {
    problems.push("the calculate response did not include an applied facts list");
  }
  return problems;
}

/**
 * Checks the result panel against the facts the run sent. answers maps each
 * fact (both scenario-set controls and any extra facts from calc.facts) to
 * controlAnswer() of its value; rows are ResultOverview's { label, value }
 * rows; reviewInputs are the "Inputs to review" panel's { label, value } items.
 *
 * - Every sent direct input must have a unique row in ResultOverview showing
 *   its value (and its label is returned in `show` to verify on-screen
 *   visibility with the headline).
 * - A sent transitive input (not a direct inputDep of the open rule when
 *   directInputs is supplied) has no direct row in ResultOverview; it must
 *   show its sent value in Inputs to review (when reviewInputs is supplied),
 *   and its direct ancestor rule row(s) in ResultOverview are added to `show`.
 * - Missing a row for a sent direct input (or missing everywhere for a
 *   transitive input) fails the take.
 * - A fact left at its default goes unsent and is noted under notReported or
 *   missing.
 */
export function resultRowProblems(answers, rows, { reviewInputs = null, directInputs = null, ancestorByInput = null } = {}) {
  const byName = new Map();
  for (const row of rows) {
    const norm = normalizeName(row.label);
    byName.set(norm, [...(byName.get(norm) ?? []), row]);
  }
  const reviewByName = reviewInputs
    ? reviewInputs.reduce((map, row) => {
        const norm = normalizeName(row.label);
        map.set(norm, [...(map.get(norm) ?? []), row]);
        return map;
      }, new Map())
    : null;
  const out = { problems: [], show: [], notReported: [], missing: [], transitive: [] };
  const addShow = (label) => {
    if (!out.show.includes(label)) out.show.push(label);
  };
  for (const [name, answer] of Object.entries(answers)) {
    const isTransitive = directInputs instanceof Set && !directInputs.has(name);
    if (isTransitive) {
      if (answer.isDefault) {
        out.missing.push(name);
        continue;
      }
      if (!reviewByName) {
        out.missing.push(name);
        out.problems.push(`${name}: the run sent ${JSON.stringify(answer.value)}, but Inputs to review was not read for this transitive fact`);
        continue;
      }
      const revMatches = reviewByName.get(normalizeName(name)) ?? [];
      if (revMatches.length > 1) {
        out.problems.push(`${name}: ${revMatches.length} Inputs to review entries carry this label`);
      } else if (revMatches.length === 0) {
        out.problems.push(`${name}: the run sent ${JSON.stringify(answer.value)}, but neither the result table nor Inputs to review shows it`);
      } else {
        out.transitive.push(name);
        if (!tableShows(revMatches[0].value, answer.value)) {
          out.problems.push(`${name}: Inputs to review shows ${JSON.stringify(revMatches[0].value)}, not ${JSON.stringify(formatValue(answer.value))}`);
        }
        const ancestors = ancestorByInput?.get(name);
        let matchedAncestor = 0;
        if (ancestors && ancestors.size > 0) {
          for (const ancestor of ancestors) {
            const ancRows = byName.get(normalizeName(ancestor)) ?? [];
            if (ancRows.length > 1) {
              out.problems.push(`${name}: ${ancRows.length} result rows carry parent label ${ancestor}`);
            } else if (ancRows.length === 1) {
              addShow(ancRows[0].label);
              matchedAncestor++;
            }
          }
        }
        if (matchedAncestor === 0) {
          out.problems.push(`${name}: transitive sent fact has no unique parent row in Calculation overview`);
        }
      }
      continue;
    }
    const matches = byName.get(normalizeName(name)) ?? [];
    if (matches.length > 1) {
      out.problems.push(`${name}: ${matches.length} result rows carry this label, so the take can't tell which one shows it`);
      continue;
    }
    const row = matches[0];
    if (answer.isDefault) {
      if (!row) out.missing.push(name);
      else if (row.value === formatValue(undefined)) out.notReported.push(name);
      continue;
    }
    if (row) {
      addShow(row.label);
      if (!tableShows(row.value, answer.value)) {
        out.problems.push(`${name}: the result table shows ${JSON.stringify(row.value)}, not ${JSON.stringify(formatValue(answer.value))}`);
      }
      continue;
    }
    out.missing.push(name);
    out.problems.push(`${name}: the run sent ${JSON.stringify(answer.value)}, but the result table has no row for it`);
  }
  return out;
}

const NUMERIC_CELL = /^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function tableShows(text, value) {
  const trimmed = String(text ?? "").trim();
  if (typeof value === "number") {
    if (!trimmed || !NUMERIC_CELL.test(trimmed)) return false;
    const shown = Number(trimmed.replace(/,/g, ""));
    return Number.isFinite(shown) && Math.abs(shown - value) <= 1e-9 * Math.max(1, Math.abs(value));
  }
  return trimmed === formatValue(value);
}

/**
 * How far to scroll a scroll box (positive is down) so that every item sits
 * inside its visible part with `margin` px to spare, moving as little as
 * possible. Items and view are { top, bottom } on screen; scrollTop and
 * scrollMax bound the move. fits is false when no move shows them all.
 */
export function revealScroll(items, view, { scrollTop = 0, scrollMax = Infinity, margin = 8 } = {}) {
  let lo = -scrollTop;
  let hi = scrollMax - scrollTop;
  for (const item of items) {
    lo = Math.max(lo, item.bottom - view.bottom + margin);
    hi = Math.min(hi, item.top - view.top - margin);
  }
  if (lo > hi) return { scroll: 0, fits: false };
  return { scroll: lo > 0 ? lo : hi < 0 ? hi : 0, fits: true };
}

/** The scroll (positive is down) that brings an item to the middle of a
 *  scroll box's visible part, bounded by how far the box can scroll. */
export function centerScroll(item, view, { scrollTop = 0, scrollMax = Infinity } = {}) {
  const want = (item.top + item.bottom) / 2 - (view.top + view.bottom) / 2;
  return Math.min(Math.max(want, -scrollTop), scrollMax - scrollTop);
}

/**
 * The screencast's frame intervals while the page moves, in ms: the gaps
 * between consecutive frames under `motionGap` seconds (Chrome sends a frame
 * only when the page changes, so longer gaps are still screens).
 */
export function captureIntervals(times, { motionGap = 0.2 } = {}) {
  const gaps = [];
  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    if (gap > 0 && gap < motionGap) gaps.push(gap * 1000);
  }
  if (!gaps.length) return { gaps: 0, medianMs: null, p90Ms: null, maxMs: null };
  gaps.sort((a, b) => a - b);
  const at = (q) => Number(gaps[Math.min(gaps.length - 1, Math.floor(q * gaps.length))].toFixed(1));
  return { gaps: gaps.length, medianMs: at(0.5), p90Ms: at(0.9), maxMs: Number(gaps[gaps.length - 1].toFixed(1)) };
}

/** How long a scroll of dy px takes: long enough to read as a scroll, and
 *  slow enough to move evenly from frame to frame. A frame check of a
 *  2026-12-01 take found a 1,000 px scroll over 0.9 s (a cubic ease, whose
 *  peak speed is 3 times its average) jumping up to 152 px a frame, by
 *  uneven amounts. The recorder now eases with a sine (peak 1.6 times the
 *  average) over 1.5 s for 1,000 px, about 40 px a frame at the peak. */
export function scrollMillis(dy) {
  return Math.round(Math.min(2000, Math.max(400, 300 + Math.abs(dy) * 1.2)));
}

/** Milliseconds to wait before a run so it has rateReserve requests of room
 *  under the calculate limit, given the times (ms) of earlier requests. */
export function rateWait(times, now, { rateMax = DEFAULTS.rateMax, rateWindowSeconds = DEFAULTS.rateWindowSeconds, rateReserve = DEFAULTS.rateReserve } = {}) {
  const windowMs = rateWindowSeconds * 1000;
  const recent = times.filter((t) => now - t < windowMs).sort((a, b) => a - b);
  const allowed = Math.max(0, rateMax - rateReserve);
  if (recent.length <= allowed) return 0;
  // Wait until enough of the oldest requests leave the window.
  return recent[recent.length - allowed - 1] + windowMs - now + 50;
}

/**
 * Splits a caption into one or two centred lines. One line when it fits
 * singleLineMax; otherwise at the ": ", ", " or ". " nearest the middle when
 * both halves fit maxLine, else at the space nearest the middle.
 */
export function splitCaption(text, { singleLineMax = DEFAULTS.singleLineMax, maxLine = DEFAULTS.maxLine } = {}) {
  if (text.length <= singleLineMax) return [text];
  const mid = text.length / 2;
  let best = -1;
  for (const sep of [": ", ", ", ". "]) {
    for (let i = text.indexOf(sep); i !== -1; i = text.indexOf(sep, i + 1)) {
      const a = i + 1;
      const b = text.length - (i + 2);
      if (a <= maxLine && b <= maxLine && (best === -1 || Math.abs(i - mid) < Math.abs(best - mid))) best = i;
    }
  }
  if (best !== -1) return [text.slice(0, best + 1), text.slice(best + 2)];
  let space = text.indexOf(" ");
  if (space === -1) return [text];
  for (let i = space; i !== -1; i = text.indexOf(" ", i + 1)) if (Math.abs(i - mid) < Math.abs(space - mid)) space = i;
  return [text.slice(0, space), text.slice(space + 1)];
}

/**
 * Caption windows on the trimmed video's clock. Events are { id, text, start }
 * in seconds since recording began, in order; an empty text clears the band.
 * Windows are half-open [from, to) and never overlap; the last runs to the end
 * (to = null). Empty windows and blank windows are dropped.
 */
export function buildTimeline(events, lead) {
  const windows = [];
  events.forEach((event, i) => {
    const from = Math.max(0, event.start - lead);
    const next = events[i + 1];
    const to = next ? Math.max(0, next.start - lead) : null;
    if (!event.text) return;
    windows.push({ id: event.id, text: event.text, from, to });
  });
  return windows;
}

/** Frame indices k whose timestamp k/fps satisfies drawtext's half-open window. */
function windowFrameRange(window, fps, duration) {
  const fromRounded = Number(window.from.toFixed(3));
  const toRounded = window.to === null ? null : Number(window.to.toFixed(3));
  const totalFrames = duration !== null && duration !== undefined ? Math.max(0, Math.round(duration * fps)) : null;
  const firstFrame = Math.ceil(fromRounded * fps - 1e-9);
  const endLimit = toRounded !== null
    ? Math.ceil(toRounded * fps - 1e-9) - 1
    : totalFrames !== null
      ? totalFrames - 1
      : firstFrame;
  const lastFrame = totalFrames !== null ? Math.min(endLimit, totalFrames - 1) : endLimit;
  return { firstFrame: Math.max(0, firstFrame), lastFrame };
}

/** Problems with a timeline: overlap, disorder, a window that ends before it
 *  starts, or (when fps is given) a window that contains zero output frames. */
export function timelineProblems(timeline, { fps = null, duration = null } = {}) {
  const problems = [];
  timeline.forEach((window, i) => {
    if (window.to !== null && !(window.to > window.from)) problems.push(`${window.id}: ends at ${window.to} before it starts at ${window.from}`);
    const next = timeline[i + 1];
    if (next && (window.to === null || window.to > next.from + 1e-9)) problems.push(`${window.id} overlaps ${next.id}`);
    if (window.to === null && next) problems.push(`${window.id} runs to the end but ${next.id} follows`);
    if (fps !== null) {
      const { firstFrame, lastFrame } = windowFrameRange(window, fps, duration);
      if (lastFrame < firstFrame) {
        const end = window.to === null ? duration : window.to;
        problems.push(`${window.id}: window [${window.from.toFixed(3)}, ${end === null ? "end" : end.toFixed(3)}) has no output frame at ${fps} fps`);
      }
    }
  });
  return problems;
}

/**
 * Escapes a value for a filter option inside a -vf filtergraph, which ffmpeg
 * unescapes twice (ffmpeg-filters, "Notes on filtergraph escaping"): first as
 * an option value (\ ' :), then as part of the filter description
 * (\ ' [ ] , ;). The recorder passes plain relative paths, so this is a
 * guard for other callers.
 */
export function filterEscape(value) {
  const option = value.replace(/[\\':]/g, (ch) => `\\${ch}`);
  return option.replace(/[\\'[\],;]/g, (ch) => `\\${ch}`);
}

/** "#rrggbb" as ffmpeg's 0xrrggbb. */
function ffColor(hex) {
  return `0x${hex.slice(1).toLowerCase()}`;
}

/**
 * ffmpeg filters that pad the video with a band below the page, draw the
 * accent rule along the band's top edge, and draw each caption in the band
 * under the rule, centred, during its window only (gte(t,from)*lt(t,to), so a
 * frame on a boundary shows one caption). Returns { filters, textFiles }:
 * textFiles is [{ path, text }] for the recorder to write first.
 */
export function captionFilters(timeline, { width, height, band, fontSize, lineGap, font, singleLineMax, maxLine, bandColor, textColor, ruleColor, ruleHeight, lineHeight = null, fps = null, duration = null }, textPath) {
  const filters = [`pad=${width}:${height + band}:0:0:color=${ffColor(bandColor)}`];
  if (ruleHeight > 0) filters.push(`drawbox=x=0:y=${height}:w=${width}:h=${ruleHeight}:color=${ffColor(ruleColor)}:t=fill`);
  const textFiles = [];
  const stepHeight = lineHeight ?? fontSize;
  timeline.forEach((window, i) => {
    const lines = splitCaption(window.text, { singleLineMax, maxLine });
    const blockHeight = lines.length * stepHeight + (lines.length - 1) * lineGap;
    let enable;
    if (fps !== null) {
      const { firstFrame, lastFrame } = windowFrameRange(window, fps, duration);
      enable = window.to === null ? `gte(n,${firstFrame})` : `between(n,${firstFrame},${lastFrame})`;
    } else {
      enable = window.to === null ? `gte(t,${window.from.toFixed(3)})` : `gte(t,${window.from.toFixed(3)})*lt(t,${window.to.toFixed(3)})`;
    }
    lines.forEach((line, j) => {
      const file = textPath(i, j);
      textFiles.push({ path: file, text: line });
      const y = height + ruleHeight + Math.round((band - ruleHeight - blockHeight) / 2) + j * (stepHeight + lineGap);
      filters.push(`drawtext=fontfile=${filterEscape(font)}:textfile=${filterEscape(file)}:expansion=none:fontsize=${fontSize}:fontcolor=${ffColor(textColor)}:x=(w-text_w)/2:y=${y}:enable='${enable}'`);
    });
  });
  return { filters, textFiles };
}

/**
 * Advance widths and outline-table checks from a TrueType or OpenType font
 * file's bytes (its head, hhea, maxp, hmtx, cmap, and glyf/loca or CFF
 * tables), to measure caption lines in the font ffmpeg draws them with.
 * Returns { unitsPerEm, ascent, descent, glyph, advance, lsb }.
 */
export function fontMetrics(bytes) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = bytes.byteLength >= 12 ? data.getUint32(0) : 0;
  // TrueType (0x00010000 or "true") or OpenType CFF ("OTTO").
  if (![0x00010000, 0x74727565, 0x4f54544f].includes(signature)) {
    const kind = { 0x74746366: "a font collection (.ttc)", 0x774f4646: "a WOFF font", 0x774f4632: "a WOFF2 font" }[signature] ?? "not a TrueType or OpenType font";
    throw new Error(`the caption font is ${kind}; name a single .ttf or .otf file`);
  }
  const numTables = data.getUint16(4);
  if (12 + numTables * 16 > bytes.byteLength) throw new Error("the font table directory is truncated");
  const tables = Object.create(null);
  const lengths = Object.create(null);
  for (let i = 0; i < numTables; i++) {
    const at = 12 + i * 16;
    const tag = String.fromCharCode(data.getUint8(at), data.getUint8(at + 1), data.getUint8(at + 2), data.getUint8(at + 3));
    const offset = data.getUint32(at + 8);
    const length = data.getUint32(at + 12);
    if (offset + length > bytes.byteLength) throw new Error(`the font's ${tag} table extends past the end of the file`);
    tables[tag] = offset;
    lengths[tag] = length;
  }
  for (const tag of ["head", "hhea", "hmtx", "cmap", "maxp"]) {
    if (tables[tag] === undefined) throw new Error(`the font has no ${tag} table`);
  }
  if (signature === 0x4f54544f) {
    const hasCff = (tables["CFF "] !== undefined && lengths["CFF "] > 0) || (tables.CFF2 !== undefined && lengths.CFF2 > 0);
    if (!hasCff) throw new Error("the OpenType CFF font has no renderable CFF/CFF2 outline table");
  } else {
    if (tables.glyf === undefined || tables.loca === undefined || lengths.glyf === 0 || lengths.loca === 0) {
      throw new Error("the TrueType font has no renderable glyf/loca outline tables");
    }
  }
  if (lengths.head < 54 || lengths.hhea < 36 || lengths.maxp < 6) throw new Error("the font's metric tables are truncated");
  const unitsPerEm = data.getUint16(tables.head + 18);
  const yMin = data.getInt16(tables.head + 38);
  const yMax = data.getInt16(tables.head + 42);
  const ascent = data.getInt16(tables.hhea + 4);
  const descent = data.getInt16(tables.hhea + 6);
  const numberOfHMetrics = data.getUint16(tables.hhea + 34);
  const numGlyphs = data.getUint16(tables.maxp + 4);
  if (unitsPerEm === 0) throw new Error("the font has unitsPerEm = 0");
  if (numberOfHMetrics === 0 || numGlyphs === 0) throw new Error("the font has no glyphs or horizontal metrics");
  if (lengths.hmtx < 4 * numberOfHMetrics) throw new Error("the font's hmtx table is truncated");

  // Glyphs past the last full metric share its advance.
  const advance = (glyphId) => data.getUint16(tables.hmtx + 4 * Math.min(glyphId, numberOfHMetrics - 1));
  const lsb = (glyphId) => {
    if (glyphId < numberOfHMetrics) return data.getInt16(tables.hmtx + 4 * glyphId + 2);
    const offset = 4 * numberOfHMetrics + 2 * (glyphId - numberOfHMetrics);
    return offset + 2 <= lengths.hmtx ? data.getInt16(tables.hmtx + offset) : 0;
  };

  // A Unicode cmap subtable: format 12 (all of Unicode) if there is one, else
  // format 4 (the Basic Multilingual Plane).
  const subtables = [];
  for (let i = 0; i < data.getUint16(tables.cmap + 2); i++) {
    const at = tables.cmap + 4 + i * 8;
    const platform = data.getUint16(at);
    const encoding = data.getUint16(at + 2);
    const offset = tables.cmap + data.getUint32(at + 4);
    if (offset + 2 > bytes.byteLength) continue;
    if (platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10))) subtables.push({ format: data.getUint16(offset), offset });
  }
  const sub = subtables.find((s) => s.format === 12) ?? subtables.find((s) => s.format === 4);
  if (!sub) throw new Error("the font has no Unicode cmap (format 4 or 12)");

  let glyph;
  if (sub.format === 12) {
    const groups = data.getUint32(sub.offset + 12);
    glyph = (cp) => {
      for (let i = 0; i < groups; i++) {
        const at = sub.offset + 16 + i * 12;
        if (cp < data.getUint32(at)) return 0;
        if (cp <= data.getUint32(at + 4)) return data.getUint32(at + 8) + cp - data.getUint32(at);
      }
      return 0;
    };
  } else {
    const segCount = data.getUint16(sub.offset + 6) / 2;
    const ends = sub.offset + 14;
    const starts = ends + 2 * segCount + 2;
    const deltas = starts + 2 * segCount;
    const ranges = deltas + 2 * segCount;
    glyph = (cp) => {
      if (cp > 0xffff) return 0;
      for (let i = 0; i < segCount; i++) {
        if (cp > data.getUint16(ends + 2 * i)) continue;
        const start = data.getUint16(starts + 2 * i);
        if (cp < start) return 0;
        const delta = data.getUint16(deltas + 2 * i);
        const rangeAt = ranges + 2 * i;
        const range = data.getUint16(rangeAt);
        if (range === 0) return (cp + delta) & 0xffff;
        const id = data.getUint16(rangeAt + range + 2 * (cp - start));
        return id === 0 ? 0 : (id + delta) & 0xffff;
      }
      return 0;
    };
  }
  return { unitsPerEm, ascent, descent, yMin, yMax, glyph, advance, lsb };
}

/** A line's width in pixels at fontSize, and the characters the font has no glyph for. */
export function textWidth(text, metrics, fontSize) {
  let units = 0;
  let leftOverhang = 0;
  let first = true;
  const missing = [];
  for (const ch of text) {
    const id = metrics.glyph(ch.codePointAt(0));
    if (id === 0) missing.push(ch);
    if (first && typeof metrics.lsb === "function") {
      leftOverhang = Math.max(0, -metrics.lsb(id));
      first = false;
    }
    units += metrics.advance(id);
  }
  return { width: ((units + leftOverhang) * fontSize) / metrics.unitsPerEm, missing };
}

/**
 * Measures each caption's lines, split as the band shows them, in the caption
 * font. Uses ceiling pixels (never rounds down) and checks the font's vertical
 * extent (max of hhea ascent-descent and head yMax-yMin) against the band
 * under the accent rule.
 */
export function captionFit(captions, video, metrics) {
  const room = video.width - 2 * video.sideMargin;
  const availHeight = video.band - video.ruleHeight;
  const hheaSpan = metrics.ascent > metrics.descent ? metrics.ascent - metrics.descent : 0;
  const bboxSpan = (metrics.yMax ?? 0) > (metrics.yMin ?? 0) ? metrics.yMax - metrics.yMin : 0;
  const verticalSpan = Math.max(hheaSpan, bboxSpan);
  const lineHeight = verticalSpan > 0
    ? Math.max(video.fontSize, Math.ceil((verticalSpan * video.fontSize) / metrics.unitsPerEm))
    : video.fontSize;
  const lines = [];
  const problems = [];
  for (const [id, text] of Object.entries(captions)) {
    const split = splitCaption(text, video);
    const totalHeight = split.length * lineHeight + (split.length - 1) * video.lineGap;
    if (totalHeight > availHeight) {
      problems.push(`captions.${id}: ${split.length} rendered line${split.length === 1 ? "" : "s"} need ${totalHeight} px vertically (${lineHeight} px line height), exceeding the ${availHeight} px band under the rule`);
    }
    for (const line of split) {
      const { width, missing } = textWidth(line, metrics, video.fontSize);
      const px = Math.ceil(width);
      lines.push({ id, text: line, width: px });
      if (px > room) problems.push(`captions.${id}: "${line}" is ${px} px wide; the band leaves ${room} px (video.side_margin is ${video.sideMargin} px at each side)`);
      if (missing.length) problems.push(`captions.${id}: the caption font has no glyph for ${[...new Set(missing)].map((ch) => JSON.stringify(ch)).join(", ")}`);
    }
  }
  return { room, lineHeight, lines, problems };
}

/**
 * When to take each caption's still from the finished video: strictly inside
 * its window, up to 2.5 s in (results have settled by then). When fps is given,
 * snaps to an exact output frame inside drawtext's half-open window so the
 * extracted still always shows that caption.
 */
export function stillTimes(timeline, duration, { fps = null } = {}) {
  return timeline.map((window) => {
    const end = Math.min(window.to ?? duration, duration);
    const desired = window.from + Math.min(Math.max(0, end - window.from) / 2, 2.5);
    if (fps !== null) {
      const { firstFrame, lastFrame } = windowFrameRange(window, fps, duration);
      if (lastFrame < firstFrame) {
        throw new Error(`caption ${window.id} has no output frame in [${window.from}, ${end}) at ${fps} fps`);
      }
      const chosen = Math.max(firstFrame, Math.min(lastFrame, Math.round(desired * fps)));
      return { id: window.id, t: Number((chosen / fps).toFixed(6)), frame: chosen };
    }
    const maxT = end > window.from + 0.05 ? end - 0.05 : window.from + Math.max(0, end - window.from) / 2;
    const t = Math.max(window.from, Math.min(desired, maxT));
    return { id: window.id, t };
  });
}

function framesInVideoWindow(frames, from, to) {
  if (!(to > from)) throw new Error(`the video would end (${to}) before it starts (${from})`);
  // CDP delivery can reorder paints. Stable sorting preserves arrival order for ties.
  const ordered = frames.toSorted((a, b) => a.t - b.t);
  let first = 0;
  for (let i = 0; i < ordered.length; i++) if (ordered[i].t <= from) first = i;
  const kept = ordered.slice(first).filter((frame, i) => i === 0 || frame.t < to);
  if (!kept.length) throw new Error("the screencast sent no frames");
  return kept;
}

/**
 * Samples screencast frames at exact output frame timestamps `from + k / fps`
 * for `k = 0 .. Math.max(1, Math.round((to - from) * fps)) - 1`, matching the
 * exact frames concatList feeds into ffmpeg.
 */
export function sampleFrames(frames, from, to, fps) {
  const kept = framesInVideoWindow(frames, from, to);
  const totalFrames = Math.max(1, Math.round((to - from) * fps));
  const sampled = [];
  let cursor = 0;
  for (let k = 0; k < totalFrames; k++) {
    const t = from + k / fps;
    while (cursor + 1 < kept.length && kept[cursor + 1].t <= t + 1e-9) cursor++;
    sampled.push(kept[cursor]);
  }
  return sampled;
}

/**
 * An ffconcat list that plays the screencast's frames on the video's clock.
 * Frames are { file, t }, t in seconds on the take's clock. Chrome sends a
 * frame when the page changes, so each holds until the next paint.
 * When `fps` is given, samples one entry per output frame at `from + k / fps`
 * (used with `-r <fps>` before `-f concat` in ffmpeg), avoiding image2's
 * default 25 Hz time-base quantization at higher frame rates. The manifest
 * goes beside the JPEGs and names them by safe, relative basenames.
 */
export function concatList(frames, from, to, fps = null) {
  const fileEntry = (frame) => {
    const name = path.basename(frame.file);
    if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(name)) throw new Error(`unsafe concat frame basename: ${name}`);
    return `file '${name}'`;
  };
  const lines = ["ffconcat version 1.0"];
  if (fps !== null) {
    for (const frame of sampleFrames(frames, from, to, fps)) {
      lines.push(fileEntry(frame));
    }
    return `${lines.join("\n")}\n`;
  }
  const kept = framesInVideoWindow(frames, from, to);
  kept.forEach((frame, i) => {
    const start = i === 0 ? from : frame.t;
    const end = i + 1 < kept.length ? kept[i + 1].t : to;
    if (end - start <= 0) return;
    lines.push(fileEntry(frame), `duration ${(end - start).toFixed(6)}`);
  });
  // The concat demuxer drops the last entry's duration unless the file repeats.
  lines.push(fileEntry(kept[kept.length - 1]));
  return `${lines.join("\n")}\n`;
}

/**
 * Checks that Chrome's screencast kept delivering fresh frames across the
 * recorded window and after each visual checkpoint (such as a run rendering
 * its result). When `fps` is supplied, validates against the resampled output
 * frames that concatList actually encodes, so a late frame dropped by CFR
 * resampling cannot pass.
 */
export function captureProblems(frames, { from, to, fps = null, checkpoints = [] } = {}) {
  const problems = [];
  if (!frames.length) return ["the screencast captured no frames"];
  const encoded = fps !== null && to > from ? sampleFrames(frames, from, to, fps) : null;
  const inWindow = encoded ?? frames.filter((f) => f.t >= from && f.t <= to);
  if (frames.length < 2) {
    problems.push(`the screencast captured only ${frames.length} frame across the take`);
  }
  const hashes = new Set(inWindow.map((f) => f.sha256).filter(Boolean));
  if (hashes.size === 1) {
    problems.push("the screencast frames never changed after recording started");
  }
  const pool = encoded ?? frames;
  for (const cp of checkpoints) {
    // Each checkpoint must appear before its own step ends.
    const until = typeof cp.beforeT === "number" ? Math.min(cp.beforeT, to) : to;
    const after = pool.filter((f) => f.t >= cp.afterT && f.t <= until);
    if (!after.length) {
      problems.push(`the screencast stalled before ${cp.label} (no ${encoded ? "encoded " : ""}frame in [${cp.afterT.toFixed(2)}, ${until.toFixed(2)}])`);
    } else if (cp.beforeHash && after.every((f) => f.sha256 && f.sha256 === cp.beforeHash)) {
      problems.push(`the screencast never updated visually after ${cp.label}`);
    }
  }
  return problems;
}

/** Mean absolute difference of two equal-length 8-bit buffers (grey or RGB). */
export function frameDiff(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

function rowDiff(a, ay, b, by, tx, xEnd, width, channels) {
  let sum = 0;
  let count = 0;
  for (let x = tx; x < xEnd; x++) {
    const ba = (ay * width + x) * channels;
    const bb = (by * width + x) * channels;
    for (let c = 0; c < channels; c++) {
      sum += Math.abs(a[ba + c] - b[bb + c]);
      count++;
    }
  }
  return count ? sum / count : 0;
}

function rowDiffHalf(a, ay, b, by, tx, xEnd, width, channels) {
  let sum = 0;
  let count = 0;
  for (let x = tx; x < xEnd; x++) {
    const ba = (ay * width + x) * channels;
    const bb0 = (by * width + x) * channels;
    const bb1 = ((by + 1) * width + x) * channels;
    for (let c = 0; c < channels; c++) {
      sum += Math.abs(a[ba + c] - 0.5 * (b[bb0 + c] + b[bb1 + c]));
      count++;
    }
  }
  return count ? sum / count : 0;
}

function matchesVerticalScroll(prev, mid, next, tx, ty, xEnd, yEnd, width, height, channels, maxDiff) {
  const th = yEnd - ty;
  // A tile straddling a sticky header + scrolling pane has some rows unchanged
  // (dy = 0) and the rest shifted by one consistent scroll offset dy.
  const staticDiffs = Array.from({ length: th }, (_, r) =>
    Math.min(
      rowDiff(mid, ty + r, prev, ty + r, tx, xEnd, width, channels),
      rowDiff(mid, ty + r, next, ty + r, tx, xEnd, width, channels),
    ),
  );
  for (const ref of [prev, next]) {
    for (let dy = -16; dy <= 16; dy++) {
      if (dy === 0) continue;
      let sumInt = 0;
      let sumHalf = 0;
      for (let r = 0; r < th; r++) {
        const sy = ty + r + dy;
        let dInt = staticDiffs[r];
        let dHalf = staticDiffs[r];
        if (sy >= 0 && sy < height) {
          dInt = Math.min(dInt, rowDiff(mid, ty + r, ref, sy, tx, xEnd, width, channels));
          if (sy + 1 < height) dHalf = Math.min(dHalf, rowDiffHalf(mid, ty + r, ref, sy, tx, xEnd, width, channels));
        }
        sumInt += dInt;
        sumHalf += dHalf;
      }
      if (sumInt / th < maxDiff || sumHalf / th < maxDiff) return true;
    }
  }
  return false;
}

/**
 * Maximum mean-absolute difference across `tileSize x tileSize` blocks in an
 * interleaved image (`width * height * channels`). Catches small localized
 * transients (such as a 9-pixel bright flash) that average below a whole-frame
 * threshold. During scrolling (`scrolling = true`), ignores tiles whose
 * transient content simply translated vertically from `prev` and into `next`.
 */
function maxTileFlash(prev, mid, next, width, height, channels, tileSize, tileThreshold, ratio, scrolling) {
  let worst = null;
  // Use 50%-overlapping tiles so a small localized patch (such as 3x3 pixels)
  // near a tile boundary sits completely inside at least one tile.
  const step = Math.max(1, Math.floor(tileSize / 2));
  for (let ty = 0; ty < height; ty += step) {
    const yEnd = Math.min(height, ty + tileSize);
    for (let tx = 0; tx < width; tx += step) {
      const xEnd = Math.min(width, tx + tileSize);
      let sumIn = 0;
      let sumOut = 0;
      let sumBack = 0;
      let count = 0;
      for (let y = ty; y < yEnd; y++) {
        for (let x = tx; x < xEnd; x++) {
          const base = (y * width + x) * channels;
          for (let c = 0; c < channels; c++) {
            const p = prev[base + c];
            const m = mid[base + c];
            const n = next[base + c];
            sumIn += Math.abs(p - m);
            sumOut += Math.abs(m - n);
            sumBack += Math.abs(p - n);
            count++;
          }
        }
      }
      if (!count) continue;
      const diffIn = sumIn / count;
      const diffOut = sumOut / count;
      const back = sumBack / count;
      const edge = Math.min(diffIn, diffOut);
      if (edge >= tileThreshold && back < edge * ratio) {
        if (scrolling && matchesVerticalScroll(prev, mid, next, tx, ty, xEnd, yEnd, width, height, channels, edge * 0.5)) {
          continue;
        }
        if (!worst || edge > worst.diff) worst = { diff: edge, back, local: true };
      }
    }
  }
  return worst;
}

/**
 * One- or two-frame flashes in the page: a frame (or pair of frames) that
 * jumps away from both its predecessor and its successor much more than those
 * surrounding frames differ from each other. Using both diff(prev, mid) and
 * diff(mid, next) against diff(prev, next) catches flashes even during smooth
 * scrolling, supports RGB24 frames (catching color-only flashes), and (when
 * width and height are supplied) also checks local tiles so small bright
 * transients cannot hide in a page-wide average.
 */
export function findFlashes(frames, { threshold = 0.3, ratio = 0.3, width = null, height = null, channels = 1, tileSize = 8, tileThreshold = 12 } = {}) {
  const hits = [];
  const checkTiles = Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0;
  for (let i = 1; i + 1 < frames.length; i++) {
    const diffIn = frameDiff(frames[i - 1], frames[i]);
    let matched = null;
    for (const span of [1, 2]) {
      const j = i + span;
      if (j >= frames.length) break;
      const diffOut = frameDiff(frames[i + span - 1], frames[j]);
      const back = frameDiff(frames[i - 1], frames[j]);
      const edge = Math.min(diffIn, diffOut);
      if (edge >= threshold && back < edge * ratio) {
        matched = { frame: i, span, diff: diffIn, back };
        break;
      }
      if (checkTiles) {
        const scrolling = back >= 1.0;
        const local = maxTileFlash(frames[i - 1], frames[i], frames[j], width, height, channels, tileSize, tileThreshold, ratio, scrolling);
        if (local) {
          matched = { frame: i, span, diff: local.diff, back: local.back, local: true };
          break;
        }
      }
    }
    if (matched) {
      hits.push(matched);
      i = matched.frame + matched.span - 1;
    }
  }
  return hits;
}
