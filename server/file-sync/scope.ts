import fs from "node:fs";
import { filesystemPath } from "../filesystem-path.ts";
import { pathDisposition } from "./policy.ts";
import {
  comparisonKey,
  sameRelativePath,
  directoryId,
  identifyRoot,
  identifyRootAsync,
  withinIoBudget,
  type RootIdentity,
} from "../cloud-upload/root-identity.ts";
import type { Binding } from "./store.ts";

export function eligiblePath(
  binding: Binding,
  relative: string,
  nestedRoots: readonly string[],
): boolean {
  if (pathDisposition(relative) !== "eligible") return false;
  const absolute = filesystemPath.join(binding.root, relative);
  return (
    !binding.policy.some((excluded) =>
      relativeContains(binding, excluded, relative),
    ) &&
    !nestedRoots.some((root) => {
      const nested = filesystemPath.relative(binding.root, root);
      return (
        (nested !== null && relativeContains(binding, nested, relative)) ||
        filesystemPath.contains(root, absolute)
      );
    })
  );
}

export interface ProjectScope {
  bindingId: string;
  generation: number;
  inputs: string;
  available: boolean;
  rootMismatch: boolean;
  registered: boolean;
  registeredPaths: string[];
  nested: string[];
  reserved: Set<string>;
  fingerprint: string;
}

export function scopeInputs(
  binding: Binding,
  reservations: readonly Binding[],
  roots: readonly string[],
): string {
  return JSON.stringify([
    binding.id,
    binding.generation,
    binding.policy,
    binding.pathRules,
    binding.removalFence,
    roots.slice().sort(),
    reservations.map((row) => [row.id, row.physical]).sort(),
  ]);
}

function keyContains(ancestor: string, child: string): boolean {
  return (
    ancestor === child ||
    child.startsWith(ancestor.endsWith("/") ? ancestor : `${ancestor}/`)
  );
}
function assembleScope(
  binding: Binding,
  reservations: readonly Binding[],
  roots: readonly string[],
  current: RootIdentity | undefined,
  resolved: readonly (string | null)[],
  uncertain: boolean,
): ProjectScope {
  const reserved = new Set(
    reservations
      .filter((row) => row.id !== binding.id)
      .map((row) => row.physical),
  );
  const nested = new Set<string>();
  const registeredPaths: string[] = [];
  const rootMismatch =
    !!current &&
    (current.physical !== binding.physical ||
      current.canonical !== binding.canonical ||
      current.ancestors.some((id) => reserved.has(id)));
  const available = !!current && !rootMismatch && !uncertain;
  for (const [index, root] of roots.entries()) {
    const absolute = filesystemPath.absolute(root),
      canonical = resolved[index];
    if (binding.root === absolute || canonical === binding.canonical)
      registeredPaths.push(absolute);
    else {
      if (
        keyContains(
          comparisonKey(binding.root, binding.pathRules),
          comparisonKey(absolute, binding.pathRules),
        )
      )
        nested.add(absolute);
      if (canonical && keyContains(binding.canonical, canonical)) {
        const relative = canonical
          .slice(binding.canonical.length)
          .replace(/^\//, "");
        if (relative) nested.add(filesystemPath.join(binding.root, relative));
      }
    }
  }
  const excluded = [...nested].sort(),
    inputs = scopeInputs(binding, reservations, roots);
  return {
    bindingId: binding.id,
    generation: binding.generation,
    inputs,
    available,
    rootMismatch,
    registered: registeredPaths.length > 0,
    registeredPaths,
    nested: excluded,
    reserved,
    fingerprint: JSON.stringify([
      inputs,
      roots.map((root, index) => [root, resolved[index]]).sort(),
      excluded,
      available,
      rootMismatch,
      registeredPaths,
    ]),
  };
}

function missing(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR"].includes(
    (error as NodeJS.ErrnoException).code ?? "",
  );
}
/** Direct storage calls resolve the current membership; background callers use
 * the asynchronous equivalent and carry its proof through the short DB commit. */
export function inspectProjectScope(
  binding: Binding,
  reservations: readonly Binding[],
  roots: readonly string[],
): ProjectScope {
  let current: RootIdentity | undefined;
  let uncertain = false;
  try {
    current = identifyRoot(binding.root);
  } catch {
    uncertain = true;
  }
  const resolved = roots.map((root) => {
    if (filesystemPath.absolute(root) === binding.root)
      return current?.canonical ?? null;
    try {
      return filesystemPath.identity(fs.realpathSync.native(root));
    } catch (error) {
      if (!missing(error)) uncertain = true;
      return null;
    }
  });
  return assembleScope(
    binding,
    reservations,
    roots,
    current,
    resolved,
    uncertain,
  );
}
export async function inspectProjectScopeAsync(
  binding: Binding,
  reservations: readonly Binding[],
  roots: readonly string[],
): Promise<ProjectScope> {
  let uncertain = false;
  try {
    return await withinIoBudget(
      (async () => {
        const current = await identifyRootAsync(binding.root).catch(
          () => undefined,
        );
        const resolved = await Promise.all(
          roots.map(async (root) => {
            if (filesystemPath.absolute(root) === binding.root)
              return current?.canonical ?? null;
            try {
              return await filesystemPath.identityAsync(
                await fs.promises.realpath(root),
              );
            } catch (error) {
              if (!missing(error)) uncertain = true;
              return null;
            }
          }),
        );
        return assembleScope(
          binding,
          reservations,
          roots,
          current,
          resolved,
          uncertain,
        );
      })(),
    );
  } catch {
    return assembleScope(binding, reservations, roots, undefined, [], true);
  }
}

export function relativeContains(
  binding: Binding,
  ancestor: string,
  child: string,
  inspectDisk = true,
): boolean {
  if (!ancestor) return true;
  const parentParts = ancestor.split("/");
  const childParts = child.split("/");
  return (
    parentParts.length <= childParts.length &&
    sameRelativePath(
      binding,
      ancestor,
      childParts.slice(0, parentParts.length).join("/"),
      inspectDisk,
    )
  );
}

/** Check whether a path stays inside the binding's syncable project scope
 * (policy, nested/reserved projects, and verified in-root ancestors).
 * Transient or special leaf file states (such as a temporary hard link created
 * by macOS iCloud Drive while staging an upload) do not fail scope membership:
 * callers that read, observe, apply, or delete a file still enforce
 * `permitsPath` / `readStableFile` (`nlink === 1`), while discovery classifies
 * those leaves as recoverable `"special"` skips instead of permanent
 * `scope_hold` exclusions. */
export function permitsScopePath(
  binding: Binding,
  scope: ProjectScope,
  relative: string,
): boolean {
  if (
    !scope.available ||
    !scope.registered ||
    !eligiblePath(binding, relative, scope.nested)
  )
    return false;
  let absolute = binding.root;
  try {
    const root = fs.statSync(binding.root, { bigint: true });
    if (
      directoryId(root) !== binding.physical ||
      filesystemPath.identity(fs.realpathSync.native(binding.root)) !==
        binding.canonical
    )
      return false;
    const parts = relative.split("/");
    for (const [index, part] of parts.entries()) {
      absolute = filesystemPath.join(absolute, part);
      let stat: fs.BigIntStats;
      try {
        stat = fs.lstatSync(absolute, { bigint: true });
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
      }
      if (String(stat.dev) !== binding.physical.split(":")[0]) return false;
      const isLeaf = index === parts.length - 1;
      if (stat.isSymbolicLink()) {
        if (!isLeaf) return false;
        continue;
      }
      if (stat.isDirectory()) {
        if (scope.reserved.has(directoryId(stat))) return false;
      } else if (!isLeaf) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Check each existing ancestor by physical identity and verify that any
 * existing leaf is an ordinary single-link file (or unreserved directory).
 * A moved paused root remains reserved even if no registered project spelling
 * points to it. */
export function permitsPath(
  binding: Binding,
  scope: ProjectScope,
  relative: string,
): boolean {
  if (!permitsScopePath(binding, scope, relative)) return false;
  const absolute = filesystemPath.join(binding.root, relative);
  try {
    let stat: fs.BigIntStats;
    try {
      stat = fs.lstatSync(absolute, { bigint: true });
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    if (stat.isSymbolicLink()) return false;
    if (stat.isDirectory()) return !scope.reserved.has(directoryId(stat));
    return stat.isFile() && stat.nlink === 1n;
  } catch {
    return false;
  }
}
