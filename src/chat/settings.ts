import { z } from 'zod';
import type { ChatModelId } from '../models';

export type { ChatModelId };

/**
 * Optional provider-side chat settings (also via `providerOptions.krutrim`).
 */
export type ChatSettings = {
  /**
   * How many chat completion choices to generate per input message.
   * You are billed for all generated tokens — keep `n` at `1` when possible.
   */
  n?: number;

  /**
   * Unique end-user identifier for abuse monitoring (OpenAI-compatible `user`).
   */
  user?: string;

  /**
   * Reasoning effort for reasoning models (provider-dependent).
   */
  reasoningEffort?: 'low' | 'medium' | 'high';

  /**
   * How to obtain schema-conforming JSON (`generateObject`, `streamObject`,
   * `Output.object`).
   * - `auto` (default): pick the strategy measured to work for this model
   *   (see `getModelCapabilities`); falls back to `json_schema` when the
   *   model was never probed.
   * - `json_schema`: OpenAI-style `response_format: json_schema`.
   * - `json_object`: `response_format: json_object` plus the schema in a
   *   system message.
   * - `tool`: force a single function call whose arguments are the object.
   */
  structuredOutputs?: 'auto' | 'json_schema' | 'json_object' | 'tool';

  /**
   * Request token usage in streams via `stream_options.include_usage`.
   * Default: on when the probe measured it as supported for this model,
   * otherwise off (the request is left unchanged).
   */
  streamUsage?: boolean;

  /**
   * Split inline `<think>…</think>` reasoning out of `content`.
   * - `auto` (default): follow the measured reasoning format for this model.
   * - `think-tags`: reasoning is wrapped in `<think>…</think>`.
   * - `think-tags-implicit`: the chat template already opened `<think>`;
   *   everything before the first `</think>` is reasoning.
   * - `off`: leave content untouched.
   */
  extractReasoning?: 'auto' | 'think-tags' | 'think-tags-implicit' | 'off';
};

export const chatSettingsSchema = z.object({
  n: z.number().min(1).max(128).nullish(),
  user: z.string().nullish(),
  reasoningEffort: z.enum(['low', 'medium', 'high']).nullish(),
  // snake_case passthrough for raw API fields if set via providerOptions
  reasoning_effort: z.enum(['low', 'medium', 'high']).nullish(),
  structuredOutputs: z.enum(['auto', 'json_schema', 'json_object', 'tool']).nullish(),
  streamUsage: z.boolean().nullish(),
  extractReasoning: z
    .enum(['auto', 'think-tags', 'think-tags-implicit', 'off'])
    .nullish(),
});

const usageSchema = z
  .object({
    completion_tokens: z.number().nullish(),
    prompt_tokens: z.number().nullish(),
    total_tokens: z.number().nullish(),
    prompt_tokens_details: z
      .object({ cached_tokens: z.number().nullish() })
      .nullish(),
    completion_tokens_details: z
      .object({ reasoning_tokens: z.number().nullish() })
      .nullish(),
  })
  .nullish();

export type ChatUsage = z.infer<typeof usageSchema>;

export const chatResponseSchema = z.object({
  id: z.string().nullish(),
  created: z.number().nullish(),
  model: z.string().nullish(),
  object: z.string().nullish(),
  system_fingerprint: z.string().nullish(),
  choices: z.array(
    z.object({
      index: z.number(),
      finish_reason: z.string().nullish(),
      logprobs: z.object({}).nullish(),
      message: z.object({
        content: z.string().nullish(),
        reasoning_content: z.string().nullish(),
        reasoning: z.string().nullish(),
        refusal: z.string().nullish(),
        role: z.string().nullish(),
        tool_calls: z
          .array(
            z.object({
              id: z.string().nullish(),
              type: z.literal('function'),
              function: z.object({
                name: z.string(),
                arguments: z.string(),
              }),
            }),
          )
          .nullish(),
      }),
    }),
  ),
  usage: usageSchema,
});

export const chatChunkSchema = z.union([
  z.object({
    id: z.string().nullish(),
    created: z.number().nullish(),
    model: z.string().nullish(),
    choices: z.array(
      z.object({
        delta: z
          .object({
            content: z.string().nullish(),
            reasoning: z.string().nullish(),
            reasoning_content: z.string().nullish(),
            role: z.string().nullish(),
            tool_calls: z
              .array(
                z.object({
                  index: z.number(),
                  id: z.string().nullish(),
                  type: z.literal('function').optional(),
                  function: z.object({
                    name: z.string().nullish(),
                    arguments: z.string().nullish(),
                  }),
                }),
              )
              .nullish(),
          })
          .nullish(),
        finish_reason: z.string().nullable().optional(),
        index: z.number(),
      }),
    ),
    usage: usageSchema,
  }),
  // In-stream error events. Not passthrough, so `'choices' in chunk` narrows.
  z.object({
    error: z
      .union([
        z.string(),
        z.object({ message: z.string().optional() }).passthrough(),
      ])
      .nullish(),
  }),
]);
