import { existsSync } from 'node:fs';
import { access, constants, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { npmInstall } from './installer.ts';
import { type Machine, homeOf } from './machine.ts';

// OpenCode puts this package in every directory it reads configuration from,
// the first time it reads it, inside the process that holds the conversation:
// for minutes on a new computer it answers nobody. npm does the same beside it
// in seconds, and OpenCode then finds it done.
export const pluginPackage = '@opencode-ai/plugin';

// What OpenCode writes there itself, so none of it reaches the person's git.
const ignored = ['node_modules', 'package.json', 'package-lock.json', 'bun.lock', '.gitignore'].join('\n');

// A registry that cannot be reached holds a session up this long at most, and
// is not asked again for as long after. OpenCode then does what it does alone.
const deadlineMilliseconds = 60_000;
const againAfterMilliseconds = 10 * 60_000;

async function readObject(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const groups = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const namesIn = (manifest: Record<string, unknown>): string[] => groups.flatMap((group) => Object.keys((manifest[group] as Record<string, unknown> | undefined) ?? {}));

// Whether OpenCode would install here: it looks for node_modules, and for every
// package named in the directory's lock.
async function lacks(directory: string): Promise<boolean> {
  if (!existsSync(join(directory, 'node_modules'))) return true;
  const lock = await readObject(join(directory, 'package-lock.json'));
  const locked = new Set(namesIn(((lock.packages as Record<string, unknown> | undefined)?.[''] as Record<string, unknown> | undefined) ?? {}));
  return [pluginPackage, ...namesIn(await readObject(join(directory, 'package.json')))].some((name) => !locked.has(name));
}

export const configurationDirectory = (machine: Machine, environment: Record<string, string | undefined> = {}): string =>
  join(environment.XDG_CONFIG_HOME || machine.env.XDG_CONFIG_HOME || join(homeOf({ ...machine, env: { ...machine.env, ...environment } }), '.config'), 'opencode');

// The directories an OpenCode started in `directory` with `environment` reads
// its configuration from: its own, a `.opencode` in the home directory and in
// each directory up to the repository's top, and the one it is told.
export function directoriesReadBy(machine: Machine, environment: Record<string, string | undefined>, directory: string): string[] {
  const env = { ...machine.env, ...environment };
  const found = [join(homeOf({ ...machine, env }), '.opencode')];
  if (!env.OPENCODE_DISABLE_PROJECT_CONFIG) {
    for (let at = directory; ; at = dirname(at)) {
      found.push(join(at, '.opencode'));
      if (existsSync(join(at, '.git')) || dirname(at) === at) break;
    }
  }
  if (env.OPENCODE_CONFIG_DIR) found.push(env.OPENCODE_CONFIG_DIR);
  return [...new Set([configurationDirectory(machine, environment), ...found.filter((each) => existsSync(each))])];
}

export class Dependencies {
  private readonly running = new Map<string, Promise<void>>();
  private readonly failedAt = new Map<string, number>();
  private readonly machine: Machine;
  private readonly warn: (directory: string, reason: string) => void;
  constructor(machine: Machine, warn: (directory: string, reason: string) => void) {
    this.machine = machine;
    this.warn = warn;
  }

  // Ends once each directory holds what OpenCode would install in it, or could
  // not be given it, which is no reason not to start.
  async settle(directories: readonly string[], version: string): Promise<void> {
    await Promise.all(directories.map((directory) => {
      const under = this.running.get(directory);
      if (under) return under;
      const work = this.one(directory, version).finally(() => this.running.delete(directory));
      this.running.set(directory, work);
      return work;
    }));
  }

  private async one(directory: string, version: string): Promise<void> {
    const failed = this.failedAt.get(directory);
    if (failed !== undefined && this.machine.now() - failed < againAfterMilliseconds) return;
    try {
      await mkdir(directory, { recursive: true });
      await access(directory, constants.W_OK);
      if (!(await lacks(directory))) return;
      if (!existsSync(join(directory, '.gitignore'))) await writeFile(join(directory, '.gitignore'), ignored);
      const installed = await npmInstall(this.machine, directory, `${pluginPackage}@${version}`, { scripts: false, timeoutMilliseconds: deadlineMilliseconds });
      if (installed.ok) return;
      this.warn(directory, installed.reason);
    } catch (error) {
      this.warn(directory, error instanceof Error ? error.message : String(error));
    }
    this.failedAt.set(directory, this.machine.now());
  }
}
