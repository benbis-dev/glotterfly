import { z } from "zod";

const pingSchema = z.object({ type: z.literal("glotterfly.ping") }).strict();
const startTranslationSchema = z
  .object({
    type: z.literal("translation.start"),
    targetLanguage: z.string().min(2).max(32),
    mode: z.enum(["bilingual", "translation-only"]),
  })
  .strict();
const inferenceRespondSchema = z
  .object({
    type: z.literal("inference.respond"),
    text: z.string().min(1).max(4000),
    targetLanguage: z.string().min(2).max(32),
  })
  .strict();
const stopTranslationSchema = z.object({ type: z.literal("translation.stop") }).strict();
const restoreSchema = z.object({ type: z.literal("translation.restore") }).strict();

export const runtimeMessageSchema = z.discriminatedUnion("type", [
  pingSchema,
  startTranslationSchema,
  stopTranslationSchema,
  restoreSchema,
  inferenceRespondSchema,
]);

export type RuntimeMessage = z.infer<typeof runtimeMessageSchema>;

export function parseRuntimeMessage(input: unknown): RuntimeMessage {
  return runtimeMessageSchema.parse(input);
}
