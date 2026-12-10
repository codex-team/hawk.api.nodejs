import '../../src/env-test';
import { generateText, streamText } from 'ai';
import { vercelAIApi } from '../../src/integrations/vercel-ai/';
import { aiCallObserver, type AiCallObserver } from '../../src/integrations/vercel-ai/observer';
import { SUGGESTION_FALLBACK_MESSAGE } from '../../src/services/askAi/security/nonceEcho';

jest.mock('ai', () => ({
  generateText: jest.fn(),
  streamText: jest.fn(),
}));

/**
 * Track a transport call the way the services layer does: the observer is
 * entered around the call and the integration reports through it.
 *
 * @typeParam T - Call result.
 * @param observer - Observer to expose to the integration.
 * @param work - Callback making the transport call.
 * @returns The call result.
 */
function withObserver<T>(observer: AiCallObserver, work: () => T): T {
  return aiCallObserver.run(observer, work);
}

describe('VercelAIApi', () => {
  const testSystem = 'system instruction';
  const testPrompt = 'user prompt';
  const testModelId = 'deepseek/deepseek-v4-flash';
  const testProviderOptions = {
    gateway: {
      order: ['novita', 'azure', 'deepseek'],
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('complete', () => {
    it('should forward the system/prompt pair to generateText and return its text', async () => {
      (generateText as jest.Mock).mockResolvedValue({ text: 'model output' });

      const result = await vercelAIApi.complete({
        system: testSystem,
        prompt: testPrompt,
      });

      expect(generateText).toHaveBeenCalledWith({
        model: testModelId,
        system: testSystem,
        prompt: testPrompt,
        providerOptions: testProviderOptions,
      });
      expect(result).toBe('model output');
    });

    it('reports final completion usage privately, including a zero and missing direction', async () => {
      (generateText as jest.Mock).mockResolvedValue({
        text: 'answer',
        totalUsage: { inputTokens: 0, outputTokens: undefined },
        steps: [{ usage: { inputTokens: 999, outputTokens: 999 } }],
      });
      const onUsage = jest.fn();

      await withObserver({ onUsage, onFailure: jest.fn() }, () => vercelAIApi.complete({
        system: testSystem,
        prompt: testPrompt,
      }));
      expect(onUsage).toHaveBeenCalledWith({ inputTokens: 0, outputTokens: undefined });
    });

    it('reports final usage before an error finish without changing text', async () => {
      (generateText as jest.Mock).mockResolvedValue({
        text: 'answer', finishReason: 'error', totalUsage: { inputTokens: 9, outputTokens: 0 },
      });
      const observations: string[] = [];
      const observer: AiCallObserver = {
        onUsage: (): void => { observations.push('usage'); },
        onFailure: (): void => { observations.push('failure'); },
      };

      const result = await withObserver(observer, () => vercelAIApi.complete({
        system: testSystem,
        prompt: testPrompt,
      }));

      expect(result).toBe('answer');
      expect(observations).toEqual(['usage', 'failure']);
    });
  });

  describe('stream', () => {
    const testSignal = new AbortController().signal;

    /**
     * Answer streamText with a canned stream of parts in the SDK's own shape
     *
     * @param parts - parts the model is to produce
     */
    function modelProduces(parts: unknown[]): void {
      (streamText as jest.Mock).mockReturnValue({
        fullStream: (async function * () {
          yield* parts;
        })(),
      });
    }

    /**
     * Read everything the adapter yields for the test prompt
     *
     * @param observer - Observer to expose while the stream is created
     * @returns Promise of suggestion parts, in order
     */
    async function readSuggestion(observer?: AiCallObserver): Promise<unknown[]> {
      const parts: unknown[] = [];
      const createStream = (): ReturnType<typeof vercelAIApi.stream> => vercelAIApi.stream({
        system: testSystem,
        prompt: testPrompt,
        signal: testSignal,
      });
      const stream = observer ? withObserver(observer, createStream) : createStream();

      for await (const part of stream) {
        parts.push(part);
      }

      return parts;
    }

    it('should forward the system/prompt pair and the abort signal to streamText', async () => {
      modelProduces([]);

      await readSuggestion();

      expect(streamText).toHaveBeenCalledWith({
        model: testModelId,
        system: testSystem,
        prompt: testPrompt,
        providerOptions: testProviderOptions,
        abortSignal: testSignal,
      });
    });

    it('should turn the model text deltas into text parts', async () => {
      modelProduces([
        { type: 'start' },
        { type: 'reasoning-delta', id: '0', text: 'thinking out loud', },
        { type: 'text-delta', id: '0', text: 'Answer ', },
        { type: 'text-delta', id: '0', text: 'continues', },
        { type: 'finish' },
      ]);

      await expect(readSuggestion()).resolves.toEqual([
        { type: 'text-delta', delta: 'Answer ', },
        { type: 'text-delta', delta: 'continues', },
      ]);
    });

    it('reports only an observed final usage without changing public parts', async () => {
      modelProduces([
        { type: 'finish-step', usage: { inputTokens: 999, outputTokens: 999 } },
        { type: 'text-delta', text: 'answer' },
        { type: 'finish', totalUsage: { inputTokens: 0, outputTokens: undefined } },
      ]);
      const onUsage = jest.fn();
      const parts = await readSuggestion({ onUsage, onFailure: jest.fn() });

      expect(parts).toEqual([{ type: 'text-delta', delta: 'answer' }]);
      expect(onUsage).toHaveBeenCalledTimes(1);
      expect(onUsage).toHaveBeenCalledWith({ inputTokens: 0, outputTokens: undefined });
    });

    it('reports usage before an error finish without adding public parts', async () => {
      modelProduces([
        { type: 'text-delta', text: 'answer' },
        { type: 'finish', finishReason: 'error', totalUsage: { inputTokens: 9, outputTokens: 0 } },
      ]);
      const observations: string[] = [];
      const parts = await readSuggestion({
        onUsage: (): void => { observations.push('usage'); },
        onFailure: (): void => { observations.push('failure'); },
      });

      expect(parts).toEqual([{ type: 'text-delta', delta: 'answer' }]);
      expect(observations).toEqual(['usage', 'failure']);
    });

    it('delivers usage observed after the consumer leaves the observer scope', async () => {
      modelProduces([
        { type: 'text-delta', text: 'answer' },
        { type: 'finish', totalUsage: { inputTokens: 100, outputTokens: 20 } },
      ]);
      const onUsage = jest.fn();
      const parts: unknown[] = [];
      const stream = withObserver({ onUsage, onFailure: jest.fn() }, () => vercelAIApi.stream({
        system: testSystem,
        prompt: testPrompt,
        signal: testSignal,
      }));

      /**
       * The consumer iterates outside the observer scope: a generator body
       * runs during iteration, so the integration must have captured the
       * observer when the stream was created
       */
      for await (const part of stream) {
        parts.push(part);
      }

      expect(parts).toEqual([{ type: 'text-delta', delta: 'answer' }]);
      expect(onUsage).toHaveBeenCalledWith({ inputTokens: 100, outputTokens: 20 });
    });

    it('does not consume final usage after the consumer stops', async () => {
      modelProduces([
        { type: 'text-delta', text: 'answer' },
        { type: 'finish', totalUsage: { inputTokens: 100, outputTokens: 20 } },
      ]);
      const onUsage = jest.fn();
      const stream = withObserver({ onUsage, onFailure: jest.fn() }, () => vercelAIApi.stream({
        system: testSystem,
        prompt: testPrompt,
        signal: testSignal,
      }));

      for await (const part of stream) {
        expect(part.type).toBe('text-delta');
        break;
      }
      expect(onUsage).not.toHaveBeenCalled();
    });

    it('reports a model failure and forwards an error part with the fallback message', async () => {
      modelProduces([{ type: 'error', error: new Error('gateway unavailable') }]);
      const onFailure = jest.fn();

      await expect(readSuggestion({ onFailure, onUsage: jest.fn() })).resolves.toEqual([
        { type: 'error', errorText: SUGGESTION_FALLBACK_MESSAGE, },
      ]);
      expect(onFailure).toHaveBeenCalledTimes(1);
    });
  });
});
