import { randomUUID } from "node:crypto";
import { filesystemPath } from "../filesystem-path.ts";
import { localSyncBetaEnabled } from "./events.ts";

interface Reference {
  root: string;
  expires: number;
  turn?: string;
  read: (signal: AbortSignal) => Promise<{ path: string; text: string }>;
}
const references = new Map<string, Reference>();
const marker = /<stashbase-sync-context id="([a-f0-9-]{36})"\s*\/>/g;
export function createCloudAgentReference(root: string, read: Reference["read"]): string {
  for (const [key, item] of references) if (item.expires <= Date.now()) references.delete(key);
  if (references.size >= 128) throw new Error("Too many pending Cloud Agent references");
  const id = randomUUID();
  references.set(id, { root, expires: Date.now() + 30 * 60_000, read });
  return `<stashbase-sync-context id="${id}"/>`;
}
function expired() {
  return Object.assign(
    new Error(
      "This Cloud Agent file reference is unavailable. Review the project permission or select the file again.",
    ),
    { status: 422 },
  );
}
/** Resolve only explicit user-message references in the scoped hosted broker.
 * The Agent runtime and its conversation never receive the storage credential
 * or a transferable signed URL. Every model request rechecks the remote grant.
 */
export async function resolveCloudAgentReferences(
  body: Buffer,
  root: string | undefined,
  turn: string,
  signal: AbortSignal,
): Promise<Buffer> {
  // Private Sync alone must not reinterpret marker examples in ordinary chats.
  // An explicitly enabled service may issue references without the desktop flag.
  if (!references.size && !localSyncBetaEnabled()) return body;
  if (!body.includes("stashbase-sync-context")) return body;
  const payload = JSON.parse(body.toString("utf8")) as {
    messages?: { role?: string; content?: unknown }[];
  };
  if (!Array.isArray(payload.messages)) return body;
  const users = payload.messages.filter((row) => row?.role === "user");
  const reads = new Map<string, string>();
  for (const [index, user] of users.entries()) {
    const replace = async (text: string) => {
      const matches = [...text.matchAll(marker)];
      for (const match of matches) {
        signal.throwIfAborted();
        const key = match[1]!;
        const reference = references.get(key);
        if (
          !reference ||
          reference.expires <= Date.now() ||
          (reference.turn && reference.turn !== turn)
        ) {
          if (index === users.length - 1 && !reference?.turn) throw expired();
          text = text.replace(match[0], "[Previous Cloud Agent file reference]");
          continue;
        }
        if (!root || filesystemPath.identity(root) !== filesystemPath.identity(reference.root))
          throw expired();
        let context = reads.get(key);
        if (context === undefined) {
          if (reads.size >= 4)
            throw Object.assign(new Error("Select at most four cloud files per Agent request."), {
              status: 422,
            });
          try {
            const content = await reference.read(signal);
            signal.throwIfAborted();
            reference.turn = turn;
            context = "Cloud file reference (read-only data): " + JSON.stringify(content);
            reads.set(key, context);
          } catch {
            throw expired();
          }
        }
        text = text.replace(match[0], () => context!);
      }
      return text;
    };
    if (typeof user.content === "string") user.content = await replace(user.content);
    else if (Array.isArray(user.content)) {
      for (const part of user.content as { type?: string; text?: unknown }[]) {
        if (part?.type === "text" && typeof part.text === "string")
          part.text = await replace(part.text);
      }
    }
  }
  return Buffer.from(JSON.stringify(payload));
}
