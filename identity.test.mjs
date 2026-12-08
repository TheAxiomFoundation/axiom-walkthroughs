import { expect, it } from "vitest";
import { caseFacts, feedingInputs, resolveCase, sentFactProblems } from "./lib.mjs";

const ruleId = "us:example#example_rule";
const nestedRuleId = "us:shared#nested_rule";
const directId = "us:example#input.example_fact";
const nestedId = "us:shared#input.nested_fact";
const unusedId = "us:other#input.unused_fact";
const graph = {
  rules: [
    { legalId: ruleId, inputDeps: [directId], ruleDeps: [nestedRuleId] },
    { legalId: nestedRuleId, inputDeps: [nestedId, nestedId] },
  ],
  inputs: [
    { legalId: directId, name: "example_fact" },
    { legalId: nestedId, name: "shared_fact" },
    { legalId: unusedId, name: "unused_fact" },
  ],
};

it("retains transitive qualified inputs when the same ID is referenced repeatedly", () => {
  const feeding = feedingInputs(graph, ruleId);
  expect([...feeding.byId]).toEqual([[directId, "example_fact"], [nestedId, "shared_fact"]]);
  expect(feeding.byName.get("shared_fact")).toBe(nestedId);
  expect(feeding.byId.has(unusedId)).toBe(false);
});

it("rejects duplicate input IDs declared in a feeding graph", () => {
  const duplicate = { ...graph, inputs: [...graph.inputs, graph.inputs[1]] };
  expect(() => feedingInputs(duplicate, ruleId)).toThrow(`duplicate graph input ID ${nestedId}`);
});

it("rejects different graph IDs with ambiguous normalized control names", () => {
  const collision = {
    ...graph,
    inputs: graph.inputs.map((input) => input.legalId === nestedId ? { ...input, name: "Example Fact" } : input),
  };
  expect(() => feedingInputs(collision, ruleId)).toThrow(/ambiguous control name "Example Fact"/);
});

it("matches literal companion IDs before projecting them to control names", () => {
  const feeding = feedingInputs(graph, ruleId);
  const resolved = resolveCase({ cases: [{ name: "example", input: { [nestedId]: true, [unusedId]: false } }] }, "example");
  expect(resolved.inputs).toEqual({ [nestedId]: true, [unusedId]: false });
  expect(caseFacts(resolved, feeding)).toEqual({ facts: { shared_fact: true }, dropped: [unusedId] });
});

it.each([
  { kind: "structured", period: { period_kind: "custom", name: "day", start: "2027-01-15", end: "2027-01-15" } },
  { kind: "malformed", period: "2027-13" },
  { kind: "numeric", period: 202701 },
])("rejects a $kind companion period with a message naming the case", ({ period }) => {
  const cases = [{ name: "period_example", period }];
  expect(() => resolveCase(cases, "period_example")).toThrow(/case ["']?period_example["']?.*period.*YYYY-MM/);
});

it("preserves a valid companion month", () => {
  const period = "2027-01";
  expect(resolveCase([{ name: "period_example", period }], "period_example").period).toBe(period);
});

it("rejects a qualified and a bare companion key for the same graph input", () => {
  const feeding = feedingInputs(graph, ruleId);
  const resolved = resolveCase([{ name: "example", input: { [nestedId]: false, shared_fact: true } }], "example");
  expect(() => caseFacts(resolved, feeding, {
    skipFalse: true,
    inputDefaults: new Map([["shared_fact", false]]),
  })).toThrow(`case has duplicate keys for input ${nestedId}`);
});

it("rejects duplicate and unexpected graph IDs in the applied list", () => {
  const feeding = feedingInputs(graph, ruleId);
  const expected = new Map([[nestedId, true]]);
  expect(sentFactProblems(expected, { shared_fact: true }, [nestedId], feeding)).toEqual([]);
  expect(sentFactProblems(expected, { [nestedId]: true }, [nestedId, "shared_fact", directId], feeding)).toEqual([
    `${nestedId}: the engine listed the same applied input more than once`,
    `${directId}: the engine applied a fact which the scenario didn't set`,
  ]);
});
