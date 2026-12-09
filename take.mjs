// Capture frames as Chrome paints them and publish verified video into fresh takes.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

// Chrome sends a JPEG when the page changes, stamped with when it was drawn.
export async function startCapture(cdp, { dir, t0, viewport, fail }) {
  const frames = [];
  const pending = new Set();
  let stopping = false;
  const track = (promise, onError) => {
    const task = promise.catch(onError);
    pending.add(task);
    void task.then(() => pending.delete(task));
  };
  const onFrame = ({ data, metadata, sessionId }) => {
    const received = Date.now() / 1000;
    const drawn = metadata?.timestamp;
    // CDP reports the frame swap in epoch seconds. Delivery can lag the paint.
    if (Number.isFinite(drawn) && drawn > 1_000_000_000 && drawn <= received + 2) {
      const t = drawn - t0 / 1000;
      const buf = Buffer.from(data, "base64");
      const sha256 = createHash("sha256").update(buf).digest("hex");
      const file = `${String(frames.length).padStart(6, "0")}.jpg`;
      frames.push({ file, t, sha256 });
      track(fs.promises.writeFile(path.join(dir, file), buf), (err) => fail(`screencast write ${file}: ${err.message}`));
    } else {
      fail(`screencast frame ${sessionId} has an invalid paint timestamp: ${String(drawn)}`);
    }
    track(cdp.send("Page.screencastFrameAck", { sessionId }), (err) => {
      const msg = String(err?.message ?? err);
      const closedOnStop = stopping && /Target.*closed|Session closed|Connection closed/i.test(msg);
      if (!closedOnStop) fail(`screencast ack failed: ${msg}`);
    });
  };
  const detach = async () => {
    cdp.off("Page.screencastFrame", onFrame);
    await Promise.all(pending);
    try {
      await cdp.detach();
    } catch (err) {
      fail(`screencast detach failed: ${err?.message ?? err}`);
    }
  };
  cdp.on("Page.screencastFrame", onFrame);
  try {
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1 });
  } catch (err) {
    await detach();
    throw err;
  }
  return {
    frames,
    async stop() {
      stopping = true;
      try {
        await cdp.send("Page.stopScreencast");
      } catch (err) {
        fail(`screencast stop failed: ${err?.message ?? err}`);
      } finally {
        await detach();
        // Equal paint times retain their arrival order.
        frames.sort((a, b) => a.t - b.t);
      }
    },
  };
}

const logName = "run-log.json";
const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const fileHash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const isVideoName = (name) => typeof name === "string" && /^[a-z0-9][a-z0-9._-]*\.mp4$/.test(name);
const isStillName = (name) => typeof name === "string" && /^frames\/[A-Za-z0-9_-]+\.png$/.test(name);

function takeManifest(dir, videoFile, check) {
  const frames = path.join(dir, "frames");
  if (!check && !stat(frames)?.isDirectory()) throw new Error("missing take frames directory");
  const published_files = check ? [] : fs.readdirSync(frames).map((name) => `frames/${name}`);
  if (videoFile) published_files.push(videoFile);
  published_files.sort();
  const sha256 = Object.fromEntries(published_files.map((name) => {
    const file = path.join(dir, name);
    if ((!isStillName(name) && name !== videoFile) || !stat(file)?.isFile()) {
      throw new Error(`missing or invalid take artifact: ${name}`);
    }
    return [name, fileHash(file)];
  }));
  return { published_files, sha256 };
}

export function matchesTakeManifest(dir, log) {
  if (!log || !stat(dir)?.isDirectory()) return false;
  const { published_files: files, sha256: hashes, video } = log;
  if (!Array.isArray(files) || new Set(files).size !== files.length ||
      !hashes || typeof hashes !== "object" || Array.isArray(hashes) || Object.keys(hashes).length !== files.length ||
      (video && (!isVideoName(video.file) || !files.includes(video.file) || video.sha256 !== hashes[video.file]))) return false;
  if (files.some(isStillName) && !stat(path.join(dir, "frames"))?.isDirectory()) return false;
  return files.every((name) => {
    if (!isStillName(name) && !(isVideoName(name) && name === video?.file)) return false;
    const file = path.join(dir, name);
    return stat(file)?.isFile() && Object.hasOwn(hashes, name) && hashes[name] === fileHash(file);
  });
}

function matchesPassingVideoManifest(dir, log) {
  const files = log?.published_files;
  const stills = log?.expected_stills;
  return log?.mode === "video" && Array.isArray(log.failures) && log.failures.length === 0 &&
    isVideoName(log.video?.file) && stat(path.join(dir, "frames"))?.isDirectory() === true &&
    Array.isArray(files) && Array.isArray(stills) && new Set(stills).size === stills.length &&
    files.length === stills.length + 1 && stills.every((name) => isStillName(name) && files.includes(name)) &&
    matchesTakeManifest(dir, log);
}

export function isPassingVideoTake(dir) {
  const file = path.join(dir, logName);
  try {
    return stat(dir)?.isDirectory() === true && stat(file)?.isFile() === true &&
      matchesPassingVideoManifest(dir, JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return false;
  }
}

function installVideoLog(out, log) {
  const pending = path.join(out, ".run-log.pending.json");
  const canonical = path.join(out, logName);
  try {
    fs.writeFileSync(pending, JSON.stringify(log, null, 2), { flag: "wx" });
    if (!matchesPassingVideoManifest(out, JSON.parse(fs.readFileSync(pending, "utf8")))) {
      throw new Error("the video and expected stills do not match the run log");
    }
    // Linking installs the completed log atomically and cannot overwrite a file.
    fs.linkSync(pending, canonical);
  } finally {
    try {
      fs.rmSync(pending, { force: true });
    } catch {
      // A leftover staging name cannot change the outcome of the installation.
    }
  }
  return canonical;
}

export async function saveTake({ out, videoFile, check, log, fail }, record) {
  try {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.mkdirSync(out, { mode: 0o700 });
  } catch (err) {
    fail(`output must be a fresh directory: ${out} (${err?.message ?? err})`);
    return null;
  }

  log.mode = check ? "check" : videoFile ? "video" : "stills";
  const writeLog = (name) => {
    const file = path.join(out, name);
    fs.writeFileSync(file, JSON.stringify(log, null, 2), { flag: "wx" });
    return file;
  };

  try {
    if (videoFile && !isVideoName(videoFile)) throw new Error(`invalid video filename: ${videoFile}`);
    if (!check) fs.mkdirSync(path.join(out, "frames"));
    await record(out);
  } catch (err) {
    fail(`recording: ${err?.message ?? err}`);
  }

  if (!log.failures.length) {
    try {
      Object.assign(log, takeManifest(out, videoFile, check));
      if (log.mode === "video") return installVideoLog(out, log);
      if (!matchesTakeManifest(out, log)) throw new Error("the take does not match the run log");
      return writeLog(check ? "check-log.json" : "stills-log.json");
    } catch (err) {
      fail(`publish take: ${err?.message ?? err}`);
    }
  }

  delete log.published_files;
  delete log.sha256;
  try {
    return writeLog("failed-run-log.json");
  } catch (err) {
    fail(`write diagnostic log: ${err?.message ?? err}`);
    return null;
  }
}
