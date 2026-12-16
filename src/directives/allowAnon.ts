import { defaultFieldResolver, GraphQLSchema } from 'graphql';
import { mapSchema, MapperKind, getDirective } from '@graphql-tools/utils';
import { ResolverContextBase, UnknownGraphQLResolverResult } from '../types/graphql';
import { AccessTokenExpiredError } from '../errors';
import { AuthenticationError } from 'apollo-server-express';

/**
 * Root operation types where authentication decisions apply.
 * Nested object fields inherit access from their parent root field.
 */
const ROOT_OPERATION_TYPES = new Set(['Query', 'Mutation', 'Subscription']);

/**
 * Authorizes the user or throws an error if the data is incorrect
 *
 * @param context - request context
 */
function checkUser(context: ResolverContextBase): void {
  if (context.user && context.user.accessTokenExpired) {
    throw new AccessTokenExpiredError();
  }

  if (context.user && !context.user.id) {
    throw new AuthenticationError(
      'You must be signed in to view this resource.'
    );
  }
}

/**
 * Defines the @allowAnon directive and default authentication for root fields.
 *
 * Authentication is decided per root field: @allowAnon fields stay public,
 * every other Query/Mutation/Subscription field requires a signed-in user.
 * Nested fields are not wrapped so an anonymous-allowed root field cannot
 * unlock sibling protected root fields via shared request context.
 *
 * @param directiveName - directive name to use in the schema
 */
export default function allowAnonDirective(directiveName = 'allowAnon'): {
  allowAnonDirectiveTypeDefs: string;
  allowAnonDirectiveTransformer: (schema: GraphQLSchema) => GraphQLSchema;
} {
  return {
    allowAnonDirectiveTypeDefs: `
    """
    Allow access to the field to anonymous users
    """
    directive @${directiveName} on FIELD_DEFINITION
    `,
    allowAnonDirectiveTransformer: (schema: GraphQLSchema) =>
      mapSchema(schema, {
        [MapperKind.OBJECT_FIELD]: (fieldConfig, _fieldName, typeName) => {
          /**
           * Only gate root operation fields. Nested fields rely on the parent
           * root field having already been authorized.
           */
          if (!ROOT_OPERATION_TYPES.has(typeName)) {
            return fieldConfig;
          }

          const allowAnon = getDirective(schema, fieldConfig, directiveName)?.[0];

          if (allowAnon) {
            return fieldConfig;
          }

          const {
            resolve = defaultFieldResolver,
          } = fieldConfig;

          fieldConfig.resolve = async function (...resolverArgs): UnknownGraphQLResolverResult {
            const [, , context] = resolverArgs;

            checkUser(context);

            return resolve.apply(this, resolverArgs);
          };

          return fieldConfig;
        },
      }),
  };
}
