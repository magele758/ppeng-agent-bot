import type { ModelInputModality } from '@ppeng/api-types';
import { HybridModelRouterAdapter } from '@ppeng/agent-loop/model';
import type { ModelAdapter, ModelTurnInput } from '../types.js';

function hasUnsupportedMedia(input: ModelTurnInput, supported: ReadonlySet<ModelInputModality>): boolean {
  return input.messages.some(message => message.parts.some(part => {
    const modality = part.type;
    return (modality === 'image' || modality === 'audio' || modality === 'video') && !supported.has(modality);
  }));
}

export function createModalityAwareHybridRouter(
  textAdapter: ModelAdapter,
  vlAdapter: ModelAdapter,
  scope: 'last_user' | 'any',
  vlInputModalities: readonly ModelInputModality[]
): ModelAdapter {
  const supported = new Set(vlInputModalities);
  const hybrid = new HybridModelRouterAdapter(textAdapter, vlAdapter, scope);
  // The adapter receives the full history even when the trigger is limited to the last user message.
  return {
    name: hybrid.name,
    runTurn: input => hasUnsupportedMedia(input, supported) ? textAdapter.runTurn(input) : hybrid.runTurn(input),
    async runTurnStream(input, emit) {
      if (!hasUnsupportedMedia(input, supported)) return hybrid.runTurnStream(input, emit);
      if (textAdapter.runTurnStream) return textAdapter.runTurnStream(input, emit);
      const result = await textAdapter.runTurn(input);
      const first = result.assistantParts[0];
      if (first?.type === 'text') emit({ type: 'text_delta', text: first.text });
      emit({ type: 'done', stopReason: result.stopReason });
      return result;
    },
    summarizeMessages: hybrid.summarizeMessages.bind(hybrid),
    completeText: hybrid.completeText.bind(hybrid)
  };
}
