import { extname } from 'node:path';
import type { AttachmentKind, IngestContentPart, PerAttachmentResult, ResolvedAttachment } from './types.js';
import type { AttachmentStatus } from './status.js';

export const INLINE_AFFORDANCE =
  '以上内容已完整内联在本段，请直接基于上文回答；无需再 read_file / list_files / search_files 或起沙箱查找原件。';

export function formatFileContentPrefix(fileName: string, sizeBytes: number, fileType: string): string {
  const size = sizeBytes < 1024 ? `${sizeBytes} B` : `${(sizeBytes / 1024).toFixed(1)} KB`;
  return (
    `【文件分析结果】\n文件名: ${fileName}\n类型: ${fileType}\n大小: ${size}\n---\n` +
    `以下内容为对上述文件的解析/分析结果，请结合文件名和类型理解：\n${INLINE_AFFORDANCE}\n\n`
  );
}

export function textFileTypeLabel(d: { kind: AttachmentKind; fileName: string }): string {
  const ext = extname(d.fileName).toLowerCase().slice(1) || 'txt';
  return `纯文本(.${ext})`;
}

export interface EmitResult extends PerAttachmentResult {
  statuses: AttachmentStatus[];
}

export function emit(d: ResolvedAttachment): EmitResult {
  return emitByRoute(d);
}

function emitResult(
  index: number,
  parts: IngestContentPart[],
  statuses: AttachmentStatus[],
  images = 0,
  fatalError?: Error
): EmitResult {
  return { index, parts, images, fatalError, statuses };
}

function emitUnsupported(d: ResolvedAttachment, route: Extract<ResolvedAttachment['route'], { mode: 'unsupported' }>): EmitResult {
  const { fileName, index, kind } = d;
  const reason = route.reason || '该文件无法自动提取内容';
  return emitResult(
    index,
    [{
      type: 'text',
      text:
        `【文件未能解析】\n文件名: ${fileName}\n` +
        `原因: ${reason}\n` +
        `---\n请据此如实告知用户：该文件未能读取到内容；如需处理，请用户说明意图或更换可解析的格式。`
    }],
    [{ fileName, index, state: 'failed', kind, reason: route.reason }]
  );
}

function emitWorkspaceText(fileName: string, relPath: string, text: string, truncated?: boolean): string {
  const truncatedNote =
    truncated === true
      ? `\n\n【注意：以上内容已截断，不是这份文件的全部】` +
        `\n后面还有内容没有展示。不要把已展示的部分当成整份文件下结论；` +
        `需要余下部分时读工作区原件 \`${relPath}\`。`
      : '';
  return (
    `【文件已就绪 · 已解析为文本】\n文件名: ${fileName}\n` +
    `原始文件同时保存在当前会话工作区: \`${relPath}\`\n` +
    `以下是从该文件中抽取的正文（表格按制表符分列、按行分行；` +
    `日期与数字为单元格存储值，未套用显示格式）：\n${INLINE_AFFORDANCE}\n\n` +
    `${text}${truncatedNote}`
  );
}

function emitWorkspace(d: ResolvedAttachment, route: Extract<ResolvedAttachment['route'], { mode: 'workspace' }>): EmitResult {
  const { fileName, index, kind } = d;
  if (route.text !== undefined) {
    return emitResult(
      index,
      [{ type: 'text', text: emitWorkspaceText(fileName, route.relPath, route.text, route.truncated) }],
      [{ fileName, index, state: 'ready', kind }]
    );
  }
  if (route.textUnavailable !== undefined) {
    return emitResult(
      index,
      [{
        type: 'text',
        text:
          `【文件已就绪 · 但没能解析出文本】\n文件名: ${fileName}\n` +
          `原始文件已保存到当前会话工作区，相对路径: \`${route.relPath}\`\n` +
          `原因: ${route.textUnavailable}\n` +
          `---\n请如实告诉用户这份文件的内容当前读不到，并把上面的原因转述给他；` +
          `不要猜测或编造它的内容，也不要说它是空文件。`
      }],
      [{ fileName, index, state: 'ready', kind }]
    );
  }
  const pdfNote = route.pdfPlaceholder
    ? `PDF 正文抽取尚未实现（attachment_status=ready，占位）。原件已保存，请如实告知用户当前读不到 PDF 正文，不要编造内容。`
    : `该类型无法直接提取为文本，请用对应能力处理（Excel / Word / PDF），或用文件工具读取工作区原件。`;
  return emitResult(
    index,
    [{
      type: 'text',
      text:
        `【文件已就绪 · 在工作区】\n文件名: ${fileName}\n` +
        `原始文件已保存到当前会话工作区，相对路径: \`${route.relPath}\`\n` +
        `${pdfNote}\n` +
        `若你手上没有可用于该类型的工具，请如实告知用户读不到，不要猜测或编造文件内容。`
    }],
    [{ fileName, index, state: 'ready', kind, reason: route.pdfPlaceholder ? 'pdf_placeholder' : undefined }]
  );
}

function emitWorkspaceFailed(
  d: ResolvedAttachment,
  route: Extract<ResolvedAttachment['route'], { mode: 'workspace-failed' }>
): EmitResult {
  const { fileName, index, kind } = d;
  return emitResult(
    index,
    [{
      type: 'text',
      text:
        `【文件未能进入工作区】\n文件名: ${fileName}\n` +
        `原因: ${route.reason}\n` +
        `---\n请如实告知用户暂时无法处理该文件，并请用户稍后重试。`
    }],
    [{ fileName, index, state: 'failed', kind, reason: route.reason }]
  );
}

function emitInline(d: ResolvedAttachment, route: Extract<ResolvedAttachment['route'], { mode: 'inline' }>): EmitResult {
  const { fileName, index, kind, encoding } = d;
  const prefix = formatFileContentPrefix(fileName, Buffer.byteLength(route.text, 'utf-8'), textFileTypeLabel(d));
  return emitResult(index, [{ type: 'text', text: prefix + route.text }], [{ fileName, index, state: 'ready', kind, encoding }]);
}

function emitArchiveFailed(
  d: ResolvedAttachment,
  route: Extract<ResolvedAttachment['route'], { mode: 'archive-failed' }>
): EmitResult {
  const { fileName, index, kind } = d;
  if (kind === 'rawtext') {
    const sizeBytes = Buffer.byteLength(d.decodedText ?? '', 'utf-8');
    const fatalError = new Error(`文件 ${fileName} 超过内联上限 (${sizeBytes} bytes) 且归档失败，请分段上传`);
    return emitResult(index, [], [{ fileName, index, state: 'failed', kind, reason: route.reason }], 0, fatalError);
  }
  return emitResult(index, [], [{ fileName, index, state: 'degraded', kind, reason: route.reason }]);
}

function emitMedia(d: ResolvedAttachment, route: Extract<ResolvedAttachment['route'], { mode: 'media' }>): EmitResult {
  const { fileName, index, kind } = d;
  const mediaLabel = kind === 'audio' ? '音频' : '视频';
  return emitResult(
    index,
    [{
      type: 'text',
      text:
        `【媒体已就绪】\n文件名: ${fileName}\n类型: ${kind}\n` +
        `原始文件已保存，相对路径: \`${route.relPath}\`\n` +
        `这是${mediaLabel}原件。不要按文本解析，也不要编造未提供的内容。`
    }],
    [{ fileName, index, state: 'ready', kind }]
  );
}

function emitSimpleRoute(d: ResolvedAttachment): EmitResult | undefined {
  const { fileName, index, kind, encoding, route } = d;
  if (route.mode === 'inline-image') {
    return emitResult(index, [{ type: 'image', imageAssetId: route.imageAssetId }], [{ fileName, index, state: 'ready', kind }], 1);
  }
  if (route.mode === 'archive') {
    return emitResult(index, [{ type: 'text', text: route.preview }], [{ fileName, index, state: 'ready', kind, encoding }]);
  }
  if (route.mode === 'skip') {
    return emitResult(index, [], [{ fileName, index, state: 'degraded', kind, reason: route.reason }]);
  }
  return undefined;
}

function emitRichRoute(d: ResolvedAttachment): EmitResult | undefined {
  const { route } = d;
  if (route.mode === 'unsupported') return emitUnsupported(d, route);
  if (route.mode === 'workspace') return emitWorkspace(d, route);
  if (route.mode === 'workspace-failed') return emitWorkspaceFailed(d, route);
  if (route.mode === 'inline') return emitInline(d, route);
  return undefined;
}

function emitByRoute(d: ResolvedAttachment): EmitResult {
  const { fileName, index, kind, route } = d;
  const simple = emitSimpleRoute(d) ?? emitRichRoute(d);
  if (simple) return simple;
  if (route.mode === 'archive-failed') return emitArchiveFailed(d, route);
  if (route.mode === 'media') return emitMedia(d, route);
  return emitResult(index, [], [{ fileName, index, state: 'degraded', kind, reason: '无可处理来源' }]);
}
