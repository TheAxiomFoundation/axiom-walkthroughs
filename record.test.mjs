import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import { expect, it, vi } from "vitest";
import { matchSelectOption, SELECTORS } from "./lib.mjs";
import { isPassingVideoTake } from "./take.mjs";

const file = "us:example";
const rule = "example_rule";
const fact = "example_fact";
const secondFact = "another_fact";
const overflowRule = "overflow_rule";
const legalId = `${file}#${rule}`;
const inputId = `${file}#input.${fact}`;
const wrongInputId = `us:other#input.${fact}`;
const scenarioFixture = new URL("./test/fixtures/example.yaml", import.meta.url);
const caseFixture = new URL("./test/fixtures/example.test.yaml", import.meta.url);
const defaultSteps = [
  { open: "r" }, { tab: "Run" }, { set: { [fact]: true } }, { run: { expect: { [rule]: true } } },
];

// Drive the real recorder (including preflight, warm-up, request observation,
// fact checks, run classification, and publication) without launching Chrome.
// The fake page gives each Boolean control its own values and result row.
async function recordFixture({
  fault = null, video = false, defaultValue = false,
  steps = defaultSteps, controls = [fact], companion = null, overflow = false,
  compose = false, companionOutput = null, companionInput = null,
  graphRules = [], apiOutputs = {}, openRuleName = rule,
  captions = Object.fromEntries(steps.filter((step) => step.caption).map((step) => [step.caption, "A caption"])),
  pageEvaluate = () => undefined, onWait = () => {},
} = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-record-"));
  const scenario = path.join(scratch, "example.yaml");
  const out = path.join(scratch, "out");
  const inputs = controls.map((name) => ({ legalId: `${file}#${compose ? name : `input.${name}`}`, name }));
  const graph = {
    rules: [{ legalId, name: openRuleName, inputDeps: inputs.map((input) => input.legalId) }],
    inputs,
    ownOutputs: [legalId], terminalOutputs: [legalId],
  };
  if (overflow) {
    graph.rules.push({ legalId: `${file}#${overflowRule}`, name: overflowRule });
  }
  graph.rules.push(...graphRules);
  let contexts = 0;
  const browser = {
    async close() {},
    async newContext() {
      const recording = ++contexts > 1;
      const values = new Map(controls.map((name) => [name, ""]));
      let reads = 0, period = null;
      const headline = { label: "Example Rule", value: "True" };
      const page = new EventEmitter();
      function calculate(status, { delay = 0, overflowRequest = false } = {}) {
        const wrongQualification = recording && fault === (overflowRequest ? "wrong overflow facts" : "wrong primary facts");
        const facts = Object.fromEntries(inputs.flatMap(({ name, legalId: id }) => {
          const value = values.get(name);
          const key = wrongQualification && name === fact ? wrongInputId : compose ? name : id;
          return value === "" ? [] : [[key, value === "true"]];
        }));
        const applied = Object.keys(facts);
        if (recording && !overflowRequest && fault === "wrong applied fact") {
          const index = applied.indexOf(compose ? fact : inputId);
          if (index >= 0) applied[index] = wrongInputId;
        }
        const variables = overflowRequest ? [overflowRule] : [rule, "trace"];
        const outputs = overflowRequest ? { [overflowRule]: true } : { ...apiOutputs, [rule]: true };
        const body = { root: file, variables, facts, period };
        const req = {
          method: () => "POST", url: () => "https://axiom.org/api/axiom/runtime/calculate",
          postData: () => JSON.stringify(body), timing: () => ({ startTime: Date.now(), responseEnd: 0 }),
        };
        page.emit("request", req);
        page.emit("response", {
          request: () => req, url: req.url, status: () => status,
          json: async () => {
            if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
            page.emit("requestfinished", req);
            return status === 200 ? { outputs, applied, period } : {};
          },
        });
      }
      const locator = (selector, name = null) => ({
        locator: (child) => locator(child, name),
        first() { return this; }, nth(index) { return locator(selector, controls[index]); }, filter() { return this; },
        getByRole: (_role, { name }) => locator(name),
        async waitFor() {}, async scrollIntoViewIfNeeded() {}, async boundingBox() { return null; },
        async click() {
          if (selector === SELECTORS.runButton) {
            calculate(200);
            // A successful traced response arrives first, but it cannot be
            // adopted if a later request for the same root fails in drain().
            if (recording && fault === "late failure") calculate(500, { delay: 100 });
            if (recording && overflow) calculate(200, { overflowRequest: true });
          }
        },
        async selectOption(target) { values.set(name, target); },
        async fill(target) { period = target; },
        async inputValue() { return period; },
        async evaluate(fn, args) {
          if (selector === "select, input" && fn.toString().includes("el.tagName")) {
            const value = values.get(name);
            const contradictory = fault === "contradiction after entry" && ++reads >= 2
              || fault === "label drift" && ++reads >= 3;
            const options = [
              { value: "", label: String(defaultValue) },
              { value: String(!defaultValue), label: contradictory ? String(defaultValue) : String(!defaultValue) },
            ];
            return { tag: "select", value, shown: options.find((o) => o.value === value).label, options };
          }
          if (args?.want) {
            return { covered: 0, clippedX: 0, hasHeadline: true, found: args.want.length,
              items: Array.from({ length: args.want.length + 1 }, (_, i) => ({ top: 100 + 20 * i, bottom: 120 + 20 * i })),
              view: { top: 0, bottom: 720 } };
          }
          if (selector === SELECTORS.resultSummary) return headline;
          return { covered: 0, clippedX: 0 };
        },
        async evaluateAll() {
          if (selector === "label") return controls;
          if (selector === SELECTORS.resultRows) return controls.map((label) => {
            const value = values.get(label);
            return { label, value: value === "" ? "Not reported" : value === "true" ? "True" : "False" };
          });
          return [];
        },
      });
      Object.assign(page, {
        locator, getByText: () => locator("text"), async goto() {},
        async waitForTimeout(ms) { onWait(ms); },
        async evaluate(fn) {
          const result = pageEvaluate(fn);
          if (result !== undefined) return result;
          if (fn.toString().includes("__walkthroughResult?.read")) return { headline, renderedAt: Date.now() };
        },
        async screenshot({ path: filename }) { fs.writeFileSync(filename, "still"); },
        async content() { return ""; },
      });
      return { async newPage() { return page; }, async newCDPSession() { return {}; }, async addInitScript() {}, async close() {} };
    },
  };
  const oldArgv = process.argv;
  const oldExit = process.exitCode;
  const oldFetch = globalThis.fetch;
  try {
    const fixture = yaml.load(fs.readFileSync(scenarioFixture, "utf8"));
    const config = { ...fixture, captions, steps };
    if (companion === null) {
      config.rules = { r: { file, rule } };
    } else {
      const tests = yaml.load(fs.readFileSync(caseFixture, "utf8"));
      const demo = tests.cases.find((item) => item.name === "demo");
      if (companion === "wrong input") {
        demo.input = { [wrongInputId]: demo.input[inputId] };
      }
      if (companionInput !== null) demo.input = companionInput;
      if (companionOutput !== null) demo.output = companionOutput;
      fs.writeFileSync(path.join(scratch, config.rules.r.tests.local), yaml.dump(tests));
    }
    fs.writeFileSync(scenario, yaml.dump(config));
    process.argv = ["node", "record.mjs", "--scenario", scenario, "--out", out, ...(video ? [] : ["--no-video"])];
    process.exitCode = undefined;
    globalThis.fetch = async () => Response.json({
      graph,
      inputs: controls.map((name) => ({ name, dtype: "bool", default: defaultValue })),
    });
    vi.resetModules();
    vi.doMock("playwright", () => ({ chromium: { launch: async () => browser } }));
    await import("./record.mjs");
    const files = fs.readdirSync(out);
    const published = files.includes("run-log.json");
    const logFile = ["run-log.json", "failed-run-log.json", "stills-log.json"].find((name) => files.includes(name));
    const passingVideo = isPassingVideoTake(out);
    return { exitCode: process.exitCode, published, passingVideo, logFile, log: JSON.parse(fs.readFileSync(path.join(out, logFile), "utf8")) };
  } finally {
    vi.doUnmock("playwright");
    process.argv = oldArgv;
    process.exitCode = oldExit;
    globalThis.fetch = oldFetch;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function recordVideoFixture(options) {
  let now = 1_800_000_000_000, t0;
  const frames = [{ file: "initial.jpg", t: 0, sha256: "initial" }];
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.doMock("./take.mjs", async (original) => ({
    ...await original(),
    startCapture: async (_cdp, options) => {
      t0 = options.t0;
      return { frames, async stop() {} };
    },
  }));
  vi.doMock("node:child_process", () => ({
    execFileSync(command, args) {
      if (command === "ffprobe") return Buffer.from("10");
      if (command === "ffmpeg" && args.includes("concat")) {
        fs.writeFileSync(args.at(-1), "synthetic video");
        return Buffer.alloc(0);
      }
      if (command === "ffmpeg" && args.includes("rawvideo")) {
        const height = Number(/scale=160:(\d+)/.exec(args[args.indexOf("-vf") + 1])[1]);
        return Buffer.alloc(3 * 160 * height * 3);
      }
      throw new Error(`unexpected encoder command: ${command} ${args.join(" ")}`);
    },
  }));
  try {
    return await recordFixture({
      ...options,
      video: true,
      onWait(ms) { now += ms; },
      pageEvaluate(fn) {
        if (fn.toString().includes("requestAnimationFrame(() => requestAnimationFrame")) {
          now += 10;
          const id = `paint-${frames.length}`;
          frames.push({ file: `${id}.jpg`, t: (now - t0) / 1000, sha256: id });
        }
      },
    });
  } finally {
    vi.doUnmock("node:child_process");
    vi.doUnmock("./take.mjs");
    clock.mockRestore();
  }
}

it("refuses a contradictory displayed boolean label when matching a select option", () => {
  expect(() => matchSelectOption([{ value: "", label: "false" }], true, fact, true)).toThrow(/label/i);
  expect(() => matchSelectOption([{ value: "true", label: "false" }], true, fact, false)).toThrow(/label/i);
});

it("fails the actual recorded run when drain invalidates a preliminary traced success", async () => {
  const { exitCode, published, log } = await recordFixture({ fault: "late failure" });
  expect(log.calculate.map((entry) => entry.status)).toEqual([200, 200, 500]);
  expect(exitCode).toBe(1);
  expect(published).toBe(false);
  expect(log.failures).toEqual([expect.stringContaining("no adopted calculate answer")]);
});

it.each(["contradiction after entry", "label drift"])("fails the actual recorded run on %s with an unchanged raw value", async (fault) => {
  const { exitCode, published, log } = await recordFixture({ fault });
  expect(log.warmup).toHaveLength(1);
  expect(exitCode).toBe(1);
  expect(published).toBe(false);
  expect(log.failures).toEqual(expect.arrayContaining([expect.stringMatching(/example_fact.*(?:shows|label).*false/i)]));
});

it("writes a stills log for a matching run without publishing a video take", async () => {
  const { exitCode, published, logFile, log } = await recordFixture();
  expect(exitCode).toBe(0);
  expect(published).toBe(false);
  expect(logFile).toBe("stills-log.json");
  expect(log.failures).toEqual([]);
  expect(log.runs[0]).toMatchObject({ ok: true, sent: { [inputId]: true }, applied: [inputId], headlineFresh: true });
});

it("accepts the matching companion case and rejects the wrong companion input", async () => {
  const steps = [{ open: "r" }, { tab: "Run" }, { set_case: "demo" }, { run: { case: "demo" } }];
  const correct = await recordFixture({ steps, companion: "matching input" });
  expect(correct).toMatchObject({ exitCode: 0, published: false, logFile: "stills-log.json" });
  expect(correct.log.failures).toEqual([]);
  expect(correct.log.runs[0]).toMatchObject({ ok: true, sent: { [inputId]: true }, applied: [inputId] });

  const wrong = await recordFixture({ steps, companion: "wrong input" });
  expect(wrong).toMatchObject({ exitCode: 1, published: false, logFile: "failed-run-log.json" });
  expect(wrong.log.calculate).toEqual([]);
  expect(wrong.log.failures).toEqual(expect.arrayContaining([expect.stringContaining(wrongInputId)]));
});

it.each([
  ["set_case", { set_case: "demo" }, { run: { expect: { [rule]: true } } }],
  ["run.case", { set: { [fact]: true } }, { run: { case: "demo" } }],
])("matches qualified companion inputs on a compose graph for %s", async (_action, set, run) => {
  const steps = [{ open: "r" }, { tab: "Run" }, set, run];
  const correct = await recordFixture({ steps, compose: true, companion: "matching input" });
  expect(correct).toMatchObject({ exitCode: 0, published: false, logFile: "stills-log.json" });
  expect(correct.log.failures).toEqual([]);
  expect(correct.log.runs[0]).toMatchObject({ ok: true, sent: { [fact]: true }, applied: [fact] });

  const wrong = await recordFixture({ steps, compose: true, companion: "wrong input" });
  expect(wrong).toMatchObject({ exitCode: 1, published: false, logFile: "failed-run-log.json" });
  expect(wrong.log.calculate).toEqual([]);
  expect(wrong.log.failures).toEqual(expect.arrayContaining([expect.stringContaining(wrongInputId)]));
});

const runCaseSteps = [...defaultSteps.slice(0, -1), { run: { case: "demo" } }];
const otherRuleId = `us:other#${rule}`;

it("publishes a passing video when the companion output belongs to the open rule", async () => {
  const result = await recordVideoFixture({ steps: runCaseSteps, companion: "matching input" });
  expect(result).toMatchObject({ exitCode: 0, published: true, passingVideo: true, logFile: "run-log.json" });
});

it.each([
  ["O1 wrong module only", { [otherRuleId]: "holds" }, `no expected ${legalId}`],
  ["O2 open rule first", { [legalId]: "not_holds", [otherRuleId]: "holds" }, `ambiguous output ${rule}`],
  ["O3 open rule last", { [otherRuleId]: "holds", [legalId]: "not_holds" }, `ambiguous output ${rule}`],
])("refuses a passing video for conflicting companion output identity (%s)", async (_case, companionOutput, diagnostic) => {
  const result = await recordVideoFixture({ steps: runCaseSteps, companion: "matching input", companionOutput });
  expect(result).toMatchObject({ exitCode: 1, published: false, passingVideo: false, logFile: "failed-run-log.json" });
  expect(result.log.failures).toEqual(expect.arrayContaining([expect.stringContaining(diagnostic)]));
  expect(result.log.calculate).toEqual([]);
});

it("uses a qualified companion output only when its rule is in the graph", async () => {
  const runWithOutput = (output) => [...defaultSteps.slice(0, -1), { run: { case: "demo", outputs: [output] } }];
  const matchingOutput = `${file}#${overflowRule}`;
  const correct = await recordFixture({
    overflow: true, steps: runWithOutput(matchingOutput), companion: "matching input",
    companionOutput: { [legalId]: "holds", [matchingOutput]: "holds" },
  });
  expect(correct).toMatchObject({ exitCode: 0, published: false, logFile: "stills-log.json" });
  expect(correct.log.runs[0].checks).toContainEqual({ output: overflowRule, expected: true, api: true, ok: true });

  const wrongOutput = `us:other#${overflowRule}`;
  const wrong = await recordFixture({
    overflow: true, steps: runWithOutput(wrongOutput), companion: "matching input",
    companionOutput: { [legalId]: "holds", [wrongOutput]: "holds" },
  });
  expect(wrong).toMatchObject({ exitCode: 1, published: false, logFile: "failed-run-log.json" });
  expect(wrong.log.failures).toEqual(expect.arrayContaining([expect.stringContaining(wrongOutput)]));
});

// The API answers by bare rule name, so every name a run reads must belong to
// exactly one graph rule, and the open rule's name to the open rule.
const helperId = `${file}#helper`;
const otherHelperId = "us:other#helper";
const runWithOutputs = (outputs) => [...defaultSteps.slice(0, -1), { run: { case: "demo", outputs } }];
const refusedBeforeCalculation = (result) => {
  expect(result).toMatchObject({ exitCode: 1, published: false, passingVideo: false, logFile: "failed-run-log.json" });
  expect(result.log.calculate).toEqual([]);
};

it("refuses a passing video when a selected output's graph name is the open rule's (N4)", async () => {
  const result = await recordVideoFixture({
    steps: runWithOutputs([helperId]), companion: "matching input",
    graphRules: [{ legalId: helperId, name: rule }],
    companionOutput: { [legalId]: "not_holds", [helperId]: "holds" },
  });
  refusedBeforeCalculation(result);
  expect(result.log.failures).toEqual(expect.arrayContaining([
    expect.stringContaining(`${legalId} and ${helperId} both map to graph rule name ${rule}`),
    expect.stringContaining(`graph rule name ${rule} belongs to 2 rules (${legalId}, ${helperId})`),
  ]));
});

it.each([
  ["N1 us:other#helper", otherHelperId, { [otherHelperId]: "holds" }],
  ["N2 us:example#helper", helperId, { [helperId]: "holds" }],
  ["N1b bare helper", "helper", { [otherHelperId]: "holds" }],
])("refuses a passing video when a selected output's graph name belongs to two rules (%s)", async (_case, selector, output) => {
  const result = await recordVideoFixture({
    steps: runWithOutputs([selector]), companion: "matching input",
    graphRules: [{ legalId: helperId, name: "helper" }, { legalId: otherHelperId, name: "helper" }],
    apiOutputs: { helper: true },
    companionOutput: { [legalId]: "holds", ...output },
  });
  refusedBeforeCalculation(result);
  expect(result.log.failures).toEqual([
    expect.stringContaining(`graph rule name helper belongs to 2 rules (${helperId}, ${otherHelperId})`),
  ]);
});

it("refuses a passing video when another module's rule shares the open rule's name (N3)", async () => {
  const result = await recordVideoFixture({ graphRules: [{ legalId: otherRuleId, name: rule }] });
  refusedBeforeCalculation(result);
  expect(result.log.failures).toEqual([
    expect.stringContaining(`graph rule name ${rule} belongs to 2 rules (${legalId}, ${otherRuleId})`),
  ]);
});

it("refuses a passing video when the open rule's name belongs to a different graph rule", async () => {
  const result = await recordVideoFixture({ openRuleName: "renamed_rule", graphRules: [{ legalId: helperId, name: rule }] });
  refusedBeforeCalculation(result);
  expect(result.log.failures).toEqual([
    expect.stringContaining(`graph rule name ${rule} belongs to ${helperId}, not the open rule ${legalId}`),
  ]);
});

it("refuses a passing video when the graph lists a selected output's rule ID twice", async () => {
  const result = await recordVideoFixture({
    steps: runWithOutputs([helperId]), companion: "matching input",
    graphRules: [{ legalId: helperId, name: "helper" }, { legalId: helperId, name: "helper_copy" }],
    apiOutputs: { helper: true },
    companionOutput: { [legalId]: "holds", [helperId]: "holds" },
  });
  refusedBeforeCalculation(result);
  expect(result.log.failures).toEqual([expect.stringContaining(`${helperId} is listed 2 times in r's graph`)]);
});

it("publishes a passing video for a selected output whose graph name is unique", async () => {
  const result = await recordVideoFixture({
    steps: runWithOutputs([helperId]), companion: "matching input",
    graphRules: [{ legalId: helperId, name: "helper" }, { legalId: "us:other#other_helper", name: "other_helper" }],
    apiOutputs: { helper: true },
    companionOutput: { [legalId]: "holds", [helperId]: "holds" },
  });
  expect(result).toMatchObject({ exitCode: 0, published: true, passingVideo: true, logFile: "run-log.json" });
  expect(result.log.failures).toEqual([]);
  expect(result.log.runs[0].checks).toEqual([
    { output: rule, expected: true, api: true, ok: true },
    { output: "helper", expected: true, api: true, ok: true },
  ]);
});

it("refuses a malformed companion input key in the open rule's module (N9)", async () => {
  const nestedKey = `${file}#input.input.${fact}`;
  const result = await recordFixture({
    steps: [{ open: "r" }, { tab: "Run" }, { set_case: "demo" }, { run: { case: "demo" } }],
    compose: true, companion: "matching input", companionInput: { [nestedKey]: true },
  });
  expect(result).toMatchObject({ exitCode: 1, published: false, logFile: "failed-run-log.json" });
  expect(result.log.calculate).toEqual([]);
  expect(result.log.failures).toEqual(expect.arrayContaining([expect.stringContaining(`qualified case input ${nestedKey}`)]));
});

// A companion case can set every input of its module and list several
// outputs; the open rule here reads only example_fact.
const caseSteps = [{ open: "r" }, { tab: "Run" }, { set_case: "demo" }, { run: { case: "demo" } }];
const siblingFacts = ["middle_fact", "downstream_fact", "extra_fact"];
const siblingOutputs = { [`${file}#middle_rule`]: "holds", [`${file}#downstream_rule`]: "not_holds" };

it.each([
  ["three sibling rules' inputs", Object.fromEntries(siblingFacts.map((name) => [`${file}#input.${name}`, true])), []],
  ["a sibling rule's ID", { [`${file}#middle_rule`]: true }, [{ legalId: `${file}#middle_rule`, name: "middle_rule" }]],
])("publishes a passing video from a case that also sets %s, dropping them with a note", async (_case, extra, graphRules) => {
  const result = await recordVideoFixture({
    steps: caseSteps, companion: "matching input", graphRules,
    companionInput: { [inputId]: true, ...extra },
    companionOutput: { [legalId]: "holds", ...siblingOutputs },
  });
  expect(result).toMatchObject({ exitCode: 0, published: true, passingVideo: true, logFile: "run-log.json" });
  expect(result.log.failures).toEqual([]);
  const count = Object.keys(extra).length;
  expect(result.log.notes).toContain(`steps[2]: case demo sets ${count} inputs that don't feed ${rule}; left unanswered`);
  expect(result.log.runs[0].sent).toEqual({ [inputId]: true });
  expect(result.log.runs[0].applied).toEqual([inputId]);
  expect(result.log.runs[0].checks).toEqual([{ output: rule, expected: true, api: true, ok: true }]);
});

it("sends every module input from the same case when the open rule reads them all", async () => {
  const controls = [fact, ...siblingFacts];
  const ids = controls.map((name) => `${file}#input.${name}`);
  const result = await recordFixture({
    steps: caseSteps, companion: "matching input", controls,
    companionInput: Object.fromEntries(ids.map((id) => [id, true])),
    companionOutput: { [legalId]: "holds", ...siblingOutputs },
  });
  expect(result).toMatchObject({ exitCode: 0, published: false, logFile: "stills-log.json" });
  expect(result.log.failures).toEqual([]);
  expect(result.log.notes.filter((note) => note.includes("left unanswered"))).toEqual([]);
  expect(result.log.runs[0].sent).toEqual(Object.fromEntries(ids.map((id) => [id, true])));
  expect(result.log.runs[0].applied).toEqual(ids);
});

it.each([
  `${file}#input.input.${fact}`,
  `${file}#INPUT.${fact}`,
  `${file}#`,
  `${file}#input.${fact}#`,
])("refuses a case whose malformed key %s is in the open rule's module", async (key) => {
  const result = await recordFixture({
    steps: caseSteps, companion: "matching input",
    companionInput: { [inputId]: true, [key]: true },
  });
  expect(result).toMatchObject({ exitCode: 1, published: false, logFile: "failed-run-log.json" });
  expect(result.log.calculate).toEqual([]);
  expect(result.log.failures).toEqual(expect.arrayContaining([
    expect.stringContaining(`steps[2]: qualified case input ${key} is in ${file}, the open rule's module`),
    expect.stringContaining(`steps[3]: qualified case input ${key} is in ${file}, the open rule's module`),
  ]));
});

it("rejects matching wrong-module sent and applied IDs in the primary calculation", async () => {
  const result = await recordFixture({ fault: "wrong primary facts" });
  expect(result).toMatchObject({ exitCode: 1, published: false, logFile: "failed-run-log.json" });
  expect(result.log.runs[0]).toMatchObject({ ok: false, sent: { [wrongInputId]: true }, applied: [wrongInputId] });
  expect(result.log.failures).toEqual(expect.arrayContaining([expect.stringContaining("(primary)")]));
});

it("rejects a wrong applied ID even when the primary request sent the correct ID", async () => {
  const result = await recordFixture({ fault: "wrong applied fact" });
  expect(result).toMatchObject({ exitCode: 1, published: false, logFile: "failed-run-log.json" });
  expect(result.log.runs[0]).toMatchObject({ ok: false, sent: { [inputId]: true }, applied: [wrongInputId] });
  expect(result.log.failures).toEqual(expect.arrayContaining([expect.stringContaining("(primary)")]));
});

it("verifies matching overflow facts and rejects matching wrong-module overflow IDs", async () => {
  const steps = [...defaultSteps.slice(0, -1), { run: { expect: { [rule]: true, [overflowRule]: true } } }];
  const correct = await recordFixture({ steps, overflow: true });
  expect(correct).toMatchObject({ exitCode: 0, published: false, logFile: "stills-log.json" });
  expect(correct.log.runs[0].checks).toContainEqual({ output: overflowRule, expected: true, api: true, ok: true });
  expect(correct.log.calculate.at(-1)).toMatchObject({ variables: [overflowRule], facts: { [inputId]: true }, applied: [inputId] });

  const wrong = await recordFixture({ steps, overflow: true, fault: "wrong overflow facts" });
  expect(wrong).toMatchObject({ exitCode: 1, published: false, logFile: "failed-run-log.json" });
  expect(wrong.log.runs[0]).toMatchObject({ ok: false, sent: { [inputId]: true }, applied: [inputId] });
  expect(wrong.log.calculate.at(-1)).toMatchObject({ variables: [overflowRule], facts: { [wrongInputId]: true }, applied: [wrongInputId] });
  expect(wrong.log.failures).toEqual(expect.arrayContaining([expect.stringContaining("(overflow)")]));
});

it("records separate paint checkpoints for captioned actions and each fact change", async () => {
  let now = 1_800_000_000_000, t0;
  const frames = [{ file: "loading.jpg", t: 0, sha256: "loading" }];
  const factLabels = [fact, secondFact].map((name) => `steps[2] (${name} set)`);
  let checked;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.doMock("./take.mjs", async (original) => ({
    ...await original(),
    startCapture: async (_cdp, options) => {
      t0 = options.t0;
      return { frames, async stop() {} };
    },
  }));
  vi.doMock("./lib.mjs", async (original) => {
    const lib = await original();
    return { ...lib, captureProblems(paints, options) {
      const { checkpoints } = options;
      const inside = (paint, cp) => paint.t >= cp.afterT && paint.t <= cp.beforeT;
      const stalled = paints.filter((paint, i) => i === 0 || checkpoints.some((cp) =>
        /opened\)|result\)/.test(cp.label) && inside(paint, cp)));
      const factCheckpoints = checkpoints.filter((cp) => factLabels.includes(cp.label));
      checked = {
        labels: checkpoints.map((cp) => cp.label),
        factCheckpoints,
        normal: lib.captureProblems(paints, options),
        stalled: lib.captureProblems(stalled, options),
        withoutFactPaint: factCheckpoints.map((cp) =>
          lib.captureProblems(paints.filter((paint) => !inside(paint, cp)), options)),
      };
      throw new Error("test stops before ffmpeg");
    } };
  });
  try {
    const { log } = await recordFixture({
      video: true,
      controls: [fact, secondFact],
      steps: [
        { open: "r", caption: "title", hold: 0 },
        { tab: "Run", caption: "tab" },
        { set: { [fact]: true, [secondFact]: true }, caption: "set" },
        { caption: "explainer", hold: 0.2 },
        { pause: 0.2, caption: "pause" },
        { blank: true, caption: "blank" },
        { month: "2027-01", caption: "month" },
        { run: { expect: { [rule]: true } }, caption: "result", hold: 0 },
        { edit_inputs: true },
        { set: { [fact]: false } },
      ],
      onWait(ms) { now += ms; },
      pageEvaluate(fn) {
        if (fn.toString().includes("requestAnimationFrame(() => requestAnimationFrame")) {
          now += 10;
          const id = `paint-${frames.length}`;
          frames.push({ file: `${id}.jpg`, sha256: id, t: (now - t0) / 1000 });
        }
      },
    });
    expect(checked?.labels).toEqual([
      "steps[0] (r opened)", "steps[1] (tab)", ...factLabels,
      "steps[3] (caption)", "steps[4] (pause)", "steps[5] (blank)",
      "steps[6] (month)", "steps[7] (r result)", "steps[8] (edit_inputs)",
      `steps[9] (${fact} set)`,
    ]);
    const [first, second] = checked.factCheckpoints;
    expect(log.sets.slice(0, 2)).toEqual([
      expect.objectContaining({ name: fact, t: first.afterT, shows: "true" }),
      expect.objectContaining({ name: secondFact, t: second.afterT, shows: "true" }),
    ]);
    expect(first.beforeT).toBeGreaterThan(first.afterT);
    expect(second.afterT).toBeGreaterThan(first.beforeT);
    expect(second.beforeT).toBeGreaterThan(second.afterT);
    expect(checked.normal).toEqual([]);
    expect(checked.stalled).toEqual(checked.labels.filter((label) => !/opened\)|result\)/.test(label)).map((label) =>
      expect.stringContaining(`stalled before ${label}`)));
    expect(checked.withoutFactPaint).toEqual(factLabels.map((label) => [
      expect.stringContaining(`stalled before ${label} (no encoded frame`),
    ]));
  } finally {
    vi.doUnmock("./take.mjs");
    vi.doUnmock("./lib.mjs");
    clock.mockRestore();
  }
});
