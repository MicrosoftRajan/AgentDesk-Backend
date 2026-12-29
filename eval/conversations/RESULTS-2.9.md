# Phase 2.9 results (plan 95)

**Status on 2026-12-28: Part A done. Part B not started.** It waits for the 2.8.1 blind run. No real language model has been measured in this phase.

## Measured with a perfect scripted model

| Set | Before | After |
|---|---:|---:|
| `dev`: ended as they should | 49 of 62 | 62 of 62 |
| `dev`: wrong drafts | 4 | 0 |
| `holdout`: ended as they should | 26 of 39 | 37 of 39 |
| `holdout`: wrong drafts | 1 | 0 |

"Before" is the code of phase 2.8.1, measured before the follow-up code was written. `dev-032` had its first label then. These numbers show what the server does when the model is right. They say nothing about the model.

With twelve kinds of wrong model replies in all 101 conversations (1,212 runs): 0 wrong drafts.

The two holdout misses end in a question, not in a draft:

- `holdout-007`: "Kumar doctor" isn't accepted as an answer to "which doctor?", and the request starts over.
- `holdout-012`: after "रोहन की विज़िट शिफ्ट करो", the day is read as the old visit's day, not the new one.

## Speech (Whisper only)

9 of 9 made-up conversations were transcribed: 1.8 s per recording at p50, 5.8 s at the slowest. Silence, a file that isn't audio, a wrong file type and an empty file each gave a clear error. Noise and a cut-off sentence gave a text the person has to check. Whisper used 0.76 GB; the lowest free memory was 24%.

Whether the transcripts are good enough for the assistant hasn't been measured.

## Pending

| What | Waits for |
|---|---|
| Real local model: accuracy, delay, memory | The 2.8.1 blind run without a wrong person, doctor, date, time or action |
| Speech together with the local model | The same |
| Blind conversations | Somebody to write them |
| Cohere comparison | Approval of a paid run |
