/**
 * Local stand-in for the Gemini Developer API, so a real `agy` can run with zero login and zero token cost:
 * `GEMINI_API_KEY=mock-key GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:<port>` (+ ACP `authenticate` with `gemini-api-key`).
 * Plain `node:http`; replies are scripted. Handles `:streamGenerateContent` (SSE) and `:generateContent` (JSON).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { asArray, asRecord, type JsonRecord } from '../../src/util/json';

type MockPart = { text: string } | { functionCall: { name: string; args: Record<string, unknown> } };
export interface MockReply {
  parts: MockPart[];
  finishReason?: string;
}

/** Reply builders. */
export const say = (text: string): MockReply => ({ parts: [{ text }] });
export const callTool = (name: string, args: Record<string, unknown> = {}): MockReply => ({ parts: [{ functionCall: { name, args } }] });

export interface MockRequest {
  url: string;
  model: string;
  stream: boolean;
  /** True when the request offers tools: the agent loop. Side requests (title generation, ...) carry none. */
  agent: boolean;
  tools: string[];
  system: string;
  /** Text of the last user turn. */
  lastUser: string;
  /** Names of functionResponse parts in the last turn: tool results the agent sent back. */
  toolResults: { name: string; response: unknown }[];
  body: JsonRecord;
}

interface Route {
  marker: string | RegExp;
  replies: MockReply[];
}

const textOf = (c: unknown): string =>
  asArray(asRecord(c).parts)
    .map((p) => {
      const text = asRecord(p).text;
      return typeof text === 'string' ? text : '';
    })
    .join('');

export class MockGemini {
  readonly requests: MockRequest[] = [];
  /** Agent replies in order, used when no route matches. Once drained, `fallback` answers. */
  private readonly queue: MockReply[] = [];
  private readonly routes: Route[] = [];
  fallback: MockReply = say('MOCK_DONE');
  /** Answer for side requests (no tools), e.g. conversation title generation. */
  sideReply: MockReply = say('Mock title');
  private server: http.Server | null = null;
  private readonly sockets = new Set<import('node:net').Socket>();

  get url(): string {
    const a = this.server?.address() as AddressInfo | null;
    if (!a) throw new Error('mock gemini is not listening');
    return `http://127.0.0.1:${a.port}`;
  }

  /** Env that points a child `agy` at this server. */
  env(): Record<string, string> {
    return { GEMINI_API_KEY: 'mock-key', GOOGLE_GEMINI_BASE_URL: this.url };
  }

  /** Next agent reply, whatever the prompt says. */
  enqueue(...replies: MockReply[]): this {
    this.queue.push(...replies);
    return this;
  }

  /** Replies for agent requests whose system prompt or last user text matches `marker`; consumed in order, checked before the queue. */
  route(marker: string | RegExp, ...replies: MockReply[]): this {
    this.routes.push({ marker, replies });
    return this;
  }

  agentRequests(): MockRequest[] {
    return this.requests.filter((r) => r.agent);
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', resolve);
    });
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private pick(r: MockRequest): MockReply {
    if (!r.agent) return this.sideReply;
    for (const route of this.routes) {
      const hit =
        typeof route.marker === 'string'
          ? r.system.includes(route.marker) || r.lastUser.includes(route.marker)
          : route.marker.test(r.system) || route.marker.test(r.lastUser);
      if (hit && route.replies.length > 0) return route.replies.shift()!;
    }
    return this.queue.shift() ?? this.fallback;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (d: Buffer) => chunks.push(d));
    req.on('end', () => {
      let body: JsonRecord = {};
      try {
        body = asRecord(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        /* keep {} */
      }
      const url = req.url ?? '';
      const m = /\/models\/([^:/?]+):(streamGenerateContent|generateContent)/.exec(url);
      if (req.method !== 'POST' || !m) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 404, message: `mock gemini: no route for ${req.method} ${url}`, status: 'NOT_FOUND' } }));
        return;
      }
      const contents = asArray(body.contents);
      const last = contents.at(-1);
      const tools = asArray(body.tools).flatMap((t) => asArray(asRecord(t).functionDeclarations).map((f) => String(asRecord(f).name)));
      const mr: MockRequest = {
        url,
        model: m[1]!,
        stream: m[2] === 'streamGenerateContent',
        agent: tools.length > 0,
        tools,
        system: textOf(body.systemInstruction ?? body.system_instruction),
        lastUser: textOf(last),
        toolResults: asArray(asRecord(last).parts)
          .map((p) => asRecord(p).functionResponse)
          .filter(Boolean)
          .map((r) => ({ name: String(asRecord(r).name), response: asRecord(r).response })),
        body,
      };
      this.requests.push(mr);
      const reply = this.pick(mr);
      const payload = {
        candidates: [{ content: { role: 'model', parts: reply.parts }, finishReason: reply.finishReason ?? 'STOP', index: 0 }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        modelVersion: mr.model,
      };
      if (mr.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.end(`data: ${JSON.stringify(payload)}\r\n\r\n`);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      }
    });
  }
}
