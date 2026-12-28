/* Plan 96: the made-up clinic for `npm run dev:local-ai`. No real person: the same names as the test clinic. */
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const slug = (name: string) => name.toLowerCase().replace(/[^a-z]+/g, ".");
const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;

export const STAFF = [
  { n: 101, name: "Admin One", role: "admin", email: "admin@agentdesk.test" },
  { n: 102, name: "Admin Two", role: "admin", email: "admin2@agentdesk.test" },
  { n: 103, name: "Desk One", role: "receptionist", email: "desk@agentdesk.test" },
] as const;
const DOCTORS = [
  { n: 21, name: "Anita Rao", kind: "Cardiology" },
  { n: 22, name: "Bharat Kumar", kind: "Dermatology" },
  { n: 23, name: "Vivek Sharma", kind: "Orthopaedics" },
  { n: 24, name: "Neeta Sharma", kind: "Paediatrics" },
];
const PATIENTS = ["Rohan Malhotra", "Arjun Nair", "Arjun Pillai", "Geeta Joshi", "Gita Kapoor", "Kavya Menon", "Ramesh Gupta"];
/* Plan 98: these two can sign in. Their number is their place in PATIENTS. */
export const PATIENT_LOGINS = [
  { n: 6, name: "Kavya Menon", email: "kavya@agentdesk.test" }, // two visits
  { n: 1, name: "Rohan Malhotra", email: "rohan@agentdesk.test" }, // one visit
] as const;
/* patient, doctor, which open day from tomorrow (0 = the first), start and end */
const VISITS: Array<[number, number, number, string, string]> = [
  [1, 21, 0, "10:00", "10:30"],
  [2, 22, 1, "11:00", "11:30"],
  [3, 21, 0, "12:00", "12:30"],
  [6, 21, 0, "15:00", "15:30"],
  [6, 22, 1, "16:00", "16:30"],
];

/* The next days the clinic is open (Monday to Saturday), from tomorrow in India. */
export function openDays(now: Date, count: number): string[] {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const day = new Date(`${today}T00:00:00Z`);
  const days: string[] = [];
  while (days.length < count) {
    day.setUTCDate(day.getUTCDate() + 1);
    if (day.getUTCDay() !== 0) days.push(day.toISOString().slice(0, 10));
  }
  return days;
}

export function seedSql(passwordHash: string, now: Date): string {
  const logins = [...STAFF.map((s) => ({ ...s })), ...DOCTORS.map((d) => ({ n: 100 + d.n, name: d.name, role: "doctor", email: `${slug(d.name)}@agentdesk.test` })), ...PATIENT_LOGINS.map((p) => ({ n: 200 + p.n, name: p.name, role: "patient", email: p.email }))];
  const loginOf = (n: number) => (PATIENT_LOGINS.some((p) => p.n === n) ? `'${uuid(200 + n)}'` : "null");
  const days = openDays(now, 2);
  const rows = (list: string[]) => list.join(",\n  ");
  return `
insert into public.users (id, email, password_hash, email_verified_at) values
  ${rows(logins.map((l) => `('${uuid(l.n)}', ${quote(l.email)}, ${quote(passwordHash)}, now())`))};
insert into public.profiles (id, full_name, role) values
  ${rows(logins.map((l) => `('${uuid(l.n)}', ${quote(l.name)}, '${l.role}')`))};
insert into public.doctors (id, profile_id, specialization, qualification, experience_years, consultation_fee) values
  ${rows(DOCTORS.map((d) => `('${uuid(d.n)}', '${uuid(100 + d.n)}', ${quote(d.kind)}, 'MBBS', 10, 500)`))};
insert into public.doctor_schedules (doctor_id, day_of_week, start_time, end_time, slot_duration_minutes)
  select d.id, w, '09:00', '19:00', 30 from public.doctors d, generate_series(1, 6) w;
insert into public.patients (id, profile_id, full_name, phone, date_of_birth, gender) values
  ${rows(PATIENTS.map((name, i) => `('${uuid(i + 1)}', ${loginOf(i + 1)}, ${quote(name)}, '+91000000000${i + 1}', '1990-01-0${i + 1}', 'other')`))};
insert into public.appointments (patient_id, doctor_id, appointment_date, start_time, end_time, status, booked_by) values
  ${rows(VISITS.map(([p, d, day, from, to]) => `('${uuid(p)}', '${uuid(d)}', '${days[day]}', '${from}', '${to}', 'scheduled', '${uuid(103)}')`))};
`;
}

/* Plan 99: past visits, notes, prescriptions and one uploaded title, for a doctor's Ask AI. Dr Rao and Dr Kumar both
see Kavya Menon, each with their own visits and prescriptions. */
export const DOCTOR_LOGINS = [
  { about: "Heart doctor (Kavya Menon, Rohan Malhotra)", email: "anita.rao@agentdesk.test", patientId: uuid(6) },
  { about: "Skin doctor (Kavya Menon, Arjun Nair)", email: "bharat.kumar@agentdesk.test", patientId: uuid(6) },
] as const;
export function doctorSeedSql(now: Date): string {
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const past: Array<[number, number, number, number, string, string, string | null]> = [
    [301, 6, 21, 40, "completed", "Palpitations", "Metoprolol|25 mg|once a day|30 days"],
    [302, 6, 21, 120, "no_show", "Follow-up", null],
    [303, 6, 22, 60, "completed", "Rash on the arms", "Cetirizine|10 mg|at night|7 days"],
    [304, 1, 21, 20, "completed", "Chest pain", "Atorvastatin|20 mg|at night|30 days"],
  ];
  return `
update public.patients set medical_notes = ${quote("Kavya Menon is allergic to sulfa drugs. Asthma since childhood.\nFamily history:\nMother has diabetes\n\nBP 138/88 and pulse 92 at the last visit. Raat ko neend kam aati hai.")} where id = '${uuid(6)}';
update public.patients set medical_notes = ${quote("दिल की बीमारी पिता को थी। धूम्रपान नहीं करते। कोलेस्ट्रॉल 240 था।")} where id = '${uuid(1)}';
${past.map(([n, p, d, days, status, reason, rx]) => `insert into public.appointments (id, patient_id, doctor_id, appointment_date, start_time, end_time, status, reason, booked_by) values ('${uuid(n)}', '${uuid(p)}', '${uuid(d)}', '${ago(days)}', '10:00', '10:30', '${status}', ${quote(reason)}, '${uuid(103)}');${rx ? `
with p as (insert into public.prescriptions (appointment_id) values ('${uuid(n)}') returning id) insert into public.prescription_items (prescription_id, position, medicine, dose, frequency, duration) select id, 0, ${rx.split("|").map(quote).join(", ")} from p;` : ""}`).join("\n")}
insert into public.medical_records (patient_id, uploaded_by, title, record_type, record_date, file_name, mime_type, size_bytes, storage_key, status) values ('${uuid(6)}', '${uuid(206)}', 'ECG report', 'other', '${ago(41)}', 'ecg.pdf', 'application/pdf', 1000, 'made-up/ecg', 'ready');
`;
}
