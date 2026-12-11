/**
 * API view types shared with the daemon via @ppeng/api-types.
 *
 * These are type-only re-exports. Local aliases preserve backward compatibility
 * with existing component imports.
 */
export type {
  ApiMessagePart as MessagePart,
  ApiChatMessage as ChatMessage,
  ApiSessionSummary as SessionSummary,
  ApiAgentInfo as AgentInfo,
  ApiBotInfo as BotInfo,
  ApiTaskSummary as TaskSummary,
  ApiApprovalItem as ApprovalItem,
  ApiMailItem as MailItem,
} from '@ppeng/api-types';
