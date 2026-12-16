import { AuthenticationError } from 'apollo-server-express';
import { AccessTokenExpiredError } from '../errors';
import { ResolverContextBase } from '../types/graphql';

/**
 * Authorizes the user or throws when the access token is expired or missing.
 * Prefer AccessTokenExpiredError so clients can refresh before treating the
 * caller as fully anonymous.
 *
 * @param context - request context
 */
export function checkUser(context: ResolverContextBase): void {
  if (context.user?.accessTokenExpired) {
    throw new AccessTokenExpiredError();
  }

  if (context.user && !context.user.id) {
    throw new AuthenticationError(
      'You must be signed in to view this resource.'
    );
  }
}

/**
 * Require an authenticated user id on the request context.
 * Throws AccessTokenExpiredError when the token is expired.
 *
 * @param context - request context
 * @returns authenticated user id
 */
export function requireUserId(context: ResolverContextBase): string {
  checkUser(context);

  const userId = context.user?.id;

  if (!userId) {
    throw new AuthenticationError('You must be signed in to view this resource.');
  }

  return userId;
}
