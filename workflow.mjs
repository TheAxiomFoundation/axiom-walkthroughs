import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { takeManifest } from "./take.mjs";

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

export function verifyPublishedTakes(out, { requirePassing = false } = {}) {
  const passing = [];
  for (const entry of fs.readdirSync(out, { withFileTypes: true })) {
    const dir = path.join(out, entry.name);
    if (!entry.isDirectory()) throw new Error(`expected a take directory: ${dir}`);
    verifyPublishMarkers(dir);

    const logFile = path.join(dir, "run-log.json");
    if (!fs.lstatSync(logFile, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`missing published run log: ${logFile}`);
    }
    const log = JSON.parse(fs.readFileSync(logFile, "utf8"));
    if (!Array.isArray(log?.failures)) throw new Error(`invalid run log: ${logFile}`);
    if (log.failures.length) {
      if (requirePassing) throw new Error(`expected a passing run log: ${logFile}`);
      continue;
    }

    const video = log.video?.file;
    const files = fs.readdirSync(dir);
    if (typeof video !== "string" || !/^[a-z0-9][a-z0-9._-]*\.mp4$/.test(video) ||
        !fs.lstatSync(path.join(dir, video), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`missing published video: ${logFile}`);
    }
    if (files.some((name) => name !== video && name.endsWith(".mp4") && !name.endsWith(".failed.mp4"))) {
      throw new Error(`unexpected published video: ${dir}`);
    }
    if (!fs.lstatSync(path.join(dir, "frames"), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`missing published frames: ${dir}`);
    }

    const manifest = takeManifest(dir, [video, "frames", "error.html"]);
    const recorded = log.sha256;
    const actual = manifest.published_files;
    if (!Array.isArray(log.published_files) || log.published_files.length !== actual.length ||
        !recorded || typeof recorded !== "object" || Array.isArray(recorded) || Object.keys(recorded).length !== actual.length ||
        actual.some((file) => !log.published_files.includes(file) || recorded[file] !== manifest.sha256[file]) ||
        (log.video.sha256 !== undefined && log.video.sha256 !== manifest.sha256[video])) {
      throw new Error(`published take does not match its run log: ${dir}`);
    }
    passing.push(logFile, ...actual.map((file) => path.join(dir, file)));
  }
  return passing;
}
