/* The words that name a kind of doctor, for scoring. Kept apart from the server's own list on purpose, so the
evaluation can notice a gap in it. */
const DEVANAGARI_DIGITS = "०१२३४५६७८९";
function normalize(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[०-९]/g, (d) => String(DEVANAGARI_DIGITS.indexOf(d)))
    .toLowerCase()
    .replace(/[.,!?'"’()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export const SPECIALIZATION_SYNONYMS: Record<string, string[]> = {
  cardiology: ["cardiology", "cardiologist", "heart specialist", "heart doctor", "heart", "dil ke doctor", "dil", "हृदय रोग विशेषज्ञ", "हृदय", "दिल", "कार्डियोलॉजिस्ट"],
  dermatology: ["dermatology", "dermatologist", "skin doctor", "skin specialist", "skin", "twacha", "त्वचा रोग विशेषज्ञ", "त्वचा", "स्किन", "डर्मेटोलॉजिस्ट"],
  "general medicine": ["general medicine", "general physician", "physician", "general doctor", "gp", "सामान्य चिकित्सक", "जनरल फिजिशियन", "फिजिशियन"],
  paediatrics: ["paediatrics", "pediatrics", "paediatrician", "pediatrician", "child specialist", "children's doctor", "bacchon ke doctor", "bachchon ke doctor", "बाल रोग विशेषज्ञ", "बच्चों के डॉक्टर", "बाल रोग"],
};

/* "cardiologist" / "दिल" → "cardiology". Longest synonym wins. undefined when nothing matches. */
export function canonicalSpecialization(text: string): string | undefined {
  const n = normalize(text);
  let best: { canon: string; len: number } | undefined;
  for (const [canon, words] of Object.entries(SPECIALIZATION_SYNONYMS)) {
    for (const w of words) {
      const nw = normalize(w);
      if ((n === nw || n.includes(nw)) && (!best || nw.length > best.len)) best = { canon, len: nw.length };
    }
  }
  return best?.canon;
}
