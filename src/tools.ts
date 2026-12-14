import {
  ANSWERS_FILE,
  HANDOFF_FILE,
  MANUAL_FILE,
  QUESTIONS_FILE,
  appendBullet,
  loadAnswers,
  readIfExists,
  saveAnswers,
  stateFile,
  writeAtomic,
} from "./state.ts"
import { setNextStep } from "./drain.ts"
import { appendPlan, listPlans, loadPlan, savePlan, setPlanStatus } from "./plans.ts"

const schema = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})

// Registers the two tools the away mode needs: defer a human-only item, and leave the next step.
export function registerTools(ctx: any) {
  return ctx.tool.transform((editor: any) => {
    editor.add({
      name: "away_defer_question",
      description:
        "Record a question or human-only task instead of asking in chat. Away mode: never stop for the user; log it here and continue.",
      input: schema(
        {
          question: { type: "string", description: "What must be decided or done by the human." },
          context: { type: "string", description: "One line of context: file, task, why it blocks." },
          complexity: {
            type: "string",
            enum: ["simple", "manual_task"],
            description: "simple = needs a one-line answer; manual_task = human must do work on this machine.",
          },
        },
        ["question"],
      ),
      execute: async (input: any) => {
        const target =
          input.complexity === "manual_task"
            ? stateFile(ctx, MANUAL_FILE)
            : stateFile(ctx, QUESTIONS_FILE)
        const bullet = input.context ? `${input.question} — ${input.context}` : input.question
        appendBullet(target, target.endsWith(MANUAL_FILE) ? "Manual tasks" : "Deferred questions", bullet)
        return { content: [{ type: "text", text: `recorded in ${target}` }] }
      },
    })

    // The side channel: a parallel session (never in away mode, so the question
    // tool works there) collects the user's decision and queues it. The away
    // session is never interrupted: it takes the queue on its own next
    // continuation, and the entry is consumed once.
    editor.add({
      name: "away_answer",
      description:
        "Deliver the user's answer to one deferred question to the away session of this project. It picks the answer up on its next turn; nothing is interrupted.",
      input: schema(
        {
          question: { type: "string", description: "The deferred question, verbatim." },
          answer: { type: "string", description: "The user's decision, verbatim." },
        },
        ["question", "answer"],
      ),
      execute: async (input: any) => {
        const question = String(input.question ?? "").trim()
        const answer = String(input.answer ?? "").trim()
        if (!question || !answer) {
          return { content: [{ type: "text", text: "both question and answer are required" }] }
        }
        const queued = await loadAnswers(ctx)
        await saveAnswers(ctx, [...queued, { question, answer, at: Date.now() }])
        appendBullet(stateFile(ctx, ANSWERS_FILE), "Answers", `${question} — ${answer}`)
        return {
          content: [{ type: "text", text: `answer queued for the away session (${queued.length + 1} pending)` }],
        }
      },
    })

    editor.add({
      name: "away_next_step",
      description:
        "Store the single next action for the session that resumes after a drain. One line, imperative, no prose summary.",
      input: schema({ next: { type: "string", description: "Exact next action, one line." } }, ["next"]),
      execute: async (input: any) => {
        const file = stateFile(ctx, HANDOFF_FILE)
        const current = readIfExists(file)
        if (!current) return { content: [{ type: "text", text: "no handoff.md to update" }] }
        writeAtomic(file, setNextStep(String(input.next ?? ""), current))
        return { content: [{ type: "text", text: "handoff next step updated" }] }
      },
    })

    // Plan capsules: the verbose handoff. A planner writes the full context; an
    // executor reads the whole file before touching code. The plan is the
    // context, not a summary of it.
    editor.add({
      name: "away_plan_save",
      description:
        "Create or replace a plan capsule in the external away-state plans/ directory. Use this to hand a complete, verbose plan from one session to another; never compress the plan into a prompt.",
      input: schema(
        {
          id: { type: "string", description: "Stable plan id. Omit to derive one from the title." },
          title: { type: "string", description: "One-line plan title." },
          stream: { type: "string", description: "Workstream this plan belongs to." },
          body: {
            type: "string",
            description:
              "Full markdown body: goal, non-goals, constraints, decisions, rejected alternatives, file map, ordered steps, verification, open questions. Include every fact the executor cannot infer.",
          },
          status: {
            type: "string",
            enum: ["draft", "ready", "active", "blocked", "done"],
            description: "Lifecycle status. Only ready plans are dispatchable.",
          },
          base: { type: "string", description: "Commit the plan was written against." },
          scope: {
            type: "array",
            items: { type: "string" },
            description: "Paths the plan may touch.",
          },
          overwrite: {
            type: "boolean",
            description: "Replace an existing capsule. Default false: refuses to lose a plan.",
          },
        },
        ["title", "stream", "body"],
      ),
      execute: async (input: any) => {
        const saved = savePlan(ctx, {
          id: input.id,
          title: String(input.title ?? ""),
          stream: String(input.stream ?? ""),
          body: String(input.body ?? ""),
          status: input.status,
          base: input.base,
          scope: input.scope,
          overwrite: input.overwrite === true,
        })
        return { content: [{ type: "text", text: `plan ${saved.id} written to ${saved.path}` }] }
      },
    })

    editor.add({
      name: "away_plan_load",
      description:
        "Read a plan capsule in full. An executor's first action: do not summarize, follow the file.",
      input: schema({ id: { type: "string", description: "Plan id." } }, ["id"]),
      execute: async (input: any) => {
        const text = loadPlan(ctx, String(input.id ?? ""))
        return {
          content: [{ type: "text", text: text ?? `no plan ${String(input.id ?? "")}` }],
        }
      },
    })

    editor.add({
      name: "away_plan_list",
      description:
        "List plan capsules, newest first. Filter by stream and/or status; use status=ready to find dispatchable work.",
      input: schema(
        {
          stream: { type: "string", description: "Only this stream." },
          status: {
            type: "string",
            enum: ["draft", "ready", "active", "blocked", "done"],
            description: "Only this status.",
          },
        },
        [],
      ),
      execute: async (input: any) => {
        const plans = listPlans(ctx, { stream: input.stream, status: input.status })
        const lines = plans.length
          ? plans.map((p) => `${p.id} | ${p.status} | ${p.stream} | ${p.title} | ${p.updated}`)
          : ["no plans"]
        return { content: [{ type: "text", text: lines.join("\n") }] }
      },
    })

    editor.add({
      name: "away_plan_append",
      description:
        "Append one line to a plan section, default the execution log. Workers write only here; the planner owns the rest of the capsule.",
      input: schema(
        {
          id: { type: "string", description: "Plan id." },
          section: {
            type: "string",
            description: "Section heading to append under. Default: Execution log.",
          },
          text: { type: "string", description: "One line: what happened, the commit, the gate result." },
        },
        ["id", "text"],
      ),
      execute: async (input: any) => {
        const file = appendPlan(
          ctx,
          String(input.id ?? ""),
          String(input.section ?? "Execution log"),
          String(input.text ?? ""),
        )
        return { content: [{ type: "text", text: `appended to ${file}` }] }
      },
    })

    editor.add({
      name: "away_plan_status",
      description:
        "Move a plan capsule through draft|ready|active|blocked|done. Only status and updated change; the body stays as written.",
      input: schema(
        {
          id: { type: "string", description: "Plan id." },
          status: {
            type: "string",
            enum: ["draft", "ready", "active", "blocked", "done"],
            description: "New lifecycle status.",
          },
        },
        ["id", "status"],
      ),
      execute: async (input: any) => {
        const file = setPlanStatus(ctx, String(input.id ?? ""), String(input.status ?? ""))
        return { content: [{ type: "text", text: `plan marked ${String(input.status)}: ${file}` }] }
      },
    })
  })
}
