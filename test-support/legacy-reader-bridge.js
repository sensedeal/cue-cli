import { register } from 'node:module';

const reader = new URL('../bin/reader.js?legacy-bridge', import.meta.url).href;
const bridge = new URL('../bin/reader-bridge.js?legacy-bridge', import.meta.url).href;
const bridgeArguments = '@cueai/omni-reader-mcp/dist/cli/arguments.js';
let registered = false;

export async function loadReaderWithLegacyBridge() {
  if (!registered) {
    register(import.meta.url);
    registered = true;
  }
  return (await import(reader)).runReader;
}

export function resolve(specifier, context, nextResolve) {
  // Scope the replacement to this instance of Reader and its Bridge wrapper.
  if (context.parentURL === reader && specifier === './reader-bridge.js') return nextResolve(bridge, context);
  if (context.parentURL === bridge && specifier === bridgeArguments) return { url: import.meta.url, shortCircuit: true };
  return nextResolve(specifier, context);
}

export function parseCliArguments([command]) {
  // Bridge 1.9.0 rejects cue-local for both digest-bound parsing and scoped recovery.
  throw new Error('Unsupported legacy Bridge command: ' + command);
}
