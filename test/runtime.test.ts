import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import type { Failure, LaunchedAgent, RuntimeLaunchInput, RuntimeProbe } from '../../application';
import { agentVersion, createOpenCodeRuntime } from '../src/runtime.ts';
import { launchConfig } from '../src/config.ts';
import { parseModels, toRuntimeModels } from '../src/models.ts';
import { eventually, harness, request } from './harness.ts';

function probeOf(answer: unknown): RuntimeProbe {
  assert.ok(answer && typeof answer === 'object' && 'ready' in answer, `expected a probe, got ${JSON.stringify(answer)}`);
  return answer as RuntimeProbe;
}

function failureOf(answer: unknown): Failure {
  assert.ok(answer && typeof answer === 'object' && 'ok' in answer && answer.ok === false, `expected a failure, got ${JSON.stringify(answer)}`);
  return answer as Failure;
}

const launchInput = (directory: string, extra: Partial<RuntimeLaunchInput> = {}): RuntimeLaunchInput => ({
  directory,
  options: {},
  model: null,
  agentDefinition: '',
  environment: { FROM_WORKER: 'yes' },
  ...extra,
});

// What the agents a person picks, build and plan, are given when nothing
// narrows them: every edit, command, fetch and MCP tool asks, and reading does
// not. Plan keeps its own refusals.
const asking = {
  '*': 'ask',
  read: { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask', '*.env.example': 'allow' },
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
  todoread: 'allow',
  todowrite: 'allow',
  skill: 'allow',
};
const planRefusals = { edit: 'deny', task: { general: 'deny' } };
const picked = { build: { permission: asking }, plan: { permission: { ...asking, ...planRefusals } } };

const npmRuns = (h: ReturnType<typeof harness>): string[][] => {
  const log = join(h.base, 'npm.json');
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]) : [];
};

test('a worker without OpenCode reports it missing, install puts the pinned version in the private directory, and it is ready with its models', async () => {
  const h = harness();
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  const missing = probeOf(await runtime.probe());
  assert.deepEqual(missing, { ready: false, missing: true, reason: 'OpenCode is not installed on this worker yet. It is installed automatically.' });
  h.machine.env.FAKE_NPM_LOG = join(h.base, 'npm.json');
  assert.equal(await runtime.install(), undefined);
  const args = npmRuns(h)[0] ?? [];
  assert.deepEqual(args.slice(0, 3), ['install', '--prefix', join(h.base, 'private', 'agent')]);
  assert.equal(args[args.length - 1], `opencode-ai@${agentVersion}`);
  const probe = await eventually(async () => probeOf(await runtime.probe()), (answer) => (answer.models?.length ?? 0) > 0);
  assert.equal(probe.ready, true);
  assert.equal(probe.reason, undefined);
  assert.deepEqual(probe.signIn, { signedIn: false, methods: [{ id: 'provider', label: 'Add a model provider', description: 'Chosen in OpenCode, then signed in to or given its key', command: join(h.base, 'private', 'agent', 'node_modules', 'opencode-ai', 'bin', 'opencode'), args: ['auth', 'login'] }] });
  assert.deepEqual(probe.models, [
    {
      label: 'Big Pickle (opencode)',
      provider: 'OpenCode Zen',
      versions: [{
        id: 'opencode/big-pickle',
        label: 'Big Pickle',
        contextWindow: 200000,
        settings: [{
          type: 'select',
          key: 'variant',
          label: 'Variant',
          description: 'How much the model reasons before it answers.',
          choices: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
        }],
      }],
    },
    {
      label: 'Claude Opus (anthropic)',
      provider: 'Anthropic',
      versions: [
        { id: 'anthropic/claude-opus-5-5', label: 'Claude Opus 5.5', contextWindow: 1000000 },
        { id: 'anthropic/claude-opus-4-8', label: 'Claude Opus 4.8', contextWindow: 200000 },
      ],
    },
  ]);
});

function lockOf(h: ReturnType<typeof harness>, name: string, pid: number, host = hostname()): string {
  const lock = join(h.home, '.local', 'state', 'opencode', 'locks', `${name}.lock`);
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, 'heartbeat'), '');
  writeFileSync(join(lock, 'meta.json'), JSON.stringify({ token: name, pid, hostname: host, createdAt: '2026-11-17T12:00:00.000Z' }));
  return lock;
}

const endedPid = (): number => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);

test("the lock a model refresh leaves in OpenCode's state as it exits is removed, and a lock another process left is kept for OpenCode to take back", async () => {
  const h = harness();
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  const otherLeft = lockOf(h, 'other', endedPid());
  const held = lockOf(h, 'held', process.pid);
  await runtime.install();
  await eventually(async () => probeOf(await runtime.probe()), (answer) => (answer.models?.length ?? 0) > 0);
  const locks = join(h.home, '.local', 'state', 'opencode', 'locks');
  assert.deepEqual(await eventually(async () => readdirSync(locks).sort(), (left) => left.length === 2), ['held.lock', 'other.lock']);
  assert.deepEqual([existsSync(otherLeft), existsSync(held)], [true, true]);
});

test('an OpenCode that does not start says so with its own words', async () => {
  const h = harness();
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  await runtime.install();
  h.machine.env.FAKE_OPENCODE_BROKEN = '1';
  const fresh = createOpenCodeRuntime(h.context, h.machine);
  const probe = probeOf(await fresh.probe());
  assert.equal(probe.ready, false);
  assert.match(probe.reason ?? '', /^OpenCode at .* does not start: error while loading shared libraries: libstdc\+\+\.so\.6\. With it removed, OpenCode is installed automatically\.$/);
});

test('a failed install is reported and waits before it is tried again', async () => {
  const h = harness();
  h.machine.env.FAKE_NPM_FAIL = '1';
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  const failed = failureOf(await runtime.install());
  assert.equal(failed.message, 'Installing OpenCode did not finish: npm error code E404 npm error 404 Not Found - GET https://registry.npmjs.org/opencode-ai.');
  assert.match(probeOf(await runtime.probe()).reason ?? '', /tried again in 1 min\.$/);
  assert.equal(probeOf(await runtime.probe({ recheck: false })).missing, true, 'a Frontier that times the tries itself is told it is still missing');
  h.advance(2 * 60_000);
  assert.equal(probeOf(await runtime.probe()).missing, true);
});

// What OpenCode 1.19.6 prints with two providers signed in and one key set.
const listed = '\u001b[0m\n┌  Credentials \u001b[90m~/.local/share/opencode/auth.json\n│\n●  OpenRouter \u001b[90mapi\n│\n●  GitHub Copilot \u001b[90moauth\n│\n└  2 credentials\n\n┌  Environment\n│\n●  Anthropic \u001b[90mANTHROPIC_API_KEY\n│\n└  1 environment variable\n\n';

test('the providers signed in to are read from OpenCode, kept until its sign-ins change or a recheck, never from auth.json, and a list it cannot read is told as neither', { timeout: 60_000 }, async () => {
  const h = harness();
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  await runtime.install();
  const signIn = async (recheck = false) => { const { ready, signIn: told } = probeOf(await runtime.probe({ recheck })); return [ready, told?.signedIn, told?.account]; };
  const asked = () => readFileSync(join(h.home, 'auth-list.log'), 'utf8').trim().split('\n').length;
  assert.deepEqual(await signIn(), [true, false, undefined]);
  writeFileSync(join(h.home, 'auth-list.txt'), listed);
  assert.deepEqual(await signIn(), [true, false, undefined], 'the answer is kept');
  assert.equal(asked(), 1);
  const data = join(h.home, '.local', 'share', 'opencode');
  mkdirSync(data, { recursive: true });
  execFileSync('mkfifo', [join(data, 'auth.json')]);
  assert.deepEqual(await signIn(), [true, true, 'OpenRouter, GitHub Copilot, Anthropic']);
  writeFileSync(join(h.home, 'auth-list.txt'), 'providers: openrouter\n');
  assert.deepEqual(await signIn(true), [true, null, undefined]);
  assert.equal(asked(), 3);
  await signIn();
  assert.equal(asked(), 3);
  writeFileSync(join(h.home, 'auth-list.txt'), listed.replace('2 credentials', '3 credentials'));
  h.advance(61_000);
  assert.deepEqual(await signIn(), [true, null, undefined], 'a list with fewer rows than it counts is not read');
});

function ownOpenCode(h: ReturnType<typeof harness>, directory: string, prefix = ''): string {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'opencode'), `#!/bin/sh\n${prefix}exec "${process.execPath}" "${new URL('./fixtures/fake-opencode.mjs', import.meta.url).pathname}" "$@"\n`);
  chmodSync(join(directory, 'opencode'), 0o755);
  return join(directory, 'opencode');
}

test('an OpenCode the person installed is used, from the PATH or from its own installer, and the log says which runs', async () => {
  const h = harness();
  const own = ownOpenCode(h, join(h.home, '.opencode', 'bin'), 'FAKE_OPENCODE_VERSION=1.20.3 ');
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  assert.equal(probeOf(await runtime.probe()).ready, true);
  const launched = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
  assert.equal(h.spawned[0]?.command, own);
  assert.deepEqual(h.spawned[0]?.args, ['acp']);
  await launched.stop();
  assert.deepEqual(h.logs.filter(({ message }) => message.startsWith('OpenCode 1')).map(({ message }) => message), [`OpenCode 1.20.3 runs as the person installed it, at ${own}.`]);
});

test("an OpenCode the person installed that is too old, of another major version or does not start is passed over for the pinned one, and the log says why", async () => {
  for (const [prefix, why] of [
    ['FAKE_OPENCODE_VERSION=1.4.0 ', 'is 1.4.0, older than 1.19.6'],
    ['FAKE_OPENCODE_VERSION=2.0.1 ', 'is 2.0.1, a major version after 1.19.6 that Frontier has not been tested with'],
    ['FAKE_OPENCODE_BROKEN=1 ', 'does not start (error while loading shared libraries: libstdc++.so.6)'],
  ] as const) {
    const h = harness();
    const own = ownOpenCode(h, join(h.base, 'person-bin'), prefix);
    h.machine.env.PATH = `${join(h.base, 'person-bin')}:${h.machine.env.PATH}`;
    const runtime = createOpenCodeRuntime(h.context, h.machine);
    assert.equal(probeOf(await runtime.probe()).missing, true);
    assert.equal(await runtime.install(), undefined);
    assert.equal(probeOf(await runtime.probe()).ready, true);
    const launched = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
    assert.equal(h.spawned[0]?.command, join(h.base, 'private', 'agent', 'node_modules', 'opencode-ai', 'bin', 'opencode'));
    await launched.stop();
    const said = h.logs.filter(({ message }) => message.includes(own) || message.startsWith('OpenCode 1')).map(({ message }) => message);
    assert.equal(said.length, 2, said.join('\n'));
    assert.equal(said[0], `The OpenCode at ${own} ${why}, so it is not used.`);
    assert.equal(said[1], `OpenCode 1.19.6 runs, installed by Frontier. The OpenCode at ${own} ${why}, so it is not used.`);
  }
});

test('the pinned OpenCode is found by the bin its package names, not by the launcher npm puts in node_modules/.bin', async () => {
  const h = harness();
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  assert.equal(await runtime.install(), undefined);
  rmSync(join(h.base, 'private', 'agent', 'node_modules', '.bin'), { recursive: true, force: true });
  assert.equal(probeOf(await runtime.probe()).ready, true);
  const launched = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
  assert.equal(h.spawned[0]?.command, join(h.base, 'private', 'agent', 'node_modules', 'opencode-ai', 'bin', 'opencode'));
  await launched.stop();
});

test('an install that cannot reach the registry, or reaches it through an untrusted certificate, says so', async () => {
  const h = harness();
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  h.machine.env.FAKE_NPM_FAIL = 'network';
  assert.equal(failureOf(await runtime.install()).message, "Installing OpenCode did not finish: this worker can't reach registry.npmjs.org (EAI_AGAIN), so npm cannot download OpenCode; npm reads HTTPS_PROXY and its own `proxy` setting.");
  assert.match(probeOf(await runtime.probe()).reason ?? '', /^Installing OpenCode on this worker did not finish: this worker can't reach registry\.npmjs\.org/);
  h.advance(2 * 60 * 60_000);
  h.machine.env.FAKE_NPM_FAIL = 'certificate';
  assert.match(failureOf(await runtime.install()).message, /this worker reaches registry\.npmjs\.org only through a certificate npm does not trust \(UNABLE_TO_GET_ISSUER_CERT_LOCALLY\)/);
});

test("the npm beside the worker's Node is used before the PATH's, and the PATH's when there is none beside it", async () => {
  const h = harness();
  assert.equal(await createOpenCodeRuntime(h.context, h.machine).install(), undefined);
  const elsewhere = harness();
  rmSync(join(dirname(elsewhere.machine.execPath), 'npm'));
  assert.match(failureOf(await createOpenCodeRuntime(elsewhere.context, elsewhere.machine).install()).message, /the PATH's npm was run/);
});

test('launch runs opencode acp in the session directory with the model, variant and agent definition as config', async (t) => {
  const h = harness();
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  await runtime.install();
  const directory = join(h.base, 'session');
  mkdirSync(directory);
  const launched = await runtime.launch(launchInput(directory, {
    model: { modelId: 'anthropic/claude-opus-5-5', settings: { variant: 'high' } },
    agentDefinition: '---\nname: Reviewer\ndescription: Reviews code\ntools: Read, Grep, LS\n---\nReview carefully.\n',
  }));
  assert.ok(launched && 'stream' in launched);
  t.after(() => launched.stop());
  assert.equal(h.spawned[0]?.cwd, directory);
  const [, created] = await request(launched, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: directory, mcpServers: [] } },
  ]);
  const meta = (created?.result as { _meta: { config: string; cwd: string; fromWorker: string } })._meta;
  assert.deepEqual(JSON.parse(meta.config), {
    model: 'anthropic/claude-opus-5-5',
    agent: {
      reviewer: {
        mode: 'primary',
        description: 'Reviews code',
        prompt: 'Review carefully.',
        permission: { '*': 'deny', read: asking.read, grep: 'allow', list: 'allow' },
        model: 'anthropic/claude-opus-5-5',
        variant: 'high',
      },
      ...picked,
    },
    default_agent: 'reviewer',
  });
  assert.equal(meta.cwd, directory);
  assert.equal(meta.fromWorker, 'yes');
});

test('launch merges over a config the worker already sets, and is refused while OpenCode is missing', async (t) => {
  const h = harness();
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  assert.equal(failureOf(await runtime.launch(launchInput(h.home))).message, 'OpenCode is not installed on this worker yet. It is installed automatically, then the session starts.');
  await runtime.install();
  h.machine.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ provider: { ollama: { name: 'Ollama' } }, model: 'ollama/llama' });
  const launched = (await runtime.launch(launchInput(h.home, { model: { modelId: 'opencode/big-pickle', settings: {} } }))) as LaunchedAgent;
  t.after(() => launched.stop());
  const [, created] = await request(launched, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: h.home, mcpServers: [] } },
  ]);
  assert.deepEqual(JSON.parse((created?.result as { _meta: { config: string } })._meta.config), { provider: { ollama: { name: 'Ollama' } }, model: 'opencode/big-pickle', agent: picked });
});

test('the default definition gives OpenCode only the rules of the agents a person picks, and a variant sets the build agent', () => {
  const base = launchInput('/tmp');
  assert.deepEqual(launchConfig(base), { agent: picked });
  assert.deepEqual(launchConfig({ ...base, model: { modelId: 'opencode/big-pickle', settings: { variant: 'low' } } }), {
    model: 'opencode/big-pickle',
    agent: { ...picked, build: { model: 'opencode/big-pickle', variant: 'low', permission: asking } },
  });
  assert.deepEqual(launchConfig({ ...base, agentDefinition: '---\ndisallowed-tools: Bash, WebFetch\nmodel: anthropic/claude-sonnet-5\n---\n' }), {
    model: 'anthropic/claude-sonnet-5',
    agent: { 'frontier-session': { mode: 'primary', permission: { ...asking, bash: 'deny', webfetch: 'deny' }, model: 'anthropic/claude-sonnet-5' }, ...picked },
    default_agent: 'frontier-session',
  });
});

test("the launch config hands OpenCode every Skill's folder as a skill path, alike with or without the personal setup, and none to a confined session or without Skills", () => {
  const skills = [
    { name: 'pdf', description: 'Reads PDFs', directory: '/skills/pdf-1' },
    { name: 'review', description: 'Reviews changes', directory: '/skills/review-1' },
  ];
  const paths = { skills: { paths: ['/skills/pdf-1', '/skills/review-1'] }, agent: picked };
  assert.deepEqual(launchConfig({ ...launchInput('/tmp'), skills }), paths);
  assert.deepEqual(launchConfig({ ...launchInput('/tmp'), options: { withoutPersonalSetup: true }, skills }), paths);
  assert.deepEqual(launchConfig({ ...launchInput('/tmp'), skills: [] }), { agent: picked });
  assert.equal(launchConfig({ ...launchInput('/tmp'), options: { confined: true }, skills }).skills, undefined);
});

test('a launch hands OpenCode the Skills beside the skill paths the worker sets, a session without the personal setup the Skills alone, and leaves their folders as they were', async () => {
  const h = harness();
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  await runtime.install();
  const skills = ['pdf', 'review'].map((name) => {
    const directory = join(h.base, 'skill-folders', `${name}-1`);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'SKILL.md'), `---\nname: "${name}"\ndescription: "What ${name} is for"\n---\nUse ${name}.\n`);
    return { name, description: `What ${name} is for`, directory };
  });
  const paths = skills.map((skill) => skill.directory);
  const configOf = async (input: RuntimeLaunchInput): Promise<unknown> => {
    const launched = (await runtime.launch(input)) as LaunchedAgent;
    const [, created] = await request(launched, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } },
      { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: h.home, mcpServers: [] } },
    ]);
    await launched.stop();
    const config = (created?.result as { _meta: { config: string | null } })._meta.config;
    return config === null ? null : JSON.parse(config);
  };
  assert.deepEqual(await configOf(launchInput(h.home, { skills })), { skills: { paths }, agent: picked });
  h.machine.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ skills: { paths: ['/theirs', paths[0]] }, model: 'ollama/llama' });
  assert.deepEqual(await configOf(launchInput(h.home, { skills })), { skills: { paths: ['/theirs', ...paths] }, model: 'ollama/llama', agent: picked });
  assert.deepEqual(await configOf(launchInput(h.home, { skills, options: { withoutPersonalSetup: true } })), { skills: { paths }, agent: picked });
  delete h.machine.env.OPENCODE_CONFIG_CONTENT;
  assert.deepEqual(await configOf(launchInput(h.home)), { agent: picked });
  for (const skill of skills) assert.deepEqual(readdirSync(skill.directory), ['SKILL.md'], "the Skill's folder is left as it was");
});

test('frontierTools gives the agent only the Frontier tools named, whatever Frontier adds later, and in the agents a person picks they ask', () => {
  const rules = { 'frontier_*': 'deny', frontier_frontier_open_page: 'allow', frontier_frontier_call_method: 'allow' };
  const asked = { ...asking, 'frontier_*': 'deny', frontier_frontier_open_page: 'ask', frontier_frontier_call_method: 'ask' };
  assert.deepEqual(launchConfig({ ...launchInput('/tmp'), options: { frontierTools: 'open_page, frontier.call_method' } }), {
    permission: rules,
    agent: { build: { permission: asked }, plan: { permission: { ...asked, ...planRefusals } } },
  });
  assert.deepEqual(launchConfig({ ...launchInput('/tmp'), options: { frontierTools: ' ', confined: false, withoutPersonalSetup: false } }), { agent: picked });
  assert.equal(Object.keys(rules)[0], 'frontier_*');
});

test('a confined session is refused everything but reading its own directory and the Frontier tools named, which alone ask, in the agents a person picks', () => {
  const config = launchConfig({
    ...launchInput('/tmp'),
    options: { frontierTools: 'open_page', confined: true },
    model: { modelId: 'opencode/deepseek-v4.1-flash-free', settings: {} },
    agentDefinition: '---\nname: guide\ntools: Bash, Read\n---\nGuide.',
  });
  const rules = { '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', frontier_frontier_open_page: 'allow', external_directory: 'deny' };
  const asked = { ...rules, frontier_frontier_open_page: 'ask' };
  assert.deepEqual(config, {
    model: 'opencode/deepseek-v4.1-flash-free',
    small_model: 'opencode/deepseek-v4.1-flash-free',
    permission: rules,
    agent: {
      guide: { mode: 'primary', prompt: 'Guide.', model: 'opencode/deepseek-v4.1-flash-free', permission: asked },
      build: { permission: asked },
      plan: { permission: asked },
    },
    default_agent: 'guide',
  });
  assert.deepEqual(Object.keys(config.permission as object)[0], '*', 'the refusal comes first, so what follows lets through');
  const alone = launchConfig({ ...launchInput('/tmp'), options: { confined: true } });
  assert.deepEqual(alone.permission, { '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', external_directory: 'deny' });
  assert.ok(!JSON.stringify(alone).includes('"ask"'), 'with no Frontier tool named, nothing asks');
});

test('a session without the personal setup starts OpenCode with none of the files it would read of the person, and with their sign-ins where they are', async () => {
  const h = harness();
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  await runtime.install();
  await eventually(async () => probeOf(await runtime.probe()), (answer) => (answer.models?.length ?? 0) > 0);
  mkdirSync(join(h.home, '.opencode'), { recursive: true });
  h.machine.env.OPENCODE_CONFIG_CONTENT = '{"username":"someone"}';
  h.machine.env.FAKE_NPM_LOG = join(h.base, 'npm.json');
  const launched = (await runtime.launch(launchInput(h.home, { options: { withoutPersonalSetup: true } }))) as LaunchedAgent;
  await launched.stop();
  const environment = h.spawned[0]?.environment ?? {};
  const empty = join(h.base, 'private', 'no-personal-setup');
  const { OPENCODE_CONFIG_CONTENT: configuration, FROM_WORKER: _, ...set } = environment;
  assert.deepEqual(set, {
    OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    HOME: empty, USERPROFILE: empty, XDG_CONFIG_HOME: empty,
    XDG_DATA_HOME: join(h.home, '.local', 'share'), XDG_STATE_HOME: join(h.home, '.local', 'state'), XDG_CACHE_HOME: join(h.home, '.cache'),
  });
  assert.deepEqual(JSON.parse(configuration ?? ''), { agent: picked }, 'what the worker sets for OpenCode is the person\'s too');
  assert.deepEqual(readdirSync(empty), ['opencode']);
  assert.deepEqual(readdirSync(join(empty, 'opencode')).sort(), ['.gitignore', 'node_modules', 'package-lock.json', 'package.json'], 'what OpenCode wants there, and nothing of the person');
  assert.deepEqual(npmRuns(h).map((args) => args[2]).filter((prefix) => prefix?.startsWith(h.home)), [], 'a directory the session does not read is left alone');
  const usual = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
  await usual.stop();
  assert.equal(h.spawned[1]?.environment?.XDG_CONFIG_HOME, undefined);
  assert.equal(h.spawned[1]?.environment?.HOME, undefined);
});

test('what OpenCode installs beside its configuration, stopping the conversation while it does, is installed ahead of it once', async () => {
  const h = harness();
  h.machine.env.FAKE_NPM_LOG = join(h.base, 'npm.json');
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  await runtime.install();
  await eventually(async () => probeOf(await runtime.probe()), (answer) => (answer.models?.length ?? 0) > 0);
  const configuration = join(h.home, '.config', 'opencode');
  const wanted = (prefix: string) => ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=error', '--ignore-scripts', `@opencode-ai/plugin@${agentVersion}`];
  assert.deepEqual(npmRuns(h).slice(1), [wanted(configuration)]);
  const repository = join(h.home, 'work');
  for (const directory of [join(repository, '.git'), join(repository, '.opencode'), join(repository, 'deep', 'er'), join(h.home, '.opencode')]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(repository, '.opencode', '.gitignore'), 'theirs');
  for (let time = 0; time < 2; time += 1) {
    const launched = (await runtime.launch(launchInput(join(repository, 'deep', 'er')))) as LaunchedAgent;
    await launched.stop();
  }
  assert.deepEqual(npmRuns(h).slice(2).map((args) => args[2]).sort(), [join(h.home, '.opencode'), join(repository, '.opencode')]);
  assert.equal(readFileSync(join(repository, '.opencode', '.gitignore'), 'utf8'), 'theirs');
  assert.match(readFileSync(join(configuration, '.gitignore'), 'utf8'), /^node_modules$/m);
  writeFileSync(join(configuration, 'package.json'), JSON.stringify({ dependencies: { '@opencode-ai/plugin': agentVersion, 'theirs-as-well': '1' } }));
  const launched = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
  await launched.stop();
  assert.equal(npmRuns(h).at(-1)?.[2], configuration, 'a package named there since is one OpenCode would install');
});

test('a session starts where what OpenCode wants could not be installed ahead of it, and the registry is not asked again for a while', async () => {
  const h = harness();
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  h.machine.env.FAKE_NPM_PLUGIN_FAIL = '1';
  h.machine.env.FAKE_NPM_LOG = join(h.base, 'npm.json');
  await runtime.install();
  for (let time = 0; time < 2; time += 1) {
    const launched = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
    await launched.stop();
  }
  assert.equal(npmRuns(h).length, 2);
  assert.equal(h.logs.filter(({ level, message }) => level === 'warn' && message.startsWith('The packages OpenCode wants')).length, 1);
  h.advance(11 * 60_000);
  delete h.machine.env.FAKE_NPM_PLUGIN_FAIL;
  const launched = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
  await launched.stop();
  assert.equal(npmRuns(h).length, 3);
});

test('a plain model list without details still gives models', () => {
  assert.deepEqual(toRuntimeModels(parseModels('opencode/big-pickle\nanthropic/claude-x\n')), [
    { label: 'Big Pickle (opencode)', provider: 'OpenCode Zen', versions: [{ id: 'opencode/big-pickle', label: 'big-pickle' }] },
    { label: 'Claude X (anthropic)', provider: 'Anthropic', versions: [{ id: 'anthropic/claude-x', label: 'claude-x' }] },
  ]);
});

test('each model names its provider as OpenCode itself lists it when signed in, and one it has no name for by its id in words', () => {
  const named = (id: string) => toRuntimeModels(parseModels(`${id}/m\n`))[0]?.provider;
  assert.deepEqual(['openai', 'github-copilot', 'openrouter', 'amazon-bedrock', 'google', 'some-new_lab'].map(named), ['OpenAI', 'GitHub Copilot', 'OpenRouter', 'Amazon Bedrock', 'Google', 'Some New Lab']);
});

test('the quotas are each provider OpenCode says it is signed in to, asked of OpenCode and never read from auth.json: a key billed per token, a subscription unavailable since OpenCode tells no quota, and none while it is not installed', { timeout: 60_000 }, async () => {
  const h = harness();
  const runtime = createOpenCodeRuntime(h.context, h.machine);
  assert.deepEqual(await runtime.quotas?.(), { accounts: [] });
  await runtime.install();
  assert.deepEqual(await runtime.quotas?.(), { accounts: [] });
  const data = join(h.home, '.local', 'share', 'opencode');
  mkdirSync(data, { recursive: true });
  execFileSync('mkfifo', [join(data, 'auth.json')]);
  writeFileSync(join(h.home, 'auth-list.txt'), listed.replace('2 credentials', '3 credentials').replace('│\n└  3', '│\n●  Anthropic \u001b[90moauth\n│\n└  3'));
  assert.deepEqual(await runtime.quotas?.(), {
    accounts: [
      { provider: 'OpenRouter', status: 'metered', windows: [], reason: 'Billed per token; no quota' },
      { provider: 'GitHub Copilot', status: 'unavailable', windows: [], reason: 'OpenCode does not tell the quota of GitHub Copilot' },
      { provider: 'Anthropic', status: 'unavailable', windows: [], reason: 'OpenCode does not tell the quota of Anthropic' },
    ],
  });
  writeFileSync(join(h.home, 'auth-list.txt'), listed);
  assert.deepEqual((await runtime.quotas?.() as { accounts: { provider: string; status: string }[] }).accounts.map(({ provider, status }) => [provider, status]), [['OpenRouter', 'metered'], ['GitHub Copilot', 'unavailable'], ['Anthropic', 'metered']]);
  writeFileSync(join(h.home, 'auth-list.txt'), 'providers: openrouter\n');
  assert.deepEqual(failureOf(await runtime.quotas?.()), { ok: false, message: 'OpenCode did not list the providers it is signed in to.', retriable: true });
});
