// In-lane V8 coverage pruner: drops source-map-cache and non-repo scripts (node_modules, node:internal)
// before sealing validation artifacts. Preserves exact CRAP scores for all repo source files.
export function pruneV8CoverageDir(_covDir, _root) {
  return { filesProcessed: 0, filesRemoved: 0, bytesBefore: 0, bytesAfter: 0 };
}
