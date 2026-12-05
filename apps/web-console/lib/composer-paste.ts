/** Pure helpers for pasting files/images from the clipboard into the chat composer. */

export interface PastedItemLike {
  kind: string;
  getAsFile(): File | null;
}

export interface PastedDataLike {
  files?: ArrayLike<File> | null;
  items?: ArrayLike<PastedItemLike> | null;
}

function isFileItem(item: PastedItemLike): boolean {
  return item.kind === 'file';
}

function itemFile(item: PastedItemLike): File | null {
  return item.getAsFile();
}

function isFile(file: File | null): file is File {
  return file !== null;
}

/** Files carried by a paste event (`files` first, `items` as fallback). Plain-text pastes yield []. */
export function pastedComposerFiles(data: PastedDataLike | null | undefined): File[] {
  const files = Array.from(data?.files ?? []);
  if (files.length) return files;
  return Array.from(data?.items ?? []).filter(isFileItem).map(itemFile).filter(isFile);
}

/** Forward pasted files to the uploader; text-only pastes never trigger an upload. */
export function forwardPastedFiles(
  data: PastedDataLike | null | undefined,
  upload: (files: File[]) => unknown
): void {
  const files = pastedComposerFiles(data);
  if (files.length) void upload(files);
}
