#!/usr/bin/env node
// Records a captioned walkthrough video of the Axiom app (/app) running
// encoded rules on scenarios. A scenario file names the rules to open, the
// steps, the captions and the expected results; README.md describes it.
//
//   node record.mjs --scenario scenarios/reg-f-1006.yaml --out out
//
// Options: --out (default out), --base (the app origin; default the
// scenario's base, else https://axiom.org), --check (check the scenario and
// preflight it against the app's API, then stop: no browser), --no-video (run
// and check every step, take a screenshot per caption, encode nothing).
//
// The take fails (exit 1) unless every run's calculate answer AND the result
// panel's headline ("<Rule Name> <True|False|value>") match the expected
// values. It needs Chromium (Playwright) and ffmpeg; renders run in GitHub
// Actions (.github/workflows/record.yml).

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
  console.error("usage: record.mjs --scenario <file.yaml> [--out <dir>] [--base <origin>] [--check] [--no-video]");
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
// puts it there), unless CAPTION_FONT names another. No fallback: a missing
// font fails the take rather than drawing captions in some other face.
const FONT = process.env.CAPTION_FONT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), lib.DEFAULTS.captionFont);
const VIDEO = !flag("no-video");
const base = arg("base", scenario.base).replace(/\/$/, "");
const V = scenario.video;
for (const dir of ["raw", "frames", "captions"]) fs.mkdirSync(path.join(OUT, dir), { recursive: true });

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

const testDocs = {};
for (const rule of Object.values(scenario.rules)) {
  if (!rule.tests) continue;
  try {
    const source = rule.tests.local
      ? fs.readFileSync(path.resolve(path.dirname(scenarioPath), rule.tests.local), "utf8")
      : await getText(lib.testsUrl(rule.tests));
    testDocs[rule.key] = yaml.load(source);
    log.tests[rule.key] = rule.tests.local ? { local: rule.tests.local } : { url: lib.testsUrl(rule.tests) };
  } catch (err) {
    fail(`tests for ${rule.key}: ${err.message}`);
  }
}
const caseFor = (ruleKey, name) => lib.resolveCase(testDocs[ruleKey], name);
for (const step of scenario.steps) {
  const name = step.kind === "set_case" ? step.arg : step.kind === "run" ? step.arg.case : undefined;
  if (name === undefined || !testDocs[step.rule]) continue;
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
    rule.ruleNames = new Set((graph?.rules ?? []).map((item) => item.name));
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
for (const step of scenario.steps) {
  const rule = step.rule ? scenario.rules[step.rule] : null;
  if (!rule?.feeding) continue;
  const where = `steps[${step.index}]`;
  if (step.kind === "set") {
    const { facts, problems } = lib.matchFacts(step.arg, rule.feeding);
    problems.forEach((problem) => fail(`${where} (${rule.key}): ${problem}`));
    step.facts = facts;
  } else if (step.kind === "set_case" && testDocs[rule.key]) {
    try {
      const { facts, dropped } = lib.caseFacts(caseFor(rule.key, step.arg), rule.feeding, { skipFalse: step.skipFalse });
      step.facts = facts;
      if (dropped.length) log.notes.push(`${where}: case ${step.arg} sets ${dropped.length} inputs that don't feed ${rule.rule}; left unanswered`);
    } catch (err) {
      fail(`${where}: ${err.message}`);
    }
  } else if (step.kind === "run") {
    let expect = step.arg.expect;
    if (step.arg.case !== undefined && testDocs[rule.key]) {
      try {
        const resolved = caseFor(rule.key, step.arg.case);
        expect = {};
        for (const output of [rule.rule, ...(step.arg.outputs ?? [])]) {
          if (!Object.hasOwn(resolved.outputs, output)) fail(`${where}: case ${step.arg.case} has no expected ${output}`);
          else expect[output] = resolved.outputs[output];
        }
      } catch (err) {
        fail(`${where}: ${err.message}`);
      }
    }
    for (const output of Object.keys(expect ?? {})) {
      if (!rule.ruleNames.has(output)) fail(`${where}: ${output} is not a rule in ${rule.key}'s graph`);
    }
    step.expect = expect ?? {};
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
      log.captionFont = { file: FONT, sha256: createHash("sha256").update(bytes).digest("hex"), size: V.fontSize, room: fit.room, lines: fit.lines };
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

// ---- Browser helpers -----------------------------------------------------------

const calcTimes = [];
const sentAt = new WeakMap();
function watchCalculate(page, sink, t0) {
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().includes("/api/axiom/runtime/calculate")) {
      sentAt.set(req, Date.now());
      calcTimes.push(Date.now());
    }
  });
  page.on("response", async (res) => {
    const req = res.request();
    if (req.method() !== "POST" || !res.url().includes("/api/axiom/runtime/calculate")) return;
    const at = Date.now();
    let body = {};
    try {
      body = JSON.parse(req.postData() ?? "{}");
    } catch {}
    let answer = null;
    try {
      answer = await res.json();
    } catch {}
    const outputs = answer?.outputs ?? null;
    const entry = {
      sentAt: sentAt.get(req) ?? at, at, status: res.status(), variables: body.variables ?? null, period: body.period ?? null,
      facts: body.facts ?? null, people: body.people ?? null, outputs, applied: answer?.applied ?? null, dropped: answer?.dropped ?? null,
    };
    sink.push(entry);
    log.calculate.push({ t: t0 ? (entry.sentAt - t0) / 1000 : null, seconds: (at - entry.sentAt) / 1000, status: entry.status, root: body.root, period: entry.period, variables: entry.variables, facts: entry.facts, people: entry.people, outputs, applied: entry.applied, dropped: entry.dropped });
    if (res.status() === 429) fail(`calculate returned 429 (rate limit) for ${body.root}`);
  });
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

async function openRule(p, rule) {
  await p.goto(lib.ruleUrl(base, rule.file, rule.rule, rule.period), { waitUntil: "domcontentloaded" });
  await p.locator(lib.SELECTORS.workspaceViews).waitFor({ state: "visible", timeout: 90000 });
  await p.locator(lib.SELECTORS.opening).waitFor({ state: "hidden", timeout: 60000 });
  await p.getByText(titlePattern(rule.rule)).first().waitFor({ state: "visible", timeout: 60000 });
  await p.waitForTimeout(800);
}

async function waitForResult(p, timeout) {
  await sheet(p).locator(lib.SELECTORS.resultSummary).first().waitFor({ state: "visible", timeout });
  await p.getByText(lib.SELECTORS.running, { exact: true }).first().waitFor({ state: "hidden", timeout });
}

async function waitForCalculation(entries, name, timeout) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const found = lib.pickCalculation(entries().sort((a, b) => a.at - b.at), name);
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`no calculate answer named ${name} within ${timeout / 1000} s`);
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

// ---- Warm-up: one unrecorded run per rule, so no cold compile is on camera ----

const { chromium } = await import("playwright");
const browser = await chromium.launch();
const viewport = { width: V.width, height: V.height };
const openOrder = [...new Set(scenario.steps.filter((step) => step.kind === "open").map((step) => step.arg))];
for (const key of openOrder) {
  const rule = scenario.rules[key];
  const context = await browser.newContext({ viewport });
  const p = await context.newPage();
  const sink = [];
  watchCalculate(p, sink, null);
  const started = Date.now();
  try {
    await openRule(p, rule);
    await tabButton(p, "Run").click();
    await runButton(p).waitFor({ state: "visible", timeout: 30000 });
    await rateGate(p, `warm-up ${key}`);
    const clicked = Date.now();
    await runButton(p).click();
    await waitForResult(p, 120000);
    const calc = await waitForCalculation(() => sink.filter((e) => e.sentAt >= clicked), rule.rule, 30000);
    log.warmup.push({ rule: key, http: calc.status, calculateSeconds: (calc.at - clicked) / 1000, totalSeconds: (Date.now() - started) / 1000 });
  } catch (err) {
    fail(`warm-up ${key}: ${err.message}`);
    await p.screenshot({ path: path.join(OUT, "frames", `warmup-${key}-error.png`), fullPage: true }).catch(() => {});
  }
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
// Scroll helpers the recorder calls in the page. measure() gives the screen
// rect of each item and the visible part of the box that scrolls the first
// one; scrollBy() scrolls that box by dy px over ms with easing.
await context.addInitScript(() => {
  const scroller = (el) => {
    for (let p = el?.parentElement; p; p = p.parentElement) {
      if (/(auto|scroll|overlay)/.test(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight + 1) return p;
    }
    return document.scrollingElement;
  };
  const view = (box) => {
    if (box === document.scrollingElement) return { top: 0, bottom: window.innerHeight };
    const r = box.getBoundingClientRect();
    return { top: Math.max(r.top, 0), bottom: Math.min(r.bottom, window.innerHeight) };
  };
  window.__walkthrough = {
    // covered counts the items whose middle point another element draws over.
    measure(el, items) {
      const box = scroller(el);
      const kept = items.filter(Boolean);
      const covered = kept.filter((item) => {
        const r = item.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !(hit && (hit === item || item.contains(hit)));
      }).length;
      return {
        items: kept.map((item) => {
          const r = item.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom };
        }),
        covered,
        view: view(box),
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

// The video comes from Chrome's screencast: a JPEG each time the page
// changes, stamped with when Chrome drew it. Playwright's recordVideo
// re-encodes the same frames as VP8 at 1 Mbit/s with a keyframe every 5.12 s,
// and each keyframe came out washed out for a frame or two: a visible blink.
async function startCapture(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const cdp = await context.newCDPSession(page);
  const frames = [];
  const writes = [];
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    const received = Date.now() / 1000;
    const drawn = metadata?.timestamp;
    // Chrome's stamp is wall-clock seconds; fall back to arrival if it is missing or far off.
    const t = (typeof drawn === "number" && Math.abs(drawn - received) < 2 ? drawn : received) - t0 / 1000;
    const file = path.join(dir, `${String(frames.length).padStart(6, "0")}.jpg`);
    frames.push({ file, t });
    writes.push(fs.promises.writeFile(file, Buffer.from(data, "base64")));
    cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1 });
  return {
    frames,
    async stop() {
      await cdp.send("Page.stopScreencast").catch(() => {});
      await Promise.all(writes);
      await cdp.detach().catch(() => {});
    },
  };
}
const capture = VIDEO ? await startCapture(path.join(OUT, "raw")) : null;
const event = (e) => {
  log.events.push({ t: now(), e });
  console.log(`${now().toFixed(1)}s ${e}`);
};
const pause = (seconds) => (seconds > 0 ? page.waitForTimeout(seconds * 1000) : Promise.resolve());
const sink = [];
watchCalculate(page, sink, t0);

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

// Whether the target sits fully in the viewport with nothing drawn over its
// centre (the Run form's sticky footer can cover a field near the bottom).
const onScreen = (locator) =>
  locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    if (r.top < 0 || r.left < 0 || r.bottom > window.innerHeight || r.right > window.innerWidth) return false;
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return top === el || el.contains(top);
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

// After a run: each fact the run sent must show its value in the result
// table, and its row must be on screen with the headline while the result
// caption shows. The result panel scrolls (as little as it can) to show them.
async function showResultFacts(stepIndex, record) {
  const answers = Object.fromEntries([...setSoFar].map(([name, value]) => [name, lib.controlAnswer(value)]));
  const rows = await sheet(page)
    .locator(lib.SELECTORS.resultRows)
    .evaluateAll((trs, sel) => trs.map((tr) => ({ label: tr.querySelector(sel.label)?.textContent?.trim() ?? "", value: tr.querySelector(sel.value)?.textContent?.trim() ?? "" })), { label: lib.SELECTORS.resultRowLabel, value: lib.SELECTORS.resultRowValue });
  const table = lib.resultRowProblems(answers, rows);
  for (const problem of table.problems) fail(`steps[${stepIndex}]: ${problem}`);
  record.table = { show: table.show, notReported: table.notReported, missing: table.missing, scroll: 0 };
  if (!table.show.length) return;
  const args = { rows: lib.SELECTORS.resultRows, label: lib.SELECTORS.resultRowLabel, summary: lib.SELECTORS.resultSummary, want: table.show };
  const measure = () =>
    sheet(page).first().evaluate((el, a) => {
      const wanted = new Set(a.want);
      const rows = [...el.querySelectorAll(a.rows)].filter((tr) => wanted.has(tr.querySelector(a.label)?.textContent?.trim() ?? ""));
      const headline = el.querySelector(a.summary);
      return { ...window.__walkthrough.measure(rows[0] ?? headline, [headline, ...rows]), found: rows.length };
    }, args);
  const before = await measure();
  if (before.found !== table.show.length) fail(`steps[${stepIndex}]: found ${before.found} of the ${table.show.length} result rows to show`);
  const plan = lib.revealScroll(before.items, before.view, before);
  if (!plan.fits) {
    fail(`steps[${stepIndex}]: the result headline and the rows of the facts this run sent (${table.show.join("; ")}) don't fit on screen together; raise video.height`);
    return;
  }
  if (Math.abs(plan.scroll) >= 1) {
    await sheet(page).first().evaluate((el, a) => {
      const row = [...el.querySelectorAll(a.rows)].find((tr) => a.want.includes(tr.querySelector(a.label)?.textContent?.trim() ?? ""));
      return window.__walkthrough.scrollBy(row, a.dy, a.ms);
    }, { ...args, dy: plan.scroll, ms: lib.scrollMillis(plan.scroll) });
    await page.waitForTimeout(150);
  }
  record.table.scroll = Math.round(plan.scroll);
  const after = await measure();
  const check = lib.revealScroll(after.items, after.view, { ...after, margin: 0 });
  if (!check.fits || Math.abs(check.scroll) >= 1) fail(`steps[${stepIndex}]: the rows of the facts this run sent are still off screen after the scroll`);
  if (after.covered) fail(`steps[${stepIndex}]: something is drawn over ${after.covered} of the result headline and the rows of the facts this run sent`);
}
async function unhighlight() {
  await page.evaluate(() => document.getElementById("__walkthrough_highlight")?.remove()).catch(() => {});
}

async function findControl(name) {
  const labels = runSection(page).locator("label");
  const texts = await labels.evaluateAll((items) =>
    items.map((label) => [...label.children].find((child) => child.tagName === "SPAN")?.textContent ?? ""),
  );
  const want = lib.normalizeName(name);
  const hits = texts.flatMap((text, i) => (lib.normalizeName(text) === want ? [i] : []));
  if (hits.length !== 1) {
    throw new Error(`${hits.length} form fields are labelled ${name} (labels: ${texts.filter(Boolean).slice(0, 60).join(" | ")})`);
  }
  return labels.nth(hits[0]).locator("select, input").first();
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
    const option = state.options.find((o) => o.value === target) ?? state.options.find((o) => o.label === target);
    if (!option) throw new Error(`${name}: no option ${target} (options: ${state.options.map((o) => o.label).join(", ")})`);
    target = option.value;
  }
  if (state.value === target) {
    setSoFar.set(name, state.value);
    log.sets.push({ t: now(), name, value, shows: state.shown, unchanged: true });
    event(`${name} already shows ${state.shown}`);
    return;
  }
  await highlight(control, name);
  if (state.tag === "select") {
    await control.selectOption(target);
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
  const clicked = Date.now();
  await button.click();
  await unhighlight();
  await waitForResult(page, 60000);
  const mine = () => sink.filter((e) => e.sentAt >= clicked).sort((a, b) => a.at - b.at);
  const calc = await waitForCalculation(mine, rule.rule, 30000);
  const expected = step.expect[rule.rule];
  // The panel can show the previous answer for a moment; wait for this one.
  let headline = null;
  const deadline = Date.now() + 10000;
  do {
    headline = await readHeadline(page);
    if (lib.headlineMatches(headline, rule.rule, expected)) break;
    await page.waitForTimeout(200);
  } while (Date.now() < deadline);
  await sheet(page).first().scrollIntoViewIfNeeded().catch(() => {});
  const calculateSeconds = (calc.at - clicked) / 1000;
  const record = { step: step.index, rule: rule.key, t: now(), calculateSeconds, requests: mine().length, period: calc.period, headline, form, sent: calc.facts, applied: calc.applied, dropped: calc.dropped, checks: [] };
  for (const problem of lib.sentFactProblems(form, calc.facts, calc.applied)) fail(`steps[${step.index}]: ${problem}`);
  if (calculateSeconds > V.maxCalculateSeconds) fail(`steps[${step.index}]: calculate took ${calculateSeconds.toFixed(1)} s on camera`);
  if (rule.period && calc.period !== rule.period) fail(`steps[${step.index}]: the run computed period ${calc.period}, not ${rule.period}`);
  for (const [output, value] of Object.entries(step.expect)) {
    const answer = output === rule.rule ? calc : lib.pickCalculation(mine(), output);
    const actual = answer?.outputs?.[output];
    const ok = answer !== null && lib.valuesEqual(actual, value);
    record.checks.push({ output, expected: value, api: actual ?? null, ok });
    if (!ok) fail(`steps[${step.index}]: ${output} expected ${JSON.stringify(value)}, the API returned ${JSON.stringify(actual)}`);
  }
  const headlineOk = lib.headlineMatches(headline, rule.rule, expected);
  record.headlineOk = headlineOk;
  if (!headlineOk) fail(`steps[${step.index}]: the result headline reads ${JSON.stringify(headline)}, not ${rule.rule} ${lib.formatValue(expected)}`);
  await showResultFacts(step.index, record);
  log.runs.push(record);
  event(`run ${rule.rule}: api=${JSON.stringify(calc.outputs?.[rule.rule])} headline="${headline?.label} ${headline?.value}"`);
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
        await runStep(step);
        break;
      default:
        throw new Error(`unknown step ${step.kind}`);
    }
    if (step.captionWhen === "after") {
      await pause(firstOpen ? 0 : V.settle);
      await showCaption(step.caption);
    }
    await pause(step.hold);
  }
} catch (err) {
  fail(`script error: ${err?.message ?? err}`);
  await page.screenshot({ path: path.join(OUT, "frames", "error.png"), fullPage: true }).catch(() => {});
  fs.writeFileSync(path.join(OUT, "error.html"), await page.content().catch(() => ""));
}

log.end = now();
if (capture) await capture.stop();
await context.close();
await browser.close();

// ---- Burn the captions into a band under the page -------------------------------

// The page area of the finished video as 160x90 grey frames, for the flash check.
function pageFrames(mp4) {
  const w = 160;
  const h = Math.round((V.height * w) / V.width);
  const raw = execFileSync("ffmpeg", ["-v", "error", "-i", mp4, "-vf", `crop=${V.width}:${V.height}:0:0,scale=${w}:${h},format=gray`, "-f", "rawvideo", "-"], { maxBuffer: 512 * 1024 * 1024 });
  const frames = [];
  for (let at = 0; at + w * h <= raw.length; at += w * h) frames.push(raw.subarray(at, at + w * h));
  return frames;
}

if (VIDEO && firstPaint !== null) {
  try {
    const lead = Math.max(0, firstPaint - 0.3);
    const timeline = lib.buildTimeline(log.captions, lead);
    for (const problem of lib.timelineProblems(timeline)) fail(`timeline: ${problem}`);
    // ffmpeg runs in OUT and the filters name the font and caption files by
    // plain relative paths, so no character in a checkout path can reach the
    // filtergraph's escaping.
    fs.copyFileSync(FONT, path.join(OUT, "raw", "caption-font.ttf"));
    const { filters, textFiles } = lib.captionFilters(timeline, { ...V, font: "raw/caption-font.ttf" }, (i, j) => `captions/${i}-${j}.txt`);
    for (const file of textFiles) fs.writeFileSync(path.join(OUT, file.path), file.text);
    const list = path.join(OUT, "raw", "frames.ffconcat");
    fs.writeFileSync(list, lib.concatList(capture.frames, lead, log.end));
    const mp4 = path.join(OUT, `${scenario.name}.mp4`);
    execFileSync(
      "ffmpeg",
      ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-vf", [`fps=${V.fps}`, `scale=${V.width}:${V.height}:flags=lanczos`, "setsar=1", ...filters].join(","), "-c:v", "libx264", "-preset", "slow", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", mp4],
      { stdio: "inherit", cwd: OUT },
    );
    const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", mp4]).toString().trim());
    const flashes = lib.findFlashes(pageFrames(mp4)).map((flash) => ({ t: Number((flash.frame / V.fps).toFixed(2)), frames: flash.span, diff: Number(flash.diff.toFixed(2)), back: Number(flash.back.toFixed(2)) }));
    for (const flash of flashes) fail(`video: the page flashes for ${flash.frames} frame${flash.frames === 1 ? "" : "s"} at ${flash.t} s`);
    log.timeline = timeline;
    log.lead = lead;
    log.video = { file: path.basename(mp4), seconds: duration, width: V.width, height: V.height + V.band, fps: V.fps, screencastFrames: capture.frames.length, capture: lib.captureIntervals(capture.frames.map((frame) => frame.t)), flashes, bytes: fs.statSync(mp4).size, sha256: createHash("sha256").update(fs.readFileSync(mp4)).digest("hex") };
    lib.stillTimes(timeline, duration).forEach(({ id, t }, i) => {
      execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-ss", t.toFixed(3), "-i", mp4, "-frames:v", "1", path.join(OUT, "frames", `${String(i + 1).padStart(2, "0")}-${id}.png`)]);
    });
  } catch (err) {
    fail(`video: ${err?.message ?? err}`);
  }
  fs.rmSync(path.join(OUT, "raw"), { recursive: true, force: true });
}

writeLog();
console.log(JSON.stringify({ runs: log.runs.map((r) => [r.rule, r.checks.map((c) => `${c.output}=${JSON.stringify(c.api)}`).join(" "), r.headline && `${r.headline.label} ${r.headline.value}`]), video: log.video ?? null, failures: log.failures }, null, 2));
process.exit(log.failures.length ? 1 : 0);
