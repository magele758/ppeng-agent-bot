/**
 * Top-level explicit skill invocation in the user's own words:「使用 bro」「用 bro 把上一句重说一遍」「/bro」.
 *
 * The invoked skill is authorized for the current turn only: its body rides beside the user turn and
 * load_skill skips the autonomous-invocation and strict-discovery gates. Bot scope and the allowlist
 * still apply, and quoted lines, sub-tasks and room broadcasts never authorize anything.
 */

import { lastUserQueryFromMessages } from '../session/context-compiler.js';
import type { TraceEvent } from '../stores/trace.js';
import type { SessionMessage, SessionRecord, SkillSpec } from '../types.js';
import { BOT_PRELOAD_SKILL_CHAR_CAP } from './bot-preload.js';
import { sessionBotId } from './bot-scope.js';
import { isSkillAllowed } from './skill-allowlist.js';
import { discloseSkillBody } from './skill-disclosure.js';

export interface ExplicitSkillRequest {
  /** Text right after the invocation verb or slash; expected to start with a skill key. */
  rest: string;
  /** The message has no other non-empty line, quoted or not. */
  single: boolean;
}

export interface ExplicitSkillInvocation {
  skill: SkillSpec;
  /** Nothing but the invocation itself, e.g.「使用 bro」or「/bro」. */
  pure: boolean;
}

export interface ExplicitSkillSource {
  skillsForSession(sessionId: string): Promise<SkillSpec[]>;
  getAllowedSkills?(sessionId: string): string[] | undefined;
}

export interface ExplicitSkillHost {
  emitTrace?(sessionId: string, event: Omit<TraceEvent, 'ts' | 'sessionId'>): void;
}

const QUOTE_LINE = /^[>＞]/;
const CJK_LEAD = /^(?:请|麻烦|帮我)?\s*(?:使用|调用|启用|加载|用)\s*(?:一下)?\s*(?:技能\s*[:：]?)?\s*/;
const EN_LEAD = /^(?:please\s+)?(?:use|invoke|load)\s+(?:the\s+)?(?:skill\s*[:：]?\s+)?/i;
const OPEN_QUOTE = /^[「『“"'`]/;
const CLOSE_QUOTE = /^[」』”"'`]/;
const KEY_CONTINUES = /^(?:[A-Za-z0-9_\-/]|\.[A-Za-z0-9])/;
const TRAILING_MARKER = /^\s*(?:技能|skill\b)/i;
const PURE_REST = /^[\s,，。.!！~～;；]*$/;

function invocationRest(line: string): string | undefined {
  if (line.startsWith('/')) return line.slice(1);
  const lead = CJK_LEAD.exec(line) ?? EN_LEAD.exec(line);
  return lead ? line.slice(lead[0].length).replace(OPEN_QUOTE, '') : undefined;
}

/** Cheap syntactic gate: the first unquoted line starts with an invocation verb or a slash. */
export function parseExplicitSkillRequest(text: string): ExplicitSkillRequest | undefined {
  const lines = String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const command = lines.find((line) => !QUOTE_LINE.test(line));
  const rest = command === undefined ? undefined : invocationRest(command);
  return rest ? { rest, single: lines.length === 1 } : undefined;
}

function matchedKeyLength(rest: string, key: string): number {
  if (!key || rest.slice(0, key.length).toLowerCase() !== key.toLowerCase()) return 0;
  return KEY_CONTINUES.test(rest.slice(key.length)) ? 0 : key.length;
}

function skillKeyLength(rest: string, skill: SkillSpec): number {
  return Math.max(0, ...[skill.id, skill.name, ...(skill.aliases ?? [])].map((key) => matchedKeyLength(rest, key ?? '')));
}

function betterMatch(length: number, skill: SkillSpec, best: { length: number; skill?: SkillSpec }, botId?: string): boolean {
  if (length === 0 || length !== best.length) return length > best.length;
  return Boolean(botId) && skill.ownerBotId === botId && best.skill?.ownerBotId !== botId;
}

/** Longest skill key at the start of the request; ties prefer the session Bot's own skill. */
export function matchExplicitSkillInvocation(
  text: string,
  skills: readonly SkillSpec[],
  botId?: string
): ExplicitSkillInvocation | undefined {
  const request = parseExplicitSkillRequest(text);
  if (!request) return undefined;
  const best: { length: number; skill?: SkillSpec } = { length: 0 };
  for (const skill of skills) {
    const length = skillKeyLength(request.rest, skill);
    if (betterMatch(length, skill, best, botId)) Object.assign(best, { length, skill });
  }
  if (!best.skill) return undefined;
  const after = request.rest.slice(best.length).replace(CLOSE_QUOTE, '').replace(TRAILING_MARKER, '');
  return { skill: best.skill, pure: request.single && PURE_REST.test(after) };
}

function finalAssistantReply(message: SessionMessage): boolean {
  if (message.role !== 'assistant' || message.parts.some((part) => part.type === 'tool_call')) return false;
  return message.parts.some((part) => part.type === 'text' && part.text.trim() !== '' && part.text.trim() !== '…');
}

function syntheticUserObservation(text: string): boolean {
  return text.startsWith('[Tool observations:');
}

/** The latest human text until a final assistant reply answers it; a later run without a new message is another turn. */
export function pendingUserText(messages: readonly SessionMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === 'user') {
      const text = lastUserQueryFromMessages([message]);
      if (text && !syntheticUserObservation(text)) return text;
      continue;
    }
    if (finalAssistantReply(message)) return '';
  }
  return '';
}

/** Only a Bot's own conversation: no sub-task, goal worker, Bot task worker or room broadcast. */
export function explicitInvocationEligible(session: SessionRecord | undefined): session is SessionRecord {
  if (!session || !sessionBotId(session.metadata) || session.parentSessionId || session.mode === 'subagent') return false;
  const meta = session.metadata;
  return meta.botGoalWorker !== true && !meta.botWorkTaskId && typeof meta.roomId !== 'string';
}

export async function resolveExplicitSkillInvocation(
  source: ExplicitSkillSource,
  session: SessionRecord | undefined,
  text: string
): Promise<ExplicitSkillInvocation | undefined> {
  if (!explicitInvocationEligible(session) || !parseExplicitSkillRequest(text)) return undefined;
  const allowed = source.getAllowedSkills?.(session.id);
  const skills = (await source.skillsForSession(session.id)).filter((skill) => isSkillAllowed(skill, allowed));
  return matchExplicitSkillInvocation(text, skills, sessionBotId(session.metadata));
}

function renderExplicitSkillAppendix(skill: SkillSpec, body: string): string {
  return [
    '[explicit-skill]',
    'The user explicitly invoked this skill for this turn. Follow its guidance for this request. When the skill declares a tool policy or a tool requires skill activation, call load_skill with this exact ID; that load is authorized for this turn.',
    `### ${skill.name} (${skill.id})\n${body}`
  ].join('\n\n');
}

/** Body for this turn's invoked skill; empty when nothing is invoked or it is already loaded by default. */
export function explicitSkillAppendix(
  host: ExplicitSkillHost,
  session: SessionRecord,
  invocation: ExplicitSkillInvocation | undefined,
  loadedIds: readonly string[] = []
): string {
  const skill = invocation?.skill;
  if (!skill?.content || loadedIds.includes(skill.id)) return '';
  const { disclosed, truncated } = discloseSkillBody(skill.content, { maxChars: BOT_PRELOAD_SKILL_CHAR_CAP });
  if (!disclosed) return '';
  host.emitTrace?.(session.id, {
    kind: 'skill_load',
    payload: {
      name: skill.name,
      skillId: skill.id,
      skillName: skill.name,
      explicitInvocation: true,
      reason: 'explicit_invocation',
      truncated,
      charCount: disclosed.length
    }
  });
  return renderExplicitSkillAppendix(skill, disclosed);
}
