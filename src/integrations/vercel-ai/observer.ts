import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Final token measurements reported by the provider for one call.
 *
 * A missing direction was not observed; the consumer decides what that means.
 */
export interface AiCallUsage {
  inputTokens?: number;
  outputTokens?: number;
}

/**
 * Receives observations from the provider during a tracked AI call.
 *
 * Owned by the integration: the services layer never appears in its types.
 */
export interface AiCallObserver {
  /**
   * Receives the final token measurements reported by the provider.
   *
   * @param usage - Final measurements of the completed call.
   */
  onUsage: (usage: AiCallUsage) => void;

  /**
   * Reports a provider error finish, after any final measurements.
   */
  onFailure: () => void;
}

const storage = new AsyncLocalStorage<AiCallObserver>();

/**
 * Provider-observation context for the AI call currently being made.
 *
 * Entered around the transport call, so the integration reports usage
 * without receiving callbacks from its callers.
 */
export const aiCallObserver = {
  /**
   * Enter the observer for the duration of the callback.
   *
   * @typeParam T - Callback result.
   * @param observer - Observer receiving provider observations.
   * @param fn - Callback making the transport call.
   * @returns The callback result.
   */
  run: <T>(observer: AiCallObserver, fn: () => T): T => storage.run(observer, fn),

  /**
   * Read the observer of the current transport call, if any.
   *
   * @returns The active observer, or undefined for an untracked call.
   */
  current: (): AiCallObserver | undefined => storage.getStore(),
};
