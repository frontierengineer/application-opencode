import { join } from 'node:path';
import type { FieldValues, RuntimeLaunchInput } from '../../application';
import { agentName, isEmptyDefinition, parseAgentDefinition } from './definition.ts';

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

type Rule = 'allow' | 'deny';

// OpenCode takes the last rule that matches, so what is refused comes first and
// what is let through after it. Nothing is ever `ask`: Frontier answers yes to
// every ask, so an ask would be an allow. A confined session gets no Frontier
// tool it does not name, since some of them run commands themselves.
export function permissionsOf(options: FieldValues): Record<string, Rule> | null {
  const named = namedFrontierTools(options);
  const confined = options.confined === true;
  if (!confined && named === null) return null;
  const rules: Record<string, Rule> = confined ? { '*': 'deny' } : { 'frontier_*': 'deny' };
  if (confined) for (const tool of readingTools) rules[tool] = 'allow';
  for (const name of named ?? []) rules[frontierTool(name)] = 'allow';
  if (confined) rules.external_directory = 'deny';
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
  const permission = permissionsOf(input.options);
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
  const agent: Record<string, unknown> = {};
  if (!isEmptyDefinition(definition)) {
    agent.mode = 'primary';
    if (definition.description) agent.description = definition.description;
    if (definition.body !== '') agent.prompt = definition.body;
    const tools: Record<string, boolean> = {};
    if (definition.tools) {
      tools['*'] = false;
      for (const tool of definition.tools) tools[openCodeTool(tool)] = true;
    }
    for (const tool of definition.disallowedTools ?? []) tools[openCodeTool(tool)] = false;
    if (Object.keys(tools).length > 0) agent.tools = tools;
  }
  if (model && variant) {
    agent.model = model;
    agent.variant = variant;
  } else if (model && Object.keys(agent).length > 0) {
    agent.model = model;
  }
  // On the agent as well, since a rule the person's own configuration sets on it
  // would be read after the ones above and undo them.
  if (permission) agent.permission = permission;
  if (input.options.confined === true) delete agent.tools;
  if (Object.keys(agent).length > 0) {
    if (isEmptyDefinition(definition)) {
      config.agent = { build: agent };
    } else {
      const name = agentName(definition);
      config.agent = { [name]: agent };
      config.default_agent = name;
    }
  }
  return config;
}
