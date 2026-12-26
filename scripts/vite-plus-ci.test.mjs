import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

import { gates } from './renderer/check-web.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const setupAction = 'voidzero-dev/setup-vp@1b32467adbe183473499fd9d5d372c3ed9641754';
const rendererJobs = new Map([
  ['.github/workflows/ci.yml', ['source-build']],
  ['.github/workflows/release-macos.yml', ['macos-dmg']],
  ['.github/workflows/release-linux.yml', ['linux-packages']],
  ['.github/workflows/release-windows.yml', ['windows-installer']],
]);

function readWorkflow(relativePath) {
  return parse(fs.readFileSync(path.join(root, relativePath), 'utf8'));
}

test('source and release renderer builds use the same pinned Vite+ setup', () => {
  for (const [relativePath, jobNames] of rendererJobs) {
    const workflow = readWorkflow(relativePath);
    for (const jobName of jobNames) {
      const steps = workflow.jobs?.[jobName]?.steps ?? [];
      const setupSteps = steps.filter((step) => step.uses?.startsWith('voidzero-dev/setup-vp@'));
      const setupIndex = steps.findIndex((step) => step.uses?.startsWith('voidzero-dev/setup-vp@'));
      const installIndex = steps.findIndex((step) => step.run === 'pnpm install --frozen-lockfile');

      assert.equal(setupSteps.length, 1, `${relativePath} ${jobName} must set up Vite+ once`);
      assert.deepEqual(
        setupSteps[0],
        {
          uses: setupAction,
          with: {
            version: '0.3.0',
            'node-manager': false,
            'run-install': false,
            cache: false,
          },
        },
        `${relativePath} ${jobName} must use the reviewed Vite+ setup policy`,
      );
      assert.ok(installIndex > setupIndex, `${relativePath} ${jobName} must set up Vite+ before install`);
    }
  }
});

test('source CI runs the renderer checks before the application matrix', () => {
  const workflow = readWorkflow('.github/workflows/ci.yml');
  const steps = workflow.jobs?.['source-build']?.steps ?? [];
  // Labels are for humans. Check execution order without pinning their wording.
  const gates = ['pnpm install --frozen-lockfile', 'pnpm test:toolchain', 'pnpm check:web', 'pnpm test:package-inputs'];
  let previous = -1;
  for (const command of gates) {
    const index = steps.findIndex(step => step.run === command);
    assert.ok(index > previous, 'Missing or out of order in source CI: ' + command);
    previous = index;
  }
  assert.ok(previous < steps.findIndex(step => step.id === 'python'));
  const build = steps.find(step => step.id === 'services');
  assert.match(build.run, /pnpm build:services\s*&&\s*node scripts\/packaging\/check-built-workers\.mjs/u);
});

test('the one renderer CI step still covers every replacement check', () => {
  // `pnpm check:web` collapsed eight separate CI steps into one runner. This is
  // what stops the collapse from quietly losing a gate: every command CI used
  // to name has to still be reachable from the runner's own list.
  const named = new Set(gates.flatMap((gate) => gate.args));
  for (const script of [
    'test:renderer-architecture',
    'check:renderer-size',
    'check:renderer-conventions',
    'check:unused',
    'check:renderer-dupes',
    'format:web',
    'lint:web',
    'test:renderer:coverage',
    'test:renderer:a11y',
    'typecheck:web',
    'build:web',
    'build:storybook',
  ]) {
    assert.ok(named.has(script), `pnpm check:web no longer runs ${script}`);
  }
});

test('Vite+ task-result caching is disabled repository-wide', () => {
  const config = fs.readFileSync(path.join(root, 'vite.config.ts'), 'utf8');
  assert.match(config, /run:\s*{[\s\S]*?cache:\s*false/);
});

// Count root-script invocations, expanding the aggregate renderer runner too.
// This catches hidden rebuilds inside nested scripts, not just repeated CI steps.
const scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts;
const hostCheckCondition = "${{ !cancelled() && steps.python.outcome == 'success' }}";
const dependencyCheckCondition = "${{ !cancelled() && steps.dependencies.outcome == 'success' }}";
const smokeConditionPrefix = "${{ !cancelled() && steps.services.outcome == 'success' && steps.electron.outcome == 'success' && ";
function scriptCalls(command) {
  const calls = [];
  for (const match of command.matchAll(/(?:pnpm|npm run) ([\w:-]+)/g)) {
    const name = match[1];
    if (!scripts[name]) continue;
    calls.push(name);
    calls.push(...scriptCalls(scripts[name]));
    if (name === 'check:web') {
      for (const gate of gates) calls.push(...scriptCalls(`pnpm ${gate.args[0]}`));
    }
  }
  return calls;
}

test('source validation builds each target once and reuses it for Electron smoke', () => {
  const workflow = readWorkflow('.github/workflows/ci.yml');
  const steps = workflow.jobs['source-build'].steps;
  assert.equal(workflow.jobs['source-build'].needs, 'detect-changes');
  assert.equal(workflow.jobs['speech-native'].needs, 'detect-changes');
  assert.equal(workflow.jobs['speech-native'].if, "needs.detect-changes.outputs.speech == 'true'");

  const platforms = ['Linux', 'Windows', 'macOS'];
  const evalSteps = (os, rendererChanged) => steps.filter((step) => {
    if (!step.if) return true;
    if (step.if === hostCheckCondition || step.if === dependencyCheckCondition) return true;
    for (const target of platforms) {
      if (step.if === `\${{ !cancelled() && steps.dependencies.outcome == 'success' && runner.os == '${target}' }}`) return os === target;
    }
    if (step.if === "${{ !cancelled() && steps.toolchain.outcome == 'success' && runner.os != 'Linux' }}") return os !== 'Linux';
    if (step.if === "${{ !cancelled() && steps.toolchain.outcome == 'success' && runner.os == 'Linux' && needs.detect-changes.outputs.renderer != 'true' }}") {
      return os === 'Linux' && !rendererChanged;
    }
    if (step.if === `${smokeConditionPrefix}(steps.renderer-linux.outcome == 'success' || steps.renderer-linux-fast.outcome == 'success') && runner.os == 'Linux' }}`) {
      return os === 'Linux';
    }
    if (step.if === `${smokeConditionPrefix}steps.renderer-native.outcome == 'success' && runner.os != 'Linux' }}`) return os !== 'Linux';
    if (step.if === "runner.os == 'Linux' && needs.detect-changes.outputs.renderer == 'true'") return os === 'Linux' && rendererChanged;
    if (step.if === "runner.os == 'Linux'") return os === 'Linux';
    if (step.if === "runner.os != 'Linux'") return os !== 'Linux';
    assert.fail(`Review the CI selection rule: ${step.if}`);
  }).map((step) => step.run ?? '').join('\n');

  const scenarios = [
    ...platforms.map((os) => ({ label: os, os, rendererChanged: true, command: evalSteps(os, true) })),
    { label: 'Linux (non-renderer)', os: 'Linux', rendererChanged: false, command: evalSteps('Linux', false) },
    { label: 'local', os: 'local', rendererChanged: true, command: 'pnpm check:all' },
  ];
  for (const { label, os, rendererChanged, command } of scenarios) {
    const calls = scriptCalls(command);
    for (const name of ['build:web', 'build:electron-boundary', 'build:server', 'build:mcp', 'test:electron:smoke:built']) {
      assert.equal(calls.filter((call) => call === name).length, 1, `${label}: ${name} must run once`);
    }
    assert.ok(calls.indexOf('build:web') < calls.indexOf('test:electron:smoke:built'));
    assert.ok(calls.indexOf('build:electron-boundary') < calls.indexOf('test:electron:smoke:built'));
    const fullRenderer = (os === 'Linux' && rendererChanged) || os === 'local';
    for (const name of ['check:renderer-architecture', 'typecheck:web', 'test:renderer:coverage', 'test:renderer:a11y']) {
      assert.equal(calls.filter((call) => call === name).length, fullRenderer ? 1 : 0, `${label}: ${name}`);
    }
    if (os === 'Linux' && !rendererChanged) {
      assert.ok(calls.includes('check:unused'), 'non-renderer Linux CI still runs check:unused');
    }
    assert.equal(calls.includes('test:renderer'), os !== 'Linux' && os !== 'local', `${label}: renderer behavior remains covered`);
    for (const [name, target] of [
      ['test:release-gate', 'Linux'], ['test:inventory', 'Linux'],
      ['test:macos-signing', 'macOS'], ['test:windows-signing', 'Windows'],
    ]) {
      assert.equal(calls.includes(name), os === 'local' || os === target, `${label}: ${name}`);
    }
    for (const name of ['test:updates', 'test:package-inputs', 'test:server', 'test:opencode:native']) {
      assert.ok(calls.includes(name), `${label}: ${name}`);
    }
  }
});

test('host failures do not skip later checks or turn the source job green', () => {
  const steps = readWorkflow('.github/workflows/ci.yml').jobs['source-build'].steps;
  const setup = steps.findIndex((step) => step.id === 'python');
  const build = steps.findIndex((step) => step.id === 'services');
  assert.ok(setup >= 0 && build > setup);
  for (const step of steps.slice(setup + 1, build + 1)) {
    assert.equal(step.if, hostCheckCondition, `${step.name} must run after an earlier test failure`);
    assert.notEqual(step['continue-on-error'], true, `${step.name} must still fail the job`);
  }
  for (const step of steps.slice(build + 1)) {
    assert.ok(step.if.startsWith(smokeConditionPrefix), 'smoke needs fresh successful builds');
    assert.notEqual(step['continue-on-error'], true);
  }
});

test('all four packaged targets gate publication without rebuilding installers on PRs', () => {
  const source = readWorkflow('.github/workflows/ci.yml').jobs['source-build'].steps;
  assert.ok(source.every((step) => !step.uses?.startsWith('msys2/')));
  assert.doesNotMatch(source.map((step) => step.run ?? '').join('\n'), /dist:win|build:python-sidecar/);
  const jobs = readWorkflow('.github/workflows/release.yml').jobs;
  for (const [platform, jobName] of [
    ['windows', 'windows-installer'], ['linux', 'linux-packages'], ['macos', 'macos-dmg'],
  ]) {
    assert.ok(jobs['publish-release'].needs.includes(platform));
    const file = jobs[platform].uses.replace(/^\.\//, '');
    const job = readWorkflow(file).jobs[jobName];
    const mac = platform === 'macos';
    if (mac) assert.deepEqual(job.strategy.matrix.include.map(item => item.arch).sort(), ['arm64', 'x64']);
    const entry = mac ? 'scripts/publish-github-release.mjs --dry-run' : 'scripts/smoke-packaged-server.mjs';
    const gate = job.steps.find(step => step.run?.includes(entry));
    assert.ok(gate && !gate.if && !gate['continue-on-error'], platform + ' must run packaged acceptance');
    assert.doesNotMatch(gate.run, /--skip-smoke/);
    if (!mac) {
      const build = job.steps.find(step => step.run === (platform === 'windows' ? 'pnpm dist:win' : 'pnpm dist:linux'));
      assert.ok(build && job.steps.indexOf(build) < job.steps.indexOf(gate));
    }
  }
});
