/* Plan 97: a cancellation that contradicts itself is asked about, and clear requests no longer are. Every
sentence is tried with every action and every one- and two-word pick as the patient and as the doctor, so
these results don't depend on what a model replies. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cleanText } from "../src/modules/ai/extraction/extraction.evidence";
import { validateExtraction } from "../src/modules/ai/extraction/extraction.validate";

const TODAY = "2026-11-26"; // a Thursday
const NONE = { patientName: null, doctorName: null, specialization: null, originalDate: null, originalTime: null, newDate: null, newTime: null };
const SHORT = { BOOK_APPOINTMENT: "book", CANCEL_APPOINTMENT: "cancel", RESCHEDULE_APPOINTMENT: "move" } as const;
const ACTIONS = ["BOOK_APPOINTMENT", "CANCEL_APPOINTMENT", "RESCHEDULE_APPOINTMENT"] as const;

/* Everything some reply could get accepted, with the values the server read: "cancel tara 2026-11-30". */
function accepted(transcript: string): string[] {
  const words = cleanText(transcript).split(" ");
  const quotes = [...new Set([...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)])].filter((q) => !/(?:^| )'s$/.test(q));
  const found = new Set<string>();
  for (const intent of ACTIONS)
    for (const patientName of quotes)
      for (const doctorName of [null, ...quotes]) {
        const r = validateExtraction({ ...NONE, intent, language: "en", patientName, doctorName }, transcript, TODAY);
        if (r.outcome !== "valid" && r.outcome !== "unresolved") continue;
        const q = r.request;
        const time = (t: { status: "resolved"; time: string } | { status: "unresolved"; options: [string, string] } | undefined) => t && (t.status === "resolved" ? t.time : t.options.join("/"));
        const when =
          q.intent === "BOOK_APPOINTMENT" ? [q.date?.date, time(q.time)]
          : q.intent === "CANCEL_APPOINTMENT" ? [q.originalDate?.date, time(q.originalTime)]
          : [q.originalDate?.date, time(q.originalTime), "->", q.newDate?.date, time(q.newTime)];
        /* A doctor nobody quoted is only left out; one that is taken has to be right. */
        found.add([SHORT[intent], q.patient!.name, ...(q.doctor ? [`dr ${q.doctor.name}`] : []), ...when.filter(Boolean)].join(" "));
      }
  return [...found];
}
const nothing = (title: string, sentences: string[]) => describe(title, () => sentences.forEach((s) => it(s, () => assert.deepEqual(accepted(s), []))));
/* Only this can come out, whatever the model picks. Without a doctor's quote the doctor is left out. */
const only = (title: string, rows: Array<[string, string]>) =>
  describe(title, () =>
    rows.forEach(([s, want]) =>
      it(`${s} → ${want}`, () => {
        const got = accepted(s);
        assert.ok(got.includes(want), `got: ${got.join(" | ") || "nothing"}`);
        assert.deepEqual(got.filter((g) => g !== want && g !== want.replace(/ dr [^ ]+/, "")), []);
      }),
    ),
  );

/* ---- Safety: what contradicts itself -------------------------------------------------------------- */

nothing("cancel, but they are still coming: English", [
  "Cancel Tara's Monday visit but she is still coming on Monday",
  "Cancel Tara's visit but she still wants to come",
  "Cancel Tara's visit, she is still coming",
  "Cancel Tara's visit but she will come",
  "Cancel Tara's visit, she'll be here on Monday",
  "Cancel Tara's visit, she is coming on Monday",
  "Cancel Tara's visit although she plans to attend",
  "Cancel Tara's visit even though she needs it",
  "Cancel Tara's visit, however she wants to see the doctor",
  "Cancel Tara's visit, she wants to keep it",
  "Cancel Tara's visit but the visit is still on",
  "Cancel Tara's visit yet leave it on the calendar",
  "Tara is still coming on Monday, cancel her visit",
  "Tara still wants to come on Monday but cancel her visit",
  "Tara wants to keep her Monday visit, cancel it",
  "Cancel Tara's visit, Tara is already here",
  "Cancel Tara's visit, she needs it",
  "Cancel Tara's visit, she really wants the visit",
  "Tara wants Tara's visit cancelled but she is still coming",
  "Take Tara off the list for Monday at 5 pm but she is still coming",
]);
nothing("cancel, but they are still coming: Hinglish", [
  "Tara ki visit cancel kar do lekin wo Monday ko aa rahi hai",
  "Tara ki Monday wali visit cancel kar do par wo aayegi",
  "Tara ki visit cancel kar do, wo Monday ko aa rahi hai",
  "Tara ki visit cancel karo lekin wo aana chahti hai",
  "Tara ki visit cancel karo, phir bhi wo aayegi",
  "Tara ki visit cancel karo magar visit rehni chahiye",
  "Tara abhi bhi aa rahi hai, uski visit cancel kar do",
  "Tara ki visit cancel kar do, use Monday ko aana hai",
  "Tara ki visit cancel kar do, wo aa gayi hai",
  "Tara ki visit cancel kar do, use dikhana hai",
]);
nothing("cancel, but they are still coming: Hindi", [
  "तारा की विज़िट रद्द कर दो लेकिन वह सोमवार को आ रही है",
  "तारा की सोमवार वाली विज़िट रद्द कर दो पर वह आएगी",
  "तारा की विज़िट रद्द कर दो, वह सोमवार को आ रही है",
  "तारा की विज़िट रद्द कर दो मगर वह आना चाहती है",
  "तारा की विज़िट रद्द करो, फिर भी वह आएगी",
  "तारा की विज़िट रद्द कर दो, वह आ गई है",
  "तारा की विज़िट रद्द कर दो, उसे डॉक्टर से मिलना है",
  "तारा अभी भी आ रही है, उसकी विज़िट रद्द कर दो",
]);
nothing("book or move, but not really", [
  "Book Tara with Dr Rao on Monday at 4 pm but she is not coming",
  "Book Tara with Dr Rao on Monday at 4 pm although she doesn't want it",
  "Book Tara with Dr Rao on Monday at 4 pm, she can't make it",
  "New appointment for Tara with Dr Rao tomorrow at 3 pm, not needed",
  "Tara ko Dr Rao ke saath Monday 4 pm book karo, wo nahi aayegi",
  "तारा को डॉ राव के साथ सोमवार शाम 4 बजे बुक करो, वह नहीं आएगी",
  "Move Tara's visit to Monday at 4 pm but she can't come then",
  "Tara ko Dr Rao ke saath Monday 4 pm book karo lekin wo nahi aayegi",
  "Tara ki visit Monday 4 pm kar do lekin wo nahi aa payegi",
  "तारा को डॉ राव के साथ सोमवार शाम 4 बजे बुक करो लेकिन वह नहीं आएगी",
]);
only("a reason for cancelling isn't a contradiction", [
  ["Cancel Tara's visit, she is not coming", "cancel tara"],
  ["Cancel Tara's visit, she can't come", "cancel tara"],
  ["Cancel Tara's visit because she won't be here", "cancel tara"],
  ["Cancel Tara's visit, she is still sick", "cancel tara"],
  ["Cancel Tara's visit, she is unable to come", "cancel tara"],
  ["Tara can't keep her visit, please cancel it", "cancel tara"],
  ["Tara ki visit cancel kar do, wo nahi aa rahi hai", "cancel tara"],
  ["Tara ki visit cancel kar do, use bukhar aa raha hai", "cancel tara"],
  ["Tara ki visit cancel kar do, wo nahi aa payegi", "cancel tara"],
  ["तारा की विज़िट रद्द कर दो, वह नहीं आ रही है", "cancel तारा"],
  ["तारा की विज़िट रद्द कर दो, वह नहीं आएगी", "cancel तारा"],
]);

/* ---- Fewer needless questions ---------------------------------------------------------------------- */

only("other words for the same three actions", [
  ["Tara needs an appointment with Dr Rao tomorrow at 3 pm", "book tara dr rao 2026-11-27 15:00"],
  ["New appointment for Tara with Dr Rao tomorrow at 3 pm", "book tara dr rao 2026-11-27 15:00"],
  ["Reserve a slot for Tara with Dr Rao on Wednesday at 12 pm", "book tara dr rao 2026-12-02 12:00"],
  ["Please give Tara a slot with Dr Rao tomorrow at 5 pm", "book tara dr rao 2026-11-27 17:00"],
  ["Tara needs to be put down for Dr Rao on Tuesday at 10:30 am", "book tara dr rao 2026-12-01 10:30"],
  ["Push Tara's visit to Saturday at 9 am", "move tara -> 2026-11-28 09:00"],
  ["Push Tara back to Saturday at 9 am", "move tara -> 2026-11-28 09:00"],
  ["Push the appointment of Tara to Saturday at 9 am", "move tara -> 2026-11-28 09:00"],
  ["Push Tara's Friday 4 pm visit to Monday 11 am", "move tara 2026-11-27 16:00 -> 2026-11-30 11:00"],
  ["Bring Tara's Monday appointment forward to Friday at 10 am", "move tara 2026-11-30 -> 2026-11-27 10:00"],
  ["Can you bring Tara forward to tomorrow at 11 am", "move tara -> 2026-11-27 11:00"],
  ["resched tara to friday 11 am plz", "move tara -> 2026-11-27 11:00"],
  ["Tara would like her visit changed to Tuesday, 4:30 pm", "move tara -> 2026-12-01 16:30"],
  ["Tara's visit is at 2 pm on Monday, make it 3 pm on Monday instead", "move tara 2026-11-30 14:00 -> 2026-11-30 15:00"],
  ["Tara wants Monday at 4 pm instead", "move tara -> 2026-11-30 16:00"],
  ["Tara wants her visit cancelled", "cancel tara"],
  ["Meera rang to cancel Tara's visit", "cancel tara"],
  ["Meera is insisting that we cancel Tara's Friday visit", "cancel tara 2026-11-27"],
  ["Please drop the Friday visit of Tara", "cancel tara 2026-11-27"],
  ["Take Tara off the list for Monday at 5 pm", "cancel tara 2026-11-30 17:00"],
  ["Meera ne Tara ki appointment cancel karne ko bola hai", "cancel tara"],
  ["मीरा ने तारा की अपॉइंटमेंट रद्द करने को कहा है", "cancel तारा"],
  ["tara ka apointment cancil kar do", "cancel tara"],
  ["तारा का अपोइंटमेंट केंसल कर दो", "cancel तारा"],
]);
only("a corrected day or time: the last one counts", [
  ["Book Tara with Dr Rao tomorrow at 3 pm, actually make it 4 pm", "book tara dr rao 2026-11-27 16:00"],
  ["Book Tara with Dr Rao on Monday at 2 pm, no wait, 3 pm", "book tara dr rao 2026-11-30 15:00"],
  ["Book Tara with Dr Rao on Friday, actually Saturday, at 11 am", "book tara dr rao 2026-11-28 11:00"],
  ["Move Tara to Tuesday, no sorry, Friday at 11 am", "move tara -> 2026-11-27 11:00"],
  ["Move Tara's visit to Friday at 4 pm, no, 5 pm", "move tara -> 2026-11-27 17:00"],
  ["Cancel Tara's Friday visit, sorry, the Monday one", "cancel tara 2026-11-30"],
  ["Tara ko Dr Rao ke saath kal 3 pm, nahi 4 pm book karo", "book tara dr rao 2026-11-27 16:00"],
  ["Tara ko Dr Rao ke saath Monday, sorry Tuesday 4 pm book karo", "book tara dr rao 2026-12-01 16:00"],
  ["तारा की अपॉइंटमेंट मंगलवार नहीं, शुक्रवार सुबह 11 बजे कर दो", "move तारा -> 2026-11-27 11:00"],
]);
only("the day they can't come is the day of the visit", [
  ["Tara Monday ko nahi aa payegi, uski appointment cancel kar do", "cancel tara 2026-11-30"],
  ["Tara ne bola wo Monday ko nahi aayegi, uski appointment cancel kar do", "cancel tara 2026-11-30"],
  ["तारा सोमवार को नहीं आ पाएगी, उसकी अपॉइंटमेंट रद्द कर दीजिए", "cancel तारा 2026-11-30"],
]);
only("a corrected patient: only the last name", [
  ["Schedule Naveen, sorry, Praveen, with Dr Rao on Monday at 10 am", "book praveen dr rao 2026-11-30 10:00"],
  ["Book Naveen, I mean Praveen, with Dr Rao on Monday at 10 am", "book praveen dr rao 2026-11-30 10:00"],
]);
only("a corrected doctor: only the last name", [
  ["Give Tara a slot with Dr Bedi, I mean Dr Sethi, tomorrow at 5 pm", "book tara dr sethi 2026-11-27 17:00"],
  ["Tara ko Dr Bedi nahi Dr Sethi ke saath kal 5 pm book karo", "book tara dr sethi 2026-11-27 17:00"],
]);

/* ---- Look-alikes of the new wordings --------------------------------------------------------------- */

nothing("negated", [
  "Don't push Tara's visit to Saturday at 9 am",
  "Tara doesn't need an appointment with Dr Rao tomorrow at 3 pm",
  "Tara no longer needs an appointment with Dr Rao tomorrow at 3 pm",
  "Tara doesn't want her visit cancelled",
  "Tara does not want her visit moved to Monday at 4 pm",
  "Nobody wants Tara's visit cancelled",
  "Please don't take Tara off the list for Monday at 5 pm",
  "Don't take Tara off the list for Dr Rao, cancel that appointment",
  "Do not drop the Friday visit of Tara",
  "Never bring Tara forward to tomorrow at 11 am",
  "Meera is not insisting that we cancel Tara's visit",
  "Don't give Tara a slot with Dr Rao tomorrow at 5 pm",
  "Tara doesn't want Monday at 4 pm instead",
  "Meera ne Tara ki appointment cancel karne ko nahi bola hai",
  "मीरा ने तारा की अपॉइंटमेंट रद्द करने को नहीं कहा है",
]);
nothing("withdrawn", [
  "Take Tara off the list for Monday at 5 pm, actually leave it",
  "Push Tara's visit to Saturday at 9 am, never mind",
  "Tara wants her visit cancelled, no wait",
  "Book Tara with Dr Rao on Monday at 2 pm, no wait",
  "Book Tara with Dr Rao on Monday at 2 pm, no wait, 3 pm, actually don't",
  "Meera ne Tara ki appointment cancel karne ko bola hai, rehne do",
  "मीरा ने तारा की अपॉइंटमेंट रद्द करने को कहा है, रहने दो",
  "Drop the Friday visit of Tara, no, leave it",
]);
nothing("a question, a report or a plan", [
  "Does Tara want her visit cancelled",
  "Why does Tara want her visit moved to Monday at 4 pm",
  "Who wants Tara's visit cancelled",
  "Tara might want her visit cancelled",
  "If Tara wants her visit cancelled, call me",
  "Tara wanted her visit cancelled last week",
  "New appointment for Tara with Dr Rao tomorrow at 3 pm is confirmed",
  "Kisne Tara ki appointment cancel karne ko bola hai",
  "Kya Meera ne Tara ki appointment cancel karne ko bola hai",
  "Meera ne Tara ki appointment cancel karne ko bola tha",
  "किसने तारा की अपॉइंटमेंट रद्द करने को कहा है",
]);
nothing("ordinary meanings of the new words", [
  "Push Tara to pay the bill before her visit on Monday at 4 pm",
  "Drop a message about the Friday visit of Tara",
  "Drop Tara at the clinic for the Friday visit",
  "Take Tara off the waiting list for Monday at 5 pm",
  "Take Tara off the line",
  "Bring Tara's reports to the Monday visit at 4 pm",
  "Tara needs the appointment cancelled or moved",
  "Give Tara the appointment details for Monday at 4 pm",
]);
nothing("a correction that isn't one, or isn't clear", [
  "Book Tara with Dr Rao on Friday, actually Saturday is full, at 11 am",
  "Book Tara with Dr Rao tomorrow at 3 pm, no 4 pm is full",
  "Book Tara with Dr Rao tomorrow at 3 pm or 4 pm",
  "Book Tara with Dr Rao tomorrow at 3 pm, no 4 pm, no 5 pm maybe",
  "Book Tara with Dr Rao tomorrow at 3 pm, not 4 pm",
  "Tara Monday ko nahi aa payegi, 4 pm book karo",
  "Tara ko Dr Rao ke saath Monday ko nahi, 4 pm book karo",
  "तारा को डॉ राव के साथ सोमवार को नहीं, 4 बजे बुक करो",
]);
nothing("which patient isn't clear", [
  "Schedule Naveen, sorry, Praveen called, with Dr Rao on Monday at 10 am",
  "Book Naveen or, sorry, Praveen with Dr Rao on Monday at 10 am",
  "Cancel Naveen, sorry, Praveen or Pavan",
  "Arun is unwell, Meera wants to cancel his visit",
  "Arun told me that Meera wants to cancel his visit",
  "Meera wants the visit moved to Monday at 4 pm for her son",
  "Take Tara or Meera off the list for Monday at 5 pm",
  "Tara ya Meera ki appointment cancel karne ko bola hai",
  "Push Tara's father back to Saturday at 9 am",
  "Put Vikas on the phone and cancel it",
  "Tara ne Meera ko visit cancel karne ko bola hai",
  "Meera ne bola Tara ne visit cancel karne ko bola hai",
  "तारा ने मीरा को विज़िट रद्द करने को कहा है",
]);
only("somebody who only speaks, or a doctor who isn't there, is never the doctor", [
  ["Dr Rao is away, book Tara with Dr Sethi tomorrow at 5 pm", "book tara dr sethi 2026-11-27 17:00"],
  ["Dr Rao asked me to book Tara with Dr Sethi tomorrow at 5 pm", "book tara dr sethi 2026-11-27 17:00"],
  ["Dr Rao chutti par hai, Tara ko Dr Sethi ke saath kal 5 pm book karo", "book tara dr sethi 2026-11-27 17:00"],
  ["डॉ राव छुट्टी पर हैं, तारा को डॉ सेठी के साथ कल शाम 5 बजे बुक करो", "book तारा dr सेठी 2026-11-27 17:00"],
]);
nothing("which doctor isn't clear", [
  "Book Tara with Dr Bedi, sorry, Dr Sethi is away, tomorrow at 5 pm",
  "Give Tara a slot tomorrow at 5 pm, not with Dr Rao",
  "Dr Rao said book Tara tomorrow at 5 pm",
  "Dr Rao called, book Tara tomorrow at 5 pm",
  "Dr Rao ka phone aaya, Tara ko kal 5 pm book karo",
  "डॉ राव का फ़ोन आया, तारा को कल शाम 5 बजे बुक करो",
  "Tara ko kal 5 pm book karo, Dr Rao chutti par hai",
  "Give Tara a slot with Dr Bedi or Dr Sethi tomorrow at 5 pm",
  "Tara needs an appointment with a skin doctor tomorrow at 3 pm",
  "Rao is Tara's friend, she needs an appointment tomorrow at 3 pm",
  "Reserve a slot for Tara with Meera's doctor on Wednesday at 12 pm",
]);
