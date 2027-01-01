/**
 * Applies a headerless V4A diff to the provided file content.
 * - mode "default": patch an existing file using V4A sections ("@@" + +/-/space lines).
 * - mode "create": create-file syntax that requires every line to start with "+".
 *
 * The function preserves trailing newlines from the original file and throws when
 * the diff cannot be applied cleanly, including when a repeated anchor gives
 * equally strong context matches at different positions.
 */
export function applyDiff(
  input: string,
  diff: string,
  mode: 'default' | 'create' = 'default',
): string {
  const diffLines = normalizeDiffLines(diff);

  if (mode === 'create') {
    return parseCreateDiff(diffLines);
  }

  const inputLines = indexLines(input);
  const { chunks } = parseUpdateDiff(diffLines, inputLines);
  return applyChunks(inputLines, chunks);
}

type MatchLines = {
  length: number;
  line: (index: number) => string;
};

type SourceLines = {
  length: number;
  lineEnding: '\n' | '\r\n';
  content: (index: number) => string;
  range: (start: number, end?: number) => string;
};

// Keep one compact offset per line instead of materializing each line as a string.
// A run of unchanged lines then needs only one slice, even for mixed line endings.
function indexLines(input: string): SourceLines {
  let length = 1;
  let crlfOnly = true;
  for (let i = input.indexOf('\n'); i !== -1; i = input.indexOf('\n', i + 1)) {
    length++;
    if (i === 0 || input[i - 1] !== '\r') crlfOnly = false;
  }
  const lineEnding = crlfOnly && length > 1 ? '\r\n' : '\n';
  const starts = new Uint32Array(length);
  for (let i = 1; i < length; i++) {
    starts[i] = input.indexOf('\n', starts[i - 1]) + 1;
  }

  function content(index: number) {
    // Match only the text before this line's separator, even in mixed files.
    if (index === length - 1) return input.slice(starts[index]);
    const lf = starts[index + 1] - 1;
    return input.slice(starts[index], input[lf - 1] === '\r' ? lf - 1 : lf);
  }

  function range(start: number, end = start + 1) {
    // Exclude the last separator. applyChunks adds it if another line follows.
    const stop =
      end === length ? input.length : starts[end] - lineEnding.length;
    return input.slice(starts[start], stop);
  }

  return { length, lineEnding, content, range };
}

type Chunk = { origIndex: number; delLines: string[]; insLines: string[] };

type ParserState = { lines: string[]; index: number; fuzz: number };

const END_PATCH = '*** End Patch';
const END_FILE = '*** End of File';
const NAMED_ANCHOR = '@@ ';
const END_SECTION_MARKERS = [
  END_PATCH,
  '*** Update File:',
  '*** Delete File:',
  '*** Add File:',
  END_FILE,
];

const SECTION_TERMINATORS = [
  END_PATCH,
  '*** Update File:',
  '*** Delete File:',
  '*** Add File:',
];

function normalizeDiffLines(diff: string): string[] {
  // Any CR left after splitting on LF or CRLF belongs to the line content.
  const lines = diff.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function isDone(state: ParserState, prefixes: string[]): boolean {
  if (state.index >= state.lines.length) return true;
  if (prefixes.some((p) => state.lines[state.index]?.startsWith(p)))
    return true;
  return false;
}

function readStr(state: ParserState, prefix: string): string {
  const current = state.lines[state.index];
  if (typeof current === 'string' && current.startsWith(prefix)) {
    state.index += 1;
    return current.slice(prefix.length);
  }
  return '';
}

function parseCreateDiff(lines: string[]): string {
  const parser: ParserState = {
    lines: [...lines, END_PATCH],
    index: 0,
    fuzz: 0,
  };
  const output: string[] = [];

  while (!isDone(parser, SECTION_TERMINATORS)) {
    const line = parser.lines[parser.index];
    parser.index += 1;
    if (!line.startsWith('+')) {
      throw new Error(`Invalid Add File Line: ${line}`);
    }
    output.push(line.slice(1));
  }

  return output.join('\n');
}

function parseUpdateDiff(
  lines: string[],
  inputLines: SourceLines,
): { chunks: Chunk[]; fuzz: number } {
  const parser: ParserState = {
    lines: [...lines, END_PATCH],
    index: 0,
    fuzz: 0,
  };
  // Ordinary mixed-file matches historically prefer LF lines. Only a lookup
  // requesting a literal CR needs to exclude each line's own separator.
  function createLookup(line: MatchLines['line']) {
    const source = { length: inputLines.length, line };
    return {
      source,
      eofSource:
        source.length > 1 && line(source.length - 1) === ''
          ? { length: source.length - 1, line }
          : source,
      findAnchor: createAnchorLookup(source, lines),
      contextEnds: new Map<number, Map<number, number>>(),
    };
  }
  const ordinary = createLookup(inputLines.range);
  let literal: ReturnType<typeof createLookup> | undefined;
  function lookupFor(literalCR: boolean) {
    if (literalCR && inputLines.lineEnding === '\n') {
      return (literal ??= createLookup(inputLines.content));
    }
    return ordinary;
  }
  const chunks: Chunk[] = [];
  let cursor = 0;

  while (!isDone(parser, END_SECTION_MARKERS)) {
    const { anchors, anchorCount } = readAnchors(parser);

    if (!(anchorCount > 0 || cursor === 0)) {
      throw new Error(`Invalid Line:\n${parser.lines[parser.index]}`);
    }

    const requireAnchorMatch = anchorCount > 1;
    let findAlternate: (() => number) | undefined;
    for (const [index, anchor] of anchors.entries()) {
      // Only another named anchor narrows the search and replaces the alternative.
      ({ cursor, findAlternate } = advanceCursorToAnchor(
        anchor,
        lookupFor(anchor.endsWith('\r')).findAnchor,
        cursor,
        parser,
        requireAnchorMatch,
        index > 0,
      ));
    }

    const { nextContext, sectionChunks, endIndex, eof } = readSection(
      parser.lines,
      parser.index,
    );
    const { source, eofSource, contextEnds } = lookupFor(
      nextContext.some((line) => line.endsWith('\r')),
    );
    const searchLines = eof ? eofSource : source;
    const { newIndex, fuzz, normalize } = findContext(
      searchLines,
      nextContext,
      cursor,
      eof,
    );

    if (newIndex === -1) {
      const nextContextText = nextContext.join('\n');
      if (eof) {
        throw new Error(`Invalid EOF Context ${cursor}:\n${nextContextText}`);
      }
      throw new Error(`Invalid Context ${cursor}:\n${nextContextText}`);
    }

    const alternateAnchor = normalize && findAlternate ? findAlternate() : -1;
    if (normalize && newIndex <= alternateAnchor) {
      // The later search is a subset of the primary search. Only a tie can
      // compete, and the fuzz score distinguishes EOF fallback from normal matches.
      let lastEnds = contextEnds.get(fuzz);
      if (!lastEnds) {
        lastEnds = indexContextEnds(searchLines, parser.lines, normalize);
        contextEnds.set(fuzz, lastEnds);
      }
      const lastEnd = lastEnds.get(parser.index)!;
      if (lastEnd - nextContext.length + 1 > alternateAnchor) {
        throw new Error(
          'Ambiguous anchor. Include enough context to identify a single match.',
        );
      }
    }

    parser.fuzz += fuzz;
    for (const ch of sectionChunks) {
      chunks.push({ ...ch, origIndex: ch.origIndex + newIndex });
    }

    cursor = newIndex + nextContext.length;
    parser.index = endIndex;
  }

  return { chunks, fuzz: parser.fuzz };
}

function readAnchors(parser: ParserState): {
  anchors: string[];
  anchorCount: number;
} {
  const anchors: string[] = [];
  let anchorCount = 0;

  while (true) {
    const startIndex = parser.index;
    const anchor = readStr(parser, NAMED_ANCHOR);
    let consumed = parser.index !== startIndex;

    if (!consumed && parser.lines[parser.index] === '@@') {
      parser.index += 1;
      consumed = true;
    }

    if (!consumed) break;
    anchorCount += 1;
    if (anchor.trim()) anchors.push(anchor);
  }

  return { anchors, anchorCount };
}

// Index only names requested by this diff, and scan only as far as needed.
function createAnchorLookup(inputLines: MatchLines, diffLines: string[]) {
  const exact = new Map<string, number[]>();
  const trimmed = new Map<string, number[]>();
  for (const line of diffLines) {
    if (!line.startsWith(NAMED_ANCHOR)) continue;
    const name = line.slice(NAMED_ANCHOR.length);
    const key = name.trim();
    if (!key) continue;
    exact.set(name, []);
    trimmed.set(key, []);
  }

  let scanned = 0;
  return (anchor: string, start: number, trim: boolean): number => {
    const positions = trim ? trimmed.get(anchor.trim())! : exact.get(anchor)!;
    // Find the first cached position at or after the requested offset.
    let low = 0;
    let high = positions.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (positions[mid] < start) low = mid + 1;
      else high = mid;
    }
    if (low < positions.length) return positions[low];

    while (scanned < inputLines.length) {
      const index = scanned++;
      const line = inputLines.line(index);
      exact.get(line)?.push(index);
      trimmed.get(line.trim())?.push(index);
      if (index >= start && positions.at(-1) === index) return index;
    }
    return -1;
  };
}

function advanceCursorToAnchor(
  anchor: string,
  findAnchor: ReturnType<typeof createAnchorLookup>,
  cursor: number,
  parser: ParserState,
  requireMatch = false,
  forceForwardSearch = false,
): { cursor: number; findAlternate?: () => number } {
  const start = forceForwardSearch ? cursor : 0;
  for (const trimmed of [false, true]) {
    const match = findAnchor(anchor, start, trimmed);
    if (match === -1) continue;
    if (match < cursor) {
      return {
        cursor,
        findAlternate: () => findAnchor(anchor, cursor, trimmed),
      };
    }
    if (trimmed) parser.fuzz += 1;
    return { cursor: match + 1 };
  }

  if (requireMatch) {
    throw new Error(`Invalid Anchor ${cursor}:\n${anchor}`);
  }

  return { cursor };
}

function sectionMode(line: string) {
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'delete';
  if (line === '' || line.startsWith(' ')) return 'keep';
  return undefined;
}

function readSection(
  lines: string[],
  startIndex: number,
): {
  nextContext: string[];
  sectionChunks: Chunk[];
  endIndex: number;
  eof: boolean;
} {
  const context: string[] = [];
  let delLines: string[] = [];
  let insLines: string[] = [];
  const sectionChunks: Chunk[] = [];
  let mode: 'keep' | 'add' | 'delete' = 'keep';
  let index = startIndex;
  const origIndex = index;

  while (index < lines.length) {
    const raw = lines[index];
    if (
      raw.startsWith('@@') ||
      raw.startsWith(END_PATCH) ||
      raw.startsWith('*** Update File:') ||
      raw.startsWith('*** Delete File:') ||
      raw.startsWith('*** Add File:') ||
      raw.startsWith(END_FILE)
    ) {
      break;
    }
    if (raw === '***') break;
    if (raw.startsWith('***')) {
      throw new Error(`Invalid Line: ${raw}`);
    }

    index += 1;
    const lastMode: 'keep' | 'add' | 'delete' = mode;
    const nextMode = sectionMode(raw);
    if (!nextMode) throw new Error(`Invalid Line: ${raw}`);
    mode = nextMode;
    const line = raw.slice(1);

    const switchingToContext = mode === 'keep' && lastMode !== mode;
    if (switchingToContext && (insLines.length || delLines.length)) {
      sectionChunks.push({
        origIndex: context.length - delLines.length,
        delLines,
        insLines,
      });
      delLines = [];
      insLines = [];
    }

    if (mode === 'delete') {
      delLines.push(line);
      context.push(line);
    } else if (mode === 'add') {
      insLines.push(line);
    } else {
      context.push(line);
    }
  }

  if (insLines.length || delLines.length) {
    sectionChunks.push({
      origIndex: context.length - delLines.length,
      delLines,
      insLines,
    });
    delLines = [];
    insLines = [];
  }

  if (index < lines.length && lines[index] === END_FILE) {
    index += 1;
    return { nextContext: context, sectionChunks, endIndex: index, eof: true };
  }

  if (index === origIndex) {
    throw new Error(`Nothing in this section - index=${index} ${lines[index]}`);
  }

  return { nextContext: context, sectionChunks, endIndex: index, eof: false };
}

type NormalizeLine = (line: string) => string;

type ContextMatch = {
  newIndex: number;
  fuzz: number;
  normalize?: NormalizeLine;
};

function findContext(
  lines: MatchLines,
  context: string[],
  start: number,
  eof: boolean,
): ContextMatch {
  if (eof) {
    const endStart = Math.max(0, lines.length - context.length);
    const endMatch = findContextCore(lines, context, endStart);
    // A match at EOF is independent of the anchor and cannot have a competitor.
    if (endMatch.newIndex !== -1) {
      return { newIndex: endMatch.newIndex, fuzz: endMatch.fuzz };
    }
    const fallback = findContextCore(
      lines,
      context,
      Math.min(start, lines.length),
    );
    return { ...fallback, fuzz: fallback.fuzz + 10000 };
  }
  return findContextCore(lines, context, start);
}

const contextStrengths: [number, NormalizeLine][] = [
  [0, (s) => s],
  [1, (s) => s.trimEnd()],
  [100, (s) => s.trim()],
];

function findContextCore(
  lines: MatchLines,
  context: string[],
  start: number,
): ContextMatch {
  if (!context.length) {
    return { newIndex: start, fuzz: 0 };
  }

  for (const [fuzz, normalize] of contextStrengths) {
    for (let i = start; i < lines.length; i += 1) {
      if (equalsSlice(lines, context, i, normalize))
        return { newIndex: i, fuzz, normalize };
    }
  }

  return { newIndex: -1, fuzz: 0 };
}

// Use Aho-Corasick to find the rightmost occurrence of each hunk context in
// one file scan per match strength. Only diff lines create nodes in the trie.
function indexContextEnds(
  lines: MatchLines,
  diff: string[],
  normalize: NormalizeLine,
) {
  type Node = {
    next: Map<string, Node>;
    suffix?: Node;
    lastEnd: number;
  };
  const root: Node = { next: new Map(), lastEnd: -1 };
  const contexts = new Map<number, Node>();
  let node = root;
  let sectionStart = 0;
  for (const [index, raw] of diff.entries()) {
    const mode = sectionMode(raw);
    // The parser appends END_PATCH, so even the final section has a delimiter.
    // Leave validation and error ordering to readSection.
    if (!mode) {
      if (node !== root) contexts.set(sectionStart, node);
      if (raw.startsWith(END_PATCH)) break;
      sectionStart = index + 1;
      node = root;
      continue;
    }
    if (mode === 'add') continue;
    const key = normalize(raw.slice(1));
    let child = node.next.get(key);
    if (!child) {
      child = { next: new Map(), lastEnd: -1 };
      node.next.set(key, child);
    }
    node = child;
  }

  function advance(state: Node, line: string): Node {
    while (state.suffix && !state.next.has(line)) state = state.suffix;
    return state.next.get(line) ?? root;
  }

  // Link each prefix to its longest proper suffix that is also a prefix.
  const queue = [root];
  for (const parent of queue) {
    for (const [line, child] of parent.next) {
      child.suffix = parent.suffix ? advance(parent.suffix, line) : root;
      queue.push(child);
    }
  }

  node = root;
  for (let i = 0; i < lines.length; i++) {
    node = advance(node, normalize(lines.line(i)));
    node.lastEnd = i;
  }
  // A longer match also matches its suffixes. Propagate once per node.
  for (let i = queue.length - 1; i > 0; i--) {
    const { suffix, lastEnd } = queue[i];
    suffix!.lastEnd = Math.max(suffix!.lastEnd, lastEnd);
  }

  // Keep just one offset per section after the scan.
  const lastEnds = new Map<number, number>();
  for (const [start, match] of contexts) lastEnds.set(start, match.lastEnd);
  return lastEnds;
}

function equalsSlice(
  source: MatchLines,
  target: string[],
  start: number,
  mapFn: (value: string) => string,
): boolean {
  if (start + target.length > source.length) return false;
  for (let i = 0; i < target.length; i += 1) {
    if (mapFn(source.line(start + i)) !== mapFn(target[i])) return false;
  }
  return true;
}

function applyChunks(origLines: SourceLines, chunks: Chunk[]): string {
  const { lineEnding } = origLines;
  const output: string[] = [];
  let origIndex = 0;
  let separator = '';

  function emit(line: string, ending = lineEnding) {
    // A replacement at EOF only needs its separator if another line follows.
    output.push(separator, line);
    separator = ending;
  }

  for (const chunk of chunks) {
    if (chunk.origIndex > origLines.length) {
      throw new Error(
        `applyDiff: chunk.origIndex ${chunk.origIndex} > input length ${origLines.length}`,
      );
    }
    if (origIndex > chunk.origIndex) {
      throw new Error(
        `applyDiff: overlapping chunk at ${chunk.origIndex} (cursor ${origIndex})`,
      );
    }

    if (origIndex < chunk.origIndex) {
      emit(origLines.range(origIndex, chunk.origIndex));
      origIndex = chunk.origIndex;
    }

    for (const [offset, line] of chunk.insLines.entries()) {
      // Mixed files are split on LF, so the CR stays on the original line.
      const source = origIndex + offset;
      const replacesCRLF =
        offset < chunk.delLines.length &&
        source < origLines.length - 1 &&
        origLines.range(source).endsWith('\r');
      emit(line, replacesCRLF ? '\r\n' : lineEnding);
    }
    origIndex += chunk.delLines.length;
  }

  if (origIndex < origLines.length) {
    emit(origLines.range(origIndex, origLines.length));
  }
  return output.join('');
}
