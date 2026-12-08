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
    const t = (typeof drawn === "number" && Math.abs(drawn - received) < 2 ? drawn : received) - t0 / 1000;
    const buf = Buffer.from(data, "base64");
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const file = `${String(frames.length).padStart(6, "0")}.jpg`;
    frames.push({ file, t, sha256 });
    track(fs.promises.writeFile(path.join(dir, file), buf), (err) => fail(`screencast write ${file}: ${err.message}`));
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

function replaceArtifacts(out, stage, artifacts) {
  const backup = path.join(stage, "previous");
  fs.mkdirSync(backup);
  const moved = [];
  const saved = [];
  try {
    for (const name of artifacts) {
      const destination = path.join(out, name);
      const source = path.join(stage, name);
      if (fs.existsSync(destination)) {
        fs.renameSync(destination, path.join(backup, name));
        saved.push(name);
      }
      if (fs.existsSync(source)) {
        fs.renameSync(source, destination);
        moved.push(name);
      }
    }
  } catch (err) {
    for (const name of moved.reverse()) fs.renameSync(path.join(out, name), path.join(stage, name));
    for (const name of saved.reverse()) fs.renameSync(path.join(backup, name), path.join(out, name));
    throw err;
  }
}

export async function saveTake({ out, videoFile, check, log, fail }, record) {
  let stage;
  const logName = "run-log.json";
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

  const lock = path.join(out, ".publish-lock");
  try {
    fs.mkdirSync(lock);
    try {
      const files = fs.readdirSync(out);
      const hasVideo = files.some((name) => name.endsWith(".mp4"));
      const hasTake = files.includes(logName) || files.includes("frames") || hasVideo;
      if (hasTake && log.failures.length) return isolate("failed-take-");
      if (hasTake && check) return isolate("check-");
      if (hasVideo && !videoFile) return isolate("stills-");

      const artifacts = check ? [logName] : ["frames", "error.html", ...(videoFile ? [videoFile] : []), logName];
      replaceArtifacts(out, stage, artifacts);
    } finally {
      fs.rmdirSync(lock);
    }
  } catch (err) {
    fail(`publish take: ${err?.message ?? err}`);
    writeLog(stage);
    return isolate("failed-take-");
  }

  fs.rmSync(stage, { recursive: true, force: true });
  return path.join(out, logName);
}
