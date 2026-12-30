import { z } from "zod";

const pingSchema = z.object({ type: z.literal("glotterfly.ping") }).strict();
// Canonical BCP 47 language[-script][-region] only, for example "fi",
// "fi-FI" or "zh-Hant-TW". The value is interpolated into model
// instructions, so it must never be able to carry instruction text.
export const targetLanguageSchema = z
  .string()
  .regex(/^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/);
const startTranslationSchema = z
  .object({
    type: z.literal("translation.start"),
    targetLanguage: targetLanguageSchema,
    mode: z.enum(["bilingual", "translation-only"]),
  })
  .strict();
const inferenceRespondSchema = z
  .object({
    type: z.literal("inference.respond"),
    text: z.string().min(1).max(4000),
    targetLanguage: targetLanguageSchema,
  })
  .strict();
// Synthetic variant only: the popup asks the privileged background
// to run the fake native companion pipeline on the tab the user
// acted on. The message carries a tab id and a canonical language
// tag only, never page text, a URL, a host name or a provider choice.
const syntheticTranslatePageSchema = z
  .object({
    type: z.literal("synthetic.translatePage"),
    tabId: z.number().int().nonnegative(),
    targetLanguage: targetLanguageSchema,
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
  syntheticTranslatePageSchema,
]);

export type RuntimeMessage = z.infer<typeof runtimeMessageSchema>;

export function parseRuntimeMessage(input: unknown): RuntimeMessage {
  return runtimeMessageSchema.parse(input);
}
