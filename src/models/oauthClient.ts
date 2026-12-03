import { Collection, ObjectId, OptionalId } from 'mongodb';
import jwt from 'jsonwebtoken';
import AbstractModel from './abstractModel';

import type { Secret } from 'jsonwebtoken';
import type { OAuthClientDBScheme, TokenPermissions, TokensPair } from '@hawk.so/types';

export default class OAuthClientModel extends AbstractModel<OptionalId<OAuthClientDBScheme>> implements OAuthClientDBScheme {
  /**
   * External client identifier
   */
  public _id!: ObjectId;

  /**
   * Token owner id
   */
  public userId!: string;

  /**
   * OAuth client identifier, supplied as a Client ID Metadata Document URL.
   */
  public clientId!: string;

  /**
   * Hostname from the redirect URI used when this grant was authorized.
   */
  public redirectHost!: string;

  /**
   * OAuth scopes granted to this client.
   */
  public scopes!: string[];

  /**
   * What client is allowed to do
   */
  public permissions!: TokenPermissions[];

  /**
   * Label set by user
   */
  public label!: string;

  /**
   * Last time the client interacted with hawk api
   */
  public lastUsedAt!: Date | null;

  /**
   * Usage count
   */
  public requestCount!: number;

  /**
   * Creation date
   */
  public createdAt!: Date;

  /**
   * Current refresh-token identifier used to detect token reuse.
   */
  public jti!: string;

  /**
   * Time when this grant was revoked, or null while active.
   */
  public revokedAt!: Date | null;

  public collection!: Collection<OptionalId<OAuthClientDBScheme>>;

  constructor(oauthClient: OptionalId<OAuthClientDBScheme>) {
    super(oauthClient);
    this.collection = this.dbConnection.collection<OptionalId<OAuthClientDBScheme>>('oauthClients');
  }

  /**
   * Signs an access and refresh token pair for this stored grant.
   *
   * @param refreshJti - Refresh-token identifier; defaults to the grant's current JTI.
   * @returns The newly signed MCP access and refresh tokens.
   */
  public async generateTokensPair(refreshJti: string = this.jti): Promise<TokensPair> {
    const accessToken = jwt.sign(
      {
        user_id: this.userId,
        client_id: this.clientId,
        scopes: this.scopes,
      },
      process.env.JWT_OAUTH_SECRET_ACCESS_TOKEN as Secret,
      {
        expiresIn: '15m',
      }
    );

    const refreshToken = jwt.sign(
      {
        user_id: this.userId,
        client_id: this.clientId,
        scopes: this.scopes,
      },
      process.env.JWT_OAUTH_SECRET_REFRESH_TOKEN as Secret,
      {
        expiresIn: '30d',
        jwtid: refreshJti,
      }
    );

    return {
      accessToken,
      refreshToken,
    };
  }
}
