#!/usr/bin/env node
// Records a captioned walkthrough video of the Axiom app (/app) running
// encoded rules on scenarios. A scenario file names the rules to open, the
// steps, the captions and the expected results; README.md describes it.
//
//   node record.mjs --scenario scenarios/reg-f-1006.yaml --out out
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
// caption fit/timeline, and flash check all pass. It needs Chromium
// (Playwright) and ffmpeg; renders run in GitHub Actions
// (.github/workflows/record.yml).

import yaml from "js-yaml";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as lib from "./lib.mjs";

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
let scenario;
try {
  scenario = lib.normalizeScenario(yaml.load(fs.readFileSync(scenarioPath, "utf8")));
} catch (err) {
  console.error(`${scenarioPath}: ${err.message}`);
  process.exit(2);
}
const OUT = path.resolve(arg("out", "out"));
// The caption font: Geist SemiBold from this repository's dependencies (bun install
// puts it there), unless CAPTION_FONT names another. No fallback: a missing or
// unreadable font fails the take rather than drawing captions in some other face.
const FONT = process.env.CAPTION_FONT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), lib.DEFAULTS.captionFont);
const VIDEO = !flag("no-video");
const RATE_LOG = arg("rate-log", process.env.WALKTHROUGH_RATE_LOG || null);
const rawBase = arg("base", scenario.base);
if (!lib.isValidOrigin(rawBase)) {
  console.error(`--base: "${rawBase}" is not a valid http(s) origin`);
  process.exit(2);
}
const base = new URL(rawBase).origin;
const V = scenario.video;
for (const dir of ["frames", "captions"]) fs.mkdirSync(path.join(OUT, dir), { recursive: true });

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
const writeLog = () => fs.writeFileSync(path.join(OUT, "run-log.json"), JSON.stringify(log, null, 2));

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

const testDocs = Object.create(null);
for (const rule of Object.values(scenario.rules)) {
  if (!rule.tests) continue;
  try {
    const source = rule.tests.local
      ? fs.readFileSync(path.resolve(path.dirname(scenarioPath), rule.tests.local), "utf8")
      : await getText(lib.testsUrl(rule.tests));
    const parsed = yaml.load(source);
    if (!Array.isArray(parsed) && !Array.isArray(parsed?.cases)) {
      throw new Error("the tests file is empty or not a list of cases");
    }
    testDocs[rule.key] = parsed;
    log.tests[rule.key] = rule.tests.local ? { local: rule.tests.local } : { url: lib.testsUrl(rule.tests) };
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
    rule.ruleNames = new Set((graph?.rules ?? []).map((item) => item.name));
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
      feedingInputs: [...rule.feeding],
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
    const { facts, problems } = lib.matchFacts(step.arg, rule.feeding, rule.inputLabels);
    problems.forEach((problem) => fail(`${where} (${rule.key}): ${problem}`));
    step.facts = facts;
    for (const name of Object.keys(facts)) plannedSetInRule.add(name);
  } else if (step.kind === "set_case") {
    try {
      const { facts, dropped } = lib.caseFacts(caseFor(rule.key, step.arg), rule.feeding, {
        skipFalse: step.skipFalse,
        mustReset: plannedSetInRule,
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
        const extracted = lib.expectedCaseOutputs(resolved, [rule.rule, ...(step.arg.outputs ?? [])]);
        for (const problem of extracted.problems) fail(`${where}: ${problem}`);
        expect = extracted.expect;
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
      if (!rule.ruleNames.has(output)) fail(`${where}: ${output} is not a rule in ${rule.key}'s graph`);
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

if (log.failures.length) {
  writeLog();
  console.error("preflight failed; nothing recorded");
  process.exit(1);
}
if (flag("check")) {
  writeLog();
  const plan = scenario.steps
    .filter((step) => step.facts || step.kind === "run")
    .map((step) => (step.kind === "run" ? { step: step.index, rule: step.rule, expect: step.expect } : { step: step.index, rule: step.rule, set: step.facts }));
  console.log(JSON.stringify({ scenario: scenario.name, preflight: log.preflight, plan, notes: log.notes }, null, 2));
  process.exit(0);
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
      const outputs = answer?.outputs ?? null;
      const entry = {
        sentAt: sentAt.get(req) ?? headerAt,
        at: headerAt,
        bodyAt,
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
  await p.waitForTimeout(800);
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

const { chromium } = await import("playwright");
const browser = await chromium.launch();
const viewport = { width: V.width, height: V.height };
const openOrder = [...new Set(scenario.steps.filter((step) => step.kind === "open").map((step) => step.arg))];
for (const key of openOrder) {
  const rule = scenario.rules[key];
  const warmPeriod = warmupPeriodFor(key);
  const context = await browser.newContext({ viewport });
  const p = await context.newPage();
  const sink = [];
  const watcher = watchCalculate(p, sink, null, `warm-up ${key}`);
  const started = Date.now();
  try {
    await openRule(p, rule, warmPeriod);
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
    await p.screenshot({ path: path.join(OUT, "frames", `warmup-${key}-error.png`), fullPage: true }).catch(() => {});
  }
  await watcher.drain();
  await context.close();
}
console.log("warm-up", JSON.stringify(log.warmup));
if (log.failures.length) {
  await browser.close();
  writeLog();
  console.error("warm-up failed; nothing recorded");
  process.exit(1);
}

// ---- The recorded take -----------------------------------------------------------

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

// Unique temporary directory inside OUT so recording into an existing --out
// directory never collides with or deletes an unrelated OUT/raw directory.
const rawDir = VIDEO ? fs.mkdtempSync(path.join(OUT, ".raw-")) : null;
const rawRel = rawDir ? path.basename(rawDir) : null;

// The video comes from Chrome's screencast: a JPEG each time the page
// changes, stamped with when Chrome drew it. Playwright's recordVideo
// re-encodes the same frames as VP8 at 1 Mbit/s with a keyframe every 5.12 s,
// and each keyframe came out washed out for a frame or two: a visible blink.
async function startCapture(dir) {
  const cdp = await context.newCDPSession(page);
  const frames = [];
  const writes = [];
  let stopping = false;
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    const received = Date.now() / 1000;
    const drawn = metadata?.timestamp;
    // Chrome's stamp is wall-clock seconds; fall back to arrival if it is missing or far off.
    const t = (typeof drawn === "number" && Math.abs(drawn - received) < 2 ? drawn : received) - t0 / 1000;
    const buf = Buffer.from(data, "base64");
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const file = path.join(dir, `${String(frames.length).padStart(6, "0")}.jpg`);
    frames.push({ file, t, sha256 });
    writes.push(fs.promises.writeFile(file, buf));
    cdp.send("Page.screencastFrameAck", { sessionId }).catch((err) => {
      const msg = String(err?.message ?? err);
      const closedOnStop = stopping && /Target.*closed|Session closed|Connection closed/i.test(msg);
      if (!closedOnStop) fail(`screencast ack failed: ${msg}`);
    });
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1 });
  return {
    frames,
    async stop() {
      stopping = true;
      try {
        await cdp.send("Page.stopScreencast");
      } catch (err) {
        fail(`screencast stop failed: ${err?.message ?? err}`);
      }
      await Promise.all(writes);
      await cdp.detach().catch(() => {});
    },
  };
}
const capture = VIDEO ? await startCapture(rawDir) : null;
const event = (e) => {
  log.events.push({ t: now(), e });
  console.log(`${now().toFixed(1)}s ${e}`);
};
const pause = (seconds) => (seconds > 0 ? page.waitForTimeout(seconds * 1000) : Promise.resolve());
const sink = [];
const watcher = watchCalculate(page, sink, t0, "recorded take");
const captureCheckpoints = [];

let showing = "";
async function showCaption(id) {
  const text = scenario.captions[id];
  log.captions.push({ id, text, start: now() });
  showing = text;
  event(`caption ${id}`);
  if (!VIDEO) {
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(OUT, "frames", `${String(log.captions.length).padStart(2, "0")}-${id}.png`) });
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

// After a run: every fact the run sent (both scenario-set controls and any
// extra facts in calc.facts) must show its value in the result panel, and the
// headline + every matching overview row (both label and value cells) must be
// on screen, unclipped, and uncovered.
async function showResultFacts(stepIndex, record, calc, rule) {
  const answers = Object.fromEntries([...setSoFar].map(([name, value]) => [name, lib.controlAnswer(value)]));
  for (const [key, value] of Object.entries(calc.facts ?? {})) {
    const hash = String(key).lastIndexOf("#");
    const tail = hash >= 0 ? String(key).slice(hash + 1) : String(key);
    const bare = tail.startsWith("input.") ? tail.slice("input.".length) : tail;
    if (!Object.hasOwn(answers, bare) || answers[bare].isDefault) {
      answers[bare] = { isDefault: false, value };
    }
  }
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
    shown: el.tagName === "SELECT" ? (el.options[el.selectedIndex]?.textContent ?? "").trim() : el.value,
    options: el.tagName === "SELECT" ? [...el.options].map((o) => ({ value: o.value, label: (o.textContent ?? "").trim() })) : null,
  }));
}

async function setFact(name, value) {
  const control = await findControl(name);
  await control.waitFor({ state: "visible", timeout: 20000 });
  const state = await controlState(control);
  let target = String(value);
  if (state.tag === "select") {
    const defaultValue = currentRule?.inputDefaults?.get(name);
    const option = lib.matchSelectOption(state.options, value, name, defaultValue);
    target = option.value;
  }
  // For numeric <input> controls, the app can display a plainDefault value while
  // React state is still undefined (unsent). Only skip editing an <input> when
  // this take already set it earlier to that same value.
  const canSkipUnchanged = state.tag === "select" ? state.value === target : (setSoFar.has(name) && state.value === target);
  if (canSkipUnchanged) {
    setSoFar.set(name, state.value);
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
  if (after.value !== target) fail(`${name}: wanted ${JSON.stringify(value)}, the field shows ${JSON.stringify(after.shown)}`);
  setSoFar.set(name, after.value);
  log.sets.push({ t: now(), name, value, shows: after.shown });
  event(`set ${name}: shows ${after.shown}`);
}

let currentRule = null;
// Every fact the scenario set on the open rule, with its control's value then.
const setSoFar = new Map();
async function runStep(step) {
  const rule = currentRule;
  const failuresBefore = log.failures.length;
  // "Change one fact" holds only if every other field still shows what the
  // scenario set: re-read them all before the run.
  const form = {};
  for (const [name, recorded] of setSoFar) {
    const state = await controlState(await findControl(name));
    if (state.value !== recorded) fail(`steps[${step.index}]: ${name} changed from ${JSON.stringify(recorded)} to ${JSON.stringify(state.value)} (shows ${state.shown}) before the run`);
    form[name] = lib.controlAnswer(state.value);
  }
  await rateGate(page, `steps[${step.index}]`);
  const button = runButton(page);
  await highlight(button, "Run scenario");
  // Observe whether the result sheet or Run button actually transitions for
  // this click, so a stale sheet from a previous run can never pass the
  // headline check. Ignore mutations outside the result sheet and Run button
  // (such as our own highlight removal or unrelated "Running…" text elsewhere).
  await button.evaluate((btn, { sheetSel, runSectionSel, runningText }) => {
    window.__walkthroughRunObserver?.disconnect?.();
    const prev = document.querySelector(sheetSel);
    const runSec = btn.closest(runSectionSel);
    const prevVisible = Boolean(prev && prev.getBoundingClientRect().height > 0);
    const btnInitiallyRunning = (btn.textContent ?? "").trim() === runningText;
    const isRunning = (b) => (b.textContent ?? "").trim() === runningText;
    // A button that already read "Running…" before this click (a hidden or
    // leftover one) says nothing about this click, and neither does one the
    // viewer can't see.
    const preRunning = new Set(runSec ? [...runSec.querySelectorAll("button")].filter(isRunning) : []);
    const isShown = (b) => {
      const box = b.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return false;
      const style = getComputedStyle(b);
      return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) > 0;
    };
    const state = { prevVisible, sawRunning: false, sheetReplacedOrHidden: !prevVisible, sheetMutated: false };
    window.__walkthroughRunState = state;
    const obs = new MutationObserver((records) => {
      const cur = document.querySelector(sheetSel);
      if (!cur || cur !== prev || cur.getBoundingClientRect().height === 0) state.sheetReplacedOrHidden = true;
      for (const rec of records) {
        const tgt = rec.target;
        if (tgt && tgt.nodeType === 1 && (tgt.id === "__walkthrough_highlight" || tgt.id === "__walkthrough_tick")) continue;
        if (prev && tgt && (tgt === prev || prev.contains(tgt))) state.sheetMutated = true;
        if (!btnInitiallyRunning) {
          if (btn.isConnected && tgt && (tgt === btn || btn.contains(tgt)) && (btn.textContent ?? "").trim() === runningText) {
            state.sawRunning = true;
          } else if (!btn.isConnected && runSec && tgt && (tgt === runSec || runSec.contains(tgt))) {
            if ([...runSec.querySelectorAll("button")].some((b) => !preRunning.has(b) && isRunning(b) && isShown(b))) {
              state.sawRunning = true;
            }
          }
        }
      }
    });
    obs.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
    window.__walkthroughRunObserver = obs;
  }, { sheetSel: lib.SELECTORS.resultsSheet, runSectionSel: lib.SELECTORS.runSection, runningText: lib.SELECTORS.running });
  const clicked = Date.now();
  await button.click();
  await unhighlight();
  await waitForResult(page, 60000);
  const mine = () => sink.filter((e) => e.sentAt >= clicked);
  const adopted = await waitForCalculation(mine, rule.rule, rule.file, 30000);
  await watcher.drain();
  const finalAdopted = lib.pickRunResult(mine(), rule.rule, rule.file) ?? adopted;
  const calc = finalAdopted.primary;
  const expected = step.expect[rule.rule];
  // Wait for the fresh result headline to appear.
  let headline = null;
  const deadline = Date.now() + 10000;
  do {
    headline = await readHeadline(page);
    if (lib.headlineMatches(headline, rule.rule, expected)) break;
    await page.waitForTimeout(200);
  } while (Date.now() < deadline);
  const settledAt = Date.now();
  const freshness = await page.evaluate(() => {
    window.__walkthroughRunObserver?.disconnect?.();
    return window.__walkthroughRunState ?? null;
  }).catch(() => null);
  if (freshness && freshness.prevVisible && !freshness.sheetReplacedOrHidden && !freshness.sawRunning && !freshness.sheetMutated) {
    fail(`steps[${step.index}]: the result panel stayed on the previous run's sheet instead of updating for this click`);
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
    for (const problem of lib.sentFactProblems(form, entry.facts, entry.applied)) {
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
  const showState = await showResultFacts(step.index, record, calc, rule);
  record.ok = log.failures.length === failuresBefore;
  log.runs.push(record);
  // Capture checkpoint anchored AFTER primary+overflow bodies arrived, the
  // headline matched, and showResultFacts verified/scrolled the result panel
  // (so no spinner frame can satisfy it). If Chrome already painted the static
  // result just before renderedT, nudge a 1x1 imperceptible corner tick so
  // Chrome emits a post-render screencast frame even on the final step.
  const readyAt = Math.max(calc.bodyAt ?? calc.at, finalAdopted.overflow?.bodyAt ?? 0);
  const preBodyHash = capture?.frames.filter((f) => f.t < (readyAt - t0) / 1000).at(-1)?.sha256 ?? null;
  const renderedT = now();
  if (capture) {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))).catch(() => {});
    if (!capture.frames.some((f) => f.t >= renderedT)) {
      await page.evaluate(() => {
        let el = document.getElementById("__walkthrough_tick");
        if (!el) {
          el = document.createElement("div");
          el.id = "__walkthrough_tick";
          el.style.cssText = "position:fixed;right:0;bottom:0;width:1px;height:1px;pointer-events:none;z-index:1";
          document.body.appendChild(el);
        }
        const next = el.dataset.tick === "1" ? "0" : "1";
        el.dataset.tick = next;
        el.style.background = next === "1" ? "rgba(0,0,0,0.02)" : "rgba(0,0,0,0.03)";
      }).catch(() => {});
      const tickDeadline = Date.now() + 500;
      while (!capture.frames.some((f) => f.t >= renderedT) && Date.now() < tickDeadline) {
        await page.waitForTimeout(25);
      }
    }
    const painted = capture.frames.some((f) => f.t >= renderedT);
    record.screencastAfterResult = painted;
    if (!painted) {
      fail(`steps[${step.index}]: the screencast sent no frame after the result rendered`);
      record.ok = false;
    }
    // Ensure at least two output frame intervals follow so CFR resampling keeps it.
    await pause(2 / V.fps);
  }
  // beforeT closes the checkpoint before the next step can change the page.
  captureCheckpoints.push({ label: `steps[${step.index}] (${rule.key})`, afterT: renderedT, beforeT: now(), beforeHash: preBodyHash });
  event(`run ${rule.rule}: api=${JSON.stringify(finalAdopted.outputs?.[rule.rule])} headline="${headline?.label} ${headline?.value}"`);
  return { stepIndex: step.index, show: showState.show, answers: showState.answers, rule: showState.rule, ruleName: rule.rule, expected, record };
}

let firstPaint = null;
try {
  for (const step of scenario.steps) {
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
        await openRule(page, currentRule);
        if (firstPaint === null) firstPaint = now();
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
        for (const [name, value] of Object.entries(step.facts)) await setFact(name, value);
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
    if (step.captionWhen === "after") {
      await pause(firstOpen ? 0 : V.settle);
      if (pendingRunVerify) await verifyResultStillVisible(pendingRunVerify);
      await showCaption(step.caption);
    }
    await pause(step.hold);
  }
} catch (err) {
  fail(`script error: ${err?.message ?? err}`);
  await page.screenshot({ path: path.join(OUT, "frames", "error.png"), fullPage: true }).catch(() => {});
  fs.writeFileSync(path.join(OUT, "error.html"), await page.content().catch(() => ""));
}

await watcher.drain();
log.end = now();
if (capture) await capture.stop();
await context.close();
await browser.close();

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

if (VIDEO && firstPaint !== null && rawDir) {
  const mp4 = path.join(OUT, `${scenario.name}.mp4`);
  const stagedMp4 = path.join(rawDir, `${scenario.name}.mp4`);
  try {
    const lead = Math.max(0, firstPaint - 0.3);
    for (const problem of lib.captureProblems(capture.frames, { from: lead, to: log.end, fps: V.fps, checkpoints: captureCheckpoints })) {
      fail(`capture: ${problem}`);
    }
    const timeline = lib.buildTimeline(log.captions, lead);
    const estDuration = Math.max(0, log.end - lead);
    for (const problem of lib.timelineProblems(timeline, { fps: V.fps, duration: estDuration })) fail(`timeline: ${problem}`);
    // ffmpeg runs in OUT and the filters name the font and caption files by
    // plain relative paths, so no character in a checkout path can reach the
    // filtergraph's escaping. An empty Fontconfig file disables silent system
    // fallback if FreeType rejects the caption font.
    fs.copyFileSync(FONT, path.join(rawDir, "caption-font.ttf"));
    const emptyFontConfig = path.join(rawDir, "empty-fonts.conf");
    fs.writeFileSync(emptyFontConfig, '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd"><fontconfig></fontconfig>\n');
    const { filters, textFiles } = lib.captionFilters(
      timeline,
      { ...V, font: `${rawRel}/caption-font.ttf`, lineHeight: log.captionFont?.lineHeight ?? V.fontSize, fps: V.fps, duration: estDuration },
      (i, j) => `captions/${i}-${j}.txt`,
    );
    for (const file of textFiles) fs.writeFileSync(path.join(OUT, file.path), file.text);
    const list = path.join(rawDir, "frames.ffconcat");
    fs.writeFileSync(list, lib.concatList(capture.frames, lead, log.end, V.fps));
    execFileSync(
      "ffmpeg",
      ["-y", "-loglevel", "error", "-r", String(V.fps), "-f", "concat", "-safe", "0", "-i", list, "-vf", [`fps=${V.fps}`, `scale=${V.width}:${V.height}:flags=lanczos`, "setsar=1", ...filters].join(","), "-c:v", "libx264", "-preset", "slow", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", stagedMp4],
      { stdio: "inherit", cwd: OUT, env: { ...process.env, FONTCONFIG_FILE: emptyFontConfig } },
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
    if (!finalTimelineProblems.length) {
      lib.stillTimes(timeline, duration, { fps: V.fps }).forEach(({ id, frame }, i) => {
        execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", stagedMp4, "-vf", `select=eq(n\\,${frame})`, "-fps_mode", "vfr", "-frames:v", "1", path.join(OUT, "frames", `${String(i + 1).padStart(2, "0")}-${id}.png`)]);
      });
    }
    // A failed take never replaces an existing MP4: it is kept beside it as
    // <name>.failed.mp4, so the log names, sizes and hashes one file that
    // survives the cleanup below.
    const takeOk = log.failures.length === 0;
    const keptMp4 = takeOk || !fs.existsSync(mp4) ? mp4 : path.join(OUT, `${scenario.name}.failed.mp4`);
    fs.renameSync(stagedMp4, keptMp4);
    const statPath = keptMp4;
    log.timeline = timeline;
    log.lead = lead;
    log.video = { file: path.basename(keptMp4), ...(keptMp4 !== mp4 ? { kept: path.basename(mp4) } : {}), seconds: duration, width: V.width, height: V.height + V.band, fps: V.fps, screencastFrames: capture.frames.length, capture: lib.captureIntervals(capture.frames.map((frame) => frame.t)), flashes, bytes: fs.statSync(statPath).size, sha256: createHash("sha256").update(fs.readFileSync(statPath)).digest("hex") };
  } catch (err) {
    fail(`video: ${err?.message ?? err}`);
  } finally {
    fs.rmSync(rawDir, { recursive: true, force: true });
  }
} else if (rawDir) {
  fs.rmSync(rawDir, { recursive: true, force: true });
}

writeLog();
console.log(JSON.stringify({ runs: log.runs.map((r) => [r.rule, r.checks.map((c) => `${c.output}=${JSON.stringify(c.api)}`).join(" "), r.headline && `${r.headline.label} ${r.headline.value}`]), video: log.video ?? null, failures: log.failures }, null, 2));
process.exit(log.failures.length ? 1 : 0);
