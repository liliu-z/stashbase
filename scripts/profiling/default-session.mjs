// Isolated bundled Agent startup, one synthetic model turn, and open-chat memory.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArguments, profilingDirectory } from './harness.mjs';

const options = parseArguments(process.argv.slice(2), { label: 'after', checkout: process.cwd(), runs: 3 });
const checkout = path.resolve(options.checkout);
const target = path.join(checkout, 'scripts', 'profiling', 'default-session.mjs');
if (pathToFileURL(target).href !== import.meta.url) {
  execFileSync(process.execPath, ['--import', 'tsx', target, '--label', options.label, '--runs', String(options.runs)], {
    cwd: checkout, stdio: 'inherit',
  });
} else {
  const output = profilingDirectory('default-session');
  const root = fs.mkdtempSync(path.join(output, 'fixture-'));
  const home = path.join(root, 'home');
  const folder = path.join(root, 'project');
  for (const dir of [home, folder]) fs.mkdirSync(dir);
  const { isolatedEnvironment } = await import('../testing/environment.ts');
  const env = isolatedEnvironment(root);
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env, { STASHBASE_LOCAL_DATA_ROOT: path.join(root, 'data'), STASHBASE_APP_ROOT: checkout });
  const [{ PiPanelSession, killActivePi }, { HostedAgentBroker }] = await Promise.all([
    import('../../server/pi-agent.ts'), import('../../server/hosted-agent-broker.ts'),
  ]);
  const revision = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim()
    + (execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: checkout, encoding: 'utf8' }).trim() ? '+dirty' : '');

  class Socket extends EventEmitter {
    OPEN = 1;
    readyState = 1;
    send(raw) { this.emit('frame', JSON.parse(raw)); }
    close() { this.readyState = 0; this.emit('close'); }
    wait(type) {
      return new Promise((resolve, reject) => {
        const finish = error => { clearTimeout(timeout); this.off('frame', listen); error ? reject(error) : resolve(); };
        const listen = event => {
          if (event.t === 'error' || event.t === 'exit') finish(new Error(event.message ?? 'The chat exited.'));
          else if (event.t === type) finish(event.isError ? new Error('Fixture model turn failed.') : undefined);
        };
        const timeout = setTimeout(() => finish(new Error(`Timed out waiting for ${type}.`)), 25_000);
        this.on('frame', listen);
      });
    }
  }

  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture', upstreamUrl: 'https://fixture.invalid/agent', clientVersion: () => 'profile',
    fetch: async () => {
      const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({
        id: 'profile', object: 'chat.completion.chunk', model: 'fixture', created: 1,
        choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n';
      return new Response(frame({ content: 'Probe reply.' }, null) + frame({}, 'stop') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  const deps = {
    start: broker.start.bind(broker), channel: broker.runtime.bind(broker), begin: broker.beginTurn.bind(broker),
    end: broker.endTurn.bind(broker), diagnostic: broker.diagnostic.bind(broker),
    release: broker.releaseChannel.bind(broker),
    profiles: async () => [{ id: 'stashbase-agent-default', version: 1, displayName: 'Fixture', isDefault: true,
      contextTokenLimit: 128_000, outputTokenLimit: 8_000 }],
  };
  const rss = () => Math.round(process.memoryUsage.rss() / 1024 / 1024);
  const sockets = new Set();
  async function connect() {
    const socket = new Socket();
    sockets.add(socket);
    const ready = socket.wait('ready');
    const start = performance.now();
    new PiPanelSession(socket, { folder, windowId: 'profile', access: 'auto' }, deps);
    await ready;
    return { socket, elapsed: Math.round(performance.now() - start) };
  }

  try {
    for (let run = 1; run <= options.runs; run++) {
      let peakRssMiB = rss();
      const sampler = setInterval(() => { peakRssMiB = Math.max(peakRssMiB, rss()); }, 50);
      try {
        const cold = await connect();
        const start = performance.now();
        const firstText = cold.socket.wait('text').then(() => Math.round(performance.now() - start));
        const completion = cold.socket.wait('turn-end');
        cold.socket.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'Reply to this fixture.' })));
        const firstReplyMs = await firstText;
        await completion;
        await delay(5000);
        const idleOneRssMiB = rss();
        const next = await connect();
        await Promise.all([connect(), connect()]);
        const idleFourRssMiB = rss();
        peakRssMiB = Math.max(peakRssMiB, idleFourRssMiB);
        const result = { scenario: 'default-session', label: options.label, run, revision, coldMs: cold.elapsed,
          nextChatMs: next.elapsed, idleIntervalMs: 5000, firstReplyMs, idleOneRssMiB, idleFourRssMiB, peakRssMiB };
        fs.appendFileSync(path.join(output, 'results.jsonl'), JSON.stringify(result) + '\n');
        console.log(JSON.stringify(result));
      } finally {
        clearInterval(sampler);
        for (const socket of sockets) socket.close();
        sockets.clear();
      }
    }
  } finally {
    killActivePi();
    await broker.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
