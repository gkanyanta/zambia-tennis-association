/**
 * Parse the free-text scores umpires and admins type into the draw
 * ("6-2 2-6 10-7", "4/2 4/1", "7-6(3) 6-2", "6-4 3-6 [10-8]", "W/O",
 * "6-1 2-0 Ret.") into a structured, side-neutral form.
 *
 * Scores in the database are written inconsistently — sometimes from
 * player 1's side, sometimes from the winner's side — so this parser does
 * not trust the order. It returns the sets as typed ("left"/"right") and
 * the caller (mapping.js) orients them using the recorded winner.
 */

const MATCH_TB_MIN = 7; // a bracketed/standalone pair this big is a match tiebreak, not a set

/** True when a set score is one that needs a tiebreak (7-6, 4-3 short sets, 5-4, 8-7 …). */
const isTiebreakSet = (a, b) => Math.abs(a - b) === 1 && Math.max(a, b) >= 4;

/**
 * @returns {{
 *   kind: 'walkover' | 'score',
 *   sets: Array<{ left: number, right: number, tiebreakLoser?: number, matchTiebreak?: boolean, singleSidedTiebreak?: number }>,
 *   retired: boolean,
 *   defaulted: boolean,
 *   error?: string
 * }}
 */
export function parseScore(raw) {
  const text = String(raw ?? '')
    .replace(/[–—]/g, '-')       // en/em dashes
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return { kind: 'score', sets: [], retired: false, defaulted: false, error: 'empty score' };
  if (/^w\s*\/?\s*o\.?$/i.test(text) || /^walk\s*over$/i.test(text)) {
    return { kind: 'walkover', sets: [], retired: false, defaulted: false };
  }

  const retired = /\bret/i.test(text);
  const defaulted = /\bdef/i.test(text);

  // Strip the status words and stray punctuation between sets ("4/2. 4/1")
  const body = text
    .replace(/\(?\s*\bret(?:ired)?\.?\s*\)?/gi, ' ')
    .replace(/\bdef(?:ault(?:ed)?)?\.?/gi, ' ')
    .replace(/(\d)\.(\s|$)/g, '$1$2');

  // Tokens: a set "a-b"/"a/b", a parenthesised group "(x)"/"(x-y)", a bracketed group "[x]"/"[x-y]"
  const tokenRe = /\[\s*(\d+)\s*(?:[-/]\s*(\d+)\s*)?\]|\(\s*(\d+)\s*(?:[-/]\s*(\d+)\s*)?\)|(\d+)\s*[-/]\s*(\d+)/g;
  const tokens = [];
  let consumed = '';
  for (const m of body.matchAll(tokenRe)) {
    consumed += m[0];
    if (m[1] !== undefined) tokens.push({ t: 'bracket', a: +m[1], b: m[2] !== undefined ? +m[2] : undefined });
    else if (m[3] !== undefined) tokens.push({ t: 'paren', a: +m[3], b: m[4] !== undefined ? +m[4] : undefined });
    else tokens.push({ t: 'set', a: +m[5], b: +m[6] });
  }

  // Anything left over that isn't whitespace means we misread the score
  const leftover = body.replace(tokenRe, '').replace(/[\s,;]/g, '');
  if (leftover) {
    return { kind: 'score', sets: [], retired, defaulted, error: `unrecognised text "${leftover}"` };
  }

  const sets = [];
  for (const tok of tokens) {
    const prev = sets[sets.length - 1];
    if (tok.t === 'set') {
      // A trailing big pair after the regular sets ("6-2 2-6 10-7") is a match tiebreak
      const looksLikeMatchTb = sets.length >= 2 && Math.max(tok.a, tok.b) >= 10 && Math.abs(tok.a - tok.b) >= 2;
      sets.push({ left: tok.a, right: tok.b, ...(looksLikeMatchTb ? { matchTiebreak: true } : {}) });
      continue;
    }
    // Parenthesised value right after a tiebreak set = that set's tiebreak
    if (tok.t === 'paren' && prev && !prev.matchTiebreak && isTiebreakSet(prev.left, prev.right) && prev.tiebreakLoser === undefined) {
      prev.tiebreakLoser = tok.b === undefined ? tok.a : Math.min(tok.a, tok.b);
      continue;
    }
    // Otherwise a bracket/paren after the sets is a match tiebreak
    if (tok.b !== undefined) {
      if (Math.max(tok.a, tok.b) < MATCH_TB_MIN) {
        return { kind: 'score', sets: [], retired, defaulted, error: `cannot place "(${tok.a}-${tok.b})"` };
      }
      sets.push({ left: tok.a, right: tok.b, matchTiebreak: true });
    } else {
      // "[7]" — only the loser's points were written; the side is resolved by the caller
      sets.push({ left: undefined, right: undefined, matchTiebreak: true, singleSidedTiebreak: tok.a });
    }
  }

  if (sets.length === 0) return { kind: 'score', sets, retired, defaulted, error: 'no sets found' };
  return { kind: 'score', sets, retired, defaulted };
}

/** Which side ("left"/"right") won a parsed set, or null if undecided (unfinished/single-sided). */
export function setWinner(set) {
  if (set.left === undefined || set.right === undefined || set.left === set.right) return null;
  return set.left > set.right ? 'left' : 'right';
}
