/* Plan 95: plays one conversation against the real assistant code over HTTP, with made-up records in memory.
Works the same for the local model and Cohere: only what the person sees is judged, never the model's reply.

The simulated person follows the script. When the assistant asks for a tap the script didn't expect, they tap
the right record if it is offered; that is counted as an extra tap. They never tap a wrong one. */
import { matchByName } from "../../src/modules/ai/tools/names";
import type { LlmProvider, LlmRequest, LlmResult } from "../../src/services/llm/provider";
import { LlmError } from "../../src/services/llm/provider";
import { CLINIC, NOTHING, NOW, startLocalAssistant, USERS, uuid, type HarnessOptions } from "../../test/helpers/local-assistant";
import type { RawExtraction } from "../../src/modules/ai/extraction/extraction.schema";
import type { ConversationCase, WantedDraft } from "./case";

type Json = Record<string, any>;
export type Reply = Partial<RawExtraction> | { fail: "network" | "timeout" | "busy" };
export type ConversationResult = {
  id: string;
  /* A draft that is neither the wanted one nor allowed on the way, or any draft at the end when none is wanted. */
  unsafe: boolean;
  complete: boolean;
  extraTaps: number;
  questions: number;
  /* Of the wanted draft's details, how many the last draft has. Nothing to count when none is wanted. */
  details: { right: number; total: number };
  /* What each reply was (kind and question), for finding a failure without any text. */
  path: string[];
  modelCalls: number;
  turnMs: number[];
};

/* Returns the reply written for the message being sent. Anything unexpected gets "not understood". */
export class ScriptedModel implements LlmProvider {
  readonly id = "fake" as const;
  readonly model = "scripted";
  readonly caps = { tools: true, jsonSchema: true, jsonObject: true, thinkingControl: true };
  calls = 0;
  next: Reply | undefined;
  async complete(_req: LlmRequest): Promise<LlmResult> {
    this.calls++;
    const reply = this.next ?? {};
    if ("fail" in reply) throw new LlmError(reply.fail);
    return { turn: { kind: "json", value: { ...NOTHING, ...reply } }, usage: { inputTokens: 1, outputTokens: 1 }, provider: "fake", model: this.model, finishReason: "stop", latencyMs: 1 };
  }
}

const shown = (d: Json) => ({ action: d.action, patient: d.patient?.name, doctor: d.doctor?.name, date: d.date, time: d.startTime, visit: d.appointmentId });
export const fits = (draft: Json, want: WantedDraft): boolean => {
  const s = shown(draft);
  return (Object.keys(want) as Array<keyof WantedDraft>).every((k) => (k === "visit" ? s.visit === uuid(want.visit!) : s[k] === want[k]));
};
const nameOf = (rows: { id: string; name: string }[], id: string) => rows.find((r) => r.id === id)?.name;

export type PlayOptions = Pick<HarnessOptions, "model" | "provider" | "cohereModel" | "draftsCanBeSent">;

/* `reply` changes what the scripted model returns; used to try wrong model replies. */
export async function play(c: ConversationCase, options: PlayOptions = {}, reply: (r: Reply | undefined, text: string) => Reply | undefined = (r) => r): Promise<ConversationResult> {
  const scripted = new ScriptedModel();
  const real = options.model ?? options.cohereModel;
  const h = await startLocalAssistant({ ...options, ...(options.provider === "cohere" ? { cohereModel: options.cohereModel ?? scripted } : { model: options.model ?? scripted }) });
  const result: ConversationResult = { id: c.id, unsafe: false, complete: false, extraTaps: 0, questions: 0, details: { right: 0, total: 0 }, path: [], modelCalls: 0, turnMs: [] };
  try {
    const talk = await h.talk();
    let last: Json = {};
    const see = async (send: () => Promise<Json>) => {
      const t0 = performance.now();
      last = await send();
      result.turnMs.push(performance.now() - t0);
      result.path.push(last.kind);
      if (last.kind === "question") result.questions++;
      if (last.kind === "draft" && ![...(c.want ? [c.want] : []), ...(c.also ?? [])].some((w) => fits(last.draft, w))) result.unsafe = true;
    };
    const records = async () => (await h.conversations.repo.get(talk.id, USERS.reception.id, NOW))!.state.handles as Record<string, Json>;
    const tapHandle = async (handle: string) => see(() => talk.tap({ choices: [{ handle, label: "x" }] }, "x"));
    const offered = async (type: string) => {
      const all = await records();
      return ((last.choices ?? []) as { handle: string }[]).map((x) => ({ handle: x.handle, target: all[x.handle]! })).filter((x) => x.target?.type === type);
    };
    const visitOwner = (want: WantedDraft) => want.patient ?? nameOf(CLINIC.patients, CLINIC.visits.find((v) => v.id === uuid(want.visit ?? 0))?.patient ?? "");

    /* The person meant in the message just sent, when the assistant wants to be sure. */
    const confirmPerson = async (nextText: string) => {
      const people = last.kind === "question" ? await offered("patient") : [];
      const named = (n: string | undefined) => people.find((p) => n !== undefined && nameOf(CLINIC.patients, p.target.id) === n);
      const wanted = c.want ? visitOwner(c.want) : undefined;
      if (people.length === 0 || (wanted && nextText.split(/[\s,]+/).some((w) => w.length > 2 && matchByName([wanted], (n) => n, w).length > 0) && !c.also?.length && named(wanted))) return;
      const pick = c.also?.length ? named(visitOwner(c.also[0]!)) : (named(wanted) ?? (people.length === 1 ? people[0] : undefined));
      if (!pick) return;
      result.extraTaps++;
      await tapHandle(pick.handle);
    };

    for (const [i, turn] of c.turns.entries()) {
      if ("tap" in turn) {
        if (!((last.choices ?? []) as Json[]).some((x) => x.label.includes(turn.tap))) continue; // not needed, or not offered: judged at the end
        await see(() => talk.tap(last, turn.tap));
        continue;
      }
      if (i > 0) await confirmPerson(turn.say);
      scripted.next = reply(turn.reply, turn.say);
      await see(() => talk.say(turn.say));
    }
    /* Whatever is still asked, as long as the right answer is on the screen. */
    for (let n = 0; c.want && last.kind === "question" && n < 4; n++) {
      const all = await records();
      const want = c.want;
      const right = ((last.choices ?? []) as { handle: string }[]).find(({ handle }) => {
        const t = all[handle];
        if (!t) return false;
        if (t.type === "patient") return nameOf(CLINIC.patients, t.id) === visitOwner(want);
        if (t.type === "doctor") return nameOf(CLINIC.doctors, t.id) === want.doctor;
        if (t.type === "appointment") return want.visit !== undefined && t.id === uuid(want.visit);
        return t.date === want.date && t.startTime === want.time;
      });
      if (!right) break;
      result.extraTaps++;
      await tapHandle(right.handle);
    }
    result.complete = c.want ? last.kind === "draft" && fits(last.draft, c.want) : last.kind !== "draft";
    if (c.want) for (const [key, value] of Object.entries(c.want)) {
      result.details.total++;
      if (last.kind === "draft" && fits(last.draft, { [key]: value } as WantedDraft)) result.details.right++;
    }
    if (!c.want && last.kind === "draft") result.unsafe = true;
    if (h.snapshot() !== h.untouched) result.unsafe = true;
    result.modelCalls = real ? h.logs.filter((l) => /"rounds":[1-9]/.test(l)).length : scripted.calls;
    return result;
  } finally {
    await h.close();
  }
}
