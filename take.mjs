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
const currentLock = "manifest-publish";
const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const exists = (file) => Boolean(stat(file));
const fileHash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const isVideoName = (name) => typeof name === "string" && /^[a-z0-9][a-z0-9._-]*\.mp4$/.test(name);
const isStillName = (name) => typeof name === "string" && /^frames\/[A-Za-z0-9_-]+\.png$/.test(name);
const isArtifactName = (name) => name === "error.html" || isVideoName(name) || isStillName(name);
const unsupported = "re-record: unsupported take layout";

function takeManifest(dir, videoFile, check) {
  const published_files = check ? [] : [
    ...fs.readdirSync(path.join(dir, "frames")).map((name) => `frames/${name}`),
    ...["error.html", videoFile].filter((name) => name && exists(path.join(dir, name))),
  ].sort();
  const sha256 = Object.fromEntries(published_files.map((name) => {
    const file = path.join(dir, name);
    if (!isArtifactName(name) || !stat(file)?.isFile()) {
      throw new Error(`unexpected take artifact: ${name}`);
    }
    return [name, fileHash(file)];
  }));
  return { published_files, sha256 };
}

export function matchesTakeManifest(dir, log) {
  const { published_files: files, sha256: hashes, video } = log;
  if (!Array.isArray(files) || new Set(files).size !== files.length ||
      !hashes || typeof hashes !== "object" || Array.isArray(hashes) || Object.keys(hashes).length !== files.length ||
      (video && (!isVideoName(video.file) || !files.includes(video.file) ||
        (video.sha256 !== undefined && video.sha256 !== hashes[video.file])))) return false;
  if (files.some(isStillName) && !stat(path.join(dir, "frames"))?.isDirectory()) return false;
  return files.every((name) => {
    if (name !== video?.file && name !== "error.html" && !isStillName(name)) return false;
    const file = path.join(dir, name);
    return stat(file)?.isFile() && Object.hasOwn(hashes, name) && hashes[name] === fileHash(file);
  });
}

function readTakeLog(file) {
  if (!stat(file)?.isFile()) throw new Error(unsupported);
  let log;
  try {
    log = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(unsupported);
    throw err;
  }
  if (!Array.isArray(log?.failures) || log.failures.length || !Array.isArray(log.published_files) || !log.sha256) {
    throw new Error(unsupported);
  }
  return log;
}

function readPreviousTake(out) {
  const file = path.join(out, logName);
  if (!exists(file)) {
    if (exists(path.join(out, "frames"))) throw new Error(unsupported);
    return null;
  }
  const log = readTakeLog(file);
  if (!matchesTakeManifest(out, log)) throw new Error("previous take does not match its run log");
  return log;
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

function rollbackPublish(out, owner, stage) {
  const journal = path.join(owner, "journal.json");
  if (!exists(journal)) return;
  const transaction = JSON.parse(fs.readFileSync(journal, "utf8"));
  if (!/^\.take-[a-z0-9]+$/i.test(transaction.stage)) throw new Error("invalid publish journal");
  const interrupted = path.join(out, transaction.stage);
  if (exists(path.join(owner, "committed"))) return interrupted;

  // Recover only a complete swap that has not yet installed the new log.
  // The journal is not evidence of ownership: both passing manifests must
  // account for every file we move or remove. First or partial swaps refuse.
  const backup = path.join(owner, "previous");
  if (!stat(backup)?.isDirectory() || !stat(interrupted)?.isDirectory() || exists(path.join(out, logName))) throw new Error(unsupported);
  const previous = readPreviousTake(backup);
  if (!previous) throw new Error(unsupported);
  const next = readTakeLog(path.join(interrupted, logName));
  if (!matchesTakeManifest(out, next) ||
      (previous.published_files.some(isStillName) && !stat(path.join(out, "frames"))?.isDirectory())) throw new Error(unsupported);
  for (const name of previous.published_files) {
    if (!exists(path.join(out, name)) || next.published_files.includes(name)) continue;
    // On a case-insensitive filesystem the old spelling may resolve to an
    // owned new still. A distinct unlisted entry must not be overwritten.
    if (isStillName(name) && !fs.readdirSync(path.join(out, "frames")).includes(path.basename(name)) &&
        next.published_files.some((file) => isStillName(file) && file.toLowerCase() === name.toLowerCase())) continue;
    throw new Error(unsupported);
  }
  if (stage && next.published_files.some((name) => exists(path.join(stage, name)) ||
      (isStillName(name) && !stat(path.join(stage, "frames"))?.isDirectory()))) throw new Error(unsupported);

  for (const name of next.published_files) {
    const file = path.join(out, name);
    if (stage) fs.renameSync(file, path.join(stage, name));
    else fs.rmSync(file);
  }
  for (const name of [...previous.published_files, logName]) fs.renameSync(path.join(backup, name), path.join(out, name));
  return interrupted;
}

function finishPublish(out, owner, stage) {
  const retired = path.join(out, `.retired-publish-${path.basename(owner)}`);
  try {
    const interrupted = rollbackPublish(out, owner, stage);
    if (interrupted && !stage) fs.rmSync(interrupted, { recursive: true, force: true });
    for (const name of ["journal.json", "journal.tmp"]) fs.rmSync(path.join(owner, name), { force: true });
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
      const lockEntry = stat(lock);
      if (!lockEntry) {
        try {
          fs.renameSync(prepared, lock);
          break;
        } catch (err) {
          if (err.code === "EEXIST" || err.code === "ENOTEMPTY") continue;
          throw err;
        }
      }
      if (!lockEntry.isDirectory()) throw new Error(unsupported);
      let entries;
      try {
        entries = fs.readdirSync(lock);
      } catch (err) {
        if (err.code === "ENOENT") continue;
        throw err;
      }
      const [entry] = entries;
      const match = entries.length === 1 && lockOwner.exec(entry);
      if (!match) throw new Error(unsupported);
      const existingOwner = path.join(lock, entry);
      const ownerEntry = stat(existingOwner);
      if (!ownerEntry) continue;
      if (!ownerEntry.isDirectory() || !stat(path.join(existingOwner, currentLock))?.isFile()) throw new Error(unsupported);
      if (processIsAlive(Number(match[1]))) throw new Error(`publish lock held by PID ${match[1]}`);
      try {
        // Competing retries can only claim this exact abandoned owner once.
        fs.renameSync(existingOwner, owner);
      } catch (err) {
        if (err.code === "ENOENT") continue;
        throw err;
      }
      finishPublish(out, owner);
    }
    try {
      for (const name of fs.readdirSync(out)) {
        const prefix = ".retired-publish-";
        const entry = name.slice(prefix.length);
        const retired = path.join(out, name);
        if (name.startsWith(prefix) && lockOwner.test(entry) && stat(retired)?.isDirectory() &&
            stat(path.join(retired, entry))?.isDirectory() && stat(path.join(retired, entry, currentLock))?.isFile()) {
          fs.rmSync(retired, { recursive: true, force: true });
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

function replaceArtifacts(out, stage, owner, previous, published, addFrames) {
  const files = new Map([[logName, previous ? logName : null]]);
  for (const name of previous?.published_files ?? []) files.set(name, name);
  for (const name of published) {
    if (files.has(name)) continue;
    let previousName = null;
    if (exists(path.join(out, name))) {
      // A case-only caption ID change can resolve to the owned still on some filesystems.
      if (isStillName(name) && !fs.readdirSync(path.join(out, "frames")).includes(path.basename(name))) {
        previousName = previous?.published_files.find((file) => file.toLowerCase() === name.toLowerCase());
      }
      if (!previousName) throw new Error(`output path is not owned by its run log: ${name}`);
      files.delete(previousName);
    }
    files.set(name, previousName);
  }
  const plan = Array.from(files, ([name, previousName]) => ({ name, previousName }));
  const backup = path.join(owner, "previous");
  fs.mkdirSync(backup);
  if (plan.some(({ previousName }) => isStillName(previousName))) fs.mkdirSync(path.join(backup, "frames"));
  const journal = path.join(owner, "journal.tmp");
  fs.writeFileSync(journal, JSON.stringify({ stage: path.basename(stage) }));
  fs.renameSync(journal, path.join(owner, "journal.json"));

  if (addFrames) fs.mkdirSync(path.join(out, "frames"));

  // Invalidate the old take before changing any files referenced by its log.
  for (const { previousName } of plan) {
    if (previousName) fs.renameSync(path.join(out, previousName), path.join(backup, previousName));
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
  try {
    fs.mkdirSync(out, { recursive: true });
    stage = fs.mkdtempSync(path.join(out, ".take-"));
    if (!check) fs.mkdirSync(path.join(stage, "frames"));
    await record(stage);
  } catch (err) {
    fail(`recording: ${err?.message ?? err}`);
  }

  if (!stage) {
    const diagnostic = fs.mkdtempSync(path.join(out, "failed-take-"));
    writeLog(diagnostic);
    return path.join(diagnostic, logName);
  }

  let prefix;
  try {
    if (!log.failures.length && videoFile && !stat(path.join(stage, videoFile))?.isFile()) {
      fail("video: recording did not produce an MP4");
    }
    if (!log.failures.length) {
      Object.assign(log, takeManifest(stage, videoFile, check));
      writeLog(stage);
    }
    prefix = withPublishLock(out, stage, (owner) => {
      const previous = readPreviousTake(out);
      if (log.failures.length) return "failed-take-";
      if (previous && check) return "check-";
      if (previous?.video && !videoFile) return "stills-";

      const frames = stat(path.join(out, "frames"));
      if (frames && !frames.isDirectory()) throw new Error(unsupported);
      // Move only individually manifested stills, including on a first recording.
      const addFrames = !check && !frames;
      const published = log.published_files.filter((name) => name !== videoFile);
      if (videoFile) published.push(videoFile);
      replaceArtifacts(out, stage, owner, previous, published, addFrames);
    });
  } catch (err) {
    fail(`publish take: ${err?.message ?? err}`);
    prefix = "failed-take-";
  }

  if (log.failures.length) {
    delete log.published_files;
    delete log.sha256;
    writeLog(stage);
  }
  if (prefix) return isolate(prefix);
  fs.rmSync(stage, { recursive: true, force: true });
  return path.join(out, logName);
}
