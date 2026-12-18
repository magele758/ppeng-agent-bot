import { chatImageSrc } from '../../lib/chat-images.ts';
import type { LiteMessageView, LiteOptimisticClip, LiteOptimisticUser } from '../../lib/lite/types.ts';

export interface LiteTurnImage {
  key: string;
  src: string;
  alt: string;
}

export function persistedTurnImages(
  sessionId: string,
  images: LiteMessageView['images'],
  altFallback: string,
): LiteTurnImage[] {
  return images.map((image, index) => persistedTurnImage(sessionId, image, index, altFallback));
}

export function optimisticTurnImages(
  images: LiteOptimisticUser['imagePreviews'],
  altFallback: string,
): LiteTurnImage[] {
  return images.map((image) => optimisticTurnImage(image, altFallback));
}

export function optimisticClipItems(user: LiteOptimisticUser): LiteOptimisticClip[] {
  return user.mediaPreviews ?? [];
}

function persistedTurnImage(
  sessionId: string,
  image: LiteMessageView['images'][number],
  index: number,
  altFallback: string,
): LiteTurnImage {
  return {
    key: imageKey(image.assetId, index),
    src: chatImageSrc(sessionId, image.assetId),
    alt: imageAlt(image.alt, altFallback),
  };
}

function optimisticTurnImage(
  image: LiteOptimisticUser['imagePreviews'][number],
  altFallback: string,
): LiteTurnImage {
  return {
    key: image.id,
    src: image.dataUrl,
    alt: imageAlt(image.name, altFallback),
  };
}

function imageKey(assetId: string, index: number): string {
  if (assetId) return assetId;
  return `image-${index}`;
}

function imageAlt(alt: string | undefined, fallback: string): string {
  const trimmed = trimmedAlt(alt);
  if (trimmed) return trimmed;
  return fallback;
}

function trimmedAlt(alt: string | undefined): string {
  if (!alt) return '';
  return alt.trim();
}
