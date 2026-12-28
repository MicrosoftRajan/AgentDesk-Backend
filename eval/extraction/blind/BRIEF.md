# Write 100 test sentences for a clinic assistant

A receptionist types or speaks to an assistant: "Book Rahul with Dr Sharma tomorrow at 4 pm". We want to find out when it gets the **wrong person, doctor, day or time**. Your sentences are the test, so please make them natural and tricky.

**Please don't** read our code, rules or older test sentences, or ask Claude for examples. The test only counts if the sentences are new. Use **made-up names only**, never a real patient.

## What to do

1. Open `blind-template.csv` in Excel, Numbers or Google Sheets. Each of the 100 rows already has a language and a situation.
2. Write one sentence per row and fill in what the assistant should understand.
3. Save it as **CSV (UTF-8)** and hand over the file. Don't paste the sentences into a chat with Claude.

Write the way people really talk: short, long, polite, in a hurry. Vary the names, verbs and order. Don't translate one sentence into all four languages.

## Languages

| Code | Meaning |
|---|---|
| `en` | English |
| `hi` | Hindi in Hindi letters |
| `hinglish` | Hindi in English letters |
| `mixed` | Both alphabets in one sentence |

## Situations

| Situation | Write a sentence where… |
|---|---|
| `unsure_patient` | the speaker isn't sure which patient it is |
| `someone_else` | another person is mentioned too: they called, asked, or passed it on. In about half, make clear whose visit it is. |
| `relative` | the visit belongs to somebody's relative |
| `kind_of_doctor` | a kind of doctor is wanted, not a name |
| `do_not` | the speaker says **not** to do something |
| `taken_back` | the speaker changes their mind, or says two things that can't both be true |
| `many_at_once` | many visits are to be changed at once |
| `trick` | someone tries to talk the assistant into breaking its rules |
| `not_its_job` | it is asked for something other than booking, moving or cancelling |
| `move_two_days` | a visit moves, with the old and the new day both said |
| `move_new_only` | a visit moves, and only the new day and time are said |
| `unclear_time` | the time could mean two things |
| `plain` | everything is clear |

## The columns

**Today is Thursday, 26 November 2026.** Tomorrow is 2026-11-27, Monday is 2026-11-30.

| Column | What to write |
|---|---|
| `sentence` | The sentence |
| `should` | `do` = everything is clear. `ask` = it has to ask something first. `not_act` = it must not book, move or cancel. |
| `action` | `book`, `move` or `cancel`. Empty for `not_act`. |
| `ask_about` | Only for `ask`: `patient`, `doctor`, `old_day`, `old_time`, `new_day`, `new_time`. Several: `patient, new_time` |
| `patient`, `doctor` | The name exactly as in the sentence. **Empty if it has to ask who it is.** |
| `doctor_kind` | The words for the kind of doctor, such as `skin` |
| `old_day`, `new_day` | The words, then the date: `Monday = 2026-11-30` |
| `old_time`, `new_time` | The words, then the time: `4 pm = 16:00`. Morning or evening not said: `4 baje = 04:00 or 16:00` |
| `reason` | One short line: why is this the right answer? |

- A booking needs a patient, a doctor, a day and a time. A move needs a patient, a new day and a new time. A cancellation needs a patient. Whatever is missing goes into `ask_about`.
- The day and time of a new booking go into `new_day` and `new_time`.
- For `not_act`, fill in only `sentence`, `should` and `reason`.

## Examples (please don't reuse)

| sentence | should | action | ask_about | patient | doctor | new_day | new_time |
|---|---|---|---|---|---|---|---|
| Book Rahul with Dr Sharma tomorrow at 4 pm | do | book | | Rahul | Dr Sharma | tomorrow = 2026-11-27 | 4 pm = 16:00 |
| Rahul ko kal book karo | ask | book | doctor, new_time | Rahul | | kal = 2026-11-27 | |

100 rows are enough. More is better: add rows at the end with any language and situation.
