import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { matchesTakeManifest } from "./take.mjs";

export function scenarioOutputName(relative) {
  const stem = relative.replace(/\.yaml$/, "");
  const slug = encodeURIComponent(stem).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  // @ is escaped in the slug, leaving distinct names for suffixless and shortened paths.
  const name = relative === stem ? `@${slug}` : slug;
  if (name.length <= 120) return name;
  const digest = createHash("sha256").update(relative).digest("hex").slice(0, 16);
  return `${slug.slice(0, 100)}@${digest}`;
}

function verifyPublishMarkers(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if ([".publish-lock", "journal.json", "journal.tmp"].includes(entry.name)) {
      throw new Error(`interrupted publish: found ${file}`);
    }
    if (entry.isDirectory()) verifyPublishMarkers(file);
  }
}

function hasFailedTake(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).some((entry) => {
    if (!entry.isDirectory() || !entry.name.startsWith("failed-take-")) return false;
    const file = path.join(dir, entry.name, "run-log.json");
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    const log = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(log?.failures) && log.failures.length > 0;
  });
}

export function verifyPublishedTakes(out, { requirePassing = false } = {}) {
  const passing = [];
  for (const entry of fs.readdirSync(out, { withFileTypes: true })) {
    const dir = path.join(out, entry.name);
    if (!entry.isDirectory()) throw new Error(`expected a take directory: ${dir}`);
    verifyPublishMarkers(dir);

    const logFile = path.join(dir, "run-log.json");
    const logStat = fs.lstatSync(logFile, { throwIfNoEntry: false });
    if (!logStat && !requirePassing && hasFailedTake(dir)) continue;
    if (!logStat?.isFile()) {
      throw new Error(`missing published run log: ${logFile}`);
    }
    const log = JSON.parse(fs.readFileSync(logFile, "utf8"));
    if (!Array.isArray(log?.failures)) throw new Error(`invalid run log: ${logFile}`);
    if (log.failures.length) {
      if (requirePassing) throw new Error(`expected a passing run log: ${logFile}`);
      continue;
    }

    const video = log.video?.file;
    if (typeof video !== "string" || !/^[a-z0-9][a-z0-9._-]*\.mp4$/.test(video) ||
        !fs.lstatSync(path.join(dir, video), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`missing published video: ${logFile}`);
    }
    if (!fs.lstatSync(path.join(dir, "frames"), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`missing published frames: ${dir}`);
    }

    if (!matchesTakeManifest(dir, log)) {
      throw new Error(`published take does not match its run log: ${dir}`);
    }
    passing.push(logFile, ...log.published_files.toSorted().map((file) => path.join(dir, file)));
  }
  return passing;
}
