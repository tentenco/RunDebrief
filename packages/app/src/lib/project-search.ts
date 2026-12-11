import type { AppLocale } from "../i18n";
import type { Project } from "../types";
import { presentSummaryState } from "./summary-presentation";

export const PROJECT_MATCH_SNIPPET_MAX_CODE_POINTS = 96;

export type ProjectMatchField =
  | "name"
  | "folder"
  | "path"
  | "client"
  | "tool"
  | "branch"
  | "state"
  | "open-item"
  | "next-step"
  | "decision"
  | "key-file"
  | "blocker"
  | "multiple-fields";

export interface ProjectMatch {
  field: ProjectMatchField;
  snippet: string;
  before: string;
  matched: string;
  after: string;
  /**
   * The same snippet as alternating plain and marked segments, present for a
   * tokenized (any-order) hit so each token's first occurrence inside the
   * window is marked. An exact-phrase hit keeps only the triple above.
   */
  segments?: HighlightSegment[];
}

export interface ProjectSearchResult {
  project: Project;
  match: ProjectMatch | null;
}

/**
 * One matched field, carrying the complete block text so a preview surface can
 * render the match in context instead of only the bounded row snippet.
 */
export interface ProjectFieldMatch {
  field: Exclude<ProjectMatchField, "multiple-fields">;
  value: string;
  match: ProjectMatch;
}

export interface HighlightSegment {
  text: string;
  matched: boolean;
}

interface CodePointIndex {
  codePointCount: number;
  utf16Offsets: Int32Array;
  normalizedBoundaries: Int32Array;
}

interface PreparedCandidate {
  field: Exclude<ProjectMatchField, "multiple-fields">;
  value: string;
  lower: string;
  asciiOnly: boolean;
  index: CodePointIndex | null;
}

interface PreparedProjectCorpus {
  candidates: PreparedCandidate[];
  joinedCorpus: string;
  joinedLower: string;
  joinedAsciiOnly: boolean;
  joinedIndex: CodePointIndex | null;
}

interface PreparedQuery {
  normalizedQuery: string;
  tokens: readonly string[];
}

interface MatchRange {
  start: number;
  end: number;
}

interface CandidateHit {
  candidate: PreparedCandidate;
  /** First occurrence of each query token, in token order; null when absent. */
  ranges: (MatchRange | null)[];
  tokenCount: number;
}

const NON_ASCII_RE = /[^\x00-\x7f]/;
const QUERY_CACHE_LIMIT = 128;

const queryCache = new Map<string, PreparedQuery>();
const projectCorpusCache = new WeakMap<
  Project,
  Map<string, PreparedProjectCorpus>
>();

function prepareQuery(query: string, locale: AppLocale): PreparedQuery {
  const key = `${locale}\0${query}`;
  const cached = queryCache.get(key);
  if (cached) return cached;

  const cleaned = directorySearchQuery(query);
  const tokens: string[] = [];
  if (cleaned) {
    for (const raw of cleaned.split(/\s+/u)) {
      if (!raw) continue;
      const token = normalize(raw, locale);
      if (!tokens.includes(token)) tokens.push(token);
    }
  }
  const prepared: PreparedQuery = {
    normalizedQuery: cleaned ? normalize(cleaned, locale) : "",
    tokens,
  };
  if (queryCache.size >= QUERY_CACHE_LIMIT) {
    queryCache.clear();
  }
  queryCache.set(key, prepared);
  return prepared;
}

/**
 * Splits a query into normalized, de-duplicated whitespace-separated tokens.
 * Hyphens, underscores and dots stay inside a token so `07-17` never decays
 * into a bare `07`.
 */
export function tokenizeSearchQuery(
  query: string,
  locale: AppLocale,
): string[] {
  return [...prepareQuery(query, locale).tokens];
}

/**
 * Matches the current in-memory overview corpus and reports the field that
 * explains the result. The exact phrase is tried first, exactly as before;
 * when it misses, every whitespace-separated token must occur in some
 * candidate, in any order (D-029). A query that de-duplicates to one token
 * (`acme acme`) reaches the token rule too, so it behaves like `acme`. A null
 * return means no match.
 */
export function matchProjectSearch(
  project: Project,
  query: string,
  locale: AppLocale,
  internalLabel: string,
): ProjectSearchResult | null {
  const prepared = prepareQuery(query, locale);
  if (!prepared.tokens.length) return { project, match: null };

  const corpus = getPreparedProjectCorpus(project, locale, internalLabel);
  const { normalizedQuery, tokens } = prepared;

  if (corpus.joinedLower.indexOf(normalizedQuery) >= 0) {
    const phraseMatch = matchPhrase(corpus, normalizedQuery, locale);
    if (phraseMatch) return { project, match: phraseMatch };
  } else if (tokens.length === 1 && tokens[0] === normalizedQuery) {
    return null;
  }

  for (let i = 0; i < tokens.length; i += 1) {
    if (corpus.joinedLower.indexOf(tokens[i]!) < 0) return null;
  }

  const hits = collectCandidateHits(corpus.candidates, tokens, locale);
  if (!coversEveryToken(hits, tokens.length)) return null;
  let best = hits[0]!;
  for (let i = 1; i < hits.length; i += 1) {
    const hit = hits[i]!;
    if (hit.tokenCount > best.tokenCount) best = hit;
  }
  return { project, match: buildTokenMatch(best, locale) };
}

function matchPhrase(
  corpus: PreparedProjectCorpus,
  normalizedQuery: string,
  locale: AppLocale,
): ProjectMatch | null {
  for (const candidate of corpus.candidates) {
    if (!candidate.value) continue;
    const range = findCandidateMatchRange(candidate, normalizedQuery, locale);
    if (range) {
      return buildMatch(
        candidate.field,
        candidate.value,
        range,
        undefined,
        candidate.asciiOnly
          ? null
          : getCandidateCodePointIndex(candidate, locale),
      );
    }
  }

  // Keep the existing join(" ") inclusion behavior. A query can start in the
  // suffix of one field and end in the prefix of the next field.
  const joinedRange = findCorpusJoinedRange(corpus, normalizedQuery, locale);
  if (!joinedRange) return null;
  return buildMatch(
    "multiple-fields",
    corpus.joinedCorpus,
    joinedRange,
    undefined,
    corpus.joinedAsciiOnly ? null : getJoinedCodePointIndex(corpus, locale),
  );
}

function collectCandidateHits(
  candidates: readonly PreparedCandidate[],
  tokens: readonly string[],
  locale: AppLocale,
): CandidateHit[] {
  const hits: CandidateHit[] = [];
  for (const candidate of candidates) {
    if (!candidate.value) continue;
    let ranges: (MatchRange | null)[] | null = null;
    let tokenCount = 0;
    for (let index = 0; index < tokens.length; index += 1) {
      const range = findCandidateMatchRange(candidate, tokens[index]!, locale);
      if (range) {
        if (!ranges) ranges = new Array<MatchRange | null>(tokens.length).fill(null);
        ranges[index] = range;
        tokenCount += 1;
      }
    }
    if (ranges && tokenCount > 0) {
      hits.push({ candidate, ranges, tokenCount });
    }
  }
  return hits;
}

function coversEveryToken(hits: CandidateHit[], tokenCount: number): boolean {
  for (let index = 0; index < tokenCount; index += 1) {
    let found = false;
    for (let h = 0; h < hits.length; h += 1) {
      if (hits[h]!.ranges[index]) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

function buildTokenMatch(hit: CandidateHit, locale: AppLocale): ProjectMatch {
  const ranges: MatchRange[] = [];
  for (const range of hit.ranges) {
    if (range !== null) ranges.push(range);
  }
  ranges.sort((left, right) => left.start - right.start);
  // The window centres on the leftmost token; the triple describes that one.
  return buildMatch(
    hit.candidate.field,
    hit.candidate.value,
    ranges[0]!,
    ranges,
    hit.candidate.asciiOnly
      ? null
      : getCandidateCodePointIndex(hit.candidate, locale),
  );
}

function getPreparedProjectCorpus(
  project: Project,
  locale: AppLocale,
  internalLabel: string,
): PreparedProjectCorpus {
  let byKey = projectCorpusCache.get(project);
  if (!byKey) {
    byKey = new Map();
    projectCorpusCache.set(project, byKey);
  }
  const key = `${locale}\0${internalLabel}`;
  const cached = byKey.get(key);
  if (cached) return cached;

  const built = buildPreparedProjectCorpus(project, locale, internalLabel);
  byKey.set(key, built);
  return built;
}

function prepareCandidate(
  field: Exclude<ProjectMatchField, "multiple-fields">,
  value: string,
  locale: AppLocale,
): PreparedCandidate {
  if (!value) {
    return { field, value: "", lower: "", asciiOnly: true, index: null };
  }
  const asciiOnly = !NON_ASCII_RE.test(value);
  return {
    field,
    value,
    lower: asciiOnly ? value.toLowerCase() : normalize(value, locale),
    asciiOnly,
    index: null,
  };
}

function buildPreparedProjectCorpus(
  project: Project,
  locale: AppLocale,
  internalLabel: string,
): PreparedProjectCorpus {
  const session = project.latestSession;
  const summary = session?.summary;
  const presentedState = summary ? presentSummaryState(summary) : null;

  // The folder the agent works in is only listed when the display name was
  // edited away from it; otherwise the name candidate already explains it.
  const folder = lastPathSegment(project.path);

  const candidates: PreparedCandidate[] = [
    prepareCandidate("name", project.name, locale),
  ];
  if (folder && folder !== project.name) {
    candidates.push(prepareCandidate("folder", folder, locale));
  }
  candidates.push(
    prepareCandidate("path", project.path, locale),
    prepareCandidate("client", project.client ?? internalLabel, locale),
    prepareCandidate("tool", session?.tool ?? "", locale),
    prepareCandidate("branch", session?.gitBranch ?? "", locale),
    prepareCandidate("state", presentedState ?? "", locale),
  );
  if (summary) {
    for (const value of summary.openItems) {
      candidates.push(prepareCandidate("open-item", value, locale));
    }
    for (const value of summary.nextSteps) {
      candidates.push(prepareCandidate("next-step", value, locale));
    }
    for (const value of summary.decisions) {
      candidates.push(prepareCandidate("decision", value, locale));
    }
    for (const value of summary.keyFiles) {
      candidates.push(prepareCandidate("key-file", value, locale));
    }
  }
  candidates.push(
    prepareCandidate("blocker", summary?.blockedReason ?? "", locale),
  );
  if (project.liveStatus?.tool && project.liveStatus.tool !== session?.tool) {
    candidates.push(prepareCandidate("tool", project.liveStatus.tool, locale));
  }

  let joinedAsciiOnly = true;
  const values: string[] = new Array(candidates.length);
  const lowers: string[] = new Array(candidates.length);
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    values[i] = candidate.value;
    lowers[i] = candidate.lower;
    if (!candidate.asciiOnly) joinedAsciiOnly = false;
  }

  return {
    candidates,
    joinedCorpus: values.join(" "),
    joinedLower: lowers.join(" "),
    joinedAsciiOnly,
    joinedIndex: null,
  };
}

function directorySearchQuery(query: string): string {
  const trimmed = query.trim();
  // Pasted absolute paths may contain spaces. A single folder or relative
  // path without spaces is also unambiguous; ordinary prose stays literal.
  if (trimmed.startsWith("/") || /^[^\s:]+\/+$/u.test(trimmed)) {
    return trimmed.replace(/\/+$/u, "") || trimmed;
  }
  return trimmed;
}

function lastPathSegment(path: string): string {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47) end -= 1;
  if (end === 0) return "";
  const slash = path.lastIndexOf("/", end - 1);
  return path.slice(slash + 1, end);
}

function buildCodePointIndex(
  value: string,
  normalizedValue: string,
  locale: AppLocale,
): CodePointIndex {
  const utf16Offsets: number[] = [0];
  const normalizedBoundaries: number[] = [0];
  let normalizedLength = 0;
  for (let i = 0; i < value.length; ) {
    const codePoint = value.codePointAt(i)!;
    const step = codePoint > 0xffff ? 2 : 1;
    if (codePoint < 0x80) {
      normalizedLength += 1;
    } else {
      normalizedLength += normalize(value.slice(i, i + step), locale).length;
    }
    i += step;
    utf16Offsets.push(i);
    normalizedBoundaries.push(normalizedLength);
  }
  // Context-sensitive casing in the supported locales preserves length. Keep
  // the final boundary tied to the exact whole-string normalization anyway.
  normalizedBoundaries[normalizedBoundaries.length - 1] =
    normalizedValue.length;

  return {
    codePointCount: utf16Offsets.length - 1,
    utf16Offsets: Int32Array.from(utf16Offsets),
    normalizedBoundaries: Int32Array.from(normalizedBoundaries),
  };
}

function getCandidateCodePointIndex(
  candidate: PreparedCandidate,
  locale: AppLocale,
): CodePointIndex {
  if (!candidate.index) {
    candidate.index = buildCodePointIndex(
      candidate.value,
      candidate.lower,
      locale,
    );
  }
  return candidate.index;
}

function getJoinedCodePointIndex(
  corpus: PreparedProjectCorpus,
  locale: AppLocale,
): CodePointIndex {
  if (!corpus.joinedIndex) {
    corpus.joinedIndex = buildCodePointIndex(
      corpus.joinedCorpus,
      corpus.joinedLower,
      locale,
    );
  }
  return corpus.joinedIndex;
}

function findCandidateMatchRange(
  candidate: PreparedCandidate,
  normalizedQuery: string,
  locale: AppLocale,
): MatchRange | null {
  const normalizedStart = candidate.lower.indexOf(normalizedQuery);
  if (normalizedStart < 0) return null;

  if (candidate.asciiOnly) {
    return {
      start: normalizedStart,
      end: normalizedStart + normalizedQuery.length,
    };
  }

  const { normalizedBoundaries } = getCandidateCodePointIndex(candidate, locale);
  const normalizedEnd = normalizedStart + normalizedQuery.length;
  const start = greatestBoundaryAtOrBefore(
    normalizedBoundaries,
    normalizedStart,
  );
  const end = firstBoundaryAtOrAfter(normalizedBoundaries, normalizedEnd);
  return { start, end: Math.max(start + 1, end) };
}

function findCorpusJoinedRange(
  corpus: PreparedProjectCorpus,
  normalizedQuery: string,
  locale: AppLocale,
): MatchRange | null {
  const normalizedStart = corpus.joinedLower.indexOf(normalizedQuery);
  if (normalizedStart < 0) return null;

  if (corpus.joinedAsciiOnly) {
    return {
      start: normalizedStart,
      end: normalizedStart + normalizedQuery.length,
    };
  }

  const { normalizedBoundaries } = getJoinedCodePointIndex(corpus, locale);
  const normalizedEnd = normalizedStart + normalizedQuery.length;
  const start = greatestBoundaryAtOrBefore(
    normalizedBoundaries,
    normalizedStart,
  );
  const end = firstBoundaryAtOrAfter(normalizedBoundaries, normalizedEnd);
  return { start, end: Math.max(start + 1, end) };
}

function greatestBoundaryAtOrBefore(
  boundaries: Int32Array,
  target: number,
): number {
  let lo = 0;
  let hi = boundaries.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (boundaries[mid]! <= target) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function firstBoundaryAtOrAfter(
  boundaries: Int32Array,
  target: number,
): number {
  let lo = 0;
  let hi = boundaries.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (boundaries[mid]! >= target) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function sliceByCodePoints(
  value: string,
  utf16Offsets: Int32Array | null,
  start: number,
  end: number,
): string {
  if (end <= start) return "";
  if (!utf16Offsets) return value.slice(start, end);
  return value.slice(utf16Offsets[start]!, utf16Offsets[end]!);
}

function buildMatch(
  field: ProjectMatchField,
  value: string,
  range: MatchRange,
  markedRanges?: MatchRange[],
  cpIndex: CodePointIndex | null = null,
): ProjectMatch {
  const length = cpIndex ? cpIndex.codePointCount : value.length;
  const utf16Offsets = cpIndex ? cpIndex.utf16Offsets : null;
  const window = snippetWindow(length, range);
  const { start, end, leadingEllipsis, trailingEllipsis } = window;
  const visibleMatchStart = Math.max(start, range.start);
  const visibleMatchEnd = Math.min(end, range.end);
  const before = `${leadingEllipsis ? "…" : ""}${sliceByCodePoints(
    value,
    utf16Offsets,
    start,
    visibleMatchStart,
  )}`;
  const matched = sliceByCodePoints(
    value,
    utf16Offsets,
    visibleMatchStart,
    visibleMatchEnd,
  );
  const after = `${sliceByCodePoints(
    value,
    utf16Offsets,
    visibleMatchEnd,
    end,
  )}${trailingEllipsis ? "…" : ""}`;

  const match: ProjectMatch = {
    field,
    snippet: `${before}${matched}${after}`,
    before,
    matched,
    after,
  };
  if (markedRanges) {
    match.segments = windowSegments(value, utf16Offsets, window, markedRanges);
  }
  return match;
}

/**
 * Emits alternating plain and marked segments for one window of a value.
 * Ranges are merged first so marks never nest or overlap; a range outside the
 * window contributes nothing, a range crossing it is clipped.
 */
function windowSegments(
  value: string,
  utf16Offsets: Int32Array | null,
  window: {
    start: number;
    end: number;
    leadingEllipsis: boolean;
    trailingEllipsis: boolean;
  },
  ranges: readonly MatchRange[],
): HighlightSegment[] {
  const segments: HighlightSegment[] = [];
  let cursor = window.start;
  let plain = window.leadingEllipsis ? "…" : "";
  for (const range of mergeRanges(ranges)) {
    const start = Math.max(range.start, window.start);
    const end = Math.min(range.end, window.end);
    if (end <= start) continue;
    plain += sliceByCodePoints(value, utf16Offsets, cursor, start);
    if (plain) segments.push({ text: plain, matched: false });
    plain = "";
    segments.push({
      text: sliceByCodePoints(value, utf16Offsets, start, end),
      matched: true,
    });
    cursor = end;
  }
  plain += sliceByCodePoints(value, utf16Offsets, cursor, window.end);
  if (window.trailingEllipsis) plain += "…";
  if (plain) segments.push({ text: plain, matched: false });
  return segments;
}

function mergeRanges(ranges: readonly MatchRange[]): MatchRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: MatchRange[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const range = sorted[i]!;
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      if (range.end > last.end) last.end = range.end;
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return merged;
}

function snippetWindow(
  length: number,
  range: MatchRange,
): {
  start: number;
  end: number;
  leadingEllipsis: boolean;
  trailingEllipsis: boolean;
} {
  if (length <= PROJECT_MATCH_SNIPPET_MAX_CODE_POINTS) {
    return {
      start: 0,
      end: length,
      leadingEllipsis: false,
      trailingEllipsis: false,
    };
  }

  let leadingEllipsis = true;
  let trailingEllipsis = true;
  let start = 0;
  let end = 0;

  for (let iteration = 0; iteration < 3; iteration += 1) {
    const contentBudget =
      PROJECT_MATCH_SNIPPET_MAX_CODE_POINTS -
      Number(leadingEllipsis) -
      Number(trailingEllipsis);
    const matchCenter = (range.start + range.end) / 2;
    start = Math.round(matchCenter - contentBudget / 2);
    start = Math.max(0, Math.min(start, length - contentBudget));
    end = start + contentBudget;

    const nextLeadingEllipsis = start > 0;
    const nextTrailingEllipsis = end < length;
    if (
      nextLeadingEllipsis === leadingEllipsis &&
      nextTrailingEllipsis === trailingEllipsis
    ) {
      break;
    }
    leadingEllipsis = nextLeadingEllipsis;
    trailingEllipsis = nextTrailingEllipsis;
  }

  return { start, end, leadingEllipsis, trailingEllipsis };
}

function normalize(value: string, locale: AppLocale): string {
  return !NON_ASCII_RE.test(value)
    ? value.toLowerCase()
    : value.toLocaleLowerCase(locale);
}

/**
 * Collects every field of the in-memory overview corpus that matches. An
 * exact-phrase hit lists the fields containing the phrase in candidate order,
 * as before. Otherwise every token must be satisfied somewhere, and the fields
 * holding at least one token are listed best-first (most distinct tokens,
 * then corpus order) so `matches[0]` is the field the row explains.
 */
export function collectProjectMatches(
  project: Project,
  query: string,
  locale: AppLocale,
  internalLabel: string,
): ProjectFieldMatch[] {
  const prepared = prepareQuery(query, locale);
  if (!prepared.tokens.length) return [];

  const corpus = getPreparedProjectCorpus(project, locale, internalLabel);
  const { normalizedQuery, tokens } = prepared;

  if (corpus.joinedLower.indexOf(normalizedQuery) >= 0) {
    const matches: ProjectFieldMatch[] = [];
    for (const candidate of corpus.candidates) {
      if (!candidate.value) continue;
      const range = findCandidateMatchRange(candidate, normalizedQuery, locale);
      if (!range) continue;
      matches.push({
        field: candidate.field,
        value: candidate.value,
        match: buildMatch(
          candidate.field,
          candidate.value,
          range,
          undefined,
          candidate.asciiOnly
            ? null
            : getCandidateCodePointIndex(candidate, locale),
        ),
      });
    }
    if (matches.length) return matches;
  } else if (tokens.length === 1 && tokens[0] === normalizedQuery) {
    return [];
  }

  for (let i = 0; i < tokens.length; i += 1) {
    if (corpus.joinedLower.indexOf(tokens[i]!) < 0) return [];
  }

  const hits = collectCandidateHits(corpus.candidates, tokens, locale);
  if (!coversEveryToken(hits, tokens.length)) return [];
  return hits
    .map((hit, order) => ({ hit, order }))
    .sort(
      (left, right) =>
        right.hit.tokenCount - left.hit.tokenCount || left.order - right.order,
    )
    .map(({ hit }) => ({
      field: hit.candidate.field,
      value: hit.candidate.value,
      match: buildTokenMatch(hit, locale),
    }));
}

/**
 * Splits a block into alternating plain and matched segments so a preview can
 * mark every occurrence of every token, not just the one the row snippet
 * centres on. Overlapping token ranges are merged so marks never nest.
 */
export function highlightOccurrences(
  value: string,
  query: string,
  locale: AppLocale,
): HighlightSegment[] {
  const { tokens } = prepareQuery(query, locale);
  if (!tokens.length || !value) {
    return value ? [{ text: value, matched: false }] : [];
  }

  const asciiOnly = !NON_ASCII_RE.test(value);
  const normalizedValue = asciiOnly
    ? value.toLowerCase()
    : normalize(value, locale);

  if (asciiOnly) {
    const ranges: MatchRange[] = [];
    for (let t = 0; t < tokens.length; t += 1) {
      const token = tokens[t]!;
      let cursor = 0;
      while (cursor < normalizedValue.length) {
        const idx = normalizedValue.indexOf(token, cursor);
        if (idx < 0) break;
        const end = idx + token.length;
        ranges.push({ start: idx, end });
        cursor = end;
      }
    }
    if (!ranges.length) return [{ text: value, matched: false }];

    return windowSegments(
      value,
      null,
      {
        start: 0,
        end: value.length,
        leadingEllipsis: false,
        trailingEllipsis: false,
      },
      ranges,
    );
  }

  let anyHit = false;
  for (let t = 0; t < tokens.length; t += 1) {
    if (normalizedValue.indexOf(tokens[t]!) >= 0) {
      anyHit = true;
      break;
    }
  }
  if (!anyHit) return [{ text: value, matched: false }];

  const cpIndex = buildCodePointIndex(value, normalizedValue, locale);
  const { normalizedBoundaries, utf16Offsets, codePointCount } = cpIndex;
  const ranges: MatchRange[] = [];

  for (let t = 0; t < tokens.length; t += 1) {
    const token = tokens[t]!;
    let normCursor = 0;
    while (normCursor < normalizedValue.length) {
      const normStart = normalizedValue.indexOf(token, normCursor);
      if (normStart < 0) break;
      const normEnd = normStart + token.length;
      const start = greatestBoundaryAtOrBefore(normalizedBoundaries, normStart);
      const end = Math.max(
        start + 1,
        firstBoundaryAtOrAfter(normalizedBoundaries, normEnd),
      );
      ranges.push({ start, end });
      normCursor = Math.max(normEnd, normalizedBoundaries[end]!);
    }
  }
  if (!ranges.length) return [{ text: value, matched: false }];

  return windowSegments(
    value,
    utf16Offsets,
    {
      start: 0,
      end: codePointCount,
      leadingEllipsis: false,
      trailingEllipsis: false,
    },
    ranges,
  );
}
