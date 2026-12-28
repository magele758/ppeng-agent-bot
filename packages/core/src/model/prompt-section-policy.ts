/**
 * Decides which tool-specific prompt sections apply to a turn, from the tools
 * the model can actually call. Pure: same tool set in, same answer out.
 */

export interface PromptToolVisibility {
  /** False only when the caller supplied no tool list at all. */
  restricted: boolean;
  /** Order-independent tool set fingerprint: `all`, `none`, or sorted names joined by commas. */
  toolDigest: string;
  includeBotsAndRooms: boolean;
  includeVision: boolean;
  includeHarnessSpec: boolean;
  includeMemory: boolean;
}

const BOTS_AND_ROOMS_TOOLS = [
  'create_bot',
  'create_room',
  'bot_create',
  'bot_update',
  'bot_room_create',
  'bot_room_update',
  'lab_settings_update',
] as const;
const VISION_TOOLS = ['vision_analyze'] as const;
const HARNESS_SPEC_TOOLS = ['harness_write_spec'] as const;
const MEMORY_TOOLS = ['memory_set', 'memory_get', 'memory_search', 'memory_delete'] as const;

/**
 * `visibleTools` wins over `allowedTools`. An empty array is a real restriction
 * (no tools), not a missing one.
 */
export function resolvePromptToolVisibility(input: {
  visibleTools?: readonly string[];
  allowedTools?: readonly string[];
}): PromptToolVisibility {
  const source = input.visibleTools ?? input.allowedTools;
  if (!source) {
    return {
      restricted: false,
      toolDigest: 'all',
      includeBotsAndRooms: true,
      includeVision: true,
      includeHarnessSpec: true,
      includeMemory: true,
    };
  }
  const tools = new Set(source.map((name) => name.trim()).filter(Boolean));
  const hasAny = (names: readonly string[]) => names.some((name) => tools.has(name));
  return {
    restricted: true,
    toolDigest: [...tools].sort().join(',') || 'none',
    includeBotsAndRooms: hasAny(BOTS_AND_ROOMS_TOOLS),
    includeVision: hasAny(VISION_TOOLS),
    includeHarnessSpec: hasAny(HARNESS_SPEC_TOOLS),
    includeMemory: hasAny(MEMORY_TOOLS),
  };
}
