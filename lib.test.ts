import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULTS,
  SOURCE_ANCHORS,
  ScenarioError,
  buildTimeline,
  captionFilters,
  captionFit,
  captureIntervals,
  captureProblems,
  caseFacts,
  centerScroll,
  composeApiUrl,
  concatList,
  controlAnswer,
  defaultTestsSource,
  directDependencies,
  expectedCaseOutputs,
  feedingInputs,
  filterEscape,
  findFlashes,
  focusProblems,
  fontMetrics,
  formatValue,
  frameDiff,
  freshHeadlineMatches,
  headlineMatches,
  isRegressionScenario,
  isValidOrigin,
  matchFacts,
  matchSelectOption,
  normalizeName,
  normalizeScenario,
  pickCalculation,
  pickRunResult,
  rateWait,
  resolveCase,
  resolveRecorderScenario,
  resolveScenarioInput,
  resultRowProblems,
  revealScroll,
  rootInputsApiUrl,
  ruleUrl,
  sampleFrames,
  scrollMillis,
  sentFactProblems,
  settledRootDefault,
  splitCaption,
  stillTimes,
  testsUrl,
  textWidth,
  timelineProblems,
  valuesEqual,
  warmupRules,
} from "./lib.mjs";
import { saveTake, startCapture } from "./take.mjs";

// Vitest runs from the repository root. The anchor check reads the app's
// source from a checkout of axiom.org: AXIOM_APP, else ./app. CI checks out
// master there; without a checkout the check fails in CI and skips locally.
const ROOT = process.cwd();
const SCENARIOS = path.join(ROOT, "scenarios");
const APP = path.resolve(ROOT, process.env.AXIOM_APP ?? "app");
const HAVE_APP = fs.existsSync(path.join(APP, "src/components"));

// The smallest valid scenario; tests override one part at a time.
const base = () => ({
  name: "demo",
  rules: { r: { file: "us:regulations/12-cfr/1006/26", rule: "legal_action_prohibited" } },
  captions: { title: "A title", result: "The result (True)" },
  steps: [
    { open: "r", caption: "title" },
    { tab: "Run" },
    { set: { "Debt Collector Action Concerns Consumer": true } },
    { run: { expect: { legal_action_prohibited: true } }, caption: "result" },
  ],
});

const problemsOf = (raw: unknown) => {
  try {
    normalizeScenario(raw);
    return [];
  } catch (err) {
    if (err instanceof ScenarioError) return err.problems;
    throw err;
  }
};

describe("scenario input paths", () => {
  it("resolves in-root files and rejects traversal or symlink escapes", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-inputs-"));
    try {
      const repo = fs.realpathSync(scratch);
      const scenarios = path.join(repo, "scenarios");
      const nested = path.join(scenarios, "nested");
      const external = path.join(repo, "scenarios-private");
      fs.mkdirSync(nested, { recursive: true });
      fs.mkdirSync(path.join(external, "deeper"), { recursive: true });
      const scenario = path.join(nested, "take.yaml");
      const fixture = path.join(scenarios, "cases.yaml");
      const outside = path.join(external, "cases.yaml");
      for (const file of [scenario, fixture, outside]) fs.writeFileSync(file, "");
      fs.symlinkSync(scenario, path.join(scenarios, "alias.yaml"));
      fs.symlinkSync(outside, path.join(scenarios, "escaped.yaml"));
      fs.symlinkSync(path.join(external, "deeper"), path.join(scenarios, "redirect"));

      expect(resolveScenarioInput(scenarios, "scenarios/alias.yaml", repo)).toBe(scenario);
      expect(resolveRecorderScenario(repo, scenario)).toEqual({ root: scenarios, file: scenario });
      expect(resolveScenarioInput(scenarios, "../cases.yaml", nested)).toBe(fixture);
      expect(resolveRecorderScenario(repo, outside)).toEqual({ root: external, file: outside });

      expect(() => resolveScenarioInput(scenarios, "scenarios/../scenarios-private/cases.yaml", repo)).toThrow(/inside/);
      expect(() => resolveScenarioInput(scenarios, "../../scenarios-private/cases.yaml", nested)).toThrow(/inside/);
      expect(() => resolveScenarioInput(scenarios, outside)).toThrow(/inside/);
      expect(() => resolveScenarioInput(scenarios, "escaped.yaml")).toThrow(/inside/);
      expect(() => resolveScenarioInput(scenarios, "../redirect/../cases.yaml", nested)).toThrow(/inside/);
      expect(() => resolveRecorderScenario(repo, path.join(scenarios, "escaped.yaml"))).toThrow(/inside/);
      expect(() => resolveScenarioInput(scenarios, "nested")).toThrow(/must be a file/);

      const linkedRoot = path.join(repo, "linked-root");
      fs.symlinkSync(external, linkedRoot);
      expect(() => resolveScenarioInput(linkedRoot, "cases.yaml")).toThrow(/root must be a directory/);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("uses a generated basename for each distinct warm-up rule in open order", () => {
    const alias = "x/../../escape\nwith a line break";
    const spec = base();
    const scenario = normalizeScenario({
      ...spec,
      rules: { ...spec.rules, [alias]: spec.rules.r },
      captions: {},
      steps: [{ open: alias }, { tab: "Run" }, { open: "r" }, { open: alias }],
    });
    expect(warmupRules(scenario.steps)).toEqual([
      { key: alias, errorScreenshot: "warmup-1-error.png" },
      { key: "r", errorScreenshot: "warmup-2-error.png" },
    ]);
  });
});

describe("the app DOM the recorder drives", () => {
  it("has an axiom.org checkout to read in CI", () => {
    if (process.env.CI) expect(HAVE_APP, `no axiom.org checkout at ${APP}; set AXIOM_APP`).toBe(true);
  });

  it.skipIf(!HAVE_APP).each(SOURCE_ANCHORS.map((anchor) => [anchor.why, anchor]))("%s is still in the app source", (_why, anchor) => {
    const source = fs.readFileSync(path.join(APP, anchor.file), "utf8");
    expect(source, `axiom.org's ${anchor.file} no longer contains ${anchor.text}; update SELECTORS in lib.mjs`).toContain(anchor.text);
  });

  it.skipIf(!HAVE_APP)("keeps the nested selector structures the recorder queries", () => {
    const resultExplanation = fs.readFileSync(path.join(APP, "src/components/axiom/graph-viewer/result-explanation.tsx"), "utf8");
    const overviewBlock = resultExplanation.match(/<section className="result-overview"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "";
    const overviewBody = overviewBlock.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] ?? "";
    expect(overviewBody).toMatch(/<tr[^>]*><th scope="row"><span>\{label\(key\)\}<\/span>[\s\S]*?<td className="result-calculation-value">\{format\(displayValue\(key\)\)\}<\/td>/);
    const reviewBlock = resultExplanation.match(/<details className="result-review-section result-input-review">([\s\S]*?)<\/details>/)?.[1] ?? "";
    const reviewSection = reviewBlock.match(/<section aria-label="Inputs to review">([\s\S]*?)<\/section>/)?.[1] ?? "";
    expect(reviewSection).toMatch(/<div className="result-input" key=\{inputId\}><span>[\s\S]*?<\/span><strong>\{format\(displayValue\(inputId\)\)\}<\/strong>/);
    expect(resultExplanation).toMatch(/<h3 className="result-summary"><span>\{label\}<\/span><strong>\{format\(displayValue\(id\)\)\}<\/strong><\/h3>/);

    const ruleWorkspace = fs.readFileSync(path.join(APP, "src/components/axiom/graph-viewer/rule-workspace.tsx"), "utf8");
    const navBlock = ruleWorkspace.match(/<nav[^>]*aria-label="Workspace views"[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? "";
    expect(navBlock).toContain("<button");

    const composer = fs.readFileSync(path.join(APP, "src/components/axiom/graph-viewer/household-composer.tsx"), "utf8");
    expect(composer).toMatch(/<label key=\{\`\$\{item\.id\}:\$\{field\.name\}\`\}><span>\{humanizeRuleName\(field\.label\)\}<\/span>\{renderControl\(field, item\.member\)\}<\/label>/);
  });
});

describe("checked-in scenarios", () => {
  const files = fs.readdirSync(SCENARIOS, { recursive: true }).filter((file) => file.endsWith(".yaml"));

  it("include the regression scenario", () => {
    expect(files).toContain("reg-f-1006.yaml");
  });

  it.each(files)("%s is valid and named after its file", (file) => {
    const scenario = normalizeScenario(yaml.load(fs.readFileSync(path.join(SCENARIOS, file), "utf8")));
    expect(`${scenario.name}.yaml`).toBe(path.basename(file));
  });

  it.each(files)("%s's captions fit the band in the caption font", (file) => {
    const scenario = normalizeScenario(yaml.load(fs.readFileSync(path.join(SCENARIOS, file), "utf8")));
    const metrics = fontMetrics(fs.readFileSync(path.join(ROOT, DEFAULTS.captionFont)));
    expect(captionFit(scenario.captions, scenario.video, metrics).problems).toEqual([]);
  });

  it("select regression scenarios via YAML parsing, even with trailing comments", () => {
    expect(isRegressionScenario(yaml.load("name: a\nregression: true # nightly\n"))).toBe(true);
    expect(isRegressionScenario(yaml.load("name: a\nregression: false\n"))).toBe(false);
    expect(isRegressionScenario(yaml.load("name: a\n"))).toBe(false);
  });

  it("the Reg F scenario keeps the demo's order, timing and results", () => {
    const scenario = normalizeScenario(yaml.load(fs.readFileSync(path.join(SCENARIOS, "reg-f-1006.yaml"), "utf8")));
    expect(scenario.regression).toBe(true);
    expect(scenario.steps.map((step) => [step.kind, step.caption, step.captionWhen, step.lead, step.hold])).toEqual([
      ["open", "t26", "after", null, 4.6],
      ["tab", "run26", "before", 1.2, 1.6],
      ["set", "facts26", "before", 0.9, 1.2],
      ["run", "res26", "after", null, 4.8],
      ["edit_inputs", "flip26", "before", 0.9, 0],
      ["set", null, null, null, 1.2],
      ["run", "res26b", "after", null, 4.8],
      ["open", "t38", "after", null, 4.6],
      ["tab", "facts38", "before", 1.0, 1.2],
      ["set", null, null, null, 1.2],
      ["run", "res38", "after", null, 5.5],
    ]);
    const runs = scenario.steps.filter((step) => step.kind === "run").map((step) => step.arg.expect);
    expect(runs).toEqual([{ legal_action_prohibited: true }, { legal_action_prohibited: false }, { dispute_collection_must_cease: true }]);
  });
});

describe("normalizeScenario", () => {
  it("fills defaults and tags each step with the open rule", () => {
    const scenario = normalizeScenario(base());
    expect(scenario.base).toBe(DEFAULTS.base);
    expect(scenario.title).toBe("demo");
    expect(scenario.rules.r.legalId).toBe("us:regulations/12-cfr/1006/26#legal_action_prohibited");
    expect(scenario.steps.map((step) => step.rule)).toEqual(["r", "r", "r", "r"]);
    expect(scenario.steps[0]).toMatchObject({ captionWhen: "after", hold: DEFAULTS.openHold });
    expect(scenario.steps[1]).toMatchObject({ caption: null, hold: 0 });
    expect(scenario.steps[3]).toMatchObject({ captionWhen: "after", hold: DEFAULTS.runHold });
  });

  it("shows a caption before an action, after a lead", () => {
    const raw = base();
    raw.steps[1] = { tab: "Run", caption: "result", lead: 0.4 } as never;
    raw.steps[3] = { run: { expect: { legal_action_prohibited: true } } } as never;
    expect(normalizeScenario(raw).steps[1]).toMatchObject({ captionWhen: "before", lead: 0.4 });
  });

  it("encodes at 25 fps unless the scenario says otherwise", () => {
    expect(normalizeScenario(base()).video.fps).toBe(25);
    expect(normalizeScenario({ ...base(), video: { fps: 30 } }).video.fps).toBe(30);
    expect(problemsOf({ ...base(), video: { fps: 0 } })).toEqual(["video.fps: give a whole number from 1 to 60"]);
    expect(problemsOf({ ...base(), video: { fps: 29.97 } })).toEqual(["video.fps: give a whole number from 1 to 60"]);
  });

  it("styles the band from the site's tokens unless the scenario says otherwise", () => {
    expect(normalizeScenario(base()).video).toMatchObject({ bandColor: "#1c1917", textColor: "#faf9f6", ruleColor: "#92400e", ruleHeight: 4, sideMargin: 64 });
    expect(normalizeScenario({ ...base(), video: { band_color: "#000000", rule_height: 0, side_margin: 40 } }).video).toMatchObject({ bandColor: "#000000", ruleHeight: 0, sideMargin: 40 });
    expect(problemsOf({ ...base(), video: { text_color: "white" } })).toEqual(['video.text_color: give a colour as "#rrggbb"']);
    expect(problemsOf({ ...base(), video: { rule_color: "#fff" } })).toEqual(['video.rule_color: give a colour as "#rrggbb"']);
    expect(problemsOf({ ...base(), video: { rule_height: 2.5 } })).toEqual(["video.rule_height: give a whole number of pixels"]);
    expect(problemsOf({ ...base(), video: { band: 70 } })).toEqual([expect.stringContaining("video.band: 70 px is too short for two caption lines")]);
  });

  it("takes video options and checks captions against them", () => {
    const raw = { ...base(), video: { max_line: 20, single_line_max: 10 } };
    expect(problemsOf(raw)).toEqual([]);
    raw.captions.title = "A caption that is much too long for two short lines";
    expect(problemsOf(raw)).toEqual([expect.stringContaining("captions.title: does not fit two lines of 20")]);
  });

  it.each([
    ["an unknown step key", (raw: any) => { raw.steps[1].click = "x"; }, "steps[1].click: unknown key"],
    ["two actions in one step", (raw: any) => { raw.steps[1].pause = 1; }, "steps[1]: give exactly one action"],
    ["a caption no step shows", (raw: any) => { raw.captions.spare = "Spare"; }, "captions.spare: no step shows it"],
    ["a missing caption", (raw: any) => { raw.steps[1].caption = "nope"; }, 'steps[1].caption: "nope" is not in captions'],
    ["an inherited prototype caption name", (raw: any) => { raw.steps[1].caption = "toString"; }, 'steps[1].caption: "toString" is not in captions'],
    ["an inherited prototype rule name", (raw: any) => { raw.steps[0].open = "constructor"; }, 'steps[0].open: "constructor" is not in rules'],
    ["a first step that isn't open", (raw: any) => { raw.steps.unshift({ pause: 1 }); }, "steps[0]: the first step opens a rule"],
    ["a run that doesn't name the open rule", (raw: any) => { raw.steps[3].run = { expect: { other: true } }; }, "name the open rule (legal_action_prohibited)"],
    ["expect and case together", (raw: any) => { raw.steps[3].run.case = "x"; }, "give expect or case, not both"],
    ["a lead on a step captioned after", (raw: any) => { raw.steps[3].lead = 1; }, "steps[3].lead: only an action whose caption shows before it"],
    ["an unknown tab", (raw: any) => { raw.steps[1].tab = "Code"; }, "steps[1].tab: give Graph, Read, Relationships or Run"],
    ["an unquoted month", (raw: any) => { raw.steps[1] = { month: 202701 }; }, 'steps[1].month: give a month as "YYYY-MM"'],
    ["a month outside 1900–2199", (raw: any) => { raw.steps[1] = { month: "1899-01" }; }, "1900–2199"],
    ["a rule period outside 1900–2199", (raw: any) => { raw.rules.r.period = "2200-01"; }, "1900–2199"],
    ["an incomplete base origin", (raw: any) => { raw.base = "https://"; }, "base: give an http(s) origin"],
    ["a zero font_size and tiny band", (raw: any) => { raw.video = { band: 4, font_size: 0, line_gap: 0 }; }, "video.font_size: give a positive whole number"],
    ["fractional viewport dimensions", (raw: any) => { raw.video = { width: 1280.5, height: 720.2 }; }, "video.width: give an even positive integer"],
    ["zero viewport dimensions", (raw: any) => { raw.video = { width: 0, height: 0 }; }, "video.height: give a positive integer"],
    ["a fact with a list value", (raw: any) => { raw.steps[2].set = { a: [1] }; }, "steps[2].set.a: give true, false, a number or an option label"],
    ["set_case without a tests source", (raw: any) => { raw.steps[2] = { set_case: "x" }; }, "steps[2].set_case: rules.r has no tests source"],
    ["an unpinned tests ref", (raw: any) => { raw.rules.r.tests = { ref: "main" }; }, "rules.r.tests.ref: pin a commit sha"],
    ["a file id with a rule in it", (raw: any) => { raw.rules.r.file = "us:regulations/12-cfr/1006/26#x"; }, "rules.r.file: give a file legal id"],
    ["a caption with a line break", (raw: any) => { raw.captions.title = "Two\nlines"; }, "captions.title: no leading, trailing, doubled or line-break whitespace"],
    ["a name that isn't file-safe", (raw: any) => { raw.name = "My Video"; }, "name: give a lower-case file-safe name"],
  ])("rejects %s", (_what, change, message) => {
    const raw = base();
    change(raw);
    expect(problemsOf(raw).join("\n")).toContain(message);
  });

  it("lists every problem at once", () => {
    const raw: any = base();
    raw.steps[1].click = "x";
    raw.captions.spare = "Spare";
    expect(problemsOf(raw)).toHaveLength(2);
  });

  it("derives the tests path for a rulespec-us file and needs only a ref", () => {
    const raw: any = base();
    raw.rules.r.tests = { ref: "1aaae575b7455f77a6ec082ad1e12d46fd774344" };
    raw.steps[2] = { set_case: "base case" };
    expect(normalizeScenario(raw).rules.r.tests).toEqual({
      repo: "TheAxiomFoundation/rulespec-us",
      ref: "1aaae575b7455f77a6ec082ad1e12d46fd774344",
      path: "us/regulations/12-cfr/1006/26.test.yaml",
      local: null,
    });
  });

  it.each([
    [{ ref: "abc1234" }, "ref"],
    [{ repo: "owner/repo/extra" }, "repo"],
    [{ repo: "owner/.." }, "repo"],
    [{ repo: "owner/repo?ref=main" }, "repo"],
    [{ path: "/us/x.test.yaml" }, "path"],
    [{ path: "us/../x.test.yaml" }, "path"],
    [{ path: "us/x.test.yaml?ref=main" }, "path"],
    [{ path: "us/x#main.test.yaml" }, "path"],
    [{ path: "us/%2e%2e/x.test.yaml" }, "path"],
    [{ path: "us\\x.test.yaml" }, "path"],
  ])("rejects mutable or unsafe remote companion source %j", (override, field) => {
    const raw: any = base();
    raw.rules.r.tests = { repo: "owner/repo", ref: "a".repeat(40), path: "us/x.test.yaml", ...override };
    expect(problemsOf(raw).join("\n")).toContain(`rules.r.tests.${field}:`);
    expect(() => testsUrl(raw.rules.r.tests)).toThrow();
  });
});

describe("links", () => {
  it("open one rule, with an optional month", () => {
    expect(ruleUrl("https://axiom.org/", "us:regulations/42-cfr/435/554", "medically_frail_or_special_medical_needs", "2027-01")).toBe(
      "https://axiom.org/app?compose=us%3Aregulations%2F42-cfr%2F435%2F554%23medically_frail_or_special_medical_needs&period=2027-01",
    );
    expect(composeApiUrl("https://axiom.org", "us:a/b", "c")).toBe("https://axiom.org/api/axiom/graph/compose?focus=us%3Aa%2Fb%23c&v=2");
    expect(rootInputsApiUrl("https://axiom.org", "us:a/b")).toBe("https://axiom.org/api/axiom/runtime/root-inputs?root=us%3Aa%2Fb");
  });

  it("find companion tests", () => {
    expect(defaultTestsSource("uk:ukpga/2012/5")).toBeNull();
    const ref = "abc1234".padEnd(40, "0");
    expect(testsUrl({ repo: "o/r", ref, path: "us/x.test.yaml" })).toBe(`https://raw.githubusercontent.com/o/r/${ref}/us/x.test.yaml`);
  });
});

describe("companion-test cases", () => {
  const doc = [
    {
      name: "frail",
      period: "2027-01",
      input: {
        "us:regulations/42-cfr/435/554#input.individual_has_serious_or_complex_medical_condition": true,
        "us:regulations/42-cfr/435/554#input.individual_years_in_recovery_from_substance_use_disorder": 0,
        unrelated_input: false,
      },
      output: { "us:regulations/42-cfr/435/554#medically_frail_or_special_medical_needs": "holds", other: "not_holds", amount: 12.5, missing_val: null },
    },
    { name: "twice", input: {}, output: {} },
    { name: "twice", input: {}, output: {} },
  ];

  it("reduce keys to bare names and read holds as true", () => {
    expect(resolveCase(doc, "frail")).toEqual({
      name: "frail",
      period: "2027-01",
      inputs: { individual_has_serious_or_complex_medical_condition: true, individual_years_in_recovery_from_substance_use_disorder: 0, unrelated_input: false },
      outputs: { medically_frail_or_special_medical_needs: true, other: false, amount: 12.5, missing_val: null },
    });
  });

  it("rejects colliding qualified companion inputs before reducing them to bare names", () => {
    expect(() => resolveCase([{ name: "collision", input: { "us:f#input.x": true, "us:g#input.x": false } }], "collision"))
      .toThrow(/ambiguous.*x/i);
  });

  it("must name exactly one case and reject null/missing expected outputs", () => {
    expect(() => resolveCase(doc, "twice")).toThrow('2 cases named "twice"');
    expect(() => resolveCase(doc, "none")).toThrow('0 cases named "none"');
    expect(() => resolveCase({}, "frail")).toThrow("not a list of cases");
    expect(() => resolveCase(null, "frail")).toThrow("not a list of cases");
    const resolved = resolveCase(doc, "frail");
    expect(expectedCaseOutputs(resolved, ["medically_frail_or_special_medical_needs"]).problems).toEqual([]);
    expect(expectedCaseOutputs(resolved, ["missing_val"]).problems).toEqual([expect.stringContaining("invalid expected value null")]);
    expect(expectedCaseOutputs(resolved, ["absent"]).problems).toEqual(["case frail has no expected absent"]);
  });

  it("seed only the inputs that feed the rule and reset previously set facts even under skipFalse", () => {
    const resolved = resolveCase(doc, "frail");
    const feeding = new Set(["individual_has_serious_or_complex_medical_condition", "individual_years_in_recovery_from_substance_use_disorder"]);
    const inputDefaults = new Map([["individual_years_in_recovery_from_substance_use_disorder", 0]]);
    expect(caseFacts(resolved, feeding)).toEqual({
      facts: { individual_has_serious_or_complex_medical_condition: true, individual_years_in_recovery_from_substance_use_disorder: 0 },
      dropped: ["unrelated_input"],
    });
    expect(caseFacts(resolved, feeding, { skipFalse: true, inputDefaults }).facts).toEqual({ individual_has_serious_or_complex_medical_condition: true });
    expect(
      caseFacts(resolved, feeding, {
        skipFalse: true,
        inputDefaults,
        mustReset: new Set(["individual_years_in_recovery_from_substance_use_disorder"]),
      }).facts,
    ).toEqual({
      individual_has_serious_or_complex_medical_condition: true,
      individual_years_in_recovery_from_substance_use_disorder: 0,
    });
  });

  it("omits only untouched false and zero answers that match settled catalog defaults", () => {
    const inputs = {
      true_default: false, nonzero_default: 0, false_default: false, zero_default: 0,
      unknown_bool: false, unknown_number: 0, reset_bool: false, reset_number: 0, explicitly_true: true,
    };
    const slots = [
      { name: "true_default", dtype: "bool", default: true },
      { name: "nonzero_default", dtype: "decimal", default: "2.5" },
      { name: "false_default", dtype: "bool", default: false },
      { name: "zero_default", dtype: "integer", default: "0" },
      { name: "reset_bool", dtype: "bool", default: false },
      { name: "reset_number", dtype: "integer", default: 0 },
      { name: "explicitly_true", dtype: "bool", default: true },
    ];
    const inputDefaults = new Map(slots.map((slot) => [slot.name, settledRootDefault(slot)]));
    const { facts } = caseFacts({ inputs }, new Set(Object.keys(inputs)), {
      skipFalse: true,
      inputDefaults,
      mustReset: new Set(["reset_bool", "reset_number"]),
    });
    expect(facts).toEqual({
      true_default: false, nonzero_default: 0, unknown_bool: false, unknown_number: 0,
      reset_bool: false, reset_number: 0, explicitly_true: true,
    });
  });
});

describe("compose graphs", () => {
  const graph = {
    rules: [
      { legalId: "us:f#top", name: "top", inputDeps: ["us:f#input.a"], ruleDeps: ["us:f#mid"] },
      { legalId: "us:f#mid", name: "mid", inputDeps: ["us:f#input.b", "us:g#input.c"], ruleDeps: ["us:f#top"] },
      { legalId: "us:f#side", name: "side", inputDeps: ["us:f#input.d"], ruleDeps: [] },
    ],
    inputs: [
      { legalId: "us:f#input.a", name: "a" },
      { legalId: "us:f#input.b", name: "b" },
      { legalId: "us:f#input.d", name: "d" },
    ],
    ownOutputs: ["us:f#top"],
    terminalOutputs: ["us:f#top"],
  };

  it("collect direct and transitive dependencies", () => {
    expect([...feedingInputs(graph, "us:f#top")].sort()).toEqual(["a", "b", "c"]);
    const deps = directDependencies(graph, "us:f#top");
    expect([...deps.directInputs]).toEqual(["a"]);
    expect([...deps.directRules]).toEqual(["mid"]);
    expect([...(deps.ancestorByInput.get("b") ?? [])]).toEqual(["mid"]);
    expect([...(deps.ancestorByInput.get("c") ?? [])]).toEqual(["mid"]);
  });

  it("rejects colliding qualified feeding inputs in different modules", () => {
    const collision = {
      ...graph,
      rules: graph.rules.map((rule) => rule.name === "mid"
        ? { ...rule, inputDeps: [...rule.inputDeps, "us:g#input.a"] } : rule),
      inputs: [...graph.inputs, { legalId: "us:g#input.a", name: "a" }],
    };
    expect(() => feedingInputs(collision, "us:f#top")).toThrow(/ambiguous.*a/i);
  });

  it("must headline only the focused rule", () => {
    expect(focusProblems(graph, "us:f#top")).toEqual([]);
    expect(focusProblems({ ...graph, terminalOutputs: ["us:f#top", "us:f#side"] }, "us:f#top")).toEqual([
      'terminalOutputs is ["us:f#top","us:f#side"], not just us:f#top',
    ]);
    expect(focusProblems(graph, "us:f#gone")[0]).toBe("us:f#gone is not in the graph");
    expect(focusProblems(undefined, "us:f#top")).toEqual(["the compose answer has no graph"]);
  });

  it("match facts by form label, registry label, or input name, and reject colliding duplicates", () => {
    const feeding = new Set(["applicable_statute_of_limitations_has_expired", "debt_collector_action_concerns_consumer"]);
    const labels = new Map([["debt_collector_action_concerns_consumer", "Action targets a consumer"]]);
    expect(
      matchFacts(
        { "Applicable Statute Of Limitations Has Expired": true, "Action targets a consumer": false },
        feeding,
        labels,
      ),
    ).toEqual({
      facts: { applicable_statute_of_limitations_has_expired: true, debt_collector_action_concerns_consumer: false },
      problems: [],
    });
    expect(
      matchFacts(
        {
          "Action targets a consumer": true,
          debt_collector_action_concerns_consumer: false,
        },
        feeding,
        labels,
      ).problems,
    ).toEqual([expect.stringContaining('duplicates "Action targets a consumer"')]);
    expect(matchFacts({ "Not An Input": true }, feeding).problems).toEqual(['"Not An Input" does not feed the rule']);
    expect(normalizeName("Individual Has SNAP-Eligible Income")).toBe("individualhassnapeligibleincome");
  });

  it("match select options by label first for strings and value first for booleans/numbers", () => {
    const options = [
      { value: "", label: "default — None" },
      { value: "1", label: "Tier A" },
      { value: "2", label: "1" },
    ];
    // Quoted string "1" must choose the option labelled "1", not the option with value "1".
    expect(matchSelectOption(options, "1", "tier")).toEqual({ value: "2", label: "1" });
    // Numeric 1 chooses option with value "1".
    expect(matchSelectOption(options, 1, "tier")).toEqual({ value: "1", label: "Tier A" });
    // Default option matches its label without the "default — " prefix.
    expect(matchSelectOption(options, "None", "tier")).toEqual({ value: "", label: "default — None" });
    const boolOptions = [
      { value: "", label: "default — false" },
      { value: "true", label: "true" },
    ];
    expect(matchSelectOption(boolOptions, false, "flag")).toEqual({ value: "", label: "default — false" });
    expect(matchSelectOption(boolOptions, true, "flag")).toEqual({ value: "true", label: "true" });
    // Enum numeric default code 1 folded into value="" with label "Tier A", while code 2 has label "1".
    const foldedDefault = [
      { value: "", label: "default — Tier A" },
      { value: "2", label: "1" },
    ];
    expect(settledRootDefault({ dtype: "integer", default: "1" })).toBe(1);
    expect(settledRootDefault({ dtype: "decimal", default: "2.5" })).toBe(2.5);
    expect(settledRootDefault({ dtype: "bool", default: 1 })).toBe(true);
    expect(matchSelectOption(foldedDefault, 1, "tier", settledRootDefault({ dtype: "integer", default: "1" }))).toEqual({ value: "", label: "default — Tier A" });
    expect(matchSelectOption(foldedDefault, "1", "tier", 1)).toEqual({ value: "2", label: "1" });
    // Even if catalog defaults were unavailable, numeric 1 must NEVER fall back to selecting code 2 labelled "1".
    expect(() => matchSelectOption(foldedDefault, 1, "tier")).toThrow(/no option 1/);
    // Round 4 P1-7: the default is code 2 with display label "1". Without the
    // catalog default, a YAML number 1 must not match the folded default by
    // its label (nor by "default — 1").
    const relabelledDefault = [
      { value: "", label: "default — 1" },
      { value: "3", label: "Tier C" },
    ];
    expect(() => matchSelectOption(relabelledDefault, 1, "tier")).toThrow(/no option 1/);
    expect(() => matchSelectOption([{ value: "", label: "1" }, { value: "3", label: "Tier C" }], 1, "tier")).toThrow(/no option 1/);
    // With the catalog default the folded option matches the code, not the label.
    expect(matchSelectOption(relabelledDefault, 2, "tier", 2)).toEqual({ value: "", label: "default — 1" });
    expect(() => matchSelectOption(relabelledDefault, 1, "tier", 2)).toThrow(/no option 1/);
    // A boolean default's label is always String(presumed), so it still
    // matches without the catalog, in both of the app's label styles.
    expect(matchSelectOption([{ value: "", label: "false" }, { value: "true", label: "true" }], false, "flag")).toEqual({ value: "", label: "false" });
    expect(matchSelectOption([{ value: "", label: "default — true" }, { value: "false", label: "false" }], true, "flag")).toEqual({ value: "", label: "default — true" });
    // A quoted label still matches the folded default by its label.
    expect(matchSelectOption(relabelledDefault, "1", "tier")).toEqual({ value: "", label: "default — 1" });
  });

  it("validate --base origins without allowing path traversal or trailing queries", () => {
    expect(isValidOrigin("https://axiom.org")).toBe(true);
    expect(isValidOrigin("https://axiom.org/")).toBe(true);
    expect(isValidOrigin("http://localhost:80")).toBe(true);
    expect(isValidOrigin("http://[::1]:3000")).toBe(true);
    expect(isValidOrigin("http://localhost/path/..")).toBe(false);
    expect(isValidOrigin("http://localhost?")).toBe(false);
    expect(isValidOrigin("http://localhost#")).toBe(false);
    expect(isValidOrigin("http://user@localhost")).toBe(false);
    // Round 4 P3: new URL() treats a backslash as a path separator, so
    // http://localhost\path\.. would normalize to http://localhost/.
    expect(isValidOrigin("http://localhost\\path\\..")).toBe(false);
    expect(isValidOrigin("http://localhost\\")).toBe(false);
    expect(isValidOrigin("https://axiom.org\\")).toBe(false);
  });
});

describe("results", () => {
  describe("the result table", () => {
    const rows = [
      { label: "Substance Use Disorder Stable Recovery Years Minimum", value: "5" },
      { label: "Physical Mental Or Behavioral Health Condition Significantly Impairs Ability", value: "Not reported" },
      { label: "Individual Has Serious Or Complex Medical Condition", value: "True" },
      { label: "Household Income", value: "1,500" },
      { label: "Tiny Rate", value: "1e-7" },
      { label: "Malformed Zero", value: "0,," },
      { label: "Blank Value", value: "" },
      { label: "Time Barred Debt", value: "True" },
    ];

    it("shows each sent fact's row and its value (including scientific notation)", () => {
      const out = resultRowProblems(
        {
          "Individual Has Serious Or Complex Medical Condition": controlAnswer("true"),
          household_income: controlAnswer("1500"),
          tiny_rate: controlAnswer("1e-7"),
        },
        rows,
      );
      expect(out).toEqual({
        problems: [],
        show: ["Individual Has Serious Or Complex Medical Condition", "Household Income", "Tiny Rate"],
        notReported: [],
        missing: [],
        transitive: [],
      });
    });

    it("fails a sent fact whose row shows another value, a blank cell, or malformed commas", () => {
      const out = resultRowProblems(
        {
          physical_mental_or_behavioral_health_condition_significantly_impairs_ability: controlAnswer("true"),
          blank_value: controlAnswer("0"),
          malformed_zero: controlAnswer("0"),
        },
        rows,
      );
      expect(out.problems).toEqual([
        expect.stringContaining('shows "Not reported", not "True"'),
        expect.stringContaining('shows "", not "0"'),
        expect.stringContaining('shows "0,,", not "0"'),
      ]);
    });

    it("fails a sent fact whose label two rows carry", () => {
      const twice = [...rows, { label: "Individual Has Serious Or Complex Medical Condition", value: "False" }];
      const out = resultRowProblems({ "Individual Has Serious Or Complex Medical Condition": controlAnswer("true") }, twice);
      expect(out.problems).toEqual([expect.stringContaining("2 result rows carry this label")]);
      expect(out.show).toEqual([]);
    });

    it("fails a sent direct fact missing from the table, while checking transitive facts via Inputs to review", () => {
      const missingDirect = resultRowProblems({ some_direct_input: controlAnswer("true") }, rows);
      expect(missingDirect.problems).toEqual([expect.stringContaining("has no row for it")]);

      // Unsent default fact missing or Not reported is noted, not failed.
      const defaults = resultRowProblems(
        {
          "Physical Mental Or Behavioral Health Condition Significantly Impairs Ability": controlAnswer(""),
          "Some Unsent Input": controlAnswer(""),
        },
        rows,
      );
      expect(defaults).toEqual({
        problems: [],
        show: [],
        notReported: ["Physical Mental Or Behavioral Health Condition Significantly Impairs Ability"],
        missing: ["Some Unsent Input"],
        transitive: [],
      });

      // Transitive sent fact verified via Inputs to review, plus parent overview row added to show.
      const transitive = resultRowProblems(
        { applicable_statute_of_limitations_has_expired: controlAnswer("true") },
        rows,
        {
          reviewInputs: [{ label: "Applicable Statute Of Limitations Has Expired", value: "True" }],
          directInputs: new Set(["debt_collector_action_concerns_consumer"]),
          ancestorByInput: new Map([["applicable_statute_of_limitations_has_expired", new Set(["time_barred_debt"])]]),
        },
      );
      expect(transitive).toEqual({
        problems: [],
        show: ["Time Barred Debt"],
        notReported: [],
        missing: [],
        transitive: ["applicable_statute_of_limitations_has_expired"],
      });

      // Transitive fact with missing parent overview row MUST fail.
      const missingAncestor = resultRowProblems(
        { applicable_statute_of_limitations_has_expired: controlAnswer("true") },
        rows,
        {
          reviewInputs: [{ label: "Applicable Statute Of Limitations Has Expired", value: "True" }],
          directInputs: new Set(["debt_collector_action_concerns_consumer"]),
          ancestorByInput: new Map([["applicable_statute_of_limitations_has_expired", new Set(["nonexistent_parent"])]]),
        },
      );
      expect(missingAncestor.problems).toEqual([expect.stringContaining("no unique parent row in Calculation overview")]);

      // Transitive fact missing from Inputs to review too MUST fail.
      const transitiveMissing = resultRowProblems(
        { applicable_statute_of_limitations_has_expired: controlAnswer("true") },
        rows,
        {
          reviewInputs: [],
          directInputs: new Set(["debt_collector_action_concerns_consumer"]),
          ancestorByInput: new Map(),
        },
      );
      expect(transitiveMissing.problems).toEqual([expect.stringContaining("neither the result table nor Inputs to review shows it")]);

      // Transitive fact with a coincidental same-normalized-label overview row ("Rateband" vs rate_band)
      // MUST NOT bypass Inputs to review or parent row checks.
      const transitiveCollision = resultRowProblems(
        { rate_band: controlAnswer("2") },
        [...rows, { label: "Rateband", value: "2" }],
        {
          reviewInputs: [],
          directInputs: new Set(["debt_collector_action_concerns_consumer"]),
          ancestorByInput: new Map([["rate_band", new Set(["missing_parent"])]]),
        },
      );
      expect(transitiveCollision.problems).toEqual([expect.stringContaining("neither the result table nor Inputs to review shows it")]);
    });
  });

  describe("scrolling", () => {
    const view = { top: 224, bottom: 703 };

    it("scrolls as little as shows every item, and not at all when they show", () => {
      expect(revealScroll([{ top: 320, bottom: 350 }, { top: 560, bottom: 600 }], view)).toEqual({ scroll: 0, fits: true });
      expect(revealScroll([{ top: 320, bottom: 350 }, { top: 755, bottom: 796 }], { top: 224, bottom: 783 })).toEqual({ scroll: 21, fits: true });
      expect(revealScroll([{ top: 100, bottom: 140 }], view, { scrollTop: 500 })).toEqual({ scroll: -132, fits: true });
    });

    it("reports when the items can't show together", () => {
      // The frailty table at 720 px: the headline would leave the top before the last row shows.
      expect(revealScroll([{ top: 320, bottom: 350 }, { top: 755, bottom: 796 }], view)).toEqual({ scroll: 0, fits: false });
      expect(revealScroll([{ top: 320, bottom: 350 }, { top: 680, bottom: 720 }], view, { scrollMax: 10 })).toEqual({ scroll: 0, fits: false });
    });

    it("centres an item within what the box can scroll", () => {
      expect(centerScroll({ top: 900, bottom: 940 }, { top: 0, bottom: 720 })).toBe(560);
      expect(centerScroll({ top: 900, bottom: 940 }, { top: 0, bottom: 720 }, { scrollTop: 0, scrollMax: 300 })).toBe(300);
      expect(centerScroll({ top: -200, bottom: -160 }, { top: 0, bottom: 720 }, { scrollTop: 100 })).toBe(-100);
    });

    it("measures the screencast's frame gaps while the page moves", () => {
      expect(captureIntervals([0, 0.04, 0.08, 0.12, 2.0, 2.04, 2.1])).toEqual({ gaps: 5, medianMs: 40, p90Ms: 60, maxMs: 60 });
      expect(captureIntervals([0, 1, 2])).toEqual({ gaps: 0, medianMs: null, p90Ms: null, maxMs: null });
    });

    it("takes long enough to read as a scroll", () => {
      expect([scrollMillis(20), scrollMillis(800), scrollMillis(1000), scrollMillis(-3000)]).toEqual([400, 1260, 1500, 2000]);
    });
  });

  it("format values as the result panel does", () => {
    expect([formatValue(true), formatValue(false), formatValue(null), formatValue(5)]).toEqual(["True", "False", "Not reported", "5"]);
  });

  it("compare per-entity answers and numbers", () => {
    expect(valuesEqual({ person_1: true }, true)).toBe(true);
    expect(valuesEqual({ person_1: true, person_2: false }, true)).toBe(false);
    expect(valuesEqual({}, true)).toBe(false);
    expect(valuesEqual(0.1 + 0.2, 0.3)).toBe(true);
    expect(valuesEqual("true", true)).toBe(false);
  });

  it("need the headline to name the rule with a non-null expected value", () => {
    expect(headlineMatches({ label: "Legal Action Prohibited", value: "True" }, "legal_action_prohibited", true)).toBe(true);
    expect(headlineMatches({ label: "Legal Action Prohibited", value: "False" }, "legal_action_prohibited", true)).toBe(false);
    expect(headlineMatches({ label: "Duplicative Dispute", value: "True" }, "legal_action_prohibited", true)).toBe(false);
    expect(headlineMatches({ label: "Legal Action Prohibited", value: "Not reported" }, "legal_action_prohibited", undefined)).toBe(false);
    expect(headlineMatches({ label: "Legal Action Prohibited", value: "Not reported" }, "legal_action_prohibited", null)).toBe(false);
    expect(headlineMatches(null, "legal_action_prohibited", true)).toBe(false);
  });

  it("rejects a matching headline that did not update after the adopted calculation", () => {
    const headline = { label: "Legal Action Prohibited", value: "True" };
    const rule = "legal_action_prohibited";
    const primary = { responseEndAt: 200 };
    const overflow = { responseEndAt: 300 };

    const buttonOnly = { headline, renderedAt: null, sawRunning: true };
    expect(freshHeadlineMatches(buttonOnly, rule, true, { primary, overflow: null })).toBe(false);
    expect(freshHeadlineMatches({ headline, renderedAt: 199 }, rule, true, { primary, overflow: null })).toBe(false);
    expect(freshHeadlineMatches({ headline, renderedAt: 200 }, rule, true, { primary, overflow: null })).toBe(true);
    expect(freshHeadlineMatches({ headline, renderedAt: 200 }, rule, true, { primary, overflow })).toBe(false);
    expect(freshHeadlineMatches({ headline, renderedAt: 301 }, rule, true, { primary, overflow })).toBe(true);
    expect(freshHeadlineMatches({ headline, renderedAt: 301 }, rule, false, { primary, overflow })).toBe(false);
    expect(freshHeadlineMatches({ headline, renderedAt: 301 }, rule, true, { primary: { responseEndAt: null }, overflow: null })).toBe(false);
  });

  it("adopt only the final primary + overflow response, never a discarded chunk probe", () => {
    // Chunk probe succeeded with secondary output `y`, then combined trace failed, then root-only fallback succeeded.
    const initialFail = { sentAt: 1, status: 500, variables: ["x", "y", "z"], outputs: null };
    const chunkProbe = { sentAt: 2, status: 200, variables: ["y"], outputs: { y: 42 } };
    const combinedFail = { sentAt: 3, status: 500, variables: ["x", "y"], outputs: null };
    const rootFallback = { sentAt: 4, status: 200, variables: [], outputs: { x: true } };
    const adopted = pickRunResult([initialFail, chunkProbe, combinedFail, rootFallback], "x");
    expect(adopted?.primary).toBe(rootFallback);
    expect(adopted?.outputs).toEqual({ x: true });
    expect(Object.hasOwn(adopted?.outputs ?? {}, "y")).toBe(false);

    // Saved early root-only fallback before failed probes/retry never adopts a secondary-only chunk probe as overflow.
    const earlyRoot = { sentAt: 2, status: 200, variables: ["x"], outputs: { x: true } };
    const secProbe = { sentAt: 3, status: 200, variables: ["y"], outputs: { y: 99 } };
    const retryFail = { sentAt: 4, status: 500, variables: ["x", "y"], outputs: null };
    const earlyAdopted = pickRunResult([initialFail, earlyRoot, secProbe, retryFail], "x");
    expect(earlyAdopted?.primary).toBe(earlyRoot);
    expect(earlyAdopted?.overflow).toBeNull();
    expect(earlyAdopted?.outputs).toEqual({ x: true });

    // Primary success + disjoint overflow batch merges overflow outputs with primary precedence on overlap.
    const primary = { sentAt: 10, status: 200, variables: ["x", "a"], outputs: { x: true, a: 1 } };
    const overflow = { sentAt: 11, status: 200, variables: ["b"], outputs: { b: 2, a: 999 } };
    expect(pickRunResult([primary, overflow], "x")).toEqual({ primary, overflow, outputs: { x: true, a: 1, b: 2 } });

    // Failed optional overflow must NOT lose a valid traced primary.
    const failedOverflow = { sentAt: 12, status: 500, variables: ["b"], outputs: null };
    expect(pickRunResult([primary, failedOverflow], "x")).toEqual({ primary, overflow: null, outputs: { x: true, a: 1 } });

    // Root filtering rejects responses from a different file, while preserving a
    // wrong-root trailing overflow on `overflow` so contract checks catch it.
    const wrongRoot = { sentAt: 10, status: 200, root: "us:other/file", variables: ["x"], outputs: { x: true } };
    expect(pickRunResult([wrongRoot], "x", "us:expected/file")).toBeNull();
    const rightPrimary = { sentAt: 10, status: 200, root: "us:expected/file", variables: ["x", "a"], outputs: { x: true, a: 1 } };
    const wrongRootOverflow = { sentAt: 11, status: 200, root: "us:other/file", variables: ["b"], outputs: { b: 2 } };
    const withWrongOverflow = pickRunResult([rightPrimary, wrongRootOverflow], "x", "us:expected/file");
    expect(withWrongOverflow?.primary).toBe(rightPrimary);
    expect(withWrongOverflow?.overflow).toBe(wrongRootOverflow);
    expect(withWrongOverflow?.outputs).toEqual({ x: true, a: 1 });

    // Round 4 P2: a trailing wrong-root failure must not displace an earlier
    // expected-root overflow; the overflow stays adopted and merged.
    const rightOverflow = { sentAt: 11, status: 200, root: "us:expected/file", variables: ["b"], outputs: { b: 2 } };
    const wrongRootFail = { sentAt: 12, status: 500, root: "us:other/file", variables: ["c"], outputs: null };
    const withTrailingFail = pickRunResult([rightPrimary, rightOverflow, wrongRootFail], "x", "us:expected/file");
    expect(withTrailingFail?.primary).toBe(rightPrimary);
    expect(withTrailingFail?.overflow).toBe(rightOverflow);
    expect(withTrailingFail?.outputs).toEqual({ x: true, a: 1, b: 2 });
    // Round 3's wrong-root 200 overflow is still kept for the contract checks
    // when a wrong-root failure follows it.
    const keptWrong = pickRunResult([rightPrimary, wrongRootOverflow, wrongRootFail], "x", "us:expected/file");
    expect(keptWrong?.overflow).toBe(wrongRootOverflow);
    expect(keptWrong?.outputs).toEqual({ x: true, a: 1 });
    // An expected-root failed overflow still never displaces the primary.
    expect(pickRunResult([rightPrimary, { ...failedOverflow, root: "us:expected/file" }], "x", "us:expected/file")?.primary).toBe(rightPrimary);

    // Traced success followed only by single-root coverage verification keeps traced response.
    const traced = { sentAt: 20, status: 200, variables: ["x", "y"], outputs: { x: false, y: 1 } };
    const rootCheck = { sentAt: 21, status: 200, variables: ["x"], outputs: { x: false } };
    expect(pickRunResult([initialFail, traced, rootCheck], "x")?.primary).toBe(traced);

    expect(pickCalculation([initialFail], "x")).toBeNull();
  });

  it("read a form control as the answer a run sends", () => {
    expect(controlAnswer("")).toEqual({ isDefault: true });
    expect(controlAnswer("true")).toEqual({ isDefault: false, value: true });
    expect(controlAnswer("false")).toEqual({ isDefault: false, value: false });
    expect(controlAnswer("4")).toEqual({ isDefault: false, value: 4 });
    expect(controlAnswer(" ")).toEqual({ isDefault: false, value: " " });
  });

  it("need every answered fact sent as shown, no unexpected extra facts, and an applied list", () => {
    const form = {
      individual_has_serious_or_complex_medical_condition: { isDefault: false, value: true },
      condition_significantly_impairs: { isDefault: true },
      years_in_recovery: { isDefault: false, value: 4 },
    };
    const sent = { "us:f#input.individual_has_serious_or_complex_medical_condition": true, years_in_recovery: 4 };
    expect(sentFactProblems(form, sent, ["individual_has_serious_or_complex_medical_condition", "years_in_recovery"])).toEqual([]);
    expect(sentFactProblems(form, sent, null)).toEqual(["the calculate response did not include an applied facts list"]);
    expect(sentFactProblems(form, { ...sent, extra_fact: true }, ["individual_has_serious_or_complex_medical_condition", "years_in_recovery", "extra_fact"])).toEqual([
      "extra_fact: the run sent true, which the scenario didn't set",
    ]);
    expect(sentFactProblems(form, { years_in_recovery: 5 }, ["years_in_recovery"])).toEqual([
      "individual_has_serious_or_complex_medical_condition: the field shows true, but the run didn't send it",
      "years_in_recovery: the field shows 4, but the run sent 5",
    ]);
    expect(sentFactProblems(form, sent, ["years_in_recovery"])).toEqual([
      "individual_has_serious_or_complex_medical_condition: the run sent it, but the engine didn't apply it",
    ]);
    // Conflicting bare and qualified keys for the same fact must fail.
    expect(
      sentFactProblems(
        { x: { isDefault: false, value: true } },
        { "us:f#input.x": false, x: true },
        ["x"],
      ),
    ).toEqual([
      expect.stringContaining("duplicate/conflicting keys"),
      expect.stringContaining("the run sent false"),
    ]);
  });

  it("rejects a qualified applied fact from a different module with the same bare name", () => {
    expect(sentFactProblems(
      { x: { isDefault: false, value: true } },
      { "us:f#input.x": true },
      ["us:g#input.x"],
    )).toEqual([expect.stringMatching(/ambiguous.*x/i)]);
  });

  it("leave enough room under the calculate rate limit for the full recovery budget", () => {
    const now = 100_000;
    // Default reserve is 14 out of 20 (allowed = 6).
    const times = Array.from({ length: 6 }, (_, i) => now - 30_000 + i * 1000);
    expect(rateWait(times, now)).toBe(0);
    times.push(now - 1000);
    // 7 in the window: wait for the oldest to leave it.
    expect(rateWait(times, now)).toBe(30_050);
    expect(rateWait([now - 61_000, now - 60_500], now)).toBe(0);
  });
});

describe("captions", () => {
  it("stay on one line when short", () => {
    expect(splitCaption("Click Run to enter a scenario's facts")).toEqual(["Click Run to enter a scenario's facts"]);
  });

  it("split at punctuation nearest the middle", () => {
    expect(splitCaption("12 CFR 1006.26(b): suing or threatening to sue over a time-barred debt")).toEqual([
      "12 CFR 1006.26(b):",
      "suing or threatening to sue over a time-barred debt",
    ]);
    expect(splitCaption("The limitations period has run, and the collector sued or threatened to sue a consumer")).toEqual([
      "The limitations period has run,",
      "and the collector sued or threatened to sue a consumer",
    ]);
  });

  it("split at the middle space when no punctuation fits", () => {
    const [a, b] = splitCaption("The collector must stop collecting until it sends a qualifying response (True)");
    expect(`${a} ${b}`).toBe("The collector must stop collecting until it sends a qualifying response (True)");
    expect(Math.abs(a.length - b.length)).toBeLessThan(12);
  });

  it("show in half-open windows that never overlap and must cover at least one output frame", () => {
    const timeline = buildTimeline(
      [
        { id: "a", text: "A", start: 2 },
        { id: "b", text: "B", start: 5 },
        { id: "_blank", text: "", start: 9 },
        { id: "c", text: "C", start: 12 },
      ],
      1.5,
    );
    expect(timeline).toEqual([
      { id: "a", text: "A", from: 0.5, to: 3.5 },
      { id: "b", text: "B", from: 3.5, to: 7.5 },
      { id: "c", text: "C", from: 10.5, to: null },
    ]);
    expect(timelineProblems(timeline, { fps: 25, duration: 15 })).toEqual([]);
    expect(timelineProblems([{ id: "a", text: "A", from: 0, to: 4 }, { id: "b", text: "B", from: 3, to: null }])).toEqual(["a overlaps b"]);
    // Window [0.010, 0.030) has no 25 fps frame (frames sit at 0.000, 0.040, ...).
    expect(timelineProblems([{ id: "tiny", text: "T", from: 0.01, to: 0.03 }], { fps: 25, duration: 1.0 })).toEqual([
      expect.stringContaining("has no output frame at 25 fps"),
    ]);
  });

  it("preserve zero-duration captions so timelineProblems flags them", () => {
    const tl = buildTimeline([{ id: "a", text: "A", start: 2 }, { id: "b", text: "B", start: 2 }], 0);
    expect(tl).toEqual([{ id: "a", text: "A", from: 2, to: 2 }, { id: "b", text: "B", from: 2, to: null }]);
    expect(timelineProblems(tl, { fps: 25, duration: 5 })).toEqual([
      "a: ends at 2 before it starts at 2",
      expect.stringContaining("has no output frame at 25 fps"),
    ]);
  });

  it("burn in with exact integer frame bounds when fps is given", () => {
    const tl = [{ id: "exact", text: "X", from: 1.85, to: 1.86 }];
    const { filters } = captionFilters(tl, { ...DEFAULTS, font: "/f.ttf", fps: 60, duration: 2 }, (i, j) => `/c/${i}-${j}.txt`);
    expect(filters[2]).toContain("enable='between(n,111,111)'");
  });

  it("burn in with ffmpeg drawtext, one caption per frame", () => {
    const timeline = [
      { id: "a", text: "12 CFR 1006.26(b): suing or threatening to sue over a time-barred debt", from: 0.3, to: 5 },
      { id: "b", text: "Done", from: 5, to: null },
    ];
    const { filters, textFiles } = captionFilters(timeline, { ...DEFAULTS, font: "/fonts/Bold: A.ttf" }, (i, j) => `/out/captions/${i}-${j}.txt`);
    // An ink band with a 4 px accent rule along its top edge.
    expect(filters[0]).toBe("pad=1280:830:0:0:color=0x1c1917");
    expect(filters[1]).toBe("drawbox=x=0:y=720:w=1280:h=4:color=0x92400e:t=fill");
    const text = filters.slice(2);
    expect(textFiles.map((file) => file.text)).toEqual(["12 CFR 1006.26(b):", "suing or threatening to sue over a time-barred debt", "Done"]);
    // At DEFAULTS.fps = 25, [0.3, 5.0) is frames 8..124 and [5.0, end) is frames >= 125.
    expect(text[0]).toContain("enable='between(n,8,124)'");
    // Escaped for both levels ffmpeg unescapes inside -vf.
    expect(text[0]).toContain(String.raw`fontfile=/fonts/Bold\\: A.ttf`);
    expect(text.every((filter) => filter.startsWith("drawtext=") && filter.includes("expansion=none") && filter.includes("fontcolor=0xfaf9f6"))).toBe(true);
    expect(text[2]).toContain("enable='gte(n,125)'");
    // Two lines of 30 px with a 10 px gap, centred in the 106 px under the rule.
    expect(text[0]).toContain(":y=742:");
    expect(text[1]).toContain(":y=782:");
    expect(text[2]).toContain(":y=762:");
    // Without a rule the text centres in the whole band.
    const plain = captionFilters(timeline, { ...DEFAULTS, ruleHeight: 0, font: "/f.ttf" }, (i, j) => `/c/${i}-${j}.txt`).filters;
    expect(plain.some((filter) => filter.startsWith("drawbox"))).toBe(false);
    expect(plain[1]).toContain(":y=740:");
  });

  it("escape filter values for both levels ffmpeg unescapes inside -vf", () => {
    // The worked example in ffmpeg-filters, "Notes on filtergraph escaping".
    expect(filterEscape("this is a 'string': may contain one, or more, special characters")).toBe(
      String.raw`this is a \\\'string\\\'\\: may contain one\, or more\, special characters`,
    );
    expect(filterEscape("/f/Max's, [A];.ttf")).toBe(String.raw`/f/Max\\\'s\, \[A\]\;.ttf`);
    expect(filterEscape("captions/0-1.txt")).toBe("captions/0-1.txt");
  });

  it("take one still strictly inside each window, even near the end of a short video", () => {
    expect(stillTimes([{ id: "a", text: "A", from: 1, to: 2 }, { id: "b", text: "B", from: 2, to: null }], 20)).toEqual([
      { id: "a", t: 1.5 },
      { id: "b", t: 4.5 },
    ]);
    // Regression: last caption starting at 0.98 in a 1.0 s video must stay inside [0.98, 1.0), never 0.95.
    const late = stillTimes([{ id: "last", text: "End", from: 0.98, to: null }], 1.0);
    expect(late[0].t).toBeGreaterThanOrEqual(0.98);
    expect(late[0].t).toBeLessThan(1.0);
    // Exact frame snapping at 50 fps picks frame 49 (t = 0.98).
    expect(stillTimes([{ id: "last", text: "End", from: 0.98, to: null }], 1.0, { fps: 50 })).toEqual([
      { id: "last", t: 0.98, frame: 49 },
    ]);
  });
});

describe("take artifacts", () => {
  const render = (out: string, videoFile: string, attempt: string, error?: string, stillFile = "01-title.png") => {
    const log = { attempt, failures: [] as string[], video: { file: videoFile } };
    return saveTake({ out, videoFile, check: false, log, fail: (message: string) => log.failures.push(message) }, async (stage) => {
      fs.writeFileSync(path.join(stage, videoFile), attempt);
      fs.writeFileSync(path.join(stage, "frames", stillFile), attempt);
      if (error) throw new Error(error);
    });
  };

  const expectPublished = (out: string, videoFile: string, attempt: string, stills = ["01-title.png"]) => {
    const files = [videoFile, "frames/01-title.png"].sort();
    const sha256 = createHash("sha256").update(attempt).digest("hex");
    expect(JSON.parse(fs.readFileSync(path.join(out, "run-log.json"), "utf8"))).toEqual({
      attempt,
      failures: [],
      video: { file: videoFile },
      published_files: files,
      sha256: Object.fromEntries(files.map((name) => [name, sha256])),
    });
    expect(fs.readdirSync(path.join(out, "frames")).sort()).toEqual(stills);
    expect(fs.readFileSync(path.join(out, "frames", "01-title.png"), "utf8")).toBe(attempt);
    expect(fs.readFileSync(path.join(out, videoFile), "utf8")).toBe(attempt);
  };

  const crashPublish = (out: string, videoFile: string, point: "frames" | "mp4" | "retirement", stillFile = "01-title.png") => {
    const script = `
      import fs from "node:fs";
      import path from "node:path";
      import { saveTake } from "./take.mjs";
      const [out, videoFile, point, stillFile] = process.argv.slice(1);
      const rename = fs.renameSync;
      fs.renameSync = (source, destination) => {
        rename(source, destination);
        const reached = point === "frames"
          ? destination === path.join(out, "frames") || destination === path.join(out, "frames", stillFile)
          : point === "mp4" ? destination === path.join(out, videoFile)
            : source === path.join(out, ".publish-lock");
        if (reached) process.kill(process.pid, "SIGKILL");
      };
      const log = { attempt: "interrupted", failures: [], video: { file: videoFile } };
      await saveTake({ out, videoFile, check: false, log, fail: (message) => log.failures.push(message) }, async (stage) => {
        fs.writeFileSync(path.join(stage, videoFile), log.attempt);
        fs.writeFileSync(path.join(stage, "frames", stillFile), log.attempt);
      });
    `;
    const killed = spawnSync(process.execPath, ["--input-type=module", "--eval", script, out, videoFile, point, stillFile], { encoding: "utf8", timeout: 5_000 });
    expect(killed.error).toBeUndefined();
    expect(killed.signal, killed.stderr).toBe("SIGKILL");
  };

  it("keeps a failed rerender together and replaces all stills on the next success", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-take-"));
    const videoFile = "demo.mp4";
    const run = (attempt: string, captions: string[], error?: string) => {
      const log = { attempt, failures: [] as string[], video: { file: videoFile } };
      return saveTake({ out, videoFile, check: false, log, fail: (message: string) => log.failures.push(message) }, async (stage) => {
        fs.writeFileSync(path.join(stage, videoFile), attempt);
        for (const file of captions) fs.writeFileSync(path.join(stage, "frames", file), attempt);
        if (error) throw new Error(error);
      });
    };
    const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8");

    try {
      const accepted = await run("first", ["01-title.png", "02-result.png"]);
      const rejected = await run("second", ["01-title.png"], "still extraction failed");
      const failedDir = path.dirname(rejected);
      expect(failedDir).not.toBe(out);
      expect(JSON.parse(fs.readFileSync(rejected, "utf8"))).toMatchObject({
        attempt: "second",
        failures: ["recording: still extraction failed"],
        video: { file: videoFile },
      });
      expect(read(failedDir, videoFile)).toBe("second");
      expect(read(failedDir, "frames/01-title.png")).toBe("second");
      expect(JSON.parse(fs.readFileSync(accepted, "utf8"))).toMatchObject({ attempt: "first", failures: [] });
      expect(read(out, videoFile)).toBe("first");
      expect(read(out, "frames/01-title.png")).toBe("first");
      expect(read(out, "frames/02-result.png")).toBe("first");

      expect(await run("third", ["01-title.png"])).toBe(accepted);
      expect(fs.readdirSync(path.join(out, "frames"))).toEqual(["01-title.png"]);
      expect(read(out, "frames/01-title.png")).toBe("third");
      expect(read(out, videoFile)).toBe("third");
      expect(JSON.parse(fs.readFileSync(accepted, "utf8"))).toMatchObject({ attempt: "third", failures: [] });
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("recovers the previous take when a publisher dies during the swap", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-interrupted-"));
    const videoFile = "demo.mp4";
    const lock = path.join(out, ".publish-lock");
    try {
      const accepted = await render(out, videoFile, "first");
      crashPublish(out, videoFile, "mp4");
      expect(fs.existsSync(lock)).toBe(true);
      expect(fs.existsSync(accepted)).toBe(false);
      expect(fs.readFileSync(path.join(out, videoFile), "utf8")).toBe("interrupted");
      expect(fs.readFileSync(path.join(out, "frames", "01-title.png"), "utf8")).toBe("interrupted");

      const rejected = await render(out, videoFile, "failed retry", "still extraction failed");
      expect(rejected).not.toBe(accepted);
      expect(JSON.parse(fs.readFileSync(rejected, "utf8")).failures).toEqual(["recording: still extraction failed"]);
      expect(fs.existsSync(lock)).toBe(false);
      expectPublished(out, videoFile, "first");

      expect(await render(out, videoFile, "successful retry")).toBe(accepted);
      expectPublished(out, videoFile, "successful retry");
      expect(fs.existsSync(lock)).toBe(false);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("refuses interrupted first publication without removing an unrelated still", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-first-interruption-"));
    try {
      crashPublish(out, "demo.mp4", "frames");
      const still = path.join(out, "frames", "reference.png");
      fs.writeFileSync(still, "unrelated");

      const rejected = await render(out, "demo.mp4", "failed retry", "still extraction failed");
      expect(fs.readFileSync(still, "utf8")).toBe("unrelated");
      expect(fs.readFileSync(path.join(out, "frames", "01-title.png"), "utf8")).toBe("interrupted");
      expect(fs.existsSync(path.join(out, "run-log.json"))).toBe(false);
      expect(JSON.parse(fs.readFileSync(rejected, "utf8")).failures).toContain("publish take: re-record: unsupported take layout");
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("refuses interrupted rerender recovery if a moved still no longer matches its hash", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-interrupted-hash-"));
    const videoFile = "demo.mp4";
    try {
      await render(out, videoFile, "first");
      crashPublish(out, videoFile, "mp4");
      const still = path.join(out, "frames", "01-title.png");
      fs.writeFileSync(still, "unrelated replacement");

      const rejected = await render(out, videoFile, "failed retry", "still extraction failed");
      expect(fs.readFileSync(still, "utf8")).toBe("unrelated replacement");
      expect(fs.readFileSync(path.join(out, videoFile), "utf8")).toBe("interrupted");
      expect(fs.existsSync(path.join(out, "run-log.json"))).toBe(false);
      expect(JSON.parse(fs.readFileSync(rejected, "utf8")).failures).toContain("publish take: re-record: unsupported take layout");
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("cleans a retired lock if the process dies after committing the new take", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-retirement-"));
    const videoFile = "demo.mp4";
    try {
      await render(out, videoFile, "first");
      crashPublish(out, videoFile, "retirement");
      expectPublished(out, videoFile, "interrupted");
      const locks = () => fs.readdirSync(out, { recursive: true }).filter((name) => /(?:\.publish-lock|journal\.json|\.retired-publish-)/.test(name));
      expect(locks()).toEqual(expect.arrayContaining([expect.stringMatching(/^\.retired-publish-/)]));
      expect(locks().some((name) => name.includes("journal.json") || name.includes(".publish-lock"))).toBe(false);

      await render(out, videoFile, "successful retry");
      expectPublished(out, videoFile, "successful retry");
      expect(locks()).toEqual([]);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("refuses interrupted publication recovery through a replaced frames directory", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-replaced-frames-"));
    const videoFile = "demo.mp4";
    try {
      await render(out, videoFile, "first");
      crashPublish(out, videoFile, "mp4");
      const frames = path.join(out, "frames");
      const reference = path.join(out, "reference");
      const still = path.join(reference, "01-title.png");
      fs.renameSync(frames, path.join(out, "interrupted-frames"));
      fs.mkdirSync(reference);
      fs.writeFileSync(still, "unrelated");
      fs.symlinkSync(reference, frames, "dir");

      const rejected = await render(out, videoFile, "retry");
      expect(JSON.parse(fs.readFileSync(rejected, "utf8")).failures).toContain("publish take: re-record: unsupported take layout");
      expect(fs.readFileSync(still, "utf8")).toBe("unrelated");
      expect(fs.readlinkSync(frames)).toBe(reference);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("restores the original still name after an interrupted case-only caption rename", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-caption-rename-"));
    const videoFile = "demo.mp4";
    try {
      const accepted = await render(out, videoFile, "first");
      crashPublish(out, videoFile, "mp4", "01-Title.png");
      expect(fs.readdirSync(path.join(out, "frames"))).toEqual(["01-Title.png"]);
      expect(await render(out, videoFile, "failed retry", "encoding failed")).not.toBe(accepted);
      expectPublished(out, videoFile, "first");

      expect(await render(out, videoFile, "renamed", undefined, "01-Title.png")).toBe(accepted);
      expect(fs.readdirSync(path.join(out, "frames"))).toEqual(["01-Title.png"]);
      expect(JSON.parse(fs.readFileSync(accepted, "utf8")).published_files).toContain("frames/01-Title.png");
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("refuses an empty legacy lock and leaves the passing take in place", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-legacy-lock-"));
    const videoFile = "demo.mp4";
    const lock = path.join(out, ".publish-lock");
    try {
      const accepted = await render(out, videoFile, "first");
      fs.mkdirSync(lock);

      const rejected = await render(out, "retry.mp4", "failed retry", "still extraction failed");
      expect(rejected).not.toBe(accepted);
      expect(JSON.parse(fs.readFileSync(rejected, "utf8")).failures).toEqual([
        "recording: still extraction failed",
        "publish take: re-record: unsupported take layout",
      ]);
      expect(fs.existsSync(path.join(out, "retry.mp4"))).toBe(false);
      expect(fs.readdirSync(lock)).toEqual([]);
      expectPublished(out, videoFile, "first");
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("refuses a legacy lock with the accepted video at the root and accepted stills in its backup", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-split-backup-"));
    const videoFile = "demo.mp4";
    const lock = path.join(out, ".publish-lock");
    try {
      const accepted = await render(out, videoFile, "first");
      const originalLog = fs.readFileSync(accepted, "utf8");
      fs.mkdirSync(lock);
      const earlierStage = fs.mkdtempSync(path.join(out, ".take-"));
      const backup = path.join(earlierStage, "previous");
      fs.mkdirSync(backup);
      fs.renameSync(path.join(out, "frames"), path.join(backup, "frames"));
      fs.mkdirSync(path.join(out, "frames"));
      fs.writeFileSync(path.join(out, "frames", "01-title.png"), "interrupted");

      const rejected = await render(out, "retry.mp4", "failed retry", "still extraction failed");
      expect(JSON.parse(fs.readFileSync(rejected, "utf8")).failures).toContain("publish take: re-record: unsupported take layout");
      expect(fs.readFileSync(accepted, "utf8")).toBe(originalLog);
      expect(fs.readFileSync(path.join(out, videoFile), "utf8")).toBe("first");
      expect(fs.readFileSync(path.join(backup, "frames", "01-title.png"), "utf8")).toBe("first");
      expect(fs.readFileSync(path.join(out, "frames", "01-title.png"), "utf8")).toBe("interrupted");
      expect(fs.readdirSync(lock)).toEqual([]);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("replaces only logged artifacts when the scenario is renamed", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-renamed-"));
    const previousVideo = "before.failed.mp4";
    const referenceStill = path.join(out, "frames", "reference.png");
    try {
      const accepted = await render(out, previousVideo, "before");
      fs.writeFileSync(path.join(out, "unrelated.failed.mp4"), "failed video");
      fs.writeFileSync(path.join(out, "reference.mp4"), "reference video");
      fs.writeFileSync(referenceStill, "reference still");

      expect(await render(out, "after.mp4", "after")).toBe(accepted);
      expect(fs.existsSync(path.join(out, previousVideo))).toBe(false);
      expectPublished(out, "after.mp4", "after", ["01-title.png", "reference.png"]);
      expect(fs.readFileSync(path.join(out, "unrelated.failed.mp4"), "utf8")).toBe("failed video");
      expect(fs.readFileSync(path.join(out, "reference.mp4"), "utf8")).toBe("reference video");
      expect(fs.readFileSync(referenceStill, "utf8")).toBe("reference still");
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite an unlisted video at the new canonical name", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-video-collision-"));
    try {
      const accepted = await render(out, "before.mp4", "before");
      fs.writeFileSync(path.join(out, "after.mp4"), "reference video");

      expect(await render(out, "after.mp4", "after")).not.toBe(accepted);
      expectPublished(out, "before.mp4", "before");
      expect(fs.readFileSync(path.join(out, "after.mp4"), "utf8")).toBe("reference video");
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("refuses to replace a logged artifact whose contents no longer match its hash", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-take-hash-"));
    const still = path.join(out, "frames", "01-title.png");
    try {
      const accepted = await render(out, "before.mp4", "before");
      const originalLog = fs.readFileSync(accepted, "utf8");
      fs.writeFileSync(still, "user's replacement still");

      expect(await render(out, "after.mp4", "after")).not.toBe(accepted);
      expect(fs.readFileSync(accepted, "utf8")).toBe(originalLog);
      expect(fs.readFileSync(path.join(out, "before.mp4"), "utf8")).toBe("before");
      expect(fs.readFileSync(still, "utf8")).toBe("user's replacement still");
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("refuses a legacy failed first take for a scenario whose name ends in .failed", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-legacy-failed-name-"));
    const videoFile = "before.failed.mp4";
    const accepted = path.join(out, "run-log.json");
    const previous = JSON.stringify({ scenario: "before.failed", failures: ["video: ffprobe failed after encoding"] });
    try {
      fs.writeFileSync(accepted, previous);
      fs.writeFileSync(path.join(out, videoFile), "encoded");
      fs.mkdirSync(path.join(out, "frames"));

      const rejected = await render(out, "after.mp4", "after");
      expect(JSON.parse(fs.readFileSync(rejected, "utf8")).failures).toContain("publish take: re-record: unsupported take layout");
      expect(fs.readFileSync(accepted, "utf8")).toBe(previous);
      expect(fs.readFileSync(path.join(out, videoFile), "utf8")).toBe("encoded");
      expect(fs.existsSync(path.join(out, "after.mp4"))).toBe(false);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("publishes a video whose valid canonical name leaves no room for a diagnostic suffix", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-long-name-"));
    const scenario = normalizeScenario({ ...base(), name: "a".repeat(245) });
    const videoFile = `${scenario.name}.mp4`;
    try {
      expect(await render(out, videoFile, "long-name take")).toBe(path.join(out, "run-log.json"));
      expectPublished(out, videoFile, "long-name take");
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("isolates a failed first encode even when the scenario name ends in .failed", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-failed-first-"));
    const log = { failures: [] as string[] };
    const videoFile = "before.failed.mp4";
    try {
      const rejected = await saveTake({ out, videoFile, check: false, log, fail: (message: string) => log.failures.push(message) }, async (stage) => {
        fs.writeFileSync(path.join(stage, videoFile), "encoded");
        throw new Error("ffprobe failed after encoding");
      });
      const diagnostic = path.dirname(rejected);
      expect(path.basename(diagnostic)).toMatch(/^failed-take-/);
      expect(JSON.parse(fs.readFileSync(rejected, "utf8")).failures).toEqual(["recording: ffprobe failed after encoding"]);
      expect(fs.readdirSync(out)).toEqual([path.basename(diagnostic)]);
      expect(await render(out, "after.mp4", "renamed")).toBe(path.join(out, "run-log.json"));
      expectPublished(out, "after.mp4", "renamed");
      expect(fs.readdirSync(out).filter((file) => file.endsWith(".mp4"))).toEqual(["after.mp4"]);
      expect(fs.readFileSync(path.join(diagnostic, videoFile), "utf8")).toBe("encoded");
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("logs an actual recorder launch error before exiting nonzero", () => {
    const input = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-launch-"));
    const scenario = path.join(input, "demo.yaml");
    const out = path.join(input, "out");
    const fixture = { ...base(), captions: { title: "A title" }, steps: [{ open: "r", caption: "title" }] };
    const { file, rule } = fixture.rules.r;
    const legalId = `${file}#${rule}`;
    const graph = { rules: [{ name: rule, legalId }], ownOutputs: [legalId], terminalOutputs: [legalId] };
    const stub = `globalThis.fetch = async () => Response.json(${JSON.stringify({ graph, inputs: [] })});`;

    try {
      fs.writeFileSync(scenario, yaml.dump(fixture));
      const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(stub)}`, "record.mjs", "--scenario", scenario, "--out", out, "--no-video"], {
        encoding: "utf8",
        timeout: 20_000,
        env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: path.join(input, "missing-chromium") },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(1);
      const diagnostics = fs.readdirSync(out);
      expect(diagnostics).toEqual([expect.stringMatching(/^failed-take-/)]);
      const log = JSON.parse(fs.readFileSync(path.join(out, diagnostics[0], "run-log.json"), "utf8"));
      expect(log.failures).toEqual([expect.stringContaining("browserType.launch: Executable doesn't exist")]);
    } finally {
      fs.rmSync(input, { recursive: true, force: true });
    }
  }, 30_000);

  it("logs an asynchronous frame write error and both capture teardown errors", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-capture-"));
    const log = { failures: [] as string[] };
    const fail = (message: string) => log.failures.push(message);
    const cdp = Object.assign(new EventEmitter(), {
      async send(method: string) {
        if (method === "Page.stopScreencast") throw new Error("stop failed");
      },
      async detach() { throw new Error("detach failed"); },
    });

    try {
      const file = await saveTake({ out, videoFile: "demo.mp4", check: false, log, fail }, async (stage) => {
        const capture = await startCapture(cdp, { dir: path.join(stage, "missing"), t0: Date.now(), viewport: DEFAULTS, fail });
        cdp.emit("Page.screencastFrame", { data: "YQ==", metadata: { timestamp: Date.now() / 1000 }, sessionId: 1 });
        // The frame write can reject before the recorder ever calls stop().
        await expect.poll(() => log.failures).toEqual([expect.stringContaining("screencast write 000000.jpg: ENOENT")]);
        await capture.stop();
      });
      expect(JSON.parse(fs.readFileSync(file, "utf8")).failures).toEqual([
        expect.stringContaining("screencast write 000000.jpg: ENOENT"),
        "screencast stop failed: stop failed",
        "screencast detach failed: detach failed",
      ]);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});


describe("video", () => {
  const frames = [
    { file: "/out/raw/000000.jpg", t: 0.5 },
    { file: "/out/raw/000001.jpg", t: 2.0 },
    { file: "/out/raw/000002.jpg", t: 3.0 },
    { file: "/out/raw/000003.jpg", t: 9.0 },
  ];

  it("play each screencast frame until the next, from the frame showing at the start", () => {
    expect(concatList(frames, 1.5, 4.0).split("\n")).toEqual([
      "ffconcat version 1.0",
      "file '000000.jpg'",
      "duration 0.500000",
      "file '000001.jpg'",
      "duration 1.000000",
      "file '000002.jpg'",
      "duration 1.000000",
      "file '000002.jpg'",
      "",
    ]);
  });

  it("sample exact output frames at high fps without 25 Hz quantization", () => {
    const fast = [
      { file: "0.jpg", t: 0.0 },
      { file: "1.jpg", t: 0.02 },
    ];
    expect(concatList(fast, 0, 0.06, 50).split("\n")).toEqual([
      "ffconcat version 1.0",
      "file '0.jpg'",
      "file '1.jpg'",
      "file '1.jpg'",
      "",
    ]);
  });

  it("hold the first frame when the video starts before it", () => {
    expect(concatList(frames, 0, 1.0)).toBe("ffconcat version 1.0\nfile '000000.jpg'\nduration 1.000000\nfile '000000.jpg'\n");
  });

  it("keeps parent-directory quotes and newlines out of the safe concat manifest", () => {
    const raw = "/out/it's a take\nwith [punctuation]/raw";
    const frames = [{ file: path.join(raw, "000000.jpg"), t: 0 }, { file: path.join(raw, "000001.jpg"), t: 0.04 }];
    expect(concatList(frames, 0, 0.08, 25)).toBe("ffconcat version 1.0\nfile '000000.jpg'\nfile '000001.jpg'\n");
    expect(() => concatList([{ file: "unsafe\nframe.jpg", t: 0 }], 0, 1, 25)).toThrow("unsafe concat frame basename");
  });

  it("requires an open-only take to encode a fresh frame after the rule loads", () => {
    const loading = { file: "loading.jpg", t: 0, sha256: "spin" };
    const loaded = { file: "loaded.jpg", t: 0.55, sha256: "rule" };
    const output = { from: 0.2, to: 1.2, fps: 25 };
    const checkpoints = [{ label: "steps[0] (rule opened)", afterT: 0.5, beforeT: 0.9, beforeHash: loading.sha256 }];

    expect(captureProblems([loading], output)).toEqual([
      expect.stringContaining("captured only 1 frame"),
      expect.stringContaining("never changed"),
    ]);
    expect(captureProblems([loading, { ...loading, t: loaded.t }], { ...output, checkpoints })).toEqual([
      expect.stringContaining("never changed"),
      expect.stringContaining("never updated visually after steps[0]"),
    ]);
    expect(captureProblems([loading, { ...loaded, t: 1.0 }], { ...output, checkpoints })).toEqual([
      expect.stringContaining("stalled before steps[0]"),
    ]);
    expect(captureProblems([loading, loaded], { ...output, checkpoints })).toEqual([]);
  });

  it("rejects a screencast stalled throughout tab selection, facts and editing", () => {
    const paints = [
      { file: "loading.jpg", t: 0, sha256: "loading" },
      { file: "open.jpg", t: 0.6, sha256: "open" },
      { file: "result.jpg", t: 14.01, sha256: "result" },
    ];
    const checkpoints = [
      { label: "open", afterT: 0.5, beforeT: 0.9, beforeHash: "loading" },
      { label: "tab", afterT: 2, beforeT: 2.5, beforeHash: "open" },
      { label: "fact one", afterT: 4, beforeT: 4.5, beforeHash: "tab" },
      { label: "fact two", afterT: 6, beforeT: 6.5, beforeHash: "fact one" },
      { label: "edit inputs", afterT: 9, beforeT: 9.5, beforeHash: "fact two" },
      { label: "fact three", afterT: 11, beforeT: 11.5, beforeHash: "edit inputs" },
      { label: "result", afterT: 14, beforeT: 14.5, beforeHash: "fact three" },
    ];
    const output = { from: 0.2, to: 15, fps: 25, checkpoints };

    expect(captureProblems(paints, output)).toEqual(checkpoints.slice(1, -1).map((cp) => expect.stringContaining(`stalled before ${cp.label}`)));
    const normal = [...paints, ...checkpoints.slice(1, -1).map((cp, i) => ({ file: `${i}.jpg`, t: cp.afterT + 0.1, sha256: cp.label }))];
    expect(captureProblems(normal, output)).toEqual([]);
  });

  it("rejects a frame painted at 0.50 s and delivered at 3.05 s for a 3.00 s checkpoint", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-capture-"));
    const t0 = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(t0 + 250);
    const cdp = Object.assign(new EventEmitter(), { send: vi.fn(), detach: vi.fn() });
    cdp.send.mockResolvedValue(undefined);
    const fail = vi.fn();

    try {
      const capture = await startCapture(cdp, { dir, t0, viewport: DEFAULTS, fail });
      cdp.emit("Page.screencastFrame", { data: "YQ==", metadata: { timestamp: (t0 + 200) / 1000 }, sessionId: 1 });
      clock.mockReturnValue(t0 + 3_050);
      cdp.emit("Page.screencastFrame", { data: "Yg==", metadata: { timestamp: (t0 + 500) / 1000 }, sessionId: 2 });
      await capture.stop();

      const checkpoints = [{ label: "steps[0] (rule opened)", afterT: 3, beforeT: 3.5, beforeHash: capture.frames[0].sha256 }];
      expect(captureProblems(capture.frames, { from: 0.1, to: 3.6, fps: 25, checkpoints })).toEqual([
        "the screencast stalled before steps[0] (rule opened) (no encoded frame in [3.00, 3.50])",
      ]);
      expect(capture.frames[1].t).toBe(0.5);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("selects the 3.01 s paint for a 3.00 s checkpoint when a 0.50 s paint arrives later", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-capture-"));
    const t0 = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(t0 + 3_030);
    const cdp = Object.assign(new EventEmitter(), { send: vi.fn(), detach: vi.fn() });
    cdp.send.mockResolvedValue(undefined);
    const fail = vi.fn();

    try {
      const capture = await startCapture(cdp, { dir, t0, viewport: DEFAULTS, fail });
      cdp.emit("Page.screencastFrame", { data: "YQ==", metadata: { timestamp: (t0 + 3_010) / 1000 }, sessionId: 1 });
      clock.mockReturnValue(t0 + 3_050);
      cdp.emit("Page.screencastFrame", { data: "Yg==", metadata: { timestamp: (t0 + 500) / 1000 }, sessionId: 2 });
      cdp.emit("Page.screencastFrame", { data: "Yw==", metadata: { timestamp: (t0 + 500) / 1000 }, sessionId: 3 });
      const arrivalOrder = [...capture.frames];
      await capture.stop();

      const [loaded, firstLoading, lastLoading] = arrivalOrder;
      expect(capture.frames).toEqual([firstLoading, lastLoading, loaded]);
      expect(loaded.t).toBeCloseTo(3.01);
      const checkpoints = [{ label: "steps[0] (rule opened)", afterT: 3, beforeT: 3.5, beforeHash: lastLoading.sha256 }];
      const output = { from: 0.5, to: 3.6, fps: 25, checkpoints };
      expect(captureProblems(capture.frames, output)).toEqual([]);
      expect(captureProblems(arrivalOrder, output)).toEqual([]);
      const sampled = sampleFrames(arrivalOrder, output.from, output.to, output.fps);
      expect(sampled[0]).toBe(lastLoading);
      expect(sampled.find((frame) => frame.t >= checkpoints[0].afterT)).toBe(loaded);
      expect(concatList(arrivalOrder, output.from, output.to)).toContain("file '000000.jpg'");
      expect(fail).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects and acknowledges screencast frames without a valid paint timestamp", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-capture-"));
    const t0 = Date.now();
    const cdp = Object.assign(new EventEmitter(), { send: vi.fn(), detach: vi.fn() });
    cdp.send.mockResolvedValue(undefined);
    const fail = vi.fn();

    try {
      const capture = await startCapture(cdp, { dir, t0, viewport: DEFAULTS, fail });
      for (const [index, timestamp] of [undefined, NaN, 0.5, t0 / 1000 + 60].entries()) {
        const sessionId = index + 1;
        cdp.emit("Page.screencastFrame", { data: "YQ==", metadata: { timestamp }, sessionId });
        expect(cdp.send).toHaveBeenCalledWith("Page.screencastFrameAck", { sessionId });
      }
      await capture.stop();

      expect(capture.frames).toEqual([]);
      expect(fail).toHaveBeenCalledTimes(4);
      expect(fail).toHaveBeenCalledWith(expect.stringContaining("invalid paint timestamp"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuse an empty or backwards video and flag stalled screencasts", () => {
    expect(() => concatList([], 0, 1)).toThrow("no frames");
    expect(() => concatList(frames, 2, 2)).toThrow("before it starts");
    expect(
      captureProblems([{ file: "0.jpg", t: 0.5, sha256: "aaa" }], {
        from: 0.2,
        to: 10,
        checkpoints: [{ label: "steps[3]", afterT: 5, beforeHash: "aaa" }],
      }),
    ).toEqual([
      expect.stringContaining("captured only 1 frame"),
      expect.stringContaining("never changed"),
      expect.stringContaining("stalled before steps[3]"),
    ]);
    expect(
      captureProblems(
        [
          { file: "0.jpg", t: 0.5, sha256: "aaa" },
          { file: "1.jpg", t: 6.0, sha256: "bbb" },
        ],
        {
          from: 0.2,
          to: 10,
          fps: 25,
          checkpoints: [{ label: "steps[3]", afterT: 5, beforeHash: "aaa" }],
        },
      ),
    ).toEqual([]);
    // A result frame at 0.995 s in a 1.0 s take is dropped by 25 fps resampling (last sample is 0.96 s) and MUST fail.
    expect(
      sampleFrames(
        [
          { file: "spinner.jpg", t: 0, sha256: "spin" },
          { file: "result.jpg", t: 0.995, sha256: "res" },
        ],
        0,
        1.0,
        25,
      ).every((f) => f.file === "spinner.jpg"),
    ).toBe(true);
    expect(
      captureProblems(
        [
          { file: "spinner.jpg", t: 0, sha256: "spin" },
          { file: "result.jpg", t: 0.995, sha256: "res" },
        ],
        {
          from: 0,
          to: 1.0,
          fps: 25,
          checkpoints: [{ label: "steps[1]", afterT: 0.5, beforeHash: "spin" }],
        },
      ),
    ).toEqual([
      expect.stringContaining("never changed"),
      expect.stringContaining("no encoded frame"),
    ]);
    // Round 4 P1-9: run 1's result never painted (its step ended at 2.2 s);
    // run 2's form frame at 3.0 s must not satisfy run 1's checkpoint.
    const twoRuns = [
      { file: "form.jpg", t: 0, sha256: "form" },
      { file: "next-form.jpg", t: 3.0, sha256: "next" },
      { file: "result-2.jpg", t: 5.0, sha256: "res2" },
    ];
    expect(
      captureProblems(twoRuns, {
        from: 0,
        to: 6,
        fps: 25,
        checkpoints: [
          { label: "steps[2]", afterT: 2.0, beforeT: 2.2, beforeHash: "form" },
          { label: "steps[5]", afterT: 4.9, beforeT: 5.2, beforeHash: "next" },
        ],
      }),
    ).toEqual([expect.stringContaining("stalled before steps[2]")]);
    // Without beforeT (the old unbounded window) the same take passed.
    expect(
      captureProblems(twoRuns, {
        from: 0,
        to: 6,
        fps: 25,
        checkpoints: [{ label: "steps[2]", afterT: 2.0, beforeHash: "form" }],
      }),
    ).toEqual([]);
    // A result painted inside its own step passes.
    expect(
      captureProblems([...twoRuns, { file: "result-1.jpg", t: 2.05, sha256: "res1" }].sort((a, b) => a.t - b.t), {
        from: 0,
        to: 6,
        fps: 25,
        checkpoints: [{ label: "steps[2]", afterT: 2.0, beforeT: 2.2, beforeHash: "form" }],
      }),
    ).toEqual([]);
  });

  const grey = (level: number) => new Uint8Array(16).fill(level);

  it("measure frame difference as the mean absolute change", () => {
    expect(frameDiff(grey(10), grey(10))).toBe(0);
    expect(frameDiff(grey(10), grey(14))).toBe(4);
  });

  it("find one- and two-frame flashes (whole-frame, chroma-only, localized, and during scroll) and nothing else", () => {
    const page = grey(100);
    const washed = grey(101);
    const next = grey(140);
    expect(findFlashes([page, page, washed, page, page])).toEqual([{ frame: 2, span: 1, diff: 1, back: 0 }]);
    expect(findFlashes([page, washed, washed, page])).toEqual([{ frame: 1, span: 2, diff: 1, back: 0 }]);
    // A change that stays, or moves on to something new, is not a flash.
    expect(findFlashes([page, next, next, next])).toEqual([]);
    expect(findFlashes([page, washed, next, next])).toEqual([]);
    // Nor is noise under the threshold (one pixel in 16 off by 3: 0.19).
    const noisy = grey(100);
    noisy[0] = 103;
    expect(findFlashes([page, page, noisy, page])).toEqual([]);

    // Color-only (equal-luma RGB24) flash.
    const rgbFrame = (r: number, g: number, b: number, w = 16, h = 16) => {
      const buf = new Uint8Array(w * h * 3);
      for (let i = 0; i < w * h; i++) {
        buf[i * 3] = r;
        buf[i * 3 + 1] = g;
        buf[i * 3 + 2] = b;
      }
      return buf;
    };
    const neutral = rgbFrame(128, 128, 128);
    const chromaFlash = rgbFrame(180, 106, 128); // ~same luma, visible magenta/red tint
    expect(findFlashes([neutral, chromaFlash, neutral], { width: 16, height: 16, channels: 3 })).toHaveLength(1);

    // Small 9-pixel full-brightness transient in a 160x90 RGB24 frame — both interior and straddling a tile boundary (7,7).
    const w = 160;
    const h = 90;
    const baseRgb = new Uint8Array(w * h * 3).fill(20);
    for (const [ox, oy] of [[2, 2], [7, 7]]) {
      const blipRgb = new Uint8Array(baseRgb);
      for (let y = oy; y < oy + 3; y++) {
        for (let x = ox; x < ox + 3; x++) {
          const idx = (y * w + x) * 3;
          blipRgb[idx] = 200;
          blipRgb[idx + 1] = 200;
          blipRgb[idx + 2] = 200;
        }
      }
      const localHits = findFlashes([baseRgb, blipRgb, baseRgb], { width: w, height: h, channels: 3 });
      expect(localHits).toHaveLength(1);
      expect(localHits[0].local).toBe(true);
    }

    // Smooth scrolling produces 0 flashes, while a flash during scrolling is caught.
    const scrollBar = (row: number) => {
      const buf = new Uint8Array(16 * 16 * 3).fill(240);
      for (let x = 0; x < 16; x++) {
        const idx = (row * 16 + x) * 3;
        buf[idx] = 40;
        buf[idx + 1] = 40;
        buf[idx + 2] = 40;
      }
      return buf;
    };
    const smooth = [scrollBar(2), scrollBar(3), scrollBar(4), scrollBar(5)];
    expect(findFlashes(smooth, { width: 16, height: 16, channels: 3 })).toEqual([]);
    const scrollWithFlash = [scrollBar(2), rgbFrame(0, 0, 0), scrollBar(4), scrollBar(5)];
    expect(findFlashes(scrollWithFlash, { width: 16, height: 16, channels: 3 })).toHaveLength(1);
    // A localized 9-pixel transient during scrolling is still caught (does not match any shifted tile).
    const scrollBlip = new Uint8Array(scrollBar(3));
    for (let y = 10; y < 13; y++) {
      for (let x = 0; x < 3; x++) {
        const idx = (y * 16 + x) * 3;
        scrollBlip[idx] = 0;
        scrollBlip[idx + 1] = 255;
        scrollBlip[idx + 2] = 0;
      }
    }
    expect(findFlashes([scrollBar(2), scrollBlip, scrollBar(4), scrollBar(5)], { width: 16, height: 16, channels: 3 })).toHaveLength(1);
  });
});

// A seven-glyph TrueType font: .notdef (500 units), A (600), and B, x, y, z,
// and (in format 12) U+10400 (glyph 6), which sit past the last full
// horizontal metric and so share its 600. The cmap maps A-B (glyphs 1-2) by
// delta, and x-z (glyphs 3-5) in format 4 through the glyph id array (5, 6, 7)
// plus a delta of -2, or in format 12 as groups including U+10400.
function tinyFont(format: 4 | 12, { omitOutlines = false, ascent = 800, descent = -200, lsb = 0 } = {}): Buffer {
  const u16 = (...values: number[]) => values.flatMap((v) => [(v >> 8) & 0xff, v & 0xff]);
  const u32 = (...values: number[]) => values.flatMap((v) => [...u16(v >>> 16), ...u16(v & 0xffff)]);
  const head = Array(54).fill(0);
  head.splice(18, 2, ...u16(1000));
  const hhea = Array(36).fill(0);
  hhea.splice(4, 2, ...u16(ascent & 0xffff));
  hhea.splice(6, 2, ...u16(descent & 0xffff));
  hhea.splice(34, 2, ...u16(2));
  const maxp = [...u32(0x00010000), ...u16(7)];
  const hmtx = [...u16(500, 0, 600, lsb & 0xffff), ...u16(0, 0, 0, 0, 0)];
  const subtable =
    format === 4
      ? // endCode, pad, startCode, idDelta (1 - 0x41, -2, 1), idRangeOffset (x-z: 4 bytes on to glyphIdArray), glyphIdArray
        [...u16(4, 46, 0, 6, 4, 1, 2), ...u16(0x42, 0x7a, 0xffff), ...u16(0), ...u16(0x41, 0x78, 0xffff), ...u16((1 - 0x41) & 0xffff, -2 & 0xffff, 1), ...u16(0, 4, 0), ...u16(5, 6, 7)]
      : [...u16(12, 0), ...u32(52, 0, 3), ...u32(0x41, 0x42, 1), ...u32(0x78, 0x7a, 3), ...u32(0x10400, 0x10400, 6)];
  const cmap = [...u16(0, 1), ...u16(3, format === 4 ? 1 : 10), ...u32(12), ...subtable];
  const tables: [string, number[]][] = [
    ["cmap", cmap],
    ["head", head],
    ["hhea", hhea],
    ["hmtx", hmtx],
    ["maxp", maxp],
  ];
  if (!omitOutlines) {
    tables.push(["glyf", [0, 0, 0, 0]], ["loca", [0, 0, 0, 0]]);
  }
  const out = [...u32(0x00010000), ...u16(tables.length, 0, 0, 0)];
  let offset = 12 + tables.length * 16;
  for (const [tag, bytes] of tables) {
    out.push(...[...tag].map((ch) => ch.charCodeAt(0)), ...u32(0, offset, bytes.length));
    offset += bytes.length;
  }
  for (const [, bytes] of tables) out.push(...bytes);
  return Buffer.from(out);
}

describe("caption font metrics", () => {
  it.each([4, 12] as const)("read advances through a format %i cmap", (format) => {
    const metrics = fontMetrics(tinyFont(format));
    expect(metrics.unitsPerEm).toBe(1000);
    expect(["A", "B", "x", "y", "z", "C", "w", "~"].map((ch) => metrics.glyph(ch.codePointAt(0)!))).toEqual([1, 2, 3, 4, 5, 0, 0, 0]);
    expect([0, 1, 2, 3, 4, 5].map(metrics.advance)).toEqual([500, 600, 600, 600, 600, 600]);
    expect(textWidth("ABz", metrics, 30)).toEqual({ width: 54, missing: [] });
    expect(textWidth("AC", metrics, 30)).toEqual({ width: 33, missing: ["C"] });
    // Supplementary code point U+10400 maps only in format 12.
    expect(metrics.glyph(0x10400)).toBe(format === 12 ? 6 : 0);
  });

  it("refuse a file that isn't a single TrueType or OpenType font, or lacks renderable outlines", () => {
    const woff2 = Buffer.from("wOF2" + "\0".repeat(60), "latin1");
    expect(() => fontMetrics(woff2)).toThrow("the caption font is a WOFF2 font; name a single .ttf or .otf file");
    expect(() => fontMetrics(Buffer.from("not a font at all", "latin1"))).toThrow("not a TrueType or OpenType font");
    expect(() => fontMetrics(tinyFont(4, { omitOutlines: true }))).toThrow("no renderable glyf/loca outline tables");
  });

  it("fail a line too wide for the band (using ceiling width), too tall for the band, or a character the font lacks", () => {
    const metrics = fontMetrics(tinyFont(4));
    const video = { ...DEFAULTS, width: 200, sideMargin: 10 };
    // 10 characters at 18 px are 180 px, which fits 200 - 2 x 10.
    expect(captionFit({ a: "ABABABABAB" }, video, metrics)).toEqual({
      room: 180,
      lineHeight: 30,
      lines: [{ id: "a", text: "ABABABABAB", width: 180 }],
      problems: [],
    });
    expect(captionFit({ a: "ABABABABABA" }, video, metrics).problems).toEqual(['captions.a: "ABABABABABA" is 198 px wide; the band leaves 180 px (video.side_margin is 10 px at each side)']);
    expect(captionFit({ a: "AC" }, video, metrics).problems).toEqual(['captions.a: the caption font has no glyph for "C"']);
    // Fractional overflow (e.g. 180.6 px) must round UP and fail, not round down.
    const overhangMetrics = fontMetrics(tinyFont(4, { lsb: -20 }));
    expect(captionFit({ a: "ABABABABAB" }, video, overhangMetrics).problems).toEqual([
      expect.stringContaining("181 px wide; the band leaves 180 px"),
    ]);
    // Tall ascent-descent line height exceeding band - ruleHeight must fail.
    const tallMetrics = fontMetrics(tinyFont(4, { ascent: 1400, descent: -400 }));
    expect(captionFit({ a: "A" }, { ...video, band: 50, ruleHeight: 4, fontSize: 30 }, tallMetrics).problems).toEqual([
      expect.stringContaining("need 54 px vertically"),
    ]);
  });

  it("measure the default caption font, Geist SemiBold, from this repository's dependencies", () => {
    const metrics = fontMetrics(fs.readFileSync(path.join(ROOT, DEFAULTS.captionFont)));
    expect([..."Aa1(.):'"].every((ch) => metrics.glyph(ch.codePointAt(0)!) > 0)).toBe(true);
    expect(textWidth("W", metrics, 30).width).toBeGreaterThan(textWidth("i", metrics, 30).width);
  });

  it("measure pinned Geist SemiBold 1.7.0 as an independent reader does", () => {
    // package.json pins geist 1.7.0; verify the exact file hash rather than skipping on mismatch.
    const bytes = fs.readFileSync(path.join(ROOT, DEFAULTS.captionFont));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("8a096dff8c92054201f22475447a0ec02800d3f5eb391f3c936b96af3df94851");
    const metrics = fontMetrics(bytes);
    expect(metrics.unitsPerEm).toBe(1000);
    expect(textWidth("suing or threatening to sue over a time-barred debt", metrics, 30).width).toBeCloseTo(746.49, 2);
  });
});
