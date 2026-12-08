import { expect, it } from "vitest";
import { caseFacts, feedingInputs, graphInputId, resolveCase, sentFactProblems } from "./lib.mjs";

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
  { kind: "null", period: null },
  { kind: "pre-1900", period: "1899-12" },
  { kind: "post-2199", period: "2200-01" },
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

const composeId = "us:example#example_fact";
const caseWith = (input) => resolveCase([{ name: "example", input }], "example");

it.each([
  ["both feed the rule", [composeId, directId]],
  ["one is only listed", [directId]],
])("rejects a graph that lists file#x and file#input.x as two inputs (%s)", (_case, inputDeps) => {
  const bothSpellings = {
    rules: [{ legalId: ruleId, inputDeps }],
    inputs: [{ legalId: composeId, name: "compose_fact" }, { legalId: directId, name: "example_fact" }],
  };
  expect(() => feedingInputs(bothSpellings, ruleId)).toThrow(`graph lists ${composeId} and ${directId} as two inputs`);
});

it("never maps a rule ID onto the input that shares its local symbol", () => {
  const ruleFactId = composeId;
  const ruleAndInput = {
    rules: [
      { legalId: ruleId, inputDeps: [directId], ruleDeps: [ruleFactId] },
      { legalId: ruleFactId, name: "example_fact" },
    ],
    inputs: [{ legalId: directId, name: "example_fact" }],
  };
  const feeding = feedingInputs(ruleAndInput, ruleId);
  expect(graphInputId(ruleFactId, feeding)).toBeUndefined();
  expect(() => caseFacts(caseWith({ [ruleFactId]: true }), feeding))
    .toThrow(`qualified case input ${ruleFactId} does not match feeding input ${directId}`);
  expect(sentFactProblems(new Map([[directId, true]]), { [ruleFactId]: true }, [ruleFactId], feeding)).toEqual([
    `${ruleFactId}: the run sent a fact that does not identify a feeding input`,
    `"${ruleFactId}": the engine applied a fact that does not identify a feeding input`,
    "example_fact: the field shows true, but the run didn't send it",
  ]);
});

it("does not resolve a nested input.input. key on a package graph", () => {
  const feeding = feedingInputs(graph, ruleId);
  const nestedKey = "us:example#input.input.example_fact";
  expect(graphInputId(nestedKey, feeding)).toBeUndefined();
  expect(sentFactProblems(new Map([[directId, true]]), { [nestedKey]: true }, [nestedKey], feeding)).toEqual([
    `${nestedKey}: the run sent a fact that does not identify a feeding input`,
    `"${nestedKey}": the engine applied a fact that does not identify a feeding input`,
    "example_fact: the field shows true, but the run didn't send it",
  ]);
});

it("resolves a file#name key to the package input file#input.name", () => {
  const feeding = feedingInputs(graph, ruleId);
  expect(graphInputId(composeId, feeding)).toBe(directId);
  expect(caseFacts(caseWith({ [composeId]: true }), feeding)).toEqual({ facts: { example_fact: true }, dropped: [] });
  expect(sentFactProblems(new Map([[directId, true]]), { [composeId]: true }, [composeId], feeding)).toEqual([]);
});

it.each([
  "us:example#input.input.example_fact",
  "us:example#INPUT.example_fact",
  "us:example#",
  "us:example#input.example_fact#",
  "us:example#input.example_fact#extra_fact",
  "us:example#input.",
  "us:example#Input.example_fact",
  "us:example#9example_fact",
  "us:example#input.example-fact",
])("refuses the malformed companion key %s in the open rule's module", (key) => {
  const feeding = feedingInputs(graph, ruleId);
  expect(() => caseFacts(caseWith({ [directId]: true, [key]: true }), feeding))
    .toThrow(`qualified case input ${key} is in us:example, the open rule's module, but does not identify a feeding input`);
});

it("drops well-formed companion keys in the open rule's module that feed only sibling rules", () => {
  const feeding = feedingInputs(graph, ruleId);
  const siblings = ["us:example#input.sibling_fact", "us:example#sibling_fact", "us:example#input", "us:example#_sibling_fact"];
  const input = { [directId]: true, ...Object.fromEntries(siblings.map((key) => [key, true])) };
  expect(caseFacts(caseWith(input), feeding)).toEqual({ facts: { example_fact: true }, dropped: siblings });
});

// A companion case can set every input of its module. In this chain,
// upstream_rule reads one input, middle_rule adds a second, and
// downstream_rule adds the other two.
const upstreamRuleId = "us:example#upstream_rule";
const middleRuleId = "us:example#middle_rule";
const downstreamRuleId = "us:example#downstream_rule";
const chainNames = ["upstream_fact", "middle_fact", "downstream_fact", "extra_fact"];
const chainKeys = chainNames.map((name) => `us:example#input.${name}`);
const chainGraph = (spell) => {
  const [upstreamFact, middleFact, ...downstreamFacts] = chainNames.map(spell);
  return {
    rules: [
      { legalId: upstreamRuleId, name: "upstream_rule", inputDeps: [upstreamFact] },
      { legalId: middleRuleId, name: "middle_rule", inputDeps: [middleFact], ruleDeps: [upstreamRuleId] },
      { legalId: downstreamRuleId, name: "downstream_rule", inputDeps: downstreamFacts, ruleDeps: [middleRuleId] },
    ],
    inputs: chainNames.map((name) => ({ legalId: spell(name), name })),
  };
};

it.each([
  ["package", (name) => `us:example#input.${name}`],
  ["compose", (name) => `us:example#${name}`],
])("uses a case that sets every module input for the upstream and downstream rules (%s graph)", (_format, spell) => {
  const chain = chainGraph(spell);
  const everyInput = caseWith(Object.fromEntries(chainKeys.map((key) => [key, true])));
  expect(caseFacts(everyInput, feedingInputs(chain, upstreamRuleId))).toEqual({
    facts: { upstream_fact: true }, dropped: chainKeys.slice(1),
  });
  expect(caseFacts(everyInput, feedingInputs(chain, downstreamRuleId))).toEqual({
    facts: { upstream_fact: true, middle_fact: true, downstream_fact: true, extra_fact: true }, dropped: [],
  });
});

it.each([
  ["listed in the graph", middleRuleId, chainGraph((name) => `us:example#input.${name}`)],
  ["listed in the graph", downstreamRuleId, chainGraph((name) => `us:example#input.${name}`)],
  ["outside the narrowed graph", middleRuleId, { rules: [chainGraph((name) => `us:example#input.${name}`).rules[0]] }],
])("drops a sibling rule's ID used as a companion input key (%s, %s)", (_where, key, chain) => {
  const feeding = feedingInputs(chain, upstreamRuleId);
  const [upstreamFact] = chainKeys;
  expect(graphInputId(key, feeding)).toBeUndefined();
  expect(caseFacts(caseWith({ [upstreamFact]: true, [key]: true }), feeding)).toEqual({
    facts: { upstream_fact: true }, dropped: [key],
  });
  // A dropped key sets nothing, and a run that sends it still fails.
  expect(sentFactProblems(new Map([[upstreamFact, true]]), { [upstreamFact]: true, [key]: true }, [upstreamFact, key], feeding)).toEqual([
    `${key}: the run sent a fact that does not identify a feeding input`,
    `"${key}": the engine applied a fact that does not identify a feeding input`,
  ]);
});

it("still drops bare keys and keys from modules outside the open rule's", () => {
  const feeding = feedingInputs(graph, ruleId);
  const unrelated = ["us:unlisted#input.unlisted_fact", "us:unlisted#input.input.unlisted_fact", "us:unlisted#", "unrelated_input", unusedId];
  const input = { [directId]: true, ...Object.fromEntries(unrelated.map((key) => [key, true])) };
  expect(caseFacts(caseWith(input), feeding)).toEqual({ facts: { example_fact: true }, dropped: unrelated });
});

it("takes the alternate spelling only from a feeding map that lists the graph's rule IDs", () => {
  const { byId, byName } = feedingInputs(graph, ruleId);
  expect(graphInputId(directId, { byId, byName })).toBe(directId);
  expect(graphInputId(composeId, { byId, byName })).toBeUndefined();
});
