export interface ReplaceMarkedBlockOptions {
  startMarker: string;
  endMarker: string;
  block: string;
  fallbackPrefix?: string;
  errorLabel: string;
}

interface IndexedLine {
  text: string;
  startOffset: number;
  endOffset: number;
}

const UTF8_BOM = "\uFEFF";

const stripTrailingLineEndings = (value: string) => {
  let end = value.length;

  while (end > 0 && (value[end - 1] === "\n" || value[end - 1] === "\r")) {
    end -= 1;
  }

  return value.slice(0, end);
};

const countMarkerOccurrences = (text: string, marker: string) =>
  text.split(marker).length - 1;

const indexLines = (text: string) => {
  const lines: IndexedLine[] = [];
  let lineStart = 0;

  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") {
      const endOffset = i > lineStart && text[i - 1] === "\r" ? i - 1 : i;

      lines.push({
        endOffset,
        startOffset: lineStart,
        text: text.slice(lineStart, endOffset),
      });

      lineStart = i + 1;
    }
  }

  if (lineStart <= text.length) {
    lines.push({
      endOffset: text.length,
      startOffset: lineStart,
      text: text.slice(lineStart),
    });
  }

  return lines;
};

const findStandaloneMarkerLines = (
  lines: readonly IndexedLine[],
  startMarker: string,
  endMarker: string
) => {
  const startLines: IndexedLine[] = [];
  const endLines: IndexedLine[] = [];

  for (const line of lines) {
    const trimmedEnd = line.text.trimEnd();

    if (trimmedEnd === startMarker) {
      startLines.push(line);
    } else if (trimmedEnd === endMarker) {
      endLines.push(line);
    }
  }

  return { endLines, startLines };
};

const hasSingleOrderedMarkerPair = (
  startLines: readonly IndexedLine[],
  endLines: readonly IndexedLine[]
) => {
  if (startLines.length !== 1 || endLines.length !== 1) {
    return false;
  }

  const [startLine] = startLines;
  const [endLine] = endLines;

  return (
    startLine !== undefined &&
    endLine !== undefined &&
    endLine.startOffset > startLine.startOffset
  );
};

const renderEmptyMarkedDoc = (
  bomPrefix: string,
  block: string,
  fallbackPrefix?: string
) =>
  fallbackPrefix !== undefined && fallbackPrefix !== ""
    ? `${bomPrefix}${fallbackPrefix}\n\n${block}\n`
    : `${bomPrefix}${block}\n`;

/**
 * Insert or replace a marker-delimited managed block on standalone column-0 lines, preserving UTF-8 BOM, line endings, and surrounding text.
 */
export const replaceMarkedBlock = (
  existing: string | null,
  options: ReplaceMarkedBlockOptions
) => {
  const { startMarker, endMarker, block, fallbackPrefix, errorLabel } = options;

  if (existing === null) {
    return renderEmptyMarkedDoc("", block, fallbackPrefix);
  }

  const hasBom = existing.startsWith(UTF8_BOM);
  const body = hasBom ? existing.slice(1) : existing;
  const bomPrefix = hasBom ? UTF8_BOM : "";

  if (body.trim() === "") {
    return renderEmptyMarkedDoc(bomPrefix, block, fallbackPrefix);
  }

  const eol = body.includes("\r\n") ? "\r\n" : "\n";

  const normalizedBlock =
    eol === "\r\n" ? block.replaceAll("\n", "\r\n") : block;

  const totalStarts = countMarkerOccurrences(body, startMarker);
  const totalEnds = countMarkerOccurrences(body, endMarker);

  if (totalStarts === 0 && totalEnds === 0) {
    const trimmedEnd = stripTrailingLineEndings(body);

    return `${bomPrefix}${trimmedEnd}${eol}${eol}${normalizedBlock}${eol}`;
  }

  const lines = indexLines(body);

  const { startLines, endLines } = findStandaloneMarkerLines(
    lines,
    startMarker,
    endMarker
  );

  if (
    totalStarts !== 1 ||
    totalEnds !== 1 ||
    !hasSingleOrderedMarkerPair(startLines, endLines)
  ) {
    throw new Error(
      `Malformed ${errorLabel} markers: expected exactly one "${startMarker}" before "${endMarker}".`
    );
  }

  const [startLine] = startLines;
  const [endLine] = endLines;

  const before = body.slice(0, startLine?.startOffset ?? 0);
  const after = body.slice(endLine?.endOffset ?? body.length);
  const merged = `${bomPrefix}${before}${normalizedBlock}${after}`;

  return merged.endsWith("\n") ? merged : `${merged}${eol}`;
};
