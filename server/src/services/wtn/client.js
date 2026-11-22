/**
 * World Tennis Number GraphQL client — the only file that talks to WTN.
 *
 * Auth (docs.worldtennisnumber.com/#/auth): OAuth2 password grant with the
 * client id/secret as HTTP Basic auth. The token goes in the `authorization`
 * header WITHOUT "Bearer", alongside `x-clubspark-provider-id`.
 *
 * Env:
 *   WTN_ENABLED=true            turn the integration on (default off)
 *   WTN_AUTH_URL                e.g. https://stg-itf-auth.clubspark.io/issue/oauth2/token (stage)
 *   WTN_SCOPE                   e.g. https://stg-itf-api.clubspark.io/token/ (stage)
 *   WTN_API_URL                 e.g. https://stg-itf-kube.clubspark.io/tods-gw-api/graphql (stage)
 *   WTN_CLIENT_ID, WTN_CLIENT_SECRET, WTN_USERNAME, WTN_PASSWORD, WTN_PROVIDER_ID
 */
import axios from 'axios';

export const isWtnEnabled = () => process.env.WTN_ENABLED === 'true';

const REQUIRED = ['WTN_AUTH_URL', 'WTN_SCOPE', 'WTN_API_URL', 'WTN_CLIENT_ID', 'WTN_CLIENT_SECRET',
  'WTN_USERNAME', 'WTN_PASSWORD', 'WTN_PROVIDER_ID'];

export const missingWtnConfig = () => REQUIRED.filter((k) => !process.env[k]);

/** Error the worker may retry later (network, 5xx, 429 rate limit). */
export class WtnRetryableError extends Error {}

let token = null;          // { access, refresh, expiresAt }

async function requestToken(params) {
  const basic = Buffer.from(`${process.env.WTN_CLIENT_ID}:${process.env.WTN_CLIENT_SECRET}`).toString('base64');
  try {
    const res = await axios.post(process.env.WTN_AUTH_URL, new URLSearchParams({
      ...params, scope: process.env.WTN_SCOPE,
    }).toString(), {
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 20000,
    });
    const { access_token: access, refresh_token: refresh, expires_in: expiresIn } = res.data;
    token = { access, refresh, expiresAt: Date.now() + (Number(expiresIn) || 3600) * 1000 - 60000 };
    return token.access;
  } catch (err) {
    const status = err.response?.status;
    if (!status || status >= 500) throw new WtnRetryableError(`WTN login failed: ${err.message}`);
    throw new Error(`WTN login refused (${status}): ${JSON.stringify(err.response?.data)}`);
  }
}

async function getToken() {
  if (token && Date.now() < token.expiresAt) return token.access;
  if (token?.refresh) {
    try { return await requestToken({ grant_type: 'refresh_token', refresh_token: token.refresh }); } catch { /* fall back to password */ }
  }
  return requestToken({
    grant_type: 'password', username: process.env.WTN_USERNAME, password: process.env.WTN_PASSWORD,
  });
}

/**
 * Run a GraphQL operation. Returns `{ data, errors }` — batch mutations can
 * partly succeed, so GraphQL errors are returned, not thrown.
 */
export async function wtnGraphql(query, variables = {}, { retryAuth = true } = {}) {
  const missing = missingWtnConfig();
  if (missing.length) throw new Error(`WTN not configured: missing ${missing.join(', ')}`);

  const access = await getToken();
  try {
    const res = await axios.post(process.env.WTN_API_URL, { query, variables }, {
      headers: {
        authorization: access,
        'x-clubspark-provider-id': process.env.WTN_PROVIDER_ID,
        'Content-Type': 'application/json',
      },
      timeout: 60000,
    });
    return { data: res.data?.data, errors: res.data?.errors || [] };
  } catch (err) {
    const status = err.response?.status;
    if (status === 401 && retryAuth) { token = null; return wtnGraphql(query, variables, { retryAuth: false }); }
    if (!status || status === 429 || status >= 500) {
      throw new WtnRetryableError(`WTN request failed (${status || err.code}): ${err.message}`);
    }
    // 4xx with a GraphQL error body: hand the errors back to the caller
    if (err.response?.data?.errors) return { data: err.response.data.data, errors: err.response.data.errors };
    throw new Error(`WTN request refused (${status}): ${JSON.stringify(err.response?.data)}`);
  }
}

// ─── Operations (names from docs.worldtennisnumber.com/api-docs) ───────────

export const CREATE_BATCH_PERSONS = `mutation createBatchPersons($input: [PersonInput!]!) {
  createBatchPersons(input: $input) { items { id tennisID nationalID } totalItems batchErrors totalBatchErrors }
}`;

export const UPDATE_PERSON = `mutation updatePerson($id: PersonIDInput!, $input: PersonInput!) {
  updatePerson(id: $id, input: $input) { id tennisID nationalID }
}`;

export const UPSERT_BATCH_TOURNAMENTS = `mutation upsertBatchTournaments($input: [TournamentInput!]!) {
  upsertBatchTournaments(input: $input) { items { id providerTournamentId } totalItems batchErrors totalBatchErrors }
}`;

export const UPSERT_BATCH_MATCHUPS = `mutation upsertBatchMatchUps($input: [MatchUpInput!]!) {
  upsertBatchMatchUps(input: $input) { items { id providerMatchId } totalItems batchErrors totalBatchErrors }
}`;

export const PERSONS_AND_RATINGS = `query personsAndRatings($pageArgs: PaginationArgs, $filter: PersonFilterOptions, $sort: SortOrder) {
  persons(pageArgs: $pageArgs, filter: $filter, sort: $sort) {
    totalItems
    items { tennisID nationalID worldTennisNumbers { type confidence tennisNumber } }
  }
}`;

/** Page size cap from the WTN docs (rate-limits.md). */
export const WTN_MAX_BATCH = 100;
