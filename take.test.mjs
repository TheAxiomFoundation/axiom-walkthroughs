import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { normalizeScenario } from "./lib.mjs";
import { isPassingVideoTake, matchesTakeManifest, saveTake } from "./take.mjs";

const videoFile = "demo.failed.mp4";
const still = "frames/01-title.png";
const canonical = "run-log.json";
const pending = ".run-log.pending.json";
const diagnostic = "failed-run-log.json";
const hash = (text) => createHash("sha256").update(text).digest("hex");
const readLog = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
let root;
let out;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-take-"));
  out = path.join(root, "take");
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function attempt(dir = out, options = {}) {
  const log = { failures: [] };
  return {
    log,
    save: (record) => saveTake({
      out: dir, videoFile, check: false, log,
      fail: (message) => log.failures.push(message),
      ...options,
    }, record),
  };
}

function writeVideo(dir, log, video = videoFile) {
  log.video = { file: video, sha256: hash("video") };
  log.expected_stills = [still];
  fs.writeFileSync(path.join(dir, video), "video");
  fs.writeFileSync(path.join(dir, still), "still");
}

async function publish(dir = out, video = videoFile) {
  const { log, save } = attempt(dir, { videoFile: video });
  expect(await save((target) => writeVideo(target, log, video))).toBe(path.join(dir, canonical));
  return readLog(path.join(dir, canonical));
}

it("publishes a video whose valid canonical name leaves no room for a diagnostic suffix", async () => {
  const scenario = normalizeScenario({
    name: "a".repeat(245),
    rules: { example: { file: "us:example", rule: "example_rule" } },
    steps: [{ open: "example" }],
  });
  const video = `${scenario.name}.mp4`;
  const log = await publish(out, video);
  expect(log.published_files).toEqual([video, still]);
  expect(isPassingVideoTake(out)).toBe(true);
});

it("retains a failed first encode and allows another take at a fresh path", async () => {
  const { save } = attempt();
  const logFile = await save((dir) => {
    fs.writeFileSync(path.join(dir, videoFile), "encoded");
    throw new Error("ffprobe failed after encoding");
  });
  expect(logFile).toBe(path.join(out, diagnostic));
  expect(readLog(logFile).failures).toEqual(["recording: ffprobe failed after encoding"]);
  expect(fs.existsSync(path.join(out, canonical))).toBe(false);
  expect(isPassingVideoTake(out)).toBe(false);
  const next = path.join(root, "next");
  await publish(next, "next.mp4");
  expect(isPassingVideoTake(next)).toBe(true);
  expect(fs.readFileSync(path.join(out, videoFile), "utf8")).toBe("encoded");
});

it.each(["existing", "populated", "incomplete", "symlink"])("refuses a %s destination without modifying it", async (kind) => {
  const target = kind === "symlink" ? path.join(root, "target") : out;
  fs.mkdirSync(target);
  if (kind === "populated" || kind === "symlink") fs.writeFileSync(path.join(target, "unowned.txt"), "leave this here");
  if (kind === "incomplete") {
    fs.mkdirSync(path.join(target, "frames"));
    fs.writeFileSync(path.join(target, ".run-log.pending.json"), "{}");
  }
  if (kind === "symlink") fs.symlinkSync(target, out, "dir");
  const originalEntries = fs.readdirSync(target);

  const { log, save } = attempt();
  const record = vi.fn();
  expect(await save(record)).toBeNull();
  expect(record).not.toHaveBeenCalled();
  expect(log.failures).toEqual([expect.stringContaining("output must be a fresh directory")]);
  expect(fs.readdirSync(target)).toEqual(originalEntries);
  if (originalEntries.includes("unowned.txt")) expect(fs.readFileSync(path.join(target, "unowned.txt"), "utf8")).toBe("leave this here");
  if (kind === "symlink") expect(fs.lstatSync(out).isSymbolicLink()).toBe(true);
});

it("allows only one competing claim to record in the destination", async () => {
  const first = attempt();
  let finishFirst;
  const wait = new Promise((resolve) => { finishFirst = resolve; });
  const firstRecording = first.save(async (dir) => {
    writeVideo(dir, first.log);
    await wait;
  });

  try {
    const second = attempt();
    const otherRecord = vi.fn((dir) => {
      fs.writeFileSync(path.join(dir, videoFile), "other video");
    });
    expect(await second.save(otherRecord)).toBeNull();
    expect(otherRecord).not.toHaveBeenCalled();
    expect(second.log.failures).toEqual([expect.stringContaining("output must be a fresh directory")]);
  } finally {
    finishFirst();
    await firstRecording;
  }

  expect(await firstRecording).toBe(path.join(out, canonical));
  expect(fs.readFileSync(path.join(out, videoFile), "utf8")).toBe("video");
  expect(isPassingVideoTake(out)).toBe(true);
});

it.each(["artifact write", "manifest write", "canonical log installation"])("leaves no passing log on %s failure", async (phase) => {
  const write = fs.writeFileSync;
  const expectedFailure = `injected EIO during ${phase}`;
  if (phase === "canonical log installation") {
    vi.spyOn(fs, "linkSync").mockImplementation(() => { throw new Error(expectedFailure); });
  } else {
    const failurePath = path.join(out, phase === "artifact write" ? still : pending);
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...args) => {
      // A write error can be reported after the bytes reach the file.
      write(file, ...args);
      if (file === failurePath) throw new Error(expectedFailure);
    });
  }

  const { log, save } = attempt();
  const logFile = await save((dir) => writeVideo(dir, log));
  expect(isPassingVideoTake(out)).toBe(false);
  expect(fs.existsSync(path.join(out, canonical))).toBe(false);
  expect(logFile).toBe(path.join(out, diagnostic));
  expect(readLog(logFile).failures).toEqual([expect.stringContaining(expectedFailure)]);
});

it("keeps a completed take passing if staging cleanup fails", async () => {
  const remove = fs.rmSync;
  vi.spyOn(fs, "rmSync").mockImplementation((file, ...args) => {
    if (file === path.join(out, pending)) throw new Error("injected EIO removing staged name");
    remove(file, ...args);
  });

  const log = await publish();
  expect(log.failures).toEqual([]);
  expect(isPassingVideoTake(out)).toBe(true);
  expect(fs.existsSync(path.join(out, diagnostic))).toBe(false);
});

it("verifies only manifested artifacts and rejects hash tampering", async () => {
  const log = await publish();
  fs.writeFileSync(path.join(out, "reference.mp4"), "unrelated video");
  fs.writeFileSync(path.join(out, "frames", "reference.png"), "unrelated still");
  expect(log.published_files).toEqual([videoFile, still]);
  expect(log.sha256).toEqual({ [videoFile]: hash("video"), [still]: hash("still") });
  expect(matchesTakeManifest(out, log)).toBe(true);
  expect(isPassingVideoTake(out)).toBe(true);

  fs.writeFileSync(path.join(out, still), "different still");
  expect(matchesTakeManifest(out, log)).toBe(false);
  expect(isPassingVideoTake(out)).toBe(false);
});

it.each([videoFile, still])("rejects a take missing the expected artifact %s", async (file) => {
  const log = await publish();
  fs.rmSync(path.join(out, file));
  expect(matchesTakeManifest(out, log)).toBe(false);
  expect(isPassingVideoTake(out)).toBe(false);
});

it("does not publish if an expected still is absent from the manifest", async () => {
  const { log, save } = attempt();
  const logFile = await save((dir) => {
    writeVideo(dir, log);
    log.expected_stills.push("frames/02-missing.png");
  });
  expect(isPassingVideoTake(out)).toBe(false);
  expect(fs.existsSync(path.join(out, canonical))).toBe(false);
  expect(logFile).toBe(path.join(out, diagnostic));
  expect(readLog(logFile).failures).toEqual([expect.stringContaining("expected stills")]);
});

it("rejects a passing video log relabeled as stills or check", async () => {
  const log = await publish();
  expect(isPassingVideoTake(out)).toBe(true);

  for (const mode of ["stills", "check"]) {
    fs.writeFileSync(path.join(out, canonical), JSON.stringify({ ...log, mode }));
    expect.soft(isPassingVideoTake(out), mode).toBe(false);
  }
});

it.each([
  { check: true, mode: "check", filename: "check-log.json" },
  { check: false, mode: "stills", filename: "stills-log.json" },
])("keeps a successful $mode take outside the passing-video gate", async ({ check, mode, filename }) => {
  const { save } = attempt(out, { videoFile: null, check });
  const file = await save((dir) => {
    if (!check) fs.writeFileSync(path.join(dir, still), "still");
  });
  expect(file).toBe(path.join(out, filename));
  const log = readLog(file);
  expect(log).toMatchObject({ mode, failures: [], published_files: check ? [] : [still] });
  expect(matchesTakeManifest(out, log)).toBe(true);
  expect(fs.existsSync(path.join(out, canonical))).toBe(false);
  expect(isPassingVideoTake(out)).toBe(false);
  fs.copyFileSync(file, path.join(out, canonical));
  expect(isPassingVideoTake(out)).toBe(false);
});
