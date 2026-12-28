/* Plan 83: finds the doctors a typed name can mean, in Latin or Devanagari letters.

Strict on purpose. A word matches only when it is the same word: the same letters, the same spelling
after a fixed conversion (शर्मा → sharma, Meera → mira), or a listed variant (Singh, सिंह). There is no
edit distance and no matching on consonants alone, so Rao is never Ravi. The start of a name still
matches as before, but only when no doctor has the whole word. Choosing between several doctors is
always the user's job. Pure: works only on the doctors it is given. */

const TITLES: ReadonlySet<string> = new Set(["dr", "doctor", "doc", "डॉ", "डॉक्टर", "डाक्टर"].map((t) => t.normalize("NFC")));

/* The words of a name without titles. Vowel signs (\p{M}) are part of a Hindi word and are kept. */
export function nameWords(text: string): string[] {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\u200c\u200d]/g, "")
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((w) => w.length > 0 && !TITLES.has(w));
}

/* ---- Devanagari → Latin -------------------------------------------------------------------------- */

const CONSONANTS: Record<string, string> = {
  क: "k", ख: "kh", ग: "g", घ: "gh", ङ: "n", च: "ch", छ: "ch", ज: "j", झ: "jh", ञ: "n", ट: "t", ठ: "th", ड: "d", ढ: "dh", ण: "n",
  त: "t", थ: "th", द: "d", ध: "dh", न: "n", प: "p", फ: "f", ब: "b", भ: "bh", म: "m", य: "y", र: "r", ल: "l", ळ: "l", व: "v",
  श: "sh", ष: "sh", स: "s", ह: "h",
};
const WITH_NUKTA: Record<string, string> = { ज: "z", ड: "r", ढ: "rh" };
const VOWELS: Record<string, string> = { अ: "a", आ: "a", इ: "i", ई: "i", उ: "u", ऊ: "u", ऋ: "ri", ए: "e", ऐ: "ai", ओ: "o", औ: "au", ऑ: "o" };
const SIGNS: Record<string, string> = { "ा": "a", "ि": "i", "ी": "i", "ु": "u", "ू": "u", "ृ": "ri", "े": "e", "ै": "ai", "ो": "o", "ौ": "au", "ॉ": "o" };
const NUKTA = "़";
const VIRAMA = "्";
const NASAL = new Set(["ं", "ँ"]);
const VISARGA = "ः";
const MAX_SPELLINGS = 16;

/* The Latin spellings of a Hindi word. A consonant carries a silent-or-spoken "a": it is dropped at the
end of a word, and may be dropped between two spoken syllables (मेहता is Mehta, रोहन is Rohan). */
export function latinSpellings(word: string): string[] {
  type Unit = { text: string; vowel: string | null; consonant: boolean };
  const units: Unit[] = [];
  const chars = [...word];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    if (CONSONANTS[c]) {
      const nukta = chars[i + 1] === NUKTA;
      if (nukta) i += 1;
      const text = (nukta && WITH_NUKTA[c]) || CONSONANTS[c]!;
      const next = chars[i + 1] ?? "";
      if (next === VIRAMA || SIGNS[next]) i += 1;
      units.push({ text, vowel: next === VIRAMA ? "" : (SIGNS[next] ?? null), consonant: true });
    } else if (VOWELS[c]) units.push({ text: VOWELS[c]!, vowel: "", consonant: false });
    else if (NASAL.has(c)) units.push({ text: "n", vowel: "", consonant: true });
    else if (c !== VISARGA) return []; // a letter this table doesn't know: no guess
  }

  const last = units.length - 1;
  /* Unit i ends in a vowel you can hear (the "a" of the last consonant is silent). */
  const voiced = (i: number) => {
    const u = units[i];
    return u !== undefined && (!u.consonant || (u.vowel === null ? i < last : u.vowel !== ""));
  };
  let spellings = [""];
  units.forEach((u, i) => {
    let endings: string[];
    if (u.vowel !== null) endings = [u.vowel];
    else if (i === last) endings = i > 0 && !voiced(i - 1) ? ["", "a"] : [""]; // मिश्र is Mishra
    else endings = voiced(i - 1) && voiced(i + 1) && units[i + 1]!.consonant ? ["a", ""] : ["a"];
    spellings = spellings.flatMap((s) => endings.map((e) => s + u.text + e)).slice(0, MAX_SPELLINGS);
  });
  return spellings;
}

/* ---- Comparing words ----------------------------------------------------------------------------- */

/* Spellings of one name that the rules below don't already make equal. Short and reviewed by hand. */
const ALIASES: readonly (readonly string[])[] = [
  ["singh", "sinh"],
  ["verma", "varma"],
  ["chaudhary", "choudhary", "chowdhury"],
  ["agarwal", "aggarwal", "agrawal"],
];

/* Even out the usual ways of writing the same sound in Latin letters. */
const even = (latin: string) =>
  latin
    .replace(/ee/g, "i")
    .replace(/oo/g, "u")
    .replace(/ph/g, "f")
    .replace(/w/g, "v")
    .replace(/chh/g, "ch")
    .replace(/(.)\1+/g, "$1")
    .replace(/ao$/, "av") // Rao, राव
    .replace(/y$/, "i"); // Reddy, रेड्डी

const ALIAS_OF: ReadonlyMap<string, string> = new Map(ALIASES.flatMap((line) => line.map((w) => [even(w), even(line[0]!)] as const)));

function keys(word: string): Set<string> {
  const latin = /[\u0900-\u097f]/.test(word) ? latinSpellings(word) : [word];
  return new Set(latin.map(even).map((k) => ALIAS_OF.get(k) ?? k));
}

function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const other = keys(b);
  return [...keys(a)].some((k) => other.has(k));
}

/* One letter is not a name to search by. */
const wantedWords = (wanted: string) => nameWords(wanted).filter((w) => w.length >= 2);

/* Every wanted word starts a word of the name, in the same letters. */
export function matchesName(fullName: string, wanted: string): boolean {
  const words = nameWords(fullName);
  const tokens = wantedWords(wanted);
  return tokens.length > 0 && tokens.every((t) => words.some((w) => w.startsWith(t)));
}

/* The people a name can mean: whole-word matches with the exact spelling first, or, when there are
none, names that start with what was typed. */
export function matchByName<T>(people: readonly T[], nameOf: (person: T) => string, wanted: string): T[] {
  const tokens = wantedWords(wanted);
  if (tokens.length === 0) return [];
  const exact: T[] = [];
  const same: T[] = [];
  for (const person of people) {
    const words = nameWords(nameOf(person));
    if (tokens.every((t) => words.includes(t))) exact.push(person);
    else if (tokens.every((t) => words.some((w) => sameWord(t, w)))) same.push(person);
  }
  return exact.length + same.length > 0 ? [...exact, ...same] : people.filter((p) => matchesName(nameOf(p), wanted));
}
