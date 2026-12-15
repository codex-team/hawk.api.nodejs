import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Shared request context.
 *
 * Entered by the Express middleware after authentication, readable anywhere
 * in the same async flow: resolvers, route handlers and the code they call.
 *
 * Covers HTTP requests, including GraphQL operations over HTTP. GraphQL
 * subscriptions over WebSocket bypass the middleware, so the context is
 * absent there.
 */
export interface RequestContext {
  /**
   * Authenticated actor ID, when the request is authorized.
   */
  userId?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

/**
 * Request-scoped context propagated through the async flow.
 */
export const requestContext = {
  /**
   * Enter the context for the duration of the callback.
   *
   * @typeParam T - Callback result.
   * @param ctx - Context to expose inside the callback.
   * @param fn - Callback to run within the context.
   * @returns The callback result.
   */
  run: <T>(ctx: RequestContext, fn: () => T): T => storage.run(ctx, fn),

  /**
   * Read the context of the current async flow, if any.
   *
   * @returns The active context, or undefined outside a entered one.
   */
  get: (): RequestContext | undefined => storage.getStore(),
};
