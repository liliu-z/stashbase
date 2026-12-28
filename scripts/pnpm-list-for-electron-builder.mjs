import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
const rootPkgPath = path.join(root, 'package.json');
const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));
const pkgCache = new Map();
const completed = new Map();

function readPackageJson(packageDir) {
  let pkg = pkgCache.get(packageDir);
  if (!pkg) {
    pkg = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
    pkgCache.set(packageDir, pkg);
  }
  return pkg;
}

function resolvePackageDir(name, fromDir) {
  // Some ESM-only packages intentionally export no root entry point. Their
  // installed package directory remains available through pnpm's node_modules
  // links, so search those before asking Node's export-aware resolver.
  let ancestor = fromDir;
  while (true) {
    const installedPackageJson = path.join(ancestor, 'node_modules', name, 'package.json');
    if (fs.existsSync(installedPackageJson)) return path.dirname(installedPackageJson);
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const req = createRequire(path.join(fromDir, 'package.json'));
  try {
    return path.dirname(req.resolve(`${name}/package.json`));
  } catch {
    const entry = req.resolve(name);
    let current = path.dirname(entry);
    while (current !== path.dirname(current)) {
      if (fs.existsSync(path.join(current, 'package.json'))) return current;
      current = path.dirname(current);
    }
    throw new Error(`Cannot resolve package.json for ${name} from ${fromDir}`);
  }
}

function buildPackageTree(aliasName, packageDir, optional, ancestors = new Set()) {
  const realDir = fs.realpathSync(packageDir);
  const cacheKey = `${aliasName}\0${realDir}`;
  const pkg = readPackageJson(realDir);
  if (ancestors.has(cacheKey)) {
    // Dependency cycles are valid; break only true ancestor cycles as a leaf
    // instead of creating a circular JSON value, while keeping full subtrees
    // on non-cyclic shared DAG branches so electron-builder's concurrent graph
    // collector never drops transitive dependencies.
    const leaf = {
      from: aliasName,
      name: pkg.name || aliasName,
      version: pkg.version || '0.0.0',
      path: realDir,
    };
    if (optional) leaf.optional = true;
    return { node: leaf, backEdges: new Set([cacheKey]) };
  }

  const memoKey = `${cacheKey}\0${optional ? '1' : '0'}`;
  const cached = completed.get(memoKey);
  if (cached) {
    return { node: cached, backEdges: new Set() };
  }

  const node = {
    from: aliasName,
    name: pkg.name || aliasName,
    version: pkg.version || '0.0.0',
    path: realDir,
  };
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(cacheKey);
  const backEdges = new Set();

  const deps = {};
  for (const depName of Object.keys(pkg.dependencies || {})) {
    try {
      const child = buildPackageTree(depName, resolvePackageDir(depName, realDir), false, nextAncestors);
      deps[depName] = child.node;
      for (const edge of child.backEdges) backEdges.add(edge);
    } catch (err) {
      throw new Error(`${pkg.name || aliasName} dependency ${depName} is missing: ${err.message}`);
    }
  }
  if (Object.keys(deps).length > 0) node.dependencies = deps;

  const optionalDeps = {};
  for (const depName of Object.keys(pkg.optionalDependencies || {})) {
    try {
      const child = buildPackageTree(depName, resolvePackageDir(depName, realDir), true, nextAncestors);
      optionalDeps[depName] = child.node;
      for (const edge of child.backEdges) backEdges.add(edge);
    } catch {
      // Optional dependencies may be absent for the current platform.
    }
  }
  if (Object.keys(optionalDeps).length > 0) node.optionalDependencies = optionalDeps;
  if (optional) node.optional = true;

  backEdges.delete(cacheKey);
  if (backEdges.size === 0) completed.set(memoKey, node);
  return { node, backEdges };
}

const rootTree = {
  from: rootPkg.name,
  name: rootPkg.name,
  version: rootPkg.version || '0.0.0',
  path: root,
  dependencies: {},
  optionalDependencies: {},
};

for (const depName of Object.keys(rootPkg.dependencies || {})) {
  rootTree.dependencies[depName] = buildPackageTree(depName, resolvePackageDir(depName, root), false).node;
}

for (const depName of Object.keys(rootPkg.optionalDependencies || {})) {
  try {
    rootTree.optionalDependencies[depName] = buildPackageTree(depName, resolvePackageDir(depName, root), true).node;
  } catch {
    // Optional dependencies may be absent for the current platform.
  }
}

if (Object.keys(rootTree.dependencies).length === 0) delete rootTree.dependencies;
if (Object.keys(rootTree.optionalDependencies).length === 0) delete rootTree.optionalDependencies;

process.stdout.write(`${JSON.stringify([rootTree])}\n`);
