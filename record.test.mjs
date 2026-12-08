import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import { expect, it, vi } from "vitest";
import { matchSelectOption, SELECTORS } from "./lib.mjs";

const file = "us:example";
const rule = "example_rule";
const fact = "example_fact";
const legalId = `${file}#${rule}`;
const inputId = `${file}#input.${fact}`;

// Drive the real recorder (including preflight, warm-up, request observation,
// fact checks, run classification, and publication) without launching Chrome.
// The fake page models a single boolean field and result panel.
async function recordFixture({
  fault = null, video = false, defaultValue = false,
  steps = [{ open: "r" }, { tab: "Run" }, { set: { [fact]: true } }, { run: { expect: { [rule]: true } } }],
  captions = Object.fromEntries(steps.filter((step) => step.caption).map((step) => [step.caption, "A caption"])),
  pageEvaluate = () => undefined, onWait = () => {},
} = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-record-"));
  const scenario = path.join(scratch, "demo.yaml");
  const out = path.join(scratch, "out");
  const graph = {
    rules: [{ legalId, name: rule, inputDeps: [inputId] }],
    inputs: [{ legalId: inputId, name: fact }],
    ownOutputs: [legalId], terminalOutputs: [legalId],
  };
  let contexts = 0;
  const browser = {
    async close() {},
    async newContext() {
      const recording = ++contexts > 1;
      let value = "", reads = 0, period = null;
      const headline = { label: "Example Rule", value: "True" };
      const page = new EventEmitter();
      function calculate(status, delay = 0) {
        const facts = value === "" ? {} : { [inputId]: value === "true" };
        const body = { root: file, variables: [rule, "trace"], facts, period };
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
            return status === 200 ? { outputs: { [rule]: true }, applied: Object.keys(facts), period } : {};
          },
        });
      }
      const locator = (selector) => ({
        locator, first() { return this; }, nth() { return this; }, filter() { return this; },
        getByRole: (_role, { name }) => locator(name),
        async waitFor() {}, async scrollIntoViewIfNeeded() {}, async boundingBox() { return null; },
        async click() {
          if (selector === SELECTORS.runButton) {
            calculate(200);
            // A successful traced response arrives first, but it cannot be
            // adopted if a later request for the same root fails in drain().
            if (recording && fault === "late failure") calculate(500, 100);
          }
        },
        async selectOption(target) { value = target; },
        async fill(target) { period = target; },
        async inputValue() { return period; },
        async evaluate(fn, args) {
          if (selector === "select, input" && fn.toString().includes("el.tagName")) {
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
              items: [{ top: 100, bottom: 120 }], view: { top: 0, bottom: 720 } };
          }
          if (selector === SELECTORS.resultSummary) return headline;
          return { covered: 0, clippedX: 0 };
        },
        async evaluateAll() {
          if (selector === "label") return [fact];
          if (selector === SELECTORS.resultRows) return [{ label: fact, value: value === "" ? "Not reported" : value === "true" ? "True" : "False" }];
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
    fs.writeFileSync(scenario, yaml.dump({ name: "demo", rules: { r: { file, rule } }, captions, steps }));
    process.argv = ["node", "record.mjs", "--scenario", scenario, "--out", out, ...(video ? [] : ["--no-video"])];
    process.exitCode = undefined;
    globalThis.fetch = async () => Response.json({ graph, inputs: [{ name: fact, dtype: "bool", default: defaultValue }] });
    vi.resetModules();
    vi.doMock("playwright", () => ({ chromium: { launch: async () => browser } }));
    await import("./record.mjs");
    const published = fs.existsSync(path.join(out, "run-log.json"));
    const logDir = published ? out : path.join(out, fs.readdirSync(out).find((name) => name.startsWith("failed-take-")));
    return { exitCode: process.exitCode, published, log: JSON.parse(fs.readFileSync(path.join(logDir, "run-log.json"), "utf8")) };
  } finally {
    vi.doUnmock("playwright");
    process.argv = oldArgv;
    process.exitCode = oldExit;
    globalThis.fetch = oldFetch;
    fs.rmSync(scratch, { recursive: true, force: true });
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

it("publishes a normal recorded run with matching visible facts and response", async () => {
  const { exitCode, published, log } = await recordFixture();
  expect(exitCode).toBe(0);
  expect(published).toBe(true);
  expect(log.failures).toEqual([]);
  expect(log.runs[0]).toMatchObject({ ok: true, sent: { [inputId]: true }, headlineFresh: true });
});

it("records separate paint checkpoints for captioned actions and each fact change", async () => {
  let now = 1_800_000_000_000, t0;
  const frames = [{ file: "loading.jpg", t: 0, sha256: "loading" }];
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
      const stalled = paints.filter((paint, i) => i === 0 || checkpoints.some((cp) =>
        /opened\)|result\)/.test(cp.label) && paint.t >= cp.afterT && paint.t <= cp.beforeT));
      checked = {
        labels: checkpoints.map((cp) => cp.label),
        normal: lib.captureProblems(paints, options),
        stalled: lib.captureProblems(stalled, options),
      };
      throw new Error("test stops before ffmpeg");
    } };
  });
  try {
    await recordFixture({
      video: true,
      steps: [
        { open: "r", caption: "title", hold: 0 },
        { tab: "Run", caption: "tab" },
        { set: { [fact]: true }, caption: "set" },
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
      "steps[0] (r opened)", "steps[1] (tab)", `steps[2] (${fact} set)`,
      "steps[3] (caption)", "steps[4] (pause)", "steps[5] (blank)",
      "steps[6] (month)", "steps[7] (r result)", "steps[8] (edit_inputs)",
      `steps[9] (${fact} set)`,
    ]);
    expect(checked.normal).toEqual([]);
    expect(checked.stalled).toEqual(checked.labels.filter((label) => !/opened\)|result\)/.test(label)).map((label) =>
      expect.stringContaining(`stalled before ${label}`)));
  } finally {
    vi.doUnmock("./take.mjs");
    vi.doUnmock("./lib.mjs");
    clock.mockRestore();
  }
});
