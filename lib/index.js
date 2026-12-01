/**
 * dsh-team-conductor — host half.
 *
 * One plugin that turns the Agent Teams surface into a single observable
 * control plane instead of a pile of guesswork:
 *
 *   team_overview       — roster + per-member context pressure + capacity +
 *                         the settlement-notice ledger of this session.
 *   team_member_edit    — edit one member: alias / describe / priority / tags /
 *                         token budget / re-brief / retire / restore / compact /
 *                         interrupt.
 *   team_capacity_set   — raise or lower the Team member ceiling at runtime.
 *   team_message        — message a durable teammate by name or alias, *or*
 *                         steer a non-roster continuable subagent by its id.
 *
 * It also installs a settlement-notice guard: a second notice for the *same
 * Activation object* is suppressed (that is unambiguously a double delivery),
 * while two notices from two different activations are left untouched.
 *
 * Why this file imports nothing from `@deepseek-ai/*`: profile plugins live
 * outside `app.asar` and cannot resolve the harness packages (verified —
 * `node -e "import('@deepseek-ai/dsh-tools')"` from the profile fails with
 * ERR_MODULE_NOT_FOUND, and every shipped profile plugin bundles or avoids
 * them). Everything here is reached through the host cordis context, and tool
 * definitions are authored as plain registry definitions whose `parameters`
 * and `output.schema` use exactly the JSON-Schema subset `tools.register()`
 * accepts (type/oneOf/properties/required/additionalProperties/items/enum/
 * const + annotations).
 */

import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";

/** Cordis plugin name. */
export const name = "team-conductor";

/** Services required by this plugin.
 *
 * Only `agents` is required — deliberately. Everything the plugin registers goes
 * through `agent.ctx.tools` / `agent.ctx.systemPrompt` (the per-agent scope), so
 * the plugin context itself does not need `tools` or `systemPrompt`. Requiring
 * them silently parks the whole plugin in a composition that publishes them
 * elsewhere: observed with a headless profile where the entity was composed but
 * `apply` never ran, and nothing was logged.
 *
 * `agentTeams`, `subagents`, `tokenMeter`, `compaction`, `sessions`,
 * `sessionPersistence`, `llm`, `webServer`, `sessionController` are all reached
 * lazily, so the plugin still loads without them (degraded mode).
 */
export const inject = ["agents"];

/** Stable identity of the plugin, used by the status route and the store. */
const PLUGIN_ID = "dsh-team-conductor";
/** Reported version; kept in sync with package.json by the release script. */
const PLUGIN_VERSION = "1.9.1";

/** Prompt section: register just after the repository's TEAM_POLICY (600). */
const SECTION_NAME = "team:conductor:policy";
const SECTION_ORDER = 640;

/** Loopback status route (same shape as other profile plugins). */
const STATUS_ROUTE = "/dsh-team-conductor/status";
/** The browser half POSTs here once it has loaded, so the host can report it. */
const CLIENT_HELLO_ROUTE = "/dsh-team-conductor/client-hello";
/** Read-only roster snapshot for the sidebar panel (no measurement, cheap). */
const TEAM_ROUTE = "/dsh-team-conductor/team";
/**
 * Loopback action endpoint for the console UI.
 *
 * The browser half cannot call model tools, so mutations travel through here —
 * and this **dispatches to the very same tool implementations** rather than
 * reimplementing them, so the UI can never drift from what the model can do
 * (validation, guards, sidecar writes and effect reporting stay in one place).
 */
const ACTION_ROUTE = "/dsh-team-conductor/action";
/** Tools the console is allowed to invoke. */
const ACTION_TOOLS = new Set([
  "team_overview",
  "team_member_edit",
  "team_capacity_set",
  "team_message",
  "team_member_add",
  "team_member_delete",
  "team_task_add",
  "team_task_list",
  "team_task_update"
]);
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

// ---------------------------------------------------------------- conductor engine
//
// Members are ordinary continuable subagents this plugin spawns, and the roster
// lives in our own sidecar. The kernel Team roster is append-only (an entry can
// never be removed, so a deleted member keeps its slot forever) while the
// subagent seam is the opposite: `maxActiveSubagents` is a live pool whose slots
// are released when a handle is drained. Verified by experiment — with the cap
// set to 1 a second `startContinuable` is refused with ACTIVATION_LIMIT_REACHED,
// the drained slot lets a third one succeed. With the roster in our own file,
// rename/remove/reorder become plain edits.

/** Whether the conductor engine owns delegation instead of the kernel Team. */
function conductorEngine(options) {
  return options?.delegationEngine === "conductor";
}
function sessionEngine(options) {
  return options?.delegationEngine === "session";
}
function sidecarEngine(options) {
  return conductorEngine(options) || sessionEngine(options);
}

/**
 * Turn `delegationEngine: "auto"` into a concrete engine for this composition.
 *
 * `session` needs `sessionController`, which only the desktop/API composition
 * mounts — a headless profile has no way to create a conversation, so defaulting
 * blindly to `session` would break `team_member_add` there. Resolution happens
 * lazily (services bind after `apply`) and is written back into the shared options
 * object so every predicate and the injected policy agree.
 */
function refreshEngine(ctx, agent, state) {
  const wanted = state?.options?.delegationEngine;
  if (wanted !== "auto") return wanted;
  let concrete = "unsupported";
  try {
    if (typeof sessionController(ctx, agent)?.create === "function") concrete = "session";
    else if (typeof subagentService(ctx)?.startContinuable === "function") concrete = "conductor";
    else if (kernelTeamUsable(ctx)) concrete = "kernel";
  } catch {
    /* keep "unsupported": a half-read composition must not pretend to work */
  }
  state.options.delegationEngine = concrete;
  return concrete;
}

/**
 * Whether this build still has the kernel Team API the `kernel` engine drives.
 *
 * DSH 0.2.2 moved Team onto the subagent tree: `ctx.agentTeams` lost creation,
 * messaging, roster and membership (`tryMembership`, `listMembers`,
 * `spawnTeammate`), and `spawn_teammate` / the Team-scoped `send_message` /
 * `list_agents` / `interrupt_agent` were removed. On such a build the kernel
 * engine cannot resolve anybody, so `auto` reports `unsupported` instead of
 * quietly registering tools that never work.
 */
function kernelTeamUsable(ctx) {
  const service = teamService(ctx);
  if (service === undefined) return false;
  return typeof service.tryMembership === "function"
    || typeof service.listMembers === "function"
    || typeof service.spawnTeammate === "function";
}

/** The subagent service, when the composition provides it. */
function subagentService(ctx) {
  const resolved = resolveService(ctx, "subagents");
  return resolved === undefined ? undefined : resolved.service;
}
function sessionController(ctx, agent) {
  return resolveService(ctx, "sessionController", agent).service;
}
async function promptSession(ctx, agent, sessionId, message, signal, mode = "queue") {
  const controller = sessionController(ctx, agent);
  if (typeof controller?.prompt !== "function") throw new Error("sessionController.prompt is unavailable");
  const requestId = randomUUID();
  await controller.prompt({ requestId, sessionId, mode, content: [{ type: "text", text: message }] }, signal ?? new AbortController().signal);
  return requestId;
}

/** Records this plugin created (both engines share one sidecar file). */
function conductorRecords(store, engine = "conductor") {
  return Object.entries(store?.members ?? {}).filter(
    ([, record]) => record?.engine === engine && record?.removedFrom === undefined && record?.status !== "failed" && record?.status !== "provisioning"
  );
}

/**
 * Rows for the conductor roster: our records plus each child's live state.
 * Mirrors the shape `memberRows` produces so every consumer keeps working.
 */
function conductorRows(ctx, caller, store, engine = "conductor") {
  const live = new Map();
  try {
    for (const agent of listAgents(ctx)) live.set(agent.id, agent);
  } catch {
    /* no agents service */
  }
  const rows = [
    {
      id: caller.id,
      name: "lead",
      role: "lead",
      status: caller.status === "running" ? "running" : "inactive",
      diagnostics: []
    }
  ];
  for (const [name, record] of conductorRecords(store, engine)) {
    const agent = record.childId === undefined ? undefined : live.get(record.childId);
    rows.push({
      id: record.childId ?? `conductor:${name}`,
      name,
      role: "teammate",
      status: agent === undefined ? "inactive" : agent.status === "running" ? "running" : "inactive",
      model: modelText(agent?.options) ?? modelText(agent?.model) ?? modelText(record.model),
      description: record.description ?? undefined,
      diagnostics: []
    });
  }
  return rows;
}

/** Engine-aware roster rows used by every tool and both snapshot routes. */
function rowsFor(ctx, caller, options) {
  if (!sidecarEngine(options)) return memberRows(ctx, caller);
  const membership = membershipOf(ctx, caller);
  const store = membership === undefined ? { members: {} } : readStore(membership.root.id);
  return conductorRows(ctx, membership?.root ?? caller, store, options.delegationEngine);
}

/**
 * A printable model label from whatever the engine exposes.
 *
 * `agent.model` used to be a string; in DSH 0.2.2 it is an object that can carry
 * the whole agent (session log, surface manager). Serialising that into a roster
 * turned the `/team` response into ~60–200 MB and the panel's fetch timed out with
 * "The user aborted a request." Only ever emit a short string here.
 */
function modelText(value) {
  if (typeof value === "string") return value === "" ? undefined : value;
  if (value === null || value === undefined || typeof value !== "object") return undefined;
  // An agent-shaped value carries the selection under `options`; an agent can also
  // be nested one level deeper than a plain selection, so resolve that first.
  const source = typeof value.model === "string" || typeof value.id === "string"
    ? value
    : value.options !== null && typeof value.options === "object" ? value.options : value;
  const provider = typeof source.provider === "string" && source.provider !== "" ? source.provider : undefined;
  const model = typeof source.model === "string" && source.model !== ""
    ? source.model
    : typeof source.id === "string" && source.id !== "" ? source.id : undefined;
  if (model === undefined) return undefined;
  return provider === undefined ? model : `${provider}/${model}`;
}

/**
 * Current model of one live agent, as `{ provider?, model }`.
 *
 * `agent.options` is the agent's own selection object; it is the cheapest source
 * that does not need the session controller. Returns undefined when the agent has
 * no explicit model (it then runs on the composition default).
 */
function agentModel(agent) {
  const options = agent?.options;
  if (options === null || options === undefined) return undefined;
  const model = typeof options.model === "string" && options.model !== "" ? options.model : undefined;
  if (model === undefined) return undefined;
  const provider = typeof options.provider === "string" && options.provider !== "" ? options.provider : undefined;
  return { provider, model };
}

/**
 * Switch the Lead plus every live session member to one model.
 *
 * With `syncMemberModels` on (the default) "change the model" means the whole team:
 * a team that silently drifts into different models per member is the thing this
 * avoids. Per-call failures are collected, never fatal — one dead session must not
 * stop the rest of the team from switching.
 */
async function switchTeamModel(ctx, membership, caller, selection, warnings) {
  const controller = resolveService(ctx, "sessionController", caller).service;
  if (typeof controller?.selectModel !== "function") {
    warnings.push("sessionController.selectModel is not available; the team model was not switched");
    return { sessions: 0, members: [] };
  }
  const rootId = membership.root?.id ?? caller.id;
  const store = readStore(rootId);
  const a = [];
  for (const [name, value] of Object.entries(store.members ?? {})) {
    if (value?.engine !== "session") continue;
    if (value.deleted === true || value.removedFrom !== undefined) continue;
    if (typeof value.childId !== "string" || value.childId === "") continue;
    a.push({ sessionId: value.childId, name });
  }
  const targets = [{ sessionId: rootId, name: null }, ...a];
  let switched = 0;
  for (const target of targets) {
    try {
      await controller.selectModel({ sessionId: target.sessionId, provider: selection.provider, model: selection.model });
      switched += 1;
    } catch (error) {
      warnings.push(`${target.name ?? "lead"}: ${messageOf(error)}`);
    }
  }
  if (switched > 0) {
    for (const target of a) {
      try {
        updateMemberRecord(rootId, target.name, (current) => ({ ...current, model: `${selection.provider === undefined ? "" : `${selection.provider}/`}${selection.model}` }));
      } catch {
        /* a record update must not fail the switch */
      }
    }
  }
  return { sessions: switched, total: targets.length, members: a.map((entry) => entry.name) };
}

/** Split "provider/model" into a model selection, or `{ model }` when no provider
 * was given (the parent's provider is then inherited). */
function parseModelRef(value) {
  const raw = String(value ?? "").trim();
  const slash = raw.indexOf("/");
  if (slash < 0) return { provider: undefined, model: raw };
  return { provider: raw.slice(0, slash).trim(), model: raw.slice(slash + 1).trim() };
}

/**
 * Row label for a conductor member.
 *
 * `@deepseek-ai/dsh-client-ui-subagent` renders `entry.label ?? entry.id` as the
 * row title plus a mode badge, and a conductor member is technically an ordinary
 * continuable subagent — so without a marker it is indistinguishable from an
 * ad-hoc subagent in that list. The prefix is what makes the difference visible.
 */
const MEMBER_LABEL_PREFIX = "Agent Team · ";

/** Short, stable handle for one session id (what a human can compare by eye). */
function shortSessionId(sessionId) {
  const raw = String(sessionId ?? "").trim();
  if (raw === "") return "";
  return raw.replace(/^session-/u, "").slice(0, 8);
}

/**
 * `label` for one member, honouring a per-call override and collapsing spaces.
 *
 * The Lead's short id is part of the title on purpose: every Team's members share
 * one 「Agent Team」 sidebar folder, so a bare name does not say whose member it is.
 */
function memberLabel(name, prefix, leadId) {
  // Keep exactly one space between the marker and the name: trimming the prefix
  // would glue them together ("Agent Team ·alpha").
  const chosen = typeof prefix === "string" && prefix.trim() !== "" ? prefix.trimEnd() : MEMBER_LABEL_PREFIX.trimEnd();
  const bare = String(name ?? "member").trim() || "member";
  const lead = shortSessionId(leadId);
  const title = lead === "" ? `${chosen} ${bare}` : `${chosen} ${bare} · ${lead}`;
  return title.slice(0, 120);
}

/**
 * Spawn one conductor member as a continuable subagent.
 *
 * `context: "fork"` uses the fork provider (it inherits the Lead's completed
 * turns); anything else starts fresh. The returned child id is the member's
 * durable address, so messaging needs no kernel roster at all.
 */
async function conductorSpawn(ctx, membership, request) {
  const subagents = subagentService(ctx);
  if (subagents === undefined || typeof subagents.startContinuable !== "function") {
    throw new Error("the subagent service is not available; the conductor engine needs it to create members");
  }
  const parent = membership?.root;
  if (parent === undefined) throw new Error("no Team root agent to spawn from");
  const provider = request.context === "fork"
    ? (request.forkProvider ?? "fork")
    : (request.freshProvider ?? "spawn");
  const spec = {
    provider,
    // The subagent panel renders `label ?? id` as the row title and the mode as
    // "one-shot" / "continuable". Without a prefix a conductor member would look
    // exactly like an ad-hoc subagent, so the label carries the team marker.
    label: memberLabel(request.name, request.labelPrefix),
    signal: request.signal ?? new AbortController().signal,
    request: { parent, prompt: [{ type: "text", text: String(request.brief ?? "") }] }
  };
  if (request.model !== undefined && request.model !== null && String(request.model).trim() !== "") {
    const parsed = parseModelRef(request.model);
    spec.request.agentOptions = parsed.provider === undefined
      ? { model: parsed.model }
      : { provider: parsed.provider, model: parsed.model };
  }
  const started = await subagents.startContinuable(spec);
  return { childId: started?.childId, messageId: started?.messageId, provider };
}

/** The subagent pool's cap, when the service exposes it (conductor engine). */
function conductorPoolCap(ctx) {
  try {
    const raw = subagentService(ctx)?.config?.maxActiveSubagents;
    // Cordis exposes the config value through a getter object.
    const value = raw !== null && typeof raw === "object" && typeof raw.get === "function" ? raw.get() : raw;
    return finite(value);
  } catch {
    return undefined;
  }
}

/** Drain one conductor member and hand its slot back to the subagent pool. */
async function conductorDrain(ctx, membership, record) {
  if (record?.childId === undefined) return { drained: false, detail: "no child session was recorded for this member" };
  const subagents = subagentService(ctx);
  if (subagents === undefined || typeof subagents.drainContinuableChildren !== "function") {
    return { drained: false, detail: "the subagent service cannot drain children in this composition" };
  }
  await subagents.drainContinuableChildren(membership.root, [record.childId]);
  return { drained: true, detail: "handle released; the subagent pool slot is returned" };
}


/** How much context pressure counts as saturated, as a window ratio. */
const RATIO_WATCH = 0.6;
const RATIO_NEAR_SATURATED = 0.75;
const RATIO_OVER = 0.9;
/** The same ladder when a routed context window is unavailable. */
const TOKENS_WATCH = 80000;
const TOKENS_NEAR_SATURATED = 140000;
const TOKENS_OVER = 200000;

/** Team limits, used only when the Team service cannot report its own. */
const FALLBACK_MAX_MEMBERS = 8;

/** One shared output contract: a single rendered text block, JSON inside. */
const TEXT_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    text: { type: "string", description: "Rendered JSON result." }
  },
  required: ["text"]
});

/** Keys this plugin understands in its bundle config. */
const KNOWN_CONFIG_KEYS = new Set([
  "dedupeSettlementNotices",
  "blockDeletedTargets",
  "defaultContextWindow",
  "maxOverviewNotices",
  "deleteCompensation",
  "delegationEngine",
  "autoAssign",
  "legacyAliases",
  "attachMembersToWorkspace",
  "memberWorkspace",
  "memberWorkspaceTitle",
  "memberWorkspacePath",
  "syncMemberModels",
  "relayMemberCompletions",
  "relayCoalesceMs",
  "memberLabelPrefix",
  "freshProvider",
  "forkProvider",
  "verboseLogging"
]);

// ---------------------------------------------------------------------------
// small pure helpers
// ---------------------------------------------------------------------------

/** SHA-256, truncated — used as a content identity for settlement notices. */
function digest(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex").slice(0, 16);
}

/** Round to a fixed number of decimals without float noise. */
function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Number or undefined; rejects NaN/Infinity. */
function finite(value) {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : undefined;
}

/** Resolve the DeepSeek Harness home: `$DSH_HOME`, else `~/.dsh`. */
function dshHome() {
  const env = process.env.DSH_HOME;
  const configured = typeof env === "string" && env.trim().length > 0 ? env.trim() : undefined;
  if (configured === undefined) return resolve(join(homedir(), ".dsh"));
  if (configured === "~") return resolve(homedir());
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return resolve(join(homedir(), configured.slice(2)));
  }
  return resolve(configured);
}

/** Store directory for this plugin, under the harness home. */
function storeDir() {
  return join(dshHome(), PLUGIN_ID, "teams");
}

/** Filesystem-safe store file for one Team root. */
function storeFile(rootId) {
  const safe = String(rootId ?? "unknown").replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 200);
  return join(storeDir(), `${safe}.json`);
}

/** Compare two workspace paths regardless of separators, case and trailing slash. */
function samePath(a, b) {
  const norm = (value) => String(value ?? "").replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase();
  return norm(a) === norm(b) && norm(a) !== "";
}

/** Directory backing the dedicated member workspace. */
function memberWorkspaceDir(options) {
  if (typeof options.memberWorkspacePath === "string" && options.memberWorkspacePath !== "") {
    const configured = options.memberWorkspacePath;
    return configured.startsWith("~") ? resolve(join(homedir(), configured.slice(1).replace(/^[/\\]/u, ""))) : resolve(configured);
  }
  return join(dshHome(), "agent-team-members");
}

/**
 * The workspace members are filed under, created on first use.
 *
 * Returns undefined when the composition has no workspace registry (headless) or
 * the mode is "none"/"lead" — the caller then decides what to do. `create()` needs
 * a real directory, so the directory is made first.
 */
async function ensureMemberWorkspace(ctx, options) {
  if (options.memberWorkspace !== "dedicated") return undefined;
  const registry = ctx.get("workspaceRegistry");
  if (registry === undefined || typeof registry.list !== "function") return undefined;
  const dir = memberWorkspaceDir(options);
  const existing = (registry.list() ?? []).find(
    (item) => samePath(item?.path, dir) || item?.title === options.memberWorkspaceTitle
  );
  if (existing !== undefined) return existing;
  if (typeof registry.create !== "function") return undefined;
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* an existing directory is fine; a real failure surfaces from create() */
  }
  const created = await registry.create(dir, options.memberWorkspaceTitle);
  const id = created?.id ?? created?.workspaceId;
  if (id === undefined) return created;
  return typeof registry.get === "function" ? registry.get(id) ?? created : created;
}

/** Attach one session to a workspace, idempotently. */
async function attachToWorkspace(workspace, sessionId) {
  if (workspace === undefined || typeof workspace.attachSession !== "function") return false;
  if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) return true;
  try {
    await workspace.attachSession(sessionId);
    return true;
  } catch {
    return false;
  }
}

/**
 * File every existing member of one Team into the dedicated workspace.
 *
 * Runs on roster reads so members created before v1.6 (or by another build) are
 * adopted without asking the user to touch anything; it is idempotent and cheap
 * once the set matches.
 */
async function adoptMembers(ctx, options, rootId) {
  if (options.memberWorkspace !== "dedicated") return { adopted: 0, workspace: null };
  const store = rootId === undefined ? undefined : readStore(rootId);
  const ids = [];
  for (const [name, record] of Object.entries(store?.members ?? {})) {
    if (record?.engine !== "session") continue;
    if (record.deleted === true || record.removedFrom !== undefined) continue;
    if (typeof record.childId !== "string" || record.childId === "") continue;
    ids.push({ name, childId: record.childId, record });
  }
  if (ids.length === 0) return { adopted: 0, workspace: null };
  let workspace;
  try {
    workspace = await ensureMemberWorkspace(ctx, options);
  } catch {
    return { adopted: 0, workspace: null, failed: true };
  }
  if (workspace === undefined) return { adopted: 0, workspace: null };
  let adopted = 0;
  let titled = 0;
  for (const entry of ids) {
    if (await attachToWorkspace(workspace, entry.childId)) adopted += 1;
    // Members are one folder for every Team, so their titles carry the Lead.
    if (await ensureMemberTitle(ctx, options, rootId, entry.name, entry.childId, entry.record)) titled += 1;
  }
  return { adopted, titled, workspace: workspace.title ?? null };
}

/**
 * Give one member's session a title that names its Lead, once.
 *
 * The sidecar records the Lead it titled for, so a roster read does not rename the
 * same session every poll (and a rename that failed is retried later).
 */
async function ensureMemberTitle(ctx, options, rootId, name, childId, record) {
  const lead = shortSessionId(rootId);
  if (lead === "") return false;
  if (record?.titleLead === lead) return false;
  let controller;
  try {
    controller = resolveService(ctx, "sessionController").service;
  } catch {
    return false;
  }
  if (typeof controller?.rename !== "function") return false;
  try {
    await controller.rename({ sessionId: childId, title: memberLabel(name, options.memberLabelPrefix, rootId) });
    updateMemberRecord(rootId, name, (current) => ({ ...current, titleLead: lead }));
    return true;
  } catch {
    return false;
  }
}

/** One empty Team sidecar store. */
function emptyStore(rootId) {
  return {
    version: 1,
    rootId: String(rootId ?? ""),
    updatedAt: Date.now(),
    members: {},
    capacity: {},
    tasks: {},
    stats: {}
  };
}

/** Normalize one parsed sidecar so callers never see a partial shape. */
function normalizeStore(rootId, parsed) {
  const source = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  return {
    ...emptyStore(rootId),
    ...source,
    members: source.members !== null && typeof source.members === "object" && !Array.isArray(source.members) ? source.members : {},
    capacity: source.capacity !== null && typeof source.capacity === "object" && !Array.isArray(source.capacity) ? source.capacity : {},
    tasks: source.tasks !== null && typeof source.tasks === "object" && !Array.isArray(source.tasks) ? source.tasks : {},
    stats: source.stats !== null && typeof source.stats === "object" && !Array.isArray(source.stats) ? source.stats : {}
  };
}

/**
 * Per-file read cache for the sidecar.
 *
 * `blockedTarget()` runs on every peer message delivery and `resolveTarget()`
 * on every addressing call, so reading and parsing the file on each of them is
 * a per-message synchronous disk hit. The entry is validated by `mtimeMs` +
 * `size`, so an external editor still invalidates it, and every write goes
 * through {@link writeStore}, which refreshes it — our own writes can never go
 * stale. Cached values are treated as **immutable**: every writer builds a new
 * object instead of mutating what it read.
 */
const storeCache = new Map();

/** Read one Team sidecar store, tolerating a missing or corrupt file. */
function readStore(rootId) {
  const file = storeFile(rootId);
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return emptyStore(rootId);
  }
  const cached = storeCache.get(file);
  if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.value;
  let value;
  try {
    value = normalizeStore(rootId, JSON.parse(readFileSync(file, "utf8")));
  } catch {
    value = emptyStore(rootId);
  }
  storeCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return value;
}

/** Atomically persist one Team sidecar store and refresh the read cache. */
function writeStore(rootId, store) {
  const file = storeFile(rootId);
  mkdirSync(storeDir(), { recursive: true });
  const payload = { ...store, rootId: String(rootId ?? ""), updatedAt: Date.now() };
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(payload, null, 1)}\n`, "utf8");
  renameSync(temp, file);
  const value = normalizeStore(rootId, payload);
  try {
    const stat = statSync(file);
    storeCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  } catch {
    storeCache.delete(file);
  }
  return value;
}

/** Mutate one member's sidecar record and flush (immutably). */
function updateMemberRecord(rootId, coreName, mutate) {
  const store = readStore(rootId);
  const current = {
    alias: undefined,
    description: undefined,
    priority: undefined,
    tags: [],
    tokenBudget: undefined,
    retired: false,
    retiredAt: undefined,
    notes: [],
    ...(store.members[coreName] ?? {})
  };
  const next = mutate({ ...current }) ?? current;
  writeStore(rootId, { ...store, members: { ...store.members, [coreName]: next } });
  return next;
}

/** Replace the capacity bookkeeping on one Team's sidecar (immutably). */
function updateCapacity(rootId, patch) {
  const store = readStore(rootId);
  writeStore(rootId, { ...store, capacity: { ...store.capacity, ...patch } });
  return patch;
}

// ---------------------------------------------------------------------------
// host service accessors (everything is optional)
// ---------------------------------------------------------------------------

/** Team service, when the Agent Teams bundle is mounted. */
function teamService(ctx) {
  try {
    return ctx.get("agentTeams");
  } catch {
    return undefined;
  }
}

/** Resolve one exact live Agent's Team membership, or undefined. */
function membershipOf(ctx, agent) {
  if (agent === undefined || agent === null) return undefined;
  // Ordinary Team sessions have no parentSession. Resolve their explicit
  // sidecar link before the top-level-root fallback can misclassify them.
  try {
    for (const file of readdirSync(storeDir())) {
      if (!file.endsWith(".json")) continue;
      const rootId = file.slice(0, -5);
      const store = readStore(rootId);
      const record = Object.entries(store.members ?? {}).find(([, entry]) =>
        entry?.engine === "session" && entry?.childId === agent.id);
      if (record === undefined) continue;
      if (record[1].removedFrom !== undefined || record[1].deleted === true || record[1].status === "failed") return undefined;
      const root = listAgents(ctx).find((candidate) => candidate.id === rootId);
      if (root !== undefined) return { root, id: agent.id, role: "teammate", name: record[0] };
      return { root: { id: rootId, status: "inactive", session: { header: { cwd: store.rootCwd ?? agent.session?.header?.cwd } } }, id: agent.id, role: "teammate", name: record[0] };
    }
  } catch { /* no sidecar directory yet */ }
  const service = teamService(ctx);
  if (service !== undefined && typeof service.tryMembership === "function") {
    try {
      const membership = service.tryMembership(agent);
      if (membership !== undefined) return membership;
    } catch {
      /* conductor children are not kernel Team members */
    }
  }
  // A conductor teammate is a continuable child, not a kernel roster entry.
  // Only a child recorded in our sidecar may inherit its Lead's tool scope.
  const parentId = agent.session?.header?.parentSession;
  if (typeof parentId === "string" && parentId !== "") {
    const parent = listAgents(ctx).find((candidate) => candidate.id === parentId);
    if (parent !== undefined) {
      const record = Object.entries(readStore(parentId).members ?? {}).find(([, entry]) => entry?.childId === agent.id && entry?.deleted !== true);
      if (record !== undefined) return { root: parent, id: agent.id, role: "teammate", name: record[0] };
    }
  }
  // A session without a parent is its own Team root — unless this build still has
  // the kernel roster API, where Team membership is authoritative and an
  // unrostered top-level session must not silently become a Lead. DSH 0.2.2
  // removed those APIs, so `kernelTeamUsable` is false and every top-level
  // session leads its own Team again (the same rule the session engine relies on).
  try {
    if (agent.session?.header?.parentSession === undefined && !kernelTeamUsable(ctx)) {
      return { root: agent, id: agent.id, role: "lead", name: "lead" };
    }
  } catch {
    /* fall through */
  }
  return undefined;
}

/** Current Team member ceiling, from the live roster when possible. */
function maxMembers(ctx) {
  const service = teamService(ctx);
  const rosterMax = finite(service?.roster?.maxMembers);
  if (rosterMax !== undefined && rosterMax >= 1) return rosterMax;
  const configMax = finite(service?.config?.maxMembers);
  if (configMax !== undefined && configMax >= 1) return configMax;
  return FALLBACK_MAX_MEMBERS;
}

// ---------------------------------------------------------------- task board
//
// The kernel Team bundle ships a task board, but it is gone under the conductor
// engine (and it never allowed much). This is our own: the same shape of
// semantics — dependencies, owners, compare-and-set revisions, write-scope
// overlap warnings — stored in the sidecar, so it survives restarts and works in
// both engines.

// `review` is a real state: a member finishing a task does not decide that it is
// done — the Lead does. Only the Lead's approval moves a task to `done`.
const TASK_STATES = new Set(["pending", "in_progress", "review", "done"]);

/** Every task of one Team. */
function taskList(store) {
  return Object.values(store?.tasks ?? {});
}

/** Dependencies that are not done yet. */
function taskBlockers(task, store) {
  return (task.deps ?? []).filter((dep) => store?.tasks?.[dep]?.status !== "done");
}

/**
 * File hints overlap when one path is a prefix of the other.
 *
 * Pure string comparison on normalised separators/case: the point is a warning,
 * never a veto, so being slightly conservative is acceptable.
 */
function pathsOverlap(left, right) {
  const a = String(left).replace(/\\/g, "/").toLowerCase();
  const b = String(right).replace(/\\/g, "/").toLowerCase();
  if (a === "" || b === "") return false;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** In-progress tasks whose file hints overlap this task's hints. */
function overlappingTasks(task, store) {
  const files = Array.isArray(task.files) ? task.files : [];
  if (files.length === 0) return [];
  return taskList(store).filter((other) => {
    if (other.id === task.id || other.status !== "in_progress") return false;
    const otherFiles = Array.isArray(other.files) ? other.files : [];
    if (otherFiles.length === 0) return false;
    return otherFiles.some((one) => files.some((two) => pathsOverlap(one, two)));
  });
}

/** Next free short task id. */
function nextTaskId(store) {
  let index = 1;
  while (store?.tasks?.[`t${index}`] !== undefined) index += 1;
  return `t${index}`;
}

/** One task, or a clear error. */
function requireTask(store, taskId) {
  const task = store?.tasks?.[taskId];
  if (task === undefined) throw new Error(`task "${taskId}" does not exist`);
  return task;
}

/**
 * Compare-and-set guard.
 *
 * Mutations REQUIRE the revision the caller last saw: two members editing from
 * stale copies is exactly what silently overwrites work.
 */
function assertRevision(task, expected) {
  if (!Number.isInteger(expected)) {
    throw new Error(`expected_revision is required to change task "${task.id}" (current revision is ${task.revision}); call team_task_list first`);
  }
  if (task.revision !== expected) {
    throw new Error(`task "${task.id}" changed since revision ${expected} (now ${task.revision}); call team_task_list and retry with the current revision`);
  }
}

/** Persist one task revision. */
function saveTask(rootId, store, task) {
  const next = { ...task, revision: (task.revision ?? 0) + 1, updatedAt: new Date().toISOString() };
  writeStore(rootId, { ...store, tasks: { ...store.tasks, [next.id]: next } });
  return next;
}

/** Create a task. */
function createTask(rootId, store, input, by) {
  const id = nextTaskId(store);
  const deps = Array.isArray(input.deps) ? input.deps.filter((dep) => typeof dep === "string" && dep.trim() !== "") : [];
  for (const dep of deps) {
    if (store?.tasks?.[dep] === undefined) throw new Error(`dependency "${dep}" does not exist`);
    if (dep === id) throw new Error("a task cannot depend on itself");
  }
  const task = {
    id,
    title: String(input.title ?? "").trim(),
    details: typeof input.details === "string" && input.details.trim() !== "" ? input.details.trim() : null,
    // What "done" means. Kept separate from `details` so the board can show a
    // completion bar nobody has to interpret.
    acceptance: typeof input.acceptance === "string" && input.acceptance.trim() !== "" ? input.acceptance.trim() : null,
    createdBy: by ?? null,
    createdVia: input.createdVia ?? "model",
    deps,
    files: Array.isArray(input.files) ? input.files.filter((file) => typeof file === "string") : [],
    priority: Number.isInteger(input.priority) ? input.priority : 0,
    status: "pending",
    owner: null,
    assignedBy: null,
    // Who holds it, when they took it, and how it got there. Without this the board
    // could say "owner: alpha" but not "alpha took it 3 minutes ago by itself".
    claimedBy: null,
    claimedAt: null,
    claimKind: null,
    completedBy: null,
    completedAt: null,
    revision: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    history: [{ at: new Date().toISOString(), action: "add", by }]
  };
  if (task.title === "") throw new Error("a task needs a non-empty title");
  return saveTask(rootId, store, task);
}

/**
 * One mutation, always revision-checked.
 *
 * `claim` enforces readiness, so a blocked task cannot be picked up by accident
 * (the kernel behaves the same way, and the model relies on it).
 */
function mutateTask(rootId, store, request, by) {
  const task = requireTask(store, request.taskId);
  assertRevision(task, request.expectedRevision);
  const history = (current) => [...(current.history ?? []).slice(-19), { at: new Date().toISOString(), action: request.action, by }];
  switch (request.action) {
    case "claim": {
      if (task.status === "done") throw new Error(`task "${task.id}" is already done`);
      // Idempotent for the current owner: the auto-dispatcher claims in the
      // member's name before waking it, so the member's own claim must be a no-op
      // rather than "owned by …; release or reassign it first".
      if (task.owner !== null) {
        if (task.owner !== by) throw new Error(`task "${task.id}" is owned by "${task.owner}"; release or reassign it first`);
        return task;
      }
      const blockers = taskBlockers(task, store);
      if (blockers.length > 0) throw new Error(`task "${task.id}" is blocked by ${blockers.join(", ")}`);
      return saveTask(rootId, store, {
        ...task,
        status: "in_progress",
        owner: by,
        assignedBy: request.assignedBy ?? "claim",
        claimedBy: by,
        claimedAt: new Date().toISOString(),
        claimKind: request.assignedBy === "auto" ? "auto" : "claim",
        completedBy: null,
        completedAt: null,
        history: history(task)
      });
    }
    case "assign": {
      const owner = typeof request.owner === "string" && request.owner.trim() !== "" ? request.owner.trim() : "";
      if (owner === "") throw new Error("action=assign requires owner");
      if (task.status === "done") throw new Error(`task "${task.id}" is already done`);
      if (task.status === "review") throw new Error(`task "${task.id}" is awaiting the Lead's review; approve or reject it first`);
      const blockers = taskBlockers(task, store);
      if (blockers.length > 0) throw new Error(`task "${task.id}" is blocked by ${blockers.join(", ")}`);
      return saveTask(rootId, store, {
        ...task,
        owner,
        assignedBy: request.assignedBy ?? "assign",
        status: "in_progress",
        claimedBy: owner,
        claimedAt: new Date().toISOString(),
        claimKind: request.assignedBy === "auto" ? "auto" : "assign",
        completedBy: null,
        completedAt: null,
        history: history(task)
      });
    }
    case "complete": {
      if (task.status !== "in_progress" || task.owner === null) throw new Error(`task "${task.id}" must be claimed or assigned before completion`);
      if (task.owner !== by && by !== "lead") throw new Error(`task "${task.id}" is owned by "${task.owner}"`);
      const at = new Date().toISOString();
      const report = typeof request.report === "string" && request.report.trim() !== "" ? request.report.trim() : null;
      // A member's completion is a *submission*, not a verdict: it moves to
      // `review` and the Lead has to approve. The Lead finishing its own task
      // skips review, because there is nobody above it to review.
      const status = by === "lead" ? "done" : "review";
      return saveTask(rootId, store, {
        ...task,
        status,
        completedBy: by ?? null,
        completedAt: at,
        reviewRequestedAt: status === "review" ? at : null,
        report,
        history: history(task)
      });
    }
    case "approve": {
      if (task.status !== "review") throw new Error(`task "${task.id}" is not waiting for review`);
      if (by !== "lead") throw new Error("only the Lead can approve a finished task");
      const note = typeof request.review_note === "string" && request.review_note.trim() !== "" ? request.review_note.trim() : null;
      return saveTask(rootId, store, {
        ...task,
        status: "done",
        approvedBy: by,
        approvedAt: new Date().toISOString(),
        reviewNote: note,
        history: history(task)
      });
    }
    case "reject": {
      if (task.status !== "review") throw new Error(`task "${task.id}" is not waiting for review`);
      if (by !== "lead") throw new Error("only the Lead can reject a finished task");
      const note = typeof request.review_note === "string" && request.review_note.trim() !== "" ? request.review_note.trim() : null;
      if (note === null) throw new Error("action=reject needs review_note: say what must change");
      return saveTask(rootId, store, {
        ...task,
        status: "in_progress",
        approvedBy: null,
        approvedAt: null,
        reviewNote: note,
        reviewRequestedAt: null,
        completedBy: null,
        completedAt: null,
        history: history(task)
      });
    }
    case "release":
      if (task.status !== "in_progress") throw new Error(`task "${task.id}" is not in progress`);
      if (task.owner !== by && by !== "lead") throw new Error(`task "${task.id}" is owned by "${task.owner}"`);
      return saveTask(rootId, store, {
        ...task,
        status: "pending",
        owner: null,
        assignedBy: null,
        claimedBy: null,
        claimedAt: null,
        claimKind: null,
        history: history(task)
      });
    case "reopen":
      if (task.status !== "done") throw new Error(`task "${task.id}" is not done`);
      return saveTask(rootId, store, {
        ...task,
        status: task.owner === null ? "pending" : "in_progress",
        completedBy: null,
        completedAt: null,
        approvedBy: null,
        approvedAt: null,
        reviewRequestedAt: null,
        history: history(task)
      });
    case "cancel":
      return saveTask(rootId, store, {
        ...task,
        status: "done",
        owner: null,
        assignedBy: null,
        claimedBy: null,
        claimedAt: null,
        claimKind: null,
        cancelled: true,
        history: history(task)
      });
    case "edit": {
      const patch = {};
      if (typeof request.details === "string") patch.details = request.details;
      if (Array.isArray(request.files)) patch.files = request.files.filter((file) => typeof file === "string");
      if (Number.isInteger(request.priority)) patch.priority = request.priority;
      return saveTask(rootId, store, { ...task, ...patch, history: history(task) });
    }
    default:
      throw new Error(`unsupported task action "${String(request.action)}"`);
  }
}

/** Board view: active tasks with readiness, blockers and overlap warnings. */
function taskBoard(store) {
  const tasks = taskList(store).filter((task) => TASK_STATES.has(task.status));
  const active = tasks.filter((task) => task.status !== "done");
  return {
    total: tasks.length,
    active: active.length,
    tasks: tasks
      .slice()
      .sort((left, right) => (right.priority ?? 0) - (left.priority ?? 0) || String(left.createdAt).localeCompare(String(right.createdAt)))
      .map((task) => {
        const blockers = taskBlockers(task, store);
        const overlaps = overlappingTasks(task, store).map((other) => other.id);
        const holder = task.owner === null || task.owner === undefined ? undefined : store?.members?.[task.owner];
        return {
          id: task.id,
          title: task.title,
          details: task.details ?? null,
          acceptance: task.acceptance ?? null,
          status: task.status,
          owner: task.owner ?? null,
          // Readable identity next to the durable name: alias if the member has one,
          // plus the session id so a reader can open the conversation.
          ownerLabel: holder?.alias ?? task.owner ?? null,
          ownerSessionId: holder?.childId ?? null,
          claimedBy: task.claimedBy ?? null,
          claimedAt: task.claimedAt ?? null,
          claimKind: task.claimKind ?? null,
          completedBy: task.completedBy ?? null,
          completedAt: task.completedAt ?? null,
          report: task.report ?? null,
          reviewRequestedAt: task.reviewRequestedAt ?? null,
          approvedBy: task.approvedBy ?? null,
          approvedAt: task.approvedAt ?? null,
          reviewNote: task.reviewNote ?? null,
          createdBy: task.createdBy ?? null,
          createdVia: task.createdVia ?? null,
          assignedBy: task.assignedBy ?? null,
          priority: task.priority ?? 0,
          deps: task.deps ?? [],
          files: task.files ?? [],
          ready: task.status === "pending" && blockers.length === 0,
          blockedBy: blockers,
          overlaps,
          revision: task.revision,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt
        };
      })
  };
}

/**
 * Pick the next task the dispatcher may hand out, and the member to give it to.
 *
 * Rules (kept deliberately simple and explainable):
 *   - only ready, unowned, pending tasks;
 *   - highest priority first, then oldest;
 *   - skip tasks whose file hints overlap another in-progress task (two writers on
 *     the same files is the classic way to corrupt work);
 *   - only idle members (a running member is already busy);
 *   - skip members whose measured context pressure is near_saturated/over.
 */
function pickAutoAssignment(ctx, options, store, rows) {
  const candidates = taskList(store)
    .filter((task) => task.status === "pending" && (task.owner ?? null) === null)
    .filter((task) => taskBlockers(task, store).length === 0)
    .sort((left, right) => (right.priority ?? 0) - (left.priority ?? 0) || String(left.createdAt).localeCompare(String(right.createdAt)));
  const task = candidates.find((candidate) => overlappingTasks(candidate, store).length === 0);
  if (task === undefined) return undefined;
  // Board-level busy: a member whose last turn ended still owns its unfinished
  // task, and handing it another one would stack work on a half-done item.
  const busyOwners = new Set(
    taskList(store)
      .filter((entry) => entry.status === "in_progress" && typeof entry.owner === "string" && entry.owner !== "")
      .map((entry) => entry.owner)
  );
  const member = rows.find((row) => {
    if (row.role !== "teammate") return false;
    const record = store.members[row.name] ?? {};
    if (record.deleted === true || record.retired === true) return false;
    if (busyOwners.has(row.name)) return false;
    return row.status !== "running";
  });
  if (member === undefined) return undefined;
  return { task, member, record: store.members[member.name] ?? {} };
}

/** Brief handed to a member when the dispatcher assigns it a task. */
function autoAssignBrief(task) {
  const files = Array.isArray(task.files) && task.files.length > 0 ? `\nFiles you will touch: ${task.files.join(", ")}` : "";
  const details = typeof task.details === "string" && task.details.trim() !== "" ? `\n\n${task.details}` : "";
  return (
    `You have been assigned shared task ${task.id}: ${task.title}${details}${files}\n\n` +
    `It is already claimed in your name (revision ${task.revision}); do not claim it again. ` +
    `When finished call team_task_update(task_id="${task.id}", action="complete", expected_revision=<current revision from team_task_list>).`
  );
}

/** Wake a member with a message through the subagent seam. */
async function wakeMember(ctx, caller, memberId, text, options) {
  if (sessionEngine(options)) {
    await promptSession(ctx, caller, memberId, text, undefined);
    return true;
  }
  const subagents = subagentService(ctx);
  if (subagents === undefined || typeof subagents.sendMessage !== "function") return false;
  if (typeof memberId !== "string" || memberId === "") return false;
  await subagents.sendMessage(caller, memberId, [{ type: "text", text }], {});
  return true;
}

/**
 * Tell the Lead that a member submitted work for review.
 *
 * A submission nobody is told about is the same as no submission, so this is part
 * of the `complete` mutation rather than something the member has to remember to
 * do. Delivery goes through the same seams the rest of the plugin uses: an
 * independent session is prompted, a continuable child messages its parent.
 */
async function notifyLeadReview(ctx, options, membership, caller, task, signal) {
  const lead = membership.root;
  const leadId = typeof lead?.id === "string" ? lead.id : undefined;
  if (leadId === undefined) return { delivered: false, reason: "the Lead agent is not live" };
  const text = [
    `任务 ${task.id} 已完成，请审议：${task.title}`,
    task.report === null || task.report === undefined ? "（成员未附报告）" : `报告：${task.report}`,
    task.acceptance === null || task.acceptance === undefined ? "（未写完成标准）" : `完成标准：${task.acceptance}`,
    `通过：team_task_update(task_id="${task.id}", action="approve", expected_revision=${task.revision})`,
    `退回：team_task_update(task_id="${task.id}", action="reject", review_note="...", expected_revision=${task.revision})`
  ].join("\n");
  try {
    if (sessionEngine(options)) {
      await promptSession(ctx, caller ?? lead, leadId, text, signal);
      return { delivered: true, channel: "session" };
    }
    const subagents = subagentService(ctx);
    if (typeof subagents?.sendMessage === "function" && caller !== undefined) {
      await subagents.sendMessage(caller, leadId, [{ type: "text", text }], {});
      return { delivered: true, channel: "subagent" };
    }
    return { delivered: false, reason: "no delivery channel to the Lead" };
  } catch (error) {
    return { delivered: false, reason: messageOf(error) };
  }
}

/** One dispatcher tick.
 *
 * Deliberately small: at most `maxPerTick` assignments, and every assignment is a
 * revision-checked claim taken BEFORE the member is woken, so a failed wake
 * releases the task instead of leaving it stuck in_progress.
 */
/**
 * When one member last delivered something to its Lead.
 *
 * Used by the watchdog: a member turn that completed without a delivery is exactly
 * the case the user cares about ("a teammate solved it and the Lead never heard"),
 * so it must be detectable without the member remembering to report.
 */
const memberDeliveries = new WeakMap();

/** Note that `agent` told its Lead something at `at` (ms epoch). */
function markLeadDelivery(agent, at = Date.now()) {
  if (agent === null || agent === undefined || typeof agent !== "object") return;
  try {
    memberDeliveries.set(agent, at);
  } catch {
    /* a non-object agent cannot be tracked */
  }
}

/**
 * Relay "this member finished a turn but never reported" to the Lead.
 *
 * Runs from the dispatcher tick, which is the only place with a Lead agent and a
 * list of live members. Coalesced per member so a multi-turn worker cannot spam.
 */
async function relayUnreportedTurns(ctx, state, caller, rows) {
  if (state.options.relayMemberCompletions === false) return 0;
  const coalesceMs = Math.max(5000, Math.round(finite(state.options.relayCoalesceMs) ?? 60000));
  const seen = state.relayedTurns ?? (state.relayedTurns = new Map());
  const relayedAt = state.relayedAt ?? (state.relayedAt = new Map());
  let relays = 0;
  for (const row of rows) {
    if (row.role !== "teammate") continue;
    const agent = liveAgent(ctx, row.id);
    if (agent === undefined) continue;
    let turn;
    try {
      turn = lastTurnOf(agent.session);
    } catch {
      continue;
    }
    if (turn === null || turn.kind !== "completed" || turn.turn === null || turn.at === null) continue;
    const previous = seen.get(row.id);
    if (previous !== undefined && previous >= turn.turn) continue;
    // A delivery after the turn ended means the member did report; remember the
    // turn so the same completion is not examined again.
    const deliveredAt = memberDeliveries.get(agent) ?? 0;
    if (deliveredAt >= turn.at) {
      seen.set(row.id, turn.turn);
      continue;
    }
    const last = relayedAt.get(row.id) ?? 0;
    if (Date.now() - last < coalesceMs) continue;
    const message = [
      `成员 ${row.name} 完成了第 ${turn.turn} 轮工作，但没有主动向 Lead 汇报。`,
      "这是插件的兜底转达：请打开它的会话核对产出，或直接追问/派下一个任务。"
    ].join("\n");
    try {
      await promptSession(ctx, caller, caller.id, message);
      seen.set(row.id, turn.turn);
      relayedAt.set(row.id, Date.now());
      relays += 1;
    } catch {
      /* retry on the next tick */
    }
  }
  return relays;
}

async function autoAssignTick(ctx, state) {
  const options = state.options;
  const auto = options.autoAssign ?? {};
  let callers;
  try {
    callers = listAgents(ctx).filter((agent) => membershipOf(ctx, agent)?.role === "lead");
  } catch {
    return { assigned: 0, relayed: 0, reason: "no lead agent" };
  }
  // The watchdog runs even when dispatch is off: "a member finished and the Lead
  // was never told" is a delivery problem, not a scheduling one.
  let relayed = 0;
  for (const caller of callers) {
    try {
      relayed += await relayUnreportedTurns(ctx, state, caller, rowsFor(ctx, caller, options));
    } catch {
      /* one bad roster must not stop the rest of the tick */
    }
  }
  if (auto.enabled !== true) return { assigned: 0, relayed, reason: "disabled" };
  if (callers.length === 0) return { assigned: 0, relayed, reason: "no lead agent" };
  let assigned = 0;
  const limit = Math.max(1, Math.min(5, Math.round(finite(auto.maxPerTick) ?? 1)));
  for (const caller of callers) {
    const rootId = caller.id;
    const rows = rowsFor(ctx, caller, options);
    for (let attempt = 0; attempt < limit; attempt += 1) {
    const store = readStore(rootId);
    const picked = pickAutoAssignment(ctx, options, store, rows);
    if (picked === undefined) break;
    let claimed;
    try {
      claimed = mutateTask(rootId, store, {
        taskId: picked.task.id,
        action: "claim",
        expectedRevision: picked.task.revision,
        assignedBy: "auto"
      }, picked.member.name);
    } catch (error) {
      state.stats.autoAssignFailures = (state.stats.autoAssignFailures ?? 0) + 1;
      break;
    }
    let woke = false;
    try {
      woke = await wakeMember(ctx, caller, picked.member.id, autoAssignBrief(claimed), options);
    } catch {
      woke = false;
    }
    if (!woke) {
      // Roll the claim back: an assigned task nobody was told about would look
      // in_progress forever and block the write-scope rule for others.
      try {
        mutateTask(rootId, readStore(rootId), {
          taskId: claimed.id,
          action: "release",
          expectedRevision: claimed.revision
        }, picked.member.name);
      } catch {
        /* best effort */
      }
      state.stats.autoAssignFailures = (state.stats.autoAssignFailures ?? 0) + 1;
      break;
    }
    assigned += 1;
    state.stats.autoAssigned = (state.stats.autoAssigned ?? 0) + 1;
    }
  }
  return { assigned, relayed };
}

/** Runtime members visible to one caller: the service view when present. */
function memberRows(ctx, caller) {
  const service = teamService(ctx);
  if (service !== undefined && typeof service.listMembers === "function") {
    try {
      const rows = service.listMembers(caller);
      if (Array.isArray(rows)) return rows;
    } catch {
      /* degrade to the local view */
    }
  }
  const rows = [{ id: caller.id, name: "lead", role: "lead", status: caller.status === "running" ? "running" : "inactive", diagnostics: [] }];
  for (const agent of listAgents(ctx)) {
    let parent;
    try {
      parent = agent.session?.header?.parentSession;
    } catch {
      continue;
    }
    if (parent !== caller.id) continue;
    rows.push({
      id: agent.id,
      name: `child-${String(agent.id).slice(0, 8)}`,
      role: "teammate",
      status: agent.status === "running" ? "running" : "inactive",
      diagnostics: []
    });
  }
  return rows;
}

/** Every live Agent in the registry, tolerating a missing service. */
function listAgents(ctx) {
  try {
    const agents = ctx.get("agents");
    if (agents !== undefined && typeof agents.list === "function") return agents.list() ?? [];
  } catch {
    /* ignore */
  }
  return [];
}

/**
 * Resolve one service the way the shipped profile actually mounts it.
 *
 * Several host services (`subagents`, `compaction`) are mounted inside an
 * `isolate:` group that an Agent is created under, so they are reachable from
 * that Agent's scoped context while the plugin's own context reports them
 * absent. Looking in both scopes is what makes the conductor work on a real
 * profile instead of only under the fake context in tests.
 */
function resolveService(ctx, serviceName, agent) {
  try {
    const direct = ctx.get(serviceName);
    if (direct !== undefined && direct !== null) return { service: direct, scope: "plugin" };
  } catch {
    /* fall through to the agent scope */
  }
  if (agent !== undefined && agent !== null) {
    try {
      const scoped = agent.ctx?.get?.(serviceName);
      if (scoped !== undefined && scoped !== null) return { service: scoped, scope: "agent" };
    } catch {
      /* ignore */
    }
  }
  return { service: undefined, scope: undefined };
}

/** Compaction service, from whichever scope publishes it. */
function compactionService(ctx, agent) {
  return resolveService(ctx, "compaction", agent);
}

/** Look up one live Agent by id, tolerating a missing service. */
function liveAgent(ctx, id) {
  if (id === undefined) return undefined;
  try {
    return ctx.get("agents")?.get?.(id);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// context pressure (issue 1: saturation must be visible before re-waking)
// ---------------------------------------------------------------------------

/** Last durably routed provider/model for one session. */
function routedTarget(session) {
  try {
    const config = session?.requestHeader?.()?.config;
    if (typeof config?.provider === "string" && typeof config?.model === "string") {
      return { provider: config.provider, model: config.model };
    }
  } catch {
    /* ignore */
  }
  try {
    const total = Number(session?.seq ?? 0);
    for (let index = total - 1; index >= 0; index -= 1) {
      const event = session.eventAt(index);
      if (event?.type !== "request/header") continue;
      const config = event.data?.header?.config;
      if (typeof config?.provider === "string" && typeof config?.model === "string") {
        return { provider: config.provider, model: config.model };
      }
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

/**
 * The last completed turn of one session, from its own log.
 *
 * `idle-ready` alone cannot tell "finished a task, waiting for review" from "the
 * last turn blew up and the tool call never landed" — both look idle. The session
 * log does know: a `turn/end` carries `reason.kind` of
 * `completed` | `error` | `aborted` | `blocked` (measured across the local logs).
 * Scanned backwards with a bound, because this runs for every member in a list.
 */
function lastTurnOf(session, budget = 400) {
  try {
    const total = Number(session?.seq ?? 0);
    if (!Number.isFinite(total) || total <= 0) return null;
    const floor = Math.max(0, total - budget);
    for (let index = total - 1; index >= floor; index -= 1) {
      const event = session.eventAt(index);
      if (event?.type !== "turn/end") continue;
      const reason = event.data?.reason ?? {};
      const kind = typeof reason.kind === "string" ? reason.kind : "unknown";
      const error = reason.error ?? reason.reason ?? undefined;
      return {
        turn: Number.isFinite(event.data?.turn) ? event.data.turn : null,
        kind,
        error: typeof error?.message === "string" ? error.message.slice(0, 300) : null,
        code: typeof error?.code === "string" ? error.code : null,
        at: Number.isFinite(event.time) ? event.time : null
      };
    }
  } catch {
    /* an unreadable session simply has no last-turn information */
  }
  return null;
}

/**
 * What a member is actually doing.
 *
 * `idle-ready` means "free and healthy"; every other value exists so a human (and
 * the model) never has to guess why an idle member is not taking work.
 */
function availabilityOf({ role, status, record, lastTurn, hasReview }) {
  if (role !== "teammate") return "lead";
  if (record?.deleted === true) return "deleted";
  if (record?.retired === true) return "retired";
  if (status === "running") return "working";
  if (lastTurn?.kind === "error") return "error";
  if (lastTurn?.kind === "blocked") return "blocked";
  if (hasReview === true) return "awaiting-review";
  return "idle-ready";
}

/** Read one persisted session through a short-lived handle. */
async function readPersistedSession(persistence, id, signal) {
  const handle = await persistence.open(id, "read", { signal });
  try {
    const { events } = await handle.read(0, undefined, { signal });
    return { header: handle.header, inheritedEventCount: handle.inheritedEventCount, events };
  } finally {
    await handle.close();
  }
}

/**
 * Build a detached (never-entered) replica of one unloaded child session so the
 * token meter can be pointed at it. Returns undefined when the session cannot
 * be read or restored — measurement is then reported as unknown instead of
 * guessed.
 */
async function detachedSession(ctx, id, signal) {
  const persistence = ctx.get("sessionPersistence");
  const sessions = ctx.get("sessions");
  if (persistence === undefined || sessions === undefined || typeof sessions.prepare !== "function") return undefined;
  try {
    if (typeof sessions.get === "function" && sessions.get(id) !== undefined) return undefined;
  } catch {
    /* the store lookup is advisory */
  }
  const stored = await readPersistedSession(persistence, id, signal);
  if (!Array.isArray(stored.events) || stored.events.length === 0) return undefined;
  if (stored.events.length > 40000) return undefined;
  // `eventState` routes through `Session.fromRestore(sessionId, seed, options.meta, …)`,
  // which validates `options.meta` as the *complete* session header — the
  // `prepare` path that fills a header from a partial `meta` is skipped in that
  // branch. A partial meta therefore fails with
  // `session header version must be 4, got undefined` (observed live). Reuse the
  // persisted header and only supply what a restored session needs.
  const persisted = stored.header !== null && typeof stored.header === "object" ? stored.header : {};
  const persistedCreatedAt = persisted.createdAt;
  const meta = {
    // P5: pass the persisted session-format version through instead of pinning
    // 4 (a future v5 kernel would otherwise degrade every cold measurement to
    // `unknown`), and require a non-negative safe integer like
    // `validateSessionHeader` does (dsh-session/lib/index.js:1043).
    version: Number.isSafeInteger(persisted.version) && persisted.version >= 1 ? persisted.version : 4,
    id,
    createdAt: Number.isSafeInteger(persistedCreatedAt) && persistedCreatedAt >= 0 ? persistedCreatedAt : Date.now(),
    isSeeded: persisted.isSeeded === true,
    ...(typeof persisted.cwd === "string" && persisted.cwd.length > 0 ? { cwd: persisted.cwd } : {}),
    ...(persisted.parentSession === undefined ? {} : { parentSession: persisted.parentSession }),
    ...(persisted.origin === undefined ? {} : { origin: persisted.origin }),
    ...(persisted.delegationDepth === undefined ? {} : { delegationDepth: persisted.delegationDepth }),
    ...(persisted.agentPreset === undefined ? {} : { agentPreset: persisted.agentPreset })
  };
  return sessions.prepare(id, {
    seed: stored.events,
    meta,
    inheritedEventCount: stored.inheritedEventCount,
    eventState: "detached"
  });
}

/** Route one provider/model pair to its context window, when the adapter knows it. */
async function contextWindowOf(ctx, target, signal, options) {
  const configured = finite(options?.defaultContextWindow);
  if (target === undefined) return configured;
  const llm = ctx.get("llm");
  if (llm === undefined || typeof llm.resolveModelInfo !== "function") return configured;
  try {
    const info = await llm.resolveModelInfo(target.provider, target.model, signal);
    const window = finite(info?.context?.contextWindow);
    return window !== undefined && window > 0 ? window : configured;
  } catch {
    return configured;
  }
}

/**
 * The binding pressure budget for one member: the tighter of the routed model
 * window and an explicitly declared per-member budget. A declared budget above
 * the window can never be reached, so it must not mask window pressure.
 */
function effectiveBudget(contextWindow, tokenBudget) {
  const candidates = [contextWindow, tokenBudget].filter((value) => value !== undefined && value > 0);
  return candidates.length === 0 ? undefined : Math.min(...candidates);
}

/** Classify one measured token count against a window and an explicit budget. */
function saturationLevel(tokens, contextWindow, tokenBudget) {
  if (tokens === undefined || tokens <= 0) return "unknown";
  const budget = effectiveBudget(contextWindow, tokenBudget);
  if (budget !== undefined && budget > 0) {
    const ratio = tokens / budget;
    if (ratio >= RATIO_OVER) return "over";
    if (ratio >= RATIO_NEAR_SATURATED) return "near_saturated";
    if (ratio >= RATIO_WATCH) return "watch";
    return "ok";
  }
  if (tokens >= TOKENS_OVER) return "over";
  if (tokens >= TOKENS_NEAR_SATURATED) return "near_saturated";
  if (tokens >= TOKENS_WATCH) return "watch";
  return "ok";
}

/**
 * Measure one member's current request pressure.
 *
 * Live members are measured on their own session. Unloaded members are
 * measured on a detached replica of their persisted log, so a Lead can see
 * that a cold teammate is already full *before* waking it. Anything that
 * cannot be read is reported as unknown rather than estimated.
 */
async function measureMember(ctx, member, options, signal) {
  const live = liveAgent(ctx, member.id);
  let session = live?.session;
  let source = live === undefined ? "unloaded" : "live";
  if (session === undefined) {
    try {
      const detached = await detachedSession(ctx, member.id, signal);
      if (detached !== undefined) {
        session = detached;
        source = "persisted";
      }
    } catch (error) {
      return { known: false, source: "unreadable", detail: String(error?.message ?? error).slice(0, 200) };
    }
  }
  if (session === undefined) return { known: false, source };
  const meter = ctx.get("tokenMeter");
  if (meter === undefined || typeof meter.measure !== "function") return { known: false, source, detail: "tokenMeter unavailable" };
  let measurement;
  try {
    measurement = meter.measure(session);
  } catch (error) {
    return { known: false, source, detail: String(error?.message ?? error).slice(0, 200) };
  }
  const tokens = finite(measurement?.totalTokens);
  const target = routedTarget(session);
  const contextWindow = await contextWindowOf(ctx, target, signal, options);
  const tokenBudget = finite(member.tokenBudget);
  const budget = effectiveBudget(contextWindow, tokenBudget);
  return {
    known: tokens !== undefined,
    source,
    tokens: tokens ?? null,
    contextWindow: contextWindow ?? null,
    tokenBudget: tokenBudget !== undefined && tokenBudget > 0 ? tokenBudget : null,
    ratio: budget !== undefined && budget > 0 && tokens !== undefined ? round(tokens / budget) : null,
    remaining: budget !== undefined && budget > 0 && tokens !== undefined ? Math.max(0, Math.round(budget - tokens)) : null,
    level: saturationLevel(tokens, contextWindow, tokenBudget),
    routed: target ?? null
  };
}

// ---------------------------------------------------------------------------
// settlement notice ledger (issue 4: repeated closing messages)
// ---------------------------------------------------------------------------

/** Text blocks of one model-visible message, concatenated. */
function textOf(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text")
    .map((block) => block.text)
    .join("\n");
}

/**
 * Cached notice scan for one session.
 *
 * `team_overview` is a cheap call the Lead is expected to make often, but a
 * full scan walks every event from 0 to `session.seq`. The cache is keyed by
 * the session object and validated by `seq`, so an appended notice invalidates
 * it and a session that gains no events is never rescanned.
 */
const ledgerCache = new WeakMap();

/** Every settlement notice in one session log, newest last (cached by seq). */
function ledgerEntries(session) {
  if (session === undefined) return [];
  let total = 0;
  try {
    total = Number(session.seq ?? 0);
  } catch {
    return [];
  }
  const cached = ledgerCache.get(session);
  if (cached !== undefined && cached.seq === total) return cached.entries;
  const entries = [];
  for (let index = 0; index < total; index += 1) {
    let event;
    try {
      event = session.eventAt(index);
    } catch {
      continue;
    }
    if (event?.type !== "user/message") continue;
    const source = event.data?.source;
    if (source?.kind !== "subagent-settled") continue;
    const body = textOf(event.data);
    entries.push({
      seq: event.seq,
      child: source.senderSessionId ?? null,
      summary: source.summary ?? null,
      digest: digest(body),
      characters: body.length
    });
  }
  ledgerCache.set(session, { seq: total, entries });
  return entries;
}

/**
 * Every runtime-owned settlement notice in one session log, newest last.
 *
 * The notice source carries `kind: "subagent-settled"`, the child session id
 * and the summary line, but **no activation identity** — so this ledger
 * groups by `(child, summary, closing-text digest)` and reports how often each
 * group repeats. Repeats from different activations are legitimate; repeats
 * with nothing in between are the redelivery symptom.
 */
function settlementLedger(session, limit) {
  if (session === undefined) return { total: 0, unique: 0, repeats: [], recent: [] };
  const entries = ledgerEntries(session);
  const groups = new Map();
  for (const entry of entries) {
    const key = `${entry.child}|${entry.summary}|${entry.digest}`;
    const bucket = groups.get(key) ?? [];
    bucket.push(entry);
    groups.set(key, bucket);
  }
  const repeats = [];
  for (const bucket of groups.values()) {
    if (bucket.length < 2) continue;
    repeats.push({
      child: bucket[0].child,
      summary: bucket[0].summary,
      digest: bucket[0].digest,
      count: bucket.length,
      seqs: bucket.map((entry) => entry.seq)
    });
  }
  const recent = entries.slice(Math.max(0, entries.length - (limit ?? 10)));
  return { total: entries.length, unique: groups.size, repeats, recent };
}

// ---------------------------------------------------------------------------
// target resolution (issue 3: subagents were unreachable by name)
// ---------------------------------------------------------------------------

/** Looks like a durable session id rather than a member name. */
function looksLikeSessionId(value) {
  // P6c: a bare 16+ hex run used to be accepted as an id, which turned any
  // member name that happens to be all-hex into a false positive. Real session
  // ids are UUIDs or `session-<n>`, so only those two shapes qualify now.
  return /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|session-\d+)$/iu.test(String(value));
}

/**
 * Reject a conductor name that cannot address exactly this member.
 *
 * `resolveTarget` matches `lead` before any roster lookup, so a name spelled
 * `lead` would be permanently shadowed and unreachable (P3). Durable names and
 * other members' aliases are never reusable, and a name another member already
 * used is refused too.
 */
function assertNameAvailable(store, coreName, wanted) {
  if (wanted.toLowerCase() === "lead") {
    throw new Error('"lead" is the Lead pseudo-row and cannot be used as a teammate name or alias');
  }
  if (wanted === coreName) throw new Error(`"${wanted}" is already this member's durable name`);
  for (const [key, record] of Object.entries(store.members)) {
    if (key === coreName) continue;
    // Archived conductor records keep their name free on purpose: that is the
    // whole difference from the kernel roster.
    if (record?.removedFrom !== undefined || record?.status === "failed") continue;
    if (key === wanted) throw new Error(`the name "${wanted}" is another member's durable name, and durable names are never reusable`);
    if (record?.alias === wanted) throw new Error(`the name "${wanted}" is already this Team's alias for "${key}"`);
    if (Array.isArray(record?.formerNames) && record.formerNames.includes(wanted)) throw new Error(`the name "${wanted}" was used before by "${key}"`);
  }
}

/**
 * Resolve one `target` argument to a delivery destination.
 *
 * Order: the Lead, a roster teammate by durable name, a roster teammate by
 * sidecar alias / former name, a roster row by durable id, a live child agent
 * id, then a bare session-id shape. The last two make non-roster continuable
 * subagents steerable again.
 *
 * The roster-id lookup deliberately precedes the live-agent shortcut: a deleted
 * member that is still resident would otherwise resolve as a bare `child` and
 * escape the tombstone check entirely (found in review).
 */
function resolveTarget(ctx, caller, membership, rows, target) {
  const wanted = String(target ?? "").trim();
  if (wanted.length === 0) throw new Error("target must be a non-empty teammate name, alias, or child session id");
  const store = readStore(membership.root.id);
  const aliases = new Map();
  for (const record of Object.values(store.members)) {
    if (typeof record?.alias === "string" && record.alias.length > 0) aliases.set(record.alias.toLowerCase(), record);
    if (Array.isArray(record?.formerNames)) {
      for (const former of record.formerNames) {
        if (typeof former === "string" && former.length > 0 && !aliases.has(former.toLowerCase())) aliases.set(former.toLowerCase(), record);
      }
    }
  }
  if (wanted.toLowerCase() === "lead") {
    return { kind: "lead", id: membership.root.id, coreName: "lead", alias: null, deleted: false, retired: false };
  }
  /** A tombstoned member is gone for good: refuse instead of half-addressing it. */
  const refuseIfDeleted = (coreName) => {
    const record = store.members[coreName];
    if (record?.deleted === true) {
      throw new Error(`teammate "${coreName}" was deleted (${record.deletedAt ?? "unknown time"}); deletion is irreversible — create a new member with team_member_add`);
    }
    return record;
  };
  for (const row of rows) {
    if (row.role !== "teammate") continue;
    if (row.name === wanted) {
      const record = refuseIfDeleted(row.name);
      return { kind: "teammate", id: row.id, coreName: row.name, alias: record?.alias ?? null, deleted: false, retired: record?.retired === true };
    }
  }
  for (const [alias, record] of aliases) {
    if (alias !== wanted.toLowerCase()) continue;
    if (record.deleted === true) refuseIfDeleted(record.coreName);
    const row = rows.find((candidate) => candidate.name === record.coreName);
    if (row !== undefined) return { kind: "teammate", id: row.id, coreName: row.name, alias: record.alias ?? null, deleted: false, retired: record.retired === true };
  }
  const rowById = rows.find((row) => row.id === wanted);
  if (rowById !== undefined) {
    if (rowById.role === "teammate") {
      const record = refuseIfDeleted(rowById.name);
      return { kind: "teammate", id: rowById.id, coreName: rowById.name, alias: record?.alias ?? null, deleted: false, retired: record?.retired === true };
    }
    return { kind: rowById.role, id: rowById.id, coreName: rowById.name, alias: null, deleted: false, retired: false };
  }
  const live = liveAgent(ctx, wanted);
  if (live !== undefined) return { kind: "child", id: live.id, coreName: String(live.id), alias: null, deleted: false, retired: false };
  if (looksLikeSessionId(wanted)) return { kind: "child", id: wanted, coreName: wanted, alias: null, deleted: false, retired: false };
  const known = rows.filter((row) => row.role === "teammate").map((row) => row.name).join(", ") || "(none)";
  throw new Error(`target "${wanted}" is not a teammate name, a teammate alias, or a child session id (known teammates: ${known})`);
}

/**
 * Refuse a tombstoned roster member addressed by its durable *id*.
 *
 * `resolveTarget` refuses a deleted member by name, but a caller can also
 * address it by its session id — and the roster rows are the only place that
 * maps id → name. A deleted member that is still resident (a release that did
 * not finish) would otherwise resolve as a bare `child` and reach
 * `subagents.sendMessage`, which no guard covers. Non-roster children have no
 * sidecar record, so they are never affected.
 */
function deletedMemberById(ctx, caller, memberId) {
  const membership = membershipOf(ctx, caller);
  if (membership === undefined) return undefined;
  const store = readStore(membership.root.id);
  const archived = Object.entries(store.members).find(([, record]) => record?.deleted === true && record?.childId === memberId);
  if (archived !== undefined) return `teammate "${archived[1].removedFrom ?? archived[0]}" was deleted by dsh-team-conductor; the message was not delivered.`;
  const deletedNames = Object.entries(store.members)
    .filter(([, record]) => record?.deleted === true)
    .map(([name]) => name);
  if (deletedNames.length === 0) return undefined;
  // Engine-agnostic: pick the roster the sidecar actually holds, because this
  // check runs from guards and target resolution where no options are in scope.
  const rows = conductorRecords(store).length > 0 ? conductorRows(ctx, caller, store) : memberRows(ctx, caller);
  for (const row of rows) {
    if (row.id === memberId && deletedNames.includes(row.name)) {
      return `teammate "${row.name}" was deleted by dsh-team-conductor; the message was not delivered.`;
    }
  }
  return undefined;
}

/** Deliver one authored message to a resolved target. */
async function deliver(ctx, caller, resolved, text, signal, options) {
  const content = [{ type: "text", text }];
  if (resolved.id === caller.id) throw new Error("a member cannot send a message to itself");
  if (resolved.retired === true) throw new Error(`teammate "${resolved.coreName}" is retired; restore it before messaging`);
  if (sessionEngine(options) && (resolved.kind === "teammate" || resolved.kind === "lead")) {
    const messageId = await promptSession(ctx, caller, resolved.id, text, signal);
    if (resolved.kind === "lead") markLeadDelivery(caller);
    return { channel: "session", messageId, status: "queued" };
  }
  // Under the conductor engine a member IS a continuable subagent, so the child
  // channel is the correct — and only — delivery path: there is no Team service.
  const conductorMember = conductorEngine(options) && (resolved.kind === "teammate" || resolved.kind === "lead");
  if (!conductorMember && (resolved.kind === "lead" || resolved.kind === "teammate")) {
    // Same dual-scope resolution as the guards: the service may live in the
    // agent scope (isolate groups), and sending must not disagree with what the
    // guard wrapped.
    const { service } = resolveService(ctx, "agentTeams", caller);
    if (service === undefined || typeof service.sendMessage !== "function") {
      throw new Error("Agent Teams service is not mounted; only child-session delivery is available");
    }
    if (resolved.id === caller.id) throw new Error("a member cannot send a message to itself");
    const result = await service.sendMessage(caller, { target: resolved.coreName, content, signal });
    if (resolved.kind === "lead") markLeadDelivery(caller);
    return { channel: "team", messageId: result?.messageId ?? null, status: result?.status ?? null };
  }
  const byId = deletedMemberById(ctx, caller, resolved.id);
  if (byId !== undefined) throw new Error(byId);
  const { service: subagents } = resolveService(ctx, "subagents", caller);
  if (subagents === undefined || typeof subagents.sendMessage !== "function") {
    throw new Error("subagent service is not mounted; cannot reach a child session");
  }
  const messageId = await subagents.sendMessage(caller, resolved.id, content, { signal });
  if (resolved.kind === "lead") markLeadDelivery(caller);
  return { channel: "subagent", messageId: messageId ?? null, status: null };
}

// ---------------------------------------------------------------------------
// tool definitions (plain registry definitions — no @deepseek-ai imports)
// ---------------------------------------------------------------------------

/** Build one registry-ready definition rendered as a single JSON text block. */
function defineConductorTool(definition) {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    output: {
      schema: TEXT_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }]
    },
    async execute(args, exec) {
      assertArgumentShape(definition.name, definition.parameters, args);
      const value = await definition.run(args ?? {}, exec);
      return { text: `${JSON.stringify(value, null, 1)}\n` };
    }
  };
}

/** Argument validation for hand-authored schemas (the runtime does not do it). */
function assertArgumentShape(toolName, schema, args) {
  const problems = validateSubset(schema, args, "");
  if (problems.length > 0) throw new Error(`${toolName}: invalid arguments — ${problems.join("; ")}`);
}

/**
 * Validate a value against the enforced JSON-Schema subset. Deliberately
 * mirrors `dsh-tools`' own checker semantics: declarations are enforced, the
 * root parameter object stays open, and unknown keywords never appear here.
 */
function validateSubset(schema, value, path) {
  const problems = [];
  if (schema === null || typeof schema !== "object") return problems;
  const type = schema.type;
  if (typeof type === "string") {
    const ok = type === "string" ? typeof value === "string"
      : type === "number" ? typeof value === "number" && Number.isFinite(value)
      : type === "integer" ? typeof value === "number" && Number.isInteger(value)
      : type === "boolean" ? typeof value === "boolean"
      : type === "null" ? value === null
      : type === "array" ? Array.isArray(value)
      : type === "object" ? value !== null && typeof value === "object" && !Array.isArray(value)
      : true;
    if (!ok) return [`${path || "args"} must be ${type}`];
  }
  if (Array.isArray(schema.required) && value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const key of schema.required) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) problems.push(`${childPath(path, key)} is required`);
    }
  }
  if (schema.properties !== null && typeof schema.properties === "object" && value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, propertySchema] of Object.entries(schema.properties)) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
      problems.push(...validateSubset(propertySchema, value[key], childPath(path, key)));
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties, key)) problems.push(`${childPath(path, key)} is not allowed`);
      }
    }
  }
  if (schema.type === "array" && Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, index) => problems.push(...validateSubset(schema.items, item, `${path}[${index}]`)));
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    problems.push(`${path || "args"} must be one of ${schema.enum.map((entry) => JSON.stringify(entry)).join("/")}`);
  }
  return problems;
}

/** Join one nested argument path without a trailing separator. */
function childPath(base, key) {
  return base.length === 0 ? String(key) : `${base}.${key}`;
}

/** The four model-facing tools, built once per installed agent scope. */
function buildTools(ctx, options, state) {
  const overview = defineConductorTool({
    name: "team_overview",
    description:
      "One call for the whole Team: roster with aliases, descriptions, priorities and tags, each member's context pressure and saturation level, the member ceiling (used/max/free), and the settlement-notice ledger of this session. Check this before re-waking any teammate.",
    parameters: {
      type: "object",
      properties: {
        include_settlements: { type: "boolean", description: "Include the settlement-notice ledger. Defaults to true." },
        include_children: { type: "boolean", description: "Include live non-roster child agents as addressable targets. Defaults to true." },
        include_pressure: { type: "boolean", description: "Measure every member's context pressure (each unloaded member costs a detached replay of its persisted log). Defaults to true; set false for a cheap roster-only read." }
      },
      additionalProperties: false
    },
    async run(args, exec) {
      const caller = callingAgent(exec.agent, "team_overview");
      const membership = requiredMembership(ctx, caller, "team_overview");
      const rows = rowsFor(ctx, caller, options);
      const store = readStore(membership.root.id);
      // Under the conductor engine the only real limit is the subagent pool;
      // reporting the kernel fallback here would be a ceiling that gates nothing.
      const conductor = conductorEngine(options);
      const poolCap = conductor ? conductorPoolCap(ctx) : undefined;
      const max = sessionEngine(options) ? null : conductor ? poolCap ?? null : maxMembers(ctx);
      const measurePressure = args.include_pressure !== false;
      const records = rows.map((row) => (row.role === "teammate" ? store.members[row.name] ?? {} : {}));
      // Measurements are independent (one detached replay per unloaded member),
      // so run them concurrently instead of serialising N log reads.
      const measurements = await Promise.all(rows.map((row, index) => {
        if (row.role !== "teammate") return { known: true, source: "live", tokens: null, level: "unknown" };
        if (!measurePressure) return { known: false, source: "skipped", tokens: null, level: "unknown" };
        return measureMember(ctx, { id: row.id, tokenBudget: records[index].tokenBudget }, options, signalOf(exec));
      }));
      const members = [];
      for (const [index, row] of rows.entries()) {
        const record = records[index];
        const measured = measurements[index];
        // What the member's own log says about its last turn. `idle-ready` alone
        // cannot distinguish "finished, waiting for review" from "the last turn
        // failed and the tool call never landed".
        const lastTurn = lastTurnOf(liveAgent(ctx, row.id)?.session);
        const reviewTask = Object.values(store.tasks ?? {}).find(
          (task) => task?.status === "review" && task.owner === row.name
        );
        members.push({
          target: row.name,
          displayName: record.alias ?? row.name,
          alias: record.alias ?? null,
          formerNames: Array.isArray(record.formerNames) ? record.formerNames : [],
          role: row.role,
          status: row.status,
          description: record.description ?? row.description ?? null,
          originalDescription: row.description ?? null,
          context: row.context ?? null,
          provider: row.provider ?? null,
          model: modelText(row.model) ?? null,
          priority: record.priority ?? null,
          tags: Array.isArray(record.tags) ? record.tags : [],
          retired: record.retired === true,
          deleted: record.deleted === true,
          deletedAt: record.deletedAt ?? null,
          availability: availabilityOf({
            role: row.role,
            status: row.status,
            record,
            lastTurn,
            hasReview: reviewTask !== undefined
          }),
          // Why a member is idle matters: a failed last turn and a finished task
          // both look "free" without this.
          lastTurn,
          comments: Array.isArray(record.notes) ? record.notes.slice(-3) : [],
          loaded: liveAgent(ctx, row.id) !== undefined,
          contextPressure: measureView(measured),
          diagnostics: [
            ...(Array.isArray(row.diagnostics) ? row.diagnostics : []),
            ...(lastTurn?.kind === "error"
              ? [`last turn failed${lastTurn.code === null ? "" : ` (${lastTurn.code})`}: ${lastTurn.error ?? "no message"}`]
              : lastTurn?.kind === "blocked"
                ? ["last turn ended blocked (nothing was executed)"]
                : reviewTask !== undefined
                  ? [`submitted ${reviewTask.id} and is waiting for the Lead's review`]
                  : [])
          ]
        });
      }
      const teammates = members.filter((member) => member.role === "teammate");
      const rosterIds = new Set(rows.map((row) => row.id));
      const liveChildren = listAgents(ctx).filter((agent) => {
        if (rosterIds.has(agent.id)) return false;
        try {
          // Only this Team's own children are addressable work; another
          // session's subagents belong to a different Lead.
          return agent.session?.header?.parentSession === membership.root.id;
        } catch {
          return false;
        }
      });
      const payload = {
        team: {
          root: membership.root.id,
          caller: { target: membership.name, role: membership.role },
          capacity: {
            used: teammates.length,
            max,
            free: max === null || max === undefined ? null : Math.max(0, max - teammates.length),
            configured: sidecarEngine(options) ? null : finite(teamService(ctx)?.config?.maxMembers) ?? null,
            engine: options.delegationEngine,
            serving: teammates.filter((member) => !member.deleted).length,
            retired: teammates.filter((member) => member.retired && !member.deleted).length,
            deleted: teammates.filter((member) => member.deleted).length,
            failed: teammates.filter((member) => member.status === "failed" && !member.deleted).length,
            full: max === null || max === undefined ? false : teammates.length >= max
          }
        },
        members,
        diagnostics: diagnostics(ctx, state, teammates, caller)
      };
      if (args.include_children !== false) {
        payload.children = liveChildren.map((agent) => childView(ctx, agent, membership));
      }
      if (args.include_settlements !== false) {
        payload.settlements = settlementLedger(liveAgent(ctx, caller.id)?.session, options.maxOverviewNotices);
      }
      payload.guard = {
        // Report what is actually installed: `settlementDedupe` is only true
        // when the wrapper is live on the activation registry.
        settlementDedupe: state.guardStatus === "active",
        settlementDedupeStatus: state.guardStatus ?? "unknown",
        suppressed: state.stats.suppressedNotices,
        blockDeletedTargets: state.deleteGuardStatus === "active",
        blockDeletedTargetsStatus: state.deleteGuardStatus ?? "unknown",
        blockedDeletedSends: state.stats.blockedDeletedSends
      };
      // Members created by an older build are filed into the dedicated workspace
      // here, so a roster read is enough to clean up the sidebar.
      const adopted = await adoptMembers(ctx, options, membership.root.id).catch(() => ({ adopted: 0, workspace: null }));
      if (adopted.adopted > 0 || adopted.titled > 0) {
        payload.memberWorkspace = { title: adopted.workspace, adopted: adopted.adopted, titled: adopted.titled ?? 0 };
      }
      return payload;
    }
  });

  const memberEdit = defineConductorTool({
    name: "team_member_edit",
    description:
      "Edit one Team member: alias, rename, describe, priority, tags, token budget, re-brief, reassign (rename + take the next shared task + receive a fresh brief, so a FINISHED member is reused instead of a new one being created), retire/restore (release or re-arm a member), compact (shrink a saturated member's context) or interrupt. The durable upstream name is immutable — renaming happens in the orchestration layer and the previous name stays addressable. Lead-only for retire, rename/reassign and capacity-affecting actions.",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "Teammate durable name, conductor alias, former name, or child session id." },
        action: {
          type: "string",
          enum: ["alias", "rename", "describe", "priority", "tags", "budget", "model", "rebrief", "reassign", "retire", "restore", "compact", "interrupt"],
          description: "The edit to apply."
        },
        value: { type: "string", description: "New alias / new conductor name (alias/rename/reassign) or description text (describe)." },
        message: { type: "string", description: "Self-contained brief (rebrief/reassign)." },
        tags: { type: "array", items: { type: "string" }, description: "Replacement tag list (action=tags)." },
        priority: { type: "integer", description: "Higher runs first (action=priority)." },
        token_budget: { type: "integer", description: "Per-member context budget in tokens; 0 clears it (action=budget)." },
        task_id: { type: "string", description: "Shared task to hand over (action=reassign); it is reassigned to this member before the brief is sent." },
        compact_first: { type: "boolean", description: "Shrink the member's context before sending the new brief (action=reassign). Defaults to false." }
      },
      required: ["target", "action"],
      additionalProperties: false
    },
    async run(args, exec) {
      const caller = callingAgent(exec.agent, "team_member_edit");
      const membership = requiredMembership(ctx, caller, "team_member_edit");
      const rows = rowsFor(ctx, caller, options);
      const resolved = resolveTarget(ctx, caller, membership, rows, args.target);
      const rootId = membership.root.id;
      const effects = [];
      const warnings = [];
      let record;
      let taskUpdate = null;
      // P6d: report the task hand-over explicitly instead of leaving it implicit
      // in `warnings`. "One call does rename + claim + brief" is the whole point
      // of reassign, so a caller must be able to see that the claim failed while
      // the brief still went out.
      const taskHandover = { attempted: false, ok: false, reason: null };
      switch (args.action) {
        case "alias": {
          requireText(args.value, "value", "alias");
          const wanted = args.value.trim().slice(0, 64);
          // P3: `lead` is matched before the roster, so such an alias would be
          // permanently unreachable; a duplicate alias would be ambiguous.
          assertNameAvailable(readStore(rootId), resolved.coreName, wanted);
          record = updateMemberRecord(rootId, resolved.coreName, (current) => ({ ...current, coreName: resolved.coreName, alias: wanted }));
          effects.push(`alias resolved to "${record.alias}"`);
          break;
        }
        case "rename": {
          requireLead(membership, "rename");
          requireText(args.value, "value", "rename");
          record = renameMember(rootId, resolved.coreName, args.value);
          effects.push(`renamed to "${record.alias}" in the orchestration layer; the durable name stays "${resolved.coreName}" and the previous name(s) still resolve`);
          break;
        }
        case "reassign": {
          requireLead(membership, "reassign");
          if (typeof args.message !== "string" || args.message.trim().length === 0) {
            throw new Error("action=reassign requires message: the self-contained brief for the next task");
          }
          if (typeof args.value === "string" && args.value.trim().length > 0) {
            record = renameMember(rootId, resolved.coreName, args.value);
            effects.push(`renamed to "${record.alias}" for the next task`);
          }
          if (args.compact_first === true) {
            const live = liveAgent(ctx, resolved.id);
            const { service: compaction } = live === undefined ? { service: undefined } : compactionService(ctx, live);
            if (live === undefined) warnings.push("compact_first was requested but the member is not loaded; skipped");
            else if (compaction === undefined || typeof compaction.compactNow !== "function") warnings.push("compact_first was requested but compaction is not mounted in either scope; skipped");
            else {
              try {
                const result = await compaction.compactNow(live, signalOf(exec), `${PLUGIN_ID}:reassign`);
                effects.push(result === null ? "compact_first: no safe useful range" : "compact_first: context shrunk before the new brief");
              } catch (error) {
                warnings.push(`compact_first failed: ${messageOf(error)}`);
              }
            }
          }
          const taskId = typeof args.task_id === "string" && args.task_id.trim().length > 0 ? args.task_id.trim() : undefined;
          if (taskId !== undefined) {
            taskHandover.attempted = true;
            const service = teamService(ctx);
            if (service === undefined || typeof service.getTask !== "function" || typeof service.updateTask !== "function") {
              // No kernel task board: hand the task over on OUR board instead. The
              // reassign flow is supposed to work in both engines, and the sidecar
              // board is engine-agnostic.
              try {
                const live = readStore(rootId);
                const existing = requireTask(live, taskId);
                // The task owner should be the name this member is going to answer
                // to: the rename in the same call, not the durable key.
                const ownerForTask = typeof args.value === "string" && args.value.trim() !== ""
                  ? args.value.trim()
                  : resolved.coreName;
                const updated = mutateTask(rootId, live, {
                  taskId,
                  action: "assign",
                  owner: ownerForTask,
                  expectedRevision: existing.revision
                }, ownerForTask);
                taskUpdate = { id: taskId, revision: updated.revision, ownerName: ownerForTask };
                taskHandover.ok = true;
                effects.push(`shared task ${taskId} handed to "${ownerForTask}" on the conductor board (revision ${updated.revision})`);
              } catch (error) {
                taskHandover.reason = messageOf(error);
                warnings.push(`task hand-over failed: ${messageOf(error)}`);
              }
            } else {
              try {
                const task = service.getTask(caller, taskId);
                const updated = await service.updateTask(caller, {
                  taskId,
                  expectedRevision: task.revision,
                  action: "reassign",
                  owner: resolved.coreName
                });
                taskUpdate = { id: taskId, revision: updated?.revision ?? null, ownerName: updated?.ownerName ?? resolved.coreName };
                taskHandover.ok = true;
                effects.push(`shared task ${taskId} handed to "${resolved.coreName}" (revision ${updated?.revision ?? "?"})`);
              } catch (error) {
                taskHandover.reason = messageOf(error);
                warnings.push(`task hand-over failed: ${messageOf(error)}`);
              }
            }
          }
          const brief = String(args.message);
          const firstLine = brief.split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "";
          const handoff = await deliver(ctx, caller, resolved, brief, signalOf(exec), options);
          effects.push(`next brief delivered over the ${handoff.channel} channel`);
          record = updateMemberRecord(rootId, resolved.coreName, (current) => ({
            ...current,
            coreName: resolved.coreName,
            retired: false,
            retiredAt: undefined,
            ...(firstLine.length === 0 ? {} : { description: firstLine.slice(0, 200) }),
            notes: pushNote(current.notes, `reassigned ${new Date().toISOString()}${taskId === undefined ? "" : ` → ${taskId}`}`)
          }));
          break;
        }
        case "describe": {
          requireText(args.value, "value", "describe");
          record = updateMemberRecord(rootId, resolved.coreName, (current) => ({ ...current, coreName: resolved.coreName, description: args.value.trim().slice(0, 2000) }));
          effects.push("working description updated");
          break;
        }
        case "priority": {
          const priority = finite(args.priority);
          if (priority === undefined || !Number.isInteger(priority)) throw new Error("action=priority requires an integer priority");
          record = updateMemberRecord(rootId, resolved.coreName, (current) => ({ ...current, coreName: resolved.coreName, priority }));
          effects.push(`priority set to ${priority}`);
          break;
        }
        case "tags": {
          if (!Array.isArray(args.tags)) throw new Error("action=tags requires a tags array");
          const tags = args.tags.map((tag) => String(tag).slice(0, 64)).slice(0, 32);
          record = updateMemberRecord(rootId, resolved.coreName, (current) => ({ ...current, coreName: resolved.coreName, tags }));
          effects.push(`tags set to [${tags.join(", ")}]`);
          break;
        }
        case "model": {
          if (!sessionEngine(options)) throw new Error("model switching requires the independent session engine; conductor subagents and kernel members are not supported by sessionController.selectModel");
          // Switch the model of an EXISTING member. `sessionController.selectModel`
          // is the same seam the GUI uses to change a conversation's model, and a
          // conductor member is an ordinary session, so this works on it directly.
          const ref = String(args.value ?? "").trim();
          if (ref === "") throw new Error('action=model requires value as "provider/model" (for example deepseek-account/deepseek-flash)');
          const parsed = parseModelRef(ref);
          const controller = resolveService(ctx, "sessionController", caller).service;
          if (controller === undefined || typeof controller.selectModel !== "function") {
            throw new Error("sessionController.selectModel is not available in this composition; recreate the member with team_member_add(model=...) instead");
          }
          // Team-wide by default: switching any member (or the Lead) switches the
          // Lead and every member together, so a team never drifts into a mix.
          if (options.syncMemberModels) {
            const switchResult = await switchTeamModel(ctx, membership, caller, parsed, warnings);
            effects.push(
              `sync on: ${switchResult.sessions}/${switchResult.total ?? switchResult.sessions} session(s) switched to ${ref}` +
                (switchResult.members.length === 0 ? " (no live members)" : ` (Lead + ${switchResult.members.join(", ")})`)
            );
            warnings.push("selectModel also saves the global default model in the background");
            break;
          }
          const target = resolved.id;
          if (typeof target !== "string" || target === "") throw new Error("this member has no session to switch");
          await controller.selectModel({ sessionId: target, provider: parsed.provider, model: parsed.model });
          record = updateMemberRecord(rootId, resolved.coreName, (current) => ({
            ...current,
            coreName: resolved.coreName,
            model: ref
          }));
          effects.push(`model switched to ${ref} for session ${String(target).slice(0, 8)}`);
          if (sessionEngine(options)) warnings.push("selectModel also saves the global default model in the background");
          break;
        }
        case "budget": {
          const budget = finite(args.token_budget);
          if (budget === undefined) throw new Error("action=budget requires token_budget; pass 0 to clear it");
          record = updateMemberRecord(rootId, resolved.coreName, (current) => ({
            ...current,
            coreName: resolved.coreName,
            tokenBudget: budget > 0 ? Math.round(budget) : undefined
          }));
          effects.push(budget > 0 ? `context budget set to ${Math.round(budget)} tokens` : "context budget cleared");
          break;
        }
        case "rebrief": {
          requireText(args.message, "message", "rebrief");
          const delivery = await deliver(ctx, caller, resolved, args.message, signalOf(exec), options);
          effects.push(`re-briefed over the ${delivery.channel} channel`);
          record = updateMemberRecord(rootId, resolved.coreName, (current) => ({
            ...current,
            coreName: resolved.coreName,
            notes: pushNote(current.notes, `re-briefed ${new Date().toISOString()}`)
          }));
          break;
        }
        case "retire": {
          requireLead(membership, "retire");
          if (resolved.kind !== "teammate") throw new Error("action=retire applies to a roster teammate");
          if (sessionEngine(options)) {
            const controller = sessionController(ctx, caller);
            if (liveAgent(ctx, resolved.id)?.status === "running" && typeof controller?.cancel === "function") {
              await controller.cancel({ sessionId: resolved.id });
              effects.push("current session turn cancelled");
            }
            record = updateMemberRecord(rootId, resolved.coreName, (current) => ({ ...current, retired: true, retiredAt: new Date().toISOString() }));
            effects.push("independent session retired from Team; its history remains available");
            break;
          }
          // Conductor engine: the member is a continuable subagent, so "release the
          // live activation" means interrupting its turn and draining the child —
          // the same effect as stopTeammates, through the seam that exists here.
          if (conductorEngine(options)) {
            const subagents = subagentService(ctx);
            const target = resolved.id;
            if (typeof target === "string" && typeof subagents?.interrupt === "function") {
              try {
                subagents.interrupt(target, { kind: "user", parentSessionId: membership.root?.id ?? caller.id });
                effects.push("current turn interrupted");
              } catch (error) {
                warnings.push(`interrupt failed: ${messageOf(error)}`);
              }
            }
            if (typeof target === "string" && typeof subagents?.drainContinuableChildren === "function") {
              try {
                await withTimeout(Promise.resolve(subagents.drainContinuableChildren(membership.root, [target])), 15000);
                effects.push("live activation released (its pool slot is returned; restore can wake it again)");
              } catch (error) {
                warnings.push(`releasing the live activation failed: ${messageOf(error)}`);
              }
            } else {
              warnings.push("the subagent service cannot drain children here; only the retired flag was set");
            }
            record = updateMemberRecord(rootId, resolved.coreName, (current) => ({
              ...current,
              coreName: resolved.coreName,
              retired: true,
              retiredAt: new Date().toISOString()
            }));
            effects.push("marked retired (reversible)");
            break;
          }
          const service = teamService(ctx);
          const live = liveAgent(ctx, resolved.id);
          if (live !== undefined && live.status === "running" && typeof service?.interrupt === "function") {
            try {
              await service.interrupt(caller, resolved.coreName);
              effects.push("current turn interrupted");
            } catch (error) {
              warnings.push(`interrupt failed: ${messageOf(error)}`);
            }
          }
          const roster = service?.roster;
          if (roster !== undefined && typeof roster.stopTeammates === "function") {
            try {
              await withTimeout(roster.stopTeammates(membership.root, [resolved.id]), 15000);
              effects.push("live activation released (context freed)");
            } catch (error) {
              warnings.push(`releasing the live activation failed: ${messageOf(error)}`);
            }
          } else {
            warnings.push("roster.stopTeammates unavailable; only the retired flag was set");
          }
          record = updateMemberRecord(rootId, resolved.coreName, (current) => ({
            ...current,
            coreName: resolved.coreName,
            retired: true,
            retiredAt: new Date().toISOString()
          }));
          effects.push("member marked retired (roster rows are immutable upstream; use team_capacity_set for more room)");
          break;
        }
        case "restore": {
          requireLead(membership, "restore");
          record = updateMemberRecord(rootId, resolved.coreName, (current) => ({
            ...current,
            coreName: resolved.coreName,
            retired: false,
            retiredAt: undefined
          }));
          effects.push("member re-armed; the next message cold-resumes it");
          break;
        }
        case "compact": {
          // Compacting *another* member's context is a capacity-affecting
          // operation; compacting your own session is not.
          if (resolved.id !== caller.id) requireLead(membership, "compact");
          const live = liveAgent(ctx, resolved.id);
          if (live === undefined) {
            warnings.push("member is not loaded; send a message first (action=rebrief) so its session is live, then compact");
          } else {
            const { service: compaction, scope: compactionScope } = compactionService(ctx, live);
            if (compaction === undefined || typeof compaction.compactNow !== "function") {
              warnings.push("compaction service is not mounted in either scope; cannot compact");
            } else {
              const before = await measureMember(ctx, { id: resolved.id }, options, signalOf(exec));
              try {
                const result = await compaction.compactNow(live, signalOf(exec), `${PLUGIN_ID}:manual`);
                const after = await measureMember(ctx, { id: resolved.id }, options, signalOf(exec));
                effects.push(result === null ? "compaction found no safe useful range" : "compaction applied");
                effects.push(`pressure ${describe(before.tokens)} → ${describe(after.tokens)} tokens`);
                if (compactionScope !== undefined) effects.push(`compaction resolved in the ${compactionScope} scope`);
              } catch (error) {
                warnings.push(`compaction failed: ${messageOf(error)}`);
              }
            }
          }
          break;
        }
        case "interrupt": {
          if (resolved.id !== caller.id) requireLead(membership, "interrupt");
          if (sessionEngine(options)) {
            const controller = sessionController(ctx, caller);
            if (typeof controller?.cancel !== "function") throw new Error("sessionController.cancel is unavailable");
            await controller.cancel({ sessionId: resolved.id });
            effects.push("current session turn cancelled; inbox kept");
            break;
          }
          // Conductor engine: the member IS a continuable subagent, so interrupt
          // it directly instead of through the kernel roster API.
          if (conductorEngine(options)) {
            const subagents = subagentService(ctx);
            const target = resolved.id;
            if (typeof target !== "string" || target === "" || typeof subagents?.interrupt !== "function") {
              warnings.push("interrupt needs the subagent service and a member with a session");
              break;
            }
            try {
              subagents.interrupt(target, { kind: "user", parentSessionId: membership.root?.id ?? caller.id });
              effects.push("interrupted the member's current turn (queued messages are kept)");
            } catch (error) {
              warnings.push(`interrupt failed: ${messageOf(error)}`);
            }
            break;
          }
          const service = teamService(ctx);
          if (resolved.kind !== "teammate" || typeof service?.interrupt !== "function") {
            warnings.push("interrupt requires a roster teammate and the Agent Teams service");
          } else {
            const result = await service.interrupt(caller, resolved.coreName);
            effects.push(`interrupted (was ${result?.previousStatus ?? "unknown"})`);
          }
          break;
        }
        default:
          throw new Error(`unsupported action "${String(args.action)}"`);
      }
      const refreshed = rowsFor(ctx, caller, options).find((row) => row.id === resolved.id);
      return {
        target: { requested: String(args.target), resolved },
        action: String(args.action),
        member: refreshed === undefined ? null : {
          target: refreshed.name,
          role: refreshed.role,
          status: refreshed.status,
          alias: (readStore(rootId).members[refreshed.name] ?? {}).alias ?? null,
          deleted: (readStore(rootId).members[refreshed.name] ?? {}).deleted === true
        },
        record: record ?? readStore(rootId).members[resolved.coreName] ?? null,
        task: taskUpdate,
        taskHandover,
        effects,
        warnings
      };
    }
  });

  const capacitySet = defineConductorTool({
    name: "team_capacity_set",
    description:
      "Change the Team member ceiling at runtime. The ceiling comes from the deployment, not the kernel: the shipped desktop profile sets 8 while the kernel default is 16. Upstream never reuses a name, so a full Team with no removal tool deadlocks; raise the ceiling here (it is a plain writable field on the roster) instead of retrying a failing spawn. Lead only.",
    parameters: {
      type: "object",
      properties: {
        max_members: { type: "integer", description: "New ceiling, at least 1." },
        reason: { type: "string", description: "Optional note recorded with the change." }
      },
      required: ["max_members"],
      additionalProperties: false
    },
    async run(args, exec) {
      const caller = callingAgent(exec.agent, "team_capacity_set");
      const membership = requiredMembership(ctx, caller, "team_capacity_set");
      requireLead(membership, "team_capacity_set");
      const next = finite(args.max_members);
      if (next === undefined || !Number.isInteger(next) || next < 1) throw new Error("max_members must be an integer >= 1");
      // Conductor engine: there is no member ceiling to write. Explain instead of
      // throwing — the policy promises an explanation, and a throw would read as
      // "something broke" when the answer is simply "this knob does not exist here".
      if (sessionEngine(options)) {
        return { before: null, after: null, used: rowsFor(ctx, caller, options).filter((row) => row.role === "teammate").length,
          free: null, applied: false, engine: "session", detail: "independent sessions have no Team member ceiling" };
      }
      if (conductorEngine(options)) {
        const cap = conductorPoolCap(ctx);
        const used = rowsFor(ctx, caller, options).filter((row) => row.role === "teammate").length;
        return {
          before: null,
          after: null,
          used,
          free: cap === undefined ? null : Math.max(0, cap - used),
          applied: false,
          engine: "conductor",
          detail:
            cap === undefined
              ? "the conductor engine has no member ceiling; capacity is the subagent pool's maxActiveSubagents (not readable in this composition)"
              : `the conductor engine has no member ceiling; capacity is the subagent pool's maxActiveSubagents (currently ${cap}), which is set at composition time`,
          note: "change maxActiveSubagents in the profile config and restart to resize the pool; team_member_delete already returns each removed member's slot"
        };
      }
      const service = teamService(ctx);
      const before = maxMembers(ctx);
      const roster = service?.roster;
      if (roster === undefined) throw new Error("the Agent Teams roster is not available; raising the ceiling needs the team bundle mounted");
      const used = rowsFor(ctx, caller, options).filter((row) => row.role === "teammate").length;
      if (next < used) throw new Error(`cannot lower the ceiling to ${next}: ${used} member slots are already taken (names are never reused upstream)`);
      roster.maxMembers = next;
      // P1: keep the two ceilings in step. `TeamRoster.maxMembers` is what
      // admission actually reads, while `TeamService.config.maxMembers` is what
      // other consumers (UI, diagnostics) report — leaving them split makes
      // "configured" disagree with the enforced value forever.
      const serviceConfig = service?.config;
      const configSynced = serviceConfig !== null && typeof serviceConfig === "object";
      if (configSynced) serviceConfig.maxMembers = next;
      updateCapacity(membership.root.id, { observedMax: next, reason: typeof args.reason === "string" ? args.reason.slice(0, 200) : undefined, changedAt: new Date().toISOString() });
      return {
        before,
        after: finite(roster.maxMembers) ?? next,
        used,
        free: Math.max(0, next - used),
        configured: configSynced ? next : null,
        note: "applies to this process only; the profile's configured maxMembers returns on restart"
      };
    }
  });

  const message = defineConductorTool({
    name: "team_message",
    description:
      "Send one durable message to a Team member by name or alias, or steer a non-roster continuable subagent directly by its child session id — the channel the team-scoped send_message cannot reach.",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "Teammate name, teammate alias, or child session id." },
        message: { type: "string", description: "Self-contained message for the target." }
      },
      required: ["target", "message"],
      additionalProperties: false
    },
    async run(args, exec) {
      const caller = callingAgent(exec.agent, "team_message");
      const membership = requiredMembership(ctx, caller, "team_message");
      requireText(args.message, "message", "team_message");
      const rows = rowsFor(ctx, caller, options);
      const resolved = resolveTarget(ctx, caller, membership, rows, args.target);
      const delivery = await deliver(ctx, caller, resolved, args.message, signalOf(exec), options);
      return { target: resolved, delivery };
    }
  });

  const memberAdd = defineConductorTool({
    name: "team_member_add",
    description:
      "Create one teammate through the conductor, with optional alias/priority/tags/model recorded for later addressing. Under the conductor engine this really spawns a continuable subagent (fresh or fork) and records it in the plugin's own roster; under the kernel engine it creates a kernel roster entry, raising the ceiling itself when the Team is full. Lead only.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Unique lower-kebab-case teammate name." },
        description: { type: "string", description: "Short description of the delegated responsibility (required by the kernel engine)." },
        brief: { type: "string", description: "Complete, self-contained initial task for the teammate (required by the kernel engine)." },
        context: { type: "string", enum: ["fresh", "fork"], description: "fresh starts without Lead history; fork inherits completed Lead turns. Defaults to fresh." },
        model: { type: "string", description: 'Optional model as "provider/model". In session mode it can later be changed via team_member_edit(action=model); conductor subagents cannot be live-switched by sessionController.' },
        alias: { type: "string", description: "Optional conductor alias used by team_message and team_member_edit." },
        priority: { type: "integer", description: "Optional orchestration priority; higher runs first." },
        tags: { type: "array", items: { type: "string" }, description: "Optional tags for orchestration." },
        auto_capacity: { type: "boolean", description: "Raise the ceiling by one when the Team is full (kernel engine only). Defaults to true." }
      },
      required: ["name"],
      additionalProperties: false
    },
    async run(args, exec) {
      const caller = callingAgent(exec.agent, "team_member_add");
      const membership = requiredMembership(ctx, caller, "team_member_add");
      requireLead(membership, "team_member_add");
      const context = args.context === "fork" ? "fork" : "fresh";
      requireText(args.name, "name", "team_member_add");

      if (sessionEngine(options)) {
        if (context === "fork") throw new Error("session engine creates fresh independent sessions; context=fork is unavailable");
        const name = String(args.name).trim();
        const rootId = membership.root.id;
        let store = readStore(rootId);
        assertNameAvailable(store, undefined, name);
        if (store.members[name]?.status === "failed") {
          const previous = store.members[name];
          const members = { ...store.members, [`${name}~${new Date().toISOString()}`]: { ...previous, removedFrom: name } };
          delete members[name];
          store = { ...store, members };
        }
        const controller = sessionController(ctx, caller);
        // Local because this branch returns its own result object (the shared
        // `effects`/`warnings` arrays belong to other branches).
        const memberNotes = [];
        if (typeof controller?.create !== "function" || typeof controller?.prompt !== "function") {
          throw new Error("session engine requires sessionController.create and sessionController.prompt");
        }
        // Always create with `{ cwd }`: the member's file tools must point at the
        // Lead's project, which `{ workspaceId }` would override with the workspace
        // path. Visibility is then handled by an explicit attach (see
        // `memberWorkspace`): a session attached to no workspace is NOT hidden — the
        // sidebar files it under "ungrouped" — so members go into their own folder.
        const leadCwd = membership.root.session?.header?.cwd ?? process.cwd();
        const registry = resolveService(ctx, "workspaceRegistry", caller).service;
        const leadWorkspace = options.memberWorkspace === "lead" && typeof registry?.list === "function"
          ? registry.list().find((item) => Array.isArray(item.sessionIds) && item.sessionIds.includes(rootId))
          : undefined;
        const targetWorkspace = options.memberWorkspace === "lead"
          ? leadWorkspace
          : options.memberWorkspace === "dedicated"
            ? await ensureMemberWorkspace(ctx, options).catch(() => undefined)
            : undefined;
        const created = await controller.create({ cwd: leadCwd });
        const childId = created?.sessionId;
        if (typeof childId !== "string" || childId === "") throw new Error("sessionController.create returned no sessionId");
        if (targetWorkspace !== undefined) {
          const filed = await attachToWorkspace(targetWorkspace, childId);
          memberNotes.push(filed
            ? `filed under the 「${targetWorkspace.title ?? "Agent Team"}」 workspace (one collapsible folder in the sidebar, not a row per member)`
            : "could not file the member under its workspace; it will appear under ungrouped until the next roster read retries");
        }
        const brief = typeof args.brief === "string" && args.brief.trim() !== ""
          ? args.brief : `You are ${name}, a member of the Agent Team led by ${rootId}. ${args.description ?? ""} Wait for a task.`;
        const record = {
          engine: "session", childId, context: "fresh", status: "provisioning", model: undefined,
          description: typeof args.description === "string" ? args.description.trim().slice(0, 200) : null,
          alias: typeof args.alias === "string" && args.alias.trim() !== "" ? args.alias.trim() : null,
          priority: Number.isInteger(args.priority) ? args.priority : null,
          tags: Array.isArray(args.tags) ? args.tags.filter((tag) => typeof tag === "string") : [],
          createdAt: new Date().toISOString()
        };
        writeStore(rootId, { ...store, rootCwd: membership.root.session?.header?.cwd ?? process.cwd(), members: { ...store.members, [name]: record } });
        const live = liveAgent(ctx, childId);
        if (live !== undefined) state.installAgent?.(live);
        let phase = "model selection";
        try {
          if (typeof args.model === "string" && args.model.trim() !== "") {
            if (typeof controller.selectModel !== "function") throw new Error("sessionController.selectModel is unavailable");
            const parsed = parseModelRef(args.model);
            await controller.selectModel({ sessionId: childId, provider: parsed.provider, model: parsed.model });
          }
          phase = "session title";
          if (typeof controller.rename === "function") {
            try {
              // Title carries the Lead: members of every Team share one sidebar
              // folder, so the name alone would not say whose member it is.
              await controller.rename({ sessionId: childId, title: memberLabel(name, options.memberLabelPrefix, rootId) });
              updateMemberRecord(rootId, name, (current) => ({ ...current, titleLead: shortSessionId(rootId) }));
            } catch {
              /* a missing sessionTitle service is not fatal: the title is cosmetic */
            }
          }
          if (options.syncMemberModels && !(typeof args.model === "string" && args.model.trim() !== "")) {
              const inherited = agentModel(membership.root) ?? agentModel(caller);
              if (inherited !== undefined && typeof controller.selectModel === "function") {
                try {
                  await controller.selectModel({ sessionId: childId, provider: inherited.provider, model: inherited.model });
                  memberNotes.push(`model inherited from the Lead: ${inherited.provider === undefined ? "" : `${inherited.provider}/`}${inherited.model}`);
                } catch (error) {
                  memberNotes.push(`inheriting the Lead's model failed: ${messageOf(error)}`);
                }
              }
            }
            phase = "initial brief";
            await promptSession(ctx, caller, childId, brief, signalOf(exec));
          updateMemberRecord(rootId, name, (current) => ({ ...current, status: "active", model: args.model ?? undefined }));
        } catch (error) {
          updateMemberRecord(rootId, name, (current) => ({ ...current, status: "failed", model: undefined, failedAt: new Date().toISOString(), failure: `${phase}: ${messageOf(error)}` }));
          throw new Error(`session ${childId} was created but ${phase} failed: ${messageOf(error)}. The session and history remain available; retry team_member_add with name "${name}".`);
        }
        return {
        member: { target: name, id: childId, role: "teammate", status: "running", context: "fresh", model: args.model ?? null, engine: "session" },
        effects: [
          `independent session created and linked to this Team (lead ${shortSessionId(rootId) || "?"})`,
          options.memberWorkspace === "lead"
            ? "attached to the Lead's workspace, so it also appears in the project session list"
            : options.memberWorkspace === "dedicated"
              ? `filed under the 「${options.memberWorkspaceTitle}」 workspace; open it from the Agent Team panel`
              : "attached to no workspace (the sidebar lists it under ungrouped); open it from the Agent Team panel",
          ...memberNotes
        ],
        warnings: args.model ? ["selectModel also saves the global default model in the background"] : []
      };
      }

      // Conductor engine: create an ordinary continuable subagent and record it
      // in our own roster. No kernel admission, so no ceiling to raise and no
      // name that can never be reused.
      if (conductorEngine(options)) {
        const name = String(args.name).trim();
        const store = readStore(membership.root.id);
        assertNameAvailable(store, undefined, name);
        const brief = typeof args.brief === "string" && args.brief.trim() !== ""
          ? String(args.brief)
          : `You are "${name}", a teammate of this Team. ${typeof args.description === "string" ? args.description : ""} Wait for tasks from the Lead.`.trim();
        const started = await conductorSpawn(ctx, membership, {
          name,
          brief,
          context,
          model: typeof args.model === "string" ? args.model : undefined,
          freshProvider: options.freshProvider,
          forkProvider: options.forkProvider,
          labelPrefix: options.memberLabelPrefix,
          signal: signalOf(exec)
        });
        const record = {
          engine: "conductor",
          childId: started.childId,
          context,
          model: typeof args.model === "string" ? args.model : undefined,
          description: typeof args.description === "string" ? args.description.trim().slice(0, 200) : null,
          alias: typeof args.alias === "string" && args.alias.trim() !== "" ? args.alias.trim() : null,
          priority: Number.isInteger(args.priority) ? args.priority : null,
          tags: Array.isArray(args.tags) ? args.tags.filter((tag) => typeof tag === "string") : [],
          createdAt: new Date().toISOString()
        };
        writeStore(membership.root.id, {
          ...store,
          members: { ...store.members, [name]: record }
        });
        return {
          member: {
            target: name,
            id: started.childId,
            status: "running",
            provider: started.provider,
            context
          },
          engine: "conductor",
          effects: [
            `spawned continuable subagent ${started.childId} via provider "${started.provider}"`,
            "roster record kept in the conductor sidecar (rename/remove are plain edits)"
          ],
          warnings: []
        };
      }

      // The kernel engine still needs both: its roster entry carries a
      // description and the teammate starts from the brief.
      requireText(args.description, "description", "team_member_add");
      requireText(args.brief, "brief", "team_member_add");
      const service = teamService(ctx);
      if (service === undefined || typeof service.spawnTeammate !== "function") {
        throw new Error("the Agent Teams service is not mounted; cannot add a member");
      }
      const effects = [];
      const warnings = [];
      const used = rowsFor(ctx, caller, options).filter((row) => row.role === "teammate").length;
      const max = maxMembers(ctx);
      if (used >= max) {
        if (args.auto_capacity === false) {
          throw new Error(`the Team is full (${used}/${max}); call team_capacity_set first or leave auto_capacity enabled`);
        }
        const raised = raiseCeiling(ctx, membership, 1, `auto capacity for adding ${String(args.name).trim()}`);
        effects.push(`member ceiling raised ${raised.before} → ${raised.after} to make room`);
      }
      const created = await service.spawnTeammate(caller, {
        name: String(args.name).trim(),
        description: String(args.description).trim().slice(0, 200),
        prompt: [{ type: "text", text: String(args.brief) }],
        context,
        provider: context === "fork" ? options.forkProvider : options.freshProvider,
        signal: signalOf(exec)
      });
      const coreName = created?.member?.name ?? String(args.name).trim();
      const priority = finite(args.priority);
      const record = updateMemberRecord(membership.root.id, coreName, (current) => ({
        ...current,
        coreName,
        ...(typeof args.alias === "string" && args.alias.trim().length > 0 ? { alias: args.alias.trim().slice(0, 64) } : {}),
        ...(priority === undefined ? {} : { priority: Math.round(priority) }),
        ...(Array.isArray(args.tags) ? { tags: args.tags.map((tag) => String(tag).slice(0, 64)).slice(0, 32) } : {}),
        deleted: false,
        retired: false,
        notes: pushNote(current.notes, `added ${new Date().toISOString()}`)
      }));
      return {
        member: { target: coreName, role: "teammate", status: created?.member?.status ?? null, context },
        record,
        effects,
        warnings
      };
    }
  });

  const memberDelete = defineConductorTool({
    name: "team_member_delete",
    description:
      "Permanently delete one teammate: interrupt it, release its live activation, write a conductor tombstone, refuse every later message to that name from any caller, and raise the ceiling by one so a replacement fits. The upstream roster record cannot be removed or rewritten — its projection only allows provisioning -> active/failed — so the record stays visible upstream as inactive; sealing is only possible while a member is still provisioning. Irreversible. Lead only.",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "Teammate durable name or conductor alias." },
        reason: { type: "string", description: "Optional note recorded on the tombstone." },
        seal_kernel: { type: "boolean", description: "Also seal the upstream roster record into its terminal phase. Defaults to true." },
        auto_capacity: { type: "boolean", description: "Raise the ceiling by one so a replacement fits. Defaults to true." }
      },
      required: ["target"],
      additionalProperties: false
    },
    async run(args, exec) {
      const caller = callingAgent(exec.agent, "team_member_delete");
      const membership = requiredMembership(ctx, caller, "team_member_delete");
      requireLead(membership, "team_member_delete");
      const rows = rowsFor(ctx, caller, options);
      const resolved = resolveTarget(ctx, caller, membership, rows, args.target);
      if (resolved.kind !== "teammate") {
        throw new Error("team_member_delete applies to a roster teammate; a non-roster child agent has no roster record to delete");
      }

      if (sessionEngine(options)) {
        const store = readStore(membership.root.id);
        const record = store.members[resolved.coreName];
        if (record?.engine !== "session") throw new Error(`"${resolved.coreName}" is not a session engine member`);
        const controller = sessionController(ctx, caller);
        if (liveAgent(ctx, resolved.id)?.status === "running" && typeof controller?.cancel === "function") {
          await controller.cancel({ sessionId: resolved.id });
        }
        const archivedKey = `${resolved.coreName}~${new Date().toISOString()}`;
        const archive = { ...store.members, [archivedKey]: { ...record, removedFrom: resolved.coreName, deleted: true, deletedAt: new Date().toISOString() } };
        delete archive[resolved.coreName];
        writeStore(membership.root.id, { ...store, members: archive });
        return { deleted: { target: resolved.coreName, id: resolved.id, engine: "session", upstreamRecordRemoved: false }, capacity: null, effects: ["Team link archived; the session itself is left untouched (delete it in the session list if you do not want it)"], warnings: [] };
      }

      // Conductor engine: drain the child (the slot returns to the subagent
      // pool) and mark our own record. No kernel seal, no ceiling compensation —
      // the whole reason this engine exists.
      if (conductorEngine(options)) {
        const store = readStore(membership.root.id);
        const record = store.members[resolved.coreName];
        if (record === undefined || record.engine !== "conductor") {
          throw new Error(`"${resolved.coreName}" was not created by the conductor engine`);
        }
        const effects = [];
        const warnings = [];
        try {
          const drained = await withTimeout(conductorDrain(ctx, membership, record), 15000);
          if (drained.drained) effects.push(drained.detail);
          else warnings.push(drained.detail);
        } catch (error) {
          warnings.push(`draining the member failed: ${messageOf(error)}`);
        }
        // Move the record aside so the name is genuinely free again (the kernel
        // roster can never do this). The archive key sorts after the live name.
        const archivedKey = `${resolved.coreName}~${new Date().toISOString()}`;
        const archive = {
          ...store.members,
          [archivedKey]: {
            ...record,
            removedFrom: resolved.coreName,
            deleted: true,
            deletedAt: new Date().toISOString()
          }
        };
        delete archive[resolved.coreName];
        writeStore(membership.root.id, { ...store, members: archive });
        effects.push("roster record archived; the name is free to reuse");
        return {
          deleted: {
            target: resolved.coreName,
            id: record.childId ?? null,
            engine: "conductor",
            seal: "not-applicable",
            upstreamRecordRemoved: false
          },
          capacity: null,
          effects,
          warnings,
          note:
            "The conductor engine has no immutable roster: the child handle was drained, so its slot in the subagent pool is available again. " +
            "The record stays in the sidecar for audit, and the name can be reused."
        };
      }

      const service = teamService(ctx);
      const effects = [];
      const warnings = [];
      const live = liveAgent(ctx, resolved.id);
      if (live !== undefined && live.status === "running" && typeof service?.interrupt === "function") {
        try {
          await service.interrupt(caller, resolved.coreName);
          effects.push("current turn interrupted");
        } catch (error) {
          warnings.push(`interrupt failed: ${messageOf(error)}`);
        }
      }
      const roster = service?.roster;
      if (roster !== undefined && typeof roster.stopTeammates === "function") {
        try {
          await withTimeout(roster.stopTeammates(membership.root, [resolved.id]), 15000);
          effects.push("live activation released");
        } catch (error) {
          warnings.push(`releasing the live activation failed: ${messageOf(error)}`);
        }
      } else {
        warnings.push("roster.stopTeammates is unavailable; the member may stay resident");
      }
      updateMemberRecord(membership.root.id, resolved.coreName, (current) => ({
        ...current,
        coreName: resolved.coreName,
        deleted: true,
        deletedAt: new Date().toISOString(),
        retired: true,
        deleteReason: typeof args.reason === "string" ? args.reason.slice(0, 200) : undefined
      }));
      effects.push("conductor tombstone written");
      let seal = "skipped";
      if (args.seal_kernel !== false) {
        try {
          seal = await sealMemberInKernel(ctx, membership, resolved.id, "deleted by dsh-team-conductor");
        } catch (error) {
          seal = "failed";
          warnings.push(`sealing the roster record failed: ${messageOf(error)}`);
        }
      }
      effects.push(`upstream roster record: ${sealNote(seal)}`);
      // The roster is append-only, so the deleted entry keeps occupying a slot
      // (`state.members.length >= maxMembers`); the compensation hands that slot
      // back by raising the ceiling. Steps are configurable because a deployment
      // may want to keep the ceiling stable and accept one fewer usable slot.
      const steps = options.deleteCompensation ?? 1;
      const capacity = args.auto_capacity === false || steps <= 0
        ? null
        : raiseCeiling(ctx, membership, steps, `auto capacity for deleting ${resolved.coreName}`);
      if (capacity !== null) effects.push(`member ceiling raised ${capacity.before} → ${capacity.after} (${steps} slot${steps === 1 ? "" : "s"}) so a replacement fits`);
      return {
        deleted: { target: resolved.coreName, id: resolved.id, seal, upstreamRecordRemoved: false },
        capacity,
        effects,
        warnings,
        note:
          seal === "sealed-provisioning"
            ? "irreversible: the record is sealed; upstream never reuses a name"
            : "irreversible and *conductor-level*: the upstream roster is an append-only log whose projection forbids rewriting an active record, so it is still listed upstream as inactive — the tombstone plus the message guard are what make the deletion effective, and the ceiling was raised so a replacement fits"
      };
    }
  });

  // --- task board -----------------------------------------------------------
  //
  // Our own board: dependencies, owners, compare-and-set revisions and write-scope
  // overlap warnings, persisted in the sidecar so it works in both engines and
  // survives a restart.

  const taskAdd = defineConductorTool({
    name: "team_task_add",
    description:
      "Add a task to the Team's shared board. Dependencies must already exist; a task is claimable only once all of its dependencies are done. `files` are write-scope HINTS: when two in-progress tasks touch overlapping paths the board warns (it never blocks).",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short imperative title." },
        details: {
          type: "string",
          description:
            "What the assignee needs to do this well: context, where to look, constraints, and any command to verify. Written for someone who has none of your context — not a restatement of the title."
        },
        acceptance: {
          type: "string",
          description:
            "Definition of done: the concrete check that makes this task complete (a passing test, an exact output, a file that exists). Shown on the board next to the task."
        },
        deps: { type: "array", items: { type: "string" }, description: "Task ids that must be done before this one is claimable." },
        files: { type: "array", items: { type: "string" }, description: "Files or directories this task expects to touch (used for overlap warnings)." },
        priority: { type: "integer", description: "Higher runs first for the auto-dispatcher. Defaults to 0." }
      },
      required: ["title"],
      additionalProperties: false
    },
    async run(args, exec) {
      const caller = callingAgent(exec.agent, "team_task_add");
      const membership = requiredMembership(ctx, caller, "team_task_add");
      const rootId = membership.root.id;
      const by = String(membership.name ?? caller.id);
      const task = createTask(rootId, readStore(rootId), args, by);
      return { task, board: taskBoard(readStore(rootId)), warnings: [] };
    }
  });

  const taskListView = defineConductorTool({
    name: "team_task_list",
    description:
      "Read the Team's shared task board: every task with status, owner, dependencies, readiness (ready/blockedBy), write-scope overlaps and the current revision. Read this before any team_task_update: mutations are compare-and-set and need the revision you last saw.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async run(args, exec) {
      const caller = callingAgent(exec.agent, "team_task_list");
      const membership = requiredMembership(ctx, caller, "team_task_list");
      const board = taskBoard(readStore(membership.root.id));
      const warnings = [];
      for (const task of board.tasks) {
        if (task.overlaps.length > 0) {
          warnings.push(`task ${task.id} touches files that task ${task.overlaps.join(", ")} is working on; coordinate or expect conflicts`);
        }
      }
      return { ...board, warnings };
    }
  });

  const taskUpdate = defineConductorTool({
    name: "team_task_update",
    description:
      "Change one task: claim | assign | complete | release | reopen | cancel | edit. Every mutation needs expected_revision (read it from team_task_list) — a stale revision is rejected so two members cannot silently overwrite each other. claim refuses a task whose dependencies are not done. assign and cancel are Lead-only.",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Task id, e.g. t1." },
        action: {
          type: "string",
          enum: ["claim", "assign", "complete", "release", "reopen", "cancel", "edit", "approve", "reject"],
          description:
            "Mutation to apply. `complete` submits the work (status=review) unless the caller is the Lead; only the Lead can `approve` (done) or `reject` (back to in_progress with review_note)."
        },
        report: { type: "string", description: "What you actually did and how you verified it (action=complete). Shown to the Lead with the review request." },
        review_note: { type: "string", description: "Why it is approved, or what must change (action=approve|reject; required for reject)." },
        expected_revision: { type: "integer", description: "The revision you last saw for this task; required (except for cancel)." },
        owner: { type: "string", description: "Member name to assign to (action=assign)." },
        details: { type: "string", description: "Replacement details (action=edit)." },
        files: { type: "array", items: { type: "string" }, description: "Replacement write-scope hints (action=edit)." },
        priority: { type: "integer", description: "Replacement priority (action=edit)." }
      },
      required: ["task_id", "action"],
      additionalProperties: false
    },
    async run(args, exec) {
      const caller = callingAgent(exec.agent, "team_task_update");
      const membership = requiredMembership(ctx, caller, "team_task_update");
      const action = String(args.action ?? "");
      if (action === "assign" || action === "cancel") requireLead(membership, "team_task_update");
      if (action === "approve" || action === "reject") requireLead(membership, "team_task_update");
      if (action === "assign") {
        const wanted = typeof args.owner === "string" ? args.owner.trim() : "";
        const member = rowsFor(ctx, membership.root, options).find((row) => row.name === wanted);
        const record = readStore(membership.root.id).members[wanted];
        if (member === undefined || member.role !== "teammate" || member.deleted === true || member.retired === true || record?.deleted === true || record?.retired === true) {
          throw new Error(`owner "${wanted}" is not an active Team member`);
        }
      }
      const rootId = membership.root.id;
      const by = String(membership.name ?? caller.id);
      const task = mutateTask(rootId, readStore(rootId), {
        report: typeof args.report === "string" ? args.report : undefined,
        review_note: typeof args.review_note === "string" ? args.review_note : undefined,
        taskId: String(args.task_id ?? ""),
        action,
        expectedRevision: args.expected_revision,
        owner: args.owner,
        details: args.details,
        files: args.files,
        priority: args.priority
      }, by);
      const store = readStore(rootId);
      const warnings = [];
      const effects = [];
      // `complete` by a member lands in `review`; the Lead must be told, or the task
      // sits there forever. A Lead completing its own task skips review entirely.
      if (action === "complete" && task.status === "review") {
        // Delivering the report to the Lead is the whole point of the submission,
        // so a transient failure is retried once before it becomes a warning.
        let notice = await notifyLeadReview(ctx, options, membership, caller, task, signalOf(exec));
        if (!notice.delivered) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          notice = await notifyLeadReview(ctx, options, membership, caller, task, signalOf(exec));
        }
        if (notice.delivered) {
          markLeadDelivery(caller);
          effects.push(`review request delivered to the Lead over the ${notice.channel} channel`);
        } else {
          warnings.push(`the Lead was not told about the review request: ${notice.reason}（插件会在下一轮兜底转达）`);
        }
      }
      for (const other of overlappingTasks(task, store)) {
        warnings.push(`task ${task.id} overlaps task ${other.id} on files; both are in_progress now`);
      }
      return { task, board: taskBoard(store), warnings, effects };
    }
  });

  const built = [overview, memberEdit, capacitySet, message, memberAdd, memberDelete, taskAdd, taskListView, taskUpdate];
  // --- legacy tool names ----------------------------------------------------
  //
  // The kernel Team tool bundle is disabled in this composition, but prompts,
  // skills, habits and older docs still say "spawn_teammate" / "send_message" /
  // "team_task_create". Registering those names as thin aliases means any such
  // reference lands on this plugin instead of failing with "unknown tool".
  //
  // They forward to the canonical implementation (so validation, guards and the
  // reported effects stay in one place) and translate the kernel's argument names.
  const aliasDefinitions = [];
  if (sidecarEngine(options) && options.legacyAliases !== false) {
    const forward = (name, description, parameters, targetName, translate) => {
      aliasDefinitions.push(
        defineConductorTool({
          name,
          description,
          parameters,
          async run(args, exec) {
            if (targetName === undefined) {
              return {
                ok: true,
                waited: false,
                note: "this plugin has no blocking wait; call team_overview or team_task_list to re-read state instead of polling"
              };
            }
            const target = built.find((tool) => tool.name === targetName);
            if (target === undefined) throw new Error(`"${targetName}" is not available in this composition`);
            const translated = translate === undefined ? args ?? {} : translate(args ?? {});
            // The canonical tool's execute returns { text: <JSON> }; unwrap it so
            // the alias re-serialises the value once instead of double-encoding it.
            const raw = await target.execute(translated, exec);
            if (raw !== null && typeof raw === "object" && typeof raw.text === "string") {
              try {
                return JSON.parse(raw.text);
              } catch {
                return raw;
              }
            }
            return raw;
          }
        })
      );
    };

    forward(
      "spawn_teammate",
      'Legacy alias for team_member_add: "prompt" is mapped to "brief". Creates a continuable subagent in this plugin\'s roster.',
      {
        type: "object",
        properties: {
          name: { type: "string", description: "Unique lower-kebab-case teammate name." },
          description: { type: "string", description: "Short description of the delegated responsibility." },
          prompt: { type: "string", description: "Initial prompt for the teammate (mapped to brief)." },
          context: { type: "string", enum: ["fresh", "fork"], description: "fresh (no Lead history) or fork." }
        },
        required: ["name"],
        additionalProperties: false
      },
      "team_member_add",
      (args) => ({
        name: args.name,
        description: typeof args.description === "string" ? args.description : undefined,
        brief: typeof args.prompt === "string" ? args.prompt : undefined,
        context: args.context
      })
    );

    // `send_message`, `list_agents`, `interrupt_agent` and `wait_agent` are NOT
    // aliased any more: DSH 0.2.2 removed the Team-scoped versions and made those
    // names part of the ordinary subagent toolset (`agent_id` instead of `target`,
    // `list_agents` lists the whole tree, `wait_agent` waits on the inbox). A
    // same-named alias would shadow the standard tools for every agent.

    forward(
      "team_task_create",
      'Legacy alias for team_task_add: "subject" maps to title, "description" to details, "blocked_by" to deps, "write_scopes" to files.',
      {
        type: "object",
        properties: {
          subject: { type: "string", description: "Short imperative title." },
          description: { type: "string", description: "Optional detail." },
          blocked_by: { type: "array", items: { type: "string" }, description: "Task ids that must be done first." },
          write_scopes: { type: "array", items: { type: "string" }, description: "Paths this task expects to touch." }
        },
        required: ["subject"],
        additionalProperties: false
      },
      "team_task_add",
      (args) => ({
        title: args.subject,
        details: typeof args.description === "string" ? args.description : undefined,
        deps: Array.isArray(args.blocked_by) ? args.blocked_by : undefined,
        files: Array.isArray(args.write_scopes) ? args.write_scopes : undefined
      })
    );

    forward(
      "team_task_get",
      "Legacy alias for team_task_list: returns the board (the caller should read the task it wants from `tasks`).",
      {
        type: "object",
        properties: { task_id: { type: "string", description: "Task id to highlight." } },
        additionalProperties: false
      },
      "team_task_list",
      () => ({})
    );
  }
  built.push(...aliasDefinitions);

  for (const tool of built) {
    const rawExecute = tool.execute;
    tool.execute = async (args, exec) => {
      try {
        ensureGuard(ctx, state, exec?.agent);
      } catch {
        /* the guard must never block a tool call */
      }
      try {
        ensureDeleteGuard(ctx, state, exec?.agent);
      } catch {
        /* the guard must never block a tool call */
      }
      try {
        // The status route is registered on the same retry ladder as the guards:
        // at a cold boot `webServer` may bind after this plugin, and apply only
        // runs once.
        ensureStatusRoute(ctx, state);
      } catch {
        /* a missing route must never block a tool call */
      }
      if (options.verboseLogging === true) {
        ctx.logger?.info?.(`[${PLUGIN_ID}] ${tool.name} by "${exec?.agent?.id ?? "unknown"}" args=${JSON.stringify(args ?? {}).slice(0, 300)}`);
      }
      return rawExecute(args, exec);
    };
  }
  return built;
}

/**
 * Raise the live roster ceiling by `delta` slots.
 *
 * `TeamRoster.maxMembers` is a plain writable field, and the spawn admission
 * check reads it directly, so this is the whole mechanism behind capacity
 * control at runtime.
 */
function raiseCeiling(ctx, membership, delta, reason) {
  const service = teamService(ctx);
  const roster = service?.roster;
  const before = maxMembers(ctx);
  const after = Math.max(1, before + delta);
  if (roster === undefined) return { before, after: before, applied: false, detail: "the roster is not available" };
  roster.maxMembers = after;
  updateCapacity(membership.root.id, { observedMax: after, reason, changedAt: new Date().toISOString() });
  return { before, after: finite(roster.maxMembers) ?? after, applied: true };
}

/**
 * Try to seal one roster member's upstream record.
 *
 * The persisted roster is an append-only replay log, and the **projection
 * itself** rejects every transition other than `provisioning -> active|failed`
 * (`@deepseek-ai/dsh-experimental-agent-team/lib/types/projection.js:196-203`,
 * mirrored by `lib/invariant.js:339-344`). Consequences:
 *
 *   - a `provisioning` member can legally be sealed to `failed` — that is the
 *     very edge the roster's own settlement writes, and its creator then sees
 *     the settled phase and stops without appending again
 *     (`TeamRoster.settleProvisioning` returns early on a non-provisioning
 *     record), so this cannot race into an illegal append;
 *   - an `active` (or already `failed`) record **cannot be changed at all**.
 *     Attempting it would append an event the projection then rejects, which
 *     poisons every later `journal.state()` read and breaks the whole Team
 *     surface for the rest of the session.
 *
 * This function therefore never attempts an illegal append; it reports the
 * exact reason instead, and `team_member_delete` documents it.
 */
async function sealMemberInKernel(ctx, membership, memberId, reason) {
  const service = teamService(ctx);
  const journal = service?.journal;
  if (journal === undefined || typeof journal.transact !== "function" || typeof journal.appendAndFlush !== "function") return "journal-unavailable";
  const root = membership.root;
  return await journal.transact(root.id, async () => {
    const current = journal.state(root).members.find((member) => member.id === memberId);
    if (current === undefined) return "not-in-roster";
    if (current.phase !== "provisioning") return `immutable-${current.phase}`;
    await journal.appendAndFlush(root, "team/member", {
      version: 2,
      teamId: root.id,
      member: { ...current, phase: "failed", error: reason }
    });
    return "sealed-provisioning";
  });
}

/**
 * Refuse to deliver a Team message to a tombstoned member.
 *
 * `team_member_delete` cannot remove or rewrite the upstream roster record (the
 * projection forbids it), so the kernel's own `send_message` would happily
 * cold-resume a deleted teammate and burn tokens on it. This guard closes that
 * hole for every caller in the process — it is the same additive, reversible
 * wrapper shape as the settlement guard.
 *
 * @returns the refusal message, or undefined when the target is fine.
 */
function blockedTarget(ctx, caller, request) {
  try {
    const membership = membershipOf(ctx, caller);
    if (membership === undefined) return undefined;
    const target = typeof request?.target === "string" ? request.target.trim() : "";
    if (target.length === 0 || target.toLowerCase() === "lead") return undefined;
    const record = readStore(membership.root.id).members[target];
    if (record?.deleted !== true) return undefined;
    return `teammate "${target}" was deleted by dsh-team-conductor (${record.deletedAt ?? "unknown time"}); the message was not delivered. The upstream roster record cannot be removed or renamed, so create a replacement with team_member_add.`;
  } catch {
    /* a guard must never break ordinary messaging */
    return undefined;
  }
}

/** Install (idempotently) the deleted-target guard on the Team service. */
function ensureDeleteGuard(ctx, state, agent) {
  if (state.options.blockDeletedTargets !== true) {
    state.deleteGuardStatus = "disabled";
    return state.deleteGuardStatus;
  }
  // Under the conductor engine there is no kernel Team service to wrap, so this
  // guard has nothing to install. Reporting `pending` forever would suggest a
  // temporary problem; the tombstone checks in resolveTarget/deliver still run.
  if (sidecarEngine(state.options)) {
    state.deleteGuardStatus = "not-applicable";
    return state.deleteGuardStatus;
  }
  const found = resolveService(ctx, "agentTeams", agent);
  const service = found.service;
  if (service === undefined) {
    state.deleteGuardStatus = "pending";
    return state.deleteGuardStatus;
  }
  // P4: the owner may have been re-created (fiber reload) — revalidate it
  // instead of trusting a stale record that would keep reporting `active`.
  if (state.deleteGuard !== undefined && state.deleteGuard.owner === service && isOurWrapper(service.sendMessage)) {
    state.deleteGuardStatus = "active";
    return state.deleteGuardStatus;
  }
  if (state.deleteGuard !== undefined) state.deleteGuard = undefined;
  try {
    const wrapped = wrapMethodOnce(service, "sendMessage", (original) => async function sendMessageRefusingDeleted(caller, request) {
      const refusal = blockedTarget(ctx, caller, request);
      if (refusal !== undefined) {
        state.stats.blockedDeletedSends += 1;
        throw new Error(refusal);
      }
      return original.apply(this, [caller, request]);
    });
    if (wrapped === undefined) {
      state.deleteGuardStatus = "unsupported";
      return state.deleteGuardStatus;
    }
    state.deleteGuard = { owner: service, scope: found.scope, wrapper: wrapped.wrapper, original: wrapped.original };
    state.deleteGuardStatus = "active";
  } catch (error) {
    ctx.logger?.warn?.(`[${PLUGIN_ID}] deleted-target guard was not installed: ${messageOf(error)}`);
    state.deleteGuardStatus = "failed";
  }
  return state.deleteGuardStatus;
}

/** Remove the deleted-target guard (plugin disposal only). */
function removeDeleteGuard(state) {
  if (state.deleteGuard === undefined) return;
  try {
    const owner = state.deleteGuard.owner;
    if (isOurWrapper(owner?.sendMessage) && typeof state.deleteGuard.original === "function") {
      owner.sendMessage = state.deleteGuard.original;
    }
  } catch {
    /* best effort */
  }
  state.deleteGuard = undefined;
  state.deleteGuardStatus = "removed";
}

/**
 * Rename one member in the orchestration layer.
 *
 * The durable upstream name is immutable: the roster projection rejects any
 * `team/member` event where `prior.name !== member.name` ("changed immutable
 * identity fields", `lib/types/projection.js:196-201`). A rename therefore
 * assigns a new conductor alias, records every earlier name, and keeps
 * resolving through them — so a finished member can be renamed onto its next
 * shared task without losing any addressing the Lead already used.
 */
function renameMember(rootId, coreName, nextName) {
  const wanted = String(nextName ?? "").trim();
  if (wanted.length === 0) throw new Error("the new name must be non-empty");
  if (wanted.length > 64) throw new Error("the new name must be at most 64 characters");
  const store = readStore(rootId);
  // `assertNameAvailable` skips this member's own record on purpose (P6b): a
  // member MAY be renamed back to one of its own former names, so a rename is
  // reversible. Only *other* members' names block it.
  assertNameAvailable(store, coreName, wanted);
  return updateMemberRecord(rootId, coreName, (current) => {
    const previous = typeof current.alias === "string" && current.alias.length > 0 ? current.alias : coreName;
    const formerNames = [...new Set([...(Array.isArray(current.formerNames) ? current.formerNames : []), previous])].filter((name) => name !== wanted);
    return { ...current, coreName, alias: wanted, formerNames, renamedAt: new Date().toISOString() };
  });
}

/** Human wording for one sealing outcome. */
function sealNote(seal) {
  switch (seal) {
    case "sealed-provisioning":
      return "sealed to failed while the member was still provisioning (the only legal terminal edge)";
    case "skipped":
      return "left untouched (seal_kernel: false)";
    case "journal-unavailable":
      return "journal unavailable; nothing was written upstream";
    case "not-in-roster":
      return "no upstream record was found";
    default:
      return seal.startsWith("immutable-")
        ? `record is ${seal.slice("immutable-".length)} and the upstream projection forbids rewriting it (only provisioning -> active|failed is legal); it stays listed upstream, so the tombstone and the message guard are what make the deletion effective`
        : seal;
  }
}

/** Model-facing view of one measurement (never exposes internals). */
function measureView(measured) {
  return {
    known: measured.known === true,
    source: measured.source ?? null,
    tokens: measured.tokens ?? null,
    contextWindow: measured.contextWindow ?? null,
    tokenBudget: measured.tokenBudget ?? null,
    ratio: measured.ratio ?? null,
    remaining: measured.remaining ?? null,
    level: measured.level ?? "unknown",
    ...(measured.detail === undefined ? {} : { detail: measured.detail })
  };
}

/** Non-roster child agents addressable by id. */
function childView(ctx, agent, membership) {
  let parent = undefined;
  try {
    parent = agent.session?.header?.parentSession ?? undefined;
  } catch {
    parent = undefined;
  }
  return {
    id: agent.id,
    parent,
    status: agent.status === "running" ? "running" : "inactive",
    sameTeam: parent === membership.root.id,
    model: safeModel(agent)
  };
}

/** One agent's routed model, if it exposes one. */
function safeModel(agent) {
  try {
    const header = agent.session?.requestHeader?.();
    if (header?.config?.model !== undefined) return header.config.model;
  } catch {
    /* ignore */
  }
  try {
    return agent.options?.model ?? null;
  } catch {
    return null;
  }
}

/** Cross-cutting diagnostics shown by `team_overview`. */
function diagnostics(ctx, state, teammates, caller) {
  const notes = [];
  const service = teamService(ctx);
  if (service === undefined) {
    notes.push(
      sessionEngine(state?.options)
        ? "delegation engine: session — teammates are independent sessions linked by this plugin's sidecar; there is no Team member ceiling."
        : conductorEngine(state?.options)
        ? "delegation engine: conductor — members are continuable subagents and the roster lives in this plugin's sidecar; the kernel Agent Teams layer is off, so there is no member ceiling to manage (the subagent pool's `maxActiveSubagents` applies instead)."
        : "Agent Teams service is not mounted: roster, capacity and team messaging are unavailable."
    );
  }
  if (resolveService(ctx, "tokenMeter", caller).service === undefined) notes.push("tokenMeter is not mounted: context pressure is reported as unknown.");
  if (compactionService(ctx, caller).service === undefined) notes.push("compaction is not mounted in either scope: action=compact cannot run.");
  const nearSaturated = teammates.filter((member) => member.contextPressure?.known && (member.contextPressure.level === "near_saturated" || member.contextPressure.level === "over"));
  for (const member of nearSaturated) {
    notes.push(
      `"${member.target}" is ${member.contextPressure.level} at ${member.contextPressure.tokens} tokens: compact it (team_member_edit action=compact) or hand the remaining work to a fresh subagent instead of re-waking it.`
    );
  }
  const max = maxMembers(ctx);
  if (!sidecarEngine(state?.options) && teammates.length >= max) {
    notes.push(`The Team is full (${teammates.length}/${max}). team_member_add raises the ceiling itself; team_member_delete does not free a slot — the roster entry is permanent — but it raises the ceiling so a replacement fits; team_capacity_set raises it directly.`);
  }
  const deleted = teammates.filter((member) => member.deleted);
  if (deleted.length > 0) {
    notes.push(`${deleted.length} deleted member(s) still occupy a roster record (upstream never reuses a name): ${deleted.map((member) => member.target).join(", ")}. Use team_member_add for replacements.`);
  }
  const reusable = teammates.filter((member) => member.availability === "idle-ready");
  if (reusable.length > 0) {
    notes.push(
      `${reusable.length} member(s) are idle and reusable: ${reusable.map((member) => member.displayName).join(", ")}. ` +
        "A finished member does not have to be replaced — call team_member_edit(action=reassign) to rename it onto the next shared task (optionally task_id + compact_first) instead of spending a new roster slot."
    );
  }
  if (state.stats.suppressedNotices > 0) notes.push(`${state.stats.suppressedNotices} duplicate settlement notice(s) were suppressed by the conductor guard.`);
  if (state.stats.blockedDeletedSends > 0) notes.push(`${state.stats.blockedDeletedSends} message(s) to deleted members were refused by the conductor guard.`);
  return notes;
}

/** Push one note onto a bounded note list. */
function pushNote(notes, note) {
  const list = Array.isArray(notes) ? [...notes] : [];
  list.push(note);
  return list.slice(-10);
}

/** Extract a message string from an unknown error. */
function messageOf(error) {
  return String(error?.message ?? error).slice(0, 300);
}

/** `null`-safe token text for effect lines. */
function describe(tokens) {
  return tokens === undefined || tokens === null ? "unknown" : String(tokens);
}

/**
 * Await one promise with a hard timeout so a tool call cannot hang.
 *
 * The timer is ref'd and cleared on settle: `unref()` would let the event loop
 * go idle while an awaited race is still pending (observable as "unsettled
 * top-level await" when this helper is exercised standalone), while never
 * clearing it would keep the loop alive past the operation it guards.
 *
 * Review note: the reported P6a does not reproduce — `Promise.race` already
 * attaches a handler to every input, so a late rejection from the loser is not
 * an unhandledRejection. The explicit no-op catch is defence in depth; it is
 * deliberately not part of the race, which would turn a real failure back into
 * a resolution.
 */
function withTimeout(promise, ms) {
  void promise.catch(() => undefined);
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Surrogate signal for callers that ran without a cancellation scope. */
const NEVER_ABORTED = new AbortController().signal;

/** The execution's cancellation signal, or a never-aborting surrogate. */
function signalOf(exec) {
  const signal = exec?.signal;
  return signal !== undefined && typeof signal.throwIfAborted === "function" ? signal : NEVER_ABORTED;
}

/** Require a non-empty string argument. */
function requireText(value, field, tool) {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${tool}: ${field} must be a non-empty string`);
  return value;
}

/** Require the calling agent supplied by tool discovery. */
function callingAgent(agent, tool) {
  if (agent === undefined) throw new Error(`${tool} requires a calling Agent`);
  return agent;
}

/** Require a resolvable Team membership for the caller. */
function requiredMembership(ctx, caller, tool) {
  const membership = membershipOf(ctx, caller);
  if (membership === undefined) throw new Error(`${tool} is available only to a live Team member`);
  return membership;
}

/** Lead-only gate for mutating actions. */
function requireLead(membership, action) {
  if (membership.role !== "lead") throw new Error(`${action} is Lead-only`);
}

// ---------------------------------------------------------------------------
// the settlement-notice guard (issue 4)
// ---------------------------------------------------------------------------

/**
 * Suppress a second settlement notice for the *same* Activation object.
 *
 * The notice is produced by `ContinuableActivationRegistry.notifySettlement`
 * — a method on the **activation registry**, not on the `subagents` service
 * (`@deepseek-ai/dsh-subagent/lib/index.js:1254` defines it; `:1248` is its
 * only internal call site). The live path is
 * `ctx.subagents.continuations.activations.notifySettlement`
 * (`SubagentRuntime.continuations` at `:2826/:2842`, its `activations` field at
 * `:1662`). Wrapping `subagents.notifySettlement` — the obvious-looking
 * target — silently does nothing on a real kernel, which is exactly the kind
 * of "reported active but never fired" bug this guard must not have.
 *
 * Two more traps this implementation avoids:
 *
 *   - `ctx.get("subagents")` is a cordis Proxy. `Object.defineProperty` on it
 *     lands on the real instance (no trap), but a `readback !== wrapper` check
 *     always fails because the Proxy's `get` re-wraps the function value. So
 *     success is decided by the descriptor on the *owning object* and by a
 *     marker property on the wrapper, never by reference equality.
 *   - The wrapper is marked, so a second attempt is idempotent even through a
 *     Proxy, instead of stacking one more layer per tool call.
 */
const GUARD_MARK = "__dshTeamConductorGuard";

/** The wrapper created by this plugin, if `value` is one of ours. */
function isOurWrapper(value) {
  return typeof value === "function" && value[GUARD_MARK] === PLUGIN_ID;
}

/**
 * Locate the activation registry that owns `notifySettlement`.
 * @returns the owning object plus a scope label, or undefined.
 */
function resolveActivationRegistry(ctx, agent) {
  const found = resolveService(ctx, "subagents", agent);
  const service = found.service;
  if (service === undefined) return undefined;
  const candidates = [
    ["subagents.continuations.activations", service.continuations?.activations],
    ["subagents.activations", service.activations],
    // DSH 0.2.2 moved the delivery into SubagentManager: the activation registry
    // (`continuations.activations`) is gone, and `notifySettlement(activation,
    // terminal)` now lives on the manager the runtime holds.
    ["subagents.manager", service.manager]
  ];
  for (const [scope, registry] of candidates) {
    if (registry !== undefined && registry !== null && typeof registry.notifySettlement === "function") {
      return { registry, scope };
    }
  }
  return undefined;
}

/**
 * Wrap one method once, in place, and return the wrapper (or undefined).
 *
 * Success is judged from the descriptor actually installed on `owner`, so a
 * Proxy readback cannot produce a false negative.
 */
function wrapMethodOnce(owner, methodName, makeWrapper) {
  const current = owner[methodName];
  if (typeof current !== "function") return undefined;
  if (isOurWrapper(current)) return { wrapper: current, original: undefined, alreadyInstalled: true };
  const wrapper = makeWrapper(current);
  wrapper[GUARD_MARK] = PLUGIN_ID;
  try {
    Object.defineProperty(owner, methodName, { value: wrapper, writable: true, configurable: true, enumerable: false });
  } catch {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(owner, methodName);
  return descriptor?.value === wrapper ? { wrapper, original: current, alreadyInstalled: false } : undefined;
}

/** Install (idempotently) the settlement-notice guard. */
function ensureGuard(ctx, state, agent) {
  if (state.options.dedupeSettlementNotices !== true) {
    state.guardStatus = "disabled";
    return state.guardStatus;
  }
  const target = resolveActivationRegistry(ctx, agent);
  if (target === undefined) {
    // A service that exists but has not published its registry yet is a
    // *transient* state: `SubagentRuntime` assigns `continuations` inside an
    // inject callback (dsh-subagent/lib/index.js:2837-2847). Report `pending`
    // so a later tool call retries, and reserve `unsupported` for a kernel that
    // really has no such seam.
    const service = resolveService(ctx, "subagents", agent).service;
    state.guardStatus = service === undefined || service.continuations === undefined ? "pending" : "unsupported";
    return state.guardStatus;
  }
  // P4: revalidate the owner instead of trusting the early return. A fiber
  // reload hands out a brand-new registry instance, and a guard left on the old
  // one would keep reporting `active` while never firing again.
  if (state.guard !== undefined && state.guard.owner === target.registry && isOurWrapper(target.registry.notifySettlement)) {
    state.guardStatus = "active";
    return state.guardStatus;
  }
  if (state.guard !== undefined) state.guard = undefined;
  try {
    const seen = new WeakSet();
    const wrapped = wrapMethodOnce(target.registry, "notifySettlement", (original) => function notifySettlementOnce(activation, terminal) {
      try {
        if (activation !== null && typeof activation === "object") {
          if (seen.has(activation)) {
            state.stats.suppressedNotices += 1;
            return undefined;
          }
          seen.add(activation);
        }
      } catch {
        /* never let the guard itself break settlement */
      }
      return original.apply(this, [activation, terminal]);
    });
    if (wrapped === undefined) {
      state.guardStatus = "failed";
      return state.guardStatus;
    }
    state.guard = { owner: target.registry, scope: target.scope, wrapper: wrapped.wrapper, original: wrapped.original };
    state.guardStatus = "active";
  } catch (error) {
    ctx.logger?.warn?.(`[${PLUGIN_ID}] settlement guard was not installed: ${messageOf(error)}`);
    state.guardStatus = "failed";
  }
  return state.guardStatus;
}

/** Remove the guard (only used by the plugin's own disposal path). */
function removeSettlementGuard(ctx, state) {
  if (state.guard === undefined) return;
  try {
    const owner = state.guard.owner;
    if (isOurWrapper(owner?.notifySettlement) && typeof state.guard.original === "function") {
      owner.notifySettlement = state.guard.original;
    }
  } catch {
    /* best effort */
  }
  state.guard = undefined;
  state.guardStatus = "removed";
}

// ---------------------------------------------------------------------------
// the injected policy (issues 3, 5, 6 + the operating discipline for 1/2/4)
// ---------------------------------------------------------------------------

/** Model-facing guidance, injected into every Team member's prompt. */
function policyText(options) {
  const conductor = conductorEngine(options);
  const session = sessionEngine(options);
  const engineLines = session
    ? ["**当前委派引擎：session。** 团队成员是独立的普通 DSH 会话，与 Lead 一样可在会话列表中打开。团队关联只存在本插件侧车中；成员不属于 subagent 池，也没有 parentSession。**成员统一收在侧栏里一个名为「Agent Team」的工作区下**（一个可折叠文件夹，不是散落在「未分组」里；由 `memberWorkspace` 配置，可选 `lead`／`none`）；主要入口仍是 Lead 的 Agent Team 面板（点成员行的「打开会话」）。旧 conductor 子代理会话不会自动迁移。"]
    : conductor
    ? [
      "**当前委派引擎：conductor。** 团队成员是本插件起的**可续接子代理**，名册在插件自己的侧车里——所以改名、删除、复用都是普通编辑，删除会把名额**还给子代理池**（池上限是 `dsh-subagent` 的 `maxActiveSubagents`，默认 8，随 handle 释放回收）。没有 TEAM_MEMBER_LIMIT，也没有「名字永不复用」这回事。内核 Agent Teams 层在本组合里是关掉的。"
    ]
    : [
      "**当前委派引擎：kernel（内核 Agent Teams）。** 成员是内核 roster 条目：名字永不复用、行不可删除，所以删除靠「墓碑 + 拦截消息 + 上限 +1 补偿」。"
    ];
  const addLine = session
    ? "**成员的增删只有 Lead 能做**：Lead 通过工具、或人通过 Agent Team 面板；成员自己调用 `team_member_add` / `team_member_delete` 会收到 Lead-only 错误。team_member_add：用 sessionController.create 建独立普通会话，关联到 Team，再发送初始简报。context=fork 在此引擎不可用。"
    : conductor
    ? "team_member_add：新建成员——**真的会起一个可续接子代理**（`context: fresh` 无记忆 / `fork` 继承 Lead 已完成轮次），child id 记进侧车名册。不占内核名额，只受子代理池上限约束。"
    : "team_member_add：新建成员（name/description/brief，可带 alias/priority/tags；满员时按 auto_capacity 自动提额，不会再撞 TEAM_MEMBER_LIMIT）。";
  const modelLine = '**默认全队同一个模型**（`syncMemberModels` 默认 true）：新建成员会自动继承 Lead 的模型；`team_member_edit(action=model)` 会把 **Lead 和所有成员一起切**（target 用谁都一样，建议用 `lead`）；显式 `team_member_add(model=...)` 是该成员的一次性覆盖。关掉同步（`syncMemberModels: false`）才回到「逐成员各自模型」。**默认全队同一个模型**（`syncMemberModels` 默认 true）：新建成员会自动继承 Lead 的模型；`team_member_edit(action=model)` 会把 **Lead 和所有成员一起切**（target 用谁都一样，建议用 `lead`）；显式 `team_member_add(model=...)` 是该成员的一次性覆盖。关掉同步（`syncMemberModels: false`）才回到「逐成员各自模型」。成员的模型可以换：新建时传 team_member_add(model="provider/model")，事后用 team_member_edit(action="model", value="provider/model")。sessionController.selectModel 将选择应用到该会话，但也会在后台保存为全局默认；切换可能影响以后创建的会话默认模型。';
  const deleteLine = session
    ? "team_member_delete：解除 Team 关联并归档记录，保留独立会话及历史；同名可再次使用。"
    : conductor
    ? "team_member_delete：删除成员——drain 该子代理（**名额还给池，可立即重建同名成员**）+ 记录归档备查。不是「墓碑」，是真的释放；重建同名成员是正常用法。"
    : "team_member_delete：硬删除（不可逆）：中断并释放运行激活、在编排层立墓碑、并让任何通道发给它的消息都被拒绝；同时自动补 1 个名额，使「删掉再新建」真的可行。注意内核 roster 是只能追加的日志、投影只允许 provisioning→active|failed，所以已 active 的记录无法被改写或移除——上游仍会把它显示为 inactive，真正的效果来自编排层墓碑 + 消息拦截 + 提额。";
  const renameNote = sidecarEngine(options)
    ? "改名是纯侧车操作（名册属于本插件），旧名字会进 formerNames 继续可寻址。"
    : "内核 durable name 不可改（投影禁止），改名发生在编排层，旧名字仍然可寻址。";
  const capacityLine = session
    ? "team_capacity_set：独立会话模式没有 Team 成员名额上限，此操作只返回说明。"
    : conductor
    ? "team_capacity_set：conductor 引擎下容量来自 `dsh-subagent` 的 `maxActiveSubagents`（组合期配置），运行期改不了 → 该工具会返回说明而不是假装成功；要扩容请改 profile 配置。"
    : "team_capacity_set：直接改成员上限（随 profile 配置而来：本机 desktop 为 8，内核默认 16）。收到 TEAM_MEMBER_LIMIT 时用它。";
  return [
    "Team 编排由 dsh-team-conductor 提供统一入口；别靠猜状态，先看再动。",
    "",
    "**触发词 → 必用本插件**：用户提到 agent team / Agent Teams / 智能体团队 / 团队 / 队友 / teammate / 多智能体协作 / 派活 / 任务板 时，一律用下面这套 `team_*` 工具。本组合里内核 Team 的工具实体已被禁用（`agent-team`/`tool-agent-team`/`ui-agent-team`）：不要去找内核的 Team 工具、也不要用裸 subagent 去模拟团队。正确开场是先用 `team_overview` 看现状。",
    "只有 Team 成员的会话能看见这些工具；非成员会话看不到属正常（不是插件没加载）。",
    "**注意区分**：`send_message({agent, message})`、`list_agents()`、`interrupt_agent`、`wait_agent`、`subagent` 这些是 **DSH 自带的普通子代理工具**，不属于本插件、也不是团队成员名册——它们按 agent id 工作，`list_agents` 列的是整棵子代理树。团队的事一律用 `team_*`。",
    session ? "团队成员统一收在侧栏的一个「Agent Team」工作区里（一个可折叠文件夹，而不是散落在「未分组」）；**主要入口仍是 Lead 的 Agent Team 面板**（点成员行的「打开会话」）。澄清一点：侧栏会列出**所有**会话，没挂到任何工作区的会被归进「未分组」——所以「不挂载」不等于「不显示」。**团队成员的标识**：成员会话标题形如 `Agent Team · <名字> · <lead 短 id>`——所有团队的成员共用一个文件夹，所以标题里必须带 Lead，否则看不出是谁的成员；团队关联在 `team_overview` 中查看。" : "**团队成员的标识**：本插件起的成员在子智能体面板里 label 形如「Agent Team · <名字>」、mode 为 continuable；一次性子代理是 one-shot 且没有这个前缀。",
    "旧工具名只剩三个别名（其余名字在 DSH 0.2.2 里已归普通子代理工具，重名会顶掉标准工具）：`spawn_teammate`→`team_member_add`（prompt 映射为 brief）、`team_task_create`→`team_task_add`（subject/blocked_by/write_scopes 映射为 title/deps/files）、`team_task_get`→`team_task_list`。",
    "",
    ...engineLines,
    "",
    "team_overview：一次拿到 roster（别名/职责/优先级/标签/是否已退休）、每个成员的上下文占用与饱和等级、容量（已用/上限/剩余）、以及本会话的 subagent 结算通知账本。",
    "`availability` 的取值是有意的：`idle-ready` 才是「空闲且健康」；`awaiting-review`＝刚提交任务等审议（不是坏了，但别急着给它派新活）；`error`＝**上一轮失败**（诊断里有失败信息与 code）；`blocked`＝上一轮被拦下没执行；`working`＝正在跑；`retired`/`deleted` 是主动下线。**看到 error/blocked 不要当成空闲**：先读 diagnostics，必要时让成员重跑或换模型，再派活。\n续用任何 teammate 之前先看它：标了 near_saturated / over 的成员不要再反复唤醒——先 team_member_edit(action=compact) 压缩其上下文，或把剩余工作交给一个全新 subagent。同一 child 且摘要与正文哈希相同的结算通知按一条计，不要当成新一轮完成。",
    "",
    session ? "team_member_edit：编辑成员（alias/rename/describe/priority/tags/budget/model/rebrief/reassign/retire/restore/compact/interrupt）。retire 是可逆的软下线：标记成员，若正在运行则 cancel 当前轮；会话历史保留。" : "team_member_edit：编辑成员（alias/rename/describe/priority/tags/budget/rebrief/reassign/retire/restore/compact/interrupt）。retire 是可逆的软下线：标记成员并释放其运行激活。",
    `成员干完一段活不要急着新建：复用现有成员通常比新建便宜——先看它是否 retired/idle，再 team_member_edit(action=reassign, target=该成员, value=新名字, message=新简报, compact_first=true) 一次调用完成「改名 + 派新简报」，把老成员直接流转到下一段。reassign 会顺手清 retired、用简报首行更新职责描述。${renameNote}`,
    addLine,
    modelLine,
    "任务板（本插件自带，两引擎通用）：team_task_add 建任务（deps 声明依赖、files 声明预计触及的文件）；team_task_list 看板（status/owner/ready/blockedBy/overlaps/revision）；team_task_update 改（claim|assign|complete|release|reopen|cancel|edit）——**所有改动都要 expected_revision**，它是并发保护，用旧 revision 会被拒，先 list 再改。写作用域重叠只报警、不阻止。做完一段工作先找下一段可领任务（ready=true）并用 claim 认领，比新建成员便宜。**写任务要写详细**：`details` 写清背景、去哪看、约束和怎么验证（读者没有任何上下文，不要复述标题）；`acceptance` 写「什么算做完」（一条能判定的检查：某个测试通过、某个文件存在、某个数字对）。看板会记录**认领人（别名 + durable 名）、认领时间、认领方式（自己认领 / Lead 指派 / 自动派发）**，以及完成人与完成时间——所以 claim 之后不要再用 assign 覆盖别人。**完成即提交审议**：接手任务的一方做完先 `team_task_update(action=\"complete\", report=\"你做了什么、怎么验证的\")`——任务会进入 `review`，插件**自动把报告发给 Lead**（不需要你自己再 team_message）；Lead 收到后必须**审议**：`action=\"approve\"` 才算完成，不满意就 `action=\"reject\", review_note=\"要改什么\"` 退回给原负责人（任务回到 in_progress，完成戳清空）。Lead 自己做的任务 complete 直接 done，不产生审议请求。**接手任务的一方做完必须 `team_task_update(action=\"complete\")`**：任务停在 in_progress 会一直占着 owner 与写作用域，自动派活也不会再给它派新任务（调度器只派 pending、且只看手上没有未完成任务的成员）——「做完标完成」是连续接活的前提。**交付必须让 Lead 知道（硬要求）**：完成任何工作——哪怕没有对应任务——都要用 `team_message` 向 Lead 发一条结论（target 写 `lead`），写清「改了什么 / 怎么验证 / 还剩什么风险」；只把结论留在自己会话里等于没交付。有对应任务时用 `complete` 提交，插件会自动把报告转给 Lead。另有兜底：某一轮做完了却没汇报，插件会替你向 Lead 转达一次（同一轮只转一次）。",
    options?.autoAssign?.enabled === true
      ? `自动分配：**已开启**（每 ${Math.round(options.autoAssign.intervalMs / 1000)} 秒一轮，每轮最多 ${options.autoAssign.maxPerTick} 个）。它只把 ready、无 owner、且不与其他 in_progress 任务撞文件的任务派给空闲成员，并给该成员发一条认领简报；派发失败会回滚认领。你不需要手动指派，但仍可用 team_task_update(action=assign) 覆盖。`
      : "自动分配：当前**关闭**（profile 里 `autoAssign.enabled=true` 才开）。要派活就自己 team_task_update(action=assign) 或让成员 claim。",
    deleteLine,
    capacityLine,
    session ? "team_message：按名字/别名向独立成员会话发送 queue 模式消息；已退休成员需先 restore。" : "team_message：按名字/别名给 teammate 发消息；target 写成 child session id 就能直接 steer 一个非 roster 的 continuable subagent——这是给 subagent 中途下指令的通道。被删除的成员在任何通道都不可达。",
    "",
    "委派方式怎么选：一次性的、有界的、能自包含的收尾任务用 subagent（全新上下文、只回结果、不占团队名额）；需要反复中途 steer 的长期角色才用 durable teammate。默认策略是「同类收尾任务逐轮新建 subagent」，而不是反复唤醒同一个 teammate。",
    "",
    "改代码的纪律：用编辑工具就地改——先 read 刷新观察状态，再用唯一字符串替换（不要用行号，行号会漂移），一次一处、改完立刻跑自检。不要生成外部补丁脚本，也不要用 shell heredoc 打补丁：那类脚本会因为引号/语法问题静默失败，看起来「改过了」其实产物没变。编辑若报观察状态已过期或未读，正确恢复是先重新 read 该文件再编辑，别放弃本轮。"
  ].join("\n");
}

// ---------------------------------------------------------------------------
// installation
// ---------------------------------------------------------------------------

/** Validate and default the bundle config. */
function normalizeOptions(ctx, config) {
  const raw = config !== null && typeof config === "object" && !Array.isArray(config) ? config : {};
  for (const key of Object.keys(raw)) {
    if (!KNOWN_CONFIG_KEYS.has(key)) ctx.logger?.warn?.(`[${PLUGIN_ID}] unknown config key "${key}" was ignored`);
  }
  return {
    dedupeSettlementNotices: raw.dedupeSettlementNotices !== false,
    blockDeletedTargets: raw.blockDeletedTargets !== false,
    defaultContextWindow: finite(raw.defaultContextWindow),
    maxOverviewNotices: Math.max(1, Math.min(50, Math.round(finite(raw.maxOverviewNotices) ?? 10))),
    // Which layer owns delegation. "kernel" uses the Agent Teams roster;
    // "conductor" spawns ordinary continuable subagents and keeps the roster in
    // our sidecar (edit/remove/reuse freely, slots returned to the pool).
    // v1.0: a Team member is an ordinary independent session when the composition
    // can create sessions (`sessionController`, which only the desktop/API
    // composition mounts). Otherwise fall back to continuable subagents. Explicit
    // "kernel" / "conductor" / "session" still win.
    delegationEngine: ["kernel", "conductor", "session", "auto"].includes(raw.delegationEngine) ? raw.delegationEngine : "auto",
    // Dispatcher for the shared task board: off by default, because silently
    // waking members costs money and tokens. When on it hands ready tasks to
    // idle members, claim-first (compare-and-set) and rolls back on a failed wake.
    // Register the kernel Team tool names as thin aliases to ours, so prompts,
    // skills and habits that still say spawn_teammate/send_message keep working.
    legacyAliases: raw.legacyAliases !== false,
    // Prefix shown as the member's row title in the subagent panel, so a durable
    // team member cannot be mistaken for an ad-hoc one-shot subagent.
    memberLabelPrefix: typeof raw.memberLabelPrefix === "string" && raw.memberLabelPrefix.trim() !== ""
      ? raw.memberLabelPrefix.trim()
      : MEMBER_LABEL_PREFIX,
    // Members are ordinary sessions, but they must not show up in the project's
    // session list: the only way in is the Lead's Agent Team panel. A workspace
    // attachment is what puts a session in the sidebar — and a session attached to
    // *no* workspace is not hidden either, it lands in the "ungrouped" bucket
    // (dsh-client-ui-workspace: groupByWorkspace() pushes every unaccounted row
    // there). So members go into ONE dedicated workspace of their own, which the
    // sidebar shows as a single collapsible folder.
    //   dedicated (default) — a workspace titled "Agent Team" under DSH_HOME
    //   lead                — the Lead's own workspace (they appear in the project)
    //   none                — no attachment (they land in 未分组)
    memberWorkspace: raw.memberWorkspace === "lead" || raw.memberWorkspace === "none"
      ? raw.memberWorkspace
      : raw.attachMembersToWorkspace === true
        ? "lead"
        : "dedicated",
    memberWorkspaceTitle: typeof raw.memberWorkspaceTitle === "string" && raw.memberWorkspaceTitle.trim() !== ""
      ? raw.memberWorkspaceTitle.trim()
      : "Agent Team",
    memberWorkspacePath: typeof raw.memberWorkspacePath === "string" && raw.memberWorkspacePath.trim() !== ""
      ? raw.memberWorkspacePath.trim()
      : undefined,
    attachMembersToWorkspace: raw.attachMembersToWorkspace === true,
    // v1.4: the team shares one model by default. Switching any member switches the
    // Lead and every member; new members inherit the Lead's model. Explicit
    // `model=` on team_member_add stays a per-member override.
    syncMemberModels: raw.syncMemberModels !== false,
    // A teammate that finishes a turn without telling the Lead is the failure the
    // user called out; the dispatcher relays one line per turn (coalesced).
    relayMemberCompletions: raw.relayMemberCompletions !== false,
    relayCoalesceMs: Math.max(5000, Math.min(600000, Math.round(finite(raw.relayCoalesceMs) ?? 60000))),
    autoAssign: {
      // On by default: the dispatcher only hands out ready tasks to free members,
      // and a board that nobody advances is the common failure. `enabled: false`
      // still turns it off, which is what you want if wakes cost money.
      // `enabled: false` is the only way to turn it off; anything else (including
      // an omitted block) leaves the dispatcher running.
      enabled: raw.autoAssign?.enabled !== false,
      intervalMs: Math.max(3000, Math.min(600000, Math.round(finite(raw.autoAssign?.intervalMs) ?? 15000))),
      maxPerTick: Math.max(1, Math.min(5, Math.round(finite(raw.autoAssign?.maxPerTick) ?? 1)))
    },

    deleteCompensation: Math.max(0, Math.min(5, Math.round(finite(raw.deleteCompensation) ?? 1))),
    freshProvider: typeof raw.freshProvider === "string" && raw.freshProvider.length > 0 ? raw.freshProvider : "spawn",
    forkProvider: typeof raw.forkProvider === "string" && raw.forkProvider.length > 0 ? raw.forkProvider : "fork",
    verboseLogging: raw.verboseLogging === true
  };
}

/**
 * Install the conductor tools and policy into one live agent scope.
 *
 * `tools` is built **once** by the caller and registered into every member
 * scope: the definitions capture nothing agent-specific (the caller arrives as
 * `exec.agent`), so rebuilding six closures per member was pure waste — with a
 * 16-member roster that was 96 copies.
 */
function install(agent, ctx, state, tools) {
  refreshEngine(ctx, agent, state);
  // The engine may only be known now (it is lazily resolved), so re-derive the
  // delete guard's verdict: with a sidecar engine it is "not-applicable", and
  // leaving it at the apply-time "pending" looked like a transient failure forever.
  if (state.deleteGuardStatus === "pending") ensureDeleteGuard(ctx, state, agent);
  if (state.guardStatus === "pending") ensureGuard(ctx, state, agent);
  const scoped = agent.ctx;
  const disposers = [];
  const register = (disposer) => {
    if (typeof disposer === "function") disposers.push(disposer);
  };
  const failures = [];
  try {
    register(scoped.systemPrompt?.section?.({ name: SECTION_NAME, order: SECTION_ORDER, text: policyText(state.options) }));
  } catch (error) {
    failures.push(`policy section: ${messageOf(error)}`);
  }
  for (const tool of tools) {
    try {
      register(scoped.tools?.register?.(tool));
    } catch (error) {
      failures.push(`tool ${tool.name}: ${messageOf(error)}`);
    }
  }
  if (failures.length > 0) {
    ctx.logger?.warn?.(`[${PLUGIN_ID}] partial install for agent "${agent.id}": ${failures.join("; ")}`);
    state.stats.installFailures = (state.stats.installFailures ?? 0) + failures.length;
  }
  state.toolNames = tools.map((tool) => tool.name);
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        /* teardown is best effort */
      }
    }
  };
}

/** Plugin entry point. */
export function apply(ctx, config = {}) {
  const options = normalizeOptions(ctx, config);
  const state = {
    options,
    installed: new Map(),
    stats: { suppressedNotices: 0, blockedDeletedSends: 0, installFailures: 0 },
    guard: undefined,
    deleteGuard: undefined,
    toolNames: []
  };
  state.guardStatus = ensureGuard(ctx, state);
  state.deleteGuardStatus = ensureDeleteGuard(ctx, state);
  state.statusRouteStatus = ensureStatusRoute(ctx, state);
  // Several host services bind *after* this plugin in the shipped profile, so a
  // one-shot attempt at apply time reports `pending` (or, before the route was
  // made idempotent, silently lost the route for the whole process). Re-drive
  // the idempotent installs from the cordis service-binding hook (the same seam
  // dsh-agent-preset-registry uses) and lazily from every tool call.
  const RETRIABLE_SERVICES = new Set(["subagents", "agentTeams", "webServer"]);
  try {
    ctx.on("internal/service", (serviceName) => {
      if (!RETRIABLE_SERVICES.has(serviceName)) return;
      ensureGuard(ctx, state);
      ensureDeleteGuard(ctx, state);
      ensureStatusRoute(ctx, state);
      for (const agent of listAgents(ctx)) {
        ensureGuard(ctx, state, agent);
        ensureDeleteGuard(ctx, state, agent);
      }
    });
  } catch (error) {
    ctx.logger?.warn?.(`[${PLUGIN_ID}] service-binding hook was not registered: ${messageOf(error)}`);
  }

  // Built once: every scope registers the same definitions (the caller arrives
  // as `exec.agent`), so a 16-member roster no longer allocates 96 closures.
  /**
   * Build the tool list once, after the engine is known.
   *
   * `delegationEngine: "auto"` cannot be resolved at `apply` time: the services that
   * decide it may still be binding. Building the tools eagerly meant the engine was
   * still "auto" when `buildTools` decided whether to include the legacy aliases —
   * so a real session-engine process ended up with the nine canonical tools and no
   * aliases at all. Deferring to the first install (which always has an agent) fixed
   * that, and the wrapper re-resolves per call in case the composition changes.
   */
  const ensureTools = (agent) => {
    if (state.tools !== undefined) return state.tools;
    refreshEngine(ctx, agent, state);
    state.tools = buildTools(ctx, state.options, state).map((tool) => ({
      ...tool,
      async execute(args, exec) {
        refreshEngine(ctx, exec?.agent, state);
        return tool.execute(args, exec);
      }
    }));
    state.toolNames = state.tools.map((tool) => tool.name);
    return state.tools;
  };
  state.ensureTools = ensureTools;
  const maybeInstall = (agent) => {
    if (state.installed.has(agent)) return;
    if (membershipOf(ctx, agent) === undefined) return;
    try {
      state.installed.set(agent, install(agent, ctx, state, ensureTools(agent)));
    } catch (error) {
      ctx.logger?.warn?.(`[${PLUGIN_ID}] install for agent "${agent.id}" failed: ${messageOf(error)}`);
    }
  };
  state.installAgent = maybeInstall;

  for (const agent of listAgents(ctx)) maybeInstall(agent);
  ctx.on("agent/created", ({ agent }) => maybeInstall(agent));
  ctx.on("agent/disposed", ({ agent }) => {
    state.installed.get(agent)?.();
    state.installed.delete(agent);
  });
  ctx.effect(
    () => () => {
      for (const dispose of state.installed.values()) dispose();
      state.installed.clear();
      removeSettlementGuard(ctx, state);
      removeDeleteGuard(state);
      if (state.autoAssignTimer !== undefined) {
        try {
          clearInterval(state.autoAssignTimer);
        } catch {
          /* teardown is best effort */
        }
        state.autoAssignTimer = undefined;
      }
      try {
        state.statusRouteDisposer?.();
      } catch {
        /* teardown is best effort */
      }
      state.statusRouteDisposer = undefined;
    },
    `${PLUGIN_ID}.scopedTools()`
  );

  // Loopback status route — the cheap way to verify the plugin mounted.
  ensureStatusRoute(ctx, state);

  // Optional dispatcher: hands ready tasks to idle members. Off unless the profile
  // asks for it, because every assignment costs a wake-up.
  // Dispatcher tick. It also carries the "member finished but never reported"
  // watchdog, so it runs whenever either job is enabled — turning dispatch off must
  // not silently disable delivery assurance.
  const dispatchOn = state.options.autoAssign?.enabled === true;
  const relayOn = state.options.relayMemberCompletions !== false;
  if (dispatchOn || relayOn) {
    const interval = dispatchOn ? state.options.autoAssign.intervalMs : 30000;
    const timer = setInterval(() => {
      void autoAssignTick(ctx, state).catch(() => undefined);
    }, interval);
    // Do not hold the process open just for the dispatcher.
    timer.unref?.();
    state.autoAssignTimer = timer;
  }

  ctx.logger?.info?.(
    `[${PLUGIN_ID}] v${PLUGIN_VERSION} mounted: tools=${state.toolNames.join(",") || "(none)"} ` +
      `engine=${state.options.delegationEngine ?? "kernel"} autoAssign=${state.options.autoAssign?.enabled === true ? `on/${state.options.autoAssign.intervalMs}ms` : "off"} ` +
      `settlementGuard=${state.guardStatus ?? "unknown"} deleteGuard=${state.deleteGuardStatus ?? "unknown"} ` +
      `statusRoute=${state.statusRouteStatus ?? "unknown"} teamService=${teamService(ctx) !== undefined}`
  );
}

/**
 * Register the loopback status route the first time `webServer` is available.
 *
 * Same trap as the guards, and this one bit in production: at a **cold boot**
 * the profile mounts this plugin before `webServer` binds, so a single
 * `apply()`-time `ctx.get("webServer")` returns undefined — and because apply
 * only runs once, the route then never exists (the endpoint answers 404 while
 * the plugin is perfectly healthy). It worked under hot reload only because
 * webServer was already there.
 *
 * So registration is idempotent and re-driven from the `internal/service` hook
 * and from every tool call. The disposer is parked in `state` and released by
 * the plugin's own teardown effect.
 */
function ensureStatusRoute(ctx, state) {
  if (state.statusRouteDisposer !== undefined) {
    state.statusRouteStatus = "active";
    return state.statusRouteStatus;
  }
  let webServer;
  try {
    webServer = ctx.get("webServer");
  } catch {
    webServer = undefined;
  }
  if (webServer === undefined || webServer === null || typeof webServer.register !== "function") {
    state.statusRouteStatus = "pending";
    return state.statusRouteStatus;
  }
  try {
    const disposer = webServer.register({
      kind: "exact",
      path: STATUS_ROUTE,
      handler: (req, res) => {
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.statusCode = 405;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: false, reason: "method-not-allowed" }));
          return;
        }
        if (!requestAllowed(req)) {
          res.statusCode = 403;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: false, reason: "forbidden" }));
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          ok: true,
          plugin: PLUGIN_ID,
          version: PLUGIN_VERSION,
          engine: state.options.delegationEngine,
          teamService: teamService(ctx) !== undefined,
          tools: state.toolNames,
          installedAgents: state.installed.size,
          settlementGuard: state.guardStatus ?? "unknown",
          settlementGuardScope: state.guard?.scope ?? null,
          suppressedNotices: state.stats.suppressedNotices,
          deleteGuard: state.deleteGuardStatus ?? "unknown",
          deleteGuardScope: state.deleteGuard?.scope ?? null,
          blockedDeletedSends: state.stats.blockedDeletedSends,
          statusRoute: state.statusRouteStatus ?? "unknown",
          clientHalf: state.clientHalf === undefined ? "absent" : state.clientHalf.loadedAt,
          clientDiag: state.clientHalf?.diag ?? null,
          installFailures: state.stats.installFailures,
          // Last `/team` payload size: a structured roster should be a few KB, so a
          // number in the MBs points at a field leaking an object.
          teamPayloadBytes: state.stats.lastTeamPayloadBytes ?? null,
          store: storeDir()
        }));
      }
    });
    state.statusRouteDisposer = typeof disposer === "function" ? disposer : () => {};
    state.statusRouteStatus = "active";
    // Second route: the browser half reports that it actually loaded. A client
    // bundle is registered by the host at composition time, so "the file is on
    // disk" says nothing about whether the page ever got it — without this the
    // only way to tell would be looking at the screen.
    try {
      const helloDisposer = webServer.register({
        kind: "exact",
        path: CLIENT_HELLO_ROUTE,
        handler: (req, res) => {
          res.setHeader("content-type", "application/json");
          if (req.method !== "POST") {
            res.statusCode = 405;
            res.end(JSON.stringify({ ok: false, reason: "method-not-allowed" }));
            return;
          }
          if (!requestAllowed(req)) {
            res.statusCode = 403;
            res.end(JSON.stringify({ ok: false, reason: "forbidden" }));
            return;
          }
          // The browser half sends what its slot registrations actually did, so
          // a silently rejected contribution is visible from a shell.
          const finish = (diag) => {
            state.clientHalf = {
              loadedAt: new Date().toISOString(),
              agent: String(req.headers["user-agent"] ?? "").slice(0, 120),
              diag: diag === null || typeof diag !== "object" ? null : diag
            };
            res.statusCode = 200;
            res.end(JSON.stringify({ ok: true, plugin: PLUGIN_ID }));
          };
          if (typeof req.on !== "function") {
            finish(null);
            return;
          }
          let body = "";
          req.on("data", (chunk) => {
            if (body.length < 8192) body += chunk;
          });
          req.on("end", () => {
            let diag = null;
            try {
              diag = JSON.parse(body);
            } catch {
              diag = null;
            }
            finish(diag);
          });
        }
      });
      const helloRelease = typeof helloDisposer === "function" ? helloDisposer : () => {};
      // Third route: the roster snapshot the sidebar panel polls.
      let teamRelease = () => {};
      try {
        const teamDisposer = webServer.register({
          kind: "exact",
          path: TEAM_ROUTE,
          handler: (req, res) => {
            res.setHeader("content-type", "application/json");
            if (req.method !== "GET" && req.method !== "HEAD") {
              res.statusCode = 405;
              res.end(JSON.stringify({ ok: false, reason: "method-not-allowed" }));
              return;
            }
            if (!requestAllowed(req)) {
              res.statusCode = 403;
              res.end(JSON.stringify({ ok: false, reason: "forbidden" }));
              return;
            }
            let snapshot;
            try {
              // Every session has its own Team (the roster is keyed by the root
              // session and the sidecar file is per root), so a panel that
              // always showed the first Lead was useless from any other session.
              // Accept `?session=<rootSessionId>` and otherwise return them all,
              // letting the browser half pick.
              snapshot = teamsSnapshot(ctx, sessionQuery(req), state.options);
            } catch (error) {
              snapshot = { ok: false, reason: messageOf(error) };
            }
            // File members of every listed Team into their dedicated workspace in
            // the background: the panel polls this route, so an old roster gets
            // cleaned up without the user doing anything (and without blocking the
            // response on workspace I/O).
            Promise.resolve()
              .then(async () => {
                const roots = (snapshot?.teams ?? []).map((team) => team?.root).filter((id) => typeof id === "string");
                for (const root of roots) await adoptMembers(ctx, state.options, root);
              })
              .catch(() => {});
            res.statusCode = 200;
            // Measure the payload: a roster that balloons (a model object, a whole
            // session in one field) makes the panel's fetch time out while the
            // route still answers 200, so the size belongs in the status route.
            const body = JSON.stringify(snapshot);
            state.stats.lastTeamPayloadBytes = body.length;
            res.end(body);
          }
        });
        teamRelease = typeof teamDisposer === "function" ? teamDisposer : () => {};
      } catch (error) {
        ctx.logger?.warn?.(`[${PLUGIN_ID}] team snapshot route was not registered: ${messageOf(error)}`);
      }
      // Fourth route: the console's action endpoint. It dispatches to the same
      // tool implementations the model uses, so the UI cannot drift.
      let actionRelease = () => {};
      try {
        const actionDisposer = webServer.register({
          kind: "exact",
          path: ACTION_ROUTE,
          handler: (req, res) => {
            res.setHeader("content-type", "application/json");
            if (req.method !== "POST") {
              res.statusCode = 405;
              res.end(JSON.stringify({ ok: false, reason: "method-not-allowed" }));
              return;
            }
            if (!requestAllowed(req)) {
              res.statusCode = 403;
              res.end(JSON.stringify({ ok: false, reason: "forbidden" }));
              return;
            }
            readJsonBody(req, 16384, (payload) => {
              const fail = (status, reason) => {
                res.statusCode = status;
                res.end(JSON.stringify({ ok: false, reason }));
              };
              try {
                const name = String(payload?.tool ?? "");
                if (!ACTION_TOOLS.has(name)) {
                  fail(400, `unknown tool "${name}"`);
                  return;
                }
                const tool = (state.tools ?? state.ensureTools?.(pickCaller(ctx, session)) ?? []).find((entry) => entry.name === name);
                if (tool === undefined) {
                  fail(503, "tools are not installed yet");
                  return;
                }
                const caller = pickCaller(ctx, typeof payload?.session === "string" ? payload.session : undefined);
                if (caller === undefined) {
                  fail(409, "no live Team member to act as");
                  return;
                }
                const args = payload?.args !== null && typeof payload?.args === "object" ? payload.args : {};
                Promise.resolve()
                  .then(() => tool.execute(args, { agent: caller }))
                  .then((value) => {
                    res.statusCode = 200;
                    res.end(JSON.stringify(unwrapToolResult(value) ?? { ok: true }));
                  })
                  .catch((error) => {
                    res.statusCode = 400;
                    res.end(JSON.stringify({ ok: false, reason: messageOf(error) }));
                  });
              } catch (error) {
                fail(400, messageOf(error));
              }
            });
          }
        });
        actionRelease = typeof actionDisposer === "function" ? actionDisposer : () => {};
      } catch (error) {
        ctx.logger?.warn?.(`[${PLUGIN_ID}] action route was not registered: ${messageOf(error)}`);
      }
      const statusRelease = state.statusRouteDisposer;
      state.statusRouteDisposer = () => {
        statusRelease();
        helloRelease();
        teamRelease();
        actionRelease();
      };
    } catch (error) {
      ctx.logger?.warn?.(`[${PLUGIN_ID}] client-hello route was not registered: ${messageOf(error)}`);
    }
  } catch (error) {
    state.statusRouteStatus = "failed";
    ctx.logger?.warn?.(`[${PLUGIN_ID}] status route was not registered: ${messageOf(error)}`);
  }
  return state.statusRouteStatus;
}

/**
 * `?session=<rootSessionId>` from a request URL, or undefined.
 * The Team roster lives in the kernel keyed by the root agent, so this is the
 * only handle that identifies "which team".
 */
function sessionQuery(req) {
  try {
    const raw = String(req.url ?? "");
    const index = raw.indexOf("?");
    if (index < 0) return undefined;
    const value = new URLSearchParams(raw.slice(index + 1)).get("session");
    return typeof value === "string" && value.length > 0 ? value.slice(0, 120) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Map any session id to the Team root it belongs to.
 *
 * The panel and every `/action` call are scoped by a session id, and inside a
 * member's conversation the id handed to us is that CHILD session's id. A child is
 * not a Team root: matching on it verbatim found no team (blank panel) and made
 * `pickCaller` return nothing, so UI actions failed with "no live Team member".
 * A conversation always means "the team of my Lead", so resolve upwards.
 */
function resolveTeamRoot(ctx, sessionId) {
  if (typeof sessionId !== "string" || sessionId === "") return { rootId: undefined, via: undefined };
  // Live agents carry the parent link in their session header; walking it is exact.
  const parents = new Map();
  try {
    for (const agent of listAgents(ctx)) {
      const header = agent?.session?.header;
      const parent = header?.parentSession;
      if (typeof parent !== "string" || parent === "") continue;
      for (const id of [header?.id, agent?.id]) {
        if (typeof id === "string" && id !== "") parents.set(id, parent);
      }
    }
  } catch {
    /* fall through to the sidecar lookup */
  }
  let current = sessionId;
  for (let depth = 0; depth < 16; depth += 1) {
    const parent = parents.get(current);
    if (typeof parent !== "string" || parent === "" || parent === current) break;
    current = parent;
  }
  if (current !== sessionId) return { rootId: current, via: "live" };
  // A dormant member is not a live agent, but its roster record still names its
  // child session, so the sidecar is the fallback that keeps the panel useful.
  try {
    for (const file of readdirSync(storeDir())) {
      if (!file.endsWith(".json")) continue;
      const rootId = file.slice(0, -".json".length);
      const store = readStore(rootId);
      const hit = Object.values(store?.members ?? {}).some((record) => record?.childId === sessionId && record?.deleted !== true && record?.removedFrom === undefined && record?.status !== "failed");
      if (hit) return { rootId, via: "sidecar" };
    }
  } catch {
    /* no store dir yet — treat the id as a root */
  }
  return { rootId: sessionId, via: undefined };
}

/**
 * Every live Team, or the one whose root matches `sessionId`.
 *
 * A Team only exists while its members are live agents, so this is inherently a
 * snapshot of the running process rather than of the session store.
 */
function teamsSnapshot(ctx, sessionId, options) {
  const groups = new Map();
  for (const agent of listAgents(ctx)) {
    let membership;
    try {
      membership = membershipOf(ctx, agent);
    } catch {
      continue;
    }
    if (membership === undefined) continue;
    const rootId = membership.root?.id ?? membership.id ?? agent.id;
    const group = groups.get(rootId) ?? { rootId, agents: [] };
    group.agents.push(agent);
    groups.set(rootId, group);
  }
  const resolved = sessionId === undefined ? undefined : resolveTeamRoot(ctx, sessionId);
  const rootFilter = resolved?.rootId;
  const teams = [];
  for (const group of groups.values()) {
    if (rootFilter !== undefined && group.rootId !== rootFilter) continue;
    const caller = group.agents.find((agent) => membershipOf(ctx, agent)?.role === "lead") ?? group.agents[0];
    try {
      teams.push(teamSnapshot(ctx, caller, group.rootId, options));
    } catch {
      /* a half-built team must not blank the whole panel */
    }
  }
  return {
    ok: true,
    plugin: PLUGIN_ID,
    version: PLUGIN_VERSION,
    // `sessionId` is the Team's own root; `requestedSessionId` is what the caller
    // asked for, and `resolvedFrom` says whether we walked up from a child.
    sessionId: rootFilter ?? null,
    requestedSessionId: sessionId ?? null,
    resolvedFrom: resolved?.via ?? null,
    teams,
    selected: teams[0] ?? null,
    // When the requested session has no live team (its Lead is gone), say so
    // instead of silently showing a different one.
    mismatch: rootFilter !== undefined && teams.length === 0 && groups.size > 0
  };
}

/**
 * Read-only roster snapshot for one Team.
 *
 * Deliberately skips context measurement: the panel polls it, and a detached
 * replay per member on every poll would be a poor trade for a list that mostly
 * answers "who is here and what can I do with them".
 */
function teamSnapshot(ctx, caller, rootId, options) {
  if (caller === undefined) return { ok: false, reason: "no live Team member" };
  const rows = rowsFor(ctx, caller, options);
  const store = readStore(rootId);
  const conductor = conductorEngine(options);
  const session = sessionEngine(options);
  // The ceiling only exists for the kernel engine. Under conductor the real
  // limit is the subagent pool's `maxActiveSubagents`, so reporting the kernel
  // fallback (8) here would be a number that governs nothing.
  const poolCap = conductor ? conductorPoolCap(ctx) : undefined;
  const max = session ? null : conductor ? poolCap ?? null : maxMembers(ctx);
  const teammates = rows.filter((row) => row.role === "teammate");
  // `used` is the honest admission figure: the kernel counts roster ENTRIES
  // ("maximum immutable roster entries per Team"), and an entry can never be
  // removed — a deleted member keeps occupying a slot forever. Surfacing the
  // tombstone/retired split is what stops "2/8" from being read as
  // "two members are usable".
  const tombstones = teammates.filter((row) => store.members[row.name]?.deleted === true).length;
  const retired = teammates.filter((row) => store.members[row.name]?.retired === true).length;
  return {
    ok: true,
    plugin: PLUGIN_ID,
    version: PLUGIN_VERSION,
    root: rootId,
    // The panel needs to know whether switching one model switches the whole team.
    syncMemberModels: options.syncMemberModels !== false,
    // The panel needs to know whether switching one model switches the whole team.
    syncMemberModels: options.syncMemberModels !== false,
    capacity: {
      used: teammates.length,
      serving: Math.max(0, teammates.length - tombstones - retired),
      deleted: tombstones,
      retired,
      max,
      free: max === null || max === undefined ? null : Math.max(0, max - teammates.length),
      configured: sidecarEngine(options) ? null : finite(teamService(ctx)?.config?.maxMembers) ?? null,
      engine: options.delegationEngine,
      full: max === null || max === undefined ? false : teammates.length >= max
    },
    // The shared task board, so the panel can show what work exists and who has
    // it. Cheap: it is already in the sidecar we just read.
    board: taskBoard(store),
    members: rows.map((row) => {
      const record = row.role === "teammate" ? store.members[row.name] ?? {} : {};
      // `lastTurn` comes from the member's own log: a live agent carries its
      // session; an unloaded one has none here (its pressure measurement reads the
      // persisted log separately, and `lastTurn` stays null rather than guessed).
      const liveSession = liveAgent(ctx, row.id)?.session;
      const lastTurn = lastTurnOf(liveSession);
      const reviewTask = Object.values(store.tasks ?? {}).find(
        (task) => task?.status === "review" && task.owner === row.name
      );
      return {
        target: row.name,
        // The durable address (kernel member id, or the conductor child session
        // id). The panel needs it to open the member's own conversation.
        id: row.id ?? null,
        displayName: record.alias ?? row.name,
        alias: record.alias ?? null,
        role: row.role,
        status: row.status,
        model: modelText(row.model) ?? null,
        description: record.description ?? row.description ?? null,
        priority: record.priority ?? null,
        tags: Array.isArray(record.tags) ? record.tags : [],
        retired: record.retired === true,
        deleted: record.deleted === true,
        // Same mapping as teamSnapshot, so the panel and the tool never disagree.
        availability: availabilityOf({ role: row.role, status: row.status, record, lastTurn, hasReview: reviewTask !== undefined }),
        lastTurn
      };
    })
  };
}

/**
 * The tools' output contract is `{ text: <JSON string> }` (see
 * TEXT_OUTPUT_SCHEMA). The console wants the structured value, so unwrap it —
 * accepting both the object form and a single text content block.
 */
function unwrapToolResult(value) {
  if (value === null || typeof value !== "object") return value;
  if (typeof value.text === "string") {
    try {
      return JSON.parse(value.text);
    } catch {
      return value;
    }
  }
  if (Array.isArray(value) && value.length === 1) {
    const only = value[0];
    if (only !== null && typeof only === "object" && only.type === "text" && typeof only.text === "string") {
      try {
        return JSON.parse(only.text);
      } catch {
        return value;
      }
    }
  }
  return value;
}

/** Parse a JSON request body with a hard size cap; `null` when unparseable. */
function readJsonBody(req, limit, done) {
  if (typeof req.on !== "function") {
    done(null);
    return;
  }
  let body = "";
  req.on("data", (chunk) => {
    if (body.length < limit) body += chunk;
  });
  req.on("end", () => {
    try {
      done(JSON.parse(body));
    } catch {
      done(null);
    }
  });
}

/**
 * The agent that acts on behalf of a request.
 *
 * Prefers a Lead, optionally restricted to one root session, because the tools
 * derive the Team from the calling agent's membership.
 */
function pickCaller(ctx, sessionId) {
  let agents = [];
  try {
    agents = listAgents(ctx);
  } catch {
    return undefined;
  }
  const rootId = sessionId === undefined ? undefined : resolveTeamRoot(ctx, sessionId).rootId;
  const scoped = rootId === undefined
    ? agents
    : agents.filter((agent) => {
      try {
        const membership = membershipOf(ctx, agent);
        return membership !== undefined && (membership.root?.id ?? membership.id ?? agent.id) === rootId;
      } catch {
        return false;
      }
    });
  return scoped.find((agent) => membershipOf(ctx, agent)?.role === "lead") ?? scoped[0];
}

/** Same loopback-only gate used by the other shipped profile plugins. */
function requestAllowed(req) {
  const headers = req.headers ?? {};
  if (headers["sec-fetch-site"] === "cross-site") return false;
  const host = headers.host;
  let endpoint;
  if (typeof host === "string") {
    try {
      endpoint = new URL(`http://${host}`);
      if (!LOOPBACK_HOSTNAMES.has(endpoint.hostname)) return false;
    } catch { return false; }
  }
  if (headers.origin !== undefined) {
    try {
      const origin = new URL(headers.origin);
      return endpoint !== undefined && origin.origin === endpoint.origin && LOOPBACK_HOSTNAMES.has(origin.hostname);
    } catch { return false; }
  }
  return true; // Local CLI requests have no Origin; the server binds loopback.
}

/** Test seam: the pure helpers above are not exported by the plugin surface,
 * but the smoke suite imports them through this underscored object. */
export const __test = {
  PLUGIN_ID,
  PLUGIN_VERSION,
  SECTION_NAME,
  SECTION_ORDER,
  STATUS_ROUTE,
  CLIENT_HELLO_ROUTE,
  TEAM_ROUTE,
  teamSnapshot,
  teamsSnapshot,
  sessionQuery,
  taskBoard,
  createTask,
  mutateTask,
  pickAutoAssignment,
  availabilityOf,
  lastTurnOf,
  modelText,
  autoAssignTick,
  pathsOverlap,
  pickCaller,
  membershipOf,
  readJsonBody,
  ACTION_ROUTE,
  TEXT_OUTPUT_SCHEMA,
  buildTools,
  defineConductorTool,
  validateSubset,
  assertArgumentShape,
  settlementLedger,
  resolveTarget,
  saturationLevel,
  effectiveBudget,
  ensureGuard,
  ensureDeleteGuard,
  isOurWrapper,
  wrapMethodOnce,
  resolveActivationRegistry,
  blockedTarget,
  deletedMemberById,
  assertNameAvailable,
  ensureStatusRoute,
  withTimeout,
  updateCapacity,
  normalizeStore,
  sealNote,
  renameMember,
  raiseCeiling,
  sealMemberInKernel,
  looksLikeSessionId,
  normalizeOptions,
  policyText,
  conductorSpawn,
  conductorDrain,
  digest,
  measureMember,
  dshHome,
  storeDir,
  storeFile,
  readStore,
  writeStore,
  updateMemberRecord
};
