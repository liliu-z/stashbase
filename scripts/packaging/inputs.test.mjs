import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { extractorInputs, extractorVersion } from './extractor-release.mjs';
import { stageWindowsSpeechRuntime } from './speech-runtime.mjs';
import { fixtureSessionToken, fixtureUser, piHistorySeedArgs, startPackagedPiAuthFixture } from './pi-smoke-fixture.mjs';
import { createHostedAuthRequest } from '../../server/hosted-auth-transport.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const packagedFiles = pkg.build?.files ?? [];

test('packaging stages the native speech provider where the packaged binding can resolve it', async t => {
  const resources = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'speech-resources-')));
  t.after(() => fs.rmSync(resources, { recursive: true, force: true }));
  const { stageSpeechProvider } = await import(pathToFileURL(path.resolve(root, pkg.build.afterPack)).href);
  const provider = stageSpeechProvider(resources, process.platform, process.arch);
  const binding = createRequire(path.join(resources, 'app.asar/node_modules/transcribe-cpp/dist/loader.js'));
  const name = '@transcribe-cpp/' + path.basename(provider);
  assert.equal(binding.resolve(name + '/package.json'), path.join(provider, 'package.json'));
  assert.equal(binding(name + '/package.json').version, pkg.dependencies['transcribe-cpp']);
  const contract = JSON.parse(fs.readFileSync(path.join(provider, 'contract.json'), 'utf8'));
  assert.ok(contract.backends.includes(process.platform === 'darwin' && process.arch === 'arm64' ? 'metal' : 'cpu'));
  for (const dep of ['transcribe-cpp', 'koffi', '@koromix']) {
    assert.ok(pkg.build.asarUnpack.includes('node_modules/' + dep + '/**/*'), dep + ' requires real files');
  }
});

function speechCrtFixture(directory) {
  fs.mkdirSync(directory, { recursive: true });
  const pe = Buffer.alloc(128);
  pe.write('MZ', 0, 'ascii');
  pe.writeUInt32LE(64, 60);
  pe.write('PE\0\0', 64, 'ascii');
  pe.writeUInt16LE(0x8664, 68);
  for (const file of ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']) fs.writeFileSync(path.join(directory, file), pe);
  return pe;
}

test('Windows speech packages app-local x64 runtime libraries and refuses an incompatible CRT', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-crt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const redistDirectory = path.join(root, 'redist');
  const pe = speechCrtFixture(redistDirectory);
  const destination = stageWindowsSpeechRuntime({ root, redistDirectory, checkVersion() {} });
  assert.deepEqual(fs.readFileSync(path.join(destination, 'msvcp140.dll')), pe);
  pe.writeUInt16LE(0xaa64, 68);
  fs.writeFileSync(path.join(redistDirectory, 'msvcp140.dll'), pe);
  assert.throws(() => stageWindowsSpeechRuntime({ root, redistDirectory, checkVersion() {} }), /valid x64/u);
});

function packaged(relativePath) {
  const normalized = relativePath.split(path.sep).join('/');
  return packagedFiles.some((entry) => {
    if (typeof entry !== 'string' || entry.startsWith('!')) return false;
    if (entry.endsWith('/**/*')) return normalized.startsWith(entry.slice(0, -4));
    if (entry.endsWith('/**')) return normalized.startsWith(entry.slice(0, -3));
    return normalized === entry;
  });
}

function cjsFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return cjsFiles(absolute);
    return entry.isFile() && entry.name.endsWith('.cjs') ? [absolute] : [];
  });
}

test('the supported renderer build is the only packaged renderer input', async () => {
  const rendererPkg = JSON.parse(
    fs.readFileSync(path.join(root, 'renderer', 'package.json'), 'utf8'),
  );
  const rendererConfig = fs.readFileSync(path.join(root, 'renderer', 'vite.config.ts'), 'utf8');
  const server = fs.readFileSync(path.join(root, 'server', 'index.ts'), 'utf8');

  assert.equal(rendererPkg.name, '@stashbase/renderer');
  for (const scriptName of [
    'dev:web',
    'build:web',
    'format:web',
    'lint:web',
    'test:renderer',
    'typecheck:web',
  ]) {
    assert.match(pkg.scripts?.[scriptName] ?? '', /@stashbase\/renderer/);
  }

  assert.match(rendererConfig, /outDir:\s*['"]\.\.\/dist\/renderer['"]/);
  assert.ok(packagedFiles.includes('dist/renderer/**/*'));
  assert.ok(packagedFiles.includes('dist/electron/**/*'));
  assert.ok(
    !packagedFiles.some((entry) => typeof entry === 'string' && entry.includes('dist/storybook')),
  );
  assert.ok(
    !packagedFiles.some((entry) => typeof entry === 'string' && entry.includes('web/dist-app')),
  );
  assert.match(server, /path\.resolve\(APP_ROOT, ['"]dist['"], ['"]renderer['"]\)/);
  assert.doesNotMatch(server, /web\/dist-app/);

  const electronBuild = fs.readFileSync(
    path.join(root, 'scripts', 'electron', 'boundary.mjs'),
    'utf8',
  );
  const { electronBoundaryEntries } = await import(
    pathToFileURL(path.join(root, 'scripts', 'electron', 'entries.mjs')).href
  );
  assert.match(electronBuild, /entryPoints:\s*electronBoundaryEntries/);
  assert.equal(electronBoundaryEntries['renderer/preload'], 'electron/renderer/preload.ts');
  assert.match(pkg.scripts?.build ?? '', /build:electron-boundary/);
});

test('electron-builder includes local CommonJS dependencies outside electron/', () => {
  const missing = [];
  const relativeRequire = /require\(\s*['"](\.\.\/[^'"]+)['"]\s*\)/g;

  for (const source of cjsFiles(path.join(root, 'electron'))) {
    const content = fs.readFileSync(source, 'utf8');
    for (const match of content.matchAll(relativeRequire)) {
      const dependency = path.resolve(path.dirname(source), match[1]);
      const relative = path.relative(root, dependency);
      if (!fs.existsSync(dependency) || packaged(relative)) continue;
      missing.push(`${path.relative(root, source)} -> ${relative}`);
    }
  }

  assert.deepEqual(
    missing,
    [],
    `package.json build.files omits Electron runtime dependencies:\n${missing.join('\n')}`,
  );
});

test('Windows extractor build wires PyInstaller hide-console without switching off stderr', () => {
  const source = fs.readFileSync(path.join(root, 'scripts', 'build-python-sidecar.mjs'), 'utf8');

  assert.match(
    source,
    /const extractorConsoleArgs = process\.platform === 'win32'[\s\S]*?'--hide-console',[\s\S]*?'hide-early'/,
  );
  assert.match(source, /'stashbase-extract',\s*\.\.\.extractorConsoleArgs,/);
  assert.doesNotMatch(source, /'--(?:no)?console'/);
});

test('Python setup and build keep each checkout constraint readable by pip under special paths', (t) => {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-pip-inputs-')));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const sharedTemp = path.join(temporary, "First Last's Temp");
  fs.mkdirSync(sharedTemp);
  const sharedConstraint = path.join(sharedTemp, 'stashbase-constraints.txt');
  fs.writeFileSync(sharedConstraint, 'unrelated temporary file\n');
  const bootstrap = path.join(temporary, 'probe.mjs');
  fs.writeFileSync(bootstrap, `
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
Object.defineProperty(process, 'platform', { value: process.env.FIXTURE_PLATFORM });
os.tmpdir = () => process.env.FIXTURE_TEMP;
const commands = [];
childProcess.spawnSync = () => ({ status: 0, stdout: '3 13' });
childProcess.execFileSync = (command, args) => {
  commands.push(command);
  if (command === 'powershell.exe') throw new Error('No 8.3 short names in this fixture');
  if (args[0] === '-m' && args[1] === 'venv') fs.mkdirSync(args[2], { recursive: true });
  else if (args[0] === '-m' && args[1] === 'pip' && args[2] === 'install') {
    console.log('PIP_INPUT ' + JSON.stringify({ constraint: process.env.PIP_CONSTRAINT, commands }));
    process.exit(0);
  }
  else if (command !== process.execPath) throw new Error('Unexpected process: ' + command);
  return Buffer.alloc(0);
};
syncBuiltinESMExports();
`);
  const candidates = [
    path.join(root, 'python', '.venv.nosync', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
    'python3.13', 'python3', 'python',
  ];
  const python = candidates.find(command => spawnSync(command, ['-c', 'import pip'], { encoding: 'utf8' }).status === 0);
  assert.ok(python, 'Python with pip is required to verify the constraint consumer');
  for (const platform of new Set(['win32', process.platform])) {
    for (const script of ['setup-python.mjs', 'build-python-sidecar.mjs']) {
      const constraints = [];
      for (const [name, pin] of [["First Last's checkout #1 % 中文", '1.0'], ['Second checkout', '2.0']]) {
        const checkout = path.join(temporary, platform, script, name);
        fs.mkdirSync(path.join(checkout, 'scripts'), { recursive: true });
        fs.mkdirSync(path.join(checkout, 'python'));
        const sourceConstraint = path.join(checkout, 'python', 'constraints.txt');
        fs.writeFileSync(sourceConstraint, `stashbase-path-fixture==${pin}\n`);
        fs.copyFileSync(path.join(root, 'scripts', script), path.join(checkout, 'scripts', script));
        const result = spawnSync(process.execPath, ['--import', pathToFileURL(bootstrap).href, path.join(checkout, 'scripts', script)], {
          cwd: checkout, encoding: 'utf8',
          env: { ...process.env, FIXTURE_PLATFORM: platform, FIXTURE_TEMP: sharedTemp },
        });
        assert.equal(result.status, 0, result.stderr);
        const captured = result.stdout.split(/\r?\n/).find(line => line.startsWith('PIP_INPUT '));
        assert.ok(captured, result.stdout);
        const input = JSON.parse(captured.slice('PIP_INPUT '.length));
        assert.equal(input.constraint, pathToFileURL(sourceConstraint).href);
        assert.doesNotMatch(input.constraint, /\s/);
        assert.equal(input.commands.includes('powershell.exe'), false, 'paths must never become PowerShell code');
        constraints.push(input.constraint);
        // Use the real pip parser and local-file reader, without contacting an
        // index or changing an environment. pip is already installed.
        const pip = spawnSync(python, ['-m', 'pip', 'install', '--dry-run', '--no-index', '--no-deps', 'pip'], {
          encoding: 'utf8',
          env: { ...process.env, PIP_CONFIG_FILE: os.devNull, PIP_CONSTRAINT: input.constraint, PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_BREAK_SYSTEM_PACKAGES: '1' },
        });
        assert.equal(pip.status, 0, pip.stderr || pip.stdout);
      }
      assert.notEqual(constraints[0], constraints[1], 'different checkouts must never share a mutable constraint copy');
      assert.equal(fs.readFileSync(fileURLToPath(constraints[0]), 'utf8'), 'stashbase-path-fixture==1.0\n');
      assert.equal(fs.readFileSync(sharedConstraint, 'utf8'), 'unrelated temporary file\n');
    }
  }
});

test('the pinned Pi SDK is bundled with an explicit Agent search resource', () => {
  assert.equal(pkg.dependencies?.['@earendil-works/pi-coding-agent'], '1.9.1');
  assert.equal(pkg.dependencies?.['@earendil-works/pi-ai'], '1.9.1');
  assert.equal(pkg.devDependencies?.['@vscode/ripgrep'], '1.18.0');
  assert.deepEqual(pkg.build?.extraResources?.find(entry => entry?.to === 'agent'), {
    from: 'build/native.nosync/agent', to: 'agent', filter: ['rg', 'rg.exe'],
  });
});

test('the target Electron runtime can seed the Pi history upgrade with built-in SQLite', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-upgrade-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const source = path.join(home, 'legacy store.db');
  const electron = createRequire(import.meta.url)('electron');
  const args = piHistorySeedArgs(source, home, 'ses_upgrade', 'Draft a note.', "Here's a note.");
  const result = spawnSync(electron, args, {
    cwd: home, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  const store = new DatabaseSync(source, { readOnly: true });
  try {
    const parts = store.prepare('SELECT data FROM part WHERE session_id = ? ORDER BY id').all('ses_upgrade');
    assert.deepEqual(parts.map(part => JSON.parse(String(part.data)).text), ['Draft a note.', "Here's a note."]);
  } finally { store.close(); }
});

test('packaged Pi smoke exercises cold session refresh through the required native relay', async (t) => {
  const fixture = await startPackagedPiAuthFixture();
  t.after(() => fixture.close());
  const request = createHostedAuthRequest({ port: String(fixture.port), token: fixture.token, required: true });
  const options = { accessToken: fixtureSessionToken, signal: AbortSignal.timeout(3000) };
  const sessionReply = await request('/get-session', options);
  const session = await sessionReply.json();
  assert.equal(session.user.id, fixtureUser);
  assert.equal(session.user.emailVerified, true);
  const tokenReply = await request('/token', options);
  const { token } = await tokenReply.json();
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(claims.sub, session.user.id);
  assert.equal(claims.session_id, session.session.id);
  assert.ok(claims.exp > Date.now() / 1000);
  await assert.rejects(request('/token', { ...options, accessToken: 'unrelated' }));
});

test('the packaging CLI validates component version and bytes before invoking the builder', async (t) => {
  const componentVersion = await extractorVersion(root);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'package-input-validation-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const relative of ['scripts/package-desktop.mjs', 'scripts/macos-release-contract.mjs',
    'scripts/windows-release-contract.mjs', 'shared/extractor-runtime.ts', 'package.json',
    'scripts/packaging/extractor-release.mjs', 'scripts/packaging/speech-runtime.mjs', 'pnpm-lock.yaml', ...extractorInputs]) {
    fs.mkdirSync(path.dirname(path.join(tmp, relative)), { recursive: true });
    fs.copyFileSync(path.join(root, relative), path.join(tmp, relative));
  }
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(tmp, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const sidecar = path.join(tmp, 'python', 'sidecar.nosync');
  fs.mkdirSync(sidecar, { recursive: true });
  const bytes = Buffer.from('component archive fixture');
  const manifest = { schema: 1, version: componentVersion, platform: 'linux', arch: 'x64',
    asset: `stashbase-extract-${componentVersion}-linux-x64.tar.gz`,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length };
  fs.mkdirSync(path.join(tmp, 'release.nosync'));
  const archive = path.join(tmp, 'release.nosync', manifest.asset);
  fs.writeFileSync(archive, bytes);
  const manifestPath = path.join(sidecar, 'extractor-runtime.json');
  const preload = `import cp from 'node:child_process'; import { syncBuiltinESMExports, createRequire } from 'node:module';
    import assert from 'node:assert/strict';
    const require = createRequire(${JSON.stringify(path.join(tmp, 'package.json'))});
    const { createYargs, configureBuildCommand } = require('electron-builder/out/builder.js');
    cp.execFileSync = (_command, args) => {
      if (args[0]?.endsWith('cli.js')) {
        const options = configureBuildCommand(createYargs()).exitProcess(false).parse(args.slice(1));
        if (options.win) {
          assert.deepEqual(options.win, ['nsis']);
          assert.equal(options.x64, true);
        }
        console.log('builder arguments accepted');
      }
      return '';
    }; syncBuiltinESMExports();`;
  const run = (platform = '--linux', environment = process.env) => spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`,
    path.join(tmp, 'scripts', 'package-desktop.mjs'), platform, '--skip-component-download'], {
    encoding: 'utf8', env: environment,
  });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  // Passing the component checks reaches the builder after staging the actual
  // pinned executable on Linux, even with the builder invocation stubbed.
  if (process.platform === 'linux' && process.arch === 'x64') {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /builder arguments accepted/);
    const staged = path.join(tmp, 'build', 'native.nosync', 'agent', 'rg');
    assert.equal(fs.readFileSync(staged).subarray(0, 4).toString('hex'), '7f454c46');
    assert.ok(fs.statSync(staged).mode & 0o100);
  } else assert.doesNotMatch(run().stderr, /component archive does not match/i);
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: '0.0.0' }));
  assert.match(run().stderr, /Extractor component manifest does not match this app build/);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  fs.writeFileSync(archive, 'corrupted');
  assert.match(run().stderr, /Extractor component archive does not match its embedded manifest/);

  // Exercise the actual CLI argument consumer without building an installer.
  // Placing --x64 between --win and its target list makes yargs reject nsis/zip.
  const windowsManifest = { ...manifest, platform: 'win32',
    asset: `stashbase-extract-${componentVersion}-win32-x64.tar.gz` };
  fs.writeFileSync(manifestPath, JSON.stringify(windowsManifest));
  fs.writeFileSync(path.join(tmp, 'release.nosync', windowsManifest.asset), bytes);
  // Tool execution is stubbed by the preload, including vswhere/PowerShell.
  // Supply app-local CRT inputs explicitly rather than depending on the host's
  // Visual Studio installation to reach the builder-argument assertion.
  const redist = path.join(tmp, 'speech-redist');
  speechCrtFixture(path.join(redist, 'x64', 'Microsoft.VC143.CRT'));
  if (process.platform !== 'win32') {
    // Only the command invocation is exercised across platforms. Supply a
    // staged PE fixture just as a cross-build would supply its target binary.
    const staged = path.join(tmp, 'build', 'native.nosync', 'agent', 'rg.exe');
    fs.mkdirSync(path.dirname(staged), { recursive: true });
    fs.writeFileSync(staged, 'MZ\0\0');
  }
  const result = run('--win', { ...process.env, VCToolsRedistDir: redist });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /builder arguments accepted/);
  if (process.platform === 'win32') {
    const staged = path.join(tmp, 'build', 'native.nosync', 'agent', 'rg.exe');
    assert.ok(fs.existsSync(staged), 'Windows packaging stages the pinned ripgrep binary');
    assert.equal(fs.readFileSync(staged).subarray(0, 2).toString(), 'MZ');
    const crt = path.join(tmp, 'build', 'native.nosync', 'speech-crt');
    assert.deepEqual(fs.readdirSync(crt).sort(), ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']);
    assert.equal(fs.readFileSync(path.join(crt, 'msvcp140.dll')).readUInt16LE(68), 0x8664);
  }
});

test('NSIS compiles the attributed installer hook and on Windows preserves its opaque sidecar', {
  skip: process.platform !== 'win32' && !process.env.STASHBASE_TEST_NSIS_DIR,
}, async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-nsis-attribution-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const include = path.join(root, pkg.build.nsis.include);
  assert.equal(pkg.build.nsis.include, 'build/installer-attribution.nsh');
  let nsisDir = process.env.STASHBASE_TEST_NSIS_DIR;
  if (!nsisDir) {
    const require = createRequire(import.meta.url);
    const builder = createRequire(require.resolve('electron-builder/package.json'));
    const { NSIS_PATH, NsisTargetOptions } = builder('app-builder-lib/out/targets/nsis/nsisUtil.js');
    NsisTargetOptions.resolve({});
    nsisDir = await NSIS_PATH();
  }
  const compiler = path.join(nsisDir, process.platform === 'win32' ? 'Bin/makensis.exe' : process.platform === 'darwin' ? 'mac/makensis' : 'linux/makensis');
  const installDir = path.join(scratch, 'installed');
  const quote = (value) => value.replaceAll('$', () => '$$').replaceAll('"', '$\\"');
  const script = path.join(scratch, 'fixture.nsi');
  fs.writeFileSync(script, `Unicode true\nName "StashBase attribution fixture"\nOutFile "fixture.exe"\nInstallDir "${quote(installDir)}"\nRequestExecutionLevel user\nSilentInstall silent\n!include "${quote(include)}"\nSection\nCreateDirectory "$INSTDIR\\resources"\n!insertmacro customInstall\nSectionEnd\n`);
  const result = spawnSync(compiler, ['-V2', script], { cwd: scratch, encoding: 'utf8', env: { ...process.env, NSISDIR: nsisDir }, timeout: 30_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  if (process.platform !== 'win32') return;
  const ticket = 'a'.repeat(32);
  const sidecar = path.join(installDir, 'resources/stashbase-download-id');
  const run = (name) => {
    const renamed = path.join(scratch, name);
    fs.copyFileSync(path.join(scratch, 'fixture.exe'), renamed);
    const execution = spawnSync(renamed, ['/S'], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(execution.status, 0, execution.error?.message ?? execution.stderr);
  };
  run('StashBase-1.0.0-win-x64.exe');
  assert.equal(fs.existsSync(sidecar), false);
  run(`StashBase-1.0.0-win-x64--sbattr-${ticket} (1).exe`);
  assert.equal(fs.readFileSync(sidecar, 'utf8'), ticket);
  run('StashBase-1.0.1-win-x64.exe');
  assert.equal(fs.readFileSync(sidecar, 'utf8'), ticket);
  fs.rmSync(sidecar);
  run(`StashBase-1.0.0-win-x64--sbattr-${'g'.repeat(32)}.exe`);
  assert.equal(fs.existsSync(sidecar), false);
});

test('pnpm-list fallback preserves transitive dependencies across shared DAG branches and breaks true cycles', (t) => {
  const script = path.join(root, 'scripts', 'pnpm-list-for-electron-builder.mjs');

  // 1. Real workspace: every non-cyclic occurrence must keep all declared dependencies.
  const realRun = spawnSync(process.execPath, [script, root], {
    cwd: root, encoding: 'utf8', maxBuffer: 50 * 1024 * 1024, timeout: 30_000,
  });
  assert.equal(realRun.status, 0, realRun.stderr);
  const [realTree] = JSON.parse(realRun.stdout);
  const debugUnderUpdater = realTree.dependencies['electron-updater']
    ?.dependencies?.['builder-util-runtime']
    ?.dependencies?.debug;
  assert.ok(debugUnderUpdater?.dependencies?.ms, 'electron-updater -> debug must retain ms');

  const pkgCache = new Map();
  const readPkg = (dir) => {
    if (!pkgCache.has(dir)) pkgCache.set(dir, JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')));
    return pkgCache.get(dir);
  };
  function assertComplete(node, ancestors) {
    const key = `${node.from}\0${node.path}`;
    if (ancestors.has(key)) return;
    const pkgJson = readPkg(node.path);
    for (const depName of Object.keys(pkgJson.dependencies || {})) {
      assert.ok(
        node.dependencies?.[depName],
        `${node.name}@${node.version} is missing dependency ${depName} in pnpm-list output`,
      );
    }
    const next = new Set(ancestors);
    next.add(key);
    for (const child of Object.values(node.dependencies || {})) assertComplete(child, next);
    for (const child of Object.values(node.optionalDependencies || {})) assertComplete(child, next);
  }
  for (const child of Object.values(realTree.dependencies || {})) assertComplete(child, new Set());

  // 2. Synthetic fixture with both a diamond DAG (shared dep at different depths) and a cycle.
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-pnpm-list-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const writePkg = (dir, manifest) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
  };
  writePkg(tmp, { name: 'fixture-root', version: '1.0.0', dependencies: { deep: '1.0.0', shallow: '1.0.0', cycA: '1.0.0' } });
  writePkg(path.join(tmp, 'node_modules/deep'), { name: 'deep', version: '1.0.0', dependencies: { mid: '1.0.0' } });
  writePkg(path.join(tmp, 'node_modules/mid'), { name: 'mid', version: '1.0.0', dependencies: { shared: '1.0.0' } });
  writePkg(path.join(tmp, 'node_modules/shallow'), { name: 'shallow', version: '1.0.0', dependencies: { shared: '1.0.0' } });
  writePkg(path.join(tmp, 'node_modules/shared'), { name: 'shared', version: '1.0.0', dependencies: { leaf: '1.0.0' } });
  writePkg(path.join(tmp, 'node_modules/leaf'), { name: 'leaf', version: '1.0.0' });
  writePkg(path.join(tmp, 'node_modules/cycA'), { name: 'cycA', version: '1.0.0', dependencies: { cycB: '1.0.0' } });
  writePkg(path.join(tmp, 'node_modules/cycB'), { name: 'cycB', version: '1.0.0', dependencies: { cycA: '1.0.0', cycLeaf: '1.0.0' } });
  writePkg(path.join(tmp, 'node_modules/cycLeaf'), { name: 'cycLeaf', version: '1.0.0' });

  const fixtureRun = spawnSync(process.execPath, [script, tmp], { cwd: tmp, encoding: 'utf8', timeout: 15_000 });
  assert.equal(fixtureRun.status, 0, fixtureRun.stderr);
  const [fixtureTree] = JSON.parse(fixtureRun.stdout);
  assert.ok(fixtureTree.dependencies.deep.dependencies.mid.dependencies.shared.dependencies.leaf);
  assert.ok(fixtureTree.dependencies.shallow.dependencies.shared.dependencies.leaf);
  assert.ok(fixtureTree.dependencies.cycA.dependencies.cycB.dependencies.cycLeaf);
  assert.equal(fixtureTree.dependencies.cycA.dependencies.cycB.dependencies.cycA.dependencies, undefined);
});
