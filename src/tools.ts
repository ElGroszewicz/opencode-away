import {
  HANDOFF_FILE,
  MANUAL_FILE,
  QUESTIONS_FILE,
  appendBullet,
  readIfExists,
  stateFile,
  writeAtomic,
} from "./state.ts"
import { setNextStep } from "./drain.ts"

const schema = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})

// Registers the two tools the away mode needs: defer a human-only item, and leave the next step.
export function registerTools(ctx: any, getScope: () => Promise<"global" | "project">) {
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
        const scope = await getScope()
        const target =
          input.complexity === "manual_task"
            ? stateFile(ctx, scope, MANUAL_FILE)
            : stateFile(ctx, scope, QUESTIONS_FILE)
        const bullet = input.context ? `${input.question} — ${input.context}` : input.question
        appendBullet(target, target.endsWith(MANUAL_FILE) ? "Manual tasks" : "Deferred questions", bullet)
        return { content: [{ type: "text", text: `recorded in ${target}` }] }
      },
    })

    editor.add({
      name: "away_next_step",
      description:
        "Store the single next action for the session that resumes after a drain. One line, imperative, no prose summary.",
      input: schema({ next: { type: "string", description: "Exact next action, one line." } }, ["next"]),
      execute: async (input: any) => {
        const scope = await getScope()
        const file = stateFile(ctx, scope, HANDOFF_FILE)
        const current = readIfExists(file)
        if (!current) return { content: [{ type: "text", text: "no handoff.md to update" }] }
        writeAtomic(file, setNextStep(String(input.next ?? ""), current))
        return { content: [{ type: "text", text: "handoff next step updated" }] }
      },
    })
  })
}
