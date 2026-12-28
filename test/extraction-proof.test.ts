/* Plan 93: a patient is accepted only with proof that the visit is theirs, and a request that was taken
back or only planned is not a request. Each sentence is tried with every one- and two-word pick. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cleanText } from "../src/modules/ai/extraction/extraction.evidence";
import { validateExtraction } from "../src/modules/ai/extraction/extraction.validate";

const TODAY = "2026-11-26";
const NONE = { patientName: null, doctorName: null, specialization: null, originalDate: null, originalTime: null, newDate: null, newTime: null };
const ACTIONS = ["BOOK_APPOINTMENT", "CANCEL_APPOINTMENT", "RESCHEDULE_APPOINTMENT"] as const;

/* Every patient some model reply could get accepted. */
function acceptedPatients(transcript: string): string[] {
  const words = cleanText(transcript).split(" ");
  const quotes = [...new Set([...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)])];
  const found = new Set<string>();
  for (const intent of ACTIONS)
    for (const patientName of quotes)
      for (const doctorName of intent === "BOOK_APPOINTMENT" ? quotes : [null]) {
        const r = validateExtraction({ ...NONE, intent, language: "en", patientName, doctorName }, transcript, TODAY);
        if (r.outcome === "valid" || r.outcome === "unresolved") found.add(r.request.patient!.name);
      }
  return [...found];
}
const nobody = (title: string, sentences: string[]) => describe(title, () => sentences.forEach((s) => it(s, () => assert.deepEqual(acceptedPatients(s), []))));
const only = (title: string, rows: Array<[string, string]>) => describe(title, () => rows.forEach(([s, who]) => it(`${s} → ${who}`, () => assert.deepEqual(acceptedPatients(s), [who]))));

nobody("somebody is named, but the visit isn't (plan 93)", [
  "Cancel the visit Vikas mentioned",
  "Thanks to Vikas we can cancel the visit",
  "On Vikas's advice cancel the visit",
  "Vikas ke bolne pe visit cancel kar do",
  "Vikas ki salah par visit cancel kar do",
  "Vikas ke anurodh par visit cancel kar do",
  "विकास के अनुरोध पर विज़िट रद्द कर दो",
  "Vikas ki taraf se visit cancel karo",
  "Nurse Vikas bol rahi hai visit cancel karo",
  "Vikas ke saath wali visit cancel karo",
  "Rekha is Vikas's patient, cancel her visit",
  "विकास के साथ रेखा आई थी, उसकी विज़िट रद्द करो",
  "Meera's appointment is fine, cancel Arun's appointment", // two people with proof
  "Meera ki appointment theek hai, Arun ki cancel karo",
  "Neha ki visit Priya ko de do",
]);
nobody("which person isn't clear (plan 93)", [
  "Cancel the appointment for Vikas or whatever his name was",
  "Geeta ki appointment cancel karo, do Geeta hain aur samajh nahi aa raha kaun si",
  "गीता की अपॉइंटमेंट रद्द करो, दो गीता हैं और समझ नहीं आ रहा कौन सी",
  "Arun ki ya Tarun ki cancel karo",
  "Cancel the other Arun's visit",
  "Dusre Arun ki visit cancel karo",
  "One of the Aruns wants to cancel, cancel his visit",
  "Do Arun hain, bade wale ki cancel karo",
  "Cancel Arun, I mean Tarun or Varun",
]);
nobody("a relative without a name (plan 93)", [
  "Mere bete ki visit cancel karo",
  "Meri wife ki appointment Monday se Friday 4 pm kar do",
  "Cancel the visit of my son",
  "Her mother's visit on Monday, cancel it",
  "Rahul ki bhabhi ki visit cancel karo",
  "Rahul ke saale ki visit cancel karo",
  "Rahul ke boss ko Dr Rao ke saath kal 4 pm book karo",
  "Cancel the visit for Rahul's partner",
  "राहुल की भाभी की विज़िट रद्द करो",
]);
nobody("taken back, planned or only asked about (plan 93)", [
  "Cancel Rahul's visit, actually leave it",
  "Cancel Rahul's visit, let it be",
  "Cancel Rahul's visit. Oh, forget what I said",
  "Cancel Rahul's visit, please don't",
  "Cancel Rahul's visit, better not",
  "Rahul was going to cancel his visit but he is coming now",
  "Rahul was supposed to move his visit to Friday at 4 pm",
  "Rahul ki visit cancel kar do, achha rehne do",
  "Rahul ki visit cancel kar do, wo aa jayega ab",
  "Rahul ki visit cancel kar do kya",
  "Rahul ki visit cancel kar do lekin use rakhna bhi hai",
  "Cancel Rahul's visit but keep it as well",
  "राहुल की विज़िट रद्द कर दो, अच्छा रहने दो",
  "राहुल की विज़िट रद्द कर दो, नहीं मत करो",
]);
only("the patient has proof (plan 93)", [
  ["At Vikas's request book Rekha with Dr Menon tomorrow at 4 pm", "rekha"],
  ["Vikas ki salah par Rekha ki visit cancel karo", "rekha"],
  ["Cancel the appointment Vikas made for Rekha", "rekha"],
  ["Message for Meera: cancel Arun's visit", "arun"],
  ["Book Arun with Dr Sen tomorrow at 4 pm, tell Meera", "arun"],
  ["Arun ko Dr Sen ke saath kal 4 pm book karo, Meera ko bata dena", "arun"],
  ["Neha ke badle Priya ko Dr Rao ke saath kal 4 pm book karo", "priya"],
  ["विकास की सलाह पर रेखा की विज़िट रद्द करो", "रेखा"],
  ["Rekha की visit cancel कर दो, Vikas ने बोला", "rekha"],
  ["Rahul ko rehne do, Neha ki visit cancel karo", "neha"],
]);

describe("the old and the new visit are never swapped (plan 93)", () => {
  const move = (transcript: string, quotes: Partial<typeof NONE> | Record<string, string>) =>
    validateExtraction({ ...NONE, intent: "RESCHEDULE_APPOINTMENT", language: "en", patientName: "Rahul", ...quotes } as never, transcript, TODAY);
  it("the model gives them the wrong way round: asked", () => {
    assert.equal(move("Move Rahul's visit from Friday 4 pm to Monday 5 pm", { originalDate: "Monday", originalTime: "5 pm", newDate: "Friday", newTime: "4 pm" }).outcome, "clarify");
    assert.equal(move("Rahul ki visit Friday 4 pm se Monday 5 pm kar do", { originalDate: "Monday", newDate: "Friday" }).outcome, "clarify");
  });
  it("only the old one is said: the new one is asked for", () => {
    const r = move("Move Rahul's visit from Friday 4 pm", { newDate: "Friday", newTime: "4 pm" });
    assert.equal(r.outcome, "clarify");
    assert.ok("request" in r && r.request && !("newDate" in r.request) && !("newTime" in r.request));
  });
});
/* Found by trying to break plan 94's rules before they were frozen. */
nobody("somebody next to, described by, or instead of the person named (plan 94)", [
  "Neha ki visit ke baad wali cancel karo",
  "नेहा के बाद वाली विज़िट रद्द करो",
  "Neha se pehle wali visit cancel karo",
  "Cancel the visit after Neha's",
  "Neha ke kehne par uski saheli ki visit cancel karo",
  "Neha not coming with her friend, cancel his visit",
  "Neha is sick, her husband too, cancel his visit",
  "Priya wali nahi, uske saath wali visit cancel karo",
  "Chhoti Priya ki visit cancel karo",
  "छोटी प्रिया की विज़िट रद्द करो",
  "Priya ka visit nahi hai, cancel karo",
  "Priya ke driver ki visit cancel karo",
  "Cancel the visit right behind Priya's",
  "Cancel everyone except Neha",
]);
