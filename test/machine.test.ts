import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { clearLocksLeftBy } from '../src/locks.ts';
import { realMachine, run } from '../src/machine.ts';
import { temporaryFolder } from './harness.ts';

test('a command that runs too long is killed and answered as not finished', async () => {
  const started = Date.now();
  const ran = await run(realMachine, { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60_000)'] }, [], { timeoutMilliseconds: 300 });
  assert.equal(ran.code, null);
  assert.match(ran.error ?? '', /did not finish within/);
  assert.ok(Date.now() - started < 10_000);
});

test('a command that finishes in time answers its output and exit code', async () => {
  const ran = await run(realMachine, { command: process.execPath, args: ['-e', 'process.stdout.write("out"); process.exit(3)'] }, [], { timeoutMilliseconds: 10_000 });
  assert.deepEqual({ code: ran.code, stdout: ran.stdout, error: ran.error }, { code: 3, stdout: 'out', error: null });
});

test('a command killed for running too long is answered once it has ended, and the lock it took is then removed', async () => {
  const home = temporaryFolder('opencode-locks-');
  const machine = { ...realMachine, env: { HOME: home } };
  const lock = join(home, '.local', 'state', 'opencode', 'locks', 'taken.lock');
  const script = `require('fs').mkdirSync(${JSON.stringify(lock)}, { recursive: true }); require('fs').writeFileSync(${JSON.stringify(join(lock, 'meta.json'))}, JSON.stringify({ pid: process.pid, hostname: require('os').hostname() })); setTimeout(() => {}, 60_000)`;
  const ran = await run(machine, { command: process.execPath, args: ['-e', script] }, [], { timeoutMilliseconds: 1_000 });
  assert.match(ran.error ?? '', /did not finish within/);
  assert.ok(ran.pid !== null && existsSync(lock));
  await clearLocksLeftBy(machine, ran.pid);
  assert.equal(existsSync(lock), false);
});

test('a command timed by its progress runs as long as it writes or its mark changes, and is killed once neither has happened for the stall', async () => {
  const writing = await run(realMachine, { command: process.execPath, args: ['-e', 'let n = 0; const t = setInterval(() => { process.stderr.write("."); if (++n === 70) clearInterval(t); }, 100)'] }, [], { stall: { afterMilliseconds: 5_000, everyMilliseconds: 50, mark: async () => '' } });
  assert.deepEqual({ code: writing.code, error: writing.error }, { code: 0, error: null });

  let marks = 0;
  const started = Date.now();
  const marked = await run(realMachine, { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60_000)'] }, [], { stall: { afterMilliseconds: 500, everyMilliseconds: 50, mark: async () => String(Math.min(++marks, 30)) } });
  assert.equal(marked.code, null);
  assert.equal(marked.error, 'it made no progress for 0.5 s');
  assert.ok(Date.now() - started >= 1_500, 'it ran while its mark changed');
  assert.ok(Date.now() - started < 10_000);
});

test('a mark that cannot be read is no progress', async () => {
  const ran = await run(realMachine, { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60_000)'] }, [], { stall: { afterMilliseconds: 300, everyMilliseconds: 50, mark: async () => { throw new Error('unreadable'); } } });
  assert.equal(ran.error, 'it made no progress for 0.3 s');
});
