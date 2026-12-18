import type { ModelAdapter, ModelStreamChunk, ModelTurnInput } from '../types.js';
import { classifyModelError } from './error-class.js';

/** Return a transcribed copy of the turn, or undefined to keep the upstream error. */
export type OnAudioRejected = (
  input: ModelTurnInput,
  error: Error
) => ModelTurnInput | undefined | Promise<ModelTurnInput | undefined>;

export interface ImageCompatibilityOptions {
  onAudioRejected?: OnAudioRejected;
}

/** Only retry explicit image-capability rejections, never generic 400s or size limits. */
function rejectsImages(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /\b400\b/.test(error.message) && /at most 0 image\(s\)|(?:image|vision)(?: input)? (?:is |are )?not supported|does not support (?:image|vision)/i.test(error.message);
}

function textOnlyHistory(input: ModelTurnInput): ModelTurnInput | undefined {
  const lastUser = input.messages.findLastIndex(message => message.role === 'user');
  if (lastUser < 0) return undefined;
  // Images supplied or generated during the current request must not be silently lost.
  if (input.messages.slice(lastUser).some(message => message.parts.some(part => part.type === 'image'))) return undefined;
  let removed = false;
  const messages = input.messages.map(message => ({ ...message, parts: message.parts.map(part => {
    if (part.type !== 'image') return part;
    removed = true;
    return { type: 'text' as const, text: `[Historical image ${part.assetId} omitted: current model does not support image input.]` };
  }) }));
  return removed ? { ...input, messages } : undefined;
}

function rejectsAudio(error: unknown): error is Error {
  if (!(error instanceof Error) || !/\binput_audio\b/i.test(error.message)) return false;
  const { category, status } = classifyModelError(error);
  if (status !== undefined) return status === 400 && category === 'bad_request';
  return /^400\b/.test(error.message);
}

function isStreamOutput(chunk: ModelStreamChunk): boolean {
  return chunk.type !== 'model_retry' && chunk.type !== 'stream_reset';
}

async function compatibleRetry(
  error: unknown,
  input: ModelTurnInput,
  onAudioRejected: OnAudioRejected | undefined,
  emitted?: { any: boolean; output: boolean }
): Promise<ModelTurnInput> {
  if (input.signal?.aborted) throw error;
  if (rejectsImages(error)) {
    if (emitted?.any) throw error;
    const retry = textOnlyHistory(input);
    if (retry) return retry;
    throw Object.assign(new Error('MODEL_IMAGE_UNSUPPORTED: The selected model cannot process images. Select an image-capable model or send text only.', { cause: error }), { status: 400 });
  }
  if (onAudioRejected && !emitted?.output && rejectsAudio(error) && input.messages.some(message => message.parts.some(part => part.type === 'audio'))) {
    const retry = await onAudioRejected(input, error);
    if (retry && !input.signal?.aborted) return retry;
  }
  throw error;
}

export function withImageCompatibility(adapter: ModelAdapter, { onAudioRejected }: ImageCompatibilityOptions = {}): ModelAdapter {
  const wrapped: ModelAdapter = Object.create(adapter);
  wrapped.runTurn = async input => {
    try { return await adapter.runTurn(input); }
    catch (error) { return adapter.runTurn(await compatibleRetry(error, input, onAudioRejected)); }
  };
  if (adapter.runTurnStream) {
    const stream = adapter.runTurnStream.bind(adapter);
    wrapped.runTurnStream = async (input, emit) => {
      const emitted = { any: false, output: false };
      try {
        return await stream(input, chunk => {
          emitted.any = true;
          if (isStreamOutput(chunk)) emitted.output = true;
          emit(chunk);
        });
      } catch (error) {
        return stream(await compatibleRetry(error, input, onAudioRejected, emitted), emit);
      }
    };
  }
  return wrapped;
}
