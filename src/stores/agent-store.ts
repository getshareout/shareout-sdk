import { readSSE } from '@shareout/chat-core/sse';
import { ShareOutError } from '../shareout-error';
import type { SdkClient } from '../core/sdk-client';

interface AgentConfig {
  systemPrompt?: string;
  model?: 'claude-sonnet-4-20250514' | 'claude-3-5-haiku-20241022';
  maxTokens?: number;
  temperature?: number;
  context?: {
    json?: boolean;
    tables?: string[];
    blobs?: boolean;
  };
}

interface ChatMessage {
  message: string;
  conversationId?: string;
  /**
   * Per-message live context — the artifact's current on-screen state (e.g. a
   * warehouse query result, active filters). Sent with the request and injected
   * into the model's view of THIS message as a "Live page data" block, so the
   * agent answers from data that isn't stored in sdk.json/tables. Re-send the
   * freshest snapshot each turn. Keep it reasonably small (server caps ~200KB).
   */
  context?: Record<string, unknown>;
}

interface ChatChunk {
  type: 'content' | 'done' | 'error';
  content?: string;
  conversationId?: string;
  suggestedEdits?: Array<{ file: string; type: string; search?: string; replace?: string }>;
  usage?: { input_tokens: number; output_tokens: number };
  error?: string;
}

interface Conversation {
  id: string;
  artifact_id: string;
  mode: 'visitor' | 'admin';
  title: string | null;
  message_count: number;
  created_at: string;
  updated_at: string;
}

interface WidgetOptions {
  position?: 'bottom-right' | 'bottom-left' | 'inline';
  theme?: 'light' | 'dark' | 'auto';
  placeholder?: string;
  welcomeMessage?: string;
  minimized?: boolean;
}

export class AgentStore {
  private config: AgentConfig = {};
  private _widget: ChatWidget | null = null;

  constructor(private sdk: SdkClient) {}

  /**
   * Store client-side agent options. NOTE: in **visitor** mode the system prompt,
   * model, temperature and json/tables context are owner-controlled and read from
   * the server config (set via the publish payload's `agent` block or
   * PUT /v1/data/:id/agent/config) — they are NOT sent from the browser, since
   * this code runs with the visitor's session and must not be able to override
   * the prompt. To feed live, per-message data to the agent, pass `context` to
   * {@link chat} instead. This method is retained for forward-compat and the
   * pre-built widget; for visitor chat it has no effect on the model.
   */
  configure(config: AgentConfig): void {
    this.config = { ...this.config, ...config };
  }

  async *chat(options: ChatMessage): AsyncGenerator<ChatChunk> {
    const url = `${this.sdk._baseUrl}/v1/data/${this.sdk._artifactId}/agent/chat`;

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.sdk._sessionToken) {
      headers.Authorization = `Bearer ${this.sdk._sessionToken}`;
    }

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        message: options.message,
        conversationId: options.conversationId,
        context: options.context,
      }),
      credentials: 'include',
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Unknown error' }));
      yield { type: 'error', error: error.error || 'Request failed' };
      return;
    }

    if (!response.body) {
      yield { type: 'error', error: 'No response body' };
      return;
    }

    for await (const ev of readSSE(response)) {
      yield ev as ChatChunk;
    }
  }

  get conversations() {
    return {
      list: async (options?: { limit?: number; offset?: number }): Promise<{ conversations: Conversation[]; total: number }> => {
        const params = new URLSearchParams();
        if (options?.limit) params.set('limit', String(options.limit));
        if (options?.offset) params.set('offset', String(options.offset));
        const query = params.toString() ? `?${params.toString()}` : '';
        return this.sdk._internalFetch(`/agent/conversations${query}`);
      },

      get: async (id: string): Promise<{ conversation: Conversation; messages: unknown[] }> => {
        return this.sdk._internalFetch(`/agent/conversations/${id}`);
      },

      delete: async (id: string): Promise<{ deleted: boolean }> => {
        return this.sdk._internalFetch(`/agent/conversations/${id}`, { method: 'DELETE' });
      },
    };
  }

  get widget(): ChatWidget {
    if (!this._widget) {
      this._widget = new ChatWidget(this.sdk, this);
    }
    return this._widget;
  }
}

export class ChatWidget {
  private container: HTMLElement | null = null;
  private shadow: ShadowRoot | null = null;
  private messagesEl: HTMLElement | null = null;
  private inputEl: HTMLTextAreaElement | null = null;
  private currentConversationId: string | null = null;
  private options: WidgetOptions = {};

  constructor(private sdk: SdkClient, private agent: AgentStore) {}

  mount(selector: string, options: WidgetOptions = {}): void {
    if (typeof document === 'undefined') return;

    this.options = options;
    this.container = document.querySelector(selector);
    if (!this.container) {
      throw new ShareOutError(`Element not found: ${selector}`, 'WIDGET_ERROR', 400);
    }

    this.shadow = this.container.attachShadow({ mode: 'closed' });
    this.render();
    this.bindEvents();
  }

  unmount(): void {
    if (this.shadow) {
      this.shadow.innerHTML = '';
    }
    this.container = null;
    this.shadow = null;
    this.messagesEl = null;
    this.inputEl = null;
  }

  toggle(): void {
    if (!this.shadow) return;
    const chat = this.shadow.querySelector('.shareout-chat');
    if (chat) {
      chat.classList.toggle('minimized');
    }
  }

  setTheme(theme: 'light' | 'dark' | 'auto'): void {
    if (!this.shadow) return;
    const chat = this.shadow.querySelector('.shareout-chat');
    if (chat) {
      chat.setAttribute('data-theme', theme);
    }
  }

  private render(): void {
    if (!this.shadow) return;

    const position = this.options.position || 'bottom-right';
    const theme = this.options.theme || 'auto';

    this.shadow.innerHTML = `
      <style>${this.getStyles()}</style>
      <div class="shareout-chat ${position} ${this.options.minimized ? 'minimized' : ''}" data-theme="${theme}">
        <div class="chat-header">
          <span class="title">Chat</span>
          <button class="minimize-btn" type="button" aria-label="Toggle chat">-</button>
        </div>
        <div class="chat-messages"></div>
        <div class="chat-input">
          <textarea placeholder="${this.options.placeholder || 'Type a message...'}" rows="1"></textarea>
          <button class="send-btn" type="button">Send</button>
        </div>
      </div>
    `;

    this.messagesEl = this.shadow.querySelector('.chat-messages');
    this.inputEl = this.shadow.querySelector('textarea');

    if (this.options.welcomeMessage) {
      this.addMessage('assistant', this.options.welcomeMessage);
    }
  }

  private getStyles(): string {
    return `
      :host { display: block; }
      .shareout-chat {
        position: fixed;
        width: 360px;
        height: 500px;
        display: flex;
        flex-direction: column;
        border-radius: 12px;
        box-shadow: 0 4px 24px rgba(0,0,0,0.15);
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        font-size: 14px;
        overflow: hidden;
        transition: height 0.2s ease;
        z-index: 10000;
        pointer-events: auto;
      }
      .shareout-chat[data-theme="light"], .shareout-chat[data-theme="auto"] {
        background: #fff;
        color: #1a1a1a;
        border: 1px solid #e0e0e0;
      }
      .shareout-chat[data-theme="dark"] {
        background: #1a1a1a;
        color: #fff;
        border: 1px solid #333;
      }
      @media (prefers-color-scheme: dark) {
        .shareout-chat[data-theme="auto"] {
          background: #1a1a1a;
          color: #fff;
          border: 1px solid #333;
        }
      }
      /* Clear ShareOut serve toolbar (44px + 20px inset) at bottom-right */
      .bottom-right { bottom: 76px; right: 20px; }
      .bottom-left { bottom: 20px; left: 20px; }
      .inline { position: relative; width: 100%; height: 100%; }
      .shareout-chat.minimized { height: 48px; }
      .shareout-chat.minimized .chat-messages,
      .shareout-chat.minimized .chat-input { display: none; }
      .chat-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 12px 16px;
        border-bottom: 1px solid #e0e0e0;
        cursor: pointer;
        flex-shrink: 0;
      }
      [data-theme="dark"] .chat-header { border-bottom-color: #333; }
      @media (prefers-color-scheme: dark) {
        [data-theme="auto"] .chat-header { border-bottom-color: #333; }
      }
      .chat-header .title { font-weight: 600; }
      .chat-header button {
        background: none;
        border: none;
        font-size: 18px;
        cursor: pointer;
        color: inherit;
        padding: 0 4px;
      }
      .chat-messages {
        flex: 1;
        overflow-y: auto;
        padding: 16px;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .message {
        max-width: 85%;
        padding: 10px 14px;
        border-radius: 12px;
        line-height: 1.4;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .message.user {
        align-self: flex-end;
        background: #007aff;
        color: #fff;
      }
      .message.assistant {
        align-self: flex-start;
        background: #f0f0f0;
        color: #1a1a1a;
      }
      [data-theme="dark"] .message.assistant {
        background: #2a2a2a;
        color: #fff;
      }
      @media (prefers-color-scheme: dark) {
        [data-theme="auto"] .message.assistant {
          background: #2a2a2a;
          color: #fff;
        }
      }
      .chat-input {
        display: flex;
        gap: 8px;
        padding: 12px;
        border-top: 1px solid #e0e0e0;
        flex-shrink: 0;
      }
      [data-theme="dark"] .chat-input { border-top-color: #333; }
      @media (prefers-color-scheme: dark) {
        [data-theme="auto"] .chat-input { border-top-color: #333; }
      }
      .chat-input textarea {
        flex: 1;
        padding: 10px 12px;
        border: 1px solid #ddd;
        border-radius: 8px;
        resize: none;
        font-family: inherit;
        font-size: inherit;
        outline: none;
      }
      [data-theme="dark"] .chat-input textarea {
        background: #2a2a2a;
        border-color: #444;
        color: #fff;
      }
      @media (prefers-color-scheme: dark) {
        [data-theme="auto"] .chat-input textarea {
          background: #2a2a2a;
          border-color: #444;
          color: #fff;
        }
      }
      .chat-input button {
        padding: 10px 16px;
        background: #007aff;
        color: #fff;
        border: none;
        border-radius: 8px;
        cursor: pointer;
        font-weight: 500;
      }
      .chat-input button:hover { background: #0066dd; }
      .chat-input button:disabled { background: #999; cursor: not-allowed; }
      @media (max-width: 480px) {
        .shareout-chat:not(.inline) {
          width: 100%;
          height: 100%;
          bottom: 0;
          right: 0;
          left: 0;
          border-radius: 0;
        }
      }
    `;
  }

  private bindEvents(): void {
    if (!this.shadow) return;

    const header = this.shadow.querySelector('.chat-header');
    const sendBtn = this.shadow.querySelector('.send-btn');

    header?.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.minimize-btn')) return;
      this.toggle();
    });
    this.shadow.querySelector('.minimize-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggle();
    });

    sendBtn?.addEventListener('click', () => this.sendMessage());

    this.inputEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.sendMessage();
      }
    });
  }

  private async sendMessage(): Promise<void> {
    if (!this.inputEl || !this.messagesEl) return;

    const text = this.inputEl.value.trim();
    if (!text) return;

    this.inputEl.value = '';
    this.addMessage('user', text);

    const assistantMsg = this.addMessage('assistant', '');

    try {
      for await (const chunk of this.agent.chat({
        message: text,
        conversationId: this.currentConversationId || undefined,
      })) {
        if (chunk.type === 'content' && chunk.content) {
          assistantMsg.textContent += chunk.content;
          this.scrollToBottom();
        } else if (chunk.type === 'done' && chunk.conversationId) {
          this.currentConversationId = chunk.conversationId;
        } else if (chunk.type === 'error') {
          assistantMsg.textContent = `Error: ${chunk.error}`;
          assistantMsg.classList.add('error');
        }
      }
    } catch (e) {
      assistantMsg.textContent = `Error: ${e instanceof Error ? e.message : 'Unknown error'}`;
      assistantMsg.classList.add('error');
    }
  }

  private addMessage(role: 'user' | 'assistant', content: string): HTMLElement {
    if (!this.messagesEl) {
      throw new ShareOutError('Widget not mounted', 'WIDGET_ERROR', 400);
    }

    const msg = document.createElement('div');
    msg.className = `message ${role}`;
    msg.textContent = content;
    this.messagesEl.appendChild(msg);
    this.scrollToBottom();
    return msg;
  }

  private scrollToBottom(): void {
    if (this.messagesEl) {
      this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
    }
  }
}

// ============================================================================
// Dashboard SDK Types & Implementation
// ============================================================================
