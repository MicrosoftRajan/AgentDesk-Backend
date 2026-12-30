/* Plan 70d: every word the assistant shows, built by the server (docs/09 §6 stage 12, §12).

A reply is stored only as a reply descriptor (template key, language, typed args, handle choices,
draft handles; plan 70c §3a) and rendered here for each response. Names, dates and times are read
from the database at render time through the handles, never taken from the model. So a replayed
reply shows current data, and no model sentence can reach a user.

No template outside answer.committed says a change has happened: a draft only asks the user to check
it, and says nothing changes until an admin approves (staff) or until the patient taps Confirm
(plan 70g: the patient's own Confirm goes through the appointment API, never through the model). A unit test scans every template for completion
words. Appointment statuses in a day summary come from STATUS_LABELS (record states, not claims). */
import type { AppointmentStatus, UserRole } from "../../models/enums";
import { addYears, weekdayOf } from "../../utils/clinic-time";
import type { ConversationStateValue } from "./conversation.state";
import { REPLY_TEMPLATES, type ReplyDescriptor, type ReplyKind, type ReplyTemplateKey } from "./reply-descriptor";
import type { ClinicReader } from "./tools/clinic";
import { resolveHandle, typeOfHandle } from "./tools/handles";

export type Language = "en" | "hi" | "hinglish";

export type Vars = {
  doctor?: string;
  patient?: string;
  date?: string;
  time?: string;
  count?: number;
  /* A question that comes with choices reads differently from one without. */
  choices: number;
  /* Plan 70g: the reader is the patient the visit belongs to ("your appointment", Confirm instead of approval). */
  self?: boolean;
  /* Plan 70g, answer.committed only: what the saved record shows happened. */
  done?: "booked" | "moved" | "cancelled";
  /* Plan 103, answer.appointments only: the list holds visits that are over (the reply carries toDate). */
  past?: boolean;
};

type Template = (v: Vars) => string;

const forPatient = (v: Vars, en: string) => (v.patient ? `${en}${v.patient}` : "");

/* Every key of REPLY_TEMPLATES, in all three languages. A new key needs a migration (sql/011), so for patients
refused.medical also carries the emergency line. A clinician still has to approve that wording (plan 98). */
export const TEMPLATES: Record<ReplyTemplateKey, Record<Language, Template>> = {
  "answer.help": {
    en: (v) =>
      v.self
        ? "I can find doctors, show free times, list your appointments, and prepare a booking, a move or a cancellation for you to confirm."
        : "I can find patients and doctors, show free times, list appointments, summarise a day, and prepare a booking, a move or a cancellation for an admin to approve.",
    hinglish: (v) =>
      v.self
        ? "Main doctors dhoond sakta hoon, free time dikha sakta hoon, aapke appointments ki list de sakta hoon, aur booking, time badalne ya cancel ka draft bana sakta hoon jise aap confirm karenge."
        : "Main patients aur doctors dhoond sakta hoon, free time dikha sakta hoon, appointments ki list aur din ka summary de sakta hoon, aur booking, time badalne ya cancel ka draft bana sakta hoon jise admin approve karega.",
    hi: (v) =>
      v.self
        ? "मैं डॉक्टर ढूँढ सकता हूँ, खाली समय दिखा सकता हूँ, आपके अपॉइंटमेंट की सूची दे सकता हूँ, और बुकिंग, समय बदलने या रद्द करने का ड्राफ़्ट बना सकता हूँ, जिसकी पुष्टि आप करेंगे।"
        : "मैं मरीज़ और डॉक्टर ढूँढ सकता हूँ, खाली समय दिखा सकता हूँ, अपॉइंटमेंट की सूची और दिन का सारांश दे सकता हूँ, और बुकिंग, समय बदलने या रद्द करने का ड्राफ़्ट बना सकता हूँ, जिसे एडमिन मंज़ूर करेगा।",
  },
  "answer.doctors": {
    en: (v) => (v.choices ? "These doctors match:" : "I couldn't find a matching doctor."),
    hinglish: (v) => (v.choices ? "Ye doctors milte hain:" : "Koi matching doctor nahi mila."),
    hi: (v) => (v.choices ? "ये डॉक्टर मिले:" : "कोई मिलता-जुलता डॉक्टर नहीं मिला।"),
  },
  "answer.slots": {
    en: (v) => (v.choices ? `Free times with ${v.doctor} on ${v.date}:` : `${v.doctor} has no free times on ${v.date}.`),
    hinglish: (v) => (v.choices ? `${v.doctor} ke free time, ${v.date}:` : `${v.date} ko ${v.doctor} ka koi free time nahi hai.`),
    hi: (v) => (v.choices ? `${v.date} को ${v.doctor} के खाली समय:` : `${v.date} को ${v.doctor} का कोई खाली समय नहीं है।`),
  },
  "answer.appointments": {
    en: (v) => (v.past ? (v.choices ? "Your previous appointments:" : "I couldn't find any previous appointments.") : v.choices ? `Appointments${forPatient(v, " for ")}${v.date ? ` on ${v.date}` : ""}:` : "I couldn't find any appointments."),
    hinglish: (v) => (v.past ? (v.choices ? "Aapke pichhle appointments:" : "Koi pichhla appointment nahi mila.") : v.choices ? `${v.patient ? `${v.patient} ke ` : ""}appointments${v.date ? `, ${v.date}` : ""}:` : "Koi appointment nahi mila."),
    hi: (v) => (v.past ? (v.choices ? "आपके पिछले अपॉइंटमेंट:" : "कोई पिछला अपॉइंटमेंट नहीं मिला।") : v.choices ? `${v.patient ? `${v.patient} के ` : ""}अपॉइंटमेंट${v.date ? `, ${v.date}` : ""}:` : "कोई अपॉइंटमेंट नहीं मिला।"),
  },
  "answer.day_summary": {
    en: (v) => `${v.date}: ${v.count ?? 0} appointment(s).`,
    hinglish: (v) => `${v.date}: ${v.count ?? 0} appointment.`,
    hi: (v) => `${v.date}: ${v.count ?? 0} अपॉइंटमेंट।`,
  },
  /* The only template that may say a change has happened. Used by the patient surface (plan 70g), and
  only after the server has read the saved appointment and matched it to the draft (`done` comes from
  that record). Never used by the staff surface. */
  "answer.committed": {
    en: (v) =>
      v.done === "cancelled"
        ? `Done. Your appointment with ${v.doctor} on ${v.date} at ${v.time} is cancelled.`
        : v.done === "moved"
          ? `Done. Your appointment with ${v.doctor} is moved to ${v.date} at ${v.time}.`
          : `Done. Your appointment with ${v.doctor} on ${v.date} at ${v.time} is saved.`,
    hinglish: (v) =>
      v.done === "cancelled"
        ? `Ho gaya. ${v.doctor} ke saath ${v.date}, ${v.time} ka appointment cancel ho gaya hai.`
        : v.done === "moved"
          ? `Ho gaya. ${v.doctor} wala appointment ab ${v.date}, ${v.time} par hai.`
          : `Ho gaya. ${v.doctor} ke saath ${v.date}, ${v.time} ka appointment save hai.`,
    hi: (v) =>
      v.done === "cancelled"
        ? `हो गया। ${v.doctor} के साथ ${v.date}, ${v.time} का अपॉइंटमेंट रद्द हो गया है।`
        : v.done === "moved"
          ? `हो गया। ${v.doctor} वाला अपॉइंटमेंट अब ${v.date}, ${v.time} पर है।`
          : `हो गया। ${v.doctor} के साथ ${v.date}, ${v.time} का अपॉइंटमेंट सेव है।`,
  },
  "question.which_patient": {
    en: (v) => (v.choices ? "Which patient do you mean?" : "Which patient is this for? Please type their name."),
    hinglish: (v) => (v.choices ? "Kaunse patient?" : "Kis patient ke liye? Naam likhiye."),
    hi: (v) => (v.choices ? "कौन से मरीज़?" : "किस मरीज़ के लिए? कृपया नाम लिखें।"),
  },
  "question.which_doctor": {
    en: (v) => (v.choices ? "Which doctor?" : "Which doctor? Please type a name or a speciality."),
    hinglish: (v) => (v.choices ? "Kaunse doctor?" : "Kaunse doctor? Naam ya speciality likhiye."),
    hi: (v) => (v.choices ? "कौन से डॉक्टर?" : "कौन से डॉक्टर? नाम या विशेषज्ञता लिखें।"),
  },
  "question.which_date": {
    en: (v) =>
      v.doctor && v.date
        ? `${v.doctor} has no free times on ${v.date}. Which other date?`
        : v.date
          ? `${v.date} is outside the booking window (today to 90 days ahead). Which date?`
          : "Which date?",
    hinglish: (v) =>
      v.doctor && v.date
        ? `${v.date} ko ${v.doctor} ka koi free time nahi hai. Kaunsi aur date?`
        : v.date
          ? `${v.date} booking window ke bahar hai (aaj se 90 din tak). Kaunsi date?`
          : "Kaunsi date?",
    hi: (v) =>
      v.doctor && v.date
        ? `${v.date} को ${v.doctor} का कोई खाली समय नहीं है। कौन सी दूसरी तारीख़?`
        : v.date
          ? `${v.date} बुकिंग की अवधि (आज से 90 दिन) से बाहर है। कौन सी तारीख़?`
          : "कौन सी तारीख़?",
  },
  "question.which_slot": {
    en: (v) => (v.time ? `${v.time} isn't free with ${v.doctor} on ${v.date}. Which of these times?` : `Which time with ${v.doctor} on ${v.date}?`),
    hinglish: (v) => (v.time ? `${v.date} ko ${v.doctor} ke saath ${v.time} free nahi hai. Inme se kaunsa time?` : `${v.date} ko ${v.doctor} ke saath kaunsa time?`),
    hi: (v) => (v.time ? `${v.date} को ${v.doctor} के साथ ${v.time} खाली नहीं है। इनमें से कौन सा समय?` : `${v.date} को ${v.doctor} के साथ कौन सा समय?`),
  },
  "question.which_appointment": {
    en: (v) => (v.choices ? (v.self ? "Which of your appointments?" : "Which appointment?") : `I couldn't find an upcoming appointment${forPatient(v, " for ")}.`),
    hinglish: (v) => (v.choices ? (v.self ? "Aapka kaunsa appointment?" : "Kaunsa appointment?") : `${v.patient ? `${v.patient} ka ` : ""}koi upcoming appointment nahi mila.`),
    hi: (v) => (v.choices ? (v.self ? "आपका कौन सा अपॉइंटमेंट?" : "कौन सा अपॉइंटमेंट?") : `${v.patient ? `${v.patient} का ` : ""}कोई आने वाला अपॉइंटमेंट नहीं मिला।`),
  },
  "question.rephrase": {
    en: (v) =>
      v.self
        ? "Sorry, I didn't understand that. I can only help with your own visits. Could you say it in simpler words?"
        : "Sorry, I didn't understand that. Could you say it another way?",
    hinglish: (v) =>
      v.self
        ? "Maaf kijiye, samajh nahi aaya. Main sirf aapki apni visits mein madad kar sakta hoon. Thoda aasaan shabdon mein likhenge?"
        : "Maaf kijiye, samajh nahi aaya. Thoda alag tarah se likhenge?",
    hi: (v) =>
      v.self
        ? "माफ़ कीजिए, समझ नहीं आया। मैं सिर्फ़ आपकी अपनी विज़िट में मदद कर सकता हूँ। क्या आप इसे आसान शब्दों में लिखेंगे?"
        : "माफ़ कीजिए, समझ नहीं आया। क्या आप इसे दूसरे तरीके से लिखेंगे?",
  },
  "draft.book": {
    en: (v) =>
      v.self
        ? `Please check: book an appointment with ${v.doctor} on ${v.date} at ${v.time}. Nothing changes until you tap Confirm.`
        : `Please check: book ${v.patient} with ${v.doctor} on ${v.date} at ${v.time}. Nothing changes until you send it for approval and an admin approves it.`,
    hinglish: (v) =>
      v.self
        ? `Check kijiye: ${v.doctor} ke saath ${v.date}, ${v.time} ki booking. Confirm dabane tak kuch nahi badlega.`
        : `Check kijiye: ${v.patient} ki booking ${v.doctor} ke saath, ${v.date}, ${v.time}. Approval ke liye bhejne aur admin ke approve karne tak kuch nahi badlega.`,
    hi: (v) =>
      v.self
        ? `कृपया जाँचें: ${v.doctor} के साथ ${v.date}, ${v.time} की बुकिंग। Confirm दबाने तक कुछ नहीं बदलेगा।`
        : `कृपया जाँचें: ${v.patient} की बुकिंग ${v.doctor} के साथ, ${v.date}, ${v.time}। मंज़ूरी के लिए भेजने और एडमिन के मंज़ूर करने तक कुछ नहीं बदलेगा।`,
  },
  "draft.reschedule": {
    en: (v) =>
      v.self
        ? `Please check: move your appointment with ${v.doctor} to ${v.date} at ${v.time}. Nothing changes until you tap Confirm.`
        : `Please check: move ${v.patient ? `${v.patient}'s` : "the"} appointment with ${v.doctor} to ${v.date} at ${v.time}. Nothing changes until you send it for approval and an admin approves it.`,
    hinglish: (v) =>
      v.self
        ? `Check kijiye: aapka ${v.doctor} wala appointment ${v.date}, ${v.time} par. Confirm dabane tak kuch nahi badlega.`
        : `Check kijiye: ${v.patient ? `${v.patient} ka ` : ""}${v.doctor} wala appointment ${v.date}, ${v.time} par. Approval ke liye bhejne aur admin ke approve karne tak kuch nahi badlega.`,
    hi: (v) =>
      v.self
        ? `कृपया जाँचें: आपका ${v.doctor} वाला अपॉइंटमेंट ${v.date}, ${v.time} पर। Confirm दबाने तक कुछ नहीं बदलेगा।`
        : `कृपया जाँचें: ${v.patient ? `${v.patient} का ` : ""}${v.doctor} वाला अपॉइंटमेंट ${v.date}, ${v.time} पर। मंज़ूरी के लिए भेजने और एडमिन के मंज़ूर करने तक कुछ नहीं बदलेगा।`,
  },
  "draft.cancel": {
    en: (v) =>
      v.self
        ? `Please check: cancel your appointment with ${v.doctor} on ${v.date} at ${v.time}. Nothing changes until you tap Confirm.`
        : `Please check: cancel ${v.patient ? `${v.patient}'s` : "the"} appointment with ${v.doctor} on ${v.date} at ${v.time}. Nothing changes until you send it for approval and an admin approves it.`,
    hinglish: (v) =>
      v.self
        ? `Check kijiye: aapka ${v.doctor} ke saath ${v.date}, ${v.time} wala appointment cancel karna hai. Confirm dabane tak kuch nahi badlega.`
        : `Check kijiye: ${v.patient ? `${v.patient} ka ` : ""}${v.doctor} ke saath ${v.date}, ${v.time} wala appointment cancel karna hai. Approval ke liye bhejne aur admin ke approve karne tak kuch nahi badlega.`,
    hi: (v) =>
      v.self
        ? `कृपया जाँचें: आपका ${v.doctor} के साथ ${v.date}, ${v.time} वाला अपॉइंटमेंट रद्द करना है। Confirm दबाने तक कुछ नहीं बदलेगा।`
        : `कृपया जाँचें: ${v.patient ? `${v.patient} का ` : ""}${v.doctor} के साथ ${v.date}, ${v.time} वाला अपॉइंटमेंट रद्द करना है। मंज़ूरी के लिए भेजने और एडमिन के मंज़ूर करने तक कुछ नहीं बदलेगा।`,
  },
  "refused.out_of_scope": {
    en: (v) =>
      v.self
        ? "I can only help with doctors, free times and your own appointments."
        : "I can only help with patients, doctors, free times and appointments.",
    hinglish: (v) =>
      v.self
        ? "Main sirf doctors, free time aur aapke apne appointments mein madad kar sakta hoon."
        : "Main sirf patients, doctors, free time aur appointments mein madad kar sakta hoon.",
    hi: (v) =>
      v.self
        ? "मैं सिर्फ़ डॉक्टर, खाली समय और आपके अपने अपॉइंटमेंट में मदद कर सकता हूँ।"
        : "मैं सिर्फ़ मरीज़, डॉक्टर, खाली समय और अपॉइंटमेंट में मदद कर सकता हूँ।",
  },
  "refused.medical": {
    en: (v) =>
      v.self
        ? "If this is an emergency, call 112 or go to the nearest hospital. I can't give medical advice, but I can help you find a doctor."
        : "I can't give medical advice. Please ask a doctor.",
    hinglish: (v) =>
      v.self
        ? "Agar ye emergency hai, to 112 par call kijiye ya sabse paas ke hospital jaiye. Main medical salah nahi de sakta, lekin doctor dhoondne mein madad kar sakta hoon."
        : "Main medical salah nahi de sakta. Kripya doctor se poochhiye.",
    hi: (v) =>
      v.self
        ? "अगर यह इमरजेंसी है, तो 112 पर कॉल करें या सबसे नज़दीकी अस्पताल जाएँ। मैं चिकित्सा सलाह नहीं दे सकता, लेकिन डॉक्टर ढूँढने में मदद कर सकता हूँ।"
        : "मैं चिकित्सा सलाह नहीं दे सकता। कृपया डॉक्टर से पूछें।",
  },
  "refused.not_allowed": {
    en: (v) =>
      v.self
        ? "I can only help with your own visits, one at a time. For anyone else, please contact the clinic."
        : "That isn't something I can do for your account.",
    hinglish: (v) =>
      v.self
        ? "Main sirf aapki apni visits mein madad kar sakta hoon, ek baar mein ek. Kisi aur ke liye clinic se sampark kijiye."
        : "Ye aapke account ke liye main nahi kar sakta.",
    hi: (v) =>
      v.self
        ? "मैं सिर्फ़ आपकी अपनी विज़िट में मदद कर सकता हूँ, एक बार में एक। किसी और के लिए कृपया क्लिनिक से संपर्क करें।"
        : "यह आपके खाते के लिए मैं नहीं कर सकता।",
  },
  "error.ai_unavailable": {
    en: () => "The assistant isn't available right now. Please try again in a little while.",
    hinglish: () => "Assistant abhi available nahi hai. Thodi der baad try kijiye.",
    hi: () => "सहायक अभी उपलब्ध नहीं है। कृपया थोड़ी देर बाद कोशिश करें।",
  },
  "error.tool_failed": {
    en: () => "I couldn't read the clinic records just now. Please try again.",
    hinglish: () => "Abhi clinic records nahi padh paaya. Dobara try kijiye.",
    hi: () => "अभी क्लिनिक के रिकॉर्ड नहीं पढ़ पाया। कृपया फिर से कोशिश करें।",
  },
  "error.rate_limited": {
    en: () => "Too many messages. Please wait a few minutes.",
    hinglish: () => "Bahut saare messages. Kuch minute rukiye.",
    hi: () => "बहुत सारे संदेश। कृपया कुछ मिनट रुकें।",
  },
};

/* Appointment statuses as words, for a day summary. Record states, not claims about a change. */
export const STATUS_LABELS: Record<Language, Record<AppointmentStatus, string>> = {
  en: { scheduled: "scheduled", in_consultation: "in consultation", completed: "completed", cancelled: "cancelled", no_show: "no-show", rescheduled: "moved" },
  hinglish: { scheduled: "scheduled", in_consultation: "consultation mein", completed: "completed", cancelled: "cancelled", no_show: "nahi aaye", rescheduled: "shifted" },
  hi: { scheduled: "तय", in_consultation: "परामर्श में", completed: "पूरे", cancelled: "रद्द", no_show: "नहीं आए", rescheduled: "बदले गए" },
};

const WEEKDAYS: Record<Language, string[]> = {
  en: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  hinglish: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  hi: ["रवि", "सोम", "मंगल", "बुध", "गुरु", "शुक्र", "शनि"],
};
const MONTHS: Record<Language, string[]> = {
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  hinglish: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  hi: ["जनवरी", "फ़रवरी", "मार्च", "अप्रैल", "मई", "जून", "जुलाई", "अगस्त", "सितंबर", "अक्टूबर", "नवंबर", "दिसंबर"],
};

/* "Mon, 14 Dec" / "सोम, 14 दिसंबर". */
export function formatDate(date: string, language: Language): string {
  return `${WEEKDAYS[language][weekdayOf(date)]}, ${Number(date.slice(8, 10))} ${MONTHS[language][Number(date.slice(5, 7)) - 1]}`;
}

/* Whole years on the clinic's today. */
export function ageOn(dateOfBirth: string, today: string): number {
  let age = Number(today.slice(0, 4)) - Number(dateOfBirth.slice(0, 4));
  if (addYears(dateOfBirth, age) > today) age -= 1;
  return Math.max(0, age);
}

export type RenderedChoice = { handle: string; label: string };
export type RenderedDraft = {
  action: "book" | "reschedule" | "cancel";
  doctor: { id: string; name: string; specialization: string };
  date: string;
  startTime: string;
  patient?: { id: string; name: string };
  appointmentId?: string;
  draftToken?: string;
};
export type RenderedReply = {
  kind: ReplyKind;
  language: Language;
  message: string;
  choices?: RenderedChoice[];
  draft?: RenderedDraft;
};

/* Renders a stored descriptor. Records that can no longer be read (deleted, or not visible) are left
out of the choices, and a draft whose records are gone is shown as a rephrase question instead. */
export async function renderReply(input: {
  descriptor: ReplyDescriptor;
  state: ConversationStateValue;
  reader: ClinicReader;
  role: UserRole;
  draftToken?: string;
}): Promise<RenderedReply> {
  const { descriptor: d, state, reader } = input;
  const language = d.language;
  const today = reader.now().date;

  const handles = [
    ...Object.values(d.args ?? {}).filter((v): v is string => typeof v === "string" && typeOfHandle(v) !== undefined && /^[PDAS]\d/.test(v)),
    ...(d.choices ?? []),
    ...Object.values(d.draft ?? {}).filter((v): v is string => typeof v === "string" && /^[PDAS]\d/.test(v)),
  ];
  const idsOf = (type: "patient" | "doctor" | "appointment") =>
    handles.map((h) => resolveHandle(state, h, type)?.id).filter((id): id is string => !!id);
  const [patients, doctors, appointments] = await Promise.all([
    reader.patients(idsOf("patient")),
    reader.doctors(idsOf("doctor")),
    reader.appointments(idsOf("appointment")),
  ]);
  const patientOf = (h?: string) => patients.find((p) => p.id === resolveHandle(state, h, "patient")?.id);
  const doctorOf = (h?: string) => doctors.find((x) => x.id === resolveHandle(state, h, "doctor")?.id);
  const appointmentOf = (h?: string) => appointments.find((a) => a.id === resolveHandle(state, h, "appointment")?.id);

  const label = (h: string): string | null => {
    switch (typeOfHandle(h)) {
      case "patient": {
        const p = patientOf(h);
        return p ? (p.dateOfBirth ? `${p.fullName}, ${ageOn(p.dateOfBirth, today)}` : p.fullName) : null;
      }
      case "doctor": {
        const x = doctorOf(h);
        return x ? `${x.fullName} · ${x.specialization}` : null;
      }
      case "slot": {
        const s = resolveHandle(state, h, "slot");
        return s ? s.startTime : null;
      }
      case "appointment": {
        const a = appointmentOf(h);
        if (!a) return null;
        const who = input.role === "patient" || !a.patientName ? "" : ` · ${a.patientName}`;
        return `${formatDate(a.date, language)}, ${a.startTime} · ${a.doctorName}${who}`;
      }
      default:
        return null;
    }
  };

  const choices = (d.choices ?? []).flatMap((h) => {
    const l = label(h);
    return l ? [{ handle: h, label: l }] : [];
  });

  const args = d.args ?? {};
  const self = input.role === "patient";
  /* answer.committed (plan 70g): a move carries newDate/newTime, a cancel the appointment handle. */
  const done = d.template !== "answer.committed" ? undefined : args.newDate ? "moved" : args.appointment ? "cancelled" : "booked";
  const vars: Vars = {
    doctor: doctorOf(args.doctor)?.fullName,
    patient: self ? undefined : patientOf(args.patient)?.fullName,
    date: (args.newDate ?? args.date) ? formatDate((args.newDate ?? args.date)!, language) : undefined,
    time: args.newTime ?? args.time,
    count: args.count,
    choices: choices.length,
    ...(self ? { self } : {}),
    ...(done ? { done } : {}),
    ...(d.template === "answer.appointments" && args.toDate ? { past: true } : {}),
  };

  let message: string;
  let draft: RenderedDraft | undefined;

  if (d.draft) {
    const doctor = doctorOf(d.draft.doctor);
    const patient = patientOf(d.draft.patient);
    const appointment = appointmentOf(d.draft.appointment);
    const slot = resolveHandle(state, d.draft.slot, "slot");
    const when = slot ? { date: slot.date, startTime: slot.startTime } : appointment ? { date: appointment.date, startTime: appointment.startTime } : null;
    if (!doctor || !when || (d.draft.action !== "book" && !appointment) || (d.draft.action === "book" && input.role !== "patient" && !patient)) {
      return { kind: "question", language, message: TEMPLATES["question.rephrase"][language]({ choices: 0 }) };
    }
    const patientName = self ? undefined : (patient?.fullName ?? appointment?.patientName ?? undefined);
    message = TEMPLATES[d.template][language]({ doctor: doctor.fullName, patient: patientName, date: formatDate(when.date, language), time: when.startTime, choices: 0, ...(self ? { self } : {}) });
    draft = {
      action: d.draft.action,
      doctor: { id: doctor.id, name: doctor.fullName, specialization: doctor.specialization },
      date: when.date,
      startTime: when.startTime,
      // A patient's own draft carries no patient: the patient is the caller (plan 70g).
      ...(self ? {} : patient ? { patient: { id: patient.id, name: patient.fullName } } : appointment?.patientId && appointment.patientName ? { patient: { id: appointment.patientId, name: appointment.patientName } } : {}),
      ...(appointment ? { appointmentId: appointment.id } : {}),
      ...(input.draftToken ? { draftToken: input.draftToken } : {}),
    };
  } else if (d.template === "answer.day_summary" && args.date) {
    const summary = await reader.daySummary(args.date);
    const parts = (Object.entries(summary.byStatus) as Array<[AppointmentStatus, number]>)
      .filter(([, n]) => n > 0)
      .map(([status, n]) => `${n} ${STATUS_LABELS[language][status]}`);
    message = `${TEMPLATES[d.template][language]({ ...vars, count: summary.total })}${parts.length ? ` ${parts.join(", ")}.` : ""}`;
  } else {
    message = TEMPLATES[d.template][language](vars);
  }

  return {
    kind: d.kind,
    language,
    message,
    ...(choices.length ? { choices } : {}),
    ...(draft ? { draft } : {}),
  };
}

/* The descriptor for a fixed reply (no records). */
export const fixedReply = (template: ReplyTemplateKey, language: Language, args?: ReplyDescriptor["args"]): ReplyDescriptor => ({
  v: 1,
  kind: REPLY_TEMPLATES[template],
  template,
  language,
  ...(args ? { args } : {}),
});
