import Anthropic from '@anthropic-ai/sdk';
import type { ChatContent, ChatMessage, ChatRequest, ChatResponse, ModelProvider, StopReason } from './provider.js';
import { ModelProviderError } from './provider.js';

const REQUEST_TIMEOUT_MS = 90_000;

export class AnthropicProvider implements ModelProvider {
  readonly name: string;
  private readonly client: Anthropic;

  constructor(apiKey: string, private readonly model: string) {
    this.name = `anthropic:${model}`;
    this.client = new Anthropic({ apiKey, maxRetries: 2, timeout: REQUEST_TIMEOUT_MS });
  }

  async complete(request: ChatRequest): Promise<ChatResponse> {
    let response: Anthropic.Message;
    try {
      response = await this.client.messages.create({
        model: this.model,
        max_tokens: request.maxTokens,
        system: request.system,
        tools: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
        })),
        messages: request.messages.map(toMessageParam),
      });
    } catch (error) {
      throw translate(error);
    }
    return { content: fromContent(response.content), stopReason: stopReason(response.stop_reason), raw: response.content };
  }
}

function toMessageParam(message: ChatMessage): Anthropic.MessageParam {
  if (message.role === 'assistant' && message.raw) {
    return { role: 'assistant', content: message.raw as Anthropic.ContentBlockParam[] };
  }
  const blocks: Anthropic.ContentBlockParam[] = message.content.map((block) => {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text };
      case 'tool_call':
        return { type: 'tool_use', id: block.id, name: block.name, input: block.input };
      case 'tool_result':
        return { type: 'tool_result', tool_use_id: block.toolCallId, content: block.content, is_error: block.isError ?? false };
    }
  });
  return { role: message.role, content: blocks };
}

function fromContent(content: Anthropic.ContentBlock[]): ChatContent[] {
  const out: ChatContent[] = [];
  for (const block of content) {
    if (block.type === 'text') out.push({ type: 'text', text: block.text });
    else if (block.type === 'tool_use') out.push({ type: 'tool_call', id: block.id, name: block.name, input: block.input });
  }
  return out;
}

function stopReason(reason: Anthropic.StopReason | null): StopReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end_turn';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

function translate(error: unknown): Error {
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new ModelProviderError('auth', 'The model provider rejected the API key. Check ANTHROPIC_API_KEY in the local .env file.');
  }
  if (error instanceof Anthropic.RateLimitError) return new ModelProviderError('rate', 'The model provider is rate limiting requests.');
  if (error instanceof Anthropic.BadRequestError || error instanceof Anthropic.NotFoundError) {
    return new ModelProviderError('invalid', `The model provider rejected the request: ${error.message.slice(0, 200)}`);
  }
  if (error instanceof Anthropic.APIError || error instanceof Anthropic.APIConnectionError) {
    return new ModelProviderError('network', 'The model provider could not be reached.');
  }
  return error instanceof Error ? error : new Error(String(error));
}
