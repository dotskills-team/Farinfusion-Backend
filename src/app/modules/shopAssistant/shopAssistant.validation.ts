import { z } from "zod";

export const MAX_MESSAGE_LENGTH = 1000;
export const MAX_HISTORY_TURNS = 16;

export const shopAssistantChatZodSchema = z.object({
  message: z
    .string({ required_error: "message is required" })
    .trim()
    .min(1, "message cannot be empty")
    .max(MAX_MESSAGE_LENGTH, "message is too long"),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "model"]),
        text: z.string().trim().min(1).max(3000),
      }),
    )
    .max(MAX_HISTORY_TURNS, "history is too long")
    .optional(),
});
