import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import AnyList from '../anylist-js/lib/index.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AnyListClient, { resetAccountStateForTests, setCooldownFile, retryAfterMs } from '../src/anylist-client.js';

// Every data/user-data/get is a download of the whole AnyList account, and
// AnyList pauses syncing for accounts that download too often. These tests
// count those downloads against a fake server.

function encodeUserData(protobuf, lists) {
  return new protobuf.PBUserDataResponse({
    shoppingListsResponse: { newLists: lists, listResponses: [] },
    starterListsResponse: {
      recentItemListsResponse: { listResponses: [] },
      favoriteItemListsResponse: { listResponses: [] },
    },
    mealPlanningCalendarResponse: { calendarId: 'cal-1' },
    recipeDataResponse: { recipeDataId: 'recipes-1', recipes: [] },
  }).toBuffer();
}

function setup() {
  resetAccountStateForTests();
  const anylist = new AnyList({ email: 'test@example.com', password: 'unused' });
  anylist.uid = 'user-1';
  const lists = [
    { identifier: 'list-1', name: 'Shared Grocery List', items: [] },
    { identifier: 'list-2', name: 'Weekly Dinners', items: [] },
  ];
  const counter = { downloads: 0 };
  anylist.client = {
    post: async (url) => {
      if (url === 'data/user-data/get') {
        counter.downloads++;
        return { body: encodeUserData(anylist.protobuf, lists) };
      }
      return {};
    },
  };
  const client = new AnyListClient({ username: 'u', password: 'p', defaultListName: 'Shared Grocery List' });
  client.client = anylist;
  return { client, counter };
}

describe('AnyList download budget', () => {
  let ctx;

  beforeEach(() => {
    ctx = setup();
  });

  it('downloads once, then reuses the cache for repeated calls and list switches', async () => {
    await ctx.client.connect('Shared Grocery List');
    await ctx.client.connect('Shared Grocery List');
    await ctx.client.connect('Weekly Dinners');
    await ctx.client.getRecipes();
    await ctx.client.getMealPlanEvents();
    assert.equal(ctx.counter.downloads, 1);
  });

  it('downloads again once the cache is older than the refresh TTL', async () => {
    await ctx.client.connect('Shared Grocery List');
    ctx.client._fetchedAt -= 10 * 60 * 1000;
    await ctx.client.connect('Shared Grocery List');
    assert.equal(ctx.counter.downloads, 2);
  });

  it('re-points the connected list at the fresh copy after a download', async () => {
    await ctx.client.connect('Weekly Dinners');
    const before = ctx.client.targetList;
    ctx.client._markStale();
    await ctx.client.refresh();
    assert.notEqual(ctx.client.targetList, before);
    assert.equal(ctx.client.targetList.identifier, 'list-2');
  });

  it('stops downloading at the hourly cap and serves the cached copy', async () => {
    await ctx.client.connect('Shared Grocery List');
    for (let i = 0; i < 40; i++) {
      ctx.client._markStale();
      await ctx.client.refresh(true);
    }
    assert.equal(ctx.counter.downloads, 20);
    assert.equal(ctx.client.targetList.name, 'Shared Grocery List');
  });

  it('shares the cap across clients for the same account', async () => {
    await ctx.client.connect('Shared Grocery List');
    const other = new AnyListClient({ username: 'U', password: 'p' });
    other.client = ctx.client.client;
    for (let i = 0; i < 40; i++) {
      ctx.client._markStale();
      other._markStale();
      await ctx.client.refresh(true);
      await other.refresh(true);
    }
    assert.equal(ctx.counter.downloads, 20);
  });

  it('shares one download between overlapping reads', async () => {
    await ctx.client.connect('Shared Grocery List');
    ctx.client._markStale();
    await Promise.all([ctx.client.refresh(), ctx.client.refresh(), ctx.client.getRecipes()]);
    assert.equal(ctx.counter.downloads, 2);
  });

  it('reports download counts without account data', async () => {
    await ctx.client.connect('Shared Grocery List');
    assert.match(ctx.client.usageSummary(), /last hour: 1 of 20\. Since start: 1\. Rate-limited responses: 0\./);
  });
});

describe('AnyList 429 cooldown', () => {
  beforeEach(() => resetAccountStateForTests());

  function guarded() {
    const anylist = new AnyList({ email: 'test@example.com', password: 'unused' });
    const client = new AnyListClient({ username: 'u', password: 'p' });
    client._guardRequests(anylist);
    const { hooks } = anylist.client.defaults.options;
    const auth = anylist.authClient.defaults.options.hooks;
    return {
      client,
      before: hooks.beforeRequest.at(-1),
      after: hooks.afterResponse.at(-1),
      authBefore: auth.beforeRequest.at(-1),
      authAfter: auth.afterResponse.at(-1),
    };
  }

  it('lets requests through until AnyList answers 429', () => {
    const { before, after } = guarded();
    before();
    after({ statusCode: 200 });
    before();
  });

  it('refuses every request for the account for an hour after a 429', async () => {
    const { client, before, after } = guarded();
    after({ statusCode: 429 });
    assert.throws(() => before(), /No AnyList calls for 60 more minute/);
    // A brand-new client for the same account is refused too, before sign-in.
    const fresh = new AnyListClient({ username: 'u', password: 'p' });
    await assert.rejects(fresh.authenticate(), /limiting this account/);
    assert.equal(fresh.client, null);
    client._state().blockedUntil = Date.now() - 1;
    before();
  });

  it('waits as long as AnyList asks in retry_after', () => {
    const body = Buffer.from(JSON.stringify({ error: 'sync_rate_limited', retry_after: 3598 }));
    assert.equal(retryAfterMs({ statusCode: 429, headers: {}, body }), 3598 * 1000);
    assert.equal(retryAfterMs({ statusCode: 429, headers: { 'retry-after': '7200' }, body }), 7200 * 1000);
    assert.equal(retryAfterMs({ statusCode: 429, headers: {}, body: 'Too Many Requests' }), 60 * 60 * 1000);
  });

  it('blocks sign-in and token refresh too, and a 429 there starts the cooldown', () => {
    const { authBefore, authAfter, before } = guarded();
    authBefore();
    authAfter({ statusCode: 429, headers: { 'retry-after': '120' } });
    assert.throws(() => authBefore(), /No AnyList calls for 2 more minute/);
    assert.throws(() => before(), /limiting this account/);
  });

  it('keeps a cooldown across a restart', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'anylist-')), 'cooldown.json');
    setCooldownFile(file);
    guarded().after({ statusCode: 429, headers: {}, body: '{"retry_after":1800}' });
    // Saved under a hash, never the username itself.
    assert.ok(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).every(k => /^[0-9a-f]{64}$/.test(k)));
    resetAccountStateForTests();
    setCooldownFile(file);
    assert.throws(() => guarded().before(), /No AnyList calls for 30 more minute/);
  });
});
