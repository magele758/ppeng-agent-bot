'use client';

import { MediaPartPlayer } from '@/components/MediaPartPlayer';
import { useI18n } from '@/lib/i18n';
import { TurnImageButton } from '../lite/lite-turn-media';
import { playablePart, playerSession, roomMediaViews, type RoomAttachmentMeta, type RoomMediaView } from './group-media';

export function GroupBubbleMedia({
  roomId,
  sessionId,
  attachmentIds,
  catalog,
}: {
  roomId: string;
  sessionId: string;
  attachmentIds?: readonly string[];
  catalog: ReadonlyMap<string, RoomAttachmentMeta>;
}) {
  const views = roomMediaViews(roomId, sessionId, attachmentIds, catalog);
  if (views.length === 0) return null;
  return (
    <div className="group-media-bubble" data-testid="group-media-bubble">
      {views.map((view) => (
        <GroupMediaCell key={view.id} view={view} roomId={roomId} sessionId={sessionId} />
      ))}
    </div>
  );
}

function GroupMediaCell({
  view,
  roomId,
  sessionId,
}: {
  view: RoomMediaView;
  roomId: string;
  sessionId: string;
}) {
  const part = playablePart(view);
  if (part) return <MediaPartPlayer sessionId={playerSession(sessionId, roomId)} roomId={roomId} part={part} />;
  if (view.kind === 'image') return <GroupImage view={view} />;
  return <GroupFileLink view={view} roomId={roomId} />;
}

function GroupImage({ view }: { view: RoomMediaView }) {
  const { t } = useI18n();
  return <TurnImageButton src={view.src} alt={view.name} label={t('media.room.lightboxView')} />;
}

function GroupFileLink({ view, roomId }: { view: RoomMediaView; roomId: string }) {
  return (
    <a className="group-media-file" href={view.src} data-attachment-id={view.id} data-room-id={roomId}>
      {view.name}
    </a>
  );
}
