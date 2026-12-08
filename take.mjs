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
        // Equal paint times retain their arrival order.
        frames.sort((a, b) => a.t - b.t);
      }
    },
  };
}

const lockOwner = /^owner-(\d+)-(\d+)-([a-z0-9]+)$/i;
const logName = "run-log.json";
const currentLock = "ordered-publish";
const legacyLock = "recover-legacy";
const exists = (file) => Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));
const fileHash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const isVideoName = (name) => typeof name === "string" && path.basename(name) === name && name.endsWith(".mp4");
const isArtifactName = (name) => name === logName || name === "frames" || name === "error.html" || isVideoName(name);

export function failedVideoName(videoFile) {
  return videoFile.replace(/\.mp4$/, ".failed.mp4");
}

export function takeManifest(dir, artifacts) {
  const hashes = {};
  const collect = (name) => {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(file)) collect(`${name}/${child}`);
      return;
    }
    if (!stat.isFile()) throw new Error(`unexpected take artifact: ${name}`);
    hashes[name] = fileHash(file);
  };
  for (const artifact of artifacts) collect(artifact);
  const published_files = Object.keys(hashes).sort();
  return { published_files, sha256: Object.fromEntries(published_files.map((name) => [name, hashes[name]])) };
}

function readLog(dir, name = logName) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT" || err instanceof SyntaxError) return null;
    throw err;
  }
}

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

function recoverLegacy(out, owner) {
  // A legacy log in out may already describe a mixed take. Invalidate it first.
  const retiredLog = "exposed-log.tmp";
  const exposed = path.join(owner, retiredLog);
  const rootLog = path.join(out, logName);
  if (exists(exposed)) fs.rmSync(rootLog, { force: true });
  else if (exists(rootLog)) fs.renameSync(rootLog, exposed);
  const exposedLog = readLog(owner, retiredLog);

  const passingVideo = (log) => log?.failures?.length === 0 ? log.video?.file : null;
  const takeArtifacts = (log) => ["frames", "error.html", passingVideo(log)].filter(Boolean);
  const matchesBackup = (dir, log, requireVideoHash = false) => {
    if (!Array.isArray(log?.failures)) return false;
    const video = passingVideo(log);
    const hash = log.video?.sha256 ?? log.sha256?.[video];
    if (requireVideoHash && (!video || !hash)) return false;
    if (video && (!isVideoName(video) || !exists(path.join(dir, video)) || !exists(path.join(dir, "frames"))
      || (hash && fileHash(path.join(dir, video)) !== hash))) return false;
    if (!log.published_files) return true;
    const manifest = takeManifest(dir, takeArtifacts(log));
    return Array.isArray(log.published_files)
      && manifest.published_files.length === log.published_files.length
      && manifest.published_files.every((name, index) => name === log.published_files[index] && manifest.sha256[name] === log.sha256?.[name]);
  };

  // The mkdir-based publisher backed up into its staging directory.
  const oldStages = fs.readdirSync(out)
    .filter((name) => /^\.take-[a-z0-9]+$/i.test(name))
    .map((name) => path.join(out, name))
    .filter((dir) => exists(path.join(dir, "previous")));
  const ownedBackup = path.join(owner, "previous");
  const candidates = [owner, ownedBackup, ...oldStages.map((dir) => path.join(dir, "previous"))];
  const backups = candidates.filter((dir) => exists(path.join(dir, logName)));
  let backup = backups.length === 1 ? backups[0] : null;
  if (!backups.length) {
    // Older swaps backed up the log last. Pair it with a verified backup when
    // the process died after replacing frames and video but before moving the log.
    const matching = candidates.filter((dir) => matchesBackup(dir, exposedLog, true));
    if (matching.length === 1) {
      [backup] = matching;
      fs.renameSync(exposed, path.join(backup, logName));
    }
  }
  const savedLog = backup && readLog(backup);
  const complete = backup && matchesBackup(backup, savedLog);

  for (const name of fs.readdirSync(out).filter(isArtifactName)) {
    if (!name.endsWith(".failed.mp4") || name === passingVideo(exposedLog) || name === passingVideo(savedLog)) {
      fs.rmSync(path.join(out, name), { recursive: true, force: true });
    }
  }
  if (complete) {
    // Keep the backup intact until recovery finishes so another retry can repeat it.
    if (oldStages.includes(path.dirname(backup))) {
      fs.renameSync(backup, ownedBackup);
      backup = ownedBackup;
    }
    for (const name of takeArtifacts(savedLog)) {
      if (exists(path.join(backup, name))) fs.cpSync(path.join(backup, name), path.join(out, name), { recursive: true });
    }
    const stagedLog = path.join(owner, "restored-log.tmp");
    if (savedLog.failures.length) delete savedLog.video;
    fs.writeFileSync(stagedLog, JSON.stringify(savedLog, null, 2));
    fs.renameSync(stagedLog, path.join(out, logName));
  }
  for (const dir of oldStages) fs.rmSync(dir, { recursive: true, force: true });
}

function rollbackPublish(out, owner, stage) {
  const journal = path.join(owner, "journal.json");
  if (!exists(journal)) {
    if (!exists(path.join(owner, currentLock)) || exists(path.join(owner, legacyLock))) recoverLegacy(out, owner);
    return;
  }
  const transaction = JSON.parse(fs.readFileSync(journal, "utf8"));
  if (!/^\.take-[a-z0-9]+$/i.test(transaction.stage)
    || !Array.isArray(transaction.artifacts)
    || !transaction.artifacts.every(({ name, hadPrevious }) => isArtifactName(name) && typeof hadPrevious === "boolean")
    || transaction.artifacts.filter(({ name }) => name === logName).length !== 1) {
    throw new Error("invalid publish journal");
  }
  if (!exists(path.join(owner, "committed"))) {
    const backup = path.join(owner, "previous");
    const savedLog = path.join(backup, logName);
    const destinationLog = path.join(out, logName);
    const logPrevious = transaction.artifacts.find(({ name }) => name === logName)?.hadPrevious;
    const remove = (name) => {
      const destination = path.join(out, name);
      if (!exists(destination)) return;
      if (stage) fs.renameSync(destination, path.join(stage, name));
      else fs.rmSync(destination, { recursive: true });
    };

    if (!transaction.logFirst && logPrevious && !exists(savedLog) && exists(destinationLog)) {
      // An older journal may have swapped files before moving the old log.
      fs.renameSync(destinationLog, savedLog);
    }
    if (exists(savedLog) || !logPrevious) remove(logName);
    for (const { name, hadPrevious } of transaction.artifacts) {
      if (name === logName) continue;
      const saved = path.join(backup, name);
      // A missing backup means this old artifact was untouched or already restored.
      if (hadPrevious && !exists(saved)) continue;
      remove(name);
      if (hadPrevious) fs.renameSync(saved, path.join(out, name));
    }
    if (exists(savedLog)) fs.renameSync(savedLog, destinationLog);
  }
  return path.join(out, transaction.stage);
}

function finishPublish(out, owner, stage) {
  const retired = path.join(out, `.retired-publish-${path.basename(owner)}`);
  try {
    const interrupted = rollbackPublish(out, owner, stage);
    if (interrupted && !stage) fs.rmSync(interrupted, { recursive: true, force: true });
    fs.writeFileSync(path.join(owner, currentLock), "");
    for (const name of ["journal.json", "journal.tmp", legacyLock]) fs.rmSync(path.join(owner, name), { force: true });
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
  const prepared = path.join(stage, ".prepared-publish");
  const name = `owner-${process.pid}-${Date.now()}-${path.basename(stage).slice(".take-".length)}`;
  const owner = path.join(lock, name);
  fs.mkdirSync(path.join(prepared, name), { recursive: true });
  fs.writeFileSync(path.join(prepared, name, currentLock), "");
  try {
    while (true) {
      let entries;
      try {
        entries = fs.readdirSync(lock);
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }
      if (!entries?.length) {
        // Record an empty legacy lock before replacing it with our populated lock.
        const marker = path.join(prepared, name, legacyLock);
        if (entries) fs.writeFileSync(marker, "");
        else fs.rmSync(marker, { force: true });
        try {
          fs.renameSync(prepared, lock);
          break;
        } catch (err) {
          if (err.code === "EEXIST" || err.code === "ENOTEMPTY") continue;
          throw err;
        }
      }
      const [entry] = entries;
      const match = entries.length === 1 && lockOwner.exec(entry);
      if (!match && !(entries.length === 1 && entry === "previous")) throw new Error("unrecognized publish lock");
      if (match && processIsAlive(Number(match[1]))) throw new Error(`publish lock held by PID ${match[1]}`);
      try {
        // Competing retries can only claim this exact abandoned owner once.
        fs.renameSync(path.join(lock, entry), owner);
      } catch (err) {
        if (err.code === "ENOENT") continue;
        throw err;
      }
      finishPublish(out, owner);
    }
    try {
      const marker = path.join(owner, legacyLock);
      if (exists(marker)) {
        recoverLegacy(out, owner);
        fs.rmSync(marker);
      }
      for (const name of fs.readdirSync(out)) {
        if (name.startsWith(".retired-publish-") && lockOwner.test(name.slice(".retired-publish-".length))) {
          fs.rmSync(path.join(out, name), { recursive: true, force: true });
        }
      }
      return publish(owner);
    } finally {
      finishPublish(out, owner, stage);
    }
  } finally {
    fs.rmSync(prepared, { recursive: true, force: true });
  }
}

function replaceArtifacts(out, stage, owner, artifacts, published) {
  const backup = path.join(owner, "previous");
  fs.mkdirSync(backup);
  const plan = [logName, ...artifacts].map((name) => ({ name, hadPrevious: exists(path.join(out, name)) }));
  const journal = path.join(owner, "journal.tmp");
  fs.writeFileSync(journal, JSON.stringify({ logFirst: true, stage: path.basename(stage), artifacts: plan }));
  fs.renameSync(journal, path.join(owner, "journal.json"));

  // Invalidate the old take before changing any files referenced by its log.
  for (const { name, hadPrevious } of plan) {
    if (hadPrevious) fs.renameSync(path.join(out, name), path.join(backup, name));
  }
  for (const name of [...published, logName]) fs.renameSync(path.join(stage, name), path.join(out, name));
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
  const failedVideo = videoFile && failedVideoName(videoFile);
  const saveFailedLog = () => {
    delete log.published_files;
    delete log.sha256;
    if (failedVideo) {
      const passingPath = path.join(stage, videoFile);
      const failedPath = path.join(stage, failedVideo);
      if (exists(passingPath)) fs.renameSync(passingPath, failedPath);
      if (log.video?.file === videoFile) log.video.file = failedVideo;
    }
    writeLog(stage);
  };

  try {
    fs.mkdirSync(out, { recursive: true });
    stage = fs.mkdtempSync(path.join(out, ".take-"));
    if (!check) fs.mkdirSync(path.join(stage, "frames"));
    await record(stage);
  } catch (err) {
    fail(`recording: ${err?.message ?? err}`);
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
    if (!log.failures.length && videoFile) {
      const passingPath = path.join(stage, videoFile);
      const failedPath = path.join(stage, failedVideo);
      if (exists(failedPath)) fs.renameSync(failedPath, passingPath);
      if (!exists(passingPath)) fail("video: recording did not produce an MP4");
    }
    if (log.failures.length) saveFailedLog();
    const stagedNames = check ? [] : ["frames", "error.html", log.failures.length ? failedVideo : videoFile].filter(Boolean);
    const published = stagedNames.filter((name) => exists(path.join(stage, name)));
    if (!log.failures.length) {
      Object.assign(log, takeManifest(stage, published));
      writeLog(stage);
    }
    prefix = withPublishLock(out, stage, (owner) => {
      const files = fs.readdirSync(out);
      const previousLog = readLog(out);
      const trackedVideo = previousLog?.failures?.length === 0 ? previousLog.video?.file : null;
      const videos = files.filter((name) => isVideoName(name) && (!name.endsWith(".failed.mp4") || name === trackedVideo));
      const hasVideo = videos.length > 0;
      const hasTake = files.includes(logName) || files.includes("frames") || hasVideo;
      if (hasTake && log.failures.length) return "failed-take-";
      if (hasTake && check) return "check-";
      if (hasVideo && !videoFile) return "stills-";

      const artifacts = check ? [] : [...new Set(["frames", "error.html", ...videos, ...published])];
      replaceArtifacts(out, stage, owner, artifacts, published);
    });
  } catch (err) {
    fail(`publish take: ${err?.message ?? err}`);
    saveFailedLog();
    return isolate("failed-take-");
  }

  if (prefix) return isolate(prefix);
  fs.rmSync(stage, { recursive: true, force: true });
  return path.join(out, logName);
}
