/* eslint-disable @typescript-eslint/camelcase, camelcase */
import express from 'express';
import crypto from 'node:crypto';
import { verifyJWT } from '../utils/verifyJWT';
import { createOAuthStore } from './store/storeFactory';
import { OAuthErrorCode, OAuthGrantType } from '@hawk.so/types';
import { generateOAuthClientId } from './helpers/generateOAuthClientId';
import { isLoopback } from './helpers/isLoopback';

import type { Request, Response } from 'express';
import type { OAuthRequest, OAuthTokenRequest, TokenResponse } from '@hawk.so/types';
import type { ContextFactories } from '../types/graphql';
import type { Secret } from 'jsonwebtoken';
import type {
  AuthorizationServerMetadataResponse,
  ClientInformationResponse,
  OAuthJWTData
} from './types';

/**
 * Redirect uris that are allowed to be used in OAuth Flow.
 * Restricts redirects to loopback interfaces and explicitly allowed URIs.
 */
const ALLOWED_REDIRECT_URIS = new Set<string>();

function isAllowedRedirectUri(uri: string): boolean {
  return isLoopback(uri) || ALLOWED_REDIRECT_URIS.has(uri);
}

/**
 * Implements OAuth Authorization Flow following
 * {@link https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-16 | OAuth 2.1}
 * and
 * {@link https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/authorization | Authorization in MCP}
 *
 * Flow:
 * 1. The client discovers the OAuth metadata and authorization endpoints.
 * 2. The user signs in and supplies an authorization header.
 * 3. The server generates an authorization code and stores the pending request data.
 * 4. The client exchanges the code together with the PKCE verifier for a token pair.
 * 5. Refresh tokens can be exchanged for a new access and refresh token pair.
 *
 * @param app - Express application instance
 * @param factories - context factories for database access
 */
export function appendOAuthRoutes(app: express.Application, factories: ContextFactories) {
  const store = createOAuthStore();

  /**
   * Issues a short-lived access token and a refresh token tied to a stored grant.
   *
   * @param userId - user identifier bound to the grant
   * @param clientId - client identifier bound to the grant
   * @param previousRefreshJti - present for refresh requests and atomically consumed
   * @returns TokenResponse or null if the grant disappeared or rotation lost a race
   */
  async function createTokenResponse(
    userId: string,
    clientId: string,
    previousRefreshJti?: string
  ): Promise<TokenResponse | null> {
    const grant = await factories.oauthFactory.findGrant(userId, clientId);

    if (!grant || grant.revokedAt) {
      return null;
    }

    const nextRefreshJti = previousRefreshJti ? crypto.randomUUID() : grant.jti;
    const tokensPair = await grant.generateTokensPair(nextRefreshJti);

    if (previousRefreshJti) {
      const rotated = await factories.oauthFactory.rotateRefreshJti(
        userId,
        clientId,
        previousRefreshJti,
        nextRefreshJti
      );

      if (!rotated) {
        return null;
      }
    }

    return {
      access_token: tokensPair.accessToken,
      refresh_token: tokensPair.refreshToken,
      token_type: 'Bearer',
      expires_in: 15 * 60,
      scope: grant.scopes.join(' '),
    };
  };

  /**
   * Authorization Server Discovery
   *
   * Client retrieves another set of metadata properties
   * that will allow it to know the endpoints it needs to complete the authorization flow
   */
  app.get(
    '/.well-known/oauth-authorization-server',
    (_req, res: Response<AuthorizationServerMetadataResponse>) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.json({
        issuer: `${process.env.API_URL}`,

        authorization_endpoint:
          `${process.env.API_URL}/authorize/oauth`,

        token_endpoint:
          `${process.env.API_URL}/token/oauth`,

        registration_endpoint:
         `${process.env.API_URL}/register/oauth`,

        response_types_supported: [ 'code' ],

        grant_types_supported: [
          OAuthGrantType.authorizationCode,
          OAuthGrantType.refreshToken,
        ],

        token_endpoint_auth_methods_supported: [
          'none',
        ],

        code_challenge_methods_supported: [
          'S256',
        ],
      });
    }
  );

  /** Forward the authorization request to the Garage consent page. */
  app.get('/authorize/oauth', (req, res) => {
    const queryIndex = req.originalUrl.indexOf('?');
    const query = queryIndex === -1 ? '' : req.originalUrl.slice(queryIndex);

    res.redirect(`${process.env.GARAGE_URL}/authorize${query}`);
  });

  /**
   * Dynamic Client Registration (DCR)
   *
   * Generates random clientId
   *
   * Currently we do not have any real authorization server, but this endpoint is still
   * implemented in order not to bug the user with manual clientId creation in some IDEs (VSCode)
   */
  app.post('/register/oauth', (req, res: Response<ClientInformationResponse>) => {
    res.status(201).json({
      client_id: generateOAuthClientId(),
      client_name: req.body.client_name,
      redirect_uris: req.body.redirect_uris,
      grant_types: [OAuthGrantType.authorizationCode, OAuthGrantType.refreshToken],
      response_types: [ 'code' ],
    });
  });

  /**
   * Authorization Endpoint callback
   * https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-16#name-authorization-endpoint
   *
   * Authenticates the resource owner and establishes
   * whether the resource owner grants or denies the client's access request
   *
   * Assuming the resource owner grants access, the authorization server redirects
   * the user agent back to the client using a redirect URI that passes server policy.
   * The redirect URI includes an authorization code and any local state
   * provided by the client earlier
   */
  app.post('/authorize/oauth', async (req: Request<{}, {}, OAuthRequest>, res, next) => {
    try {
      const {
        client_id,
        redirect_uri,
        state,
        code_challenge,
        code_challenge_method,
      } = req.body || {};

      if (
        req.context.user.accessTokenExpired ||
        !req.context.user.id
      ) {
        return res.status(401).json({
          error: OAuthErrorCode.invalidGrant,
        });
      }

      if (
        typeof client_id !== 'string' || !client_id ||
        typeof redirect_uri !== 'string' || !redirect_uri ||
        typeof code_challenge !== 'string' || !code_challenge || code_challenge.length > 128 ||
        (state !== undefined && typeof state !== 'string') ||
        code_challenge_method !== 'S256'
      ) {
        return res.status(400).json({
          error: OAuthErrorCode.invalidRequest,
        });
      }

      if (!isAllowedRedirectUri(redirect_uri)) {
        return res.status(400).json({
          error: OAuthErrorCode.invalidRequest,
        });
      }

      /**
       * Authorization code generation
       */
      const code = crypto
        .randomBytes(32)
        .toString('base64url');

      /**
       * Save OAuthRequest data to retrieve data on the next step
       */
      await store.saveOAuthRequest(code, {
        userId: req.context.user.id,
        clientId: client_id,
        redirectUri: redirect_uri,
        codeChallenge: code_challenge,
      });

      const callback = new URL(redirect_uri);

      /**
       * Add parameters to redirect_uri
       */
      callback.searchParams.set('code', code);

      if (state) {
        callback.searchParams.set('state', state);
      }

      return res.json({
        redirect_uri: callback.toString(),
      });
    } catch (error) {
      next(error);
    }
  });

  /**
   * Token Endpoint
   * https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-16#name-token-endpoint
   *
   * Token endpoint is used by the client to exchange the authorization code to access token or
   * generate new {@link TokensPair} by refresh token
   *
   * ON 'authorization_code' GRANT TYPE:
   * - Validates the authorization code, validates the code verifier, and ensures that
   *   the redirect URI received matches the URI used to redirect the user agent to the client in previous step.
   *   If valid, the authorization server responds back with an access token
   *
   */
  app.post('/token/oauth', async (req: Request<{}, {}, OAuthTokenRequest>, res, next) => {
    try {
      const { body } = req;

      if (!body || typeof body !== 'object') {
        return res.status(400).json({ error: OAuthErrorCode.invalidRequest });
      }

      res.set('Cache-Control', 'no-store');
      res.set('Pragma', 'no-cache');

      if (body.grant_type === OAuthGrantType.refreshToken) {
        const {
          refresh_token,
          client_id,
        } = body;

        if (typeof refresh_token !== 'string' || !refresh_token ||
          typeof client_id !== 'string' || !client_id) {
          return res.status(400).json({ error: OAuthErrorCode.invalidRequest });
        }

        const data = verifyJWT<OAuthJWTData>(refresh_token, process.env.JWT_OAUTH_SECRET_REFRESH_TOKEN as Secret);

        if (!data) {
          return res.status(400).json({ error: OAuthErrorCode.invalidGrant });
        }

        if (
          typeof data.userId !== 'string' ||
          typeof data.clientId !== 'string' ||
          typeof data.jti !== 'string' ||
          data.clientId !== client_id
        ) {
          return res.status(400).json({ error: OAuthErrorCode.invalidGrant });
        }

        const grant = await factories.oauthFactory.findGrant(data.userId, client_id);

        if (!grant || grant.revokedAt) {
          return res.status(400).json({ error: OAuthErrorCode.invalidGrant });
        }

        if (grant.jti !== data.jti) {
          await factories.oauthFactory.revoke(data.userId, client_id);

          return res.status(400).json({ error: OAuthErrorCode.invalidGrant });
        }

        const response = await createTokenResponse(data.userId, client_id, data.jti);

        if (!response) {
          await factories.oauthFactory.revoke(data.userId, client_id);
          console.warn(`[OAuth] couldn't rotate refresh token for client: ${client_id}`);

          return res.status(400).json({ error: OAuthErrorCode.invalidGrant });
        }

        return res.json(response);
      }

      if (body.grant_type !== OAuthGrantType.authorizationCode) {
        return res.status(400).json({
          error: OAuthErrorCode.unsupportedGrantType,
        });
      }

      const {
        code,
        code_verifier,
        client_id,
        redirect_uri,
      } = body;

      if (
        typeof code !== 'string' || !code ||
        typeof code_verifier !== 'string' || !code_verifier ||
        typeof client_id !== 'string' || !client_id ||
        typeof redirect_uri !== 'string' || !redirect_uri
      ) {
        return res.status(400).json({ error: OAuthErrorCode.invalidRequest });
      }

      /**
       * Retrieve OAuthRequest data from the store
       */
      const data = await store.getOAuthRequest(code);

      /**
       * Validate codeChallenge
       */
      const calculatedChallenge = crypto
        .createHash('sha256')
        .update(code_verifier)
        .digest('base64url');

      if (
        !data ||
        data.clientId !== client_id ||
        data.redirectUri !== redirect_uri ||
        calculatedChallenge !== data.codeChallenge
      ) {
        return res.status(400).json({ error: OAuthErrorCode.invalidGrant });
      }

      await factories.oauthFactory.create(
        data.userId,
        data.clientId,
        new URL(data.redirectUri).host
      );

      const response = await createTokenResponse(data.userId, data.clientId);

      if (!response) {
        console.warn(`[OAuth] couldn't create token response for client: ${data.clientId}`);

        return res.status(400).json({ error: OAuthErrorCode.invalidGrant });
      }

      return res.json(response);
    } catch (error) {
      next(error);
    }
  });
};
