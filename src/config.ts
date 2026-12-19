import { join } from 'node:path';
import type { FieldValues, RuntimeLaunchInput } from '../../application';
import { type AgentDefinition, agentName, isEmptyDefinition, parseAgentDefinition } from './definition.ts';

const toolNames: Record<string, string> = {
  read: 'read',
  write: 'write',
  edit: 'edit',
  multiedit: 'edit',
  bash: 'bash',
  grep: 'grep',
  glob: 'glob',
  ls: 'list',
  list: 'list',
  webfetch: 'webfetch',
  websearch: 'websearch',
  todowrite: 'todowrite',
  todoread: 'todoread',
  task: 'task',
  agent: 'task',
  notebookedit: 'edit',
};

export function openCodeTool(name: string): string {
  const key = name.trim().toLowerCase();
  return toolNames[key] ?? key;
}

// The permission OpenCode asks for a tool: every tool that writes files asks
// for `edit`.
function permissionOf(name: string): string {
  const tool = openCodeTool(name);
  return tool === 'write' || tool === 'patch' || tool === 'apply_patch' ? 'edit' : tool;
}

function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A list both set keeps every entry of each, the base's first, as the skill
// paths the worker sets and the session's own do.
export function merge(base: unknown, over: unknown): unknown {
  if (Array.isArray(base) && Array.isArray(over)) return [...new Set([...base, ...over])];
  if (!plain(base) || !plain(over)) return over === undefined ? base : over;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) merged[key] = merge(base[key], value);
  return merged;
}

const readingTools = ['read', 'glob', 'grep'];

// How OpenCode names a Tool of the Frontier MCP Server: the server's name,
// then the Tool's own, `frontier.open_page`, with its dot made an underscore.
const frontierTool = (name: string): string => `frontier_frontier_${name}`;

// The Frontier tools named, by operation: commas, spaces or lines apart, with
// or without `frontier.` before them. null when none are named, which gives all.
function namedFrontierTools(options: FieldValues): string[] | null {
  const value = options.frontierTools;
  if (typeof value !== 'string') return null;
  const names = value.split(/[\s,]+/).map((name) => name.replace(/^frontier\./, '')).filter((name) => /^[a-z_]+$/.test(name));
  return value.trim() === '' ? null : names;
}

type Action = 'allow' | 'ask' | 'deny';
type Rules = Record<string, Action | Record<string, Action>>;

// OpenCode takes the last rule that matches, so what is refused comes first and
// what is let through after it. A confined session gets no Frontier tool it
// does not name, since some of them run commands themselves; the ones named
// get `through`.
function limitsOf(options: FieldValues, through: Action): Rules | null {
  const named = namedFrontierTools(options);
  const confined = options.confined === true;
  if (!confined && named === null) return null;
  const rules: Rules = confined ? { '*': 'deny' } : { 'frontier_*': 'deny' };
  if (confined) for (const tool of readingTools) rules[tool] = 'allow';
  for (const name of named ?? []) rules[frontierTool(name)] = through;
  if (confined) rules.external_directory = 'deny';
  return rules;
}

// What reads, which nobody is asked about; a file of secrets OpenCode itself
// reads only once asked.
const reading: Rules = {
  read: { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask', '*.env.example': 'allow' },
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
  todoread: 'allow',
  todowrite: 'allow',
  skill: 'allow',
};

// The agents a person picks ask before every edit, command, fetch and MCP tool,
// so that whoever answers OpenCode's requests decides: Frontier at once under
// the Permission Mode `allow`, the person under `ask`. A confined session's
// agents are refused those anyway, and ask only before the Frontier tools named.
function askingOf(options: FieldValues): Rules {
  const limits = limitsOf(options, 'ask');
  return options.confined === true && limits ? limits : { '*': 'ask', ...reading, ...limits };
}

// An agent definition's tools bound its agent: those it lists are all it may
// use, each asking unless it reads, and those it refuses are refused. A
// confined session is bound by its own limits alone.
function definedOf(definition: AgentDefinition, options: FieldValues): Rules {
  if (options.confined === true || definition.tools === null) {
    const rules = askingOf(options);
    if (options.confined !== true) for (const tool of definition.disallowedTools ?? []) rules[permissionOf(tool)] = 'deny';
    return rules;
  }
  const rules: Rules = { '*': 'deny' };
  for (const tool of definition.tools) rules[permissionOf(tool)] = reading[permissionOf(tool)] ?? 'ask';
  for (const name of namedFrontierTools(options) ?? []) rules[frontierTool(name)] = 'ask';
  for (const tool of definition.disallowedTools ?? []) rules[permissionOf(tool)] = 'deny';
  return rules;
}

// What keeps the person's own instructions, skills and OpenCode configuration
// out of a session: OpenCode reads Claude Code's files and the directories above
// its own unless told not to, its configuration from XDG_CONFIG_HOME, and more
// of it from `.opencode` in the home directory. So its home is an empty
// directory, and what it keeps for itself, the person's sign-ins and its
// conversations among it, stays where it was. OpenCode 1.19.6 has no way to
// leave out a plugin in a `.opencode` above the directory it runs in: that runs.
export function withoutPersonalSetup(emptyDirectory: string, home: string, env: Record<string, string | undefined>): Record<string, string> {
  return {
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    HOME: emptyDirectory,
    USERPROFILE: emptyDirectory,
    XDG_CONFIG_HOME: emptyDirectory,
    XDG_DATA_HOME: env.XDG_DATA_HOME || join(home, '.local', 'share'),
    XDG_STATE_HOME: env.XDG_STATE_HOME || join(home, '.local', 'state'),
    XDG_CACHE_HOME: env.XDG_CACHE_HOME || join(home, '.cache'),
  };
}

export function launchConfig(input: RuntimeLaunchInput): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  // Every agent is held to the session's limits, OpenCode's own subagents
  // included, and within them nothing new asks: OpenCode's ACP passes on only
  // the requests of the session Frontier opened, so a subagent's request would
  // wait unanswered. A subagent starts only once its agent's `task` is answered.
  const permission = limitsOf(input.options, 'allow');
  const definition = parseAgentDefinition(input.agentDefinition);
  const variant = typeof input.model?.settings.variant === 'string' && input.model.settings.variant !== '' ? input.model.settings.variant : null;
  const model = input.model?.modelId ?? (definition.model && definition.model !== 'inherit' ? definition.model : null);
  if (model) config.model = model;
  // The session's title is asked of a small model, which OpenCode would choose
  // itself: a confined session says nothing to a model the person was not told of.
  if (model && input.options.confined === true) config.small_model = model;
  if (permission) config.permission = permission;
  // OpenCode reads every SKILL.md under each path, whatever its flags leave out
  // of the person's own setup. A confined session reads only its own directory,
  // and a Skill lives outside it.
  const skills = [...new Set((input.skills ?? []).map((skill) => skill.directory))];
  if (skills.length > 0 && input.options.confined !== true) config.skills = { paths: skills };
  // The agents a person picks: build, plan and the definition's. OpenCode reads
  // an agent's own rules after its defaults for it and after `permission`.
  const asking = askingOf(input.options);
  const agents: Record<string, Record<string, unknown>> = { build: { permission: asking }, plan: { permission: asking } };
  let primary = 'build';
  if (!isEmptyDefinition(definition)) {
    primary = agentName(definition);
    const agent: Record<string, unknown> = { mode: 'primary' };
    if (definition.description) agent.description = definition.description;
    if (definition.body !== '') agent.prompt = definition.body;
    agent.permission = definedOf(definition, input.options);
    if (model) agent.model = model;
    agents[primary] = agent;
    config.default_agent = primary;
  }
  if (model && variant) Object.assign(agents[primary]!, { model, variant });
  // What plan refuses of its own, which an ask read after it would undo: it
  // edits nothing and starts no general subagent, which would.
  if (input.options.confined !== true) agents.plan!.permission = { ...(agents.plan!.permission as Rules), edit: 'deny', task: { general: 'deny' } };
  config.agent = agents;
  return config;
}
