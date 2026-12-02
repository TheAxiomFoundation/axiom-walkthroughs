// Pure logic for the walkthrough recorder (record.mjs): scenario checks,
// test-case seeding, caption layout and timing, and result checks. Nothing
// here touches a browser, a file or the network, so vitest covers it
// (lib.test.ts).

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
  // A run sends one to three, so a run starts only with room for four.
  rateMax: 20,
  rateWindowSeconds: 60,
  rateReserve: 4,
});

// The DOM the recorder drives. Each anchor's file is a path in the axiom.org
// repository. lib.test.ts checks that each anchor still appears in the
// component it comes from, against a checkout of axiom.org's master (CI runs it
// nightly), so an app change that would break a recording fails here within a
// day.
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
  { file: "src/components/axiom/graph-viewer/household-composer.tsx", text: "<label key={`${item.id}:${field.name}`}><span>", why: "fact label" },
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
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Lower-case letters and digits only: a form label and the input or rule name
 *  it humanizes compare equal ("Applicable Statute Of Limitations Has Expired"
 *  and applicable_statute_of_limitations_has_expired). */
export function normalizeName(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** The repository and path of an encoding's companion tests, derived for
 *  rulespec-us ids (us:regulations/42-cfr/435/554 ->
 *  us/regulations/42-cfr/435/554.test.yaml). Other repos lay out their paths
 *  differently, so their scenarios name the repo and path. */
export function defaultTestsSource(file) {
  const match = /^us:(.+)$/.exec(file);
  if (!match) return null;
  return { repo: "TheAxiomFoundation/rulespec-us", path: `us/${match[1]}.test.yaml` };
}

export function testsUrl({ repo, ref, path }) {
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
  if (typeof base !== "string" || !/^https?:\/\//.test(base)) problems.push("base: give an http(s) origin");

  const video = { ...DEFAULTS };
  if (raw.video !== undefined) {
    if (!isObject(raw.video)) problems.push("video: give a mapping");
    else {
      const keys = { width: "width", height: "height", band: "band", font_size: "fontSize", line_gap: "lineGap", max_line: "maxLine", single_line_max: "singleLineMax", settle: "settle", fps: "fps", rule_height: "ruleHeight", side_margin: "sideMargin" };
      const colors = { band_color: "bandColor", text_color: "textColor", rule_color: "ruleColor" };
      for (const [key, value] of Object.entries(raw.video)) {
        if (key in colors) {
          if (typeof value !== "string" || !/^#[0-9a-fA-F]{6}$/.test(value)) problems.push(`video.${key}: give a colour as "#rrggbb"`);
          else video[colors[key]] = value;
        } else if (!(key in keys)) problems.push(`video.${key}: unknown option (known: ${[...Object.keys(keys), ...Object.keys(colors)].join(", ")})`);
        else if (!isNumber(value) || value < 0) problems.push(`video.${key}: give a non-negative number`);
        else video[keys[key]] = value;
      }
      if (!(Number.isInteger(video.fps) && video.fps >= 1 && video.fps <= 60)) problems.push("video.fps: give a whole number from 1 to 60");
      if (!Number.isInteger(video.ruleHeight)) problems.push("video.rule_height: give a whole number of pixels");
    }
  }
  if (2 * video.fontSize + video.lineGap > video.band - video.ruleHeight) problems.push(`video.band: ${video.band} px is too short for two caption lines (2 x ${video.fontSize} + ${video.lineGap}) under a ${video.ruleHeight} px rule`);

  const rules = {};
  if (!isObject(raw.rules) || Object.keys(raw.rules).length === 0) problems.push("rules: name at least one rule to open");
  else {
    for (const [key, spec] of Object.entries(raw.rules)) {
      const where = `rules.${key}`;
      if (!isObject(spec)) { problems.push(`${where}: give file and rule`); continue; }
      const { file, rule, period, tests, ...rest } = spec;
      for (const extra of Object.keys(rest)) problems.push(`${where}.${extra}: unknown option`);
      if (typeof file !== "string" || !/^[a-z]{2}(-[a-z]{2})?:[^#\s]+$/.test(file)) problems.push(`${where}.file: give a file legal id such as us:regulations/12-cfr/1006/26`);
      if (typeof rule !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(rule)) problems.push(`${where}.rule: give the rule's name`);
      if (period !== undefined && (typeof period !== "string" || !MONTH.test(period))) problems.push(`${where}.period: give a month as "YYYY-MM" (quoted)`);
      let testsSource = null;
      if (tests !== undefined) {
        if (!isObject(tests)) problems.push(`${where}.tests: give repo, ref and path, or path alone for a local file`);
        else {
          const derived = typeof file === "string" ? defaultTestsSource(file) : null;
          testsSource = { repo: tests.repo ?? derived?.repo ?? null, ref: tests.ref ?? null, path: tests.path ?? derived?.path ?? null, local: tests.local ?? null };
          if (testsSource.local !== null && typeof testsSource.local !== "string") problems.push(`${where}.tests.local: give a path relative to the scenario file`);
          if (testsSource.local === null) {
            if (!testsSource.repo || !testsSource.path) problems.push(`${where}.tests: give repo and path (derived only for us: ids)`);
            if (typeof testsSource.ref !== "string" || !/^[0-9a-f]{7,40}$/.test(testsSource.ref)) problems.push(`${where}.tests.ref: pin a commit sha, so the seeded facts can't drift`);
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
    const lines = splitCaption(text, video);
    if (lines.some((line) => line.length > video.maxLine)) problems.push(`captions.${id}: does not fit two lines of ${video.maxLine} characters (${lines.map((l) => l.length).join(" + ")})`);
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
      if (typeof captionId !== "string" || !(captionId in captions)) problems.push(`${where}.caption: "${captionId}" is not in captions`);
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
        if (typeof arg !== "string" || !(arg in rules)) problems.push(`${where}.open: "${arg}" is not in rules`);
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
        if (typeof arg !== "string" || !MONTH.test(arg)) problems.push(`${where}.month: give a month as "YYYY-MM" (quoted)`);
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
            if (rule !== null && rules[rule] && !(rules[rule].rule in expect)) problems.push(`${where}.run.expect: name the open rule (${rules[rule].rule}); the result panel headlines it`);
          }
        }
        if (caseName !== undefined && (typeof caseName !== "string" || (rule !== null && !rules[rule]?.tests))) problems.push(`${where}.run.case: needs a case name and a tests source on the open rule`);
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

/** Bare names from a companion-test key: "<file>#input.<name>" or "<file>#<name>". */
function bareName(key) {
  const hash = String(key).lastIndexOf("#");
  const tail = hash >= 0 ? String(key).slice(hash + 1) : String(key);
  return tail.startsWith("input.") ? tail.slice("input.".length) : tail;
}

function expectedValue(value) {
  if (value === "holds") return true;
  if (value === "not_holds") return false;
  return value;
}

/**
 * One case from a parsed .test.yaml (a list of { name, period, input, output }),
 * with input and output keys reduced to bare names and holds/not_holds read as
 * true/false.
 */
export function resolveCase(doc, caseName) {
  const cases = Array.isArray(doc) ? doc : Array.isArray(doc?.cases) ? doc.cases : null;
  if (!cases) throw new Error("the tests file is not a list of cases");
  const found = cases.filter((item) => item?.name === caseName);
  if (found.length !== 1) throw new Error(`the tests file has ${found.length} cases named "${caseName}"`);
  const item = found[0];
  const inputs = {};
  for (const [key, value] of Object.entries(item.input ?? {})) inputs[bareName(key)] = value;
  const outputs = {};
  for (const [key, value] of Object.entries(item.output ?? {})) outputs[bareName(key)] = expectedValue(value);
  const period = item.period === undefined || item.period === null ? null : String(item.period);
  return { name: caseName, period, inputs, outputs };
}

/** The input names that feed a rule in a compose graph, through every rule it
 *  depends on. */
export function feedingInputs(graph, ruleLegalId) {
  const rules = new Map((graph?.rules ?? []).map((rule) => [rule.legalId, rule]));
  const inputs = new Map((graph?.inputs ?? []).map((input) => [input.legalId, input.name]));
  const names = new Set();
  const seen = new Set();
  const visit = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const rule = rules.get(id);
    if (!rule) return;
    for (const dep of rule.inputDeps ?? []) names.add(inputs.get(dep) ?? bareName(dep));
    for (const dep of rule.ruleDeps ?? []) visit(dep);
  };
  visit(ruleLegalId);
  return names;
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

/** Maps scenario fact keys (form labels or input names) to input names among
 *  those that feed the rule. Returns { facts: { inputName: value }, problems }. */
export function matchFacts(facts, feeding) {
  const byNorm = new Map();
  for (const name of feeding) {
    const norm = normalizeName(name);
    byNorm.set(norm, [...(byNorm.get(norm) ?? []), name]);
  }
  const out = {};
  const problems = [];
  for (const [key, value] of Object.entries(facts)) {
    const hits = byNorm.get(normalizeName(key)) ?? [];
    if (hits.length !== 1) problems.push(hits.length ? `"${key}" matches ${hits.length} inputs (${hits.join(", ")})` : `"${key}" does not feed the rule`);
    else out[hits[0]] = value;
  }
  return { facts: out, problems };
}

/** A case's facts limited to the inputs that feed the rule; with skipFalse,
 *  false and 0 answers are left for the engine's defaults. */
export function caseFacts(resolved, feeding, { skipFalse = false } = {}) {
  const facts = {};
  const dropped = [];
  for (const [name, value] of Object.entries(resolved.inputs)) {
    if (!feeding.has(name)) { dropped.push(name); continue; }
    if (skipFalse && (value === false || value === 0)) continue;
    facts[name] = value;
  }
  return { facts, dropped };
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
  if (!headline) return false;
  return normalizeName(headline.label) === normalizeName(ruleName) && String(headline.value).trim() === formatValue(expected);
}

/**
 * The calculation a run's answer came from. A run can send several calculate
 * requests (a check of the root, then a traced request); the answer is the
 * last successful one whose outputs name the rule, preferring requests that
 * asked for it by name.
 */
export function pickCalculation(exchanges, ruleName) {
  const usable = exchanges.filter((item) => item.status === 200 && item.outputs && Object.hasOwn(item.outputs, ruleName));
  const named = usable.filter((item) => Array.isArray(item.variables) && item.variables.includes(ruleName));
  const chosen = (named.length ? named : usable).at(-1);
  return chosen ?? null;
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
 * Problems with the facts a run sent, given what the form shows. expected
 * maps each fact the scenario set on the open rule to controlAnswer() of its
 * control; sent is the request's facts (keys may be legal ids); applied is the
 * response's applied list, or null when the response has none. A fact left at
 * its default (the engine's own, which the form names) needs nothing; every
 * other fact must travel with the value the form shows and, when the response
 * lists them, be applied.
 */
export function sentFactProblems(expected, sent, applied) {
  const problems = [];
  const sentByName = new Map(Object.entries(sent ?? {}).map(([key, value]) => [bareName(key), value]));
  const appliedNames = Array.isArray(applied) ? new Set(applied.map(bareName)) : null;
  for (const [name, answer] of Object.entries(expected)) {
    if (answer.isDefault) continue;
    const has = sentByName.has(name);
    const value = sentByName.get(name);
    if (!has) problems.push(`${name}: the field shows ${JSON.stringify(answer.value)}, but the run didn't send it`);
    else if (!valuesEqual(value, answer.value)) problems.push(`${name}: the field shows ${JSON.stringify(answer.value)}, but the run sent ${JSON.stringify(value)}`);
    else if (appliedNames && !appliedNames.has(name)) problems.push(`${name}: the run sent it, but the engine didn't apply it`);
  }
  return problems;
}

/**
 * Checks the result table against the facts the run sent. answers maps each
 * fact the scenario set on the open rule to controlAnswer() of its control;
 * rows are the table's { label, value } texts. A sent fact's row must show the
 * value sent. A fact left at its default goes unsent, and the table may call
 * it "Not reported" (axiom.org#438); that is noted, not failed. A fact with no
 * row (an input deeper than the rule's own) is noted too. `show` lists the
 * labels of the rows a viewer should see: the sent facts'.
 */
export function resultRowProblems(answers, rows) {
  const byName = new Map();
  for (const row of rows) byName.set(normalizeName(row.label), [...(byName.get(normalizeName(row.label)) ?? []), row]);
  const out = { problems: [], show: [], notReported: [], missing: [] };
  for (const [name, answer] of Object.entries(answers)) {
    const matches = byName.get(normalizeName(name)) ?? [];
    if (matches.length > 1) {
      out.problems.push(`${name}: ${matches.length} result rows carry this label, so the take can't tell which one shows it`);
      continue;
    }
    const row = matches[0];
    if (!row) {
      out.missing.push(name);
      continue;
    }
    if (answer.isDefault) {
      if (row.value === formatValue(undefined)) out.notReported.push(name);
      continue;
    }
    out.show.push(row.label);
    if (!tableShows(row.value, answer.value)) out.problems.push(`${name}: the result table shows ${JSON.stringify(row.value)}, not ${JSON.stringify(formatValue(answer.value))}`);
  }
  return out;
}

function tableShows(text, value) {
  if (typeof value === "number") {
    const shown = Number(String(text).replace(/,/g, ""));
    return Number.isFinite(shown) && shown === value;
  }
  return text === formatValue(value);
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
  const allowed = rateMax - rateReserve;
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
    if (to !== null && to - from < 1e-6) return;
    windows.push({ id: event.id, text: event.text, from, to });
  });
  return windows;
}

/** Problems with a timeline: overlap, disorder, or a window that ends before it starts. */
export function timelineProblems(timeline) {
  const problems = [];
  timeline.forEach((window, i) => {
    if (window.to !== null && !(window.to > window.from)) problems.push(`${window.id}: ends at ${window.to} before it starts at ${window.from}`);
    const next = timeline[i + 1];
    if (next && (window.to === null || window.to > next.from + 1e-9)) problems.push(`${window.id} overlaps ${next.id}`);
    if (window.to === null && next) problems.push(`${window.id} runs to the end but ${next.id} follows`);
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
export function captionFilters(timeline, { width, height, band, fontSize, lineGap, font, singleLineMax, maxLine, bandColor, textColor, ruleColor, ruleHeight }, textPath) {
  const filters = [`pad=${width}:${height + band}:0:0:color=${ffColor(bandColor)}`];
  if (ruleHeight > 0) filters.push(`drawbox=x=0:y=${height}:w=${width}:h=${ruleHeight}:color=${ffColor(ruleColor)}:t=fill`);
  const textFiles = [];
  timeline.forEach((window, i) => {
    const lines = splitCaption(window.text, { singleLineMax, maxLine });
    const blockHeight = lines.length * fontSize + (lines.length - 1) * lineGap;
    const enable = window.to === null ? `gte(t,${window.from.toFixed(3)})` : `gte(t,${window.from.toFixed(3)})*lt(t,${window.to.toFixed(3)})`;
    lines.forEach((line, j) => {
      const file = textPath(i, j);
      textFiles.push({ path: file, text: line });
      const y = height + ruleHeight + Math.round((band - ruleHeight - blockHeight) / 2) + j * (fontSize + lineGap);
      filters.push(`drawtext=fontfile=${filterEscape(font)}:textfile=${filterEscape(file)}:expansion=none:fontsize=${fontSize}:fontcolor=${ffColor(textColor)}:x=(w-text_w)/2:y=${y}:enable='${enable}'`);
    });
  });
  return { filters, textFiles };
}

/**
 * Advance widths from a TrueType or OpenType font file's bytes (its head, hhea,
 * hmtx and cmap tables), to measure caption lines in the font ffmpeg draws
 * them with. Returns { unitsPerEm, glyph, advance }: glyph(codePoint) is the
 * glyph id, 0 when the font has none; advance(glyphId) is in font units.
 */
export function fontMetrics(bytes) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = bytes.byteLength >= 12 ? data.getUint32(0) : 0;
  // TrueType (0x00010000 or "true") or OpenType CFF ("OTTO").
  if (![0x00010000, 0x74727565, 0x4f54544f].includes(signature)) {
    const kind = { 0x74746366: "a font collection (.ttc)", 0x774f4646: "a WOFF font", 0x774f4632: "a WOFF2 font" }[signature] ?? "not a TrueType or OpenType font";
    throw new Error(`the caption font is ${kind}; name a single .ttf or .otf file`);
  }
  const tables = {};
  for (let i = 0; i < data.getUint16(4); i++) {
    const at = 12 + i * 16;
    const tag = String.fromCharCode(data.getUint8(at), data.getUint8(at + 1), data.getUint8(at + 2), data.getUint8(at + 3));
    tables[tag] = data.getUint32(at + 8);
  }
  for (const tag of ["head", "hhea", "hmtx", "cmap"]) if (tables[tag] === undefined) throw new Error(`the font has no ${tag} table`);
  const unitsPerEm = data.getUint16(tables.head + 18);
  const numberOfHMetrics = data.getUint16(tables.hhea + 34);
  // Glyphs past the last full metric share its advance.
  const advance = (glyphId) => data.getUint16(tables.hmtx + 4 * Math.min(glyphId, numberOfHMetrics - 1));

  // A Unicode cmap subtable: format 12 (all of Unicode) if there is one, else
  // format 4 (the Basic Multilingual Plane).
  const subtables = [];
  for (let i = 0; i < data.getUint16(tables.cmap + 2); i++) {
    const at = tables.cmap + 4 + i * 8;
    const platform = data.getUint16(at);
    const encoding = data.getUint16(at + 2);
    const offset = tables.cmap + data.getUint32(at + 4);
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
  return { unitsPerEm, glyph, advance };
}

/** A line's width in pixels at fontSize, and the characters the font has no glyph for. */
export function textWidth(text, metrics, fontSize) {
  let units = 0;
  const missing = [];
  for (const ch of text) {
    const id = metrics.glyph(ch.codePointAt(0));
    if (id === 0) missing.push(ch);
    units += metrics.advance(id);
  }
  return { width: (units * fontSize) / metrics.unitsPerEm, missing };
}

/**
 * Measures each caption's lines, split as the band shows them, in the caption
 * font. A line wider than the video less video.sideMargin at either side, or a
 * character the font has no glyph for (ffmpeg would draw a box), is a problem.
 * Widths sum the glyphs' advances and leave out kerning, so they can differ
 * slightly from the drawn line; the margin absorbs that.
 */
export function captionFit(captions, video, metrics) {
  const room = video.width - 2 * video.sideMargin;
  const lines = [];
  const problems = [];
  for (const [id, text] of Object.entries(captions)) {
    for (const line of splitCaption(text, video)) {
      const { width, missing } = textWidth(line, metrics, video.fontSize);
      lines.push({ id, text: line, width: Math.round(width) });
      if (Math.round(width) > room) problems.push(`captions.${id}: "${line}" is ${Math.round(width)} px wide; the band leaves ${room} px (video.side_margin is ${video.sideMargin} px at each side)`);
      if (missing.length) problems.push(`captions.${id}: the caption font has no glyph for ${[...new Set(missing)].map((ch) => JSON.stringify(ch)).join(", ")}`);
    }
  }
  return { room, lines, problems };
}

/** When to take each caption's still from the finished video: inside its
 *  window, up to 2.5 s in (results have settled by then). */
export function stillTimes(timeline, duration) {
  return timeline.map((window) => {
    const end = Math.min(window.to ?? duration, duration);
    const t = window.from + Math.min((end - window.from) / 2, 2.5);
    return { id: window.id, t: Math.max(0, Math.min(t, duration - 0.05)) };
  });
}

/**
 * An ffconcat list that plays the screencast's frames on the video's clock.
 * Frames are { file, t }, t in seconds on the take's clock, in order; Chrome
 * sends one only when the page changes, so each holds until the next. The
 * video runs from `from` to `to`: the frame showing at `from` opens it.
 */
export function concatList(frames, from, to) {
  if (!(to > from)) throw new Error(`the video would end (${to}) before it starts (${from})`);
  let first = 0;
  for (let i = 0; i < frames.length; i++) if (frames[i].t <= from) first = i;
  const kept = frames.slice(first).filter((frame, i) => i === 0 || frame.t < to);
  if (!kept.length) throw new Error("the screencast sent no frames");
  const quote = (file) => `'${file.replace(/'/g, "'\\''")}'`;
  const lines = ["ffconcat version 1.0"];
  kept.forEach((frame, i) => {
    const start = i === 0 ? from : frame.t;
    const end = i + 1 < kept.length ? kept[i + 1].t : to;
    if (end - start <= 0) return;
    lines.push(`file ${quote(frame.file)}`, `duration ${(end - start).toFixed(6)}`);
  });
  // The concat demuxer drops the last entry's duration unless the file repeats.
  lines.push(`file ${quote(kept[kept.length - 1].file)}`);
  return `${lines.join("\n")}\n`;
}

/** Mean absolute difference of two equal-length 8-bit grey frames. */
export function frameDiff(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

/**
 * One- or two-frame flashes in the page: a frame that differs from the one
 * before it while the frame one or two later matches that earlier frame
 * again. (Playwright's own recording blinked this way at each VP8 keyframe,
 * every 5.12 s.) Returns [{ frame, span, diff, back }], frame 0-based.
 * The defaults suit 160x90 grey frames: on three takes made that way the
 * flashes measured 0.32 to 0.94 against the frame before and 0.01 to 0.21
 * against the frame after, and nothing else in them matched.
 */
export function findFlashes(frames, { threshold = 0.3, ratio = 0.3 } = {}) {
  const hits = [];
  for (let i = 1; i + 1 < frames.length; i++) {
    const diff = frameDiff(frames[i - 1], frames[i]);
    if (diff < threshold) continue;
    for (const span of [1, 2]) {
      const j = i + span;
      if (j >= frames.length) break;
      const back = frameDiff(frames[i - 1], frames[j]);
      if (back < diff * ratio) {
        hits.push({ frame: i, span, diff, back });
        i = j - 1;
        break;
      }
    }
  }
  return hits;
}
