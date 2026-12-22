import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  Failure,
  LaunchedAgent,
  RuntimeContext,
  RuntimeImplementation,
  RuntimeLaunchInput,
  RuntimeModel,
  RuntimeProbe,
  RuntimeQuotas,
  RuntimeSignIn,
  Unavailable,
} from '../../application';
import { launchConfig, merge, withoutPersonalSetup } from './config.ts';
import { Dependencies, configurationDirectory, directoriesReadBy } from './dependencies.ts';
import { type InstallOutcome, Installer, npmInstall } from './installer.ts';
import { clearLocksLeftBy } from './locks.ts';
import { type Command, type Machine, type Ran, firstExecutable, homeOf, lastLines, nodeAware, realMachine, run, which } from './machine.ts';
import { parseModels, toRuntimeModels } from './models.ts';
import { providersListed, signInsListed } from './signin.ts';
import { failure, text } from './text.ts';
import { judgeVersion } from './version.ts';

export const agentPackage = 'opencode-ai';
export const agentVersion = '1.19.6';
// An OpenCode the person installed older than this, or of another major
// version, is passed over for the one installed at agentVersion.
export const agentMinimum = '1.19.6';

const refreshAfterMilliseconds = 12 * 60 * 60 * 1000;
const retryRefreshAfterMilliseconds = 10 * 60 * 1000;
const askUntoldAgainAfterMilliseconds = 60 * 1000;

interface Binary {
  command: Command;
  path: string;
}

interface ModelCache {
  key: string;
  at: number;
  models: RuntimeModel[];
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function createOpenCodeRuntime(context: RuntimeContext, machine: Machine = realMachine): RuntimeImplementation {
  const t = (token: string, values: Record<string, string | number> = {}) => text(context, token, values);
  const prefix = join(context.directories.private, 'agent');
  const cachePath = join(context.directories.private, 'models.json');
  const installer = new Installer(machine);
  const dependencies = new Dependencies(machine, (directory, reason) => void context.logger.warn('The packages OpenCode wants beside its configuration were not installed ahead of it, so it may be slow to answer at first', { directory, reason }));
  const versions = new Map<string, { mtime: number; version: string | null; problem: string | null }>();
  let cache: ModelCache | null | undefined;
  let refreshing: Promise<void> | null = null;
  let refreshFailedAt = 0;
  let providers: { key: string; at: number; names: string[] | null } | null = null;

  const dataDirectory = () => join(machine.env.XDG_DATA_HOME || join(homeOf(machine), '.local', 'share'), 'opencode');

  async function privateBinary(): Promise<Binary | null> {
    const pkg = await readJson(join(prefix, 'node_modules', agentPackage, 'package.json'));
    if (!pkg || pkg.version !== agentVersion) return null;
    const bins = pkg.bin;
    const relative = typeof bins === 'string' ? bins : bins && typeof bins === 'object' ? (bins as Record<string, unknown>).opencode : undefined;
    if (typeof relative !== 'string') return null;
    const path = join(prefix, 'node_modules', agentPackage, relative);
    if (!existsSync(path)) return null;
    const command = await nodeAware(machine, path);
    return command ? { command, path } : null;
  }

  let said = '';
  function say(key: string, message: string, fields: Record<string, string>): void {
    if (key === said) return;
    said = key;
    void context.logger.info(message, fields);
  }

  async function locate(): Promise<Binary | null> {
    const found = (await which(machine, 'opencode')) ?? (await firstExecutable([join(homeOf(machine), '.opencode', 'bin', 'opencode')]));
    let passedOver = '';
    const command = found ? await nodeAware(machine, found) : null;
    if (found && command) {
      const own: Binary = { command, path: found };
      const checked = await check(own);
      const verdict = checked.problem === null ? judgeVersion(checked.version, agentMinimum) : null;
      if (verdict?.usable) {
        say(`own ${found} ${checked.version}`, t('log.own', { version: checked.version ?? '', path: found }), { path: found, version: checked.version ?? '' });
        return own;
      }
      const values = { version: checked.version ?? '', path: found, minimum: agentMinimum, reason: checked.problem ?? '' };
      passedOver = verdict === null ? t('log.passed_over_broken', values)
        : verdict.why === 'older' ? t('log.passed_over_older', values)
          : verdict.why === 'newer_major' ? t('log.passed_over_newer_major', values)
            : t('log.passed_over_unknown', values);
    }
    const installed = await privateBinary();
    if (installed) say(`private ${installed.path} ${passedOver}`, [t('log.private', { version: agentVersion }), passedOver].filter(Boolean).join(' '), { path: installed.path, version: agentVersion });
    else if (passedOver) say(`none ${passedOver}`, passedOver, { path: found ?? '' });
    return installed;
  }

  async function check(binary: Binary): Promise<{ version: string | null; problem: string | null }> {
    const mtime = (await stat(binary.command.args[0] ?? binary.command.command).catch(() => null))?.mtimeMs ?? 0;
    const known = versions.get(binary.path);
    if (known && known.mtime === mtime) return known;
    const ran = await run(machine, binary.command, ['--version'], { timeoutMilliseconds: 15_000 });
    const version = ran.code === 0 ? ran.stdout.trim().split('\n').pop() ?? null : null;
    const problem = ran.code === 0 ? null : ran.error ?? (lastLines(ran.stderr || ran.stdout) || `exit code ${ran.code}`);
    const result = { mtime, version, problem };
    versions.set(binary.path, result);
    return result;
  }

  async function authStamp(): Promise<number> {
    return (await stat(join(dataDirectory(), 'auth.json')).catch(() => null))?.mtimeMs ?? 0;
  }

  async function loadCache(): Promise<ModelCache | null> {
    if (cache === undefined) {
      const stored = await readJson(cachePath);
      cache = stored && typeof stored.key === 'string' && Array.isArray(stored.models) ? (stored as unknown as ModelCache) : null;
    }
    return cache;
  }

  async function list(binary: Binary, args: string[], timeoutMilliseconds: number): Promise<Ran> {
    const ran = await run(machine, binary.command, args, { cwd: context.directories.scratch, timeoutMilliseconds });
    if (ran.pid !== null) await clearLocksLeftBy(machine, ran.pid);
    return ran;
  }

  function refreshModels(binary: Binary, version: string | null, key: string, force = false): Promise<void> {
    if (refreshing) return refreshing;
    if (!force && machine.now() - refreshFailedAt < retryRefreshAfterMilliseconds) return Promise.resolve();
    refreshing = (async () => {
      try {
        await dependencies.settle([configurationDirectory(machine)], version ?? agentVersion);
        let ran = await list(binary, ['models', '--verbose'], 60_000);
        if (ran.code !== 0) ran = await list(binary, ['models'], 60_000);
        if (ran.code !== 0) throw new Error(ran.error ?? (lastLines(ran.stderr) || `exit code ${ran.code}`));
        const models = toRuntimeModels(parseModels(ran.stdout));
        if (models.length === 0) throw new Error('OpenCode listed no models');
        cache = { key, at: machine.now(), models };
        await writeFile(cachePath, JSON.stringify(cache));
        refreshFailedAt = 0;
      } catch (error) {
        refreshFailedAt = machine.now();
        void context.logger.warn('OpenCode did not list its models', { reason: error instanceof Error ? error.message : String(error) });
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  async function currentModels(binary: Binary, version: string | null): Promise<RuntimeModel[]> {
    const key = `${version ?? 'unknown'}:${await authStamp()}`;
    const stored = await loadCache();
    const fresh = stored !== null && stored.key === key;
    if (!fresh || machine.now() - (stored?.at ?? 0) > refreshAfterMilliseconds) void refreshModels(binary, version, key);
    return stored ? stored.models : [];
  }

  // Asked of OpenCode itself and kept until its sign-ins change, whose file is
  // only stat'd. A list that cannot be read is asked for again in a minute.
  async function signInOf(binary: Binary, recheck: boolean): Promise<RuntimeSignIn> {
    const key = `${binary.path}:${await authStamp()}`;
    const old = providers === null || providers.key !== key || (providers.names === null && machine.now() - providers.at > askUntoldAgainAfterMilliseconds);
    if (recheck || old) {
      const ran = await list(binary, ['auth', 'list'], 15_000);
      providers = { key, at: machine.now(), names: ran.code === 0 ? providersListed(ran.stdout) : null };
    }
    const names = providers?.names ?? null;
    return {
      signedIn: names === null ? null : names.length > 0,
      ...(names !== null && names.length > 0 ? { account: names.join(', ') } : {}),
      methods: [{ id: 'provider', label: t('signin.provider'), description: t('signin.provider_description'), command: binary.command.command, args: [...binary.command.args, 'auth', 'login'] }],
    };
  }

  // A Frontier that asks with an input times the tries of a failed install
  // itself; one that asks with none tries at every probe that says missing.
  async function probe(input?: { recheck: boolean }): Promise<RuntimeProbe | Failure | Unavailable> {
    try {
      if (installer.busy) return { ready: false, reason: t('probe.installing') };
      const binary = await locate();
      if (!binary) {
        const failed = input ? null : installer.failure();
        if (failed) {
          const minutes = Math.max(1, Math.ceil((failed.retryAt - machine.now()) / 60_000));
          return { ready: false, reason: t('probe.install_failed', { reason: failed.message, minutes }) };
        }
        return { ready: false, missing: true, reason: t('probe.missing') };
      }
      const checked = await check(binary);
      if (checked.problem !== null) return { ready: false, reason: t('probe.broken', { path: binary.path, reason: checked.problem }) };
      const models = await currentModels(binary, checked.version);
      const signIn = await signInOf(binary, input?.recheck === true);
      return models.length > 0 ? { ready: true, signIn, models } : { ready: true, signIn };
    } catch (error) {
      return failure(t('probe.could_not_run', { reason: error instanceof Error ? error.message : String(error) }), true);
    }
  }

  // OpenCode tells no provider's quota, and its sign-ins are its own to read:
  // it is asked which providers it is signed in to and how, and each is told
  // as far as that says.
  async function quotas(): Promise<RuntimeQuotas | Failure | Unavailable> {
    try {
      const binary = await locate();
      if (!binary) return { accounts: [] };
      const ran = await list(binary, ['auth', 'list'], 15_000);
      const listed = ran.code === 0 ? signInsListed(ran.stdout) : null;
      if (listed === null) return failure(t('quotas.not_listed'), true);
      return {
        accounts: listed.map(({ name, how }) => (how === 'key'
          ? { provider: name, status: 'metered' as const, windows: [], reason: t('quotas.metered') }
          : { provider: name, status: 'unavailable' as const, windows: [], reason: t('quotas.untold', { provider: name }) })),
      };
    } catch (error) {
      return failure(t('probe.could_not_run', { reason: error instanceof Error ? error.message : String(error) }), true);
    }
  }

  function installReason(outcome: Extract<InstallOutcome, { ok: false }>): string {
    if (!outcome.unreached) return outcome.reason;
    const { host, code, certificate } = outcome.unreached;
    return t(certificate ? 'install.untrusted_certificate' : 'install.unreachable', { host, code });
  }

  async function install(): Promise<void | Failure | Unavailable> {
    const outcome = await installer.run(async () => {
      await mkdir(prefix, { recursive: true });
      const installed = await npmInstall(machine, prefix, `${agentPackage}@${agentVersion}`);
      if (!installed.ok) return { ok: false, reason: installReason(installed) };
      if (!(await privateBinary())) return { ok: false, reason: t('install.not_found_after') };
      return { ok: true };
    });
    if (!outcome.ok) return failure(t('install.failed', { reason: outcome.reason }), true);
    void context.logger.info('Installed OpenCode', { package: `${agentPackage}@${agentVersion}` });
    const binary = await locate();
    if (binary) {
      const checked = await check(binary);
      void refreshModels(binary, checked.version, `${checked.version ?? 'unknown'}:${await authStamp()}`, true);
    }
  }

  async function launch(input: RuntimeLaunchInput): Promise<LaunchedAgent | Failure | Unavailable> {
    const binary = await locate();
    if (!binary) return failure(t('launch.missing'), true);
    const environment: Record<string, string> = { ...input.environment };
    let config: unknown = launchConfig(input);
    const impersonal = input.options.withoutPersonalSetup === true;
    if (impersonal) {
      const empty = join(context.directories.private, 'no-personal-setup');
      try {
        await mkdir(empty, { recursive: true });
      } catch (error) {
        return failure(t('launch.no_empty_setup', { reason: error instanceof Error ? error.message : String(error) }), true);
      }
      Object.assign(environment, withoutPersonalSetup(empty, homeOf(machine), { ...machine.env, ...input.environment }));
    }
    const existing = impersonal ? undefined : input.environment.OPENCODE_CONFIG_CONTENT ?? machine.env.OPENCODE_CONFIG_CONTENT;
    if (existing) {
      try {
        config = merge(JSON.parse(existing), config);
      } catch {
        void context.logger.warn('OPENCODE_CONFIG_CONTENT on this worker is not JSON, so it was replaced for this session');
      }
    }
    environment.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
    await dependencies.settle(directoriesReadBy(machine, environment, input.directory), (await check(binary)).version ?? agentVersion);
    const spawned = await context.spawnAgent({
      command: binary.command.command,
      args: [...binary.command.args, 'acp'],
      cwd: input.directory,
      environment,
    });
    if (!spawned.ok) return spawned;
    return spawned.value;
  }

  return { probe, install, launch, quotas };
}
