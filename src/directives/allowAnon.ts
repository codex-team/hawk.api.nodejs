import { defaultFieldResolver, GraphQLSchema } from 'graphql';
import { mapSchema, MapperKind, getDirective } from '@graphql-tools/utils';
import { UnknownGraphQLResolverResult } from '../types/graphql';
import { checkUser } from './checkUser';

/**
 * Defines the @allowAnon directive and default authentication for root fields.
 *
 * Authentication is decided per root field: @allowAnon fields stay public,
 * every other Query/Mutation/Subscription field requires a signed-in user.
 * Nested fields are not wrapped so an anonymous-allowed root field cannot
 * unlock sibling protected root fields via shared request context.
 * Applying @allowAnon to a non-root field fails at schema build time.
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
        /**
         * Gate Query / Mutation / Subscription fields from the schema's own
         * root types (via MapperKind.ROOT_FIELD).
         */
        [MapperKind.ROOT_FIELD]: (fieldConfig) => {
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
        /**
         * Non-root object fields: reject misplaced @allowAnon instead of
         * silently ignoring it. Root fields are handled by ROOT_FIELD above
         * (more specific mapper wins in @graphql-tools/utils).
         */
        [MapperKind.OBJECT_FIELD]: (fieldConfig, fieldName, typeName) => {
          const allowAnon = getDirective(schema, fieldConfig, directiveName)?.[0];

          if (allowAnon) {
            throw new Error(
              `@${directiveName} can only be applied to root operation fields, got ${typeName}.${fieldName}`
            );
          }

          return fieldConfig;
        },
      }),
  };
}
