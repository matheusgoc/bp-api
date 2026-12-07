import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { requireRole } from '../../lib/access';
import { batchGetAll, ddb, TABLE_NAME } from '../../lib/dynamo';
import { badRequest, json, serverError } from '../../lib/http';
import { decodeCursor, encodeCursor, parseTake } from '../../lib/pagination';
import { logger } from '../../lib/powertools';
import {
  CustomerOfferItem,
  CustomerOfferModel,
  customerOffersKey,
  toCustomerOfferModel,
} from '../../models/customerOffer';
import { LocationItem, locationKey } from '../../models/location';
import { OfferItem, offerKey } from '../../models/offer';
import { PlaceItem } from '../../models/place';
import { UserRole } from '../../models/user';

type Key = { PK: string; SK: string };
const keyId = (key: Key) => `${key.PK}|${key.SK}`;
const placeKey = (placeId: string): Key => ({ PK: `PLACE#${placeId}`, SK: 'METADATA' });

// The page's offers, places and locations, in one batched read (distinct keys only)
const loadRefs = async (items: CustomerOfferItem[]): Promise<Map<string, Record<string, unknown>>> => {
  const keys = new Map<string, Key>();
  const add = (key: Key) => keys.set(keyId(key), key);
  for (const item of items) {
    add(offerKey(item.offerId));
    add(placeKey(item.placeId));
    if (item.locationId) add(locationKey(item.placeId, item.locationId));
  }

  const fetched = keys.size ? await batchGetAll([...keys.values()]) : [];
  return new Map(fetched.map((ref) => [keyId(ref as Key), ref]));
};

/**
 * List Customer Offers
 * GET /profile/offers (Cognito-protected, any user)
 * 
 * list the current signed in customer applied offers 
 * — open and used ones (history) 
 * — newest applied first (GSI2)
 * 
 * each with its offer's live fields, place and location summaries, and status: used once validated,
 * otherwise the offer's own (active/expired/canceled; canceled too for a soft-deleted location)
 * 
 * @param ?take (default 20, capped at 100)
 * @param ?cursor — cursor-based pagination, tied to the caller
 */
export const handler = async (
  event: APIGatewayProxyEvent,
  context: Context,
): Promise<APIGatewayProxyResult> => {
  logger.addContext(context);

  const parsedTake = parseTake(event.queryStringParameters?.take);
  if ('error' in parsedTake) return badRequest(parsedTake.error);
  const { take } = parsedTake;

  const cursorParam = event.queryStringParameters?.cursor;

  try {
    const access = await requireRole(event, Object.values(UserRole));
    if ('response' in access) return access.response;
    const { user } = access;

    // a cursor is only valid for the caller's own list
    const listKey = customerOffersKey(user.id);
    let exclusiveStartKey: Record<string, unknown> | undefined;
    if (cursorParam) {
      exclusiveStartKey = decodeCursor(cursorParam, listKey);
      if (!exclusiveStartKey) return badRequest('INVALID_CURSOR');
    }

    const result = await ddb.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: 'GSI2',
        KeyConditionExpression: 'GSI2PK = :pk',
        ExpressionAttributeValues: { ':pk': listKey },
        ScanIndexForward: false, // newest first
        Limit: take,
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );

    const items = (result.Items ?? []) as CustomerOfferItem[];
    const refs = await loadRefs(items);

    const now = new Date();
    const data: CustomerOfferModel[] = [];
    for (const item of items) {
      const offer = refs.get(keyId(offerKey(item.offerId))) as OfferItem | undefined;
      if (!offer) continue; // offers are never deleted — only a broken reference lands here
      const place = refs.get(keyId(placeKey(item.placeId))) as PlaceItem | undefined;
      const location = item.locationId
        ? (refs.get(keyId(locationKey(item.placeId, item.locationId))) as LocationItem | undefined)
        : undefined;
      data.push(toCustomerOfferModel(item, offer, now, { place, location }));
    }

    const nextCursor = result.LastEvaluatedKey
      ? encodeCursor(listKey, result.LastEvaluatedKey)
      : null;

    logger.info('Customer offers listed', {
      userId: user.id,
      count: data.length,
      take,
      hasNextPage: !!nextCursor,
    });
    return json(200, {
      data,
      meta: {
        take,
        hasPreviousPage: !!cursorParam,
        hasNextPage: !!nextCursor,
        nextCursor,
      },
    });
  } catch (error) {
    logger.error('Failed to list customer offers', error as Error);
    return serverError();
  }
};
