import jwt from 'jsonwebtoken';

import type { Secret } from 'jsonwebtoken';
import type { UserJWTData } from '../types/graphql';

/**
 * Verifes given JWT token.
 * Decodes JWT and extracts UserJWTData
 *
 * @param token JWT
 * @param tokenType type of token to verify
 * @returns UserJWTData or null if JWT can not be verified
 */
export function verifyJWT<T extends object = UserJWTData>(token: string, tokenSecret: Secret): T | null {
  try {
    return jwt.verify(
      token,
      tokenSecret
    ) as T;
  } catch {
    return null;
  }
};
