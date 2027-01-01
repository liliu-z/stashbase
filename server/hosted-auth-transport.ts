import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTH_PATHS, AUTH_REQUEST_LIMIT, AUTH_RESPONSE_LIMIT, AUTH_TIMEOUT_MS, OAUTH_EXCHANGE_TIMEOUT_MS,
  AUTH_BASE_URL, USAGE_RELAY_PATH, USAGE_REQUEST_LIMIT, authMethod, authNetworkError,
  ALLOWANCE_RELAY_PATH, ALLOWANCE_API_URL, TEMPLATE_DOWNLOAD_RELAY_PATH, TEMPLATE_DOWNLOAD_API_URL,
} from '../shared/hosted-auth-network.ts';
import { isDevelopmentRuntime } from './development-runtime.ts';

type NativeBridge = { port?: string | undefined; token?: string | undefined; required: boolean };

/** Desktop builds send through the native relay; standalone Node development
 * has none and keeps direct fetch. A required relay never falls back. */
function relayAvailable(bridge: NativeBridge): boolean {
  if (!bridge.port && !bridge.token && !bridge.required) return false;
  const port = Number(bridge.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !bridge.token) throw { code: 'AUTH_BRIDGE_UNAVAILABLE' };
  return true;
}

/** Node HTTP keeps the loopback hop outside any ambient proxy. */
function relay(bridge: NativeBridge, path: string, body: string, signal: AbortSignal, timeoutMs = AUTH_TIMEOUT_MS): Promise<Response> {
  const port = Number(bridge.port);
  return new Promise<Response>((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1', port, path, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        'x-stashbase-auth-network-token': bridge.token },
      signal,
    }, response => {
      const parts: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        // The JSON envelope may escape every character in the upstream body.
        if (size > AUTH_RESPONSE_LIMIT * 6 + 1024) { request.destroy(); reject({ code: 'AUTH_RESPONSE_TOO_LARGE' }); }
        else parts.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          if (response.statusCode !== 200 && response.statusCode !== 502) throw { code: 'AUTH_BRIDGE_UNAVAILABLE' };
          const reply = JSON.parse(Buffer.concat(parts).toString('utf8'));
          if (response.statusCode === 502) throw { code: reply.errorCode, networkStage: ['relay', 'upstream', 'response'].includes(reply.networkStage) ? reply.networkStage : 'relay' };
          if (!Number.isInteger(reply.status) || reply.status < 200 || reply.status > 599 || typeof reply.body !== 'string') throw { code: 'AUTH_BRIDGE_UNAVAILABLE' };
          const headers = new Headers();
          for (const [field, header] of [['contentType', 'content-type'], ['requestId', 'x-request-id'], ['date', 'date']] as const) {
            if (reply[field] === undefined) continue;
            if (typeof reply[field] !== 'string' || reply[field].length > 256) throw { code: 'AUTH_BRIDGE_UNAVAILABLE' };
            headers.set(header, reply[field]);
          }
          resolve(new Response([204, 205, 304].includes(reply.status) ? null : reply.body, {
            status: reply.status, headers,
          }));
        } catch (error) { reject(error); }
      });
    });
    const timeout = setTimeout(() => request.destroy(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })), timeoutMs + 1000);
    request.once('close', () => clearTimeout(timeout));
    request.once('error', reject);
    request.end(body);
  });
}

/** Desktop auth uses Chromium via a private loopback relay so it follows the
 * system proxy, including PAC. */
export function createHostedAuthRequest(bridge: NativeBridge) {
  return async function hostedAuthRequest(path: string, options: {
    body?: Record<string, unknown>; accessToken?: string; signal: AbortSignal; requestId?: string;
  }): Promise<Response> {
    if (!AUTH_PATHS.has(path)) throw new Error('Unsupported authentication operation');
    try {
      if (!relayAvailable(bridge)) {
        return await fetch(`${AUTH_BASE_URL}${path}`, {
          method: authMethod(path),
          headers: { 'content-type': 'application/json',
            ...(options.requestId ? { 'x-request-id': options.requestId } : {}),
            ...(options.accessToken ? { authorization: `Bearer ${options.accessToken}` } : {}) },
          ...(authMethod(path) === 'POST' && options.body ? { body: JSON.stringify(options.body) } : {}),
          signal: options.signal, redirect: 'error', credentials: 'omit',
        });
      }
      const body = JSON.stringify({ path, body: options.body ? JSON.stringify(options.body) : undefined, accessToken: options.accessToken, requestId: options.requestId });
      if (Buffer.byteLength(body) > AUTH_REQUEST_LIMIT) throw { code: 'AUTH_REQUEST_TOO_LARGE' };
      return await relay(bridge, '/', body, options.signal, path === '/electron/token' ? OAUTH_EXCHANGE_TIMEOUT_MS : AUTH_TIMEOUT_MS);
    } catch (error) {
      const signInFlow = path === '/electron/token' || path === '/email/send' || path === '/desktop/email/verify';
      const detail = authNetworkError(options.signal.aborted ? options.signal.reason : error, { signInFlow });
      const networkStage = error && typeof error === 'object' && 'networkStage' in error ? error.networkStage : bridge.required || bridge.port ? 'relay' : 'upstream';
      const stage = path === '/electron/token' ? 'exchange the sign-in code' : path === '/token' ? 'refresh the sign-in session' : path === '/get-session' ? 'read the signed-in profile' : path === '/sign-out' ? 'sign out' : path === '/email/send' ? 'send an email code' : path === '/desktop/email/verify' ? 'verify the email code' : 'manage sign-in methods';
      throw Object.assign(new Error(`Could not ${stage} with ${new URL(AUTH_BASE_URL).hostname}. ${detail.message}`, { cause: detail }), { code: detail.code, request_id: options.requestId, networkStage });
    }
  };
}

/** Usage delivery through the same proxy-aware relay. The relay chooses the
 * fixed ingestion URL; `url` is used only by standalone Node development. */
export function createHostedUsageFetch(bridge: NativeBridge): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    if (!relayAvailable(bridge)) return fetch(url, init);
    const body = typeof init?.body === 'string' ? init.body : '';
    if (Buffer.byteLength(body) > USAGE_REQUEST_LIMIT) throw { code: 'USAGE_REQUEST_TOO_LARGE' };
    return relay(bridge, String(url) === TEMPLATE_DOWNLOAD_API_URL ? TEMPLATE_DOWNLOAD_RELAY_PATH : USAGE_RELAY_PATH, body, init?.signal ?? AbortSignal.timeout(AUTH_TIMEOUT_MS + 1000));
  }) as typeof fetch;
}

/** Credits must follow the same system proxy as the sign-in that granted them.
 * The native hop accepts only a token/version for one fixed, read-only endpoint. */
export function createHostedAllowanceRequest(bridge: NativeBridge) {
  return async (options: { accessToken: string; clientVersion: string; signal: AbortSignal }): Promise<Response> => {
    try {
      if (!relayAvailable(bridge)) return await fetch(ALLOWANCE_API_URL, {
        signal: options.signal,
        headers: { authorization: `Bearer ${options.accessToken}`, 'x-stashbase-client-version': options.clientVersion },
        redirect: 'error', credentials: 'omit',
      });
      const body = JSON.stringify({ accessToken: options.accessToken, clientVersion: options.clientVersion });
      if (Buffer.byteLength(body) > AUTH_REQUEST_LIMIT) throw { code: 'AUTH_REQUEST_TOO_LARGE' };
      return await relay(bridge, ALLOWANCE_RELAY_PATH, body, options.signal);
    } catch (error) {
      // Keep original Node network causes in standalone development; native
      // errors have already crossed a boundary that admits only safe codes.
      if (options.signal.aborted) throw options.signal.reason;
      if (!bridge.required && !bridge.port && !bridge.token) throw error;
      const detail = authNetworkError(options.signal.aborted ? options.signal.reason : error);
      throw Object.assign(new Error(`Could not refresh Agent credits. Check your connection and system proxy. (${detail.code})`, { cause: detail }), { code: detail.code });
    }
  };
}

const nativeBridge: NativeBridge = {
  port: process.env.STASHBASE_AUTH_NETWORK_PORT,
  token: process.env.STASHBASE_AUTH_NETWORK_TOKEN,
  required: process.env.STASHBASE_PACKAGED === '1' || Boolean(process.env.STASHBASE_SERVER_INSTANCE_ID),
};
export const hostedAuthRequest = createHostedAuthRequest(nativeBridge);
export const hostedUsageFetch = createHostedUsageFetch(nativeBridge);
export const hostedAllowanceRequest = createHostedAllowanceRequest(nativeBridge);
// Do not pass the process-private capability to Agent or tool subprocesses.
delete process.env.STASHBASE_AUTH_NETWORK_PORT;
delete process.env.STASHBASE_AUTH_NETWORK_TOKEN;

const DEFAULT_APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Read the loopback `/sync-native` relay published by a source Electron host
 * that reused this external development server (`pnpm dev`). Packaged builds
 * and Electron-spawned servers never use this fallback. */
export function readDevelopmentSyncNativeBridge(options: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  appRoot?: string;
} = {}): NativeBridge | null {
  const env = options.env ?? process.env;
  if (!isDevelopmentRuntime(env) || env.STASHBASE_PACKAGED === '1' || Boolean(env.STASHBASE_SERVER_INSTANCE_ID)) {
    return null;
  }
  const isolatedRoot = env.STASHBASE_LOCAL_DATA_ROOT?.trim();
  const file = isolatedRoot
    ? path.join(path.resolve(isolatedRoot), 'dev-sync-native-bridge.json')
    : path.join(options.homeDir ?? os.homedir(), '.stashbase', 'dev-sync-native-bridge.json');
  const expectedAppRoot = path.resolve(options.appRoot ?? env.STASHBASE_APP_ROOT ?? DEFAULT_APP_ROOT);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      port?: unknown;
      token?: unknown;
      appRoot?: unknown;
    };
    if (
      typeof parsed.port !== 'number' ||
      !Number.isInteger(parsed.port) ||
      parsed.port < 1 ||
      parsed.port > 65535 ||
      typeof parsed.token !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(parsed.token) ||
      typeof parsed.appRoot !== 'string' ||
      path.resolve(parsed.appRoot) !== expectedAppRoot
    ) {
      return null;
    }
    return { port: String(parsed.port), token: parsed.token, required: false };
  } catch {
    return null;
  }
}

/** The native sync capability has no standalone fallback. In `pnpm dev`, when
 * Electron reuses an external dev server instead of spawning it, look up the
 * owner-only dev relay file for this checkout. */
export function createSyncNativeRequest(
  bridge: NativeBridge,
  readDevBridge: () => NativeBridge | null = () => null,
) {
  return async function syncNativeRequest(input: unknown, signal?: AbortSignal): Promise<boolean> {
    try {
      let target = bridge;
      if (!relayAvailable(target)) {
        const devBridge = !bridge.required ? readDevBridge() : null;
        if (!devBridge || !relayAvailable(devBridge)) return false;
        target = devBridge;
      }
      const reply = await relay(
        target,
        '/sync-native',
        JSON.stringify(input),
        AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10_000)]),
        10_000,
      );
      const value = await reply.json() as { ok?: boolean };
      return reply.ok && value.ok === true;
    } catch {
      return false;
    }
  };
}

export const syncNativeRequest = createSyncNativeRequest(
  nativeBridge,
  () => readDevelopmentSyncNativeBridge(),
);
