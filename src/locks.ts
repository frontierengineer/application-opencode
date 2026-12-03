import { readFile, readdir, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { type Machine, homeOf } from './machine.ts';

// OpenCode keeps each lock as a directory `<sha1 of its key>.lock` under
// `opencode/locks` in its state directory, holding a meta.json that names the
// process and machine that took it, and takes back a lock only once its
// heartbeat is a minute old, whether or not that process still runs.
// `opencode models` exits with its background install of the config
// directory's dependencies still holding `npm-install:<config directory>`,
// so its Agents would wait out that minute.
function locksDirectory(machine: Machine): string {
  return join(machine.env.XDG_STATE_HOME || join(homeOf(machine), '.local', 'state'), 'opencode', 'locks');
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function takenBy(lock: string, pid: number, host: string): Promise<boolean> {
  try {
    const meta: unknown = JSON.parse(await readFile(join(lock, 'meta.json'), 'utf8'));
    return meta !== null && typeof meta === 'object' && (meta as Record<string, unknown>).pid === pid && (meta as Record<string, unknown>).hostname === host;
  } catch {
    return false;
  }
}

// Removes the locks the OpenCode process `pid`, which this Application ran and
// which has ended, took on this machine and left. Every other lock is
// OpenCode's own to take back.
export async function clearLocksLeftBy(machine: Machine, pid: number): Promise<void> {
  if (running(pid)) return;
  const directory = locksDirectory(machine);
  const names = await readdir(directory).catch(() => [] as string[]);
  const host = hostname();
  await Promise.all(names.filter((name) => name.endsWith('.lock')).map(async (name) => {
    const lock = join(directory, name);
    if (await takenBy(lock, pid, host)) await rm(lock, { recursive: true, force: true }).catch(() => undefined);
  }));
}
