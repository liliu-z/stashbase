/**
 * Compatibility barrel for the Agent Panel contract and runtime registry.
 *
 * Pure contract types and validators live in `server/agent-contract-types.ts`;
 * live adapter registration, discovery, and WebSocket attachment live in
 * `server/agent-registry.ts`.
 */
export * from './agent-contract-types.ts';
export * from './agent-registry.ts';
