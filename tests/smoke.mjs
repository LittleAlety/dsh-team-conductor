/**
 * Smoke suite for dsh-team-conductor.
 *
 * It cannot import the harness (profile plugins live outside app.asar), so the
 * suite fakes the cordis context and every host service the plugin reaches,
 * then asserts:
 *
 *   1. the module loads and exports the cordis plugin surface;
 *   2. every authored tool schema stays inside the JSON-Schema subset that
 *      `tools.register()` enforces (mirrored from @deepseek-ai/dsh-tools);
 *   3. each tool definition satisfies the registry contract (name/description/
 *      parameters/output{schema,render}/execute);
 *   4. the settlement guard suppresses a second notice for one Activation;
 *   5. every action of team_member_edit, both capacity paths, both delivery
 *      channels, the overview measurements and the notice ledger behave.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "dsh-team-conductor-"));
process.env.DSH_HOME = HOME;

const mod = await import("../lib/index.js");
const T = mod.__test;

const checks = [];
function check(name, body) {
  return Promise.resolve()
    .then(body)
    .then(() => {
      checks.push({ name, ok: true });
    })
    .catch((error) => {
      checks.push({ name, ok: false, error: String(error?.message ?? error) });
    });
}

// ---------------------------------------------------------------------------
// schema-subset mirror of @deepseek-ai/dsh-tools
// ---------------------------------------------------------------------------

const CONSTRAINT_KEYWORDS = new Set(["type", "oneOf", "properties", "required", "additionalProperties", "items", "enum", "const"]);
const ANNOTATION_KEYWORDS = new Set(["description", "title", "default", "examples"]);
const SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

/** Collect every violation of the enforced subset, mirroring the harness rules. */
function subsetViolations(schema, path = "schema", seen = new Set()) {
  const problems = [];
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return [`${path} must be a schema object`];
  if (seen.has(schema)) return [`${path} is circular`];
  seen.add(schema);
  for (const key of Object.keys(schema)) {
    if (CONSTRAINT_KEYWORDS.has(key) || ANNOTATION_KEYWORDS.has(key)) continue;
    problems.push(`${path}.${key} is not a supported keyword`);
  }
  const hasType = Object.hasOwn(schema, "type");
  const hasOneOf = Object.hasOwn(schema, "oneOf");
  if (hasType && hasOneOf) return [...problems, `${path} cannot declare both type and oneOf`];
  if (!hasType && !hasOneOf) return [...problems, `${path} must declare type or oneOf`];
  if (hasType) {
    if (typeof schema.type !== "string" || !SCHEMA_TYPES.has(schema.type)) problems.push(`${path}.type is not a supported type`);
    for (const [key, owner] of [
      ["properties", "object"],
      ["required", "object"],
      ["additionalProperties", "object"],
      ["items", "array"],
      ["enum", "scalar"],
      ["const", "scalar"]
    ]) {
      if (!Object.hasOwn(schema, key)) continue;
      if (owner === "scalar" && ["object", "array"].includes(schema.type)) problems.push(`${path}.${key} is not supported on type "${schema.type}"`);
      else if (owner !== "scalar" && owner !== schema.type) problems.push(`${path}.${key} is not supported on type "${schema.type}"`);
    }
    if (Object.hasOwn(schema, "additionalProperties") && typeof schema.additionalProperties !== "boolean") problems.push(`${path}.additionalProperties must be a boolean`);
    if (Object.hasOwn(schema, "properties")) {
      for (const [key, child] of Object.entries(schema.properties)) problems.push(...subsetViolations(child, `${path}.properties.${key}`, seen));
    }
    if (Object.hasOwn(schema, "items")) problems.push(...subsetViolations(schema.items, `${path}.items`, seen));
    if (Object.hasOwn(schema, "required")) {
      if (!Array.isArray(schema.required) || schema.required.some((entry) => typeof entry !== "string")) problems.push(`${path}.required must be an array of strings`);
    }
    if (Object.hasOwn(schema, "enum") && (!Array.isArray(schema.enum) || schema.enum.length === 0)) problems.push(`${path}.enum must be a non-empty array`);
  }
  if (hasOneOf) {
    if (!Array.isArray(schema.oneOf) || schema.oneOf.length < 2) problems.push(`${path}.oneOf must be an array of at least two schemas`);
    else for (const sibling of ["properties", "required", "additionalProperties", "items", "enum", "const"]) {
      if (Object.hasOwn(schema, sibling)) problems.push(`${path}.${sibling} is not supported beside oneOf`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// fake host
// ---------------------------------------------------------------------------

function makeSession(id, parent, events = []) {
  return {
    id,
    header: { version: 4, id, createdAt: Date.now(), cwd: process.cwd(), parentSession: parent },
    events,
    seq: events.length,
    eventAt: (index) => events[index],
    requestHeader: () => ({ config: { provider: "workbuddy-global", model: "deepseek-v4.1-flash" } })
  };
}

function userMessage(source, text) {
  return { type: "user/message", seq: undefined, data: { content: [{ type: "text", text }], source } };
}

const settlementSource = (child, summary) => ({ kind: "subagent-settled", form: "notice", summary, senderSessionId: child });

function makeAgent(id, { parent, status = "idle" } = {}) {
  const registered = new Map();
  const sections = [];
  return {
    id,
    status,
    options: { provider: "workbuddy-global", model: "deepseek-v4.1-flash" },
    session: makeSession(id, parent),
    ctx: {
      tools: {
        register: (definition) => {
          registered.set(definition.name, definition);
          return () => registered.delete(definition.name);
        }
      },
      systemPrompt: {
        section: (section) => {
          sections.push(section);
          return () => {};
        }
      }
    },
    __registered: registered,
    __sections: sections
  };
}

const leadEvents = [
  userMessage(settlementSource("child-a", "Background subagent child-a finished"), "closing A"),
  userMessage(settlementSource("child-a", "Background subagent child-a finished"), "closing A"),
  userMessage(settlementSource("child-b", "Background subagent child-b finished"), "closing B")
];
leadEvents.forEach((event, index) => {
  event.seq = index;
});

const lead = makeAgent("lead-1");
lead.session = makeSession("lead-1", undefined, leadEvents);
const reviewer = makeAgent("rev-1", { parent: "lead-1" });
const spawnedChild = makeAgent("child-z", { parent: "lead-1" });

const rows = [
  { id: "lead-1", name: "lead", role: "lead", status: "inactive", diagnostics: [] },
  {
    id: "rev-1",
    name: "reviewer",
    role: "teammate",
    status: "inactive",
    description: "reviews diffs",
    provider: "spawn",
    context: "fresh",
    model: "deepseek-v4.1-flash",
    diagnostics: []
  }
];

const calls = { sent: [], stopped: [], interrupted: [], notified: [], compacted: 0, childMessages: [], spawned: [], sealed: [], taskUpdates: [] };
const routes = new Map();
const listeners = [];
const effects = [];

/** Upstream roster records, as the journal replay would hold them. */
const journalMembers = [{ id: "rev-1", name: "reviewer", description: "reviews diffs", provider: "spawn", context: "fresh", phase: "active" }];
const journal = {
  async transact(_rootId, operation) {
    return await operation();
  },
  async appendAndFlush(_root, type, data) {
    calls.sealed.push({ type, data });
    const index = journalMembers.findIndex((member) => member.id === data.member.id);
    if (index >= 0) journalMembers[index] = data.member;
    else journalMembers.push(data.member);
  },
  state() {
    return { members: journalMembers };
  }
};

const teamService = {
  roster: {
    maxMembers: 8,
    stopTeammates: async (_root, ids) => {
      calls.stopped.push(ids);
    }
  },
  config: { maxMembers: 8 },
  journal,
  tryMembership(agent) {
    if (agent === lead) return { root: lead, id: "lead-1", role: "lead", name: "lead" };
    if (agent === reviewer) return { root: lead, id: "rev-1", role: "teammate", name: "reviewer" };
    if (agent?.id === "late-1") return { root: lead, id: "late-1", role: "teammate", name: "late" };
    return undefined;
  },
  listMembers() {
    return rows;
  },
  async sendMessage(_caller, request) {
    calls.sent.push(request);
    return { messageId: "team-msg-1", status: "accepted" };
  },
  interrupt(_caller, target) {
    calls.interrupted.push(target);
    return { previousStatus: "inactive" };
  },
  getTask(_caller, id) {
    return { id, revision: 3, subject: "next shared task", status: "pending", description: "", blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [] };
  },
  async updateTask(_caller, request) {
    calls.taskUpdates.push(request);
    return { id: request.taskId, revision: request.expectedRevision + 1, ownerName: request.owner, status: "pending", subject: "next shared task", description: "", blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [] };
  },
  async spawnTeammate(_caller, request) {
    calls.spawned.push(request);
    const teammates = rows.filter((row) => row.role === "teammate").length;
    if (teammates >= teamService.roster.maxMembers) throw new Error(`Team member limit ${teamService.roster.maxMembers} reached`);
    const id = `new-${calls.spawned.length}`;
    const row = { id, name: request.name, role: "teammate", status: "inactive", description: request.description, provider: request.provider, context: request.context, diagnostics: [] };
    rows.push(row);
    journalMembers.push({ id, name: request.name, description: request.description, provider: request.provider, context: request.context, phase: "active" });
    return { member: row };
  }
};

/**
 * A stand-in for the real `subagents` service shape, bound *after* apply() on
 * purpose: `notifySettlement` lives on the activation registry
 * (`subagents.continuations.activations`), never on the service itself — the
 * mistake that made an earlier revision silently no-op on a real kernel.
 *
 * It is wrapped in a Proxy to mimic cordis: `Object.defineProperty` lands on
 * the target, while reading a function-valued property back through the Proxy
 * must not be trusted for reference equality.
 */
const activationsRegistry = {
  settled: [],
  notifySettlement(activation) {
    this.settled.push(activation);
    calls.notified.push(activation);
  }
};
const subagentsService = new Proxy({
  continuations: { activations: activationsRegistry },
  async sendMessage(_caller, childId, _content) {
    calls.childMessages.push(childId);
    return "child-msg-1";
  }
}, {});

const services = {
  agents: {
    list: () => [lead, reviewer, spawnedChild],
    get: (id) => [lead, reviewer, spawnedChild].find((agent) => agent.id === id)
  },
  agentTeams: teamService,
  tokenMeter: { measure: () => ({ totalTokens: 150000 }) },
  llm: { resolveModelInfo: async () => ({ context: { contextWindow: 200000 } }) },
  sessions: { get: () => undefined, prepare: () => { throw new Error("detached replay not exercised"); } },
  sessionPersistence: { open: async () => { throw new Error("persistence not exercised"); } },
  compaction: {
    compactNow: async () => {
      calls.compacted += 1;
      return { ok: true };
    }
  },
  webServer: {
    register: (route) => {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    }
  }
};

const ctx = {
  get: (serviceName) => services[serviceName],
  on: (event, callback) => {
    listeners.push({ event, callback });
    return () => {};
  },
  effect: (factory) => {
    const disposer = factory();
    effects.push(disposer);
    return () => {};
  },
  logger: { info: () => {}, warn: () => {}, error: () => {} }
};

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

// This whole fixture exercises the kernel roster path, so it must say so: as of
// v1.0 the plugin's default engine is `session`.
mod.apply(ctx, { delegationEngine: "kernel" });

const tool = (agent, toolName) => {
  const definition = agent.__registered.get(toolName);
  assert.ok(definition, `${toolName} was not registered on ${agent.id}`);
  return definition;
};

const runTool = async (agent, toolName, args) => {
  const value = await tool(agent, toolName).execute(args, { agent });
  return JSON.parse(value.text);
};

/** Read the plugin's own status route the way the GUI/host would. */
const callStatus = () => new Promise((resolveBody) => {
  const route = routes.get(T.STATUS_ROUTE);
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(key, value) {
      this.headers[key] = value;
    },
    end(payload) {
      resolveBody({ statusCode: this.statusCode, headers: this.headers, payload: JSON.parse(payload) });
    }
  };
  route.handler({ method: "GET", headers: {} }, res);
});

// 1. plugin surface
await check("exports the cordis plugin surface", () => {
  assert.equal(mod.name, "team-conductor");
  // Only `agents` is required: everything is registered through the per-agent
  // scope, and requiring `tools`/`systemPrompt` silently parked the whole plugin
  // in a composition that publishes them elsewhere (a headless profile composed
  // the entity but never ran apply).
  assert.deepEqual(mod.inject, ["agents"]);
  assert.equal(typeof mod.apply, "function");
});

// 2. schema subset, 3. registry contract
await check("every authored schema stays inside the enforced subset", () => {
  const tools = T.buildTools(ctx, { dedupeSettlementNotices: true, maxOverviewNotices: 10 }, { stats: { suppressedNotices: 0 } });
  assert.equal(tools.length, 9);
  for (const definition of tools) {
    const problems = [...subsetViolations(definition.parameters, `${definition.name}.parameters`), ...subsetViolations(T.TEXT_OUTPUT_SCHEMA, `${definition.name}.output`)];
    assert.deepEqual(problems, [], `${definition.name}: ${problems.join("; ")}`);
  }
});

await check("every tool satisfies the registry contract", () => {
  for (const agent of [lead, reviewer]) {
    assert.deepEqual([...agent.__registered.keys()].sort(), ["team_capacity_set", "team_member_add", "team_member_delete", "team_member_edit", "team_message", "team_overview", "team_task_add", "team_task_list", "team_task_update"]);
    for (const definition of agent.__registered.values()) {
      assert.equal(typeof definition.description, "string");
      assert.ok(definition.description.length > 40, `${definition.name} needs a real description`);
      assert.equal(typeof definition.output.render, "function");
      assert.equal(definition.output.schema, T.TEXT_OUTPUT_SCHEMA);
      assert.equal(typeof definition.execute, "function");
      const rendered = definition.output.render({}, { text: "x" });
      assert.deepEqual(rendered, [{ type: "text", text: "x" }]);
    }
  }
  assert.equal(lead.__sections.length, 1);
  assert.equal(lead.__sections[0].name, T.SECTION_NAME);
  assert.equal(lead.__sections[0].order, T.SECTION_ORDER);
});

// 4. settlement guard — the service binds AFTER apply() in the shipped profile
await check("the settlement guard is re-driven when the service binds late", async () => {
  const before = await callStatus();
  assert.equal(before.payload.settlementGuard, "pending", "an apply-time miss must stay pending, not fail forever");
  services.subagents = subagentsService;
  for (const listener of listeners.filter((entry) => entry.event === "internal/service")) listener.callback("subagents", services.subagents);
  const after = await callStatus();
  assert.equal(after.payload.settlementGuard, "active", "the internal/service hook must install the guard");
  assert.equal(after.payload.settlementGuardScope, "subagents.continuations.activations");
  const activation = { childId: "child-a" };
  activationsRegistry.notifySettlement(activation, { stopReason: "completed" });
  activationsRegistry.notifySettlement(activation, { stopReason: "completed" });
  activationsRegistry.notifySettlement({ childId: "child-b" }, { stopReason: "completed" });
  assert.equal(calls.notified.length, 2, "the duplicate for one activation must be dropped");
  assert.equal(calls.notified[0].childId, "child-a");
  assert.equal(calls.notified[1].childId, "child-b");
});

await check("DSH 0.2.2 exposes the settlement seam as subagents.manager", async () => {
  // The activation registry is gone in 0.2.2; `notifySettlement` now lives on the
  // SubagentManager the runtime holds. Without this third path the guard sat on
  // "pending" forever after the upgrade.
  const delivered = [];
  const manager = {
    notifySettlement(activation, terminal) {
      delivered.push({ childId: activation?.childId, terminal });
    }
  };
  const services022 = {
    agents: services.agents,
    tools: services.tools,
    systemPrompt: services.systemPrompt,
    subagents: { manager, sendMessage: () => "m" },
    agentTeams: undefined
  };
  const ctx022 = {
    get: (name) => services022[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info: () => {}, warn: () => {} }
  };
  const state = { options: { dedupeSettlementNotices: true }, stats: { suppressedNotices: 0 } };
  assert.equal(T.ensureGuard(ctx022, state), "active", "the manager path must count as a usable seam");
  assert.equal(state.guard?.scope, "subagents.manager");
  const activation022 = { childId: "c1" };
  manager.notifySettlement(activation022, { stopReason: "completed" });
  manager.notifySettlement(activation022, { stopReason: "completed" });
  manager.notifySettlement({ childId: "c2" }, { stopReason: "completed" });
  assert.equal(delivered.length, 2, "only the duplicate for one activation is dropped");
  assert.equal(delivered[0].childId, "c1");
  assert.equal(delivered[1].childId, "c2");
});

await check("the guard wraps the activation registry, not the service object", async () => {  // The trap: a service-level method of the same name must stay untouched.
  assert.equal(subagentsService.notifySettlement, undefined, "the service must not grow a notifySettlement of its own");
  assert.equal(T.isOurWrapper(activationsRegistry.notifySettlement), true, "the registry method must be ours");
  // Idempotent: re-driving must not stack another layer.
  const state = { options: { dedupeSettlementNotices: true }, stats: { suppressedNotices: 0 } };
  assert.equal(T.ensureGuard(ctx, state), "active");
  assert.equal(T.isOurWrapper(activationsRegistry.notifySettlement), true);
  assert.equal(String(activationsRegistry.notifySettlement.name), "notifySettlementOnce");
});

await check("a Proxy readback cannot produce a false failure", () => {
  // Mimic cordis: the Proxy re-wraps function values on get, so `!==` would lie.
  const target = { ping() { return "pong"; } };
  const proxy = new Proxy(target, {
    get(object, key) {
      const value = Reflect.get(object, key);
      return typeof value === "function" ? new Proxy(value, {}) : value;
    }
  });
  const wrapped = T.wrapMethodOnce(target, "ping", (original) => function pingOnce() { return `${original()}+guarded`; });
  assert.ok(wrapped, "wrapMethodOnce must report success from the descriptor, not a Proxy readback");
  assert.equal(target.ping(), "pong+guarded");
  assert.equal(proxy.ping() !== target.ping, true, "the Proxy readback really does differ, which is why it must not be the success test");
  const again = T.wrapMethodOnce(target, "ping", () => { throw new Error("must not re-wrap"); });
  assert.equal(again.alreadyInstalled, true, "a second attempt must be a no-op, not another layer");
});

await check("the guard tolerates a non-object activation and a missing method", () => {
  activationsRegistry.notifySettlement(null, { stopReason: "completed" });
  activationsRegistry.notifySettlement(undefined, { stopReason: "completed" });
  assert.equal(calls.notified.length, 4, "null/undefined activations must pass through untouched");
});

// 5. overview
await check("team_overview reports roster, pressure, capacity and the notice ledger", async () => {
  const payload = await runTool(lead, "team_overview", {});
  assert.equal(payload.team.capacity.used, 1);
  assert.equal(payload.team.capacity.max, 8);
  assert.equal(payload.team.capacity.free, 7);
  assert.equal(payload.team.capacity.full, false);
  assert.equal(payload.members.length, 2);
  const member = payload.members.find((entry) => entry.role === "teammate");
  assert.equal(member.target, "reviewer");
  assert.equal(member.contextPressure.known, true);
  assert.equal(member.contextPressure.tokens, 150000);
  assert.equal(member.contextPressure.contextWindow, 200000);
  assert.equal(member.contextPressure.level, "near_saturated");
  assert.equal(member.contextPressure.ratio, 0.75);
  assert.equal(payload.settlements.total, 3);
  assert.equal(payload.settlements.unique, 2);
  assert.equal(payload.settlements.repeats.length, 1);
  assert.equal(payload.settlements.repeats[0].count, 2);
  assert.deepEqual(payload.settlements.repeats[0].seqs, [0, 1]);
  assert.ok(payload.diagnostics.some((note) => note.includes("near_saturated")));
  assert.equal(payload.children.length, 1);
  assert.equal(payload.children[0].id, "child-z");
});

await check("team_overview can omit the settlement ledger", async () => {
  const payload = await runTool(lead, "team_overview", { include_settlements: false, include_children: false });
  assert.equal(payload.settlements, undefined);
  assert.equal(payload.children, undefined);
});

// 6. member editing
await check("team_member_edit sets alias, description, priority, tags and budget", async () => {
  const alias = await runTool(lead, "team_member_edit", { target: "reviewer", action: "alias", value: "rev" });
  assert.equal(alias.record.alias, "rev");
  const described = await runTool(lead, "team_member_edit", { target: "reviewer", action: "describe", value: "owns the diff review" });
  assert.equal(described.record.description, "owns the diff review");
  const prioritized = await runTool(lead, "team_member_edit", { target: "reviewer", action: "priority", priority: 5 });
  assert.equal(prioritized.record.priority, 5);
  const tagged = await runTool(lead, "team_member_edit", { target: "reviewer", action: "tags", tags: ["review", "diff"] });
  assert.deepEqual(tagged.record.tags, ["review", "diff"]);
  const budgeted = await runTool(lead, "team_member_edit", { target: "reviewer", action: "budget", token_budget: 100000 });
  assert.equal(budgeted.record.tokenBudget, 100000);
  const cleared = await runTool(lead, "team_member_edit", { target: "reviewer", action: "budget", token_budget: 0 });
  assert.equal(cleared.record.tokenBudget, undefined);

  const stored = T.readStore("lead-1");
  assert.equal(stored.members.reviewer.alias, "rev");
});

await check("a member budget overrides the model window for saturation", async () => {
  await runTool(lead, "team_member_edit", { target: "reviewer", action: "budget", token_budget: 160000 });
  const payload = await runTool(lead, "team_overview", {});
  const member = payload.members.find((entry) => entry.role === "teammate");
  assert.equal(member.contextPressure.tokenBudget, 160000);
  assert.equal(member.contextPressure.level, "over");
  assert.equal(member.contextPressure.remaining, 10000);
  await runTool(lead, "team_member_edit", { target: "reviewer", action: "budget", token_budget: 0 });
});

await check("a budget above the window cannot mask window pressure", async () => {
  await runTool(lead, "team_member_edit", { target: "reviewer", action: "budget", token_budget: 400000 });
  const payload = await runTool(lead, "team_overview", {});
  const member = payload.members.find((entry) => entry.role === "teammate");
  assert.equal(member.contextPressure.level, "near_saturated", "the effective budget must stay min(window, budget)");
  await runTool(lead, "team_member_edit", { target: "reviewer", action: "budget", token_budget: 0 });
});

await check("team_member_edit re-briefs over the team channel", async () => {
  const before = calls.sent.length;
  const payload = await runTool(lead, "team_member_edit", { target: "reviewer", action: "rebrief", message: "fresh brief" });
  assert.equal(calls.sent.length, before + 1);
  assert.equal(calls.sent.at(-1).target, "reviewer");
  assert.equal(calls.sent.at(-1).content[0].text, "fresh brief");
  assert.ok(payload.effects.some((effect) => effect.includes("team channel")));
});

await check("team_member_edit compacts a live member", async () => {
  const payload = await runTool(lead, "team_member_edit", { target: "reviewer", action: "compact" });
  assert.equal(calls.compacted, 1);
  assert.deepEqual(payload.warnings, []);
  assert.ok(payload.effects.some((effect) => effect.includes("compaction applied")));
});

await check("team_member_edit interrupts and retires", async () => {
  reviewer.status = "running";
  const retired = await runTool(lead, "team_member_edit", { target: "reviewer", action: "retire" });
  reviewer.status = "idle";
  assert.deepEqual(calls.interrupted, ["reviewer"]);
  assert.deepEqual(calls.stopped, [["rev-1"]]);
  assert.equal(retired.record.retired, true);
  const restored = await runTool(lead, "team_member_edit", { target: "rev", action: "restore" });
  assert.equal(restored.record.retired, false);
});

await check("team_member_edit rejects bad arguments", async () => {
  await assert.rejects(() => runTool(lead, "team_member_edit", { target: "reviewer", action: "alias" }), /value is required|value must be/);
  await assert.rejects(() => runTool(lead, "team_member_edit", { target: "reviewer", action: "nope" }), /must be one of/);
  await assert.rejects(() => runTool(lead, "team_member_edit", { target: "ghost", action: "alias", value: "g" }), /not a teammate name/);
});

// 7. capacity
await check("team_capacity_set raises the member ceiling", async () => {
  const payload = await runTool(lead, "team_capacity_set", { max_members: 24, reason: "six-issue plugin work" });
  assert.equal(payload.before, 8);
  assert.equal(payload.after, 24);
  assert.equal(payload.used, 1);
  assert.equal(payload.free, 23);
  assert.equal(teamService.roster.maxMembers, 24);
  assert.equal(T.readStore("lead-1").capacity.observedMax, 24);
  await runTool(lead, "team_capacity_set", { max_members: 8 });
});

await check("team_capacity_set refuses to strand existing members", async () => {
  await assert.rejects(() => runTool(lead, "team_capacity_set", { max_members: 0 }), />= 1/);
});

await check("team_capacity_set is Lead-only", async () => {
  await assert.rejects(() => tool(reviewer, "team_capacity_set").execute({ max_members: 12 }, { agent: reviewer }), /Lead-only/);
});

// 8. delivery channels
await check("team_message reaches a teammate by alias", async () => {
  const before = calls.sent.length;
  const payload = await runTool(lead, "team_message", { target: "rev", message: "ping" });
  assert.equal(calls.sent.length, before + 1);
  assert.equal(payload.target.kind, "teammate");
  assert.equal(payload.target.coreName, "reviewer");
  assert.equal(payload.delivery.channel, "team");
  assert.equal(payload.delivery.messageId, "team-msg-1");
});

await check("team_message steers a non-roster subagent by child session id", async () => {
  const childId = "abcdef01-2345-6789-abcd-ef0123456789";
  const payload = await runTool(lead, "team_message", { target: childId, message: "keep going" });
  assert.deepEqual(calls.childMessages, [childId]);
  assert.equal(payload.target.kind, "child");
  assert.equal(payload.delivery.channel, "subagent");
});

await check("team_message refuses a self-send and unknown names", async () => {
  await assert.rejects(() => runTool(lead, "team_message", { target: "lead", message: "hi me" }), /cannot send a message to itself/);
  await assert.rejects(() => runTool(lead, "team_message", { target: "nobody", message: "hi" }), /not a teammate name/);
});

// 9. add / delete
await check("team_member_add creates a member and records orchestration metadata", async () => {
  const payload = await runTool(lead, "team_member_add", { name: "scribe", description: "writes the docs", brief: "write the README", alias: "scribe-alias", priority: 3, tags: ["docs"] });
  assert.equal(payload.member.target, "scribe");
  assert.equal(calls.spawned.at(-1).name, "scribe");
  assert.equal(calls.spawned.at(-1).provider, "spawn");
  assert.equal(calls.spawned.at(-1).context, "fresh");
  assert.equal(payload.record.alias, "scribe-alias");
  assert.equal(payload.record.priority, 3);
  assert.deepEqual(payload.record.tags, ["docs"]);
  const addressed = await runTool(lead, "team_message", { target: "scribe-alias", message: "go" });
  assert.equal(addressed.target.coreName, "scribe");
});

await check("team_member_add raises the ceiling instead of failing when the Team is full", async () => {
  teamService.roster.maxMembers = 2;
  const payload = await runTool(lead, "team_member_add", { name: "temp", description: "bounded work", brief: "do exactly one thing" });
  assert.ok(payload.effects.some((effect) => effect.includes("member ceiling raised 2 → 3")), JSON.stringify(payload.effects));
  assert.equal(teamService.roster.maxMembers, 3);
  assert.equal(payload.member.target, "temp");
});

await check("team_member_add can refuse to auto-raise", async () => {
  await assert.rejects(
    () => runTool(lead, "team_member_add", { name: "nope", description: "x", brief: "y", auto_capacity: false }),
    /the Team is full/
  );
});

await check("team_member_add is Lead-only and validates its arguments", async () => {
  await assert.rejects(() => tool(reviewer, "team_member_add").execute({ name: "x", description: "y", brief: "z" }, { agent: reviewer }), /Lead-only/);
  await assert.rejects(() => runTool(lead, "team_member_add", { name: "x", description: "y" }), /brief must be a non-empty string/);
});

await check("team_member_delete tombstones, refuses illegal upstream rewrites and frees a slot", async () => {
  const before = teamService.roster.maxMembers;
  const sealedBefore = calls.sealed.length;
  const payload = await runTool(lead, "team_member_delete", { target: "temp", reason: "bounded work finished" });
  assert.equal(payload.deleted.seal, "immutable-active", "an active roster record can never be rewritten");
  assert.equal(payload.deleted.upstreamRecordRemoved, false);
  assert.equal(calls.sealed.length, sealedBefore, "no illegal team/member append may even be attempted");
  assert.equal(teamService.roster.maxMembers, before + 1);
  const stored = T.readStore("lead-1").members.temp;
  assert.equal(stored.deleted, true);
  assert.equal(stored.deleteReason, "bounded work finished");
  assert.ok(payload.effects.some((effect) => effect.includes("forbids rewriting")), JSON.stringify(payload.effects));
  assert.ok(payload.note.includes("conductor-level"), payload.note);
});

await check("a deleted member is unaddressable and irreversible", async () => {
  await assert.rejects(() => runTool(lead, "team_message", { target: "temp", message: "again" }), /was deleted/);
  await assert.rejects(() => runTool(lead, "team_member_edit", { target: "temp", action: "restore" }), /was deleted/);
  await assert.rejects(() => runTool(lead, "team_member_delete", { target: "temp" }), /was deleted/);
});

await check("team_member_delete is Lead-only and needs a roster member", async () => {
  await assert.rejects(() => tool(reviewer, "team_member_delete").execute({ target: "reviewer" }, { agent: reviewer }), /Lead-only/);
  const childId = "abcdef01-2345-6789-abcd-ef0123456789";
  await assert.rejects(() => runTool(lead, "team_member_delete", { target: childId }), /applies to a roster teammate/);
});

await check("deleting a provisioning member seals it on the one legal terminal edge", async () => {
  const scribe = journalMembers.find((member) => member.name === "scribe");
  assert.ok(scribe, "scribe must be a roster record by now");
  scribe.phase = "provisioning";
  const sealedBefore = calls.sealed.length;
  const payload = await runTool(lead, "team_member_delete", { target: "scribe", seal_kernel: true, auto_capacity: false });
  assert.equal(payload.deleted.seal, "sealed-provisioning");
  assert.equal(calls.sealed.length, sealedBefore + 1, "provisioning -> failed is the one legal terminal edge");
  assert.equal(calls.sealed.at(-1).data.member.phase, "failed");
  assert.equal(calls.sealed.at(-1).data.member.error, "deleted by dsh-team-conductor");
  assert.equal(payload.capacity, null, "auto_capacity: false must not touch the ceiling");
});

await check("the delete guard refuses messages to a deleted member from any caller", async () => {
  const blockedBefore = (await callStatus()).payload.blockedDeletedSends;
  await assert.rejects(
    () => teamService.sendMessage(lead, { target: "temp", content: [{ type: "text", text: "hi" }] }),
    /was deleted/
  );
  const after = await callStatus();
  assert.equal(after.payload.blockedDeletedSends, blockedBefore + 1);
  assert.equal(after.payload.deleteGuard, "active");
});

await check("team_member_edit renames in the orchestration layer and keeps old names addressable", async () => {
  const renamed = await runTool(lead, "team_member_edit", { target: "reviewer", action: "rename", value: "diff-reviewer" });
  assert.equal(renamed.record.alias, "diff-reviewer");
  assert.ok(renamed.record.formerNames.includes("rev"), JSON.stringify(renamed.record.formerNames));
  const byNew = await runTool(lead, "team_message", { target: "diff-reviewer", message: "hi" });
  assert.equal(byNew.target.coreName, "reviewer");
  const byOld = await runTool(lead, "team_message", { target: "rev", message: "hi again" });
  assert.equal(byOld.target.coreName, "reviewer");
  const byDurable = await runTool(lead, "team_message", { target: "reviewer", message: "still here" });
  assert.equal(byDurable.target.coreName, "reviewer");
});

await check("rename refuses durable-name and alias collisions", async () => {
  await assert.rejects(() => runTool(lead, "team_member_edit", { target: "reviewer", action: "rename", value: "reviewer" }), /already this member's durable name/);
  await assert.rejects(() => runTool(lead, "team_member_edit", { target: "reviewer", action: "rename", value: "temp" }), /durable name|already|used before/);
});

await check("team_member_edit reassign renames, hands over the next shared task and re-briefs", async () => {
  const updatesBefore = calls.taskUpdates.length;
  const payload = await runTool(lead, "team_member_edit", {
    target: "reviewer",
    action: "reassign",
    value: "task-runner",
    message: "Next task: verify the docs.\nRead README.md and report gaps.",
    task_id: "task-1",
    compact_first: true
  });
  assert.equal(payload.record.alias, "task-runner");
  assert.equal(payload.record.description, "Next task: verify the docs.");
  assert.equal(calls.taskUpdates.length, updatesBefore + 1);
  assert.equal(calls.taskUpdates.at(-1).action, "reassign");
  assert.equal(calls.taskUpdates.at(-1).owner, "reviewer");
  assert.deepEqual(payload.task, { id: "task-1", revision: 4, ownerName: "reviewer" });
  assert.ok(payload.effects.some((effect) => effect.includes("handed to")));
  assert.ok(payload.effects.some((effect) => effect.includes("compact_first")));
  assert.ok(calls.sent.at(-1).content[0].text.includes("Next task: verify the docs."));
});

await check("reassign requires a brief and is Lead-only", async () => {
  await assert.rejects(() => runTool(lead, "team_member_edit", { target: "reviewer", action: "reassign" }), /requires message/);
  await assert.rejects(() => tool(reviewer, "team_member_edit").execute({ target: "reviewer", action: "reassign", message: "x" }, { agent: reviewer }), /Lead-only/);
});

await check("team_overview flags idle members as reusable", async () => {
  const payload = await runTool(lead, "team_overview", {});
  const member = payload.members.find((entry) => entry.role === "teammate" && entry.deleted !== true);
  assert.ok(member, "a live teammate must be listed");
  assert.equal(member.availability, "idle-ready");
  assert.equal(member.displayName, member.alias ?? member.target);
  assert.ok(payload.diagnostics.some((note) => note.includes("idle and reusable")), JSON.stringify(payload.diagnostics));
});

// 10. pure helpers
await check("resolveTarget and looksLikeSessionId", () => {
  const membership = { root: lead, id: "lead-1", role: "lead", name: "lead" };
  assert.equal(T.looksLikeSessionId("abcdef01-2345-6789-abcd-ef0123456789"), true);
  assert.equal(T.looksLikeSessionId("session-12"), true);
  assert.equal(T.looksLikeSessionId("reviewer"), false);
  assert.equal(T.resolveTarget(ctx, lead, membership, rows, "reviewer").kind, "teammate");
  assert.equal(T.resolveTarget(ctx, lead, membership, rows, "rev").coreName, "reviewer");
  assert.equal(T.resolveTarget(ctx, lead, membership, rows, "lead").kind, "lead");
  assert.throws(() => T.resolveTarget(ctx, lead, membership, rows, "ghost"), /not a teammate name/);
});

await check("saturationLevel ladder", () => {
  assert.equal(T.saturationLevel(0), "unknown");
  assert.equal(T.saturationLevel(125000, 200000), "watch");
  assert.equal(T.saturationLevel(150000, 200000), "near_saturated");
  assert.equal(T.saturationLevel(190000, 200000), "over");
  assert.equal(T.saturationLevel(40000, 200000), "ok");
  assert.equal(T.saturationLevel(190000, 200000, 100000), "over");
  assert.equal(T.saturationLevel(150000, 200000, 400000), "near_saturated", "a budget above the window must not mask window pressure");
  assert.equal(T.saturationLevel(160000, undefined), "near_saturated");
});

await check("settlementLedger groups identical notices", () => {
  const ledger = T.settlementLedger(lead.session, 10);
  assert.equal(ledger.total, 3);
  assert.equal(ledger.unique, 2);
  assert.equal(ledger.recent.length, 3);
  assert.deepEqual(T.settlementLedger(undefined, 10), { total: 0, unique: 0, repeats: [], recent: [] });
});

await check("validateSubset enforces the authored contract", () => {
  const schema = {
    type: "object",
    properties: { a: { type: "string", enum: ["x", "y"] }, b: { type: "array", items: { type: "integer" } } },
    required: ["a"],
    additionalProperties: false
  };
  assert.deepEqual(T.validateSubset(schema, { a: "x", b: [1, 2] }, ""), []);
  assert.deepEqual(T.validateSubset(schema, { a: "x", b: [1, "2"] }, ""), ["b[1] must be integer"]);
  assert.ok(T.validateSubset(schema, {}, "").includes("a is required"));
  assert.ok(T.validateSubset(schema, { a: "z" }, "").some((problem) => problem.includes("must be one of")));
  assert.ok(T.validateSubset(schema, { a: "x", c: 1 }, "").includes("c is not allowed"));
  assert.deepEqual(T.validateSubset({ type: "object", properties: { nest: { type: "object", properties: { deep: { type: "string" } }, additionalProperties: false } } }, { nest: { deep: 1, extra: true } }, ""), ["nest.deep must be string", "nest.extra is not allowed"]);
});

await check("the policy carries the six-issue mandates", () => {
  const policy = T.policyText();
  for (const mandate of ["team_overview", "team_member_edit", "team_capacity_set", "team_message", "near_saturated", "subagent", "唯一字符串", "heredoc", "child session id", "retire"]) {
    assert.ok(policy.includes(mandate), `policy must mention ${mandate}`);
  }
});

await check("store round-trip is atomic and tolerant", () => {
  const store = T.readStore("missing-root");
  assert.deepEqual(store.members, {});
  const seeded = T.readStore("lead-1");
  T.writeStore("lead-1", { ...seeded, members: { ...seeded.members, keeper: { alias: "k" } } });
  assert.equal(T.readStore("lead-1").members.keeper.alias, "k");
  const updated = T.updateMemberRecord("lead-1", "keeper", (current) => ({ ...current, priority: 9 }));
  assert.equal(updated.priority, 9);
  assert.equal(T.readStore("lead-1").members.keeper.priority, 9);
  assert.ok(T.storeDir().endsWith(join("dsh-team-conductor", "teams")));
});

await check("member editing is scoped per team root", () => {
  T.updateMemberRecord("other-root", "reviewer", (current) => ({ ...current, alias: "other" }));
  assert.notEqual(T.readStore("lead-1").members.reviewer.alias, "other", "the two Team roots must not share member records");
  assert.equal(T.readStore("other-root").members.reviewer.alias, "other");
  rmSync(T.storeFile("other-root"));
});

await check("the detached replica carries a complete session header", async () => {
  // Live observation: a partial meta makes Session.fromRestore reject with
  // "session header version must be 4, got undefined", so the measurement would
  // silently degrade to unknown for every cold member.
  const prepared = [];
  const savedSessions = services.sessions;
  const savedPersistence = services.sessionPersistence;
  services.sessions = {
    get: () => undefined,
    prepare: (id, options) => {
      prepared.push({ id, options });
      const header = options?.meta;
      assert.equal(header?.version, 4, "restore path validates version");
      assert.equal(header?.id, id, "restore path validates id");
      assert.equal(typeof header?.createdAt, "number", "restore path validates createdAt");
      assert.equal(typeof header?.isSeeded, "boolean", "restore path validates isSeeded");
      return { seq: 0, eventAt: () => undefined, requestHeader: () => undefined };
    }
  };
  services.sessionPersistence = {
    open: async () => ({
      header: { version: 4, id: "cold-1", createdAt: 1700000000000, isSeeded: false, cwd: process.cwd(), parentSession: "lead-1" },
      inheritedEventCount: 0,
      async read() {
        return { events: [{ type: "turn/start", seq: 0, data: { turn: 1 } }] };
      },
      async close() {}
    })
  };
  try {
    const measured = await T.measureMember(ctx, { id: "cold-1" }, {}, undefined);
    assert.equal(prepared.length, 1, "the detached replica must be prepared once");
    assert.equal(prepared[0].id, "cold-1");
    assert.equal(measured.source, "persisted");
  } finally {
    services.sessions = savedSessions;
    services.sessionPersistence = savedPersistence;
  }
});

// 11. review follow-ups (P1–P6 + the delete-guard hole + the sidecar cache)
await check("P1: team_capacity_set keeps config.maxMembers in step with the roster", async () => {
  const before = teamService.config.maxMembers;
  const payload = await runTool(lead, "team_capacity_set", { max_members: 12 });
  assert.equal(payload.after, 12);
  assert.equal(payload.configured, 12, "the returned `configured` must match the enforced ceiling");
  assert.equal(teamService.config.maxMembers, 12, "service.config.maxMembers must not keep reporting the startup value");
  const overview = await runTool(lead, "team_overview", { include_pressure: false });
  assert.equal(overview.team.capacity.max, 12);
  assert.equal(overview.team.capacity.configured, 12, "overview must not report a divergent configured ceiling");
  await runTool(lead, "team_capacity_set", { max_members: before });
});

await check("P3: `lead` cannot be used as an alias or a renamed name", async () => {
  await assert.rejects(() => runTool(lead, "team_member_edit", { target: "reviewer", action: "alias", value: "lead" }), /Lead pseudo-row/);
  await assert.rejects(() => runTool(lead, "team_member_edit", { target: "reviewer", action: "alias", value: "LEAD" }), /Lead pseudo-row/);
  await assert.rejects(() => runTool(lead, "team_member_edit", { target: "reviewer", action: "rename", value: "lead" }), /Lead pseudo-row/);
  const after = await runTool(lead, "team_overview", { include_pressure: false });
  const member = after.members.find((entry) => entry.role === "teammate" && entry.deleted !== true);
  assert.notEqual(member.alias, "lead");
});

await check("P4: the settlement guard reinstalls when its owner is replaced", () => {
  const first = { notifySettlement(activation) { this.inbox = activation; } };
  const service = { continuations: { activations: first } };
  const localCtx = { get: (name) => (name === "subagents" ? service : undefined), logger: { warn: () => {} } };
  const state = { options: { dedupeSettlementNotices: true }, stats: { suppressedNotices: 0 } };
  assert.equal(T.ensureGuard(localCtx, state), "active");
  assert.equal(state.guard.owner, first);
  // a fiber reload hands out a brand-new registry instance
  const second = { notifySettlement(activation) { this.inbox = activation; } };
  service.continuations.activations = second;
  assert.equal(T.ensureGuard(localCtx, state), "active");
  assert.equal(state.guard.owner, second, "the guard must move to the new owner, not keep reporting active on a dead one");
  assert.equal(T.isOurWrapper(second.notifySettlement), true);
});

await check("P4: a service that has not published its registry yet is pending, not unsupported", () => {
  const service = { continuations: undefined };
  const localCtx = { get: (name) => (name === "subagents" ? service : undefined), logger: { warn: () => {} } };
  const state = { options: { dedupeSettlementNotices: true }, stats: { suppressedNotices: 0 } };
  assert.equal(T.ensureGuard(localCtx, state), "pending");
  assert.equal(T.ensureGuard(localCtx, { ...state, guard: undefined }), "pending");
  const real = { continuations: { activations: {} } };
  assert.equal(T.ensureGuard({ get: (n) => (n === "subagents" ? real : undefined) }, { options: { dedupeSettlementNotices: true }, stats: { suppressedNotices: 0 } }), "unsupported");
});

await check("P5: the detached replica passes the persisted format version through", async () => {
  const prepared = [];
  const savedSessions = services.sessions;
  const savedPersistence = services.sessionPersistence;
  services.sessions = {
    get: () => undefined,
    prepare: (id, options) => {
      prepared.push(options.meta);
      return { seq: 0, eventAt: () => undefined, requestHeader: () => undefined };
    }
  };
  const header = { version: 5, id: "cold-1", createdAt: 1234.5, isSeeded: false };
  services.sessionPersistence = {
    open: async () => ({ header, inheritedEventCount: 0, async read() { return { events: [{ type: "turn/start", seq: 0, data: { turn: 1 } }] }; }, async close() {} })
  };
  try {
    await T.measureMember(ctx, { id: "cold-1" }, {}, undefined);
    assert.equal(prepared[0].version, 5, "a future session-format version must pass through, not be pinned to 4");
    assert.ok(Number.isSafeInteger(prepared[0].createdAt), "a non-integer createdAt must fall back to a safe integer");
  } finally {
    services.sessions = savedSessions;
    services.sessionPersistence = savedPersistence;
  }
});

await check("P6a: withTimeout preserves a real failure instead of resolving it", async () => {
  await assert.rejects(() => T.withTimeout(Promise.reject(new Error("drain failed")), 1000), /drain failed/);
  assert.equal(await T.withTimeout(Promise.resolve("ok"), 1000), "ok");
  await assert.rejects(() => T.withTimeout(new Promise(() => {}), 30), /timed out/);
});

await check("P6b: a member may be renamed back to its own former name", async () => {
  const first = await runTool(lead, "team_member_edit", { target: "reviewer", action: "rename", value: "alpha-one" });
  assert.ok(first.record.formerNames.includes("task-runner") || first.record.formerNames.length > 0);
  const back = await runTool(lead, "team_member_edit", { target: "reviewer", action: "rename", value: "task-runner" });
  assert.equal(back.record.alias, "task-runner", "reverting a rename must be allowed (deliberate: rename is reversible)");
});

await check("P6c: only UUID / session-N shapes are treated as session ids", () => {
  assert.equal(T.looksLikeSessionId("abcdef0123456789"), false, "a bare hex run must not be mistaken for an id");
  assert.equal(T.looksLikeSessionId("abcdef01-2345-6789-abcd-ef0123456789"), true);
  assert.equal(T.looksLikeSessionId("session-42"), true);
  assert.equal(T.looksLikeSessionId("reviewer"), false);
});

await check("P6d: reassign reports the task hand-over explicitly", async () => {
  const ok = await runTool(lead, "team_member_edit", { target: "reviewer", action: "reassign", message: "next: verify docs", task_id: "task-9" });
  assert.deepEqual(ok.taskHandover, { attempted: true, ok: true, reason: null });
  const saved = teamService.updateTask;
  teamService.updateTask = async () => {
    throw new Error("TEAM_TASK_STALE_REVISION");
  };
  try {
    const bad = await runTool(lead, "team_member_edit", { target: "reviewer", action: "reassign", message: "next: retry", task_id: "task-9" });
    assert.equal(bad.taskHandover.attempted, true);
    assert.equal(bad.taskHandover.ok, false, "a failed claim must be visible, not buried in warnings");
    assert.match(bad.taskHandover.reason, /STALE_REVISION/);
    assert.ok(bad.effects.some((effect) => effect.includes("brief delivered")), "the brief still goes out");
  } finally {
    teamService.updateTask = saved;
  }
  const none = await runTool(lead, "team_member_edit", { target: "reviewer", action: "rebrief", message: "no task" });
  assert.deepEqual(none.taskHandover, { attempted: false, ok: false, reason: null });
});

await check("the delete guard also covers a deleted member addressed by session id", async () => {
  // Hole found in review: a deleted member that is still resident used to
  // resolve through the live-agent shortcut into the unguarded child channel.
  T.updateMemberRecord("lead-1", "reviewer", (current) => ({ ...current, deleted: true, deletedAt: "now" }));
  try {
    const membership = { root: lead, id: "lead-1", role: "lead", name: "lead" };
    const refusal = T.deletedMemberById(ctx, lead, "rev-1");
    assert.match(String(refusal), /was deleted/);
    assert.equal(T.deletedMemberById(ctx, lead, "child-z"), undefined, "a non-roster child has no tombstone");
    await assert.rejects(() => runTool(lead, "team_message", { target: "rev-1", message: "hi" }), /was deleted/, "addressing by durable id must be refused");
    // resolving the same id must now go through the roster branch, not the child shortcut
    assert.throws(() => T.resolveTarget(ctx, lead, membership, rows, "rev-1"), /was deleted/);
  } finally {
    T.updateMemberRecord("lead-1", "reviewer", (current) => ({ ...current, deleted: false }));
  }
});

await check("the sidecar read cache validates by mtime+size and refreshes on write", () => {
  const first = T.readStore("lead-1");
  const second = T.readStore("lead-1");
  assert.equal(first, second, "an unchanged file must be served from the cache");
  T.updateMemberRecord("lead-1", "cache-probe", () => ({ alias: "cached" }));
  const third = T.readStore("lead-1");
  assert.notEqual(third, second, "a write must invalidate the cached value");
  assert.equal(third.members["cache-probe"].alias, "cached");
  // an external edit must also invalidate it (size changes)
  T.writeStore("lead-1", { ...T.readStore("lead-1"), members: { ...T.readStore("lead-1").members, external: { alias: "outside" } } });
  assert.equal(T.readStore("lead-1").members.external.alias, "outside");
});

await check("include_pressure: false skips the O(members) session work", async () => {
  const prepared = [];
  const savedSessions = services.sessions;
  services.sessions = { get: () => undefined, prepare: (id) => { prepared.push(id); throw new Error("must not be called"); } };
  try {
    const payload = await runTool(lead, "team_overview", { include_pressure: false, include_settlements: false, include_children: false });
    const member = payload.members.find((entry) => entry.role === "teammate");
    assert.equal(member.contextPressure.known, false);
    assert.equal(member.contextPressure.source, "skipped");
    assert.deepEqual(prepared, [], "no detached replay may run when pressure is skipped");
  } finally {
    services.sessions = savedSessions;
  }
});

await check("the ledger scan is cached and recomputed only when the log grows", () => {
  const calls = { count: 0 };
  const events = [{ type: "user/message", seq: 0, data: { content: [{ type: "text", text: "x" }], source: { kind: "subagent-settled", form: "notice", summary: "s", senderSessionId: "c" } } }];
  const session = {
    seq: 1,
    eventAt(index) {
      calls.count += 1;
      return events[index];
    }
  };
  const first = T.settlementLedger(session, 10);
  const afterFirst = calls.count;
  const second = T.settlementLedger(session, 10);
  assert.deepEqual(second, first);
  assert.equal(calls.count, afterFirst, "an unchanged seq must not rescan the log");
  events.push({ type: "user/message", seq: 1, data: { content: [{ type: "text", text: "y" }], source: { kind: "subagent-settled", form: "notice", summary: "s2", senderSessionId: "c" } } });
  session.seq = 2;
  const third = T.settlementLedger(session, 10);
  assert.equal(third.total, 2, "a grown log must be rescanned");
  assert.ok(calls.count > afterFirst);
});

await check("every member scope shares one set of tool definitions", () => {
  assert.equal(
    lead.__registered.get("team_overview"),
    reviewer.__registered.get("team_overview"),
    "the same definition object must serve every scope (built once, not per member)"
  );
  assert.equal(lead.__registered.size, 9);
  assert.equal(reviewer.__registered.size, 9);
});

await check("the status route survives a cold boot where webServer binds late", async () => {
  // Production failure this reproduces: at a cold boot the profile mounts this
  // plugin before `webServer` binds; apply() runs once, so the route never
  // existed and `/dsh-team-conductor/status` answered 404 while the plugin was
  // perfectly healthy. It only ever worked under hot reload, where webServer was
  // already published.
  const localRoutes = new Map();
  const localListeners = [];
  const localAgent = makeAgent("cold-lead");
  const localServices = {
    agents: { list: () => [localAgent], get: (id) => (id === "cold-lead" ? localAgent : undefined) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} }
  };
  const localCtx = {
    get: (name) => localServices[name],
    on: (event, callback) => {
      localListeners.push({ event, callback });
      return () => {};
    },
    effect: (factory) => {
      factory();
      return () => {};
    },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(localCtx, {});
  assert.equal(localRoutes.size, 0, "no route can exist before webServer binds");
  localServices.webServer = {
    register: (route) => {
      localRoutes.set(route.path, route);
      return () => localRoutes.delete(route.path);
    }
  };
  for (const listener of localListeners.filter((entry) => entry.event === "internal/service")) {
    listener.callback("webServer", localServices.webServer);
  }
  assert.equal(localRoutes.has(T.STATUS_ROUTE), true, "the internal/service hook must register the route when webServer appears");
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(key, value) {
      this.headers[key] = value;
    },
    end(payload) {
      this.body = payload;
    }
  };
  localRoutes.get(T.STATUS_ROUTE).handler({ method: "GET", headers: {} }, res);
  const payload = JSON.parse(res.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.statusRoute, "active", "the route must report itself as active");
});

// 12. status route
await check("the loopback status route answers", async () => {
  const route = routes.get(T.STATUS_ROUTE);
  assert.ok(route, "status route was not registered");
  const body = await callStatus();
  assert.equal(body.statusCode, 200);
  assert.equal(body.payload.ok, true);
  assert.equal(body.payload.plugin, T.PLUGIN_ID);
  assert.deepEqual(body.payload.tools.slice().sort(), ["team_capacity_set", "team_member_add", "team_member_delete", "team_member_edit", "team_message", "team_overview", "team_task_add", "team_task_list", "team_task_update"]);
  assert.equal(body.payload.teamService, true);
  assert.equal(body.payload.settlementGuard, "active");
  assert.equal(body.payload.settlementGuardScope, "subagents.continuations.activations");
  assert.equal(body.payload.suppressedNotices, 1);
  assert.equal(body.payload.deleteGuard, "active");
  assert.equal(body.payload.deleteGuardScope, "plugin");
});

await check("the browser half can report that it loaded", async () => {
  // A client bundle is registered by the host at composition time, so a file on
  // disk proves nothing about whether the page ever received it. The client half
  // POSTs to this route once it has applied, and the status route exposes it.
  const before = await callStatus();
  assert.equal(before.payload.clientHalf, "absent");
  const route = routes.get(T.CLIENT_HELLO_ROUTE);
  assert.ok(route, "client-hello route must be registered alongside the status route");
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(key, value) {
      this.headers[key] = value;
    },
    end() {}
  };
  route.handler({ method: "POST", headers: { "user-agent": "smoke" } }, res);
  assert.equal(res.statusCode, 200);
  const after = await callStatus();
  assert.notEqual(after.payload.clientHalf, "absent", "the status route must record the client half's visit");
  // non-POST is rejected
  const rejected = { statusCode: 0, headers: {}, setHeader() {}, end() {} };
  route.handler({ method: "GET", headers: {} }, rejected);
  assert.equal(rejected.statusCode, 405);
});

await check("the team snapshot route feeds the sidebar panel", () => {
  const route = routes.get(T.TEAM_ROUTE);
  assert.ok(route, "team route must be registered alongside the status route");
  const res = {
    statusCode: 0,
    headers: {},
    body: "",
    setHeader(key, value) {
      this.headers[key] = value;
    },
    end(payload) {
      this.body = payload;
    }
  };
  route.handler({ method: "GET", headers: {} }, res);
  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.ok, true);
  assert.equal(typeof payload.version, "string");
  // Every live Team is returned, so the panel works from any session — a panel
  // pinned to "the first Lead" was wrong whenever another session was open.
  assert.ok(Array.isArray(payload.teams) && payload.teams.length >= 1);
  assert.equal(payload.selected.root, payload.teams[0].root);
  assert.equal(payload.sessionId, null);
  const team = payload.teams[0];
  assert.equal(team.ok, true);
  assert.ok(team.capacity.used >= 1, `expected at least one teammate, got ${team.capacity.used}`);
  assert.equal(team.capacity.max, team.capacity.used + team.capacity.free);
  assert.ok(Array.isArray(team.members) && team.members.length >= 2);
  const member = team.members.find((entry) => entry.role === "teammate");
  assert.equal(member.availability, "idle-ready", "an inactive, unretired member is reusable");
  assert.equal(member.displayName, member.alias ?? member.target);

  // ?session= narrows to one team
  const scoped = { statusCode: 0, headers: {}, body: "", setHeader() {}, end(value) { this.body = value; } };
  route.handler({ method: "GET", headers: {}, url: `${T.TEAM_ROUTE}?session=${team.root}` }, scoped);
  const scopedPayload = JSON.parse(scoped.body);
  assert.equal(scopedPayload.teams.length, 1);
  assert.equal(scopedPayload.sessionId, team.root);
  assert.equal(scopedPayload.mismatch, false);

  // An unknown session must not silently fall back to a different team.
  const missing = { statusCode: 0, headers: {}, body: "", setHeader() {}, end(value) { this.body = value; } };
  route.handler({ method: "GET", headers: {}, url: `${T.TEAM_ROUTE}?session=session-00000000-0000-0000-0000-000000000000` }, missing);
  const missingPayload = JSON.parse(missing.body);
  assert.equal(missingPayload.teams.length, 0);
  assert.equal(missingPayload.mismatch, true);

  const rejected = { statusCode: 0, headers: {}, setHeader() {}, end() {} };
  route.handler({ method: "POST", headers: {} }, rejected);
  assert.equal(rejected.statusCode, 405);
});

await check("the console action route dispatches to the real tool", async () => {
  const route = routes.get(T.ACTION_ROUTE);
  assert.ok(route, "action route must be registered alongside the snapshot route");

  const invoke = async (payload, headers = {}) => {
    const listeners = new Map();
    const req = {
      method: "POST",
      headers,
      on(event, callback) {
        listeners.set(event, callback);
        return req;
      }
    };
    const res = {
      statusCode: 0,
      headers: {},
      body: "",
      setHeader() {},
      end(value) {
        this.body = value;
      }
    };
    route.handler(req, res);
    listeners.get("data")?.(JSON.stringify(payload));
    listeners.get("end")?.();
    // The handler resolves the tool promise on a later microtask.
    await new Promise((resolve) => setTimeout(resolve, 5));
    return res;
  };

  const raised = await invoke({ tool: "team_capacity_set", args: { max_members: 12 } });
  assert.equal(raised.statusCode, 200);
  const raisedPayload = JSON.parse(raised.body);
  assert.equal(raisedPayload.after, 12, `the UI must reach the same implementation the model does; got ${raised.body}`);
  assert.equal(raisedPayload.configured, 12, "and the double write must still happen");

  const unknown = await invoke({ tool: "spawn_teammate", args: {} });
  assert.equal(unknown.statusCode, 400);
  assert.match(JSON.parse(unknown.body).reason, /unknown tool/);

  const crossOrigin = await invoke({ tool: "team_task_add", args: { title: "bad" } }, { host: "127.0.0.1:3000", origin: "http://127.0.0.1:4000", "sec-fetch-site": "same-site" });
  assert.equal(crossOrigin.statusCode, 403, "a different local origin must not mutate the board");
  const remoteHost = await invoke({ tool: "team_task_add", args: { title: "bad" } }, { host: "evil.example:3000" });
  assert.equal(remoteHost.statusCode, 403, "DNS rebinding hostnames are denied");
  const sameOrigin = await invoke({ tool: "team_task_add", args: { title: "good" } }, { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-origin" });
  assert.equal(sameOrigin.statusCode, 200);

  const wrongMethod = { statusCode: 0, headers: {}, setHeader() {}, end() {} };
  route.handler({ method: "GET", headers: {} }, wrongMethod);
  assert.equal(wrongMethod.statusCode, 405);
});

await check("the injected policy follows the delegation engine", () => {
  // The model acts on this text, so it must never describe the other engine:
  // "tombstone + ceiling compensation" is simply false under conductor.
  const kernel = T.policyText({ delegationEngine: "kernel" });
  const conductor = T.policyText({ delegationEngine: "conductor" });
  assert.match(kernel, /当前委派引擎：kernel/);
  assert.match(conductor, /当前委派引擎：conductor/);
  assert.match(kernel, /立墓碑/);
  assert.doesNotMatch(conductor, /立墓碑/);
  assert.match(conductor, /还给子代理池/);
  assert.match(conductor, /可立即重建同名成员/);
  assert.doesNotMatch(kernel, /可立即重建同名成员/);
  // The model must map "agent team" onto THIS plugin, and must not be pointed at
  // the kernel tools that no longer exist in this composition.
  for (const text of [kernel, conductor]) {
    assert.match(text, /触发词 → 必用本插件/, "the trigger mapping must be present for both engines");
    assert.match(text, /spawn_teammate/, "the disabled kernel tools must be named so the model stops looking for them");
    assert.match(text, /team_overview/, "the correct first call must be named");
  }
});

await check("the conductor engine spawns and drains its own roster", async () => {
  // The whole point of the second engine: members are ordinary continuable
  // subagents, the roster is ours, and removing one returns its slot to the
  // subagent pool instead of burning a permanent kernel roster entry.
  const spawned = [];
  const drained = [];
  const selected = [];
  const interrupted = [];
  const lead = makeAgent("cond-lead");
  const services = {
    agents: { list: () => [lead], get: (id) => (id === "cond-lead" ? lead : undefined) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    sessionController: {
      async selectModel(request) {
        selected.push(request);
        return request;
      }
    },
    subagents: {
      interrupt(target, authority) {
        interrupted.push({ target, authority });
      },
      async startContinuable(spec) {
        const childId = `child-${spawned.length + 1}`;
        spawned.push({ spec, childId });
        return { childId, messageId: `msg-${spawned.length}` };
      },
      async drainContinuableChildren(_parent, ids) {
        drained.push(...ids);
      }
    }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => {
      factory();
      return () => {};
    },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, { delegationEngine: "conductor" });

  const valueOf = async (tool, args) => {
    const result = await tool.execute(args, { agent: lead });
    return typeof result?.text === "string" ? JSON.parse(result.text) : result;
  };

  const add = lead.__registered.get("team_member_add");
  const created = await valueOf(add, { name: "alpha", description: "does things", brief: "start working" });
  assert.equal(created.engine, "conductor");
  assert.equal(spawned.length, 1, "the member must be a freshly spawned continuable subagent");
  assert.equal(spawned[0].spec.provider, "spawn");
  assert.equal(spawned[0].spec.request.parent, lead, "the Lead must be the delegation parent");
  // The subagent panel renders `label ?? id` as the row title, so the label is the
  // only place a durable team member can be told apart from an ad-hoc subagent.
  assert.equal(spawned[0].spec.label, "Agent Team · alpha", "the row label must carry the team marker");
  // The prompt must be CONTENT BLOCKS: a bare string is spread per character by
  // the seam, which killed the first live spawn with
  // "DeepSeek Messages cannot represent user/tool-result content undefined".
  assert.deepEqual(spawned[0].spec.request.prompt, [{ type: "text", text: "start working" }]);
  assert.equal(created.member.id, spawned[0].childId, "the child id is the member's durable address");

  const overview = await valueOf(lead.__registered.get("team_overview"), { include_pressure: false });
  assert.ok(overview.members.some((member) => member.target === "alpha"), "the conductor roster must list it");
  assert.equal(overview.team.capacity.used, 1);

  // Spawn-time agentOptions can select a model; live switching a subagent via
  // sessionController is unsupported by the host.
  const spawnedWithModel = await valueOf(add, {
    name: "beta",
    brief: "start",
    model: "deepseek-account/deepseek-flash"
  });
  assert.deepEqual(
    spawned[1].spec.request.agentOptions,
    { provider: "deepseek-account", model: "deepseek-flash" },
    "a model given at spawn time must reach agentOptions"
  );
  assert.equal(spawnedWithModel.engine, "conductor");
  await assert.rejects(() => valueOf(lead.__registered.get("team_member_edit"), {
    target: "alpha",
    action: "model",
    value: "deepseek-account/deepseek-v4"
  }), /independent session engine/);
  assert.equal(selected.length, 0, "subagent-owned sessions must not reach sessionController.selectModel");
  // A bare model name inherits the provider instead of inventing one.
  await valueOf(add, { name: "gamma", brief: "start", model: "deepseek-flash" });
  assert.deepEqual(spawned[2].spec.request.agentOptions, { model: "deepseek-flash" });

  // Engine-specific semantics: no kernel ceiling exists here, so capacity_set
  // explains instead of throwing (throwing would read as "something broke"), and
  // capacity reporting must not pretend the kernel's 8 applies.
  const capacityResult = await valueOf(lead.__registered.get("team_capacity_set"), { max_members: 3 });
  assert.equal(capacityResult.applied, false);
  assert.equal(capacityResult.engine, "conductor");
  assert.match(capacityResult.detail, /no member ceiling/);
  const overviewEngine = await valueOf(lead.__registered.get("team_overview"), { include_pressure: false });
  assert.equal(overviewEngine.team.capacity.engine, "conductor");
  assert.equal(overviewEngine.team.capacity.configured, null, "the kernel's configurable ceiling does not apply");
  assert.notEqual(overviewEngine.team.capacity.max, 8, "the kernel fallback must not be reported as the limit");

  // interrupt goes straight to the subagent seam under this engine.
  await valueOf(lead.__registered.get("team_member_edit"), { target: "alpha", action: "interrupt" });
  assert.equal(interrupted.length, 1, "interrupt must reach subagents.interrupt");
  assert.equal(interrupted[0].target, "child-1");
  assert.deepEqual(interrupted[0].authority, { kind: "user", parentSessionId: "cond-lead" });

  const removed = await valueOf(lead.__registered.get("team_member_delete"), { target: "alpha" });
  assert.equal(removed.deleted.engine, "conductor");
  assert.deepEqual(drained, ["child-1"], "deleting must drain the child so the pool slot returns");
  assert.equal(removed.capacity, null, "no ceiling compensation is needed in this engine");

  // The name is free again — impossible with the kernel roster.
  const beforeRecreate = spawned.length;
  const recreated = await valueOf(add, { name: "alpha", description: "again", brief: "second life" });
  assert.equal(recreated.member.id, spawned[beforeRecreate].childId, "the reused name must spawn a NEW child");
  assert.equal(spawned.length, beforeRecreate + 1, "a reused name spawns exactly one new child");
});

await check("the task board enforces dependencies, revisions and overlap warnings", async () => {
  const lead = makeAgent("board-lead");
  const services = {
    agents: { list: () => [lead], get: () => lead },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    subagents: {
      async startContinuable() {
        return { childId: "board-child", messageId: "m" };
      },
      async drainContinuableChildren() {},
      async sendMessage() {
        return "m";
      }
    }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => {
      factory();
      return () => {};
    },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, { delegationEngine: "conductor" });
  const call = async (name, args) => {
    const raw = await lead.__registered.get(name).execute(args, { agent: lead });
    return typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  };

  const first = await call("team_task_add", { title: "first", files: ["src/a.js"] });
  assert.equal(first.task.revision, 1);
  assert.equal(first.task.status, "pending");
  const second = await call("team_task_add", { title: "second", deps: [first.task.id] });

  await assert.rejects(
    () => call("team_task_update", { task_id: first.task.id, action: "assign", owner: "ghost", expected_revision: first.task.revision }),
    /not an active Team member/
  );
  await assert.rejects(
    () => call("team_task_update", { task_id: second.task.id, action: "assign", owner: "lead", expected_revision: second.task.revision }),
    /not an active Team member|blocked/
  );

  // A blocked task cannot be claimed; the error names the blocker.
  await assert.rejects(
    () => call("team_task_update", { task_id: second.task.id, action: "claim", expected_revision: second.task.revision }),
    /blocked by t1/
  );
  // Compare-and-set: stale and missing revisions are both refused.
  await assert.rejects(
    () => call("team_task_update", { task_id: first.task.id, action: "claim", expected_revision: 99 }),
    /changed since revision 99/
  );
  await assert.rejects(
    () => call("team_task_update", { task_id: first.task.id, action: "claim" }),
    /expected_revision is required/
  );

  const claimed = await call("team_task_update", { task_id: first.task.id, action: "claim", expected_revision: first.task.revision });
  assert.equal(claimed.task.status, "in_progress");
  assert.equal(claimed.task.revision, 2, "every mutation bumps the revision");

  // File hints that overlap an in-progress task produce a warning, never a veto.
  const third = await call("team_task_add", { title: "third", files: ["src/a.js/deep.js"] });
  const thirdClaimed = await call("team_task_update", { task_id: third.task.id, action: "claim", expected_revision: third.task.revision });
  assert.equal(thirdClaimed.task.status, "in_progress", "overlap must not block the claim");
  assert.ok(thirdClaimed.warnings.some((warning) => warning.includes("overlaps")), "overlap must be reported");
  const board = await call("team_task_list", {});
  assert.ok(board.warnings.some((warning) => warning.includes("touches files")), "the board must repeat the overlap warning");

  // Completing the dependency unblocks the dependent task.
  await call("team_task_update", { task_id: first.task.id, action: "complete", expected_revision: claimed.task.revision });
  const secondClaimed = await call("team_task_update", { task_id: second.task.id, action: "claim", expected_revision: second.task.revision });
  assert.equal(secondClaimed.task.status, "in_progress");

  // Path overlap is the documented prefix rule.
  assert.equal(T.pathsOverlap("src/a.js", "src/a.js"), true);
  assert.equal(T.pathsOverlap("src/a", "src/a/b.js"), true);
  assert.equal(T.pathsOverlap("src/a.js", "src/b.js"), false);
});

await check("the dispatcher hands a ready task to an idle member and rolls back a failed wake", async () => {
  const sent = [];
  const lead = makeAgent("dispatch-lead");
  let failSend = false;
  const services = {
    agents: { list: () => [lead], get: () => lead },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    subagents: {
      async startContinuable() {
        return { childId: "dispatch-child", messageId: "m" };
      },
      async drainContinuableChildren() {},
      async sendMessage(_sender, id, content) {
        if (failSend) throw new Error("delivery unavailable");
        sent.push({ id, content });
        return "m";
      }
    }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => {
      factory();
      return () => {};
    },
    logger: { info: () => {}, warn: () => {} }
  };
  const options = { delegationEngine: "conductor", autoAssign: { enabled: true, intervalMs: 15000, maxPerTick: 1 } };
  mod.apply(ctx, options);
  const call = async (name, args) => {
    const raw = await lead.__registered.get(name).execute(args, { agent: lead });
    return typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  };

  await call("team_member_add", { name: "worker", brief: "wait for tasks" });
  await call("team_task_add", { title: "do the thing" });

  const state = { options, stats: {} };
  const tick = await T.autoAssignTick(ctx, state);
  assert.equal(tick.assigned, 1, "one task must be handed out");
  assert.equal(sent.length, 1, "the member must be woken with a brief");
  assert.match(JSON.stringify(sent[0].content), /shared task t1/, "the brief must name the task");
  const after = await call("team_task_list", {});
  const claimed = after.tasks.find((entry) => entry.id === "t1");
  assert.equal(claimed.owner, "worker");
  assert.equal(claimed.status, "in_progress");
  assert.equal(claimed.assignedBy, "auto");

  // A second tick finds nothing: the only task is already owned.
  const second = await T.autoAssignTick(ctx, state);
  assert.equal(second.assigned, 0);

  // A failed wake must roll the claim back so the task is not stuck in_progress.
  const task2 = await call("team_task_add", { title: "second thing" });
  failSend = true;
  const third = await T.autoAssignTick(ctx, state);
  assert.equal(third.assigned, 0, "a failed wake reports no assignment");
  const board = await call("team_task_list", {});
  const rolled = board.tasks.find((entry) => entry.id === task2.task.id);
  assert.equal(rolled.status, "pending", "the claim must be released when the member cannot be woken");
  assert.equal(rolled.owner, null);

  // --- "做完一个任务后会不会自动接下一个" ---
  // Delivery is back. The worker still owns t1 (in_progress) and its turn has
  // ended, so a naive dispatcher would hand it t2 immediately: board-level busy
  // must prevent that, otherwise work stacks on a half-done task.
  failSend = false;
  const whileBusy = await T.autoAssignTick(ctx, state);
  assert.equal(whileBusy.assigned, 0, "a member that still owns an unfinished task is not free");
  const stillPending = (await call("team_task_list", {})).tasks.find((entry) => entry.id === task2.task.id);
  assert.equal(stillPending.status, "pending");
  assert.equal(stillPending.owner, null);

  // The member finishes t1 the way the brief tells it to: complete it. (The claim
  // half must be a no-op — the dispatcher already claimed it in this member's name.)
  const list = await call("team_task_list", {});
  const t1 = list.tasks.find((entry) => entry.id === "t1");
  // The member's own claim is a no-op (the dispatcher already claimed it for them).
  // `by` is the caller identity, so this is checked as the member, not as the Lead.
  const reclaimed = T.mutateTask(lead.id, T.readStore(lead.id), { taskId: "t1", action: "claim", expectedRevision: t1.revision }, "worker");
  assert.equal(reclaimed.owner, "worker", "re-claiming as the current owner is a no-op, not an error");
  // The Lead still may not steal a task owned by a member — that stays an error.
  assert.throws(
    () => T.mutateTask(lead.id, T.readStore(lead.id), { taskId: "t1", action: "claim", expectedRevision: reclaimed.revision }, "lead"),
    /is owned by "worker"/,
    "claiming someone else's task must still be refused"
  );
  await call("team_task_update", { task_id: "t1", action: "complete", expected_revision: reclaimed.revision });

  // Now the worker is free again, and the next tick hands it the next task.
  const next = await T.autoAssignTick(ctx, state);
  assert.equal(next.assigned, 1, "once the previous task is done the member picks up the next one");
  const board2 = await call("team_task_list", {});
  const t2 = board2.tasks.find((entry) => entry.id === task2.task.id);
  assert.equal(t2.owner, "worker");
  assert.equal(t2.assignedBy, "auto");
  assert.equal(state.stats.autoAssigned, 2, "two tasks were handed out by the dispatcher");
  // The brief must not ask for a claim that would now throw (owner !== null).
  assert.match(JSON.stringify(sent.at(-1).content), /already claimed in your name/);
  assert.doesNotMatch(JSON.stringify(sent.at(-1).content), /Claim it before starting/);
});

await check("a member conversation shows its Lead's team, not a team of its own", async () => {
  // The panel is scoped by session id, and inside a member's conversation that id
  // is the CHILD session. Matching it verbatim found no team and made every UI
  // action fail with "no live Team member", so the child must resolve upwards.
  const spawned = [];
  const lead = makeAgent("root-lead");
  const child = makeAgent("child-session-1", { parent: "root-lead" });
  const live = [lead, child];
  const services = {
    agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    subagents: {
      async startContinuable(spec) {
        spawned.push(spec);
        return { childId: "child-session-1", messageId: "m" };
      },
      async drainContinuableChildren() {},
      async sendMessage() {
        return "m";
      }
    }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => {
      factory();
      return () => {};
    },
    logger: { info: () => {}, warn: () => {} }
  };
  const options = { delegationEngine: "conductor" };
  mod.apply(ctx, options);
  const call = async (name, args) => {
    const raw = await lead.__registered.get(name).execute(args, { agent: lead });
    return typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  };
  await call("team_member_add", { name: "alpha", brief: "work" });

  // Asked with the child id, the snapshot answers with the Lead's team.
  const opts = T.normalizeOptions(ctx, options);
  const viaChild = T.teamsSnapshot(ctx, "child-session-1", opts);
  assert.equal(viaChild.teams.length, 1, "the child must resolve to its Lead's team");
  assert.equal(viaChild.sessionId, "root-lead", "sessionId reports the Team root");
  assert.equal(viaChild.requestedSessionId, "child-session-1");
  assert.equal(viaChild.resolvedFrom, "live");
  assert.equal(viaChild.mismatch, false);
  assert.equal(viaChild.teams[0].members.some((member) => member.target === "alpha"), true, `the roster must list alpha: ${JSON.stringify(viaChild.teams[0].members.map((member) => member.target))}`);

  // UI actions issued from the child conversation target the Lead.
  assert.equal(T.pickCaller(ctx, "child-session-1")?.id, "root-lead");

  // A dormant member is not a live agent: the sidecar still knows its child id.
  live.length = 0;
  live.push(lead);
  const viaSidecar = T.teamsSnapshot(ctx, "child-session-1", opts);
  assert.equal(viaSidecar.resolvedFrom, "sidecar", "the roster record is the fallback");
  assert.equal(viaSidecar.teams.length, 1);

  // An unknown session stays a honest mismatch instead of borrowing another team.
  const unknown = T.teamsSnapshot(ctx, "not-a-session", opts);
  assert.equal(unknown.teams.length, 0);
  assert.equal(unknown.mismatch, true);
});

await check("auto-assign is on unless explicitly disabled", () => {
  // normalizeOptions(ctx, config) — the ctx comes first.
  // The user asked for this to be on by default ("默认开启"), and the code comment
  // in normalizeOptions says so; `enabled: false` is the off switch.
  const quiet = { logger: { info: () => {}, warn: () => {} } };
  assert.equal(T.normalizeOptions(quiet, {}).autoAssign.enabled, true);
  assert.equal(T.normalizeOptions(quiet, { autoAssign: {} }).autoAssign.enabled, true);
  assert.equal(T.normalizeOptions(quiet, { autoAssign: { enabled: false } }).autoAssign.enabled, false);
  assert.equal(T.normalizeOptions(quiet, { autoAssign: { enabled: true } }).autoAssign.enabled, true);
});

await check("legacy kernel tool names forward to this plugin", async () => {
  // Prompts, skills and older docs still say spawn_teammate / team_task_create.
  // Registering those names as aliases means such a reference lands here instead
  // of failing with "unknown tool".
  //
  // `send_message`, `list_agents`, `interrupt_agent` and `wait_agent` are NOT
  // aliased: DSH 0.2.2 turned them into ordinary subagent tools, so a same-named
  // alias would shadow the standard toolset for every agent.
  const spawned = [];
  const sent = [];
  const lead = makeAgent("alias-lead");
  const services = {
    agents: { list: () => [lead], get: () => lead },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    subagents: {
      async startContinuable(spec) {
        spawned.push(spec);
        return { childId: `alias-child-${spawned.length}`, messageId: "m" };
      },
      async drainContinuableChildren() {},
      async sendMessage(_sender, id, content) {
        sent.push({ id, content });
        return "m";
      }
    }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => {
      factory();
      return () => {};
    },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, { delegationEngine: "conductor" });
  const call = async (name, args) => {
    const tool = lead.__registered.get(name);
    assert.ok(tool, `${name} must be registered under the conductor engine`);
    const raw = await tool.execute(args, { agent: lead });
    return typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  };

  // The kernel's spawn_teammate schema, verbatim.
  const created = await call("spawn_teammate", { name: "legacy", description: "built from old name", prompt: "do the old thing" });
  assert.equal(created.engine, "conductor");
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].request.prompt, [{ type: "text", text: "do the old thing" }], "prompt must map to brief, as content blocks");

  // The three standard-tool names must stay free for the harness.
  for (const name of ["send_message", "list_agents", "interrupt_agent", "wait_agent"]) {
    assert.equal(lead.__registered.has(name), false, `${name} must not be shadowed by an alias`);
  }

  // team_message itself still works — only its old alias name was dropped.
  await call("team_message", { target: "legacy", message: "hello" });
  assert.equal(sent.length, 1, "team_message must reach the member");
  assert.match(JSON.stringify(sent[0].content), /hello/);

  // team_task_create -> team_task_add with the kernel's argument names
  const task = await call("team_task_create", { subject: "old style task", description: "d", write_scopes: ["src/x.js"] });
  assert.equal(task.task.title, "old style task");
  assert.deepEqual(task.task.files, ["src/x.js"]);
  assert.equal(task.task.details, "d");

  // Aliases are sidecar-only: under the kernel engine those names still belong
  // to the kernel bundle, so registering them again would collide.
  const kernelTools = T.buildTools(ctx, { delegationEngine: "kernel", legacyAliases: true }, { stats: {} });
  assert.equal(kernelTools.some((tool) => tool.name === "spawn_teammate"), false, "kernel engine must not alias");
});

await check("reassign hands over our own task board, and retire releases the activation", async () => {
  // Both used to depend on the kernel service: reassign skipped the hand-over
  // ("task board unavailable") and retire only set a flag, so a conductor member
  // kept running after being retired.
  const spawned = [];
  const drained = [];
  const interrupted = [];
  const lead = makeAgent("life-lead");
  const services = {
    agents: { list: () => [lead], get: () => lead },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    subagents: {
      async startContinuable(spec) {
        spawned.push(spec);
        return { childId: `life-child-${spawned.length}`, messageId: "m" };
      },
      async drainContinuableChildren(_parent, ids) {
        drained.push(...ids);
      },
      interrupt(target, authority) {
        interrupted.push({ target, authority });
      },
      async sendMessage() {
        return "m";
      }
    }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => {
      factory();
      return () => {};
    },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, { delegationEngine: "conductor" });
  const call = async (name, args) => {
    const raw = await lead.__registered.get(name).execute(args, { agent: lead });
    return typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  };

  await call("team_member_add", { name: "alpha", brief: "start" });
  await call("team_task_add", { title: "work to hand over" });

  const handed = await call("team_member_edit", {
    target: "alpha",
    action: "reassign",
    value: "beta",
    message: "take the next piece",
    task_id: "t1"
  });
  assert.equal(handed.taskHandover.ok, true, `the hand-over must succeed on our own board (${JSON.stringify(handed.taskHandover)})`);
  const board = await call("team_task_list", {});
  const task = board.tasks.find((entry) => entry.id === "t1");
  assert.equal(task.owner, "beta", "the task must be owned by the new name");
  assert.ok(handed.effects.some((effect) => effect.includes("conductor board")), "the effect must say which board it used");

  const retired = await call("team_member_edit", { target: "beta", action: "retire" });
  assert.ok(retired.effects.some((effect) => effect.includes("retired")), "retire must report itself");
  assert.ok(drained.length >= 1, "retire must release the live activation through the subagent seam");
  assert.equal(interrupted.length >= 1, true, "retire must interrupt a running turn");

  // restore is still available and clears the flag without needing the session back
  const restored = await call("team_member_edit", { target: "beta", action: "restore" });
  assert.ok(Array.isArray(restored.effects), "restore must answer with effects");
});

await check("new agents get the tools installed", () => {



  const created = listeners.find((listener) => listener.event === "agent/created");
  assert.ok(created, "agent/created listener was not registered");
  const late = makeAgent("late-1", { parent: "lead-1" });
  created.callback({ agent: late });
  // This fixture keeps the kernel roster API, so the resolved engine is `kernel`
  // and only the nine canonical tools are registered (aliases are sidecar-only).
  assert.equal(late.__registered.size, 9);
  const outsider = makeAgent("outsider-1");
  created.callback({ agent: outsider });
  assert.equal(outsider.__registered.size, 0);
});

await check("a Team service without membership APIs still lets top-level sessions lead", async () => {
  // DSH 0.2.2 keeps `ctx.agentTeams` mounted but removes `tryMembership`,
  // `listMembers` and `spawnTeammate` (Team moved onto the subagent tree). The
  // lead fallback used to require the service to be ABSENT, so every top-level
  // session resolved to undefined, no install ran, and the plugin was silently
  // inert (live: tools [], installedAgents 0). A build without the roster API must
  // fall back to "top-level session is its own Lead".
  const root = makeAgent("post-022-root");
  const live = [root];
  const services = {
    agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    // Mounted, but stripped exactly like 0.2.2: no roster, no membership.
    agentTeams: { roster: { maxMembers: 8 }, config: { maxMembers: 8 } },
    sessionController: {
      async create() { return { sessionId: "post-022-member" }; },
      async prompt() { return { accepted: true }; },
      async rename(request) { return { title: request.title }; },
      cancel() {},
      async selectModel() { return { provider: "p", model: "m" }; }
    },
    workspaceRegistry: { list: () => [] },
    subagents: { async sendMessage() { return "m"; } }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, {}); // auto
  assert.ok(root.__registered.has("team_overview"), "a top-level session must still get the tools");
  assert.equal(root.__registered.size, 12, "nine canonical tools plus three aliases");
  const engine = T.normalizeOptions(ctx, {}).delegationEngine;
  assert.equal(engine, "auto", "options stay lazy until an agent exists");
  const overview = await root.__registered.get("team_overview").execute({ include_pressure: false }, { agent: root });
  const payload = typeof overview?.text === "string" ? JSON.parse(overview.text) : overview;
  assert.equal(payload.team.root, root.id, "the session is its own Team root");
  assert.equal(payload.team.capacity.engine, "session");
});

await check("conductor children receive tools from sidecar membership", async () => {
  const root = makeAgent("membership-root");
  const child = makeAgent("membership-child", { parent: root.id });
  const live = [root];
  const created = [];
  const ctx = {
    get: (name) => ({
      agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
      subagents: { async startContinuable() { return { childId: child.id, messageId: "m" }; } },
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {} }
    })[name],
    on: (event, callback) => { if (event === "agent/created") created.push(callback); return () => {}; },
    effect: (factory) => { factory(); return () => {}; },
    logger: { info() {}, warn() {} }
  };
  mod.apply(ctx, { delegationEngine: "conductor" });
  const add = root.__registered.get("team_member_add");
  assert.ok(add);
  await add.execute({ name: "worker", brief: "work" }, { agent: root });
  live.push(child);
  created[0]({ agent: child });
  assert.ok(child.__registered.has("team_task_list"), "the spawned child must receive team tools");
  const result = await child.__registered.get("team_task_list").execute({}, { agent: child });
  assert.ok(result);
  const added = await root.__registered.get("team_task_add").execute({ title: "child task" }, { agent: root });
  const task = typeof added?.text === "string" ? JSON.parse(added.text).task : added.task;
  const claimed = await child.__registered.get("team_task_update").execute({ task_id: task.id, action: "claim", expected_revision: task.revision }, { agent: child });
  const claimedTask = typeof claimed?.text === "string" ? JSON.parse(claimed.text).task : claimed.task;
  assert.equal(claimedTask.owner, "worker", "child mutations use the roster name");
});

await check("task updates reject stale cancellation and invalid transitions", () => {
  const root = "invariant-root";
  const store = T.readStore(root);
  const task = T.createTask(root, store, { title: "work" }, "lead");
  assert.throws(() => T.mutateTask(root, T.readStore(root), { taskId: task.id, action: "cancel", expectedRevision: 0 }, "lead"), /revision/);
  assert.throws(() => T.mutateTask(root, T.readStore(root), { taskId: task.id, action: "complete", expectedRevision: task.revision }, "stranger"), /owner|claim|assign/);
  const claimed = T.mutateTask(root, T.readStore(root), { taskId: task.id, action: "claim", expectedRevision: task.revision }, "worker");
  assert.throws(() => T.mutateTask(root, T.readStore(root), { taskId: task.id, action: "complete", expectedRevision: claimed.revision }, "stranger"), /owner|worker/);
  const submitted = T.mutateTask(root, T.readStore(root), { taskId: task.id, action: "complete", expectedRevision: claimed.revision }, "worker");
  assert.equal(submitted.status, "review", "a member's completion goes to review");
  assert.throws(() => T.mutateTask(root, T.readStore(root), { taskId: task.id, action: "assign", expectedRevision: submitted.revision, owner: "worker" }, "lead"), /review|done/);
  assert.throws(() => T.mutateTask(root, T.readStore(root), { taskId: task.id, action: "reject", expectedRevision: submitted.revision }, "lead"), /review_note/);
  const rejected = T.mutateTask(root, T.readStore(root), { taskId: task.id, action: "reject", expectedRevision: submitted.revision, review_note: "missing p95" }, "lead");
  assert.equal(rejected.status, "in_progress", "rejection sends the work back to the owner");
  assert.equal(rejected.reviewNote, "missing p95");
  assert.equal(rejected.completedAt, null);
  const done = T.mutateTask(root, T.readStore(root), { taskId: task.id, action: "complete", expectedRevision: rejected.revision }, "worker");
  const approved = T.mutateTask(root, T.readStore(root), { taskId: task.id, action: "approve", expectedRevision: done.revision }, "lead");
  assert.equal(approved.status, "done");
  assert.throws(() => T.mutateTask(root, T.readStore(root), { taskId: task.id, action: "assign", expectedRevision: approved.revision, owner: "worker" }, "lead"), /done/);
});

await check("dispatcher considers every live root", async () => {
  const roots = [makeAgent("dispatch-root-a"), makeAgent("dispatch-root-b")];
  const sent = [];
  const services = {
    agents: { list: () => roots, get: (id) => roots.find((agent) => agent.id === id) },
    tools: { register: () => () => {} }, systemPrompt: { section: () => () => {} },
    subagents: {
      async startContinuable(spec) { return { childId: `${spec.request.parent.id}-child`, messageId: "m" }; },
      async sendMessage(_sender, id) { sent.push(id); return "m"; }
    }
  };
  const ctx = { get: (name) => services[name], on: () => () => {}, effect: (factory) => { factory(); return () => {}; }, logger: { info() {}, warn() {} } };
  const options = { delegationEngine: "conductor", autoAssign: { enabled: true, maxPerTick: 1 } };
  mod.apply(ctx, options);
  for (const root of roots) {
    await root.__registered.get("team_member_add").execute({ name: "worker", brief: "work" }, { agent: root });
    await root.__registered.get("team_task_add").execute({ title: "own task" }, { agent: root });
  }
  const result = await T.autoAssignTick(ctx, { options, stats: {} });
  assert.equal(result.assigned, 2);
  assert.deepEqual(new Set(sent), new Set(roots.map((root) => `${root.id}-child`)));
});

await check("terminal URL parsing stays on loopback and renders snapshots", async () => {
  const { parseUrl, parseArgs, renderTeam, runCommand } = await import("../bin/dsh-team.js");
  assert.equal(parseUrl("http://127.0.0.1:3000/").port, "3000");
  const configuredUrl = process.env.DSH_TEAM_URL;
  delete process.env.DSH_TEAM_URL;
  try { assert.equal(parseArgs([]).url.port, "19387"); }
  finally { if (configuredUrl === undefined) delete process.env.DSH_TEAM_URL; else process.env.DSH_TEAM_URL = configuredUrl; }
  for (const bad of ["https://127.0.0.1:3000/", "http://evil.example:3000/", "http://127.0.0.1:3000/other", "http://user@localhost:3000/"]) {
    assert.throws(() => parseUrl(bad), /loopback origin/);
  }
  assert.equal(parseArgs(["--session", "root", "--json", "team"]).session, "root");
  assert.match(renderTeam({ teams: [{ root: "root", members: [{ target: "worker", availability: "idle-ready" }], board: { tasks: [{ id: "t1", status: "pending", title: "work" }] } }] }), /worker[\s\S]*t1/);
  assert.deepEqual(parseArgs(["--help"]).command, ["help"]);
  const oldFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), init });
    return { ok: true, json: async () => seen.length === 1
      ? { ok: true, teams: [{ root: "root", members: [{ target: "worker", role: "teammate" }], board: { tasks: [{ id: "t1", status: "pending", revision: 3 }] } }] }
      : { ok: true, task: { id: "t1" } } };
  };
  try {
    await runCommand(parseArgs(["--session", "root", "task", "assign", "t1", "worker"]));
    assert.equal(JSON.parse(seen[1].init.body).args.owner, "worker");
    assert.equal(JSON.parse(seen[1].init.body).args.expected_revision, 3);
    assert.match(seen[0].url, /team\?session=root/);
    seen.length = 0;
    await runCommand(parseArgs(["--session", "root", "member", "model", "worker", "provider/model"]));
    assert.deepEqual(JSON.parse(seen[1].init.body).args, { target: "worker", action: "model", value: "provider/model" });
  } finally { globalThis.fetch = oldFetch; }
});

await check("session engine: interrupt, retire and delete act on the session, not on a roster", async () => {
  const calls = [];
  const cancelled = [];
  const root = makeAgent("sess-root");
  const member = makeAgent("sess-member");
  const live = [root, member];
  const controller = {
    async create(request) {
      calls.push(["create", request]);
      return { sessionId: "sess-member" };
    },
    async prompt(request) {
      calls.push(["prompt", request]);
      return { accepted: true };
    },
    cancel(request) {
      cancelled.push(request);
    },
    async selectModel(request) {
      calls.push(["model", request]);
      return { provider: request.provider, model: request.model };
    }
  };
  const services = {
    agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    sessionController: controller,
    workspaceRegistry: { list: () => [] },
    subagents: {
      async startContinuable() { return { childId: "unused", messageId: "m" }; },
      async drainContinuableChildren() {},
      async sendMessage() { return "m"; }
    }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, { delegationEngine: "session" });
  const call = async (agent, name, args) => {
    const raw = await agent.__registered.get(name).execute(args, { agent });
    return typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  };

  await call(root, "team_member_add", { name: "analyst", brief: "Analyze" });
  assert.equal(calls[0][0], "create");

  // interrupt -> sessionController.cancel on the member's session
  await call(root, "team_member_edit", { target: "analyst", action: "interrupt" });
  assert.ok(cancelled.some((request) => request.sessionId === "sess-member"), "interrupt must cancel the member's turn");

  // retire -> flag set, conversation untouched; a running turn is stopped
  member.status = "running";
  const retired = await call(root, "team_member_edit", { target: "analyst", action: "retire" });
  assert.ok(retired.effects.some((effect) => effect.includes("retired")), `retire must report itself: ${JSON.stringify(retired.effects)}`);
  assert.equal(T.readStore(root.id).members.analyst.retired, true);
  assert.equal(cancelled.filter((request) => request.sessionId === "sess-member").length >= 2, true, "retire must also stop a running turn");
  member.status = "idle";

  // restore, then delete -> record archived, name reusable, session preserved
  await call(root, "team_member_edit", { target: "analyst", action: "restore" });
  const removed = await call(root, "team_member_delete", { target: "analyst" });
  assert.equal(removed.deleted.engine, "session");
  assert.ok(
    removed.effects.some((effect) => effect.includes("left untouched")),
    `the effect must say the conversation survives: ${JSON.stringify(removed.effects)}`
  );
  const afterDelete = T.readStore(root.id);
  assert.equal(afterDelete.members.analyst, undefined, "the live name must be gone");
  assert.equal(Object.keys(afterDelete.members).some((key) => key.startsWith("analyst~")), true, "an archive record keeps the id");

  // the name is free again, and the new member is a fresh session
  const again = await call(root, "team_member_add", { name: "analyst", brief: "Back again" });
  assert.equal(again.member.target, "analyst");
  assert.equal(calls.filter(([kind]) => kind === "create").length, 2, "a reuse must create a new session");
});

await check("session engine creates independent sessions with team membership and model selection", async () => {
  const root = makeAgent("session-root");
  const member = makeAgent("session-independent"); // no parentSession link
  const live = [root];
  const calls = [];
  const listeners = new Map();
  const controller = {
    async create(request) { calls.push(["create", request]); live.push(member); listeners.get("agent/created")?.({ agent: member }); return { sessionId: member.id }; },
    async selectModel(request) { calls.push(["model", request]); },
    async prompt(request, signal) { signal.throwIfAborted(); calls.push(["prompt", request]); return { requestId: request.requestId }; },
    async cancel(request) { calls.push(["cancel", request]); }
  };
  const services = { agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) }, sessionController: controller,
    workspaceRegistry: { list: () => [{ id: "workspace-a", sessionIds: [root.id] }] },
    tools: { register: () => () => {} }, systemPrompt: { section: () => () => {} } };
  const ctx = { get: (name) => services[name], on: (event, cb) => { listeners.set(event, cb); return () => {}; }, effect: (factory) => { factory(); return () => {}; }, logger: { info() {}, warn() {} } };
  mod.apply(ctx, { delegationEngine: "session" });
  const raw = await root.__registered.get("team_member_add").execute({ name: "analyst", brief: "Analyze", model: "provider/model" }, { agent: root });
  const added = typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  assert.equal(added.member.id, member.id);
  assert.equal(calls[0][0], "create");
  // Members stay out of the project list by default: creating them BY workspace is
  // what would make them show up there. Same cwd keeps their tools on the project.
  assert.deepEqual(
    calls[0][1],
    { cwd: root.session.header.cwd },
    "a member is created by cwd, not attached to the Lead's workspace"
  );
  assert.equal(calls[1][0], "model");
  assert.equal(calls[2][0], "prompt");
  assert.equal(member.__registered.has("team_task_list"), true, "tool installation must happen after roster write");
  const stored = T.readStore(root.id);
  T.writeStore(root.id, { ...stored, members: { ...stored.members, legacy: { engine: "conductor", childId: "old-subagent" } } });
  const snap = T.teamsSnapshot(ctx, member.id, T.normalizeOptions(ctx, { delegationEngine: "session" }));
  assert.equal(snap.sessionId, root.id);
  assert.equal(snap.teams[0].members.some((row) => row.target === "analyst"), true);
  assert.equal(snap.teams[0].members.some((row) => row.target === "legacy"), false, "old subagents are not silently migrated");
  assert.equal(snap.teams[0].capacity.engine, "session");
  assert.equal(snap.teams[0].capacity.max, null);
  live.splice(live.indexOf(root), 1);
  assert.equal(T.membershipOf(ctx, member)?.role, "teammate", "membership persists while Lead is dormant");
  assert.equal(T.membershipOf(ctx, member)?.root?.id, root.id);
  await assert.rejects(() => member.__registered.get("team_member_add").execute({ name: "illegal" }, { agent: member }), /Lead-only/);
  await member.__registered.get("team_task_list").execute({}, { agent: member });
  live.unshift(root);
  await root.__registered.get("team_message").execute({ target: "analyst", message: "Next task" }, { agent: root });
  assert.equal(calls.at(-1)[0], "prompt");
  assert.equal(calls.at(-1)[1].mode, "queue");
  const taskRaw = await root.__registered.get("team_task_add").execute({ title: "auto session work" }, { agent: root });
  const task = typeof taskRaw?.text === "string" ? JSON.parse(taskRaw.text).task : taskRaw.task;
  const tick = await T.autoAssignTick(ctx, { options: { delegationEngine: "session", autoAssign: { enabled: true, maxPerTick: 1 } }, stats: {} });
  assert.equal(tick.assigned, 1, "auto dispatcher must prompt a session using a valid signal");
  assert.equal(T.readStore(root.id).tasks[task.id].owner, "analyst");
  const edit = root.__registered.get("team_member_edit");
  await edit.execute({ target: "analyst", action: "retire" }, { agent: root });
  await assert.rejects(() => root.__registered.get("team_message").execute({ target: "analyst", message: "No" }, { agent: root }), /retired/);
  await edit.execute({ target: "analyst", action: "restore" }, { agent: root });
  await edit.execute({ target: "analyst", action: "interrupt" }, { agent: root });
  assert.equal(calls.at(-1)[0], "cancel");
  await root.__registered.get("team_member_delete").execute({ target: "analyst" }, { agent: root });
  assert.equal(T.teamsSnapshot(ctx, root.id, T.normalizeOptions(ctx, { delegationEngine: "session" })).teams[0].members.some((row) => row.target === "analyst"), false);
  assert.equal(T.membershipOf(ctx, member), undefined, "deleted session cannot become a new Lead");
  await assert.rejects(() => root.__registered.get("team_message").execute({ target: member.id, message: "No" }, { agent: root }), /deleted/);
});

await check("task board records who claimed a task, when, and how", async () => {
  const root = makeAgent("board-lead");
  const live = [root];
  const services = {
    agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    sessionController: {
      async create() { return { sessionId: "board-member-session" }; },
      async prompt() { return { accepted: true }; },
      async rename() { return { title: "x" }; },
      cancel() {},
      async selectModel() { return { provider: "p", model: "m" }; }
    },
    workspaceRegistry: { list: () => [] },
    subagents: { async sendMessage() { return "m"; } }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, { delegationEngine: "session" });
  const call = async (name, args) => {
    const raw = await root.__registered.get(name).execute(args, { agent: root });
    return typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  };

  await call("team_member_add", { name: "analyst", brief: "go", alias: "分析师" });
  const added = await call("team_task_add", {
    title: "Collect the latency numbers",
    details: "Read work/bench.json and report p50/p95 per endpoint; ignore warm-up rows.",
    acceptance: "A table with p50 and p95 for every endpoint, and the warm-up rows excluded."
  });

  // The board carries the detail and the (still unclaimed) state.
  let board = await call("team_task_list", {});
  let task = board.tasks.find((entry) => entry.id === added.task.id);
  assert.equal(task.acceptance, "A table with p50 and p95 for every endpoint, and the warm-up rows excluded.");
  assert.equal(task.owner, null);
  assert.equal(task.claimedAt, null);
  assert.equal(task.claimedBy, null);
  assert.equal(task.createdBy, "lead");

  // A member claims it by itself.
  const store = T.readStore(root.id);
  T.mutateTask(root.id, store, { taskId: task.id, action: "claim", expectedRevision: task.revision }, "analyst");
  board = await call("team_task_list", {});
  task = board.tasks.find((entry) => entry.id === task.id);
  assert.equal(task.owner, "analyst");
  assert.equal(task.claimedBy, "analyst");
  assert.equal(task.claimKind, "claim", "a member claim is recorded as a claim");
  assert.equal(typeof task.claimedAt, "string");
  assert.equal(task.ownerLabel, "分析师", "the board shows the alias next to the durable name");
  assert.equal(task.ownerSessionId, "board-member-session", "the board points at the member's conversation");

  // Completing records who finished it.
  T.mutateTask(root.id, T.readStore(root.id), { taskId: task.id, action: "complete", expectedRevision: task.revision, report: "table below" }, "analyst");
  board = await call("team_task_list", {});
  task = board.tasks.find((entry) => entry.id === task.id);
  assert.equal(task.status, "review", "a member's completion is a submission, not a verdict");
  assert.equal(task.completedBy, "analyst");
  assert.equal(typeof task.completedAt, "string");
  assert.equal(typeof task.reviewRequestedAt, "string");
  assert.equal(task.report, "table below");
  assert.throws(
    () => T.mutateTask(root.id, T.readStore(root.id), { taskId: task.id, action: "approve", expectedRevision: task.revision }, "analyst"),
    /only the Lead can approve/,
    "a member cannot approve its own work"
  );
  // The Lead approves -> done.
  T.mutateTask(root.id, T.readStore(root.id), { taskId: task.id, action: "approve", expectedRevision: task.revision, review_note: "checked" }, "lead");
  const approved = (await call("team_task_list", {})).tasks.find((entry) => entry.id === task.id);
  assert.equal(approved.status, "done");
  assert.equal(approved.approvedBy, "lead");
  assert.equal(approved.reviewNote, "checked");

  // Reopen + release must clear the claim stamps, or the board would lie.
  T.mutateTask(root.id, T.readStore(root.id), { taskId: task.id, action: "reopen", expectedRevision: approved.revision }, "lead");
  const reopened = (await call("team_task_list", {})).tasks.find((entry) => entry.id === task.id);
  assert.equal(reopened.completedAt, null, "reopening clears the completion stamp");
  T.mutateTask(root.id, T.readStore(root.id), { taskId: task.id, action: "release", expectedRevision: reopened.revision }, "analyst");
  const released = (await call("team_task_list", {})).tasks.find((entry) => entry.id === task.id);
  assert.equal(released.status, "pending");
  assert.equal(released.claimedBy, null);
  assert.equal(released.claimedAt, null);
  assert.equal(released.claimKind, null);

  // The auto-dispatcher's claims are distinguishable from a member's own claim.
  const second = await call("team_task_add", { title: "Second job" });
  T.mutateTask(root.id, T.readStore(root.id), { taskId: second.task.id, action: "claim", expectedRevision: second.task.revision, assignedBy: "auto" }, "analyst");
  const auto = (await call("team_task_list", {})).tasks.find((entry) => entry.id === second.task.id);
  assert.equal(auto.claimKind, "auto", "dispatch claims are marked auto");
});

await check("a member's completion notifies the Lead for review; the Lead's own work does not", async () => {
  const prompts = [];
  const sent = [];
  const lead = makeAgent("review-lead");
  const member = makeAgent("review-member-session");
  const live = [lead, member];
  const services = {
    agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    sessionController: {
      async create() { return { sessionId: "review-member-session" }; },
      async prompt(request) { prompts.push(request); return { accepted: true }; },
      async rename() { return { title: "x" }; },
      cancel() {},
      async selectModel() { return { provider: "p", model: "m" }; }
    },
    workspaceRegistry: { list: () => [] },
    subagents: { async sendMessage(_sender, id, content) { sent.push({ id, content }); return "m"; } }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, { delegationEngine: "session" });
  const call = async (agent, name, args) => {
    const raw = await agent.__registered.get(name).execute(args, { agent });
    return typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  };

  await call(lead, "team_member_add", { name: "analyst", brief: "go" });
  const added = await call(lead, "team_task_add", { title: "latency table", acceptance: "p50+p95 per endpoint" });
  // The member claims it itself.
  T.mutateTask(lead.id, T.readStore(lead.id), { taskId: added.task.id, action: "claim", expectedRevision: added.task.revision }, "analyst");
  const claimed = (await call(lead, "team_task_list", {})).tasks.find((entry) => entry.id === added.task.id);

  prompts.length = 0;
  const submitted = await call(member, "team_task_update", {
    task_id: added.task.id,
    action: "complete",
    expected_revision: claimed.revision,
    report: "table in work/latency.md"
  });

  assert.equal(submitted.task.status, "review", "the submission waits for review");
  assert.equal(prompts.length, 1, "the Lead must be notified exactly once");
  assert.equal(prompts[0].sessionId, lead.id, "the notice goes to the Lead's own conversation");
  const notice = JSON.stringify(prompts[0].content);
  assert.match(notice, /请审议/, "the Lead is asked to review, not just told");
  assert.match(notice, /table in work\/latency\.md/, "the member's report travels with the request");
  assert.match(notice, new RegExp(`approve`), "the notice names the approve call");
  assert.ok(submitted.effects.some((effect) => effect.includes("review request delivered")), "the tool reports the delivery");

  // The Lead approving is what finishes it; approving twice must fail.
  const approved = await call(lead, "team_task_update", { task_id: added.task.id, action: "approve", expected_revision: submitted.task.revision });
  assert.equal(approved.task.status, "done");
  await assert.rejects(
    () => call(lead, "team_task_update", { task_id: added.task.id, action: "approve", expected_revision: approved.task.revision }),
    /not waiting for review/
  );

  // The Lead finishing a task of its own skips review and sends nothing.
  const own = await call(lead, "team_task_add", { title: "lead-only chore" });
  T.mutateTask(lead.id, T.readStore(lead.id), { taskId: own.task.id, action: "claim", expectedRevision: own.task.revision }, "lead");
  const ownClaimed = (await call(lead, "team_task_list", {})).tasks.find((entry) => entry.id === own.task.id);
  prompts.length = 0;
  const ownDone = await call(lead, "team_task_update", { task_id: own.task.id, action: "complete", expected_revision: ownClaimed.revision });
  assert.equal(ownDone.task.status, "done", "the Lead's own task needs no second signature");
  assert.equal(prompts.length, 0, "no review request for the Lead's own work");
  assert.equal(sent.length, 0, "and nothing was delivered through the subagent channel either");
});

await check("availability tells a failed turn and a pending review apart from plain idle", async () => {
  // Unit level: the mapping itself.
  const base = { role: "teammate", status: "inactive", record: {}, hasReview: false };
  assert.equal(T.availabilityOf({ ...base, lastTurn: null }), "idle-ready");
  assert.equal(T.availabilityOf({ ...base, lastTurn: { kind: "completed" } }), "idle-ready");
  assert.equal(T.availabilityOf({ ...base, lastTurn: { kind: "error", error: "boom" } }), "error");
  assert.equal(T.availabilityOf({ ...base, lastTurn: { kind: "blocked" } }), "blocked");
  assert.equal(T.availabilityOf({ ...base, hasReview: true }), "awaiting-review");
  assert.equal(T.availabilityOf({ ...base, status: "running" }), "working");
  assert.equal(T.availabilityOf({ ...base, record: { retired: true } }), "retired");
  assert.equal(T.availabilityOf({ ...base, record: { deleted: true } }), "deleted");
  // A failure outranks a pending review: the member did not actually deliver.
  assert.equal(T.availabilityOf({ ...base, lastTurn: { kind: "error" }, hasReview: true }), "error");

  // Integration level: team_overview reads the member's own log.
  const failedEvents = [
    { type: "turn/start", data: { turn: 1 } },
    { type: "turn/end", time: 1700000000000, data: { turn: 1, reason: { kind: "error", error: { message: "upstream 429", code: "RATE_LIMIT" } } } }
  ];
  const okEvents = [{ type: "turn/end", time: 1700000001000, data: { turn: 1, reason: { kind: "completed" } } }];
  const lead = makeAgent("avail-lead");
  const broken = makeAgent("avail-broken");
  broken.session = makeSession("avail-broken", undefined, failedEvents);
  const fresh = makeAgent("avail-fresh");
  fresh.session = makeSession("avail-fresh", undefined, okEvents);
  const live = [lead, broken, fresh];
  const services = {
    agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    sessionController: {
      async create() { return { sessionId: "avail-fresh" }; },
      async prompt() { return { accepted: true }; },
      async rename() { return { title: "x" }; },
      cancel() {},
      async selectModel() { return { provider: "p", model: "m" }; }
    },
    workspaceRegistry: { list: () => [] },
    subagents: { async sendMessage() { return "m"; } }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, { delegationEngine: "session" });
  const call = async (name, args) => {
    const raw = await lead.__registered.get(name).execute(args, { agent: lead });
    return typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  };

  // Two members: one whose last turn failed, one that finished cleanly.
  await call("team_member_add", { name: "broken-one", brief: "go" });
  await call("team_member_add", { name: "fresh-one", brief: "go" });
  const store = T.readStore(lead.id);
  T.writeStore(lead.id, {
    ...store,
    members: {
      ...store.members,
      "broken-one": { ...store.members["broken-one"], childId: "avail-broken" },
      "fresh-one": { ...store.members["fresh-one"], childId: "avail-fresh" }
    }
  });

  const overview = await call("team_overview", {});
  const brokenRow = overview.members.find((member) => member.target === "broken-one");
  const freshRow = overview.members.find((member) => member.target === "fresh-one");
  assert.equal(brokenRow.availability, "error", "a failed last turn is not idle-ready");
  assert.equal(brokenRow.lastTurn.kind, "error");
  assert.equal(brokenRow.lastTurn.code, "RATE_LIMIT");
  assert.equal(brokenRow.diagnostics.some((line) => line.includes("last turn failed")), true, "the failure must be named");
  assert.equal(freshRow.availability, "idle-ready", "a clean finish is genuinely idle");

  // A member waiting for review is reported separately from a free one.
  const task = await call("team_task_add", { title: "needs review" });
  T.mutateTask(lead.id, T.readStore(lead.id), { taskId: task.task.id, action: "claim", expectedRevision: task.task.revision }, "fresh-one");
  const reviewing = (await call("team_task_list", {})).tasks.find((entry) => entry.id === task.task.id);
  T.mutateTask(lead.id, T.readStore(lead.id), { taskId: task.task.id, action: "complete", expectedRevision: reviewing.revision, report: "done" }, "fresh-one");
  const after = await call("team_overview", {});
  const pending = after.members.find((member) => member.target === "fresh-one");
  assert.equal(pending.availability, "awaiting-review", "a submitted task is not plain idle");
  assert.equal(pending.diagnostics.some((line) => line.includes("waiting for the Lead's review")), true);
});

await check("a model label never serialises a whole agent into the roster", async () => {
  // DSH 0.2.2 exposes `agent.model` as an object that can reference the agent's
  // own session (log, surface manager). Emitting it verbatim made `/team` a
  // ~60–200 MB response, so the panel's fetch timed out with
  // "The user aborted a request." and the UI looked stuck on 读取中….
  assert.equal(T.modelText("deepseek-account/deepseek-flash"), "deepseek-account/deepseek-flash");
  assert.equal(T.modelText({ provider: "p", model: "m" }), "p/m");
  assert.equal(T.modelText({ model: "m" }), "m");
  assert.equal(T.modelText({ provider: "p" }), undefined, "no model id means no label");
  assert.equal(T.modelText({ id: "x" }), "x");
  assert.equal(T.modelText(undefined), undefined);
  assert.equal(T.modelText(null), undefined);
  assert.equal(T.modelText(42), undefined, "numbers are not labels");
  // An agent-shaped object must collapse to its options, never to the session.
  const agentLike = { session: { log: { events: new Array(2000).fill("x") } }, options: { provider: "p", model: "m" } };
  assert.equal(T.modelText(agentLike), "p/m");
  assert.equal(T.modelText(agentLike).length < 32, true);
  // The roster snapshot uses the same normalisation for both engines.
  const rows = [
    { id: "r", name: "lead", role: "lead", status: "inactive", diagnostics: [] },
    { id: "c", name: "member", role: "teammate", status: "inactive", model: agentLike, diagnostics: [] }
  ];
  const snapshot = T.__testSnapshot ?? undefined;
  assert.equal(rows[1].model && typeof rows[1].model === "object", true, "fixture sanity");
  // modelText is the boundary: every consumer that prints a model goes through it.
  assert.equal(JSON.stringify({ model: T.modelText(rows[1].model) }).length < 40, true);
});

await check("the team shares one model by default; sync can be turned off", async () => {
  const calls = [];
  const lead = makeAgent("sync-lead");
  lead.options = { provider: "lead-provider", model: "lead-model" };
  const member = makeAgent("sync-member");
  const live = [lead, member];
  const services = {
    agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    sessionController: {
      async create() { return { sessionId: "sync-member" }; },
      async prompt() { return { accepted: true }; },
      async rename() { return { title: "x" }; },
      cancel() {},
      async selectModel(request) { calls.push([request.sessionId, request.provider, request.model]); return { provider: request.provider, model: request.model }; }
    },
    workspaceRegistry: { list: () => [] },
    subagents: { async sendMessage() { return "m"; } }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info: () => {}, warn: () => {} }
  };

  // Default: a new member inherits the Lead's model.
  mod.apply(ctx, { delegationEngine: "session" });
  const addRaw = await lead.__registered.get("team_member_add").execute({ name: "alice", brief: "go" }, { agent: lead });
  const added = typeof addRaw?.text === "string" ? JSON.parse(addRaw.text) : addRaw;
  assert.deepEqual(calls[0], ["sync-member", "lead-provider", "lead-model"], "a new member inherits the Lead's model by default");
  assert.equal(added.effects.some((effect) => effect.startsWith("model inherited from the Lead")), true);

  // Switching the model through ANY target switches the whole team (Lead + members).
  calls.length = 0;
  const switched = await lead.__registered.get("team_member_edit").execute(
    { target: "lead", action: "model", value: "shared/model-b" },
    { agent: lead }
  );
  const switchResult = typeof switched?.text === "string" ? JSON.parse(switched.text) : switched;
  const sessions = calls.map((entry) => entry[0]).sort();
  assert.deepEqual(sessions, ["sync-lead", "sync-member"], "sync on: the Lead and every member switch together");
  assert.equal(calls.every((entry) => entry[1] === "shared" && entry[2] === "model-b"), true);
  assert.equal(switchResult.effects.some((effect) => effect.includes("sync on")), true);

  // Opt-out keeps per-member models (the old behaviour).
  const off = makeAgent("per-member-lead");
  off.options = { provider: "lead-provider", model: "lead-model" };
  const other = makeAgent("per-member-member");
  live.push(off, other);
  mod.apply(ctx, { delegationEngine: "session", syncMemberModels: false });
  calls.length = 0;
  await off.__registered.get("team_member_add").execute({ name: "bob", brief: "go" }, { agent: off });
  assert.equal(calls.length, 0, "sync off: a new member does not inherit a model");
  await off.__registered.get("team_member_edit").execute({ target: "bob", action: "model", value: "own/model-c" }, { agent: off });
  assert.deepEqual(calls, [["sync-member", "own", "model-c"]], "sync off: only the target switches");
});

await check("a member that finishes without reporting is relayed to the Lead exactly once", async () => {
  // The user's hard requirement: a teammate that solves something must reach the
  // Lead. Task completion auto-notifies; work done outside a task only reaches the
  // Lead if the member remembers — so the dispatcher tick relays it as a fallback.
  const prompts = [];
  let failNextPrompt = false;
  const lead = makeAgent("relay-lead");
  const member = makeAgent("relay-member");
  const live = [lead, member];
  const services = {
    agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    sessionController: {
      async create() { return { sessionId: "relay-member" }; },
      async prompt(request) {
        if (failNextPrompt) { failNextPrompt = false; throw new Error("transient prompt failure"); }
        prompts.push(request);
        return { accepted: true };
      },
      async rename() { return {}; },
      cancel() {},
      async selectModel() { return { provider: "p", model: "m" }; }
    },
    workspaceRegistry: { list: () => [] },
    subagents: { async sendMessage() { return "m"; } }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, { delegationEngine: "session" });
  const call = async (agent, name, args) => {
    const raw = await agent.__registered.get(name).execute(args, { agent });
    return typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  };
  await call(lead, "team_member_add", { name: "worker", brief: "go" });
  member.session = makeSession("relay-member", undefined, [
    { type: "turn/end", time: Date.now(), data: { turn: 1, reason: { kind: "completed" } } }
  ]);
  const state = { options: T.normalizeOptions(ctx, { delegationEngine: "session" }), stats: {} };

  prompts.length = 0;
  const first = await T.autoAssignTick(ctx, state);
  assert.equal(first.relayed, 1, "one unreported completion must be relayed");
  assert.equal(prompts.length, 1);
  assert.match(JSON.stringify(prompts[0].content), /没有主动向 Lead 汇报/, "the relay must say what happened");
  assert.equal(prompts[0].sessionId, lead.id, "the relay goes to the Lead's session");

  // Same turn again: no repeat.
  prompts.length = 0;
  const second = await T.autoAssignTick(ctx, state);
  assert.equal(second.relayed, 0, "the same turn must not be relayed twice");
  assert.equal(prompts.length, 0);

  // A delivery after the turn means the member did report — nothing to relay.
  member.session = makeSession("relay-member", undefined, [
    { type: "turn/end", time: Date.now() - 1000, data: { turn: 2, reason: { kind: "completed" } } }
  ]);
  await call(member, "team_message", { target: "lead", message: "done: changed X, verified by Y" });
  assert.equal(prompts.length >= 1, true, "the member's own message reaches the Lead");
  prompts.length = 0;
  state.relayedAt.set("relay-member", 0);
  const third = await T.autoAssignTick(ctx, state);
  assert.equal(third.relayed, 0, "a member that reported must not be relayed");
});

await check("a failed review notice is retried once before it becomes a warning", async () => {
  const prompts = [];
  // Off during setup (the initial brief is a prompt too), on for the submission.
  let failNext = false;
  const lead = makeAgent("retry-lead");
  const member = makeAgent("retry-member");
  const live = [lead, member];
  const services = {
    agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    sessionController: {
      async create() { return { sessionId: "retry-member" }; },
      async prompt(request) {
        if (failNext) { failNext = false; throw new Error("transient prompt failure"); }
        prompts.push(request);
        return { accepted: true };
      },
      async rename() { return {}; },
      cancel() {},
      async selectModel() { return { provider: "p", model: "m" }; }
    },
    workspaceRegistry: { list: () => [] },
    subagents: { async sendMessage() { return "m"; } }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, { delegationEngine: "session" });
  const call = async (agent, name, args) => {
    const raw = await agent.__registered.get(name).execute(args, { agent });
    return typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  };
  await call(lead, "team_member_add", { name: "worker", brief: "go" });
  const task = await call(lead, "team_task_add", { title: "fix the thing" });
  await call(lead, "team_task_update", { task_id: task.task.id, action: "assign", owner: "worker", expected_revision: task.task.revision });
  failNext = true;
  prompts.length = 0;
  const done = await call(member, "team_task_update", { task_id: task.task.id, action: "complete", report: "changed X", expected_revision: task.task.revision + 1 });
  assert.equal(done.task.status, "review");
  assert.equal(prompts.length, 1, "the retry must deliver the review request");
  assert.equal(done.effects.some((effect) => effect.includes("delivered to the Lead")), true, JSON.stringify(done.effects));
  assert.equal(done.warnings.some((warning) => warning.includes("not told")), false, "no warning when the retry succeeded");
});

await check("members are filed under their own workspace so the sidebar stays tidy", async () => {
  // The sidebar lists EVERY session and files the ones attached to no workspace
  // under "ungrouped" (dsh-client-ui-workspace: groupByWorkspace). So "do not
  // attach" does not hide anything — members must go into one dedicated folder.
  const calls = [];
  const attached = [];
  const titles = [];
  const root = makeAgent("visibility-root");
  const live = [root];
  const dedicated = {
    id: "workspace-team",
    title: "Agent Team",
    path: "C:/Users/x/.dsh/agent-team-members",
    sessionIds: [],
    async attachSession(id) { attached.push(id); this.sessionIds.push(id); }
  };
  const services = {
    agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    sessionController: {
      async create(request) { calls.push(request); return { sessionId: "visibility-member" }; },
      async prompt() { return { accepted: true }; },
      async rename(request) { titles.push(request.title); return { title: request.title }; },
      cancel() {},
      async selectModel() { return { provider: "p", model: "m" }; }
    },
    workspaceRegistry: {
      list: () => [dedicated],
      async create(path, title) { throw new Error(`must not create (${path}/${title})`); },
      get: () => undefined
    },
    subagents: { async sendMessage() { return "m"; } }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info: () => {}, warn: () => {} }
  };

  // Default: created by cwd (its file tools stay on the project) and then filed
  // into the dedicated workspace (one collapsible folder, not a row per member).
  mod.apply(ctx, { delegationEngine: "session" });
  const raw = await root.__registered.get("team_member_add").execute({ name: "hidden-member", brief: "go" }, { agent: root });
  const added = typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  assert.deepEqual(calls[0], { cwd: root.session.header.cwd }, "created by cwd, not by workspaceId");
  assert.deepEqual(titles, ["Agent Team · hidden-member · visibili"], "the session title names the Lead");
  assert.deepEqual(attached, ["visibility-member"], "attached to the dedicated workspace");
  assert.equal(added.effects.some((effect) => effect.includes("Agent Team") && effect.includes("workspace")), true, "the effect names the folder");

  // mode "lead" files them into the Lead's workspace instead (opt-in listing).
  const leadWs = { id: "workspace-a", title: "project", sessionIds: [root.id], async attachSession(id) { attached.push(id); } };
  services.workspaceRegistry = { list: () => [leadWs], async create() { throw new Error("must not create"); } };
  mod.apply(ctx, { delegationEngine: "session", memberWorkspace: "lead" });
  attached.length = 0;
  await root.__registered.get("team_member_add").execute({ name: "listed-member", brief: "go" }, { agent: root });
  assert.deepEqual(attached, ["visibility-member"], "lead mode attaches to the Lead's workspace");

  // mode "none" leaves them unattached (they land in the ungrouped bucket).
  mod.apply(ctx, { delegationEngine: "session", memberWorkspace: "none" });
  attached.length = 0;
  await root.__registered.get("team_member_add").execute({ name: "loose-member", brief: "go" }, { agent: root });
  assert.deepEqual(attached, [], "none mode attaches nothing");

  // A roster read adopts members created before this change, idempotently. The
  // dedicated workspace is put back and emptied, so the adoption really attaches.
  services.workspaceRegistry = { list: () => [dedicated], async create() { throw new Error("must not create"); } };
  dedicated.sessionIds.length = 0;
  // Simulate a member created by an older build: no Lead stamped into the title.
  const legacy = T.readStore(root.id);
  for (const key of Object.keys(legacy.members)) delete legacy.members[key].titleLead;
  T.writeStore(root.id, legacy);
  mod.apply(ctx, { delegationEngine: "session" });
  attached.length = 0;
  titles.length = 0;
  const overview = await root.__registered.get("team_overview").execute({ include_pressure: false }, { agent: root });
  const payload = typeof overview?.text === "string" ? JSON.parse(overview.text) : overview;
  assert.equal(payload.memberWorkspace?.adopted >= 1, true, "team_overview reports how many members it filed");
  assert.equal(attached.length >= 1, true, "and actually attaches them");
  assert.equal(payload.memberWorkspace?.titled >= 1, true, "and re-titles them with the Lead");
  assert.equal(titles.every((title) => title.endsWith("· visibili")), true, `titles name the Lead: ${JSON.stringify(titles)}`);

  // Second read is a no-op: everything is already filed and titled.
  attached.length = 0;
  titles.length = 0;
  await root.__registered.get("team_overview").execute({ include_pressure: false }, { agent: root });
  assert.deepEqual(attached, [], "a second read attaches nothing new");
  assert.deepEqual(titles, [], "a second read renames nothing");
});

await check("auto resolves the engine before the tool list is built, so aliases exist", async () => {
  // Live regression: with delegationEngine "auto" the tools were built before the
  // engine was resolved, so `sidecarEngine(options)` was false and the legacy
  // aliases were never registered — the process reported only the canonical tools.
  //
  // Since DSH 0.2.2 there are three aliases left, not seven: `send_message`,
  // `list_agents`, `interrupt_agent` and `wait_agent` became ordinary subagent
  // tools, so aliasing them here would shadow the standard toolset.
  const root = makeAgent("alias-auto-root");
  const live = [root];
  const services = {
    agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    sessionController: {
      async create() { return { sessionId: "alias-auto-member" }; },
      async prompt() { return { accepted: true }; },
      async rename() { return { title: "x" }; },
      cancel() {},
      async selectModel() { return { provider: "p", model: "m" }; }
    },
    workspaceRegistry: { list: () => [] },
    subagents: { async sendMessage() { return "m"; } }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, {}); // no explicit engine -> auto
  const names = [...root.__registered.keys()];
  for (const alias of ["spawn_teammate", "team_task_create", "team_task_get"]) {
    assert.ok(names.includes(alias), `auto->session must also register the legacy alias ${alias} (got ${names.length} tools)`);
  }
  for (const standard of ["send_message", "list_agents", "interrupt_agent", "wait_agent"]) {
    assert.equal(names.includes(standard), false, `${standard} now belongs to the harness and must not be shadowed`);
  }
  assert.equal(names.length, 12, "nine canonical tools plus three aliases");
});

await check("auto picks the session engine when the composition can create sessions", async () => {
  const created = [];
  const root = makeAgent("auto-root");
  const live = [root];
  const services = {
    agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    sessionController: {
      async create(request) { created.push(request); return { sessionId: "auto-member-session" }; },
      async prompt() { return { accepted: true }; },
      async rename() { return { title: "x" }; },
      cancel() {},
      async selectModel() { return { provider: "p", model: "m" }; }
    },
    workspaceRegistry: { list: () => [] },
    subagents: { async startContinuable() { throw new Error("the session engine must not spawn a subagent"); } }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, {});
  const raw = await root.__registered.get("team_member_add").execute({ name: "auto-member", brief: "go" }, { agent: root });
  const added = typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  assert.equal(created.length, 1, "auto must create a real session when sessionController is mounted");
  assert.equal(added.member.id, "auto-member-session");
  assert.equal(added.member.engine, "session");
});

await check("auto falls back to the conductor engine when sessions are unavailable", async () => {
  const spawned = [];
  const root = makeAgent("auto-headless-root");
  const live = [root];
  const services = {
    agents: { list: () => live, get: (id) => live.find((agent) => agent.id === id) },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    // No sessionController: this is the headless shape.
    subagents: {
      async startContinuable(spec) { spawned.push(spec); return { childId: "auto-child", messageId: "m" }; },
      async drainContinuableChildren() {},
      async sendMessage() { return "m"; }
    }
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info: () => {}, warn: () => {} }
  };
  mod.apply(ctx, {});
  const raw = await root.__registered.get("team_member_add").execute({ name: "fallback", brief: "go" }, { agent: root });
  const added = typeof raw?.text === "string" ? JSON.parse(raw.text) : raw;
  assert.equal(spawned.length, 1, "without sessionController the member must be a continuable subagent");
  assert.equal(added.member.id, "auto-child");
});

await check("conductor subagents cannot be model-switched through ordinary session controller", async () => {
  const root = makeAgent("model-conductor-root");
  let attempted = 0;
  const services = {
    agents: { list: () => [root], get: () => root },
    sessionController: { async selectModel() { attempted += 1; throw new Error("subagent-owned session"); } },
    tools: { register: () => () => {} }, systemPrompt: { section: () => () => {} },
    subagents: { async startContinuable() { return { childId: "model-conductor-child", messageId: "m" }; } }
  };
  const ctx = { get: (name) => services[name], on: () => () => {}, effect: (factory) => { factory(); return () => {}; }, logger: { info() {}, warn() {} } };
  mod.apply(ctx, { delegationEngine: "conductor" });
  await root.__registered.get("team_member_add").execute({ name: "worker", brief: "work" }, { agent: root });
  await assert.rejects(() => root.__registered.get("team_member_edit").execute({ target: "worker", action: "model", value: "provider/model" }, { agent: root }), /independent session|session engine/);
  assert.equal(attempted, 0, "unsupported subagent sessions must never reach selectModel");
});

await check("failed session model selection leaves a retryable failed record", async () => {
  const root = makeAgent("failed-model-root");
  let failModel = true;
  let creations = 0;
  const controller = {
    async create() { creations += 1; return { sessionId: creations === 1 ? "failed-model-session" : "retry-model-session" }; },
    async selectModel() { if (failModel) throw new Error("model unavailable"); },
    async prompt(_request, signal) { signal.throwIfAborted(); if (failModel) throw new Error("initial brief must not run after model failure"); }
  };
  const services = { agents: { list: () => [root], get: () => root }, sessionController: controller, tools: { register: () => () => {} }, systemPrompt: { section: () => () => {} } };
  const ctx = { get: (name) => services[name], on: () => () => {}, effect: (factory) => { factory(); return () => {}; }, logger: { info() {}, warn() {} } };
  mod.apply(ctx, { delegationEngine: "session" });
  await assert.rejects(() => root.__registered.get("team_member_add").execute({ name: "retry", brief: "work", model: "bad/model" }, { agent: root }), /failed-model-session.*model selection failed/);
  const store = T.readStore(root.id);
  assert.equal(store.members.retry?.status, "failed");
  assert.equal(store.members.retry?.model ?? null, null, "unapplied model must not be reported as selected");
  assert.equal(T.teamsSnapshot(ctx, root.id, T.normalizeOptions(ctx, { delegationEngine: "session" })).teams[0].members.some((member) => member.target === "retry"), false);
  failModel = false;
  await root.__registered.get("team_member_add").execute({ name: "retry", brief: "work", model: "good/model" }, { agent: root });
  const recovered = T.readStore(root.id);
  assert.equal(recovered.members.retry.status, "active");
  assert.equal(recovered.members.retry.model, "good/model");
  assert.ok(Object.values(recovered.members).some((entry) => entry.childId === "failed-model-session" && entry.removedFrom === "retry"));
});

// ---------------------------------------------------------------------------

const failed = checks.filter((entry) => !entry.ok);
for (const entry of checks) console.log(`${entry.ok ? "PASS" : "FAIL"}  ${entry.name}${entry.ok ? "" : `\n        ${entry.error}`}`);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
rmSync(HOME, { recursive: true, force: true });
process.exit(failed.length === 0 ? 0 : 1);
