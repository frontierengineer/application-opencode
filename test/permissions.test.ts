import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FieldValues, RuntimeLaunchInput } from '../../application';
import { launchConfig } from '../src/config.ts';

// What OpenCode 1.19.6 decides for an agent's request, worked out the way it
// does: an agent's rules are OpenCode's defaults, the agent's own, the
// configuration's `permission`, then the agent's configuration, whose `tools`
// become rules its `permission` is assigned over (src/agent/agent.ts,
// packages/core/src/v1/config/agent.ts), and the last rule that matches
// decides (src/permission/index.ts, src/util/wildcard.ts).

type Rule = { permission: string; pattern: string; action: string };
type Config = Record<string, unknown>;

function rulesOf(permission: unknown): Rule[] {
  const rules: Rule[] = [];
  for (const [key, value] of Object.entries((permission ?? {}) as Record<string, unknown>)) {
    if (typeof value === 'string') rules.push({ permission: key, pattern: '*', action: value });
    else for (const [pattern, action] of Object.entries(value as Record<string, string>)) rules.push({ permission: key, pattern, action });
  }
  return rules;
}

function matches(text: string, pattern: string): boolean {
  let expression = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  if (expression.endsWith(' .*')) expression = `${expression.slice(0, -3)}( .*)?`;
  return new RegExp(`^${expression}$`, 's').test(text);
}

const defaults = {
  '*': 'allow',
  doom_loop: 'ask',
  external_directory: { '*': 'ask' },
  question: 'deny',
  plan_enter: 'deny',
  plan_exit: 'deny',
  read: { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask', '*.env.example': 'allow' },
};

const native: Record<string, unknown> = {
  build: { question: 'allow', plan_enter: 'allow' },
  plan: { question: 'allow', plan_exit: 'allow', task: { general: 'deny' }, edit: { '*': 'deny', '.opencode/plans/*.md': 'allow' } },
  general: { todowrite: 'deny' },
  explore: { '*': 'deny', grep: 'allow', glob: 'allow', list: 'allow', bash: 'allow', webfetch: 'allow', websearch: 'allow', read: 'allow', external_directory: { '*': 'ask' } },
};

function agentPermission(agent: unknown): Record<string, unknown> {
  const { tools, permission } = (agent ?? {}) as { tools?: Record<string, boolean>; permission?: Record<string, unknown> };
  const derived: Record<string, unknown> = {};
  for (const [tool, enabled] of Object.entries(tools ?? {})) derived[tool === 'write' || tool === 'edit' || tool === 'patch' ? 'edit' : tool] = enabled ? 'allow' : 'deny';
  return Object.assign(derived, permission);
}

function decide(config: Config, agent: string, permission: string, pattern = '*'): string {
  const agents = (config.agent ?? {}) as Record<string, unknown>;
  const rules = [...rulesOf(defaults), ...rulesOf(native[agent]), ...rulesOf(config.permission), ...rulesOf(agentPermission(agents[agent]))];
  const last = [...rules].reverse().find((rule) => matches(permission, rule.permission) && matches(pattern, rule.pattern));
  return last?.action ?? 'ask';
}

const launchInput = (extra: Partial<RuntimeLaunchInput> = {}): RuntimeLaunchInput => ({
  directory: '/work/session',
  options: {},
  model: null,
  agentDefinition: '',
  environment: {},
  ...extra,
});

const configOf = (options: FieldValues = {}, agentDefinition = ''): Config => launchConfig(launchInput({ options, agentDefinition }));

test('the agents a person picks ask before every edit, command, fetch and MCP tool, and not before reading', () => {
  for (const options of [{}, { withoutPersonalSetup: true }] as FieldValues[]) {
    const config = configOf(options);
    for (const agent of ['build', 'plan']) {
      for (const [permission, pattern] of [['bash', 'npm test'], ['webfetch', 'https://example.com'], ['websearch', '*'], ['frontier_frontier_open_page', '*'], ['github_create_issue', '*'], ['task', 'explore'], ['external_directory', '/elsewhere/*'], ['doom_loop', '*']] as const) {
        assert.equal(decide(config, agent, permission, pattern), 'ask', `${agent} ${permission}`);
      }
      for (const [permission, pattern] of [['read', 'src/index.ts'], ['read', '.env.example'], ['glob', '*'], ['grep', '*'], ['list', '*'], ['todoread', '*'], ['todowrite', '*'], ['skill', 'pdf']] as const) {
        assert.equal(decide(config, agent, permission, pattern), 'allow', `${agent} ${permission} ${pattern}`);
      }
      assert.equal(decide(config, agent, 'read', 'config/.env'), 'ask', `${agent} asks before reading a file of secrets, as OpenCode does`);
    }
    assert.equal(decide(config, 'build', 'edit', 'src/index.ts'), 'ask');
  }
});

test('plan still edits nothing and starts no general subagent, whatever is allowed', () => {
  const config = configOf();
  assert.equal(decide(config, 'plan', 'edit', 'src/index.ts'), 'deny');
  assert.equal(decide(config, 'plan', 'edit', '.opencode/plans/1-plan.md'), 'deny');
  assert.equal(decide(config, 'plan', 'task', 'general'), 'deny');
  assert.equal(decide(config, 'plan', 'task', 'explore'), 'ask');
});

test("OpenCode's own subagents keep its rules and ask nothing new, since its ACP never passes on a subagent's request", () => {
  const config = configOf();
  assert.equal(config.permission, undefined);
  assert.equal(decide(config, 'general', 'bash', 'npm test'), 'allow');
  assert.equal(decide(config, 'general', 'todowrite'), 'deny');
  assert.equal(decide(config, 'explore', 'edit', 'src/index.ts'), 'deny');
  assert.equal(decide(config, 'explore', 'bash', 'ls'), 'allow');
});

test("an agent definition's tools still bound its agent, and of those it may use every one asks but reading", () => {
  const listed = configOf({}, '---\nname: Reviewer\ntools: Read, Grep, Bash, Write\n---\nReview carefully.\n');
  assert.equal(listed.default_agent, 'reviewer');
  const expected: Record<string, string> = { read: 'allow', grep: 'allow', bash: 'ask', edit: 'ask', glob: 'deny', webfetch: 'deny', task: 'deny', skill: 'deny', frontier_frontier_open_page: 'deny', github_create_issue: 'deny' };
  for (const [permission, action] of Object.entries(expected)) assert.equal(decide(listed, 'reviewer', permission), action, `reviewer ${permission}`);
  assert.equal(decide(listed, 'build', 'bash'), 'ask', 'build stays one of the agents a person picks');
  const named = configOf({ frontierTools: 'open_page' }, '---\nname: Reviewer\ntools: Read\n---\nReview.\n');
  assert.equal(decide(named, 'reviewer', 'frontier_frontier_open_page'), 'ask');
  assert.equal(decide(named, 'reviewer', 'frontier_frontier_call_method'), 'deny');
  const refused = configOf({}, '---\ndisallowed-tools: Bash, WebFetch, Write\n---\n');
  for (const [permission, action] of Object.entries({ bash: 'deny', webfetch: 'deny', edit: 'deny', websearch: 'ask', read: 'allow' })) {
    assert.equal(decide(refused, 'frontier-session', permission), action, `frontier-session ${permission}`);
  }
  const both = configOf({}, '---\nname: plan\ntools: Read, Write\n---\nPlan.\n');
  assert.equal(decide(both, 'plan', 'edit', 'src/index.ts'), 'deny', "an agent named plan keeps plan's refusals");
});

test('frontierTools leaves out every other Frontier tool, and the ones named ask in the agents a person picks', () => {
  const config = configOf({ frontierTools: 'open_page, frontier.call_method' });
  for (const agent of ['build', 'plan']) {
    assert.equal(decide(config, agent, 'frontier_frontier_open_page'), 'ask');
    assert.equal(decide(config, agent, 'frontier_frontier_call_method'), 'ask');
    assert.equal(decide(config, agent, 'frontier_frontier_create_session'), 'deny');
    assert.equal(decide(config, agent, 'github_create_issue'), 'ask');
  }
  assert.equal(decide(config, 'general', 'frontier_frontier_open_page'), 'allow');
  assert.equal(decide(config, 'general', 'frontier_frontier_create_session'), 'deny');
});

test('a confined session refuses every agent all but reading its own directory, and only the Frontier tools named ask', () => {
  const config = configOf({ confined: true, frontierTools: 'open_page' }, '---\nname: guide\ntools: Bash, Read\n---\nGuide.');
  for (const agent of ['guide', 'build', 'plan']) {
    for (const permission of ['bash', 'edit', 'webfetch', 'task', 'skill', 'frontier_frontier_call_method', 'github_create_issue']) assert.equal(decide(config, agent, permission), 'deny', `${agent} ${permission}`);
    assert.equal(decide(config, agent, 'external_directory', '/elsewhere/*'), 'deny');
    assert.equal(decide(config, agent, 'read', 'src/index.ts'), 'allow');
    assert.equal(decide(config, agent, 'frontier_frontier_open_page'), 'ask', `${agent} open_page`);
  }
  for (const agent of ['general', 'explore']) {
    assert.equal(decide(config, agent, 'bash'), 'deny');
    assert.equal(decide(config, agent, 'frontier_frontier_open_page'), 'allow', `${agent}, which cannot ask, may use the tool named`);
  }
});

test('every rule list that lets something through starts with the refusal or the ask it narrows', () => {
  for (const config of [configOf(), configOf({ frontierTools: 'open_page' }), configOf({ confined: true }), configOf({}, '---\ntools: Read\n---\n')]) {
    for (const rules of [config.permission, ...Object.values((config.agent ?? {}) as Record<string, { permission?: unknown }>).map((agent) => agent.permission)]) {
      if (rules === undefined) continue;
      const first = Object.entries(rules as Record<string, unknown>)[0];
      assert.ok(first && (first[0] === '*' || first[0] === 'frontier_*') && first[1] !== 'allow', `starts with ${JSON.stringify(first)}`);
    }
  }
});
