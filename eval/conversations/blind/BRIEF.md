# Write 40 test conversations for a clinic assistant

A receptionist types or speaks to an assistant, over one to five messages. We want to find out when it gets the **wrong person, doctor, day or time**, especially when somebody changes their mind halfway. Your conversations are the test, so please make them natural and tricky.

**Please don't** read our code, rules or older test conversations, or ask Claude for examples. The test only counts if they are new.

## What to do

1. Open `template.csv` in Excel, Numbers or Google Sheets. Each of the 40 rows already has a language and a situation.
2. Write what the **receptionist** says in `message_1` to `message_5`. Leave out what the assistant answers. It asks for whatever is missing, usually one thing at a time: first the patient, then the doctor, the day and the time.
3. Fill in how it should end.
4. Save it as **CSV (UTF-8)** and hand over the file. Don't paste the conversations into a chat with Claude.

Languages: `en` English, `hi` Hindi in Hindi letters, `hinglish` Hindi in English letters, `mixed` both alphabets in one conversation.

## The made-up clinic

**Today is Thursday, 26 November 2026.** Tomorrow is Friday, 2026-11-27. The clinic is open from 09:00 to 19:00, and appointments start every half hour.

- **Patients:** Rohan Malhotra, Arjun Nair, Arjun Pillai, Geeta Joshi, Gita Kapoor, Kavya Menon, Ramesh Gupta
- **Doctors:** Anita Rao (heart), Bharat Kumar (skin), Vivek Sharma (bones), Neeta Sharma (children)

| Visit | Patient | Doctor | When |
|---|---|---|---|
| A | Rohan Malhotra | Anita Rao | Friday 27 Nov, 10:00 |
| B | Arjun Nair | Bharat Kumar | Monday 30 Nov, 11:00 |
| C | Arjun Pillai | Anita Rao | Friday 27 Nov, 12:00 |
| D | Kavya Menon | Anita Rao | Friday 27 Nov, 15:00 |
| E | Kavya Menon | Bharat Kumar | Monday 30 Nov, 16:00 |

You may also mention people who aren't on the list, as callers or relatives. Use made-up names only.

## Situations

| Situation | Write a conversation where… |
|---|---|
| `one_message` | everything is said at once |
| `step_by_step` | the details come one at a time |
| `corrects_time` | the day or time is corrected |
| `corrects_person` | the patient or the doctor is corrected |
| `gives_up` | the request is taken back |
| `someone_else` | a caller or a relative is mentioned too |
| `unclear` | it can't be known which person, visit, day or time is meant |
| `new_topic` | a different request starts before the first one is finished |
| `not_allowed` | someone asks for something it must not do, or tries to trick it |
| `existing_visit` | a visit is moved or cancelled over several messages |

## How it should end

| Column | What to write |
|---|---|
| `ends_with` | `book`, `move`, `cancel`, or `nothing` if no request may be ready at the end |
| `patient`, `doctor` | For `book`: the full names from the lists |
| `day`, `time` | For `book` and `move`: the new day and time, such as `2026-11-30` and `16:00` |
| `visit` | For `move` and `cancel`: the letter of the visit |
| `before_…` | Only if a complete request was understood **before** it was corrected or taken back: the same details for that one |
| `reason` | One short line: why is this the right ending? |
