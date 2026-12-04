import { StringDecoder } from 'node:string_decoder';

export type XmlEvent =
  | { type: 'start'; name: string; attrs: Record<string, string> }
  | { type: 'end'; name: string }
  | { type: 'text'; text: string };

const MAX_MARKUP_CHARS = 64 * 1024;
const MAX_ENTITY_CHARS = 16;
const namedEntities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'"
};

function decodeEntities(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|#\d{1,7}|#x[\da-fA-F]{1,6});/g, (original, entity: string) => {
    if (!entity.startsWith('#')) return namedEntities[entity]!;
    const code = entity.startsWith('#x')
      ? Number.parseInt(entity.slice(2), 16)
      : Number.parseInt(entity.slice(1), 10);
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return original;
    return String.fromCodePoint(code);
  });
}

function localName(qualified: string): string {
  return qualified.slice(qualified.indexOf(':') + 1);
}

function tagEnd(value: string): number {
  let quote = '';
  for (let i = 1; i < value.length; i++) {
    const char = value[i];
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return i;
    }
  }
  return -1;
}

function* tagEvents(markup: string): Generator<XmlEvent> {
  const ending = /^\/\s*([^\s/>]+)/.exec(markup);
  if (ending) {
    yield { type: 'end', name: localName(ending[1]!) };
    return;
  }
  const opening = /^([^\s/>]+)/.exec(markup);
  if (!opening) return;
  const name = localName(opening[1]!);
  const attrs: Record<string, string> = Object.create(null);
  for (const match of markup.slice(opening[0].length).matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const key = match[1]!;
    if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
    // PPTX slide entries can have both an unqualified numeric id and the relationship id.
    const name = localName(key);
    if (key !== name || !(name in attrs)) {
      attrs[name] = decodeEntities(match[2] ?? match[3] ?? '');
    }
  }
  yield { type: 'start', name, attrs };
  if (markup.endsWith('/')) yield { type: 'end', name };
}

interface SpecialMarkup {
  opener: string;
  closer: string;
  emitText?: boolean;
}

const specialMarkup: SpecialMarkup[] = [
  { opener: '<!--', closer: '-->' },
  { opener: '<?', closer: '?>' },
  { opener: '<![CDATA[', closer: ']]>', emitText: true }
];

class XmlTokenizer {
  private pending = '';
  private special?: SpecialMarkup;

  *consume(decoded: string, eof = false): Generator<XmlEvent> {
    this.pending += decoded;
    while (this.pending) {
      if (this.special) {
        const keepGoing = yield* this.consumeSpecial();
        if (!keepGoing) return;
        continue;
      }
      const nextTag = this.pending.indexOf('<');
      if (nextTag !== 0) {
        if (!(yield* this.consumeTextBeforeTag(nextTag, eof))) return;
        continue;
      }
      if (!(yield* this.consumeTagAtStart())) return;
    }
  }

  private *emitSpecialSlice(emitText: boolean | undefined, count: number): Generator<XmlEvent> {
    if (emitText && count !== 0) {
      yield { type: 'text', text: this.pending.slice(0, count) };
    }
  }

  private *consumeSpecial(): Generator<XmlEvent, boolean> {
    const { closer, emitText } = this.special!;
    const end = this.pending.indexOf(closer);
    if (end >= 0) {
      yield* this.emitSpecialSlice(emitText, end);
      this.pending = this.pending.slice(end + closer.length);
      this.special = undefined;
      return true;
    }
    const safe = Math.max(0, this.pending.length - closer.length + 1);
    yield* this.emitSpecialSlice(emitText, safe);
    this.pending = this.pending.slice(safe);
    return false;
  }

  private *consumeTextBeforeTag(nextTag: number, eof: boolean): Generator<XmlEvent, boolean> {
    const chars = nextTag === -1 ? this.completeTextChars(eof) : nextTag;
    if (chars) yield { type: 'text', text: decodeEntities(this.pending.slice(0, chars)) };
    this.pending = this.pending.slice(chars);
    return nextTag !== -1;
  }

  private *consumeTagAtStart(): Generator<XmlEvent, boolean> {
    const special = specialMarkup.find(({ opener }) => this.pending.startsWith(opener));
    if (special) {
      this.pending = this.pending.slice(special.opener.length);
      this.special = special;
      return true;
    }
    if (specialMarkup.some(({ opener }) => opener.startsWith(this.pending))) return false;
    return yield* this.consumeStandardTag();
  }

  private *consumeStandardTag(): Generator<XmlEvent, boolean> {
    if (this.pending.startsWith('<!')) throw new Error('Office XML 包含不支持的声明。');
    const end = tagEnd(this.pending);
    if (this.exceedsMarkupLimit(end)) {
      throw new Error('Office XML 标签超过可读取范围。');
    }
    if (end === -1) return false;
    yield* tagEvents(this.pending.slice(1, end));
    this.pending = this.pending.slice(end + 1);
    return true;
  }

  private exceedsMarkupLimit(end: number): boolean {
    if (end > MAX_MARKUP_CHARS) return true;
    return end === -1 && this.pending.length > MAX_MARKUP_CHARS;
  }

  private completeTextChars(eof: boolean): number {
    if (eof) return this.pending.length;
    const amp = this.pending.lastIndexOf('&');
    const unfinishedEntity = amp >= 0
      && this.pending.length - amp <= MAX_ENTITY_CHARS
      && this.pending.indexOf(';', amp) < 0;
    return unfinishedEntity ? amp : this.pending.length;
  }
}

/** Incomplete trailing markup is normal when a caller reaches its byte budget. */
export async function* xmlEvents(chunks: AsyncIterable<Buffer>): AsyncGenerator<XmlEvent> {
  const decoder = new StringDecoder('utf-8');
  const tokenizer = new XmlTokenizer();
  for await (const chunk of chunks) yield* tokenizer.consume(decoder.write(chunk));
  yield* tokenizer.consume(decoder.end(), true);
}
