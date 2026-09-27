// A minimal, provider-neutral chat contract. Everything outside this
// directory speaks these types; only the adapter for a specific vendor knows
// that vendor's SDK.

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type ChatContent =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; toolCallId: string; content: string; isError?: boolean };

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: ChatContent[];
  // The vendor's own representation of an assistant turn, when one exists.
  // Adapters replay it verbatim so vendor-specific blocks (such as thinking)
  // survive a tool-calling round trip.
  raw?: unknown;
}

export interface ChatRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  maxTokens: number;
}

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';

export interface ChatResponse {
  content: ChatContent[];
  stopReason: StopReason;
  raw?: unknown;
}

export interface ModelProvider {
  readonly name: string;
  complete(request: ChatRequest): Promise<ChatResponse>;
}

export class ModelProviderError extends Error {
  constructor(
    public readonly kind: 'auth' | 'rate' | 'network' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'ModelProviderError';
  }
}
