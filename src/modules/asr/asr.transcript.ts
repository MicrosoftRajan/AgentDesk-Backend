/* Plan 79, Stage 5: the last step before a transcript goes back to the user. Pure.

- NFC normalisation, so the same Devanagari text always has the same code points;
- trims and collapses runs of whitespace to one space. Segment breaks are already gone (the Stage 3
  adapter joins segments with nothing between them), so this never splits a word;
- never removes, translates or transliterates a word, and never truncates;
- flags (but keeps) a run of 6 or more words repeated straight after itself, the failure seen in the
  Hinglish Test 03 benchmark, so the user can see and fix it. */

export const REPEAT_MIN_WORDS = 6;

export type FinalTranscript = { text: string; possibleRepetition: boolean };

export function finalizeTranscript(raw: string): FinalTranscript {
  const text = raw.normalize("NFC").replace(/\s+/gu, " ").trim();
  return { text, possibleRepetition: hasRepeatedRun(text, REPEAT_MIN_WORDS) };
}

/* Words compared without case and without trailing punctuation (including the Devanagari danda). */
const comparable = (word: string) => word.toLocaleLowerCase().replace(/[.,!?;:।॥"'’”)]+$/u, "").replace(/^["'‘“(]+/u, "");

/** True when some run of at least `minWords` words is followed immediately by the same run. */
export function hasRepeatedRun(text: string, minWords: number): boolean {
  const words = text.split(" ").filter(Boolean).map(comparable);
  for (let length = minWords; length * 2 <= words.length; length++) {
    for (let start = 0; start + length * 2 <= words.length; start++) {
      let same = true;
      for (let k = 0; k < length; k++) {
        if (words[start + k] !== words[start + length + k]) {
          same = false;
          break;
        }
      }
      if (same) return true;
    }
  }
  return false;
}
