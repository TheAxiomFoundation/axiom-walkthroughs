import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import { expect, it } from "vitest";
import { scenarioOutputName, verifyPublishedTakes } from "./workflow.mjs";

const steps = yaml.load(fs.readFileSync(".github/workflows/record.yml", "utf8")).jobs.record.steps;

it("records 280-byte repo-relative scenarios into distinct, short directory names", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-workflow-"));
  const recordStep = steps.find(({ id }) => id === "record");
  try {
    for (const file of ["node_modules", "lib.mjs", "workflow.mjs"]) {
      fs.symlinkSync(path.resolve(file), path.join(repo, file));
    }
    fs.writeFileSync(path.join(repo, "record.mjs"), `
      import fs from "node:fs";
      fs.mkdirSync(process.argv[process.argv.indexOf("--out") + 1], { recursive: true });
    `);

    const prefix = `scenarios/${"a".repeat(100)}/${"b".repeat(100)}/${"x".repeat(62)}`;
    for (const name of [`${prefix}1.yaml`, `${prefix}2.yaml`]) {
      expect(Buffer.byteLength(name)).toBe(280);
      fs.mkdirSync(path.join(repo, path.dirname(name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), "");
      const dispatched = spawnSync("bash", ["-c", recordStep.run], {
        cwd: repo,
        env: { ...process.env, TMPDIR: fs.realpathSync(repo), GITHUB_EVENT_NAME: "workflow_dispatch", SCENARIO: name, BASE: "https://axiom.org" },
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(dispatched.error).toBeUndefined();
      expect(dispatched.status, dispatched.stderr).toBe(0);
    }
    const names = fs.readdirSync(path.join(repo, "out"));
    expect(names).toHaveLength(2);
    for (const name of names) expect(Buffer.byteLength(name)).toBeLessThanOrEqual(120);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

it("keeps short scenario names distinct from escaped and shortened names", () => {
  expect(scenarioOutputName("scenarios/nested/demo.yaml")).toBe("scenarios%2Fnested%2Fdemo");
  expect(scenarioOutputName("scenarios/nested%2Fdemo.yaml")).not.toBe("scenarios%2Fnested%2Fdemo");
  expect(scenarioOutputName("scenarios/demo")).not.toBe(scenarioOutputName("scenarios/demo.yaml"));
  expect(scenarioOutputName("scenarios/!('*)?.yaml")).toBe("scenarios%2F%21%28%27%2A%29%3F");
  const shortened = scenarioOutputName(`scenarios/${"x".repeat(120)}.yaml`);
  expect(shortened).not.toBe(scenarioOutputName(`${decodeURIComponent(shortened)}.yaml`));
});

it("discovers nested regression scenarios on scheduled and pull request runs", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-workflow-"));
  const recordStep = steps.find(({ id }) => id === "record");
  try {
    for (const file of ["node_modules", "lib.mjs", "workflow.mjs"]) {
      fs.symlinkSync(path.resolve(file), path.join(repo, file));
    }
    fs.writeFileSync(path.join(repo, "record.mjs"), `
      import fs from "node:fs";
      fs.mkdirSync(process.argv[process.argv.indexOf("--out") + 1], { recursive: true });
    `);
    fs.mkdirSync(path.join(repo, "scenarios/nested"), { recursive: true });
    for (const [name, regression] of [["top", true], ["nested/reg", true], ["nested/other", false]]) {
      fs.writeFileSync(path.join(repo, `scenarios/${name}.yaml`), `regression: ${regression}\n`);
    }
    for (const event of ["schedule", "pull_request"]) {
      const run = spawnSync("bash", ["-c", recordStep.run], {
        cwd: repo,
        env: { ...process.env, TMPDIR: fs.realpathSync(repo), GITHUB_EVENT_NAME: event },
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(run.error).toBeUndefined();
      expect(run.status, run.stderr).toBe(0);
      expect(fs.readdirSync(path.join(repo, "out")).sort()).toEqual([
        scenarioOutputName("scenarios/nested/reg.yaml"), scenarioOutputName("scenarios/top.yaml"),
      ]);
      fs.rmSync(path.join(repo, "out"), { recursive: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

it("verifies the canonical take and selects only its manifested files for upload", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "walkthrough-verify-"));
  const out = path.join(repo, "out");
  const take = path.join(out, "scenario");
  const video = "demo.failed.mp4";
  const frame = "frames/01-title.png";
  const verifyStep = steps.find(({ id }) => id === "verify");
  const output = path.join(repo, "github-output");
  const summary = path.join(repo, "github-summary");
  const verify = () => spawnSync("bash", ["-c", verifyStep.run], {
    cwd: repo,
    env: { ...process.env, RECORD_OUTCOME: "success", GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
    encoding: "utf8",
    timeout: 10_000,
  });
  try {
    fs.symlinkSync(path.resolve("workflow.mjs"), path.join(repo, "workflow.mjs"));
    fs.mkdirSync(path.join(take, "frames"), { recursive: true });
    fs.mkdirSync(path.join(take, "failed-take-other"));
    fs.writeFileSync(path.join(take, "failed-take-other", video), "diagnostic");
    fs.writeFileSync(path.join(take, "reference.mp4"), "unrelated video");
    fs.writeFileSync(path.join(take, "frames", "reference.png"), "unrelated still");
    const contents = { [video]: "video", [frame]: "still" };
    const files = Object.keys(contents);
    const hashes = Object.fromEntries(files.map((file) => [file, createHash("sha256").update(contents[file]).digest("hex")]));
    for (const file of files) fs.writeFileSync(path.join(take, file), contents[file]);
    const log = path.join(take, "run-log.json");
    fs.writeFileSync(log, JSON.stringify({
      scenario: "demo.failed", failures: [], runs: [],
      video: { file: video, sha256: hashes[video], seconds: 1, width: 160, height: 90 },
      published_files: files, sha256: hashes,
    }));
    expect(verifyPublishedTakes(out)).toEqual([log, path.join(take, video), path.join(take, frame)]);

    const verified = verify();
    expect(verified.error).toBeUndefined();
    expect(verified.status, verified.stderr).toBe(0);
    expect(fs.readFileSync(summary, "utf8")).toContain("### demo.failed — PASS");
    expect(fs.readFileSync(output, "utf8")).toBe(`files<<FILES\nout/scenario/run-log.json\nout/scenario/${video}\nout/scenario/${frame}\nFILES\n`);
    fs.rmSync(summary);
    fs.rmSync(output);

    const lock = path.join(take, ".publish-lock");
    fs.mkdirSync(lock);
    const interrupted = verify();
    expect(interrupted.error).toBeUndefined();
    expect(interrupted.status).toBe(1);
    expect(interrupted.stderr).toContain("interrupted publish");
    expect(fs.existsSync(summary)).toBe(false);
    expect(fs.existsSync(output)).toBe(false);
    fs.rmdirSync(lock);

    const journal = path.join(take, ".take-abandoned", "journal.json");
    fs.mkdirSync(path.dirname(journal));
    fs.writeFileSync(journal, "{}");
    expect(() => verifyPublishedTakes(out)).toThrow("interrupted publish");
    fs.rmSync(path.dirname(journal), { recursive: true });

    fs.writeFileSync(path.join(take, frame), "different still");
    expect(() => verifyPublishedTakes(out)).toThrow("published take does not match its run log");
    fs.rmSync(log);
    expect(() => verifyPublishedTakes(out)).toThrow("missing published run log");
    fs.writeFileSync(path.join(take, "failed-take-other", "run-log.json"), JSON.stringify({ failures: ["encode failed"] }));
    expect(verifyPublishedTakes(out)).toEqual([]);
    expect(() => verifyPublishedTakes(out, { requirePassing: true })).toThrow("missing published run log");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
