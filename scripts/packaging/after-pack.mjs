import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import afterPackMac from '../after-pack-macos.cjs';

// pnpm installs the provider under the binding's own dependency tree. Builder
// can omit that optional edge. Koffi needs a real filesystem path for dlopen,
// so stage the complete provider beside app.asar before signing the app.
export function stageSpeechProvider(resources, platform, arch) {
  const binding = fs.realpathSync(new URL('../../node_modules/transcribe-cpp', import.meta.url));
  const fromBinding = createRequire(path.join(binding, 'package.json'));
  const manifest = fromBinding('./package.json');
  const providers = Object.keys(manifest.optionalDependencies).filter(name =>
    name.startsWith(`@transcribe-cpp/${platform}-${arch}-`));
  if (providers.length !== 1) throw new Error(`Expected one speech provider for ${platform}-${arch}`);
  const [name] = providers;
  const source = path.dirname(fromBinding.resolve(`${name}/package.json`));
  const provider = fromBinding(`${name}/package.json`);
  const library = { darwin: 'libtranscribe.dylib', linux: 'libtranscribe.so', win32: 'transcribe.dll' }[platform];
  if (provider.name !== name || provider.version !== manifest.version || !library)
    throw new Error(`Incompatible speech provider ${name}@${provider.version} for transcribe-cpp@${manifest.version}`);
  for (const file of ['contract.json', library]) {
    if (!fs.statSync(path.join(source, file)).size) throw new Error(`Empty ${name}/${file}`);
  }
  const destination = path.join(resources, 'node_modules', name);
  fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
  console.log(`[package] staged ${name}@${provider.version}`);
  return destination;
}

export default async function afterPack(context) {
  const { electronPlatformName: platform, appOutDir, packager } = context;
  const resources = platform === 'darwin'
    ? path.join(appOutDir, packager.appInfo.productFilename + '.app', 'Contents', 'Resources')
    : path.join(appOutDir, 'resources');
  // package-desktop requires native macOS runners and targets x64 on Win/Linux.
  stageSpeechProvider(resources, platform, platform === 'darwin' ? process.arch : 'x64');
  if (platform === 'darwin') await afterPackMac(context);
}
