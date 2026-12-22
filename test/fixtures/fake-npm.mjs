import { appendFileSync, chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const cache = join(process.env.HOME, '.npm');
if (args[0] === 'config') {
  process.stdout.write(`${cache}\n`);
  process.exit(0);
}
if (process.env.FAKE_NPM_LOG) appendFileSync(process.env.FAKE_NPM_LOG, `${JSON.stringify(args)}\n`);
const slowly = {
  prefix: (step) => {
    const into = join(args[args.indexOf('--prefix') + 1], 'node_modules', 'unpacking');
    mkdirSync(into, { recursive: true });
    writeFileSync(join(into, `file-${step}`), '');
  },
  cache: (step) => {
    mkdirSync(join(cache, '_cacache', 'tmp'), { recursive: true });
    appendFileSync(join(cache, '_cacache', 'tmp', 'download'), 'x'.repeat(step + 1));
  },
  growing: (step) => {
    const into = join(args[args.indexOf('--prefix') + 1], 'node_modules', 'unpacking');
    mkdirSync(into, { recursive: true });
    appendFileSync(join(into, 'one-large-file'), 'x'.repeat(step + 1));
  },
  content: (step) => {
    mkdirSync(join(cache, '_cacache', 'content-v2', 'sha512'), { recursive: true });
    writeFileSync(join(cache, '_cacache', 'content-v2', 'sha512', `kept-${step}`), 'x');
  },
  requests: (step) => process.stderr.write(`npm http fetch GET 200 https://mirror.example.internal/package-${step} 12ms (cache miss)\n`),
  stalled: () => {},
};
const slow = slowly[process.env.FAKE_NPM_SLOW];
if (slow) {
  const steps = process.env.FAKE_NPM_SLOW === 'stalled' ? 600 : 60;
  for (let step = 0; step < steps; step += 1) {
    slow(step);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
const failures = {
  missing: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/opencode-ai\n',
  network: 'npm error code EAI_AGAIN\nnpm error syscall getaddrinfo\nnpm error errno EAI_AGAIN\nnpm error request to https://registry.npmjs.org/opencode-ai failed, reason: getaddrinfo EAI_AGAIN registry.npmjs.org\n',
  certificate: 'npm error code UNABLE_TO_GET_ISSUER_CERT_LOCALLY\nnpm error errno UNABLE_TO_GET_ISSUER_CERT_LOCALLY\nnpm error request to https://registry.npmjs.org/opencode-ai failed, reason: unable to get local issuer certificate\n',
};
if (process.env.FAKE_NPM_FAIL) {
  process.stderr.write(failures[process.env.FAKE_NPM_FAIL] ?? failures.missing);
  process.exit(1);
}
const prefix = args[args.indexOf('--prefix') + 1];
const specification = args[args.length - 1];
const at = specification.lastIndexOf('@');
const name = specification.slice(0, at);
const version = specification.slice(at + 1);
if (name === '@opencode-ai/plugin') {
  if (process.env.FAKE_NPM_PLUGIN_FAIL) {
    process.stderr.write(failures.network);
    process.exit(1);
  }
  mkdirSync(join(prefix, 'node_modules', name), { recursive: true });
  const manifest = { dependencies: { [name]: version } };
  writeFileSync(join(prefix, 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(prefix, 'package-lock.json'), JSON.stringify({ packages: { '': manifest } }));
  process.exit(0);
}
const pkg = join(prefix, 'node_modules', name);
mkdirSync(join(pkg, 'bin'), { recursive: true });
writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, version, bin: { opencode: 'bin/opencode' } }));
writeFileSync(join(pkg, 'bin', 'opencode'), `#!/bin/sh\nexec "${process.execPath}" "${join(here, 'fake-opencode.mjs')}" "$@"\n`);
chmodSync(join(pkg, 'bin', 'opencode'), 0o755);
mkdirSync(join(prefix, 'node_modules', '.bin'), { recursive: true });
symlinkSync(join('..', name, 'bin', 'opencode'), join(prefix, 'node_modules', '.bin', 'opencode'));
