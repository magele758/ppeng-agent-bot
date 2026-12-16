import type {
  ApprovalItem,
  BotInfo,
  ChatMessage,
  MessagePart,
  SessionSummary,
} from '@/lib/types';
import type { ModelPickerOption, ModelProvidersResponse, ModelRef } from '@/lib/model-providers';
import type { A2uiMessage } from '@/components/a2ui/types';
import type { ThemePreference } from '@/lib/theme';
import type { Locale } from '@/lib/i18n';

/** Date bucket for grouping sessions in the Lite sidebar. */
export type LiteDateGroupKey = 'today' | 'week' | 'earlier';

export interface LiteSessionGroup {
  key: LiteDateGroupKey;
  sessions: SessionSummary[];
}

/** Local pending image draft queued in the composer before upload/send. */
export interface LitePendingImage {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
  dataBase64: string;
  sizeBytes: number;
}

/** Tool call + matched result pair derived from conversation messages. */
export interface LiteToolInvocation {
  toolCallId: string;
  name: string;
  input: Record<string, unknown>;
  resultContent?: string;
  ok?: boolean;
  pending: boolean;
}

/** Live SSE segment rendered while an assistant turn is streaming. */
export type LiteStreamSegment =
  | { kind: 'text'; id: string; raw: string; html: string }
  | { kind: 'reasoning'; id: string; text: string }
  | { kind: 'tool'; id: string; toolCallId: string; name: string; args: string }
  | { kind: 'a2ui'; id: string; surfaceId: string; catalogId: string; envelopes: A2uiMessage[] };

/** Live turn streaming state owned by a single session (or UNBOUND_LIVE_TURN). */
export interface LiteLiveStreamState {
  generation: number;
  ownerSessionId: string | null;
  streaming: boolean;
  waiting: boolean;
  segments: LiteStreamSegment[];
  error: string | null;
}

/** Optimistic user bubble rendered immediately upon send. */
export interface LiteOptimisticUser {
  sessionId: string;
  text: string;
  imagePreviews: Array<{ id: string; dataUrl: string; name: string }>;
}

/** Structured display parts extracted from a persisted ChatMessage. */
export interface LiteMessageView {
  id: string;
  role: ChatMessage['role'];
  createdAt?: string;
  text: string;
  reasoning: string[];
  images: Array<{ assetId: string; alt?: string; mimeType?: string }>;
  tools: LiteToolInvocation[];
  a2uiEnvelopes: A2uiMessage[];
  hasVisibleContent: boolean;
}

/** Model catalog summary shared with the full console. */
export interface LiteModelCatalogState {
  loaded: boolean;
  needsSetup: boolean;
  options: ModelPickerOption[];
  effectiveRef: ModelRef | null;
  selectedRef: ModelRef | null;
  raw: ModelProvidersResponse | null;
}

/** Payload emitted by LiteComposer on submit. */
export interface LiteSubmitPayload {
  text: string;
  images: LitePendingImage[];
}

/** Starter prompt item on the calm welcome screen. */
export interface LiteStarterPrompt {
  id: string;
  title: string;
  prompt: string;
}

/** Navigation targets pointing between the Minimalist default home and the Full console. */
export const LITE_FULL_CONSOLE_LINKS = {
  home: '/full',
  full: '/full',
  lite: '/',
  settings: '/full#/settings',
  models: '/full#/settings/models',
  bots: '/full#/agents/bots',
} as const;

/** Normalized SSE payload shape emitted by /api/chat/stream & /api/sessions/:id/stream. */
export interface LiteSsePayload {
  type?: string;
  text?: string;
  toolCallId?: string;
  name?: string;
  argumentsFragment?: string;
  surfaceId?: string;
  envelope?: A2uiMessage;
  error?: string;
  message?: string;
  session?: { id?: string; title?: string };
  sessionId?: string;
}

/** Public props bundle returned by useLiteWorkspace for LiteWorkspace UI. */
export interface LiteWorkspaceController {
  sessions: SessionSummary[];
  bots: BotInfo[];
  selectedSessionId: string | null;
  activeSession: SessionSummary | null;
  activeBot: BotInfo | null;
  messages: ChatMessage[];
  loadedSessionId: string | null;
  hasMoreMessages: boolean;
  loadingMore: boolean;
  loadingTranscript: boolean;
  pendingApprovals: ApprovalItem[];
  modelState: LiteModelCatalogState;
  liveStream: LiteLiveStreamState;
  optimisticUser: LiteOptimisticUser | null;
  searchQuery: string;
  sidebarOpen: boolean;
  mobileDrawerOpen: boolean;
  statusBanner: string | null;
  themePref: ThemePreference;
  locale: Locale;
  isBusy: boolean;
  setSearchQuery: (q: string) => void;
  toggleSidebar: () => void;
  setMobileDrawerOpen: (open: boolean) => void;
  startNewChat: () => void;
  selectSession: (sessionId: string) => Promise<void>;
  openBot: (botId: string) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  loadOlderMessages: () => Promise<void>;
  sendPrompt: (payload: LiteSubmitPayload) => Promise<void>;
  stopGeneration: () => Promise<void>;
  retryLastPrompt: (text: string) => Promise<void>;
  selectModel: (ref: ModelRef) => Promise<void>;
  decideApproval: (approvalId: string, decision: 'approve' | 'reject') => Promise<void>;
  setThemePref: (pref: ThemePreference) => void;
  setLocale: (locale: Locale) => void;
  dismissBanner: () => void;
}

export type LiteMessagePart = MessagePart;
