import { filesystemPath } from '../filesystem-path.ts';
import { exactRegisteredFolderRootAsync } from '../folder.ts';
function refusal(message: string, status: number, code: string): Error {
  return Object.assign(new Error(message), { code, status });
}

/** Every request names its project; only a registered one is accepted. */
export async function projectRoot(raw: unknown): Promise<string> {
  if (typeof raw !== 'string' || !raw.trim() || !filesystemPath.isAbsolute(raw)) {
    throw refusal('Project must be an absolute path.', 400, 'INVALID_PROJECT');
  }
  const root = await exactRegisteredFolderRootAsync(raw);
  if (!root) throw refusal('Project is no longer registered.', 404, 'PROJECT_NOT_REGISTERED');
  return root;
}
