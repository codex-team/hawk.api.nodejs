import '../../src/env-test';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { JwtPayload } from 'jsonwebtoken';
import { createHash } from 'node:crypto';
import { OAuthErrorCode, OAuthGrantType } from '@hawk.so/types';
import { appendOAuthRoutes } from '../../src/oauth';
import { makeExpressRequest } from '../helpers/expressRequest';

describe('OAuth routes', () => {
  const userId = '507f1f77bcf86cd799439011';
  const clientId = 'test-client';
  const redirectUri = 'http://localhost:4567/callback?existing=value';
  const codeVerifier = 'a sufficiently long test verifier';
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const accessSecret = 'oauth-test-access-secret';
  const refreshSecret = 'oauth-test-refresh-secret';

  let app: express.Application;
  let requestBody: Record<string, unknown>;
  let createOAuthClient: jest.Mock;
  let findGrant: jest.Mock;
  let rotateRefreshJti: jest.Mock;
  let revoke: jest.Mock;
  let grant: any;

  function createSignedTokens(refreshJti = 'oauth-refresh-jti') {
    return {
      accessToken: jwt.sign({
        user_id: userId,
        client_id: clientId,
        scopes: ['mcp:tools', 'mcp:resources'],
      }, accessSecret, {
        expiresIn: '15m',
      }),
      refreshToken: jwt.sign({
        user_id: userId,
        client_id: clientId,
        scopes: ['mcp:tools', 'mcp:resources'],
      }, refreshSecret, {
        expiresIn: '30d',
        jwtid: refreshJti,
      }),
    };
  }

  beforeEach(() => {
    process.env.JWT_OAUTH_SECRET_ACCESS_TOKEN = accessSecret;
    process.env.JWT_OAUTH_SECRET_REFRESH_TOKEN = refreshSecret;
    process.env.OAUTH_REQUEST_STORE_TYPE = 'memory';
    requestBody = {};

    grant = {
      userId,
      clientId,
      revokedAt: null,
      jti: 'oauth-refresh-jti',
      scopes: ['mcp:tools', 'mcp:resources'],
      generateTokensPair: jest.fn((refreshJti?: string) =>
        Promise.resolve(createSignedTokens(refreshJti || grant.jti))),
    };
    createOAuthClient = jest.fn().mockResolvedValue(undefined);
    findGrant = jest.fn().mockResolvedValue(grant);
    rotateRefreshJti = jest.fn().mockResolvedValue(true);
    revoke = jest.fn().mockResolvedValue(true);
    const factories = {
      oauthFactory: {
        create: createOAuthClient,
        findGrant,
        rotateRefreshJti,
        revoke,
      },
    } as any;

    app = express();
    app.use((req, _res, next) => {
      req.body = requestBody;
      req.context = {
        user: { id: userId, accessTokenExpired: false },
        factories,
      } as any;
      next();
    });
    appendOAuthRoutes(app, factories);
  });

  async function post(path: string, body: Record<string, unknown>) {
    requestBody = body;

    return makeExpressRequest(app, 'POST', path);
  }

  it('advertises an issuer-origin authorization endpoint that forwards the request to Garage', async () => {
    const previousApiUrl = process.env.API_URL;
    const previousGarageUrl = process.env.GARAGE_URL;
    process.env.API_URL = 'https://api.example.com';
    process.env.GARAGE_URL = 'https://garage.example.com';

    try {
      const metadata = await makeExpressRequest(app, 'GET', '/.well-known/oauth-authorization-server');
      const authorizationEndpoint = new URL(metadata.body.authorization_endpoint);

      expect(authorizationEndpoint.origin).toBe(new URL(metadata.body.issuer).origin);
      const response = await makeExpressRequest(app, 'GET', authorizationEndpoint.pathname, {
        redirect_uri: redirectUri,
        state: 'state value',
        code_challenge: codeChallenge,
      });
      const destination = new URL(response.body);

      expect(response.status).toBe(302);
      expect(destination.origin + destination.pathname).toBe('https://garage.example.com/authorize');
      expect(destination.searchParams.get('redirect_uri')).toBe(redirectUri);
      expect(destination.searchParams.get('state')).toBe('state value');
      expect(destination.searchParams.get('code_challenge')).toBe(codeChallenge);
    } finally {
      if (previousApiUrl === undefined) delete process.env.API_URL;
      else process.env.API_URL = previousApiUrl;
      if (previousGarageUrl === undefined) delete process.env.GARAGE_URL;
      else process.env.GARAGE_URL = previousGarageUrl;
    }
  });

  it.each([
    'javascript://localhost',
    'ftp://127.0.0.1/callback',
    'ftp://[::1]/callback',
  ])('rejects a non-HTTP loopback redirect URI: %s', async (invalidRedirectUri) => {
    const response = await post('/authorize/oauth', {
      client_id: clientId,
      redirect_uri: invalidRedirectUri,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: OAuthErrorCode.invalidRequest });
  });

  it('authorizes a loopback redirect and exchanges its code using PKCE', async () => {
    const authorization = await post('/authorize/oauth', {
      client_id: clientId,
      redirect_uri: redirectUri,
      state: 'state value',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    expect(authorization.status).toBe(200);
    const callback = new URL(authorization.body.redirect_uri);
    expect(callback.origin + callback.pathname).toBe('http://localhost:4567/callback');
    expect(callback.searchParams.get('existing')).toBe('value');
    expect(callback.searchParams.get('state')).toBe('state value');

    const tokenResponse = await post('/token/oauth', {
      grant_type: OAuthGrantType.authorizationCode,
      code: callback.searchParams.get('code'),
      code_verifier: codeVerifier,
      client_id: clientId,
      redirect_uri: redirectUri,
    });

    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.body).toMatchObject({ token_type: 'Bearer', scope: 'mcp:tools mcp:resources' });
    expect(tokenResponse.body.access_token).toEqual(expect.any(String));
    expect(tokenResponse.body.refresh_token).toEqual(expect.any(String));
    expect(createOAuthClient).toHaveBeenCalledWith(userId, clientId, 'localhost:4567');
    expect(findGrant).toHaveBeenCalledWith(userId, clientId);
  });

  it('rotates the refresh token for the user and client grant', async () => {
    const authorization = await post('/authorize/oauth', {
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    const callback = new URL(authorization.body.redirect_uri);
    const tokenResponse = await post('/token/oauth', {
      grant_type: OAuthGrantType.authorizationCode,
      code: callback.searchParams.get('code'),
      code_verifier: codeVerifier,
      client_id: clientId,
      redirect_uri: redirectUri,
    });
    const currentRefreshToken = tokenResponse.body.refresh_token;
    const currentRefreshData = jwt.verify(currentRefreshToken, refreshSecret) as JwtPayload;

    const refreshed = await post('/token/oauth', {
      grant_type: OAuthGrantType.refreshToken,
      refresh_token: currentRefreshToken,
      client_id: clientId,
    });

    expect(refreshed.status).toBe(200);
    expect(refreshed.body.access_token).toEqual(expect.any(String));
    expect(refreshed.body.refresh_token).toEqual(expect.any(String));
    const rotatedRefreshData = jwt.verify(refreshed.body.refresh_token, refreshSecret) as JwtPayload;

    expect(rotatedRefreshData.jti).not.toBe(currentRefreshData.jti);
    expect(rotateRefreshJti).toHaveBeenCalledWith(
      userId,
      clientId,
      currentRefreshData.jti,
      rotatedRefreshData.jti
    );
  });

  it('rejects a refresh token used with a different client ID', async () => {
    const refreshToken = createSignedTokens().refreshToken;
    const response = await post('/token/oauth', {
      grant_type: OAuthGrantType.refreshToken,
      refresh_token: refreshToken,
      client_id: 'another-client',
    });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: OAuthErrorCode.invalidGrant });
    expect(findGrant).not.toHaveBeenCalled();
  });

  it('rejects an authorization code exchange with a mismatched redirect URI', async () => {
    const authorization = await post('/authorize/oauth', {
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    const code = new URL(authorization.body.redirect_uri).searchParams.get('code');

    const response = await post('/token/oauth', {
      grant_type: OAuthGrantType.authorizationCode,
      code,
      code_verifier: codeVerifier,
      client_id: clientId,
      redirect_uri: 'http://localhost:4567/other-callback',
    });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: OAuthErrorCode.invalidGrant });
    expect(createOAuthClient).not.toHaveBeenCalled();
  });
});
