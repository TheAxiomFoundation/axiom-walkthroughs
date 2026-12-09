#!/usr/bin/env node
// Records a captioned walkthrough video of the Axiom app (/app) running
// encoded rules on scenarios. A scenario file names the rules to open, the
// steps, the captions and the expected results; README.md describes it.
//
//   node record.mjs --scenario test/fixtures/example.yaml --out out
//
// Options: --out (default out), --base (the app origin; default the
// scenario's base, else https://axiom.org), --rate-log (shared JSON array of
// calculate request timestamps across scenarios; or WALKTHROUGH_RATE_LOG env),
// --check (check the scenario and preflight it against the app's API, then
// stop: no browser), --no-video (run and check every step, take a screenshot
// per caption, encode nothing).
//
// The take fails (exit 1) unless every run's calculate answer, result panel
// headline, sent/applied facts, result table visibility, screencast health,
// caption fit/timeline, artifact hashes, and flash check all pass. Video
// recording needs Chromium (Playwright), FFmpeg, and FFprobe.

import yaml from "js-yaml";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as lib from "./lib.mjs";
import { saveTake, startCapture } from "./take.mjs";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);

const scenarioPath = arg("scenario");
if (!scenarioPath) {
  console.error("usage: record.mjs --scenario <file.yaml> [--out <dir>] [--base <origin>] [--rate-log <file>] [--check] [--no-video]");
  process.exit(2);
}
const REPO = path.dirname(fileURLToPath(import.meta.url));
let scenario;
let scenarioInput;
try {
  scenarioInput = lib.resolveRecorderScenario(REPO, scenarioPath);
  scenario = lib.normalizeScenario(yaml.load(fs.readFileSync(scenarioInput.file, "utf8")));
} catch (err) {
  console.error(`${scenarioPath}: ${err.message}`);
  process.exit(2);
}
const outArg = arg("out");
if (flag("out") && (!outArg || outArg.startsWith("--"))) {
  console.error("--out requires a take directory path");
  process.exit(2);
}
const OUT = path.resolve(outArg ?? "out");
// The caption font: Geist SemiBold from this repository's dependencies (bun install
// puts it there), unless CAPTION_FONT names another. No fallback: a missing or
// unreadable font fails the take rather than drawing captions in some other face.
const FONT = process.env.CAPTION_FONT || path.resolve(REPO, lib.DEFAULTS.captionFont);
const VIDEO = !flag("no-video");
const RATE_LOG = arg("rate-log", process.env.WALKTHROUGH_RATE_LOG || null);
const rawBase = arg("base", scenario.base);
if (!lib.isValidOrigin(rawBase)) {
  console.error(`--base: "${rawBase}" is not a valid http(s) origin`);
  process.exit(2);
}
const base = new URL(rawBase).origin;
const V = scenario.video;

const log = {
  scenario: scenario.name,
  file: scenarioPath,
  base,
  startedAt: new Date().toISOString(),
  tests: {},
  preflight: {},
  warmup: [],
  sets: [],
  runs: [],
  captions: [],
  events: [],
  calculate: [],
  notes: [],
  failures: [],
};
const fail = (message) => {
  log.failures.push(message);
  console.error(`FAIL ${message}`);
};

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return res.json();
}
async function getText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return res.text();
}

// ---- Seed facts and expected values from companion tests -------------------

async function preflight() {
  const testDocs = Object.create(null);
  for (const rule of Object.values(scenario.rules)) {
    if (!rule.tests) continue;
    try {
      const local = rule.tests.local;
      const source = local !== null
        ? fs.readFileSync(lib.resolveScenarioInput(scenarioInput.root, local, path.dirname(scenarioInput.file)), "utf8")
        : await getText(lib.testsUrl(rule.tests));
      const parsed = yaml.load(source);
      if (!Array.isArray(parsed) && !Array.isArray(parsed?.cases)) {
        throw new Error("the tests file is empty or not a list of cases");
      }
      testDocs[rule.key] = parsed;
      log.tests[rule.key] = local !== null ? { local } : { url: lib.testsUrl(rule.tests) };
    } catch (err) {
      fail(`tests for ${rule.key}: ${err.message}`);
    }
  }
  const caseFor = (ruleKey, name) => {
    if (!Object.hasOwn(testDocs, ruleKey)) throw new Error(`tests for ${ruleKey} were not loaded`);
    return lib.resolveCase(testDocs[ruleKey], name);
  };
  for (const step of scenario.steps) {
    const name = step.kind === "set_case" ? step.arg : step.kind === "run" ? step.arg.case : undefined;
    if (name === undefined) continue;
    if (!Object.hasOwn(testDocs, step.rule)) {
      fail(`steps[${step.index}] (${step.rule}): cannot resolve case "${name}" without a valid tests file`);
      continue;
    }
    try {
      const resolved = caseFor(step.rule, name);
      const rule = scenario.rules[step.rule];
      if (resolved.period && rule.period === null) {
        rule.period = resolved.period;
        log.notes.push(`${rule.key} runs at ${resolved.period}, the period of case ${name}`);
      } else if (resolved.period && rule.period !== resolved.period) {
        log.notes.push(`${rule.key} runs at ${rule.period}; case ${name} is at ${resolved.period}`);
      }
    } catch (err) {
      fail(`${step.rule} case ${name}: ${err.message}`);
    }
  }

  // ---- Preflight: each link must narrow to its rule, and each fact must feed it

  for (const rule of Object.values(scenario.rules)) {
    try {
      const answer = await getJson(lib.composeApiUrl(base, rule.file, rule.rule));
      const graph = answer?.data?.graph ?? answer?.graph;
      for (const problem of lib.focusProblems(graph, rule.legalId)) fail(`${rule.key}: ${problem}`);
      rule.graph = graph;
      rule.feeding = lib.feedingInputs(graph, rule.legalId);
      rule.deps = lib.directDependencies(graph, rule.legalId);
      // API outputs are keyed by bare rule name; count every graph rule per name.
      rule.rulesByName = new Map();
      for (const item of graph?.rules ?? []) {
        rule.rulesByName.set(item?.name, [...(rule.rulesByName.get(item?.name) ?? []), item?.legalId]);
      }
      rule.inputLabels = new Map();
      rule.inputDefaults = new Map();
      try {
        const rootInputs = await getJson(lib.rootInputsApiUrl(base, rule.file));
        const slots = rootInputs?.data?.inputs ?? rootInputs?.inputs ?? [];
        if (Array.isArray(slots)) {
          for (const slot of slots) {
            if (!slot || typeof slot.name !== "string") continue;
            if (typeof slot.label === "string" && slot.label.trim()) {
              rule.inputLabels.set(slot.name, slot.label);
            }
            if (slot.dtype === "bool" || slot.dtype === "integer" || slot.dtype === "decimal") {
              rule.inputDefaults.set(slot.name, lib.settledRootDefault(slot));
            } else if (slot.default !== undefined && slot.default !== null) {
              rule.inputDefaults.set(slot.name, slot.default);
            }
          }
        }
      } catch (err) {
        log.notes.push(`${rule.key}: root-inputs labels unavailable (${err.message}); matching by input names only`);
      }
      log.preflight[rule.key] = {
        url: lib.ruleUrl(base, rule.file, rule.rule, rule.period),
        ownOutputs: graph?.ownOutputs,
        terminalOutputs: graph?.terminalOutputs,
        feedingInputs: Object.fromEntries(rule.feeding.byId),
      };
    } catch (err) {
      fail(`${rule.key}: compose graph: ${err.message}`);
    }
  }
  const plannedSetInRule = new Set();
  for (const step of scenario.steps) {
    if (step.kind === "open") plannedSetInRule.clear();
    const rule = step.rule ? scenario.rules[step.rule] : null;
    if (!rule?.feeding) continue;
    const where = `steps[${step.index}]`;
    if (step.kind === "set") {
      const { facts, problems } = lib.matchFacts(step.arg, rule.feeding.byName.keys(), rule.inputLabels);
      problems.forEach((problem) => fail(`${where} (${rule.key}): ${problem}`));
      step.facts = facts;
      for (const name of Object.keys(facts)) plannedSetInRule.add(name);
    } else if (step.kind === "set_case") {
      try {
        const { facts, dropped } = lib.caseFacts(caseFor(rule.key, step.arg), rule.feeding, {
          skipFalse: step.skipFalse,
          mustReset: plannedSetInRule,
          inputDefaults: rule.inputDefaults,
        });
        step.facts = facts;
        for (const name of Object.keys(facts)) plannedSetInRule.add(name);
        if (dropped.length) log.notes.push(`${where}: case ${step.arg} sets ${dropped.length} inputs that don't feed ${rule.rule}; left unanswered`);
      } catch (err) {
        fail(`${where}: ${err.message}`);
      }
    } else if (step.kind === "run") {
      let expect = step.arg.expect;
      if (step.arg.case !== undefined) {
        try {
          const resolved = caseFor(rule.key, step.arg.case);
          lib.caseFacts(resolved, rule.feeding);
          const extracted = lib.expectedCaseOutputs(resolved, [rule.legalId, ...(step.arg.outputs ?? [])]);
          for (const problem of extracted.problems) fail(`${where}: ${problem}`);
          expect = Object.create(null);
          const keyForName = new Map();
          for (const [key, value] of Object.entries(extracted.expect)) {
            const matches = key.includes("#") ? (rule.graph?.rules ?? []).filter((item) => item?.legalId === key) : null;
            if (matches && matches.length > 1) {
              fail(`${where}: ${key} is listed ${matches.length} times in ${rule.key}'s graph`);
              continue;
            }
            const name = matches ? matches[0]?.name : key;
            if (typeof name !== "string") {
              fail(`${where}: ${key} is not a rule in ${rule.key}'s graph`);
            } else if (keyForName.has(name)) {
              // Never overwrite: one API value cannot verify two case outputs.
              fail(`${where}: ${keyForName.get(name)} and ${key} both map to graph rule name ${name}`);
            } else {
              keyForName.set(name, key);
              expect[name] = value;
            }
          }
        } catch (err) {
          fail(`${where}: ${err.message}`);
          expect = {};
        }
      }
      expect = expect ?? {};
      if (!Object.hasOwn(expect, rule.rule) || expect[rule.rule] === undefined || expect[rule.rule] === null) {
        fail(`${where}: missing expected value for open rule ${rule.rule}`);
      }
      for (const output of Object.keys(expect)) {
        const owners = rule.rulesByName.get(output) ?? [];
        if (owners.length === 0) fail(`${where}: ${output} is not a rule in ${rule.key}'s graph`);
        else if (owners.length > 1) fail(`${where}: graph rule name ${output} belongs to ${owners.length} rules (${owners.join(", ")})`);
        else if (output === rule.rule && owners[0] !== rule.legalId) {
          fail(`${where}: graph rule name ${output} belongs to ${owners[0]}, not the open rule ${rule.legalId}`);
        }
      }
      step.expect = expect;
    }
  }

  // ---- Caption font: every line fits the band, in glyphs the font has --------

  if (VIDEO) {
    if (!fs.existsSync(FONT)) {
      fail(`caption font: ${FONT} is missing (bun install puts Geist there; CAPTION_FONT names another font file)`);
    } else {
      try {
        const bytes = fs.readFileSync(FONT);
        const fit = lib.captionFit(scenario.captions, V, lib.fontMetrics(bytes));
        log.captionFont = { file: FONT, sha256: createHash("sha256").update(bytes).digest("hex"), size: V.fontSize, room: fit.room, lineHeight: fit.lineHeight, lines: fit.lines };
        for (const problem of fit.problems) fail(problem);
      } catch (err) {
        fail(`caption font ${FONT}: ${err.message}`);
      }
    }
  }

  if (!log.failures.length && flag("check")) {
    const plan = scenario.steps
      .filter((step) => step.facts || step.kind === "run")
      .map((step) => (step.kind === "run" ? { step: step.index, rule: step.rule, expect: step.expect } : { step: step.index, rule: step.rule, set: step.facts }));
    console.log(JSON.stringify({ scenario: scenario.name, preflight: log.preflight, plan, notes: log.notes }, null, 2));
  }
}

// ---- Shared calculate rate-limit history across scenarios ------------------

function loadRateTimes() {
  if (!RATE_LOG || !fs.existsSync(RATE_LOG)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(RATE_LOG, "utf8"));
    const cutoff = Date.now() - lib.DEFAULTS.rateWindowSeconds * 1000;
    return Array.isArray(parsed) ? parsed.filter((t) => typeof t === "number" && Number.isFinite(t) && t >= cutoff) : [];
  } catch {
    return [];
  }
}
const calcTimes = loadRateTimes();
function recordRateTime(ms) {
  calcTimes.push(ms);
  if (!RATE_LOG) return;
  try {
    const cutoff = Date.now() - lib.DEFAULTS.rateWindowSeconds * 1000;
    const recent = calcTimes.filter((t) => t >= cutoff);
    fs.mkdirSync(path.dirname(path.resolve(RATE_LOG)), { recursive: true });
    fs.writeFileSync(RATE_LOG, JSON.stringify(recent));
  } catch {}
}

// ---- Browser helpers -----------------------------------------------------------

const sentAt = new WeakMap();
function watchCalculate(page, sink, t0, pageLabel) {
  const inFlight = new Set();
  const pendingResponses = new Set();
  page.on("pageerror", (err) => {
    fail(`page error (${pageLabel}): ${err?.message ?? err}`);
  });
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().includes("/api/axiom/runtime/calculate")) {
      const ts = Date.now();
      sentAt.set(req, ts);
      inFlight.add(req);
      recordRateTime(ts);
    }
  });
  const doneReq = (req) => {
    inFlight.delete(req);
  };
  page.on("requestfinished", doneReq);
  page.on("requestfailed", doneReq);
  page.on("response", (res) => {
    const req = res.request();
    if (req.method() !== "POST" || !res.url().includes("/api/axiom/runtime/calculate")) return;
    const headerAt = Date.now();
    let body = {};
    try {
      body = JSON.parse(req.postData() ?? "{}");
    } catch {}
    // Record 429 immediately on response headers before awaiting body so an
    // overflow or slow-body 429 can never escape teardown.
    if (res.status() === 429) fail(`calculate returned 429 (rate limit) for ${body.root ?? "unknown"}`);
    const task = (async () => {
      let answer = null;
      try {
        answer = await res.json();
      } catch {}
      const bodyAt = Date.now();
      const { startTime, responseEnd } = req.timing();
      const outputs = answer?.outputs ?? null;
      const entry = {
        sentAt: sentAt.get(req) ?? headerAt,
        at: headerAt,
        bodyAt,
        responseEndAt: responseEnd >= 0 ? startTime + responseEnd : null,
        status: res.status(),
        root: body.root ?? null,
        variables: body.variables ?? null,
        requestPeriod: body.period ?? null,
        hasResponsePeriod: Boolean(answer && Object.hasOwn(answer, "period")),
        responsePeriod: answer && Object.hasOwn(answer, "period") ? answer.period : null,
        period: answer && Object.hasOwn(answer, "period") ? answer.period : null,
        facts: body.facts ?? null,
        people: body.people ?? null,
        outputs,
        applied: answer?.applied ?? null,
        dropped: answer?.dropped ?? null,
      };
      sink.push(entry);
      log.calculate.push({
        t: t0 ? (entry.sentAt - t0) / 1000 : null,
        seconds: (bodyAt - entry.sentAt) / 1000,
        status: entry.status,
        root: body.root,
        requestPeriod: entry.requestPeriod,
        period: entry.responsePeriod,
        variables: entry.variables,
        facts: entry.facts,
        people: entry.people,
        outputs,
        applied: entry.applied,
        dropped: entry.dropped,
      });
    })();
    pendingResponses.add(task);
    task.finally(() => pendingResponses.delete(task));
  });
  return {
    async drain(timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (inFlight.size > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (pendingResponses.size > 0) {
        await Promise.race([
          Promise.allSettled([...pendingResponses]),
          new Promise((resolve) => setTimeout(resolve, Math.max(100, deadline - Date.now()))),
        ]);
      }
      if (inFlight.size > 0 || pendingResponses.size > 0) {
        fail(`calculate observation (${pageLabel}) timed out with ${inFlight.size} in-flight request(s) and ${pendingResponses.size} unread response(s)`);
      }
    },
  };
}

async function rateGate(page, label) {
  const wait = lib.rateWait(calcTimes, Date.now());
  if (wait > 0) {
    log.notes.push(`${label}: waited ${(wait / 1000).toFixed(1)} s for the calculate rate limit`);
    await page.waitForTimeout(wait);
  }
}

const runSection = (p) => p.locator(lib.SELECTORS.runSection);
const runButton = (p) => runSection(p).getByRole("button", { name: lib.SELECTORS.runButton, exact: true });
const tabButton = (p, name) => p.locator(`${lib.SELECTORS.workspaceViews} button`).filter({ hasText: new RegExp(`^\\s*${name}\\s*$`) });
const sheet = (p) => p.locator(lib.SELECTORS.resultsSheet);
const titlePattern = (name) => new RegExp(`^\\s*${name.split("_").filter(Boolean).join("\\s+")}\\s*$`, "i");

async function openRule(p, rule, periodOverride = undefined) {
  const period = periodOverride !== undefined ? periodOverride : rule.period;
  await p.goto(lib.ruleUrl(base, rule.file, rule.rule, period), { waitUntil: "domcontentloaded" });
  await p.locator(lib.SELECTORS.workspaceViews).waitFor({ state: "visible", timeout: 90000 });
  await p.locator(lib.SELECTORS.opening).waitFor({ state: "hidden", timeout: 60000 });
  await p.getByText(titlePattern(rule.rule)).first().waitFor({ state: "visible", timeout: 60000 });
}

async function waitForResult(p, timeout) {
  await sheet(p).locator(lib.SELECTORS.resultSummary).first().waitFor({ state: "visible", timeout });
  await p.getByText(lib.SELECTORS.running, { exact: true }).first().waitFor({ state: "hidden", timeout });
}

async function waitForCalculation(entries, name, expectedRoot, timeout) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const found = lib.pickRunResult(entries(), name, expectedRoot);
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`no adopted calculate answer named ${name} for ${expectedRoot} within ${timeout / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function readHeadline(p) {
  return sheet(p)
    .locator(lib.SELECTORS.resultSummary)
    .first()
    .evaluate((h3) => ({ label: h3.querySelector("span")?.textContent?.trim() ?? "", value: h3.querySelector("strong")?.textContent?.trim() ?? "" }))
    .catch(() => null);
}

async function observeResult(p) {
  await p.evaluate(({ sheetSel, summarySel, valueSel }) => {
    const snapshot = () => {
      const summary = document.querySelector(`${sheetSel} ${summarySel}`);
      if (!summary) return null;
      const values = summary.closest(sheetSel).querySelectorAll(valueSel);
      const headline = {
        label: summary.querySelector("span")?.textContent?.trim() ?? "",
        value: summary.querySelector("strong")?.textContent?.trim() ?? "",
      };
      return {
        summary, headline,
        content: JSON.stringify([headline, Array.from(values, (el) => el.textContent)]),
      };
    };
    let previous = snapshot();
    let renderedAt = null;
    const observer = new MutationObserver(() => {
      const current = snapshot();
      if (!current) return;
      if (current.summary !== previous?.summary || current.content !== previous?.content) {
        // This is the browser clock used by the calculate request's responseEnd.
        renderedAt = performance.timeOrigin + performance.now();
      }
      previous = current;
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    window.__walkthroughResult = {
      read() {
        const current = snapshot();
        if (!current || !current.summary.getBoundingClientRect().height || getComputedStyle(current.summary).visibility !== "visible") return null;
        return { headline: current.headline, renderedAt };
      },
      disconnect: () => observer.disconnect(),
    };
  }, { sheetSel: lib.SELECTORS.resultsSheet, summarySel: lib.SELECTORS.resultSummary, valueSel: lib.SELECTORS.resultRowValue });
}

// Effective period for a rule's first run: starts from rule.period and applies
// every `month` step executed on that rule before its first `run` step.
function warmupPeriodFor(ruleKey) {
  const rule = scenario.rules[ruleKey];
  let period = rule.period ?? null;
  let active = null;
  for (const step of scenario.steps) {
    if (step.kind === "open") {
      active = step.arg;
      if (active === ruleKey) period = rule.period ?? null;
      continue;
    }
    if (active !== ruleKey) continue;
    if (step.kind === "month") period = step.arg;
    if (step.kind === "run") return period;
  }
  return period;
}

// ---- Warm-up: one unrecorded run per rule, so no cold compile is on camera ----

async function warmUp(browser, viewport, takeDir) {
  for (const { key, errorScreenshot } of lib.warmupRules(scenario.steps)) {
    const rule = scenario.rules[key];
    const warmPeriod = warmupPeriodFor(key);
    const context = await browser.newContext({ viewport });
    const p = await context.newPage();
    const sink = [];
    const watcher = watchCalculate(p, sink, null, `warm-up ${key}`);
    const started = Date.now();
    try {
      await openRule(p, rule, warmPeriod);
      await p.waitForTimeout(800);
      await tabButton(p, "Run").click();
      await runButton(p).waitFor({ state: "visible", timeout: 30000 });
      await rateGate(p, `warm-up ${key}`);
      const clicked = Date.now();
      await runButton(p).click();
      await waitForResult(p, 120000);
      await watcher.drain();
      const adopted = await waitForCalculation(() => sink.filter((e) => e.sentAt >= clicked), rule.rule, rule.file, 30000);
      const calc = adopted.primary;
      log.warmup.push({ rule: key, period: warmPeriod, http: calc.status, calculateSeconds: (calc.bodyAt - clicked) / 1000, totalSeconds: (Date.now() - started) / 1000 });
    } catch (err) {
      fail(`warm-up ${key}: ${err.message}`);
      await p.screenshot({ path: path.join(takeDir, "frames", errorScreenshot), fullPage: true }).catch(() => {});
    }
    await finish("warm-up calculate drain", () => watcher.drain());
    await finish("warm-up context teardown", () => context.close());
  }
  console.log("warm-up", JSON.stringify(log.warmup));
}

// ---- The recorded take -----------------------------------------------------------

async function recordScenario(browser, viewport, takeDir, rawDir) {
  const context = await browser.newContext({ viewport });
  // Scroll and visibility helpers the recorder calls in the page. measure()
  // checks horizontal + vertical bounds, multi-point hit-testing, and painted
  // pointer-events:none overlays; scrollBy() scrolls that box by dy px over ms
  // with sine easing.
  await context.addInitScript(() => {
    const scroller = (el) => {
      for (let p = el?.parentElement; p; p = p.parentElement) {
        if (/(auto|scroll|overlay)/.test(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight + 1) return p;
      }
      return document.scrollingElement;
    };
    const view = (box) => {
      if (box === document.scrollingElement) {
        return { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth };
      }
      const r = box.getBoundingClientRect();
      return {
        top: Math.max(r.top, 0),
        bottom: Math.min(r.bottom, window.innerHeight),
        left: Math.max(r.left, 0),
        right: Math.min(r.right, window.innerWidth),
      };
    };
    const rectsOverlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    const hasVisiblePaint = (el, cs) => {
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
      const bg = cs.backgroundColor;
      if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") return true;
      if (cs.backgroundImage && cs.backgroundImage !== "none") return true;
      if (cs.backdropFilter && cs.backdropFilter !== "none") return true;
      const tag = el.tagName;
      if (tag === "IMG" || tag === "SVG" || tag === "CANVAS" || tag === "VIDEO") return true;
      for (const child of el.childNodes) {
        if (child.nodeType === 3 && child.textContent && child.textContent.trim()) return true;
      }
      return false;
    };
    const isItemCovered = (item, boxView) => {
      const r = item.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return true;
      const cs = getComputedStyle(item);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return true;
      if (r.left < boxView.left - 0.5 || r.right > boxView.right + 0.5 || r.top < boxView.top - 0.5 || r.bottom > boxView.bottom + 0.5) {
        return true;
      }
      const xPad = Math.min(8, r.width * 0.2);
      const yPad = Math.min(4, r.height * 0.2);
      const pts = [
        [r.left + r.width / 2, r.top + r.height / 2],
        [r.left + xPad, r.top + yPad],
        [r.right - xPad, r.top + yPad],
        [r.left + xPad, r.bottom - yPad],
        [r.right - xPad, r.bottom - yPad],
      ];
      const hitMatches = (hit) => Boolean(hit && (hit === item || item.contains(hit)));
      for (const [x, y] of pts) {
        if (!hitMatches(document.elementFromPoint(x, y))) return true;
      }
      // Check painted pointer-events:none overlays that could visually cover the
      // target without intercepting normal hit-testing.
      const toggled = [];
      try {
        for (const el of document.querySelectorAll("*")) {
          if (el === item || el.id === "__walkthrough_highlight" || el.id === "__walkthrough_tick" || el.contains(item) || item.contains(el)) continue;
          const elCs = getComputedStyle(el);
          if (elCs.pointerEvents !== "none") continue;
          const er = el.getBoundingClientRect();
          if (er.width <= 0 || er.height <= 0 || !rectsOverlap(er, r)) continue;
          if (!hasVisiblePaint(el, elCs)) continue;
          toggled.push([el, el.style.pointerEvents]);
          el.style.pointerEvents = "auto";
        }
        if (toggled.length > 0) {
          for (const [x, y] of pts) {
            if (!hitMatches(document.elementFromPoint(x, y))) return true;
          }
        }
      } finally {
        for (const [el, prev] of toggled) el.style.pointerEvents = prev;
      }
      return false;
    };
    window.__walkthrough = {
      // covered counts items that are invisible, clipped horizontally/vertically,
      // or drawn over by another element (including painted pointer-events:none
      // overlays).
      measure(el, items, hitTargets = null) {
        const box = scroller(el);
        const boxView = view(box);
        const kept = items.filter(Boolean);
        const targets = (hitTargets ?? kept).filter(Boolean);
        const covered = targets.filter((item) => isItemCovered(item, boxView)).length;
        const clippedX = targets.filter((item) => {
          const r = item.getBoundingClientRect();
          return r.width <= 0 || r.height <= 0 || r.left < boxView.left - 0.5 || r.right > boxView.right + 0.5;
        }).length;
        return {
          items: kept.map((item) => {
            const r = item.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
          }),
          covered,
          clippedX,
          view: boxView,
          scrollTop: box.scrollTop,
          scrollMax: box.scrollHeight - box.clientHeight,
        };
      },
      // Resolves when the scroll ends, or ms + 1 s after it starts if the page
      // stops painting frames, so a stalled page can't hang the take.
      scrollBy(el, dy, ms) {
        const box = scroller(el);
        const start = box.scrollTop;
        const behavior = box.style.scrollBehavior;
        box.style.scrollBehavior = "auto";
        // A sine ease: its peak speed is about 1.6 times its average (a cubic's
        // is 3 times), so a long scroll moves evenly from frame to frame.
        const ease = (f) => (1 - Math.cos(Math.PI * f)) / 2;
        return new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            box.scrollTop = start + dy;
            box.style.scrollBehavior = behavior;
            resolve(box.scrollTop - start);
          };
          const began = performance.now();
          const frame = (at) => {
            if (done) return;
            const f = Math.min(1, (at - began) / ms);
            box.scrollTop = start + dy * ease(f);
            if (f < 1) requestAnimationFrame(frame);
            else finish();
          };
          requestAnimationFrame(frame);
          setTimeout(finish, ms + 1000);
        });
      },
    };
  });
  const page = await context.newPage();
  const t0 = Date.now();
  const now = () => (Date.now() - t0) / 1000;

  let capture = null;
  const event = (e) => {
    log.events.push({ t: now(), e });
    console.log(`${now().toFixed(1)}s ${e}`);
  };
  const pause = (seconds) => (seconds > 0 ? page.waitForTimeout(seconds * 1000) : Promise.resolve());
  const sink = [];
  let watcher = null;
  const captureCheckpoints = [];

  let showing = "";
  async function showCaption(id) {
    const text = scenario.captions[id];
    log.captions.push({ id, text, start: now() });
    showing = text;
    event(`caption ${id}`);
    if (!VIDEO) {
      await page.waitForTimeout(250);
      await page.screenshot({ path: path.join(takeDir, "frames", `${String(log.captions.length).padStart(2, "0")}-${id}.png`) });
    }
  }
  function blank() {
    if (!showing) return;
    log.captions.push({ id: "_blank", text: "", start: now() });
    showing = "";
    event("caption band cleared");
  }

  // Whether the target sits fully in the viewport with nothing drawn over it.
  const onScreen = (locator) =>
    locator.evaluate((el) => {
      const m = window.__walkthrough.measure(el, [el]);
      return m.covered === 0 && m.clippedX === 0;
    });

  // Brings the target to the middle of the screen when it is off screen or
  // covered, then draws a box over it in its own element, so the page's styles
  // never hide the box. A target still covered fails the take.
  async function highlight(locator, what) {
    if (!(await onScreen(locator))) {
      await scrollToCenter(locator);
      if (!(await onScreen(locator))) fail(`${what}: hidden behind another element on screen`);
    }
    await page.waitForTimeout(150);
    const box = await locator.boundingBox();
    if (box) {
      await page.evaluate(({ x, y, width, height }) => {
        document.getElementById("__walkthrough_highlight")?.remove();
        const d = document.createElement("div");
        d.id = "__walkthrough_highlight";
        Object.assign(d.style, {
          position: "fixed", left: `${x - 6}px`, top: `${y - 6}px`, width: `${width + 12}px`, height: `${height + 12}px`,
          border: "3px solid #c2410c", borderRadius: "8px", zIndex: "2147483647", pointerEvents: "none", boxSizing: "border-box",
        });
        document.body.appendChild(d);
      }, box);
    }
    await page.waitForTimeout(700);
  }
  // Scrolls a form field to the middle of the screen if it is off screen or
  // covered, without drawing a box (setFact draws one when it acts).
  async function bringIntoView(name) {
    const control = await findControl(name);
    await control.waitFor({ state: "visible", timeout: 20000 });
    if (await onScreen(control)) return;
    await scrollToCenter(control);
  }

  // Scrolls the box that holds the target so the target sits in the middle of
  // it, over lib.scrollMillis() with easing, so it reads as a scroll and not a
  // jump. A target that is still off screen (a box inside a box) falls back to
  // the browser's own jump.
  async function scrollToCenter(locator) {
    const at = await locator.evaluate((el) => window.__walkthrough.measure(el, [el]));
    const dy = lib.centerScroll(at.items[0], at.view, at);
    if (Math.abs(dy) >= 1) await locator.evaluate((el, { dy, ms }) => window.__walkthrough.scrollBy(el, dy, ms), { dy, ms: lib.scrollMillis(dy) });
    await page.waitForTimeout(150);
    if (!(await onScreen(locator))) {
      await locator.evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" }));
      await page.waitForTimeout(250);
    }
  }

  async function measureResultSheet(showLabels) {
    const args = {
      rows: lib.SELECTORS.resultRows,
      label: lib.SELECTORS.resultRowLabel,
      value: lib.SELECTORS.resultRowValue,
      summary: lib.SELECTORS.resultSummary,
      want: showLabels,
    };
    return sheet(page).first().evaluate((el, a) => {
      const wanted = new Set(a.want);
      const rows = [...el.querySelectorAll(a.rows)].filter((tr) => wanted.has(tr.querySelector(a.label)?.textContent?.trim() ?? ""));
      const headline = el.querySelector(a.summary);
      const headlineSpan = headline?.querySelector("span") ?? null;
      const headlineStrong = headline?.querySelector("strong") ?? null;
      const hitTargets = [headline, headlineSpan, headlineStrong];
      for (const tr of rows) {
        hitTargets.push(tr.querySelector(a.label) ?? tr);
        hitTargets.push(tr.querySelector(a.value) ?? tr);
      }
      return {
        ...window.__walkthrough.measure(rows[0] ?? headline, [headline, ...rows], hitTargets),
        hasHeadline: Boolean(headline && headlineSpan && headlineStrong),
        found: rows.length,
      };
    }, args);
  }

  async function readResultTableAndReview() {
    const rows = await sheet(page)
      .locator(lib.SELECTORS.resultRows)
      .evaluateAll((trs, sel) => trs.map((tr) => ({ label: tr.querySelector(sel.label)?.textContent?.trim() ?? "", value: tr.querySelector(sel.value)?.textContent?.trim() ?? "" })), { label: lib.SELECTORS.resultRowLabel, value: lib.SELECTORS.resultRowValue });
    // Expand "Show all N inputs" silently inside the closed <details> when >6
    // inputs exist so transitive facts past index 5 are still verified without
    // changing visible pixels on screen.
    const expanded = await sheet(page).first().evaluate(() => {
      const details = document.querySelector("details.result-input-review");
      if (!details) return false;
      const btn = [...details.querySelectorAll("button")].find((b) => /^Show all \d+ inputs$/i.test((b.textContent ?? "").trim()));
      if (!btn) return false;
      btn.click();
      return true;
    }).catch(() => false);
    if (expanded) {
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(r))).catch(() => {});
    }
    const reviewInputs = await sheet(page)
      .locator(lib.SELECTORS.resultInputsReview)
      .evaluateAll((divs, sel) => divs.map((div) => ({ label: div.querySelector(sel.label)?.textContent?.trim() ?? "", value: div.querySelector(sel.value)?.textContent?.trim() ?? "" })), { label: lib.SELECTORS.resultInputLabel, value: lib.SELECTORS.resultInputValue })
      .catch(() => []);
    if (expanded) {
      await sheet(page).first().evaluate(() => {
        const details = document.querySelector("details.result-input-review");
        const btn = details && [...details.querySelectorAll("button")].find((b) => /^Show fewer inputs$/i.test((b.textContent ?? "").trim()));
        btn?.click();
      }).catch(() => {});
    }
    return { rows, reviewInputs };
  }

  // The calculate contract checks that each sent fact matches the form.
  // Compare the panel to that same form and keep the required cells visible.
  async function showResultFacts(stepIndex, record, answers, rule) {
    const { rows, reviewInputs } = await readResultTableAndReview();
    const table = lib.resultRowProblems(answers, rows, {
      reviewInputs,
      directInputs: rule.deps?.directInputs ?? null,
      ancestorByInput: rule.deps?.ancestorByInput ?? null,
    });
    for (const problem of table.problems) fail(`steps[${stepIndex}]: ${problem}`);
    record.table = { show: table.show, notReported: table.notReported, missing: table.missing, transitive: table.transitive, scroll: 0 };

    const before = await measureResultSheet(table.show);
    if (!before.hasHeadline) {
      fail(`steps[${stepIndex}]: result headline element is missing`);
      return { show: table.show, answers, rule };
    }
    if (before.found !== table.show.length) fail(`steps[${stepIndex}]: found ${before.found} of the ${table.show.length} result rows to show`);
    const plan = lib.revealScroll(before.items, before.view, before);
    if (!plan.fits) {
      fail(`steps[${stepIndex}]: the result headline and the rows of the facts this run sent (${table.show.join("; ")}) don't fit on screen together; raise video.height`);
      return { show: table.show, answers, rule };
    }
    if (Math.abs(plan.scroll) >= 1) {
      await sheet(page).first().evaluate((el, a) => {
        const row = [...el.querySelectorAll(a.rows)].find((tr) => a.want.includes(tr.querySelector(a.label)?.textContent?.trim() ?? ""));
        const headline = el.querySelector(a.summary);
        return window.__walkthrough.scrollBy(row ?? headline, a.dy, a.ms);
      }, { rows: lib.SELECTORS.resultRows, label: lib.SELECTORS.resultRowLabel, summary: lib.SELECTORS.resultSummary, want: table.show, dy: plan.scroll, ms: lib.scrollMillis(plan.scroll) });
      await page.waitForTimeout(150);
    }
    record.table.scroll = Math.round(plan.scroll);
    const after = await measureResultSheet(table.show);
    const check = lib.revealScroll(after.items, after.view, { ...after, margin: 0 });
    if (!check.fits || Math.abs(check.scroll) >= 1) fail(`steps[${stepIndex}]: the result headline or rows of the facts this run sent are still off screen after the scroll`);
    if (after.clippedX) fail(`steps[${stepIndex}]: ${after.clippedX} of the result headline and fact cells are clipped horizontally`);
    if (after.covered) fail(`steps[${stepIndex}]: something is drawn over ${after.covered} of the result headline and the fact cells this run sent`);
    return { show: table.show, answers, rule };
  }

  async function verifyResultStillVisible(pending) {
    const headline = await readHeadline(page);
    if (!lib.headlineMatches(headline, pending.ruleName, pending.expected)) {
      fail(`steps[${pending.stepIndex}]: result headline changed to ${JSON.stringify(headline)} before result caption started`);
      pending.record.ok = false;
    }
    const { rows, reviewInputs } = await readResultTableAndReview();
    const recheck = lib.resultRowProblems(pending.answers, rows, {
      reviewInputs,
      directInputs: pending.rule.deps?.directInputs ?? null,
      ancestorByInput: pending.rule.deps?.ancestorByInput ?? null,
    });
    for (const problem of recheck.problems) {
      fail(`steps[${pending.stepIndex}]: before result caption: ${problem}`);
      pending.record.ok = false;
    }
    const snap = await measureResultSheet(pending.show);
    if (!snap.hasHeadline || snap.found !== pending.show.length) {
      fail(`steps[${pending.stepIndex}]: result headline or rows disappeared before result caption started`);
      pending.record.ok = false;
      return;
    }
    const check = lib.revealScroll(snap.items, snap.view, { ...snap, margin: 0 });
    if (!check.fits || Math.abs(check.scroll) >= 1 || snap.clippedX || snap.covered) {
      fail(`steps[${pending.stepIndex}]: result headline or fact cells became hidden, clipped, or covered before result caption started`);
      pending.record.ok = false;
    }
  }

  async function unhighlight() {
    await page.evaluate(() => document.getElementById("__walkthrough_highlight")?.remove()).catch(() => {});
  }

  async function findControl(name) {
    // The app labels a field with its registry label when it has one, else its
    // humanized name. Match the registry label first; fall back to the name only
    // when no mounted label matches it, so another field whose label happens to
    // read like this field's name (tier_threshold labelled "Tier" beside tier
    // labelled "Credits") can't make the lookup ambiguous.
    const regLabel = currentRule?.inputLabels?.get(name);
    const tiers = [...new Set([regLabel ? lib.normalizeName(regLabel) : null, lib.normalizeName(name)].filter(Boolean))];
    const scanMounted = async () => {
      const labels = runSection(page).locator("label");
      const texts = await labels.evaluateAll((items) =>
        items.map((label) => [...label.children].find((child) => child.tagName === "SPAN")?.textContent ?? ""),
      );
      const normalized = texts.map((text) => lib.normalizeName(text));
      let hits = [];
      let tier = -1;
      for (const [i, want] of tiers.entries()) {
        hits = normalized.flatMap((text, j) => (text === want ? [j] : []));
        if (hits.length) {
          tier = i;
          break;
        }
      }
      return { labels, texts, hits, tier };
    };
    let found = await scanMounted();
    // A name-only match while the field has a registry label may be another
    // field: search first, which mounts the labelled field if it exists.
    if (found.hits.length === 0 || (regLabel && found.tier > 0)) {
      // In multi-entity household forms, only the active entity is mounted until
      // searching across entities mounts matching fields from every entity.
      const search = runSection(page).locator(lib.SELECTORS.inputSearch);
      if (await search.count()) {
        // Searching types into the form on camera, so the log says when and why.
        event(`${name}: searching the inputs (${found.hits.length === 0 ? "no mounted label matched" : "only the input name matched, not its label"})`);
        // household-composer.tsx searches `${field.name} ${humanizeRuleName(field.label)}`,
        // so canonical `name` always matches even when a registry label has punctuation.
        await search.first().fill(name);
        await page.waitForTimeout(150);
        found = await scanMounted();
        if (found.hits.length === 0 || (regLabel && found.tier > 0)) {
          await search.first().fill(name.replace(/_/g, " "));
          await page.waitForTimeout(150);
          found = await scanMounted();
        }
      }
    }
    if (found.hits.length !== 1) {
      throw new Error(`${found.hits.length} form fields are labelled ${name} (labels: ${found.texts.filter(Boolean).slice(0, 60).join(" | ")})`);
    }
    return found.labels.nth(found.hits[0]).locator("select, input").first();
  }

  async function controlState(control) {
    // A select shows its chosen option's label: the Run form's true/false
    // control keeps the default ("false") as the option with value "".
    return control.evaluate((el) => ({
      tag: el.tagName.toLowerCase(),
      value: el.value,
      shown: el.tagName === "SELECT" ? (el.options[el.selectedIndex]?.label ?? "").trim() : el.value,
      options: el.tagName === "SELECT" ? [...el.options].map((o) => ({ value: o.value, label: o.label.trim() })) : null,
    }));
  }

  async function setFact(name, value) {
    const control = await findControl(name);
    await control.waitFor({ state: "visible", timeout: 20000 });
    const state = await controlState(control);
    let target = String(value);
    let targetShown = target;
    if (state.tag === "select") {
      const defaultValue = currentRule?.inputDefaults?.get(name);
      const option = lib.matchSelectOption(state.options, value, name, defaultValue);
      target = option.value;
      targetShown = option.label;
    }
    const remember = (actual) => {
      if (actual.value !== target || actual.shown !== targetShown) {
        throw new Error(`${name}: wanted ${JSON.stringify(value)} (label ${JSON.stringify(targetShown)}, value ${JSON.stringify(target)}), the field shows ${JSON.stringify(actual.shown)} (value ${JSON.stringify(actual.value)})`);
      }
      setSoFar.set(name, { value: target, shown: targetShown });
    };
    // For numeric <input> controls, the app can display a plainDefault value while
    // React state is still undefined (unsent). Only skip editing an <input> when
    // this take already set it earlier to that same value.
    const canSkipUnchanged = state.tag === "select" ? state.value === target : (setSoFar.has(name) && state.value === target);
    if (canSkipUnchanged) {
      remember(state);
      log.sets.push({ t: now(), name, value, shows: state.shown, unchanged: true });
      event(`${name} already shows ${state.shown}`);
      return;
    }
    await highlight(control, name);
    if (state.tag === "select") {
      await control.selectOption(target);
    } else if (state.value === target) {
      // React's inputValueTracking suppresses onChange when DOM .value stays
      // identical (e.g. selecting "0" and retyping "0"). Transition through a
      // distinct digit first so onChange fires and commits the fact into state.
      const sentinel = target === "1" ? "2" : "1";
      await control.fill(sentinel);
      await control.fill(target);
    } else {
      await control.fill("");
      await control.pressSequentially(target, { delay: 90 });
    }
    await page.waitForTimeout(600);
    await unhighlight();
    const after = await controlState(control);
    remember(after);
    log.sets.push({ t: now(), name, value, shows: after.shown });
    event(`set ${name}: shows ${after.shown}`);
  }

  function latestPaintHash(before = Infinity) {
    let latest;
    for (const frame of capture?.frames ?? []) {
      if (frame.t < before && (!latest || frame.t >= latest.t)) latest = frame;
    }
    return latest?.sha256 ?? null;
  }

  async function captureCheckpoint(label, afterT, beforeHash) {
    if (!capture) return null;
    const hasNewPaint = () => capture.frames.some((f) => f.t >= afterT && f.sha256 !== beforeHash);
    await page.evaluate(() => new Promise((resolve) => {
      const timer = setTimeout(resolve, 250);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        clearTimeout(timer);
        resolve();
      }));
    }));
    if (!hasNewPaint()) {
      // Nudge Chrome to emit a frame if it already painted the now-static page.
      await page.evaluate(() => {
        let el = document.getElementById("__walkthrough_tick");
        if (!el) {
          el = document.createElement("div");
          el.id = "__walkthrough_tick";
          el.style.cssText = "position:fixed;right:0;bottom:0;width:4px;height:4px;pointer-events:none;z-index:1";
          document.body.appendChild(el);
        }
        const next = el.dataset.tick === "1" ? "0" : "1";
        el.dataset.tick = next;
        el.style.background = next === "1" ? "rgba(0,0,0,0.25)" : "rgba(255,255,255,0.25)";
      }).catch(() => {});
      const tickDeadline = Date.now() + 500;
      while (!hasNewPaint() && Date.now() < tickDeadline) {
        await page.waitForTimeout(25);
      }
    }
    const painted = hasNewPaint();
    if (!painted) fail(`capture: ${label} sent no updated frame after becoming ready`);
    // Leave two output frame intervals so CFR resampling keeps the checkpoint.
    await pause(2 / V.fps);
    captureCheckpoints.push({ label, afterT, beforeT: now(), beforeHash });
    return painted;
  }

  let currentRule = null;
  // Every fact the scenario set on the open rule, with its raw value and displayed label then.
  const setSoFar = new Map();
  async function runStep(step) {
    const rule = currentRule;
    const failuresBefore = log.failures.length;
    await rateGate(page, `steps[${step.index}]`);
    // "Change one fact" holds only if every other field still shows what the
    // scenario set: re-read them all before the run.
    const form = Object.create(null);
    const answeredById = new Map();
    for (const [name, recorded] of setSoFar) {
      const state = await controlState(await findControl(name));
      if (state.value !== recorded.value || state.shown !== recorded.shown) {
        throw new Error(`steps[${step.index}]: ${name} changed from ${JSON.stringify(recorded.shown)} (value ${JSON.stringify(recorded.value)}) to ${JSON.stringify(state.value)} (shows ${JSON.stringify(state.shown)}) before the run`);
      }
      const answer = lib.controlAnswer(state.value);
      form[name] = answer;
      if (!answer.isDefault) answeredById.set(rule.feeding.byName.get(name), answer.value);
    }
    const button = runButton(page);
    await highlight(button, "Run scenario");
    // Track the result content through this click and the adopted response(s).
    await observeResult(page);
    const clicked = Date.now();
    const mine = () => sink.filter((e) => e.sentAt >= clicked);
    const expected = step.expect[rule.rule];
    let freshness = null;
    let finalAdopted;
    try {
      await button.click();
      await unhighlight();
      await waitForResult(page, 60000);
      await waitForCalculation(mine, rule.rule, rule.file, 30000);
      await watcher.drain();
      finalAdopted = lib.pickRunResult(mine(), rule.rule, rule.file);
      if (!finalAdopted) throw new Error(`no adopted calculate answer named ${rule.rule} for ${rule.file} after draining calculate responses`);
      const deadline = Date.now() + 10000;
      do {
        freshness = await page.evaluate(() => window.__walkthroughResult?.read() ?? null);
        if (lib.freshHeadlineMatches(freshness, rule.rule, expected, finalAdopted)) break;
        await page.waitForTimeout(200);
      } while (Date.now() < deadline);
    } finally {
      await page.evaluate(() => {
        window.__walkthroughResult?.disconnect();
        delete window.__walkthroughResult;
      }).catch(() => {});
    }
    const settledAt = Date.now();
    const calc = finalAdopted.primary;
    const headline = freshness?.headline ?? null;
    const headlineFresh = lib.freshHeadlineMatches(freshness, rule.rule, expected, finalAdopted);
    if (!headlineFresh && lib.headlineMatches(headline, rule.rule, expected)) {
      fail(`steps[${step.index}]: the matching result headline did not update after this run's calculate response`);
    }
    await sheet(page).first().scrollIntoViewIfNeeded().catch(() => {});
    const calculateSeconds = (settledAt - clicked) / 1000;
    const apiSeconds = ((calc.bodyAt ?? calc.at) - clicked) / 1000;
    const record = {
      step: step.index,
      rule: rule.key,
      t: now(),
      calculateSeconds,
      apiSeconds,
      requests: mine().length,
      requestPeriod: calc.requestPeriod,
      period: calc.responsePeriod,
      headline,
      headlineFresh,
      resultRenderedAt: freshness?.renderedAt ?? null,
      form,
      sent: calc.facts,
      applied: calc.applied,
      dropped: calc.dropped,
      checks: [],
    };
    const checkCalcContract = (entry, label) => {
      if (entry.root !== rule.file) {
        fail(`steps[${step.index}]: ${label} calculated root ${JSON.stringify(entry.root)}, not ${rule.file}`);
      }
      for (const problem of lib.sentFactProblems(answeredById, entry.facts, entry.applied, rule.feeding)) {
        fail(`steps[${step.index}] (${label}): ${problem}`);
      }
      const wantPeriod = rule.period ?? null;
      if (entry.requestPeriod !== wantPeriod) {
        fail(`steps[${step.index}]: ${label} requested period ${JSON.stringify(entry.requestPeriod)}, not ${JSON.stringify(wantPeriod)}`);
      }
      if (!entry.hasResponsePeriod || entry.responsePeriod !== wantPeriod) {
        fail(`steps[${step.index}]: ${label} response reported period ${entry.hasResponsePeriod ? JSON.stringify(entry.responsePeriod) : "<missing>"}, not ${JSON.stringify(wantPeriod)}`);
      }
    };
    checkCalcContract(calc, "primary");
    if (finalAdopted.overflow) checkCalcContract(finalAdopted.overflow, "overflow");
    for (const entry of mine()) {
      if (entry !== calc && entry !== finalAdopted.overflow && entry.root !== rule.file) {
        fail(`steps[${step.index}]: unexpected calculate request for root ${JSON.stringify(entry.root)} (status ${entry.status}), not ${rule.file}`);
      }
    }
    if (calculateSeconds > V.maxCalculateSeconds) fail(`steps[${step.index}]: calculate and render took ${calculateSeconds.toFixed(1)} s on camera (limit ${V.maxCalculateSeconds} s)`);
    for (const [output, value] of Object.entries(step.expect)) {
      const hasOut = Object.hasOwn(finalAdopted.outputs, output);
      const actual = hasOut ? finalAdopted.outputs[output] : undefined;
      const ok = hasOut && lib.valuesEqual(actual, value);
      record.checks.push({ output, expected: value, api: actual ?? null, ok });
      if (!ok) fail(`steps[${step.index}]: ${output} expected ${JSON.stringify(value)}, the adopted API response returned ${JSON.stringify(actual)}`);
    }
    const headlineOk = lib.headlineMatches(headline, rule.rule, expected);
    record.headlineOk = headlineOk;
    if (!headlineOk) fail(`steps[${step.index}]: the result headline reads ${JSON.stringify(headline)}, not ${rule.rule} ${lib.formatValue(expected)}`);
    const showState = await showResultFacts(step.index, record, form, rule);
    record.ok = log.failures.length === failuresBefore;
    log.runs.push(record);
    const readyAt = Math.max(calc.responseEndAt ?? calc.bodyAt, finalAdopted.overflow?.responseEndAt ?? 0);
    const preBodyHash = latestPaintHash((readyAt - t0) / 1000);
    if (capture) {
      record.screencastAfterResult = await captureCheckpoint(`steps[${step.index}] (${rule.key} result)`, now(), preBodyHash);
      if (!record.screencastAfterResult) record.ok = false;
    }
    event(`run ${rule.rule}: api=${JSON.stringify(finalAdopted.outputs?.[rule.rule])} headline="${headline?.label} ${headline?.value}"`);
    return { stepIndex: step.index, show: showState.show, answers: showState.answers, rule: showState.rule, ruleName: rule.rule, expected, record };
  }

  let firstPaint = null;
  try {
    watcher = watchCalculate(page, sink, t0, "recorded take");
    if (rawDir) {
      const cdp = await context.newCDPSession(page);
      capture = await startCapture(cdp, { dir: rawDir, t0, viewport, fail });
    }
    for (const step of scenario.steps) {
      const checkpointsBefore = captureCheckpoints.length;
      const beforeStepHash = latestPaintHash();
      if (step.captionWhen === "before") {
        // A caption about a field shows once that field is on screen.
        const first = step.kind === "set" || step.kind === "set_case" ? Object.keys(step.facts)[0] : null;
        if (first) await bringIntoView(first);
        await showCaption(step.caption);
        await pause(step.lead);
      }
      const firstOpen = step.kind === "open" && firstPaint === null;
      let pendingRunVerify = null;
      switch (step.kind) {
        case "open": {
          blank(); // a blank band while the page loads
          currentRule = scenario.rules[step.arg];
          setSoFar.clear();
          const beforeHash = latestPaintHash();
          await openRule(page, currentRule);
          const openedT = now();
          if (firstOpen) firstPaint = openedT;
          await captureCheckpoint(`steps[${step.index}] (${step.arg} opened)`, openedT, beforeHash);
          await page.waitForTimeout(800);
          event(`${step.arg} loaded`);
          break;
        }
        case "caption":
          await showCaption(step.arg);
          break;
        case "blank":
          blank();
          break;
        case "pause":
          await pause(step.arg);
          break;
        case "tab": {
          const button = tabButton(page, step.arg);
          await highlight(button, `the ${step.arg} tab`);
          await button.click();
          await unhighlight();
          if (step.arg === "Run") await runButton(page).waitFor({ state: "visible", timeout: 30000 });
          event(`tab ${step.arg}`);
          break;
        }
        case "set":
        case "set_case":
          for (const [name, value] of Object.entries(step.facts)) {
            const beforeHash = latestPaintHash();
            await setFact(name, value);
            await captureCheckpoint(`steps[${step.index}] (${name} set)`, now(), beforeHash);
          }
          break;
        case "month": {
          const field = page.locator(lib.SELECTORS.periodInput);
          await highlight(field, "the Month field");
          await field.fill(step.arg);
          await page.waitForTimeout(600);
          await unhighlight();
          const shows = await field.inputValue();
          if (shows !== step.arg) fail(`steps[${step.index}]: Month shows ${shows}, not ${step.arg}`);
          currentRule = { ...currentRule, period: step.arg };
          event(`month ${step.arg}`);
          break;
        }
        case "edit_inputs": {
          const button = sheet(page).getByRole("button", { name: lib.SELECTORS.editInputs, exact: true });
          await highlight(button, "Edit inputs");
          await button.click();
          await unhighlight();
          await runButton(page).waitFor({ state: "visible", timeout: 20000 });
          event("edit inputs");
          break;
        }
        case "run":
          pendingRunVerify = await runStep(step);
          break;
        default:
          throw new Error(`unknown step ${step.kind}`);
      }
      // Coverage of open/result and individual fact checkpoints is not enough:
      // every other captioned action and form navigation must also paint before
      // the next step. Static pages can use the existing checkpoint's tick.
      if (capture && captureCheckpoints.length === checkpointsBefore &&
          (step.caption || ["tab", "month", "edit_inputs"].includes(step.kind))) {
        await captureCheckpoint(`steps[${step.index}] (${step.kind})`, now(), beforeStepHash);
      }
      if (step.captionWhen === "after") {
        await pause(firstOpen ? 0 : V.settle);
        if (pendingRunVerify) await verifyResultStillVisible(pendingRunVerify);
        await showCaption(step.caption);
      }
      await pause(step.hold);
    }
  } catch (err) {
    fail(`script error: ${err?.message ?? err}`);
    await page.screenshot({ path: path.join(takeDir, "frames", "error.png"), fullPage: true }).catch(() => {});
    fs.writeFileSync(path.join(takeDir, "error.html"), await page.content().catch(() => ""));
  } finally {
    await finish("calculate drain", () => watcher?.drain());
    log.end = now();
    await finish("screencast teardown", () => capture?.stop());
    await finish("context teardown", () => context.close());
  }

  return { firstPaint, capture, captureCheckpoints };
}

async function finish(label, operation) {
  try {
    await operation();
  } catch (err) {
    fail(`${label}: ${err?.message ?? err}`);
  }
}

// ---- Burn the captions into a band under the page -------------------------------

// The page area of the finished video as 160px-wide RGB24 frames, for the flash check.
function pageFrames(mp4) {
  const w = 160;
  const h = Math.round((V.height * w) / V.width);
  const raw = execFileSync("ffmpeg", ["-v", "error", "-i", mp4, "-vf", `crop=${V.width}:${V.height}:0:0,scale=${w}:${h},format=rgb24`, "-f", "rawvideo", "-"], { maxBuffer: 512 * 1024 * 1024 });
  const frameBytes = w * h * 3;
  const frames = [];
  for (let at = 0; at + frameBytes <= raw.length; at += frameBytes) frames.push(raw.subarray(at, at + frameBytes));
  return { frames, width: w, height: h, channels: 3 };
}

async function renderVideo(takeDir, rawDir, videoFile, { firstPaint, capture, captureCheckpoints }) {
  const stagedMp4 = path.join(takeDir, videoFile);
  try {
    const lead = Math.max(0, firstPaint - 0.3);
    for (const problem of lib.captureProblems(capture.frames, { from: lead, to: log.end, fps: V.fps, checkpoints: captureCheckpoints })) {
      fail(`capture: ${problem}`);
    }
    const timeline = lib.buildTimeline(log.captions, lead);
    const estDuration = Math.max(0, log.end - lead);
    for (const problem of lib.timelineProblems(timeline, { fps: V.fps, duration: estDuration })) fail(`timeline: ${problem}`);
    // ffmpeg runs in the take directory and the filters name their files by
    // plain relative paths, so no character in a checkout path can reach the
    // filtergraph's escaping. An empty Fontconfig file disables silent system
    // fallback if FreeType rejects the caption font.
    fs.copyFileSync(FONT, path.join(rawDir, "caption-font.ttf"));
    const emptyFontConfig = path.join(rawDir, "empty-fonts.conf");
    fs.writeFileSync(emptyFontConfig, '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd"><fontconfig></fontconfig>\n');
    const { filters, textFiles } = lib.captionFilters(
      timeline,
      { ...V, font: "raw/caption-font.ttf", lineHeight: log.captionFont?.lineHeight ?? V.fontSize, fps: V.fps, duration: estDuration },
      (i, j) => `raw/${i}-${j}.txt`,
    );
    for (const file of textFiles) fs.writeFileSync(path.join(takeDir, file.path), file.text);
    const list = path.join(rawDir, "frames.ffconcat");
    fs.writeFileSync(list, lib.concatList(capture.frames, lead, log.end, V.fps));
    execFileSync(
      "ffmpeg",
      ["-y", "-loglevel", "error", "-r", String(V.fps), "-f", "concat", "-i", "raw/frames.ffconcat", "-vf", [`fps=${V.fps}`, `scale=${V.width}:${V.height}:flags=lanczos`, "setsar=1", ...filters].join(","), "-c:v", "libx264", "-preset", "slow", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", stagedMp4],
      { stdio: "inherit", cwd: takeDir, env: { ...process.env, FONTCONFIG_FILE: emptyFontConfig } },
    );
    const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", stagedMp4]).toString().trim());
    const finalTimelineProblems = lib.timelineProblems(timeline, { fps: V.fps, duration });
    for (const problem of finalTimelineProblems) fail(`timeline: ${problem}`);
    const decoded = pageFrames(stagedMp4);
    const flashes = lib.findFlashes(decoded.frames, { width: decoded.width, height: decoded.height, channels: decoded.channels }).map((flash) => ({
      t: Number((flash.frame / V.fps).toFixed(2)),
      frames: flash.span,
      diff: Number(flash.diff.toFixed(2)),
      back: Number(flash.back.toFixed(2)),
      ...(flash.local ? { local: true } : {}),
    }));
    for (const flash of flashes) fail(`video: the page flashes for ${flash.frames} frame${flash.frames === 1 ? "" : "s"} at ${flash.t} s`);
    log.timeline = timeline;
    log.lead = lead;
    log.video = { file: videoFile, seconds: duration, width: V.width, height: V.height + V.band, fps: V.fps, screencastFrames: capture.frames.length, capture: lib.captureIntervals(capture.frames.map((frame) => frame.t)), flashes, bytes: fs.statSync(stagedMp4).size, sha256: createHash("sha256").update(fs.readFileSync(stagedMp4)).digest("hex") };
    if (!finalTimelineProblems.length) {
      const stills = lib.stillTimes(timeline, duration, { fps: V.fps }).map(({ id, frame }, index) => ({
        frame,
        file: `frames/${String(index + 1).padStart(2, "0")}-${id}.png`,
      }));
      log.expected_stills = stills.map(({ file }) => file);
      for (const { file, frame } of stills) {
        execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", stagedMp4, "-vf", `select=eq(n\\,${frame})`, "-fps_mode", "vfr", "-frames:v", "1", path.join(takeDir, file)]);
      }
    }
  } catch (err) {
    fail(`video: ${err?.message ?? err}`);
  }
}

const check = flag("check");
const videoFile = VIDEO && !check ? `${scenario.name}.mp4` : null;
const logFile = await saveTake({ out: OUT, videoFile, check, log, fail }, async (takeDir) => {
  await preflight();
  if (log.failures.length || check) return;

  const { chromium } = await import("playwright");
  const viewport = { width: V.width, height: V.height };
  const rawDir = VIDEO ? path.join(takeDir, "raw") : null;
  try {
    if (rawDir) fs.mkdirSync(rawDir);
    const browser = await chromium.launch();
    let take;
    try {
      await warmUp(browser, viewport, takeDir);
      if (log.failures.length) return;
      take = await recordScenario(browser, viewport, takeDir, rawDir);
    } finally {
      await finish("browser teardown", () => browser.close());
    }
    if (rawDir && take.firstPaint !== null) await renderVideo(takeDir, rawDir, videoFile, take);
  } finally {
    if (rawDir) await finish("screencast cleanup", () => fs.rmSync(rawDir, { recursive: true, force: true }));
  }
});
if (!check || log.failures.length) {
  console.log(JSON.stringify({ logFile, runs: log.runs.map((r) => [r.rule, r.checks.map((c) => `${c.output}=${JSON.stringify(c.api)}`).join(" "), r.headline && `${r.headline.label} ${r.headline.value}`]), video: log.video ?? null, failures: log.failures }, null, 2));
}
process.exitCode = log.failures.length ? 1 : 0;
