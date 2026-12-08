import '../../src/env-test';
import { generateText, streamText } from 'ai';
import { vercelAIApi } from '../../src/integrations/vercel-ai/';
import { SUGGESTION_FALLBACK_MESSAGE } from '../../src/services/askAi/security/nonceEcho';

jest.mock('ai', () => ({
  generateText: jest.fn(),
  streamText: jest.fn(),
}));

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
  });

  it('reports final completion usage privately, including a zero and missing direction', async () => {
    (generateText as jest.Mock).mockResolvedValue({
      text: 'answer',
      totalUsage: { inputTokens: 0, outputTokens: undefined },
      steps: [{ usage: { inputTokens: 999, outputTokens: 999 } }],
    });
    const onUsage = jest.fn();

    await expect(vercelAIApi.complete({ system: testSystem, prompt: testPrompt, onUsage })).resolves.toBe('answer');
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 0, outputTokens: undefined });
  });

  it('reports final usage before an error finish without changing text', async () => {
    (generateText as jest.Mock).mockResolvedValue({
      text: 'answer', finishReason: 'error', totalUsage: { inputTokens: 9, outputTokens: 0 },
    });
    const observations: string[] = [];

    const result = await vercelAIApi.complete({
      system: testSystem,
      prompt: testPrompt,
      onUsage: () => { observations.push('usage'); },
      onFailure: () => { observations.push('failure'); },
    });

    expect(result).toBe('answer');
    expect(observations).toEqual(['usage', 'failure']);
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
     * @returns {Promise<unknown[]>} suggestion parts, in order
     */
    async function readSuggestion(): Promise<unknown[]> {
      const parts = [];

      for await (const part of vercelAIApi.stream({
        system: testSystem,
        prompt: testPrompt,
        signal: testSignal,
      })) {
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
      const parts = [];

      for await (const part of vercelAIApi.stream({ system: testSystem, prompt: testPrompt, signal: testSignal, onUsage })) {
        parts.push(part);
      }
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
      const parts = [];

      for await (const part of vercelAIApi.stream({
        system: testSystem,
        prompt: testPrompt,
        signal: testSignal,
        onUsage: () => { observations.push('usage'); },
        onFailure: () => { observations.push('failure'); },
      })) {
        parts.push(part);
      }
      expect(parts).toEqual([{ type: 'text-delta', delta: 'answer' }]);
      expect(observations).toEqual(['usage', 'failure']);
    });

    it('does not consume final usage after the consumer stops', async () => {
      modelProduces([
        { type: 'text-delta', text: 'answer' },
        { type: 'finish', totalUsage: { inputTokens: 100, outputTokens: 20 } },
      ]);
      const onUsage = jest.fn();

      for await (const part of vercelAIApi.stream({ system: testSystem, prompt: testPrompt, signal: testSignal, onUsage })) {
        expect(part.type).toBe('text-delta');
        break;
      }
      expect(onUsage).not.toHaveBeenCalled();
    });

    it('should turn a model failure into an error part carrying the fallback message', async () => {
      modelProduces([{ type: 'error', error: new Error('gateway unavailable') }]);

      await expect(readSuggestion()).resolves.toEqual([
        { type: 'error', errorText: SUGGESTION_FALLBACK_MESSAGE, },
      ]);
    });
  });
});
