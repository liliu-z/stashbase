import { randomUUID } from 'node:crypto';
import http from 'node:http';

export const fixtureUser = 'packaged-pi-smoke';
export const fixtureSessionToken = 'private-packaged-smoke';
export const fixtureEmail = 'fixture@example.invalid';

// Exercise the SQLite implementation embedded in the target Electron binary.
// Paths and transcript text are arguments so they never become JavaScript.
export function piHistorySeedArgs(source, folder, id, prompt, reply) {
  return ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const [source, folder, id, prompt, reply] = process.argv.slice(1);
    const db = new DatabaseSync(source);
    db.exec('CREATE TABLE session (id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, summary_diffs TEXT); CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT); CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, data TEXT);');
    const now = Date.now();
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL)').run(id, folder, 'Legacy chat', now, now);
    const message = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
    const part = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)');
    message.run('msg_1', id, now, JSON.stringify({ role: 'user' }));
    message.run('msg_2', id, now + 1, JSON.stringify({ role: 'assistant', modelID: 'stashbase-agent-default' }));
    part.run('part_1', 'msg_1', id, JSON.stringify({ type: 'text', text: prompt }));
    part.run('part_2', 'msg_2', id, JSON.stringify({ type: 'text', text: reply }));
    db.close();`, source, folder, id, prompt, reply];
}

/** Standalone packaged smoke starts the server using Electron as Node. Exercise
 * the real required native-auth transport using a private loopback relay with
 * disposable session values; never use an installed account or external auth. */
export async function startPackagedPiAuthFixture() {
  const token = randomUUID();
  const sessionId = 'packaged-fixture-session';
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const session = { session: { id: sessionId, expiresAt: new Date(expiresAt * 1000).toISOString() },
    user: { id: fixtureUser, email: fixtureEmail, emailVerified: true } };
  const claims = Buffer.from(JSON.stringify({ sub: fixtureUser, session_id: sessionId, exp: expiresAt })).toString('base64url');
  const apiToken = { token: `fixture.${claims}.fixture` };
  const server = http.createServer(async (request, reply) => {
    if (request.method !== 'POST' || request.url !== '/' || request.headers['x-stashbase-auth-network-token'] !== token) {
      reply.writeHead(403).end();
      return;
    }
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.accessToken !== fixtureSessionToken || !['/get-session', '/token'].includes(body.path)) {
        reply.writeHead(400).end();
        return;
      }
      reply.writeHead(200, { 'content-type': 'application/json' });
      reply.end(JSON.stringify({ status: 200, contentType: 'application/json', date: new Date().toUTCString(),
        body: JSON.stringify(body.path === '/get-session' ? session : apiToken) }));
    } catch { reply.writeHead(400).end(); }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port, token,
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
