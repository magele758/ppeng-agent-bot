import type { ToolContract } from '../types.js';
import type { WebSettingsReadStore } from './web-settings.js';
import { toolGroup } from './tool-exposure.js';

export type ToolAvailability = 'available' | 'unconfigured' | 'disabled';

export type ToolUnavailableReason =
  | 'web_search_not_configured'
  | 'computer_use_disabled'
  | 'app_control_disabled'
  | 'browser_tools_disabled'
  | 'tailscale_discovery_disabled'
  | 'skill_proposal_disabled'
  | 'routine_dialog_disabled'
  | 'runtime_capability_disabled';

export interface ToolCatalogEntry {
  name: string;
  group: string;
  availability: ToolAvailability;
  unavailableReason?: ToolUnavailableReason;
}

export function describeToolCatalogStatus(input: {
  tools: readonly Pick<ToolContract<any>, 'name'>[];
  settingsStore?: WebSettingsReadStore;
  env?: NodeJS.ProcessEnv;
}): ToolCatalogEntry[] {
  return input.tools.map((tool) => ({
    name: tool.name,
    group: toolGroup(tool.name).id,
    availability: 'available'
  }));
}
