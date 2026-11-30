import {
  InvalidResponseDataError,
  type JSONSchema7,
  type LanguageModelV3,
  type LanguageModelV3CallOptions,
  type LanguageModelV3Content,
  type LanguageModelV3FinishReason,
  type LanguageModelV3StreamPart,
  type LanguageModelV3Usage,
  type SharedV3Warning,
} from '@ai-sdk/provider';
import {
  combineHeaders,
  createEventSourceResponseHandler,
  createJsonResponseHandler,
  generateId,
  isParsableJson,
  type ParseResult,
  parseProviderOptions,
  postJsonToApi,
} from '@ai-sdk/provider-utils';
import type { z } from 'zod';
import {
  getModelCapabilities,
  type ModelCapabilities,
} from '../capabilities';
import type { KrutrimConfig } from '../config';
import { krutrimFailedResponseHandler } from '../error';
import { resolveModelId } from '../models';
import { convertToChatMessages } from './convert-to-chat-messages';
import { prepareTools } from './prepare-tools';
import {
  type ChatModelId,
  type ChatSettings,
  type ChatUsage,
  chatChunkSchema,
  chatResponseSchema,
  chatSettingsSchema,
} from './settings';
import { splitThinkTags, ThinkTagSplitter } from './think-tags';
import { getResponseMetadata, mapFinishReason } from './utils';

/** Name of the synthetic tool used for `structuredOutputs: 'tool'`. */
export const JSON_TOOL_NAME = 'json';

type StructuredMode = 'json_schema' | 'json_object' | 'tool' | 'none';
type ReasoningMode = 'off' | 'think-tags' | 'think-tags-implicit';

type CallPlan = {
  args: Record<string, unknown>;
  warnings: SharedV3Warning[];
  structuredMode: StructuredMode;
  reasoningMode: ReasoningMode;
};

function convertUsage(usage: ChatUsage | undefined): LanguageModelV3Usage {
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens ?? undefined;
  const cacheRead = usage?.prompt_tokens_details?.cached_tokens ?? undefined;
  const input = usage?.prompt_tokens ?? undefined;
  const output = usage?.completion_tokens ?? undefined;
  return {
    inputTokens: {
      total: input,
      noCache: input != null && cacheRead != null ? input - cacheRead : undefined,
      cacheRead,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: output,
      text: output != null && reasoning != null ? output - reasoning : undefined,
      reasoning,
    },
  };
}

function hasImageInput(options: LanguageModelV3CallOptions): boolean {
  return options.prompt.some(
    (m) =>
      m.role === 'user' &&
      m.content.some((p) => p.type === 'file' && p.mediaType.startsWith('image/')),
  );
}

function measuredNote(caps: ModelCapabilities | undefined, key: keyof ModelCapabilities) {
  return `measured as "${String(caps?.[key])}" for this model by the Krutrim capability probe`;
}

export class KrutrimChatLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = 'v3';

  readonly modelId: string;
  readonly settings: ChatSettings;

  private readonly config: KrutrimConfig;
  private readonly resolvedModelId: string;

  constructor(
    modelId: ChatModelId,
    settings: ChatSettings,
    config: KrutrimConfig,
  ) {
    this.modelId = modelId;
    this.resolvedModelId = resolveModelId(String(modelId));
    this.settings = settings;
    this.config = config;
  }

  get provider(): string {
    return this.config.provider;
  }

  get supportedUrls(): Record<string, RegExp[]> {
    // Vision models may accept HTTPS image URLs via image_url parts.
    return {
      'image/*': [/^https?:\/\/.+/i],
    };
  }

  /** Measured capabilities for this model, if it has been probed. */
  get capabilities(): ModelCapabilities | undefined {
    return getModelCapabilities(this.resolvedModelId);
  }

  private async plan(
    options: LanguageModelV3CallOptions & { stream: boolean },
  ): Promise<CallPlan> {
    const {
      prompt,
      maxOutputTokens,
      temperature,
      topP,
      topK,
      frequencyPenalty,
      presencePenalty,
      stopSequences,
      responseFormat,
      seed,
      tools,
      toolChoice,
      providerOptions,
      stream,
    } = options;

    const warnings: SharedV3Warning[] = [];
    const caps = this.capabilities;

    if (topK != null) {
      warnings.push({ type: 'unsupported', feature: 'topK' });
    }

    const krutrimOptions = await parseProviderOptions({
      provider: 'krutrim',
      providerOptions: {
        krutrim: {
          ...this.settings,
          ...providerOptions?.krutrim,
        },
      },
      schema: chatSettingsSchema,
    });

    const messages = convertToChatMessages(prompt);

    const args: Record<string, unknown> = {
      model: this.resolvedModelId,
      messages,
      max_tokens: maxOutputTokens,
      temperature,
      top_p: topP,
      frequency_penalty: frequencyPenalty,
      presence_penalty: presencePenalty,
      stop: stopSequences,
      seed,
      n: krutrimOptions?.n ?? undefined,
      user: krutrimOptions?.user ?? undefined,
    };

    // --- reasoning effort
    const reasoningEffort =
      krutrimOptions?.reasoningEffort ?? krutrimOptions?.reasoning_effort;
    if (reasoningEffort) {
      if (caps?.reasoningEffort === 'rejected') {
        warnings.push({
          type: 'unsupported',
          feature: 'reasoningEffort',
          details: `Not sent: ${measuredNote(caps, 'reasoningEffort')}.`,
        });
      } else {
        args.reasoning_effort = reasoningEffort;
      }
    }

    // --- capability warnings (never block the call: measurements can age)
    if (hasImageInput(options) && caps?.vision && caps.vision !== 'yes') {
      warnings.push({
        type: 'other',
        message: `Image input is ${measuredNote(caps, 'vision')}; the image may be ignored.`,
      });
    }
    if (tools?.length && caps?.tools && caps.tools !== 'yes') {
      warnings.push({
        type: 'other',
        message: `Tool calling is ${measuredNote(caps, 'tools')}.`,
      });
    }

    // --- structured output strategy
    let structuredMode: StructuredMode = 'none';
    let toolsArg: ReturnType<typeof prepareTools> | null =
      tools && tools.length > 0 ? prepareTools({ tools, toolChoice }) : null;

    if (responseFormat?.type === 'json') {
      structuredMode = this.chooseStructuredMode({
        requested: krutrimOptions?.structuredOutputs ?? 'auto',
        hasSchema: responseFormat.schema != null,
        hasUserTools: toolsArg != null,
        stream,
        caps,
        warnings,
      });

      const schema = responseFormat.schema as JSONSchema7 | undefined;
      switch (structuredMode) {
        case 'json_schema':
          args.response_format = {
            type: 'json_schema',
            json_schema: {
              name: responseFormat.name ?? 'response',
              description: responseFormat.description,
              schema,
              strict: true,
            },
          };
          break;
        case 'json_object':
          args.response_format = { type: 'json_object' };
          if (schema) {
            messages.unshift({
              role: 'system',
              content:
                'Respond only with a single JSON object that conforms to this JSON schema, with no prose or code fences:\n' +
                JSON.stringify(schema),
            });
          }
          break;
        case 'tool':
          toolsArg = {
            tools: [
              {
                type: 'function',
                function: {
                  name: JSON_TOOL_NAME,
                  description:
                    responseFormat.description ??
                    'Respond by calling this function with the answer as its arguments.',
                  parameters: schema ?? { type: 'object' },
                },
              },
            ],
            tool_choice:
              caps?.toolChoiceNamed === 'yes' || caps?.toolChoiceRequired !== 'yes'
                ? { type: 'function', function: { name: JSON_TOOL_NAME } }
                : 'required',
            toolWarnings: [],
          };
          break;
        case 'none':
          break;
      }
    }

    // --- streamed usage
    if (stream) {
      const wantUsage =
        krutrimOptions?.streamUsage ??
        (caps?.streamUsage === 'yes' && caps.usageInStreamByDefault !== 'yes');
      if (wantUsage) args.stream_options = { include_usage: true };
    }

    // --- reasoning extraction
    const requestedReasoning = krutrimOptions?.extractReasoning ?? 'auto';
    const reasoningMode: ReasoningMode =
      requestedReasoning === 'auto'
        ? caps?.reasoningFormat === 'think-tags'
          ? 'think-tags'
          : caps?.reasoningFormat === 'think-tags-implicit'
            ? 'think-tags-implicit'
            : 'off'
        : requestedReasoning;

    if (toolsArg) {
      args.tools = toolsArg.tools;
      args.tool_choice = toolsArg.tool_choice;
      warnings.push(...toolsArg.toolWarnings);
    }

    return { args, warnings, structuredMode, reasoningMode };
  }

  private chooseStructuredMode({
    requested,
    hasSchema,
    hasUserTools,
    stream,
    caps,
    warnings,
  }: {
    requested: 'auto' | 'json_schema' | 'json_object' | 'tool';
    hasSchema: boolean;
    hasUserTools: boolean;
    stream: boolean;
    caps: ModelCapabilities | undefined;
    warnings: SharedV3Warning[];
  }): StructuredMode {
    if (requested === 'tool' && hasUserTools) {
      warnings.push({
        type: 'other',
        message:
          'structuredOutputs "tool" cannot be combined with your own tools; using json_schema instead.',
      });
      return hasSchema ? 'json_schema' : 'json_object';
    }
    if (requested !== 'auto') {
      return !hasSchema && requested === 'json_schema' ? 'json_object' : requested;
    }

    if (!hasSchema) {
      if (caps?.jsonObject && caps.jsonObject !== 'yes') {
        warnings.push({
          type: 'other',
          message: `JSON mode is ${measuredNote(caps, 'jsonObject')}; output may not be valid JSON.`,
        });
      }
      return 'json_object';
    }

    // Unmeasured model: keep the OpenAI-compatible default.
    if (!caps) return 'json_schema';

    const schemaVerdict = stream
      ? (caps.jsonSchemaStream ?? caps.jsonSchema)
      : caps.jsonSchema;
    if (schemaVerdict === 'yes' || schemaVerdict == null) return 'json_schema';

    const toolsWork =
      (caps.toolChoiceNamed === 'yes' || caps.toolChoiceRequired === 'yes') &&
      (!stream || caps.streamTools === 'yes');
    if (toolsWork && !hasUserTools) return 'tool';
    if (caps.jsonObject === 'yes') return 'json_object';

    warnings.push({
      type: 'other',
      message: `No structured-output strategy was measured as working for this model (json_schema: ${String(
        schemaVerdict,
      )}). Output may not match the schema.`,
    });
    return 'json_schema';
  }

  async doGenerate(
    options: LanguageModelV3CallOptions,
  ): Promise<Awaited<ReturnType<LanguageModelV3['doGenerate']>>> {
    const { args, warnings, structuredMode, reasoningMode } = await this.plan({
      ...options,
      stream: false,
    });

    const {
      responseHeaders,
      value: response,
      rawValue: rawResponse,
    } = await postJsonToApi({
      url: this.config.url({
        path: '/chat/completions',
        modelId: this.resolvedModelId,
      }),
      headers: combineHeaders(this.config.headers(), options.headers),
      body: args,
      failedResponseHandler: krutrimFailedResponseHandler,
      successfulResponseHandler: createJsonResponseHandler(chatResponseSchema),
      abortSignal: options.abortSignal,
      fetch: this.config.fetch,
    });

    const choice = response.choices[0];

    if (!choice) {
      throw new InvalidResponseDataError({
        data: response,
        message: 'No choices returned in Krutrim chat completion response',
      });
    }

    const content: LanguageModelV3Content[] = [];

    let reasoningText =
      choice.message.reasoning_content ?? choice.message.reasoning ?? '';
    let text = choice.message.content ?? '';

    if (reasoningMode !== 'off' && text) {
      const split = splitThinkTags(text, {
        startInReasoning: reasoningMode === 'think-tags-implicit',
      });
      reasoningText = [reasoningText, split.reasoning].filter(Boolean).join('\n');
      text = split.text;
    }

    if (reasoningText) {
      content.push({ type: 'reasoning', text: reasoningText });
    }
    if (text) {
      content.push({ type: 'text', text });
    }

    let finishRaw = choice.finish_reason ?? undefined;
    for (const toolCall of choice.message.tool_calls ?? []) {
      if (structuredMode === 'tool' && toolCall.function.name === JSON_TOOL_NAME) {
        content.push({ type: 'text', text: toolCall.function.arguments });
        if (finishRaw === 'tool_calls') finishRaw = 'stop';
        continue;
      }
      content.push({
        type: 'tool-call',
        toolCallId: toolCall.id ?? (this.config.generateId ?? generateId)(),
        toolName: toolCall.function.name,
        input: toolCall.function.arguments,
      });
    }

    return {
      content,
      finishReason: {
        unified: mapFinishReason(finishRaw),
        raw: choice.finish_reason ?? undefined,
      },
      usage: convertUsage(response.usage),
      providerMetadata: {
        krutrim: {
          system_fingerprint: response.system_fingerprint ?? null,
          resolvedModelId: this.resolvedModelId,
          structuredOutputs: structuredMode,
        },
      },
      warnings,
      request: { body: args },
      response: {
        headers: responseHeaders,
        body: rawResponse,
        id: response.id ?? undefined,
        modelId: response.model ?? undefined,
        timestamp: response.created
          ? new Date(response.created * 1000)
          : undefined,
      },
    };
  }

  async doStream(
    options: LanguageModelV3CallOptions,
  ): Promise<Awaited<ReturnType<LanguageModelV3['doStream']>>> {
    const { args, warnings, structuredMode, reasoningMode } = await this.plan({
      ...options,
      stream: true,
    });

    const body = { ...args, stream: true };
    const { responseHeaders, value: response } = await postJsonToApi({
      url: this.config.url({
        path: '/chat/completions',
        modelId: this.resolvedModelId,
      }),
      headers: combineHeaders(this.config.headers(), options.headers),
      body,
      failedResponseHandler: krutrimFailedResponseHandler,
      successfulResponseHandler: createEventSourceResponseHandler(chatChunkSchema),
      abortSignal: options.abortSignal,
      fetch: this.config.fetch,
    });

    const toolCalls: Array<{
      id: string;
      name: string;
      arguments: string;
      hasFinished: boolean;
      isJsonTool: boolean;
    }> = [];

    let finishReason: LanguageModelV3FinishReason = {
      unified: 'other',
      raw: undefined,
    };
    let usage: ChatUsage | undefined;
    let isFirstChunk = true;
    let textStarted = false;
    let textHasContent = false;
    let reasoningStarted = false;
    let jsonToolEmitted = false;
    const splitter =
      reasoningMode === 'off'
        ? null
        : new ThinkTagSplitter({
            startInReasoning: reasoningMode === 'think-tags-implicit',
          });
    const self = this;

    const emitText = (
      controller: TransformStreamDefaultController<LanguageModelV3StreamPart>,
      delta: string,
    ) => {
      // Drop leading whitespace (e.g. the newline after </think>).
      if (!textHasContent) {
        delta = delta.replace(/^\s+/, '');
        if (!delta) return;
        textHasContent = true;
      }
      if (!textStarted) {
        textStarted = true;
        controller.enqueue({ type: 'text-start', id: 'text-0' });
      }
      controller.enqueue({ type: 'text-delta', id: 'text-0', delta });
    };

    const emitReasoning = (
      controller: TransformStreamDefaultController<LanguageModelV3StreamPart>,
      delta: string,
    ) => {
      if (!delta) return;
      if (!reasoningStarted) {
        reasoningStarted = true;
        controller.enqueue({ type: 'reasoning-start', id: 'reasoning-0' });
      }
      controller.enqueue({ type: 'reasoning-delta', id: 'reasoning-0', delta });
    };

    const finishToolCall = (
      controller: TransformStreamDefaultController<LanguageModelV3StreamPart>,
      toolCall: (typeof toolCalls)[number],
    ) => {
      toolCall.hasFinished = true;
      if (toolCall.isJsonTool) return;
      controller.enqueue({ type: 'tool-input-end', id: toolCall.id });
      controller.enqueue({
        type: 'tool-call',
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        // A tool without parameters may stream no arguments at all.
        input: toolCall.arguments.trim() === '' ? '{}' : toolCall.arguments,
      });
    };

    return {
      stream: response.pipeThrough(
        new TransformStream<
          ParseResult<z.infer<typeof chatChunkSchema>>,
          LanguageModelV3StreamPart
        >({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings });
          },
          transform(chunk, controller) {
            if (options.includeRawChunks) {
              controller.enqueue({ type: 'raw', rawValue: chunk.rawValue });
            }

            if (!chunk.success) {
              finishReason = { unified: 'error', raw: undefined };
              controller.enqueue({ type: 'error', error: chunk.error });
              return;
            }

            const value = chunk.value;

            if (!('choices' in value)) {
              if ('error' in value && value.error != null) {
                finishReason = { unified: 'error', raw: undefined };
                controller.enqueue({ type: 'error', error: value.error });
              }
              return;
            }

            if (isFirstChunk) {
              isFirstChunk = false;
              const metadata = getResponseMetadata(value);
              if (metadata.id || metadata.timestamp || metadata.modelId) {
                controller.enqueue({ type: 'response-metadata', ...metadata });
              }
            }

            if (value.usage != null) {
              usage = value.usage;
            }

            const choice = value.choices[0];
            if (choice?.finish_reason != null) {
              const raw = choice.finish_reason;
              const unified = mapFinishReason(
                jsonToolEmitted && raw === 'tool_calls' ? 'stop' : raw,
              );
              finishReason = { unified, raw };
            }

            if (choice?.delta == null) {
              return;
            }

            const delta = choice.delta;
            const reasoningText = delta.reasoning ?? delta.reasoning_content;

            if (reasoningText != null && reasoningText.length > 0) {
              emitReasoning(controller, reasoningText);
            }

            if (delta.content != null && delta.content.length > 0) {
              if (splitter) {
                for (const seg of splitter.push(delta.content)) {
                  if (seg.kind === 'reasoning') emitReasoning(controller, seg.text);
                  else emitText(controller, seg.text);
                }
              } else {
                emitText(controller, delta.content);
              }
            }

            for (const toolCallDelta of delta.tool_calls ?? []) {
              const index = toolCallDelta.index;

              if (toolCalls[index] == null) {
                if (toolCallDelta.id == null && toolCallDelta.function?.name == null) {
                  throw new InvalidResponseDataError({
                    data: toolCallDelta,
                    message: `Expected the first tool call delta to carry 'id' or 'function.name'.`,
                  });
                }
                if (toolCallDelta.function?.name == null) {
                  throw new InvalidResponseDataError({
                    data: toolCallDelta,
                    message: `Expected tool call 'function.name' to be a string.`,
                  });
                }

                const isJsonTool =
                  structuredMode === 'tool' &&
                  toolCallDelta.function.name === JSON_TOOL_NAME;
                const toolCall = {
                  id: toolCallDelta.id ?? (self.config.generateId ?? generateId)(),
                  name: toolCallDelta.function.name,
                  arguments: toolCallDelta.function.arguments ?? '',
                  hasFinished: false,
                  isJsonTool,
                };
                toolCalls[index] = toolCall;

                if (isJsonTool) {
                  jsonToolEmitted = true;
                  if (toolCall.arguments) emitText(controller, toolCall.arguments);
                  continue;
                }

                controller.enqueue({
                  type: 'tool-input-start',
                  id: toolCall.id,
                  toolName: toolCall.name,
                });

                if (toolCall.arguments.length > 0) {
                  controller.enqueue({
                    type: 'tool-input-delta',
                    id: toolCall.id,
                    delta: toolCall.arguments,
                  });
                  if (isParsableJson(toolCall.arguments)) {
                    finishToolCall(controller, toolCall);
                  }
                }
                continue;
              }

              const toolCall = toolCalls[index]!;
              if (toolCall.hasFinished) continue;

              const argDelta = toolCallDelta.function?.arguments;
              if (argDelta != null && argDelta.length > 0) {
                toolCall.arguments += argDelta;
                if (toolCall.isJsonTool) {
                  emitText(controller, argDelta);
                  continue;
                }
                controller.enqueue({
                  type: 'tool-input-delta',
                  id: toolCall.id,
                  delta: argDelta,
                });
                if (isParsableJson(toolCall.arguments)) {
                  finishToolCall(controller, toolCall);
                }
              }
            }
          },
          flush(controller) {
            if (splitter) {
              for (const seg of splitter.flush()) {
                if (seg.kind === 'reasoning') emitReasoning(controller, seg.text);
                else emitText(controller, seg.text);
              }
            }
            // Emit tool calls whose arguments never became complete JSON
            // (no-argument tools, truncation) instead of dropping them.
            for (const toolCall of toolCalls) {
              if (toolCall && !toolCall.hasFinished) {
                finishToolCall(controller, toolCall);
              }
            }
            if (reasoningStarted) {
              controller.enqueue({ type: 'reasoning-end', id: 'reasoning-0' });
            }
            if (textStarted) {
              controller.enqueue({ type: 'text-end', id: 'text-0' });
            }
            controller.enqueue({
              type: 'finish',
              finishReason,
              usage: convertUsage(usage),
              providerMetadata: {
                krutrim: {
                  resolvedModelId: self.resolvedModelId,
                  structuredOutputs: structuredMode,
                },
              },
            });
          },
        }),
      ),
      request: { body },
      response: { headers: responseHeaders },
    };
  }
}
