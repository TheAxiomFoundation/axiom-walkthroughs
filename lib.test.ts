import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { describe, expect, it } from "vitest";
import {
  DEFAULTS,
  SOURCE_ANCHORS,
  ScenarioError,
  buildTimeline,
  captionFilters,
  captionFit,
  captureIntervals,
  caseFacts,
  centerScroll,
  composeApiUrl,
  concatList,
  controlAnswer,
  defaultTestsSource,
  feedingInputs,
  filterEscape,
  findFlashes,
  focusProblems,
  fontMetrics,
  formatValue,
  frameDiff,
  headlineMatches,
  matchFacts,
  normalizeName,
  normalizeScenario,
  pickCalculation,
  rateWait,
  resolveCase,
  resultRowProblems,
  revealScroll,
  ruleUrl,
  scrollMillis,
  sentFactProblems,
  splitCaption,
  stillTimes,
  testsUrl,
  textWidth,
  timelineProblems,
  valuesEqual,
} from "./lib.mjs";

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

describe("the app DOM the recorder drives", () => {
  it("has an axiom.org checkout to read in CI", () => {
    if (process.env.CI) expect(HAVE_APP, `no axiom.org checkout at ${APP}; set AXIOM_APP`).toBe(true);
  });

  it.skipIf(!HAVE_APP).each(SOURCE_ANCHORS.map((anchor) => [anchor.why, anchor]))("%s is still in the app source", (_why, anchor) => {
    const source = fs.readFileSync(path.join(APP, anchor.file), "utf8");
    expect(source, `axiom.org's ${anchor.file} no longer contains ${anchor.text}; update SELECTORS in lib.mjs`).toContain(anchor.text);
  });
});

describe("checked-in scenarios", () => {
  const files = fs.readdirSync(SCENARIOS).filter((file) => file.endsWith(".yaml"));

  it("include the regression scenario", () => {
    expect(files).toContain("reg-f-1006.yaml");
  });

  it.each(files)("%s is valid and named after its file", (file) => {
    const scenario = normalizeScenario(yaml.load(fs.readFileSync(path.join(SCENARIOS, file), "utf8")));
    expect(`${scenario.name}.yaml`).toBe(file);
  });

  it.each(files)("%s's captions fit the band in the caption font", (file) => {
    const scenario = normalizeScenario(yaml.load(fs.readFileSync(path.join(SCENARIOS, file), "utf8")));
    const metrics = fontMetrics(fs.readFileSync(path.join(ROOT, DEFAULTS.captionFont)));
    expect(captionFit(scenario.captions, scenario.video, metrics).problems).toEqual([]);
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
    ["a first step that isn't open", (raw: any) => { raw.steps.unshift({ pause: 1 }); }, "steps[0]: the first step opens a rule"],
    ["a run that doesn't name the open rule", (raw: any) => { raw.steps[3].run = { expect: { other: true } }; }, "name the open rule (legal_action_prohibited)"],
    ["expect and case together", (raw: any) => { raw.steps[3].run.case = "x"; }, "give expect or case, not both"],
    ["a lead on a step captioned after", (raw: any) => { raw.steps[3].lead = 1; }, "steps[3].lead: only an action whose caption shows before it"],
    ["an unknown tab", (raw: any) => { raw.steps[1].tab = "Code"; }, "steps[1].tab: give Graph, Read, Relationships or Run"],
    ["an unquoted month", (raw: any) => { raw.steps[1] = { month: 202701 }; }, 'steps[1].month: give a month as "YYYY-MM"'],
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
});

describe("links", () => {
  it("open one rule, with an optional month", () => {
    expect(ruleUrl("https://axiom.org/", "us:regulations/42-cfr/435/554", "medically_frail_or_special_medical_needs", "2027-01")).toBe(
      "https://axiom.org/app?compose=us%3Aregulations%2F42-cfr%2F435%2F554%23medically_frail_or_special_medical_needs&period=2027-01",
    );
    expect(composeApiUrl("https://axiom.org", "us:a/b", "c")).toBe("https://axiom.org/api/axiom/graph/compose?focus=us%3Aa%2Fb%23c&v=2");
  });

  it("find companion tests", () => {
    expect(defaultTestsSource("uk:ukpga/2012/5")).toBeNull();
    expect(testsUrl({ repo: "o/r", ref: "abc1234", path: "us/x.test.yaml" })).toBe("https://raw.githubusercontent.com/o/r/abc1234/us/x.test.yaml");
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
      output: { "us:regulations/42-cfr/435/554#medically_frail_or_special_medical_needs": "holds", other: "not_holds", amount: 12.5 },
    },
    { name: "twice", input: {}, output: {} },
    { name: "twice", input: {}, output: {} },
  ];

  it("reduce keys to bare names and read holds as true", () => {
    expect(resolveCase(doc, "frail")).toEqual({
      name: "frail",
      period: "2027-01",
      inputs: { individual_has_serious_or_complex_medical_condition: true, individual_years_in_recovery_from_substance_use_disorder: 0, unrelated_input: false },
      outputs: { medically_frail_or_special_medical_needs: true, other: false, amount: 12.5 },
    });
  });

  it("must name exactly one case", () => {
    expect(() => resolveCase(doc, "twice")).toThrow('2 cases named "twice"');
    expect(() => resolveCase(doc, "none")).toThrow('0 cases named "none"');
    expect(() => resolveCase({}, "frail")).toThrow("not a list of cases");
  });

  it("seed only the inputs that feed the rule", () => {
    const resolved = resolveCase(doc, "frail");
    const feeding = new Set(["individual_has_serious_or_complex_medical_condition", "individual_years_in_recovery_from_substance_use_disorder"]);
    expect(caseFacts(resolved, feeding)).toEqual({
      facts: { individual_has_serious_or_complex_medical_condition: true, individual_years_in_recovery_from_substance_use_disorder: 0 },
      dropped: ["unrelated_input"],
    });
    expect(caseFacts(resolved, feeding, { skipFalse: true }).facts).toEqual({ individual_has_serious_or_complex_medical_condition: true });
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

  it("collect the inputs that feed a rule through its dependencies", () => {
    expect([...feedingInputs(graph, "us:f#top")].sort()).toEqual(["a", "b", "c"]);
  });

  it("must headline only the focused rule", () => {
    expect(focusProblems(graph, "us:f#top")).toEqual([]);
    expect(focusProblems({ ...graph, terminalOutputs: ["us:f#top", "us:f#side"] }, "us:f#top")).toEqual([
      'terminalOutputs is ["us:f#top","us:f#side"], not just us:f#top',
    ]);
    expect(focusProblems(graph, "us:f#gone")[0]).toBe("us:f#gone is not in the graph");
    expect(focusProblems(undefined, "us:f#top")).toEqual(["the compose answer has no graph"]);
  });

  it("match facts by form label or input name", () => {
    const feeding = new Set(["applicable_statute_of_limitations_has_expired", "debt_collector_action_concerns_consumer"]);
    expect(matchFacts({ "Applicable Statute Of Limitations Has Expired": true, debt_collector_action_concerns_consumer: false }, feeding)).toEqual({
      facts: { applicable_statute_of_limitations_has_expired: true, debt_collector_action_concerns_consumer: false },
      problems: [],
    });
    expect(matchFacts({ "Not An Input": true }, feeding).problems).toEqual(['"Not An Input" does not feed the rule']);
    expect(normalizeName("Individual Has SNAP-Eligible Income")).toBe("individualhassnapeligibleincome");
  });
});

describe("results", () => {
  describe("the result table", () => {
    const rows = [
      { label: "Substance Use Disorder Stable Recovery Years Minimum", value: "5" },
      { label: "Physical Mental Or Behavioral Health Condition Significantly Impairs Ability", value: "Not reported" },
      { label: "Individual Has Serious Or Complex Medical Condition", value: "True" },
      { label: "Household Income", value: "1,500" },
    ];

    it("shows each sent fact's row and its value", () => {
      const out = resultRowProblems({ "Individual Has Serious Or Complex Medical Condition": controlAnswer("true"), household_income: controlAnswer("1500") }, rows);
      expect(out).toEqual({ problems: [], show: ["Individual Has Serious Or Complex Medical Condition", "Household Income"], notReported: [], missing: [] });
    });

    it("fails a sent fact whose row shows another value", () => {
      const out = resultRowProblems({ physical_mental_or_behavioral_health_condition_significantly_impairs_ability: controlAnswer("true") }, rows);
      expect(out.problems).toEqual([expect.stringContaining('shows "Not reported", not "True"')]);
      expect(out.show).toEqual(["Physical Mental Or Behavioral Health Condition Significantly Impairs Ability"]);
    });

    it("fails a sent fact whose label two rows carry", () => {
      const twice = [...rows, { label: "Individual Has Serious Or Complex Medical Condition", value: "False" }];
      const out = resultRowProblems({ "Individual Has Serious Or Complex Medical Condition": controlAnswer("true") }, twice);
      expect(out.problems).toEqual([expect.stringContaining("2 result rows carry this label")]);
      expect(out.show).toEqual([]);
    });

    it("notes a fact left at its default that the table calls Not reported, and a fact with no row", () => {
      const out = resultRowProblems({ "Physical Mental Or Behavioral Health Condition Significantly Impairs Ability": controlAnswer(""), "Some Deeper Input": controlAnswer("true") }, rows);
      expect(out).toEqual({ problems: [], show: [], notReported: ["Physical Mental Or Behavioral Health Condition Significantly Impairs Ability"], missing: ["Some Deeper Input"] });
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

  it("need the headline to name the rule with the expected value", () => {
    expect(headlineMatches({ label: "Legal Action Prohibited", value: "True" }, "legal_action_prohibited", true)).toBe(true);
    expect(headlineMatches({ label: "Legal Action Prohibited", value: "False" }, "legal_action_prohibited", true)).toBe(false);
    expect(headlineMatches({ label: "Duplicative Dispute", value: "True" }, "legal_action_prohibited", true)).toBe(false);
    expect(headlineMatches(null, "legal_action_prohibited", true)).toBe(false);
  });

  it("take a run's answer from its last successful calculation of the rule", () => {
    const root = { status: 200, variables: null, outputs: { x: true } };
    const traced = { status: 200, variables: ["x", "y"], outputs: { x: false, y: 1 } };
    const failed = { status: 500, variables: ["x"], outputs: null };
    expect(pickCalculation([traced, root, failed], "x")).toBe(traced);
    expect(pickCalculation([root], "x")).toBe(root);
    expect(pickCalculation([failed], "x")).toBeNull();
  });

  it("read a form control as the answer a run sends", () => {
    expect(controlAnswer("")).toEqual({ isDefault: true });
    expect(controlAnswer("true")).toEqual({ isDefault: false, value: true });
    expect(controlAnswer("false")).toEqual({ isDefault: false, value: false });
    expect(controlAnswer("4")).toEqual({ isDefault: false, value: 4 });
    expect(controlAnswer(" ")).toEqual({ isDefault: false, value: " " });
  });

  it("need every answered fact sent as shown and applied", () => {
    const form = {
      individual_has_serious_or_complex_medical_condition: { isDefault: false, value: true },
      condition_significantly_impairs: { isDefault: true },
      years_in_recovery: { isDefault: false, value: 4 },
    };
    const sent = { "us:f#input.individual_has_serious_or_complex_medical_condition": true, years_in_recovery: 4 };
    expect(sentFactProblems(form, sent, ["individual_has_serious_or_complex_medical_condition", "years_in_recovery"])).toEqual([]);
    expect(sentFactProblems(form, sent, null)).toEqual([]);
    expect(sentFactProblems(form, { years_in_recovery: 5 }, null)).toEqual([
      "individual_has_serious_or_complex_medical_condition: the field shows true, but the run didn't send it",
      "years_in_recovery: the field shows 4, but the run sent 5",
    ]);
    expect(sentFactProblems(form, sent, ["years_in_recovery"])).toEqual([
      "individual_has_serious_or_complex_medical_condition: the run sent it, but the engine didn't apply it",
    ]);
  });

  it("leave room under the calculate rate limit", () => {
    const now = 100_000;
    const times = Array.from({ length: 16 }, (_, i) => now - 30_000 + i * 1000);
    expect(rateWait(times, now)).toBe(0);
    times.push(now - 1000);
    // 17 in the window: wait for the oldest to leave it.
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

  it("show in half-open windows that never overlap", () => {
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
    expect(timelineProblems(timeline)).toEqual([]);
    expect(timelineProblems([{ id: "a", text: "A", from: 0, to: 4 }, { id: "b", text: "B", from: 3, to: null }])).toEqual(["a overlaps b"]);
  });

  it("drop a caption replaced at once", () => {
    expect(buildTimeline([{ id: "a", text: "A", start: 2 }, { id: "b", text: "B", start: 2 }], 0)).toEqual([{ id: "b", text: "B", from: 2, to: null }]);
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
    expect(text[0]).toContain("enable='gte(t,0.300)*lt(t,5.000)'");
    // Escaped for both levels ffmpeg unescapes inside -vf.
    expect(text[0]).toContain(String.raw`fontfile=/fonts/Bold\\: A.ttf`);
    expect(text.every((filter) => filter.startsWith("drawtext=") && filter.includes("expansion=none") && filter.includes("fontcolor=0xfaf9f6"))).toBe(true);
    expect(text[2]).toContain("enable='gte(t,5.000)'");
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

  it("take one still inside each window", () => {
    expect(stillTimes([{ id: "a", text: "A", from: 1, to: 2 }, { id: "b", text: "B", from: 2, to: null }], 20)).toEqual([
      { id: "a", t: 1.5 },
      { id: "b", t: 4.5 },
    ]);
  });
});

describe("video", () => {
  const frames = [
    { file: "/out/raw/000000.jpg", t: 0.5 },
    { file: "/out/raw/000001.jpg", t: 2.0 },
    { file: "/out/raw/it's.jpg", t: 3.0 },
    { file: "/out/raw/000003.jpg", t: 9.0 },
  ];

  it("play each screencast frame until the next, from the frame showing at the start", () => {
    expect(concatList(frames, 1.5, 4.0).split("\n")).toEqual([
      "ffconcat version 1.0",
      "file '/out/raw/000000.jpg'",
      "duration 0.500000",
      "file '/out/raw/000001.jpg'",
      "duration 1.000000",
      "file '/out/raw/it'\\''s.jpg'",
      "duration 1.000000",
      "file '/out/raw/it'\\''s.jpg'",
      "",
    ]);
  });

  it("hold the first frame when the video starts before it", () => {
    expect(concatList(frames, 0, 1.0)).toBe("ffconcat version 1.0\nfile '/out/raw/000000.jpg'\nduration 1.000000\nfile '/out/raw/000000.jpg'\n");
  });

  it("refuse an empty or backwards video", () => {
    expect(() => concatList([], 0, 1)).toThrow("no frames");
    expect(() => concatList(frames, 2, 2)).toThrow("before it starts");
  });

  const grey = (level: number) => new Uint8Array(16).fill(level);

  it("measure frame difference as the mean absolute grey-level change", () => {
    expect(frameDiff(grey(10), grey(10))).toBe(0);
    expect(frameDiff(grey(10), grey(14))).toBe(4);
  });

  it("find one- and two-frame flashes and nothing else", () => {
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
  });
});

// A six-glyph font: .notdef (500 units), A (600), and B, x, y and z, which sit
// past the last full horizontal metric and so share its 600. The cmap maps A-B
// (glyphs 1-2) by delta, and x-z (glyphs 3-5) in format 4 through the glyph id
// array (5, 6, 7) plus a delta of -2, or in format 12 as a second group.
function tinyFont(format: 4 | 12): Buffer {
  const u16 = (...values: number[]) => values.flatMap((v) => [(v >> 8) & 0xff, v & 0xff]);
  const u32 = (...values: number[]) => values.flatMap((v) => [...u16(v >>> 16), ...u16(v & 0xffff)]);
  const head = Array(54).fill(0);
  head.splice(18, 2, ...u16(1000));
  const hhea = Array(36).fill(0);
  hhea.splice(34, 2, ...u16(2));
  const hmtx = [...u16(500, 0, 600, 0), ...u16(0, 0, 0, 0)];
  const subtable =
    format === 4
      ? // endCode, pad, startCode, idDelta (1 - 0x41, -2, 1), idRangeOffset (x-z: 4 bytes on to glyphIdArray), glyphIdArray
        [...u16(4, 46, 0, 6, 4, 1, 2), ...u16(0x42, 0x7a, 0xffff), ...u16(0), ...u16(0x41, 0x78, 0xffff), ...u16((1 - 0x41) & 0xffff, -2 & 0xffff, 1), ...u16(0, 4, 0), ...u16(5, 6, 7)]
      : [...u16(12, 0), ...u32(40, 0, 2), ...u32(0x41, 0x42, 1), ...u32(0x78, 0x7a, 3)];
  const cmap = [...u16(0, 1), ...u16(3, format === 4 ? 1 : 10), ...u32(12), ...subtable];
  const tables: [string, number[]][] = [["cmap", cmap], ["head", head], ["hhea", hhea], ["hmtx", hmtx]];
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
  });

  it("refuse a file that isn't a single TrueType or OpenType font", () => {
    const woff2 = Buffer.from("wOF2" + "\0".repeat(60), "latin1");
    expect(() => fontMetrics(woff2)).toThrow("the caption font is a WOFF2 font; name a single .ttf or .otf file");
    expect(() => fontMetrics(Buffer.from("not a font at all", "latin1"))).toThrow("not a TrueType or OpenType font");
  });

  it("fail a line too wide for the band, or a character the font lacks", () => {
    const metrics = fontMetrics(tinyFont(4));
    const video = { ...DEFAULTS, width: 200, sideMargin: 10 };
    // 10 characters at 18 px are 180 px, which fits 200 - 2 x 10.
    expect(captionFit({ a: "ABABABABAB" }, video, metrics)).toEqual({ room: 180, lines: [{ id: "a", text: "ABABABABAB", width: 180 }], problems: [] });
    expect(captionFit({ a: "ABABABABABA" }, video, metrics).problems).toEqual(['captions.a: "ABABABABABA" is 198 px wide; the band leaves 180 px (video.side_margin is 10 px at each side)']);
    expect(captionFit({ a: "AC" }, video, metrics).problems).toEqual(['captions.a: the caption font has no glyph for "C"']);
  });

  it("measure the default caption font, Geist SemiBold, from this repository's dependencies", () => {
    const metrics = fontMetrics(fs.readFileSync(path.join(ROOT, DEFAULTS.captionFont)));
    expect([..."Aa1(.):'"].every((ch) => metrics.glyph(ch.codePointAt(0)!) > 0)).toBe(true);
    expect(textWidth("W", metrics, 30).width).toBeGreaterThan(textWidth("i", metrics, 30).width);
  });

  it("measure Geist SemiBold 1.7.0 as an independent reader does", () => {
    // A separate parse of this exact file (a review on 2026-12-01) gives 1000
    // units per em and 24,883 units for this line, 746.49 px at 30 px. Only
    // that file is pinned; a geist upgrade skips this check.
    const bytes = fs.readFileSync(path.join(ROOT, DEFAULTS.captionFont));
    if (createHash("sha256").update(bytes).digest("hex") !== "8a096dff8c92054201f22475447a0ec02800d3f5eb391f3c936b96af3df94851") return;
    const metrics = fontMetrics(bytes);
    expect(metrics.unitsPerEm).toBe(1000);
    expect(textWidth("suing or threatening to sue over a time-barred debt", metrics, 30).width).toBeCloseTo(746.49, 2);
  });
});
