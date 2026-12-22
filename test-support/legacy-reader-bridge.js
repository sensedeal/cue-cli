import { register } from 'node:module';

const reader = new URL('../bin/reader.js?legacy-bridge', import.meta.url).href;
const bridge = new URL('../bin/reader-bridge.js?legacy-bridge', import.meta.url).href;
const bridgeArguments = '@cueai/omni-reader-mcp/dist/cli/arguments.js';
const deviceReader = new URL('../bin/reader.js?device-only', import.meta.url).href;
const deviceBridge = new URL('../bin/reader-bridge.js?device-only', import.meta.url).href;
const keyBridge = new URL('../bin/reader-bridge.js?api-key-supported', import.meta.url).href;
const control = '@cueai/omni-reader-mcp/dist/cue-reader-control.js';
let registered = false;

function registerFixture() {
  if (!registered) {
    register(import.meta.url);
    registered = true;
  }
}

export async function loadReaderWithLegacyBridge() {
  registerFixture();
  return (await import(reader)).runReader;
}

export async function loadReaderWithDeviceOnlyBridge() {
  registerFixture();
  return (await import(deviceReader)).runReader;
}

export async function loadBridgeWithOrdinaryKeySupport(supported) {
  registerFixture();
  return import(supported ? keyBridge : deviceBridge);
}

export function resolve(specifier, context, nextResolve) {
  // Scope the replacement to this instance of Reader and its Bridge wrapper.
  if (context.parentURL === reader && specifier === './reader-bridge.js') return nextResolve(bridge, context);
  if (context.parentURL === bridge && specifier === bridgeArguments) return { url: import.meta.url, shortCircuit: true };
  if (context.parentURL === deviceReader && specifier === './reader-bridge.js') return nextResolve(deviceBridge, context);
  if (context.parentURL === deviceBridge && [control, '@cueai/omni-reader-mcp/dist/path-security.js'].includes(specifier)) return { url: 'data:text/javascript,export {}', shortCircuit: true };
  if (context.parentURL === keyBridge && specifier === control) return { url: import.meta.url, shortCircuit: true };
  return nextResolve(specifier, context);
}

export function parseCliArguments([command]) {
  // Bridge 1.9.0 rejects cue-local for both digest-bound parsing and scoped recovery.
  throw new Error('Unsupported legacy Bridge command: ' + command);
}

export const CUE_LOCAL_API_KEY_SUPPORTED = true;
