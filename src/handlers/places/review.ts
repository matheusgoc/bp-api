import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { requireRole } from '../../lib/access';
import { ddb, TABLE_NAME } from '../../lib/dynamo';
import { badRequest, json, notFound, serverError } from '../../lib/http';
import { logger } from '../../lib/powertools';
import { PlaceItem, PlaceStatus, toPlaceModel } from '../../models/place';
import { UserRole } from '../../models/user';

interface ReviewDto {
  status?: PlaceStatus;
  reason?: string | null;
}

/**
 * Review Place
 *
 * PATCH /places/{id}/review (Cognito-protected, admin only)
 * change place status — admin-only so an owner can't approve (and then publish) their own place
 * reason is optional and explains the given status, so omitting it (or null) clears the previous review's one
 */
export const handler = async (
  event: APIGatewayProxyEvent,
  context: Context,
): Promise<APIGatewayProxyResult> => {
  logger.addContext(context);

  const id = event.pathParameters?.id;
  if (!id) return badRequest('PATH_PARAMETER_REQUIRED', 'id');

  let reviewDto: ReviewDto;
  try {
    reviewDto = JSON.parse(event.body ?? '{}');
  } catch {
    return badRequest('INVALID_JSON');
  }

  const availableStatuses = Object.values(PlaceStatus);
  if (!reviewDto.status || !availableStatuses.includes(reviewDto.status)) {
    return badRequest('FIELD_INVALID', 'status', `must be one of: ${availableStatuses.join(', ')}`);
  }

  const reason = reviewDto.reason ?? '';
  if (typeof reason !== 'string') {
    return badRequest('FIELD_INVALID', 'reason', 'must be a string');
  }

  try {
    const access = await requireRole(event, [UserRole.ADMIN]);
    if ('response' in access) return access.response;

    const result = await ddb.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: `PLACE#${id}`, SK: 'METADATA' },
        UpdateExpression: 'SET #status = :status, #reason = :reason, updatedAt = :updatedAt',
        ConditionExpression: 'attribute_exists(PK)',
        ExpressionAttributeNames: { '#status': 'status', '#reason': 'reason' },
        ExpressionAttributeValues: {
          ':status': reviewDto.status,
          ':reason': reason.trim(),
          ':updatedAt': new Date().toISOString(),
        },
        ReturnValues: 'ALL_NEW',
      }),
    );

    logger.info('Place reviewed', { id, status: reviewDto.status });
    return json(200, toPlaceModel(result.Attributes as PlaceItem));
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      return notFound('Place not found');
    }
    logger.error('Failed to review place', error as Error);
    return serverError();
  }
};
