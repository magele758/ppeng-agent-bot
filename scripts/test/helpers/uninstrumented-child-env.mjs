/**
 * Preserve the supplied environment and disable V8 coverage for the fixture child.
 * Node.js forwards the parent's coverage setting when the key is absent, so
 * deleting it from the child environment still enables coverage.
 */
export function withoutChildV8Coverage(env) {
  return { ...env, NODE_V8_COVERAGE: '' };
}
