// Filesystem lifecycle for a recorder take. The staged files and their log are
// published only after the browser, screencast, and encoder have finished.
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
      }
    },
  };
}

const lockOwner = /^owner-(\d+)-(\d+)-([a-z0-9]+)$/i;
const logName = "run-log.json";
const exists = (file) => Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));

function processIsAlive(pid) {
  if (pid === 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === "ESRCH") return false;
    if (err.code === "EPERM") return true;
    throw err;
  }
}

function rollbackPublish(out, owner, stage) {
  const journal = path.join(owner, "journal.json");
  if (!exists(journal)) return;
  const transaction = JSON.parse(fs.readFileSync(journal, "utf8"));
  if (!exists(path.join(owner, "committed"))) {
    for (const { name, hadPrevious } of transaction.artifacts.toReversed()) {
      const saved = path.join(owner, "previous", name);
      const destination = path.join(out, name);
      const hasBackup = exists(saved);
      // A missing backup means this old artifact was untouched or already restored.
      if (hadPrevious && !hasBackup) continue;
      if (exists(destination)) {
        if (stage) fs.renameSync(destination, path.join(stage, name));
        else fs.rmSync(destination, { recursive: true });
      }
      if (hasBackup) fs.renameSync(saved, destination);
    }
  }
  return path.join(out, transaction.stage);
}

function finishPublish(out, owner, retired, stage) {
  try {
    const interrupted = rollbackPublish(out, owner, stage);
    if (interrupted && !stage) fs.rmSync(interrupted, { recursive: true, force: true });
    // Remove the whole lock from its canonical name before deleting its contents.
    fs.renameSync(path.dirname(owner), retired);
  } catch (err) {
    // Allow a later attempt to finish recovery even if this process stays alive.
    const abandoned = path.basename(owner).replace(lockOwner, "owner-0-$2-$3");
    fs.renameSync(owner, path.join(path.dirname(owner), abandoned));
    throw err;
  }
  fs.rmSync(retired, { recursive: true, force: true });
}

function withPublishLock(out, stage, publish) {
  const lock = path.join(out, ".publish-lock");
  const prepared = path.join(stage, ".publish-lock");
  const name = `owner-${process.pid}-${Date.now()}-${path.basename(stage).slice(".take-".length)}`;
  const owner = path.join(lock, name);
  fs.mkdirSync(path.join(prepared, name), { recursive: true });
  try {
    while (true) {
      try {
        // A populated directory installs atomically and cannot replace a live lock.
        // An empty legacy lock can be replaced by the same rename.
        fs.renameSync(prepared, lock);
        break;
      } catch (err) {
        if (err.code !== "EEXIST" && err.code !== "ENOTEMPTY") throw err;
      }

      let entries;
      try {
        entries = fs.readdirSync(lock);
      } catch (err) {
        if (err.code === "ENOENT") continue;
        throw err;
      }
      if (!entries.length) continue;
      const [entry] = entries;
      const match = entries.length === 1 && lockOwner.exec(entry);
      if (!match) throw new Error("unrecognized publish lock");
      if (processIsAlive(Number(match[1]))) throw new Error(`publish lock held by PID ${match[1]}`);
      try {
        // Competing retries can only claim this exact abandoned owner once.
        fs.renameSync(path.join(lock, entry), owner);
      } catch (err) {
        if (err.code === "ENOENT") continue;
        throw err;
      }
      finishPublish(out, owner, path.join(stage, ".recovered-lock"));
    }
    try {
      return publish(owner);
    } finally {
      finishPublish(out, owner, prepared, stage);
    }
  } finally {
    fs.rmSync(prepared, { recursive: true, force: true });
  }
}

function previousVideo(out) {
  let log;
  try {
    log = JSON.parse(fs.readFileSync(path.join(out, logName), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT" || err instanceof SyntaxError) return null;
    throw err;
  }
  const file = log?.video?.file;
  return typeof file === "string" && /^[a-z0-9][a-z0-9._-]*\.mp4$/.test(file) ? file : null;
}

function replaceArtifacts(out, stage, owner, artifacts) {
  const backup = path.join(owner, "previous");
  fs.mkdirSync(backup);
  const plan = artifacts.map((name) => ({ name, hadPrevious: exists(path.join(out, name)) }));
  const journal = path.join(owner, "journal.tmp");
  fs.writeFileSync(journal, JSON.stringify({ stage: path.basename(stage), artifacts: plan }));
  fs.renameSync(journal, path.join(owner, "journal.json"));

  for (const { name, hadPrevious } of plan) {
    const destination = path.join(out, name);
    const source = path.join(stage, name);
    if (hadPrevious) fs.renameSync(destination, path.join(backup, name));
    if (exists(source)) fs.renameSync(source, destination);
  }
  fs.writeFileSync(path.join(owner, "committed"), "");
}

export async function saveTake({ out, videoFile, check, log, fail }, record) {
  let stage;
  const writeLog = (dir) => fs.writeFileSync(path.join(dir, logName), JSON.stringify(log, null, 2));
  const isolate = (prefix) => {
    const isolated = path.join(out, path.basename(stage).replace(".take-", prefix));
    fs.renameSync(stage, isolated);
    return path.join(isolated, logName);
  };

  try {
    fs.mkdirSync(out, { recursive: true });
    stage = fs.mkdtempSync(path.join(out, ".take-"));
    if (!check) fs.mkdirSync(path.join(stage, "frames"));
    await record(stage);
  } catch (err) {
    fail(`recording: ${err?.message ?? err}`);
  } finally {
    if (stage) writeLog(stage);
  }

  // If stage creation itself failed, use a unique diagnostic log when the
  // canonical log already exists. Writing still requires a writable output.
  if (!stage) {
    const diagnostic = fs.existsSync(path.join(out, logName)) ? fs.mkdtempSync(path.join(out, "failed-take-")) : out;
    writeLog(diagnostic);
    return path.join(diagnostic, logName);
  }

  let prefix;
  try {
    prefix = withPublishLock(out, stage, (owner) => {
      const files = fs.readdirSync(out);
      const hasVideo = files.some((name) => name.endsWith(".mp4"));
      const hasTake = files.includes(logName) || files.includes("frames") || hasVideo;
      if (hasTake && log.failures.length) return "failed-take-";
      if (hasTake && check) return "check-";
      if (hasVideo && !videoFile) return "stills-";

      const oldVideo = videoFile ? previousVideo(out) : null;
      const videos = [...new Set([oldVideo, videoFile].filter(Boolean))];
      const artifacts = check ? [logName] : ["frames", "error.html", ...videos, logName];
      replaceArtifacts(out, stage, owner, artifacts);
    });
  } catch (err) {
    fail(`publish take: ${err?.message ?? err}`);
    writeLog(stage);
    return isolate("failed-take-");
  }

  if (prefix) return isolate(prefix);
  fs.rmSync(stage, { recursive: true, force: true });
  return path.join(out, logName);
}
