/**
 * Single shell approval gate for bash, bg_run, and work_evidence.
 * Command risk is bashCommandNeedsApproval. Dropping the OS sandbox is
 * shellCallNeedsDirectApproval. The other two tools must not keep a shorter list.
 */
import { bashCommandNeedsApproval } from '../tools/bash-command-policy.js';
import {
  shellCallNeedsDirectApproval,
  type ShellIsolationAvailability
} from './model-isolation.js';

export { bashCommandNeedsApproval };

export interface ShellApprovalArgs {
  command?: unknown;
  verify_command?: unknown;
  isolation?: unknown;
  machineId?: unknown;
}

function commandOf(toolName: string, args: ShellApprovalArgs): string {
  const raw = toolName === 'work_evidence' ? args.verify_command : args.command;
  return typeof raw === 'string' ? raw : '';
}

export function shellArgsNeedApproval(
  toolName: string,
  args: ShellApprovalArgs,
  availability: ShellIsolationAvailability
): boolean {
  if (toolName === 'bash' && Boolean(args.machineId)) return true;
  return shellCallNeedsDirectApproval(args.isolation, availability) || bashCommandNeedsApproval(commandOf(toolName, args));
}
