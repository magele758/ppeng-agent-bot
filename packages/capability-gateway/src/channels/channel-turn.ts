/**
 * Channel turn adapter (L6 IM / webhook) — normalize inbound messages →
 * agent turn → outbound reply. Not the L3 session turn kernel.
 */

export type ChannelInboundKind = 'message' | 'command' | 'callback';

export interface ChannelInboundEnvelope {
  channelId: string;
  channelType: string;
  kind: ChannelInboundKind;
  /** Stable conversation / thread key */
  conversationKey: string;
  senderId?: string;
  text: string;
  /** Email / claimed-inbox message-id for reply threading (r5-25). */
  messageId?: string;
  /** Original subject of the inbound message (r5-25 replyToSubject). */
  subject?: string;
  /** Optional In-Reply-To from inbound webhook (r5-26 persist). */
  inReplyTo?: string;
  /** Optional References chain from inbound webhook (r5-26 persist + draft chain). */
  references?: string;
  raw?: unknown;
}

export interface ChannelOutboundEnvelope {
  channelId: string;
  conversationKey: string;
  text: string;
  metadata?: Record<string, unknown>;
}

export interface ChannelTurnResult {
  reply?: ChannelOutboundEnvelope;
  sessionId?: string;
  error?: string;
}

export interface ChannelTurnKernelDeps {
  /** Run one user message against an agent; returns assistant text */
  runAgentTurn: (input: {
    agentId: string;
    conversationKey: string;
    text: string;
    channelId: string;
  }) => Promise<{ sessionId: string; assistantText: string }>;
  defaultAgentId?: string;
  /** Optional allowlist of sender ids */
  allowedSenders?: Set<string>;
}

/**
 * Process one inbound envelope. Blocks empty text and disallowed senders.
 */
export async function processChannelTurn(
  inbound: ChannelInboundEnvelope,
  deps: ChannelTurnKernelDeps
): Promise<ChannelTurnResult> {
  const text = inbound.text.trim();
  if (!text) {
    return { error: 'empty_message' };
  }
  if (deps.allowedSenders && (!inbound.senderId || !deps.allowedSenders.has(inbound.senderId))) {
    return { error: 'sender_not_allowed' };
  }

  // Slash commands that must not start a model turn
  if (text === '/ping') {
    return {
      reply: {
        channelId: inbound.channelId,
        conversationKey: inbound.conversationKey,
        text: 'pong'
      }
    };
  }

  const agentId = deps.defaultAgentId ?? 'general';
  try {
    const { sessionId, assistantText } = await deps.runAgentTurn({
      agentId,
      conversationKey: inbound.conversationKey,
      text,
      channelId: inbound.channelId
    });
    return {
      sessionId,
      reply: {
        channelId: inbound.channelId,
        conversationKey: inbound.conversationKey,
        text: assistantText || '(no reply)',
        metadata: { sessionId }
      }
    };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function extractWebhookThreadingFields(
  body: Record<string, unknown>
): Pick<ChannelInboundEnvelope, 'messageId' | 'subject' | 'inReplyTo' | 'references'> {
  const fields: Pick<ChannelInboundEnvelope, 'messageId' | 'subject' | 'inReplyTo' | 'references'> = {};
  const messageId = trimmedString(body.messageId) ?? trimmedString(body.message_id);
  if (messageId) fields.messageId = messageId;
  if (typeof body.subject === 'string') fields.subject = body.subject;
  const inReplyTo = trimmedString(body.inReplyTo) ?? trimmedString(body.in_reply_to);
  if (inReplyTo) fields.inReplyTo = inReplyTo;
  const references = trimmedString(body.references);
  if (references) fields.references = references;
  return fields;
}

/** Parse a generic webhook JSON body into an inbound envelope (Telegram-ish / custom). */
export function parseGenericWebhookInbound(
  channelId: string,
  channelType: string,
  body: Record<string, unknown>
): ChannelInboundEnvelope | undefined {
  // Telegram Update
  const message = (body.message ?? body.edited_message) as
    | { text?: string; chat?: { id?: number | string }; from?: { id?: number | string } }
    | undefined;
  const threading = extractWebhookThreadingFields(body);

  if (message?.text && message.chat?.id != null) {
    return {
      channelId,
      channelType,
      kind: 'message',
      conversationKey: String(message.chat.id),
      senderId: message.from?.id != null ? String(message.from.id) : undefined,
      text: message.text,
      ...threading,
      raw: body
    };
  }

  // Generic { text, conversationKey?, senderId?, messageId?, subject?, inReplyTo?, references? }
  if (typeof body.text === 'string') {
    return {
      channelId,
      channelType,
      kind: 'message',
      conversationKey: String(body.conversationKey ?? body.chatId ?? body.senderId ?? 'default'),
      senderId: body.senderId != null ? String(body.senderId) : undefined,
      text: body.text,
      ...threading,
      raw: body
    };
  }

  return undefined;
}
