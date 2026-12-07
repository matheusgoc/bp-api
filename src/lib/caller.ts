import type { APIGatewayProxyEvent } from 'aws-lambda';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { resolveExternalId } from './auth';



/**
 * For public routes (no Gateway authorizer) that still behave differently for a signed-in caller:
 * GET /places?published=false|all and GET /places/{id} 
 * kept out of ./auth, which nearly every handler imports through ./access, so only these functions bundle aws-jwt-verify
 */

const isLocal = !!process.env.DYNAMODB_ENDPOINT;

type Verifier = { verify: (token: string) => Promise<{ sub: string }> };


/**
 * CognitoJwtVerifier.create() rejects an empty pool id
 * and only the functions calling this get USER_POOL_ID/USER_POOL_CLIENT_ID
 */
let verifier: Verifier | undefined;
const getVerifier = (): Verifier =>
  (verifier ??= CognitoJwtVerifier.create({
    userPoolId: process.env.USER_POOL_ID ?? '',
    tokenUse: 'id',
    clientId: process.env.USER_POOL_CLIENT_ID ?? '',
  }));


/**
 * The caller's Cognito sub, verified here against the user pool (the route has no Gateway authorizer)
 * under SAM local there's no pool to verify against, so it falls back to resolveExternalId's unverified decode
 * undefined when the caller can't be identified (no token, or an invalid/expired one)
 */
export const resolveVerifiedExternalId = async (
  event: APIGatewayProxyEvent,
): Promise<string | undefined> => {
  if (isLocal) {
    const auth = await resolveExternalId(event);
    return 'error' in auth ? undefined : auth.externalId;
  }

  const header = event.headers?.Authorization ?? event.headers?.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
  if (!token) return undefined;

  try {
    const payload = await getVerifier().verify(token);
    return payload.sub;
  } catch {
    return undefined;
  }
};
