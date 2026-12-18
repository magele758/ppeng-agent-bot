import {
  AuthorizationError,
  BotQueueCapacityError,
  NotFoundError,
  principalFromSession,
  resolveBotPrincipal,
  sameBotPrincipal,
  type BotRoomMessage,
  type BotRoomService,
  type RawAgentRuntime
} from '@ppeng/agent-core';
import { randomUUID } from 'node:crypto';
import type { RouteSpec, RouteContext } from '../routing.js';
import { json } from '../http-utils.js';
import { mediaEtag, mediaMime, resolveStateFile, serveLocalByteRange } from '../byte-range.js';
import { roomModelConfiguration } from './bot-room-models.js';

interface RoomMediaPart {
  type: 'audio' | 'video' | 'image';
  assetId: string;
  mimeType: string;
  fileName?: string;
  sizeBytes?: number;
}

function isPlayableKind(kind: string): kind is 'audio' | 'video' | 'image' {
  if (kind === 'audio' || kind === 'video') return true;
  return kind === 'image';
}

function mediaAssetId(row: { kind: string; id: string; imageAssetId?: string }): string | undefined {
  if (row.kind === 'image') return row.imageAssetId;
  return row.id;
}

function roomMime(row: { kind: string; mimeType?: string }): string {
  if (row.mimeType) return row.mimeType;
  if (row.kind === 'audio') return 'audio/mpeg';
  if (row.kind === 'video') return 'video/mp4';
  return 'image/png';
}

function roomMediaPart(row: {
  kind: string;
  id: string;
  imageAssetId?: string;
  mimeType?: string;
  fileName?: string;
  sizeBytes?: number;
}): RoomMediaPart | undefined {
  if (!isPlayableKind(row.kind)) return undefined;
  const assetId = mediaAssetId(row);
  if (!assetId) return undefined;
  return {
    type: row.kind,
    assetId,
    mimeType: roomMime(row),
    ...(row.fileName ? { fileName: row.fileName } : {}),
    ...(Number.isFinite(row.sizeBytes) ? { sizeBytes: row.sizeBytes } : {})
  };
}

function roomMediaParts(runtime: RawAgentRuntime, attachmentIds: readonly string[] | undefined): RoomMediaPart[] {
  const parts: RoomMediaPart[] = [];
  for (const id of attachmentIds ?? []) {
    const row = runtime.store.getAttachment(id);
    if (!row) continue;
    const part = roomMediaPart(row);
    if (part) parts.push(part);
  }
  return parts;
}

function rememberRoomMediaParts(runtime: RawAgentRuntime, message: BotRoomMessage): BotRoomMessage & { parts?: RoomMediaPart[] } {
  const parts = roomMediaParts(runtime, message.attachmentIds);
  return parts.length ? { ...message, parts } : message;
}

function withRoomMediaParts<T extends { messages: BotRoomMessage[] }>(runtime: RawAgentRuntime, page: T): T {
  return {
    ...page,
    messages: page.messages.map((message) => {
      const stored = message as BotRoomMessage & { parts?: RoomMediaPart[] };
      if (stored.parts?.length) return stored;
      const parts = roomMediaParts(runtime, message.attachmentIds);
      return parts.length ? { ...message, parts } : message;
    })
  };
}

function pageHasAttachment(messages: readonly BotRoomMessage[], attachmentId: string): boolean {
  return messages.some((message) => Boolean(message.attachmentIds?.includes(attachmentId)));
}

function nextRoomCursor(page: { hasMore?: boolean; messages: readonly BotRoomMessage[] }, prev?: number): number | undefined {
  if (!page.hasMore) return undefined;
  const oldest = page.messages[0]?.seq;
  return typeof oldest === 'number' && oldest !== prev ? oldest : undefined;
}

function roomMessageQuery(beforeSeq: number | undefined): { limit: number; beforeSeq?: number } {
  if (beforeSeq === undefined) return { limit: 200 };
  return { limit: 200, beforeSeq };
}

function cursorMovedBackward(previous: number | undefined, next: number | undefined): next is number {
  if (typeof next !== 'number') return false;
  if (typeof previous !== 'number') return true;
  return next < previous;
}

function attachmentLinkedToRoom(
  rooms: BotRoomService,
  owner: ReturnType<typeof resolveBotPrincipal>,
  roomId: string,
  attachmentId: string
): boolean {
  let beforeSeq: number | undefined;
  for (;;) {
    const page = rooms.messages(owner, roomId, roomMessageQuery(beforeSeq));
    if (pageHasAttachment(page.messages, attachmentId)) return true;
    const next = nextRoomCursor(page, beforeSeq);
    if (!cursorMovedBackward(beforeSeq, next)) return false;
    beforeSeq = next;
  }
}

function linkedRoomAttachment(
  runtime: RawAgentRuntime,
  rooms: BotRoomService,
  owner: ReturnType<typeof resolveBotPrincipal>,
  roomId: string,
  attachmentId: string
) {
  const attachment = runtime.store.getAttachment(attachmentId);
  const session = attachment && runtime.store.getSession(attachment.sessionId);
  if (!attachment || !session || !attachmentLinkedToRoom(rooms, owner, roomId, attachmentId)) return undefined;
  return { attachment, session };
}

function roomAttachmentFile(
  runtime: RawAgentRuntime,
  owner: ReturnType<typeof resolveBotPrincipal>,
  found: NonNullable<ReturnType<typeof linkedRoomAttachment>>
) {
  if (!sameBotPrincipal(owner, principalFromSession(runtime.store, found.session))) {
    throw new AuthorizationError('Forbidden: attachment is not accessible');
  }
  const absPath = resolveStateFile(runtime.stateDir, found.attachment.localRelPath);
  if (!absPath) throw new NotFoundError('Attachment', found.attachment.id);
  return {
    absPath,
    mimeType: mediaMime(found.attachment.mimeType),
    etag: mediaEtag(found.attachment.sha256, found.attachment.id)
  };
}

function openRoomAttachment(
  runtime: RawAgentRuntime,
  rooms: BotRoomService,
  owner: ReturnType<typeof resolveBotPrincipal>,
  roomId: string,
  attachmentId: string
) {
  rooms.get(owner, roomId);
  const found = linkedRoomAttachment(runtime, rooms, owner, roomId, attachmentId);
  if (!found) throw new NotFoundError('Attachment', attachmentId);
  return roomAttachmentFile(runtime, owner, found);
}

/** All operations enforce Room principal ownership, including administrator requests. */
export function botRoomsRoutes(runtime: RawAgentRuntime & { rooms: BotRoomService }): RouteSpec[] {
  const rooms=runtime.rooms;
  const principal=(ctx:RouteContext)=>resolveBotPrincipal(runtime.store,ctx.auth.user?{userId:ctx.auth.user.id,tenantId:ctx.auth.user.tenantId}:undefined);
  const body=async(ctx:RouteContext)=>await ctx.readBody() as Record<string,unknown>;
  const wake=()=>{void rooms.tick();};
  return [
    {method:'GET',pattern:'/api/bot-rooms',handler:ctx=>{json(ctx.response,200,{rooms:rooms.list(principal(ctx))});}},
    {method:'POST',pattern:'/api/bot-rooms',handler:async ctx=>{const input=await body(ctx);const room=rooms.create(principal(ctx),{title:typeof input.title==='string'?input.title:'',botIds:input.botIds as string[],hostBotId:input.hostBotId as string|undefined,maxBotTurns:input.maxBotTurns as number|undefined,maxToolCalls:input.maxToolCalls as number|undefined,maxCostUsd:input.maxCostUsd as number|undefined});json(ctx.response,201,{room});}},
    {method:'GET',pattern:'/api/bot-rooms/settings',handler:ctx=>{json(ctx.response,200,{settings:rooms.readSettings()});}},
    {method:'PATCH',pattern:'/api/bot-rooms/settings',handler:async ctx=>{const input=await body(ctx);json(ctx.response,200,{settings:rooms.writeSettings(input)});}},
    {method:'GET',pattern:'/api/bot-rooms/:id',handler:ctx=>{const owner=principal(ctx);const room=rooms.get(owner,ctx.requireParam('id'));json(ctx.response,200,{room,models:roomModelConfiguration(runtime,room,owner)});}},
    {method:'DELETE',pattern:'/api/bot-rooms/:id',handler:ctx=>{rooms.delete(principal(ctx),ctx.requireParam('id'));json(ctx.response,200,{deleted:true});}},
    {method:'PATCH',pattern:'/api/bot-rooms/:id',handler:async ctx=>{const input=await body(ctx);const room=rooms.patch(principal(ctx),ctx.requireParam('id'),input);json(ctx.response,200,{room});wake();}},
    {method:'POST',pattern:'/api/bot-rooms/:id/members',handler:async ctx=>{const input=await body(ctx);const owner=principal(ctx);const id=ctx.requireParam('id');if(typeof input.groupId==='string'&&input.groupId){json(ctx.response,200,rooms.addGroup(owner,id,input.groupId));return;}const room=rooms.addMember(owner,id,typeof input.botId==='string'?input.botId:'');json(ctx.response,200,{room});}},
    {method:'DELETE',pattern:'/api/bot-rooms/:id/members/:botId',handler:ctx=>{json(ctx.response,200,{room:rooms.removeMember(principal(ctx),ctx.requireParam('id'),ctx.requireParam('botId'))});}},
    {method:'GET',pattern:'/api/bot-rooms/:id/messages',handler:ctx=>{const limit=ctx.url.searchParams.get('limit');const beforeSeq=ctx.url.searchParams.get('beforeSeq');json(ctx.response,200,withRoomMediaParts(runtime,rooms.messages(principal(ctx),ctx.requireParam('id'),{...(limit?{limit:Number(limit)}:{}),...(beforeSeq?{beforeSeq:Number(beforeSeq)}:{})})));}},
    {method:'GET',pattern:'/api/bot-rooms/:id/attachments/:attachmentId',handler:ctx=>{
      const file=openRoomAttachment(runtime,rooms,principal(ctx),ctx.requireParam('id'),ctx.requireParam('attachmentId'));
      serveLocalByteRange(ctx.request,ctx.response,file);
    }},
    {method:'POST',pattern:'/api/bot-rooms/:id/messages',handler:async ctx=>{const input=await body(ctx);try{const owner=principal(ctx),roomId=ctx.requireParam('id'),text=typeof input.text==='string'?input.text:'';
 const requestKey=typeof input.idempotencyKey==='string'?input.idempotencyKey:randomUUID();
 const messageInput={text,mentions:input.mentions as string[]|undefined,attachmentIds:input.attachmentIds as string[]|undefined,contextSources:input.contextSources,idempotencyKey:requestKey,...(input.replyTo!==undefined?{replyTo:input.replyTo}:{})};
 if(text.trim().startsWith('/factory ')){
   // Room validation, durable human input and task acceptance commit together.
   // A rejected command cannot leave runnable work behind.
   const {result,task}=runtime.store.transaction(()=>{
     const result=rooms.sendHandled(owner,roomId,messageInput);
     const task=runtime.factory.fromRoom(owner,roomId,text,result.message.id);
     return {result,task};
   });
   if(task){runtime.factory.acknowledge(task,roomId+':'+result.message.id);void runtime.factory.tick().catch(()=>{});}
   json(ctx.response,202,{...result,message:rememberRoomMediaParts(runtime,result.message),task});return;
 }
 const result=rooms.sendHumanWork(owner,roomId,messageInput);
 json(ctx.response,202,{...result,message:rememberRoomMediaParts(runtime,result.message)});wake();}catch(error){if(error instanceof BotQueueCapacityError){json(ctx.response,429,{error:error.message,error_code:error.code,accepted:false,retryable:true,usage:error.usage,limits:error.limits});return;}throw error;}}},
    {method:'GET',pattern:'/api/bot-rooms/:id/turns',handler:ctx=>{json(ctx.response,200,{turns:rooms.turns(principal(ctx),ctx.requireParam('id'))});}},
    {method:'POST',pattern:'/api/bot-rooms/:id/stop',handler:ctx=>{json(ctx.response,200,{room:rooms.stop(principal(ctx),ctx.requireParam('id'))});}},
    {method:'POST',pattern:'/api/bot-rooms/:id/resume',handler:ctx=>{json(ctx.response,200,{room:rooms.resume(principal(ctx),ctx.requireParam('id'))});wake();}}
  ];
}
