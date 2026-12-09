# Bairro Promo API

Serverless backend to server the [Bairro Promo](https://github.com/matheusgoc/bairropromo) mobile app. It runs on top of AWS Serverless Lambda functions service and DynamoDB NoSQL database for data persistence.

**Stack:** AWS Lambda (Node.js 22, TypeScript) · API Gateway (REST) · DynamoDB (single-table) · Cognito · CDK · SAM CLI (local dev) · Lambda Powertools · X-Ray · Bun (package manager / script runner)

## Prerequisites

- [Bun](https://bun.sh) ≥ 1.1 (package manager + runs the CDK app's TypeScript directly)
- Node.js ≥ 20 (Jest and the CDK CLI run on Node)
- Docker Desktop
- [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html)
- AWS CLI configured (`aws configure`) — only needed for deploying

## Setup

Install dependencieys first:

```bash
bun install
```

### CLIs

Some command lines interface are required to run and deploy the application. 

#### CDK CLI

The CDK CLI is a project dev dependency, so it's available without a global install via 

`bunx cdk <command>` or `bun run cdk -- <command>`

You may also install `cdk` on your global path for convinience:

```bash
# install 
$ bun install -g aws-cdk

# verify
$ cdk --version 
```

#### SAM CLI

SAM CLI is a separate AWS tool (Python-based, not an npm package). 

On macOS:

```bash
# install
$ brew install aws-sam-cli

# verify
$ sam --version
```

No Homebrew? AWS also publishes a standalone `.pkg` installer — see the [SAM CLI install docs](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html).

## Run

### 6 steps

*Steps 1 through 3 are one-time per session!*

1. Start local DynamoDB (+ admin UI at http://localhost:8001) and MinIO (S3-compatible local storage, console at http://localhost:9001)

      ```bash
      $ bun local:storage
      ```

      same as `docker compose up -d`

2. Create the local table (idempotent)

      ```bash
      $ bun local:table
      ```

      same as `node scripts/create-local-table.mjs`

3. Create the local bucket (idempotent)

      ```bash
      $ bun local:bucket
      ```

      same as `node scripts/create-local-bucket.mjs`

4. Synthesize the CloudFormation template once

      ```bash
      $ bun synth
      ````

      same as `bun run build && cdk synth --no-staging`

5. Live Reload - rebuild handlers on every save (Terminal A):

      ```bash
      $ bun watch
      ```

      same as `node scripts/build.mjs --watch`

6. Serve the API at http://localhost:3001 (Terminal B)

      ```bash
      $ bun local:api
      ```
      
      same as 
      
      `sam local start-api -t cdk.out/BpApiStack.template.json --docker-network bp-api --env-vars env.json --host 0.0.0.0 --port 3001`

      `--host 0.0.0.0` also serves it on your network, so the app on a phone can reach it at `http://<your Mac's IP>:3001` (`ipconfig getifaddr en0` prints the IP).

      Or run steps 5 and 6 together in one terminal:

      ```bash
      $ bun start
      ```

      same as `bun run watch & bun run local:api; wait` — backgrounds the esbuild watcher, runs SAM local in the foreground, and `Ctrl+C` stops both.

Live reload works because `cdk synth --no-staging` makes the template point at `dist/` directly, and SAM local reads the code fresh on each request — so `bun run watch` rebuilds and the next request runs your new code. Re-run `bun run synth` only when you change **infrastructure** (routes, env vars, new functions).

SAM local **does not enforce** the Cognito authorizer, so POST/PUT/PATCH work locally without a token. In AWS they require a valid JWT (`Authorization: Bearer <idToken>`).

> [!NOTE]
`sam local start-api` on **step 6** needs a **valid AWS SSO session**, even though it only serves local requests. The synthesized template always includes a `BootstrapVersion` parameter (`AWS::SSM::Parameter::Value<String>`, added automatically by CDK for the real `cdk deploy` bootstrap check), and SAM resolves every template parameter — including that one — against real AWS when it loads the template, regardless of whether anything local actually uses it. If step 6 fails with something like `TokenRetrievalError: Error when retrieving token from sso`, refresh your session and retry:
> ```bash
> aws sso login  # or: aws sso login --sso-session <your-sso-session-name>
> ```

### Try

```bash
curl http://localhost:3001/health
```

## Database

Data persistence is based on AWS DynamoDB NoSQL database. You can access it through AWS Console on production and DynamoDB UI Admin locally. There is also a seeder to populates categories. See below for more information:

### Data Access

**Local**: `docker compose up -d` (step 1) also starts [dynamodb-admin](https://github.com/aaronshaf/dynamodb-admin) at http://localhost:8001 — a browser UI to view/edit/delete items and run queries against DynamoDB Local.

**Production (AWS)**: there's no hosted admin UI. 
Access DynamoDB on the AWS Console directly at 

`DynamoDB → Tables → your table → Explore table items`

### Seed

Populate the default categories (idempotent — safe to re-run):

```bash
# local
bun run local:seed:categories

# production
bun run seed:categories
```

> [!NOTE]
Requires the table to already exist. It targets local DynamoDB by default.

To seed a deployed stack (staging | production) instead, leave `DYNAMODB_ENDPOINT` unset (so the AWS SDK talks to real DynamoDB using your normal AWS credentials/region) and pass the deployed table name — from the `TableName` CDK output, or `bunx cdk deploy` output, or `aws cloudformation describe-stacks --stack-name BpApiStack --query "Stacks[0].Outputs"`:

```bash
TABLE_NAME=<deployed-table-name> AWS_PROFILE=<profile> bun run seed:categories
```

Your AWS credentials need `dynamodb:PutItem` on that table.

## Images (S3)

File uploads (place `photo`/`logo`, and any future upload location) follow a **presign → upload → approve** flow, going straight from the mobile app to S3 rather than through Lambda:

1. **Presign** — an endpoint like `PATCH /places/{id}/images/{type}` returns a short-lived presigned PUT URL for a *draft* key.
2. **Upload** — the app PUTs the file bytes directly to that URL (e.g. with `expo-file-system`'s `uploadAsync`); the draft URL is recorded on the entity (`draftPhoto`/`draftLogo`) and returned in place responses, so the app's owner/admin place management view can show the pending image.
3. **Approve** — an endpoint like `PATCH /places/{id}/images/{type}/approve` copies the object server-side from its draft key to a live key and only then clears the draft. Draft and live keys are versioned (`places/{id}/{type}-draft-{version}.{ext}`, `places/{id}/{type}-{version}.{ext}`), so every upload and every approval gets a new URL — clients and caches never keep showing an old image — and the object each one replaces is deleted. This is the hook point for future image verification/moderation before an image becomes the place's public `photo`/`logo`.

**Local**: MinIO (S3-compatible) runs via `docker compose up -d`, bucket created by `bun local:bucket`. Two env vars point at it for different reasons — `S3_ENDPOINT` (server-side calls like approve) must resolve inside the docker network (`http://minio:9000`); `S3_PRESIGN_ENDPOINT` (baked into presigned URLs) must resolve from the host (`http://localhost:9000`).

**Production (AWS)**: the bucket is provisioned by CDK with CORS enabled and public read on the `places/*` prefix — every place image, live and draft. The public `photo`/`logo` fields only change on approve, but a draft is fetchable by its URL before that.

## Test

```bash
# tsc --noEmit
bun run typecheck   

# builds handlers, then runs Jest (handler + CDK assertion tests)
bun run test        
```

## Deploy

```bash
# once per account/region
bunx cdk bootstrap
bun run deploy
```

Outputs include `ApiUrl`, `UserPoolId`, `UserPoolClientId`, `TableName`, and `ImagesBucketName` — the first three go into the mobile app's config (e.g., Amplify/amazon-cognito-identity-js).

## Architecture

```
Mobile App (Expo)
      │  HTTPS + Cognito JWT
      ▼
API Gateway (REST, stage v1) ── Cognito Authorizer
      │
      ├── endpoints...
                    │
                    ▼
             DynamoDB (single-table: PK/SK + GSI1 + GSI2)
```

Infrastructure is defined in TypeScript with **CDK** (`lib/bp-api-stack.ts`), which synthesizes CloudFormation. Locally, **SAM CLI** runs the synthesized template in Docker containers against **DynamoDB Local**.

- Every Lambda has **X-Ray tracing**, a dedicated **CloudWatch log group** (1-week retention), and **Lambda Powertools** (structured logs, tracer, metrics).
- Handlers are bundled per-function with **esbuild** into `dist/<name>/index.js`. Only the DynamoDB-family AWS SDK v3 packages are excluded from the bundle (they ship with the runtime) — other `@aws-sdk/*` packages, like the S3 client/presigner used for image uploads, are bundled in.
- Place `photo`/`logo` uploads go directly to an **S3 bucket** via a presigned PUT URL (`PATCH /places/{id}/images/{type}`) — see [Images (S3)](#images-s3).
- DynamoDB uses single-table design: places are `PK=PLACE#<id>, SK=METADATA`. `GSI1PK` is **sparse** — it's only set to `PLACE#PUBLISHED` while a place is published, so `GET /places` is a plain query against `GSI1` with no filter expression, and naturally excludes drafts/unpublished places. `GSI2PK` is always `'PLACE'` (set once at creation) and backs the unrestricted `?published=all`/`?published=false` listing views. **category** reuses the exact same pattern (`PK=CATEGORY#<id>`, `GSI1PK='CATEGORY#ENABLED'` sparse on `enabled`, `GSI2PK='CATEGORY'` always) in the same table — no schema change was needed. **Locations** live in their place's partition (`PK=PLACE#<placeId>, SK=LOCATION#<id>`, no GSI attributes), so `GET /places/{id}` fetches a place and all its locations with a single query. **Offers** are their own items (`PK=OFFER#<id>, SK=METADATA`) — kept out of the place partition since they're never deleted and would pile up there — reached through the same two index patterns: a sparse `GSI1PK=OFFER#ACTIVE#PLACE#<placeId>` (only while active, `GSI1SK` = the offer's end) that the previews query for live offers, and an always-present `GSI2PK=OFFER#PLACE#<placeId>` (`GSI2SK=createdAt`) behind the paginated offers list.
- The domain model is **place** (central), **location**, **offer**, **category**, **user** — a place has many locations and offers, one category, and one or more owning users. An offer always belongs to a place and optionally to one of its locations. All five are implemented.

## Endpoints

JWT-required routes expect `Authorization: Bearer <idToken>` (Cognito), enforced by API Gateway's Cognito authorizer in AWS. (**SAM local does not enforce it** — those routes work locally without a token.)

The "owner/admin" routes additionally look up the caller's profile and return `403` unless its `role` is `owner` or `admin`. The "place owner/admin" routes go one step further: an owner must also be one of the place's owners (its internal `ownerBy` list, set to the creator by `POST /places`, extended by `PATCH /places/{id}/grant` and reduced by `PATCH /places/{id}/revoke`) — `403` otherwise, `404` if the place doesn't exist. Admins can manage every place. Locations and offers follow their place's ownership. The "admin" routes accept admins only.

### Health

| Method | Path      | Auth   | Description |
|--------|-----------|--------|-------------|
| GET    | `/health` | Public | Health check. |

### Profile

| Method | Path               | Auth         | Description |
|--------|--------------------|--------------|-------------|
| POST   | `/profile`         | JWT required | Create the caller's app-level profile — called by the app after Amplify Cognito signup/confirm/signin. Requires `name`/`email`; `phone`/`isWhatsapp`/`dob`/`gender` optional. Created as `role: customer`, `subscriptionStatus: not_applied`. `409` if the caller already has a profile. |
| GET    | `/profile`         | JWT required | Preview the caller's own profile (resolved from the token, never a path parameter). |
| PUT    | `/profile`         | JWT required | Update the caller's own `name`/`phone`/`dob`/`gender`/`isWhatsapp`. The `email` is fixed at signup. |
| PATCH  | `/profile/convert` | JWT required | Convert the caller to `owner` (no body needed). If the caller is an `admin` and the body has `{ id, type? }`, converts that *other* user instead to `type` (any role, default `owner`) — `400` if `id` is the caller's own, `404` if the user doesn't exist. Non-admins' `id`/`type` are ignored. |
| GET    | `/profile/summary` | JWT + owner/admin | How many places and offers the caller has: an owner's are the places they own, an admin's the whole catalog. Offers are summed across those places, not grouped per place. `403` for a customer. |

The summary is counted on every request from the existing places and offers (there's no maintained counter):

```json
{ "places": { "total": 3, "active": 2, "inactive": 1, "reviewing": 1 },
  "offers": { "total": 5, "active": 2, "inactive": 3 } }
```

> [!NOTE]
> - `places.active` counts published places and `places.inactive` unpublished ones. `places.reviewing` counts places under review, published or not.
> - `offers.active` counts the offers customers can see: active, started, not expired, and not on a soft-deleted location. `offers.inactive` counts every other offer: canceled, expired, not yet started, or on a deleted location.

### Categories

| Method | Path                       | Auth         | Description |
|--------|----------------------------|--------------|-------------|
| GET    | `/categories`              | Public       | List categories. `?enabled=` (`true`/`false`/`all`) |
| POST   | `/categories`              | JWT required | Create a category. Always created `enabled: true` (no draft state). |
| GET    | `/categories/{id}`         | Public       | Preview a single category. |
| PUT    | `/categories/{id}`         | JWT required | Update `name`/`description` only. |
| PATCH  | `/categories/{id}/enable`  | JWT required | Set `enabled: true`. |
| PATCH  | `/categories/{id}/disable` | JWT required | Set `enabled: false`. |
| PATCH  | `/categories/reorder`      | JWT required | Rewrite `order` for the given category ids to their index in the body array (0 = first). |

### Places

| Method | Path                                 | Auth         | Description |
|--------|--------------------------------------|--------------|-------------|
| GET    | `/places`                            | Public       | List places. Only `published === true` places are returned (query against the sparse `GSI1`) — for everyone. Each place includes `activeOffers`, the titles of up to 3 of its published offers (place and location offers together, newest first; `[]` when none), as a teaser for the listing (see [Place offers](#place-offers)). It carries no `locations`/`offers`; those come from `GET /places/{id}`. Paginated: `?take` (default 20, max 100) and `?cursor`. |
| GET    | `/places?published=false\|all`       | JWT + owner/admin | List unpublished places only (`false`) or every place regardless of visibility (`all`). An admin gets every place (via `GSI2`); an owner gets only the places they own (whose `ownerBy` lists them). Places carry `activeOffers` as above. The JWT is verified inside the handler rather than by the Gateway authorizer; `401` if it's missing or invalid, `403` unless the caller is an owner/admin. |
| POST   | `/places`                            | JWT + owner/admin | Create a place, owned by the caller. Always created as `status: draft`, `published: false`. |
| GET    | `/places/{id}`                       | Public       | Preview a single place, including its `locations` (oldest first) and visible `offers` (see [Place offers](#place-offers)). Ignores `published`/`status` — returns regardless of visibility state. Soft-deleted locations are hidden unless `?deleted=true`, in which case they're included with `deleted: true`. When called with a valid token, each offer also carries `applied` (see [Customer offers](#customer-offers)); an invalid or missing token just gives the anonymous response. |
| PUT    | `/places/{id}`                       | JWT + place owner/admin | Update `name`/`description`/`categoryId`/`website`. Resets `status` to `reviewing` as a side effect; never touches `published`. `photo`/`logo`/`status`/`reason`/`published` in the body are ignored. |
| PATCH  | `/places/{id}/publish`               | JWT + place owner/admin | Publish a place. Only succeeds when `status === active`. |
| PATCH  | `/places/{id}/unpublish`             | JWT + place owner/admin | Unpublish a place. Always succeeds; clears `published` and `GSI1PK` regardless of current status. |
| PATCH  | `/places/{id}/review`                | JWT + admin  | Set a place's `status` to the value given in the body (`{ status: PlaceStatus, reason? }`). Rejects any value not in the `PlaceStatus` enum; doesn't touch `published`. `reason` is an optional string explaining the status; omitting it (or sending `null`) clears the previous review's one. |
| PATCH  | `/places/{id}/images/{type}`         | JWT + place owner/admin | Issue a presigned S3 PUT URL for the place's `photo` or `logo` (`{type}` is one of those two values, uploaded separately). Body: `{ contentType }` (`image/jpeg`\|`image/png`\|`image/webp`). Writes the resulting URL to `draftPhoto`/`draftLogo` — optimistic, before the client's S3 PUT actually completes, but never touches the public `photo`/`logo` field. |
| PATCH  | `/places/{id}/images/{type}/approve` | JWT + admin  | Promote a pending `draftPhoto`/`draftLogo` to the live `photo`/`logo` field. Copies the S3 object from its draft key to a new versioned live key, then clears the draft and deletes the image it replaced. `400` if there's no pending draft for that type or the draft object isn't actually in S3; `404` if the place doesn't exist. |
| PATCH  | `/places/{id}/grant`                 | JWT + place owner/admin | Give another user ownership of the place, its locations and offers. Body: `{ owner: <userId> }`. `404` if the user doesn't exist, `400` unless their `role` is `owner`, `409` if they already own the place. Returns `{ id, owner }`. |
| PATCH  | `/places/{id}/revoke`                | JWT + place owner/admin | Take away another owner's access to the place, its locations and offers. Body: `{ owner: <userId> }`. `400` if `owner` is the caller, `404` if they don't own the place, `403` if they're the place's creator and the caller isn't an admin, `409` if the place's owners changed at the same time (retry). Returns `{ id, owner }`. |
| PATCH  | `/places/{id}/owners/find`           | JWT + place owner/admin | Find an owner user to grant the place to. Body: `{ email }` (case-insensitive). Returns `{ id, name, email }`. `404` if no user with the `owner` role has that email (customers and admins aren't searchable), `409` if they already own the place. Read-only despite the `PATCH`. |
| GET    | `/places/{id}/owners`                | JWT + place owner/admin | List the place's other owners (the caller isn't included), in the order they were granted: `{ data: [{ id, name, email }] }`. Not paginated. |

### Place locations

| Method | Path                                  | Auth                    | Description |
|--------|---------------------------------------|-------------------------|-------------|
| POST   | `/places/{id}/locations`              | JWT + place owner/admin | Add a location to the place (body: `PlaceLocationModel`). Resets the place's `status` to `reviewing`. `404` if the place doesn't exist. |
| GET    | `/places/{id}/locations/{locationId}` | JWT + place owner/admin | Preview a single location (for populating the edit form), including its visible offers. `404` if missing or soft-deleted. |
| PUT    | `/places/{id}/locations/{locationId}` | JWT + place owner/admin | Replace a location's fields — full replacement, so omitted optional fields are cleared. Resets the place's `status` to `reviewing`. `404` if missing or soft-deleted. |
| DELETE | `/places/{id}/locations/{locationId}` | JWT + place owner/admin | Soft-delete a location (`deleted: true`; never hard-deleted). Resets the place's `status` to `reviewing`. |

### Place offers

| Method | Path                            | Auth                    | Description |
|--------|---------------------------------|-------------------------|-------------|
| POST   | `/places/{id}/offers`           | JWT + place owner/admin | Create an offer (body: `{ title, discount?, start?, end?, status? }`, see below). A place offer, or a location offer with `?location=<locationId>` — the link is fixed at creation. `status` defaults to `active`. `404` if the place doesn't exist, `400` if the location doesn't (or is soft-deleted). |
| GET    | `/places/{id}/offers`           | JWT + place owner/admin | List every offer of the place, any status, newest first. Paginated: `?take` (default 20, max 100) and `?cursor` (`meta.nextCursor` of the previous page). |
| GET    | `/places/{id}/offers/{offerId}` | JWT + place owner/admin | Preview a single offer, any status. |
| PUT    | `/places/{id}/offers/{offerId}` | JWT + place owner/admin | Replace an offer's `title`/`discount`/`start`/`end` — full replacement, so omitted optional fields are cleared. `status` is optional: omitted keeps the current one, `active` reactivates a canceled offer. |
| DELETE | `/places/{id}/offers/{offerId}` | JWT + place owner/admin | Cancel an offer (`status: canceled`; never deleted). |
| PATCH  | `/places/{id}/offers/{offerId}` | JWT + place owner/admin | Enable an offer (`status: active`) — reactivates a canceled offer without touching its other fields. No body. Idempotent. |

> [!NOTE]
> - `discount` is a positive number
> - `start`/`end` are ISO 8601 date-times with a timezone offset (e.g. `2026-10-31T23:59:59-03:00`), stored in UTC. 
> - only `active` and `canceled` status are ever stored
> - an active offer is shown as `expired` once its `end` is reached. 
> - offers endpoints return each offer with a `place` (`id`/`name`/`logo`)
> - for location offers, a `location` (`id`/`name`/`city`/`state`) summary.
> - published offers are the ones with `active` status that has been started (when `start` are reached) and are not expired
> - The public endpoint `GET /places/{id}` lists *published* place offers in the top-level `offers` attribute and location offers under the `locations.offers` attribute 
> - The public endpoint `GET /places` gives each listed place an `activeOffers` attribute: the titles of up to 3 *published* offers, place and location offers together, newest first. Offers of soft-deleted locations are left out.
> - `GET /places/{id}/locations/{locationId}` list all offers

### Customer offers

A customer applies for a place's or location's offer, asks for a 6-digit code when they're at the counter (shown as a QR code by the app), and the place owner validates that code. A code is valid for **1 minute**. Applying and showing a code need an active subscription (`subscriptionStatus: success`), otherwise `402 Payment Required`.

| Method | Path                                    | Auth                    | Description |
|--------|-----------------------------------------|-------------------------|-------------|
| PATCH  | `/places/{id}/offers/{offerId}/apply`   | JWT + subscription      | Apply for an offer. Returns `201` with the application (see below). No code is drawn yet. `400 OFFER_NOT_AVAILABLE` unless the place is published and the offer is active, started, not expired and not of a soft-deleted location. `409` if the caller already has an open application for the offer. |
| PATCH  | `/places/{id}/offers/{offerId}/unapply` | JWT required            | Withdraw the caller's open application for an offer (it's deleted, and a code it held stops validating). Returns `{ id, offerId }`. `404` if there's none, `409` if the code was validated at the same time. No subscription needed. |
| GET    | `/profile/offers`                       | JWT required            | List the caller's applications, open and used, newest applied first. Paginated: `?take` (default 20, max 100) and `?cursor`. No subscription needed. |
| GET    | `/profile/offers/{id}`                  | JWT + subscription      | One of the caller's applications by its `id`, with its current code and when it expires: `{ code, expiresAt, offer }`. The code is drawn on the first request and is valid for 1 minute: until then, every request returns the same code; after that, the next request draws a new one that replaces it. `404` if it isn't the caller's, `409` once used, `400 OFFER_NOT_AVAILABLE` unless the place is published and the offer can still be used. |
| PATCH  | `/places/{id}/codes/validate`           | JWT + place owner/admin | Validate a code shown by a customer. Body: `{ code }` (6 digits). Marks the application `used` and returns `{ code, customer: { id, name }, offer }`. `404` if the code is unknown at the place, expired, replaced by a newer one or its application was withdrawn; `409` if it was already used; `400 OFFER_NOT_AVAILABLE` if the place is unpublished or the offer can't be used anymore; `400 CUSTOMER_NOT_SUBSCRIBED` if the customer's subscription isn't active. |

An application looks like an offer, plus its own `id` (used by `GET /profile/offers/{id}`), the `offerId`, `appliedAt` and, once validated, `usedAt`:

```json
{ "id": "…", "offerId": "…", "title": "10% off on pizzas", "discount": 10, "end": "2026-12-31T23:59:59.000Z",
  "status": "active", "place": { "id": "…", "name": "…", "logo": "…" }, "appliedAt": "2026-11-01T12:00:00.000Z" }
```

> [!NOTE]
> - `status` is `used` once the code is validated; otherwise the offer's own status (`active`/`expired`/`canceled`), and `canceled` for an offer whose location was soft-deleted
> - offer fields (`title`, `discount`, `start`, `end`) are the offer's current ones, so an owner's later edit shows on past applications too
> - a customer has at most one open application per offer; once it's used they can apply again and get a new code, and the used one stays in the list
> - a code is unique among the place's live codes (drawn in the last minute and not yet validated), so a number is reused once its code expires or is validated; a used code can't be validated again
> - the app should count down to `expiresAt` and call `GET /profile/offers/{id}` again when it's reached, to show the new code
> - `GET /places/{id}` called with a valid token marks each offer with `applied: true|false` (whether the caller has an open application for it), so the app's place view can show the apply switch's state

### Errors

Every `400 Bad Request` has a stable `code` the app can branch on, a human-readable `msg`, and, when the error is about one specific input, the `field` at fault (a body field, or a path/query parameter):

```json
{ "code": "PLACE_NOT_APPROVED", "msg": "Place must be approved (status \"active\") before it can be published" }
{ "code": "FIELD_REQUIRED", "field": "name", "msg": "\"name\" is required" }
```

Match on `code` (and `field`), never on `msg`. The message wording may change. The codes are defined in one dictionary, [src/lib/errors.ts](src/lib/errors.ts):

| Code | `field` | When |
|------|---------|------|
| `INVALID_JSON` | | The body isn't valid JSON. |
| `INVALID_BODY` | | The body has the wrong shape, e.g. not a JSON object, or `PATCH /categories/reorder` without a non-empty array of unique ids. |
| `PATH_PARAMETER_REQUIRED` | the parameter | A path parameter is missing. |
| `PARAMETER_INVALID` | the parameter | Invalid path or query parameter: image `{type}`, `?take`, `?published`, `?enabled`, an empty `?location`. |
| `INVALID_CURSOR` | `cursor` | `?cursor` is malformed or was issued for another listing. Restart from the first page. |
| `FIELD_REQUIRED` | the field | A required body field is missing or blank. |
| `FIELD_EMPTY` | the field | An optional field was sent blank on a partial update (`PUT /places/{id}`, `/categories/{id}`, `/profile`). |
| `FIELD_INVALID` | the field | A body field has the wrong type or value, e.g. `gender`, `lat`, `workingHours[0].start`, `discount`, `end` before `start`. |
| `PLACE_NOT_APPROVED` | | `PATCH /places/{id}/publish` on a place whose status isn't `active`. |
| `CATEGORY_NOT_FOUND` | `category` | The place's `category` doesn't exist. |
| `LOCATION_NOT_FOUND` | `location` | `POST /places/{id}/offers?location=` names a missing or soft-deleted location. |
| `NO_PENDING_DRAFT_IMAGE` | `type` | Approving an image when there's no pending `draftPhoto`/`draftLogo`. |
| `DRAFT_IMAGE_NOT_UPLOADED` | | Approving an image whose draft file never reached storage. Re-upload it. |
| `OWNER_ROLE_REQUIRED` | `owner` | `PATCH /places/{id}/grant` names a user whose role isn't `owner`. |
| `CANNOT_REVOKE_SELF` | `owner` | `PATCH /places/{id}/revoke` names the caller. |
| `CANNOT_CONVERT_SELF` | `id` | An admin's `PATCH /profile/convert` targets their own id. |
| `OFFER_NOT_AVAILABLE` | | Applying for an offer, requesting its code or validating it, when the offer is canceled, expired, not started yet or of a soft-deleted location, or its place isn't published. |
| `CUSTOMER_NOT_SUBSCRIBED` | `code` | `PATCH /places/{id}/codes/validate` for a customer whose subscription isn't active. |

The other error statuses (`401`/`402`/`403`/`404`/`409`/`500`) still return `{ "error": "<message>" }`.

## Project structure

```
bin/bp-api.ts                  CDK app entry point
lib/bp-api-stack.ts            Infrastructure (API GW, Cognito, DynamoDB, Lambdas)
src/handlers/                  Lambda entry points (one bundle each, grouped by entity)
src/models/                    Per-entity model types (client-facing, DynamoDB item, mapper)
src/lib/                       Shared: Powertools, DynamoDB client, S3 client, HTTP helpers, auth/role checks, pagination, place reads
scripts/build.mjs              esbuild bundler (--watch for live reload)
scripts/create-local-table.mjs Local DynamoDB table bootstrap
scripts/create-local-bucket.mjs Local MinIO bucket bootstrap
test/                          Jest: handler/model/lib tests + CDK assertions
docker-compose.yml             DynamoDB Local (:8000) + admin UI (:8001) + MinIO (:9000, console :9001)
env.json                       Env overrides for SAM local
```

Adding a new endpoint: create `src/handlers/<entity>/<name>.ts` (and a `src/models/<entity>.ts` if it's a new entity) → add it to `entries` in `scripts/build.mjs` → wire the function + route in `lib/bp-api-stack.ts` → `bun run synth`.

## Roadmap / next steps

- CI/CD with CodePipeline (CDK Pipelines) — deploy on push
- CloudWatch alarms + dashboard for API 5xx, Lambda errors, DynamoDB throttles
- Role-based authorization on category endpoints (any authenticated user can mutate them today)
- Request validation with API Gateway models or zod
