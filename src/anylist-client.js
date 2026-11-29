import AnyList from '../anylist-js/lib/index.js';
import uuid from '../anylist-js/lib/uuid.js';
import FormData from 'form-data';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { normalizeRecipe } from './recipe-normalizer.js';

// Every read of an AnyList account is a download of the whole account (every
// list with its items, recipes, meal plan) from data/user-data/get. AnyList
// pauses syncing for an account that does this too often, so downloads are
// rationed: cached data is reused for a while, there is an hourly cap, and a
// 429 from AnyList stops every call for that account (sign-in included) until
// AnyList's retry_after has passed. Nothing is retried automatically.
const REFRESH_TTL_MS = (Number(process.env.ANYLIST_REFRESH_SECONDS) || 300) * 1000;
const MIN_FORCED_GAP_MS = 5 * 1000;
const MAX_DOWNLOADS_PER_HOUR = Number(process.env.ANYLIST_MAX_DOWNLOADS_PER_HOUR) || 20;
const HOUR_MS = 60 * 60 * 1000;
// AnyList's pause lasts about an hour when it gives no delay.
const FALLBACK_COOLDOWN_MS = HOUR_MS;

// Kept per account and shared by every client for it in this process, so a
// new session can't reset the hourly cap or the cooldown.
const accounts = new Map();
// Where cooldowns are saved, so a restart doesn't sign in again mid-cooldown.
let cooldownFile = null;

function accountKey(username) {
  return crypto.createHash('sha256').update(username.toLowerCase()).digest('hex');
}

function accountState(username) {
  const key = accountKey(username);
  if (!accounts.has(key)) {
    accounts.set(key, { blockedUntil: 0, downloads: [], totalDownloads: 0, rateLimited: 0 });
  }
  return accounts.get(key);
}

function saveCooldowns() {
  if (!cooldownFile) return;
  const now = Date.now();
  const saved = {};
  for (const [key, { blockedUntil }] of accounts) {
    if (blockedUntil > now) saved[key] = blockedUntil;
  }
  try {
    fs.writeFileSync(cooldownFile, JSON.stringify(saved));
  } catch (error) {
    console.error(`Could not save AnyList cooldowns: ${error.message}`);
  }
}

/** Load saved cooldowns from `file` and save new ones there. */
export function setCooldownFile(file) {
  cooldownFile = file;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [key, blockedUntil] of Object.entries(saved)) {
      if (!accounts.has(key)) accounts.set(key, { blockedUntil: 0, downloads: [], totalDownloads: 0, rateLimited: 0 });
      const state = accounts.get(key);
      state.blockedUntil = Math.max(state.blockedUntil, Number(blockedUntil) || 0);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`Could not read AnyList cooldowns: ${error.message}`);
  }
}

/**
 * How long a 429 asks us to wait, in ms: the longer of the Retry-After header
 * and a JSON body's retry_after (both seconds; AnyList sends
 * {"error":"sync_rate_limited","retry_after":3598}), else an hour.
 */
export function retryAfterMs(response) {
  const delays = [];
  const header = Number(response.headers?.['retry-after']);
  if (Number.isFinite(header) && header > 0) delays.push(header * 1000);
  try {
    const raw = response.rawBody ?? response.body;
    const body = Buffer.isBuffer(raw) || typeof raw === 'string' ? JSON.parse(raw.toString()) : raw;
    const seconds = Number(body?.retry_after);
    if (Number.isFinite(seconds) && seconds > 0) delays.push(seconds * 1000);
  } catch { /* not JSON */ }
  return delays.length > 0 ? Math.max(...delays) : FALLBACK_COOLDOWN_MS;
}

export function resetAccountStateForTests() {
  accounts.clear();
  cooldownFile = null;
}

class AnyListClient {
  /**
   * @param {{ username?: string, password?: string, defaultListName?: string }} [credentials]
   *   Optional credentials. Falls back to ANYLIST_USERNAME / ANYLIST_PASSWORD / ANYLIST_LIST_NAME
   *   environment variables when not provided (stdio mode).
   */
  constructor({ username, password, defaultListName } = {}) {
    this.client = null;
    this.targetList = null;
    this._username = username || null;
    this._password = password || null;
    this.defaultListName = defaultListName || null;
  }

  _credentials() {
    const username = this._username || process.env.ANYLIST_USERNAME;
    const password = this._password || process.env.ANYLIST_PASSWORD;
    if (!username || !password) {
      const error = new Error('Missing AnyList credentials. Provide username and password.');
      console.error(error.message);
      throw error;
    }
    return { username, password };
  }

  _state() {
    return accountState(this._credentials().username);
  }

  _assertNotBlocked() {
    const { blockedUntil } = this._state();
    if (Date.now() < blockedUntil) {
      const minutes = Math.ceil((blockedUntil - Date.now()) / 60000);
      throw new Error(`AnyList is limiting this account. No AnyList calls for ${minutes} more minute(s).`);
    }
  }

  // Every request this client makes, sign-in and token refresh included, is
  // refused while the account is cooling down, and any 429 starts the cooldown.
  _guardRequests(anylist) {
    const before = () => this._assertNotBlocked();
    const after = response => {
      if (response.statusCode === 429) this._rateLimited(response);
      return response;
    };
    const { hooks } = anylist.client.defaults.options;
    hooks.beforeRequest.push(before);
    hooks.afterResponse.push(after);
    // anylist-js signs in and refreshes tokens through authClient, which
    // can't be changed in place.
    anylist.authClient = anylist.authClient.extend({ hooks: { beforeRequest: [before], afterResponse: [after] } });
  }

  _rateLimited(response) {
    const state = this._state();
    state.rateLimited++;
    state.blockedUntil = Math.max(state.blockedUntil, Date.now() + retryAfterMs(response));
    saveCooldowns();
    const minutes = Math.ceil((state.blockedUntil - Date.now()) / 60000);
    console.error(`AnyList returned 429; no AnyList calls for this account for ${minutes} minute(s)`);
  }

  /** Download counts and any cooldown, for health_check. No account data. */
  usageSummary() {
    const state = this._state();
    const now = Date.now();
    const recent = state.downloads.filter(t => now - t < HOUR_MS).length;
    const lines = [
      `Account downloads in the last hour: ${recent} of ${MAX_DOWNLOADS_PER_HOUR}. Since start: ${state.totalDownloads}. Rate-limited responses: ${state.rateLimited}.`,
    ];
    if (now < state.blockedUntil) {
      lines.push(`Cooling down: no AnyList calls for ${Math.ceil((state.blockedUntil - now) / 60000)} more minute(s).`);
    }
    return lines.join('\n');
  }

  // Signs in once and loads the account's lists. Needs no target list, so
  // account-level actions like createList work without a default list.
  async authenticate() {
    if (this.client) return;
    const { username, password } = this._credentials();
    this._assertNotBlocked();
    const client = new AnyList({ email: username, password });
    this._guardRequests(client);
    console.error(`Connecting to AnyList as ${username}...`);
    // No websocket: on every change to any list it has each client download
    // the whole account again, and nothing here uses those updates.
    await client.login(false);
    console.error('Successfully authenticated with AnyList');
    this.client = client;
    try {
      await this.refresh(true);
    } catch (error) {
      this.client = null;
      throw error;
    }
  }

  /**
   * Bring the cached account data up to date. Reuses the cache while it is
   * younger than the refresh TTL; `force` (after writes, to read them back)
   * only waits out a short gap. Never downloads more than
   * MAX_DOWNLOADS_PER_HOUR times an hour per account.
   */
  async refresh(force = false) {
    // Overlapping reads share one download.
    if (this._refreshing) return this._refreshing;
    const age = Date.now() - (this._fetchedAt || 0);
    if (this.client._userData && age < (force ? MIN_FORCED_GAP_MS : REFRESH_TTL_MS)) return;

    this._assertNotBlocked();
    const state = this._state();
    const now = Date.now();
    state.downloads = state.downloads.filter(t => now - t < HOUR_MS);
    if (state.downloads.length >= MAX_DOWNLOADS_PER_HOUR) {
      if (this.client._userData) {
        console.error(`AnyList download cap (${MAX_DOWNLOADS_PER_HOUR}/hour) reached; using cached data`);
        return;
      }
      throw new Error(`AnyList download cap (${MAX_DOWNLOADS_PER_HOUR}/hour) reached. Try again later.`);
    }
    state.downloads.push(now);
    state.totalDownloads++;

    this._refreshing = (async () => {
      await this.client.getLists();
      this._fetchedAt = Date.now();
      // Set here so anylist-js never downloads the account itself to find it.
      this.client.recipeDataId = this.client._userData.recipeDataResponse?.recipeDataId ?? this.client.recipeDataId;
      // getLists() rebuilds every List, so re-point the connected one.
      if (this.targetList) {
        this.targetList = this.client.getListById(this.targetList.identifier) || null;
      }
    })().finally(() => { this._refreshing = null; });
    return this._refreshing;
  }

  // After a write the cache no longer matches AnyList; the next read refreshes.
  _markStale() {
    this._fetchedAt = 0;
  }

  async _recipes() {
    await this.refresh();
    return this.client.getRecipes(false);
  }

  async _mealPlanEvents() {
    await this.refresh();
    return this.client.getMealPlanningCalendarEvents(false);
  }

  async connect(listName = null) {
    this._credentials();
    const targetListName = listName || this.defaultListName || process.env.ANYLIST_LIST_NAME;

    if (!targetListName) {
      const error = new Error('No list name provided and no default list configured');
      console.error(error.message);
      throw error;
    }

    // Already connected to this list: only refresh if the cache is stale.
    if (this.client && this.targetList && this.targetList.name === targetListName) {
      await this.refresh();
      return true;
    }

    try {
      await this.authenticate();
      await this.refresh();

      // Find the target list
      console.error(`Looking for list: "${targetListName}"`);
      this.targetList = this.client.getListByName(targetListName);

      if (!this.targetList) {
        const error = new Error(`List "${targetListName}" not found. Available lists: ${this.getAvailableListNames().join(', ')}`);
        console.error(error.message);
        throw error;
      }

      console.error(`Connected to list: "${this.targetList.name}"`);

      return true;

    } catch (error) {
      const wrappedError = new Error(`Failed to connect to AnyList: ${error.message}`);
      console.error(wrappedError.message);
      throw wrappedError;
    }
  }

  getAvailableListNames() {
    if (!this.client || !this.client.lists) return [];
    return this.client.lists.map(list => list.name);
  }

  getLists() {
    if (!this.client || !this.client.lists) return [];
    return this.client.lists.map(list => ({
      name: list.name,
      uncheckedCount: list.items ? list.items.filter(item => !item.checked).length : 0
    }));
  }

  // AnyList can acknowledge a new-shopping-list operation without the list
  // appearing, so read the lists back and only report success once it is there.
  async createList(listName) {
    await this.authenticate();
    const name = String(listName || '').trim();
    if (!name) {
      throw new Error('List name is required');
    }
    if (this.client.getListByName(name)) {
      throw new Error(`List "${name}" already exists`);
    }

    const { protobuf, uid } = this.client;
    const identifier = uuid();
    const op = new protobuf.PBListOperation();
    op.setMetadata({ operationId: uuid(), handlerId: 'new-shopping-list', userId: uid });
    op.setListId(identifier);
    op.setList(new protobuf.ShoppingList({
      identifier,
      timestamp: Date.now() / 1000,
      name,
      creator: uid,
      logicalClockTime: 1,
      allowsMultipleListCategoryGroups: true,
    }));

    const opList = new protobuf.PBListOperationList();
    opList.setOperations([op]);
    const form = new FormData();
    form.append('operations', opList.toBuffer());
    await this.client.client.post('data/shopping-lists/update', { body: form });

    this._markStale();
    await this.refresh(true);
    const created = this.client.getListById(identifier);
    if (!created) {
      throw new Error(`AnyList accepted the request but list "${name}" did not appear`);
    }
    console.error(`Created list: ${name}`);
    return { identifier, name: created.name };
  }

  // Known limitation: quantity only sticks for NEW items (set via _encode during
  // creation, below). For an existing item we fall back to existingItem.save(),
  // which emits a `set-list-item-quantity` op — that handler does NOT populate
  // quantityPb.rawQuantity, so the AnyList apps render no quantity change even
  // though this server reports success. Fixing it needs a full `update-list-item`
  // op (see Item.assignToCustomCategory), which is unsafe until Item._encode
  // round-trips recipeId / rawIngredient / prices / photoIds. Workaround for
  // callers: delete the item and re-add it with the new quantity.
  async addItem(itemName, quantity = 1, notes = null, category = "other", store = null) {
    if (!this.targetList) {
      const error = new Error('Not connected to any list. Call connect() first.');
      console.error(error.message);
      throw error;
    }

    try {
      // First, check if item already exists
      const existingItem = this.targetList.getItemByName(itemName);

      if (existingItem) {
        // Item exists - check if it's checked (completed)

        if (existingItem.checked) {
          // Uncheck the item to make it active again
          existingItem.checked = false;
          existingItem.quantity = quantity; // Update quantity if needed
          if (notes !== null) {
            existingItem.details = notes;
          }

          console.error(`Unchecked existing item: ${existingItem.name}`);
          await existingItem.save();
        } else {

          // Item already exists and is unchecked, no action needed
          console.error(`Item "${itemName}" already exists and is active`);
          existingItem.quantity = quantity;
          if (notes !== null) {
            existingItem.details = notes;
          }
          // Category not used if item already has a category

          await existingItem.save();
        }
      } else {
        // Item doesn't exist, create new one
        const itemOptions = { name: itemName };
        if (notes !== null) {
          itemOptions.details = notes;
        }
        if (category !== "other") {
          itemOptions.categoryMatchId = category;
        }
        // Carry the quantity through creation so it lands in quantityPb.rawQuantity
        // (List.addItem encodes the item). Bare "1" is AnyList's default, so skip it.
        const rawQuantity = quantity == null ? "" : String(quantity).trim();
        if (rawQuantity !== "" && rawQuantity !== "1") {
          itemOptions.quantity = rawQuantity;
        }

        const newItem = this.client.createItem(itemOptions);
        await this.targetList.addItem(newItem);

        console.error(`Added new item: ${newItem.name}`);
      }

      if (store) {
        await this.setItemStore(itemName, store);
      }

    } catch (error) {
      const wrappedError = new Error(`Failed to add item "${itemName}": ${error.message}`);
      console.error(wrappedError.message);
      throw wrappedError;
    }
  }

  async deleteItem(itemName) {
    if (!this.targetList) {
      const error = new Error('Not connected to any list. Call connect() first.');
      console.error(error.message);
      throw error;
    }

    try {
      const existingItem = this.targetList.getItemByName(itemName);

      if (!existingItem) {
        const error = new Error(`Item "${itemName}" not found in list, so can't delete it`);
        console.error(error.message);
        throw error;
      }

      await this.targetList.removeItem(existingItem);
      console.error(`Deleted item: ${existingItem.name}`);

    } catch (error) {
      const wrappedError = new Error(`Failed to delete item "${itemName}": ${error.message}`);
      console.error(wrappedError.message);
      throw wrappedError;
    }
  }

  async removeItem(itemName) {
    if (!this.targetList) {
      const error = new Error('Not connected to any list. Call connect() first.');
      console.error(error.message);
      throw error;
    }

    try {
      // Find the item by name
      const existingItem = this.targetList.getItemByName(itemName);

      if (!existingItem) {
        const error = new Error(`Item "${itemName}" not found in list, so can't check it`);
        console.error(error.message);
        throw error;
      }

      // Check the item (mark as completed) instead of deleting
      if (!existingItem.checked) {
        existingItem.checked = true;
        await existingItem.save();
        console.error(`Checked off item: ${existingItem.name}`);
      } else {
        console.error(`Item "${itemName}" is already checked off`);
      }
    } catch (error) {
      const wrappedError = new Error(`Failed to remove item "${itemName}": ${error.message}`);
      console.error(wrappedError.message);
      throw wrappedError;
    }
  }

  async uncheckItem(itemName) {
    if (!this.targetList) {
      const error = new Error('Not connected to any list. Call connect() first.');
      console.error(error.message);
      throw error;
    }

    try {
      const existingItem = this.targetList.getItemByName(itemName);

      if (!existingItem) {
        const error = new Error(`Item "${itemName}" not found in list, so can't uncheck it`);
        console.error(error.message);
        throw error;
      }

      // Uncheck the item (mark as active again). No-op if already unchecked.
      if (existingItem.checked) {
        existingItem.checked = false;
        await existingItem.save();
        console.error(`Unchecked item: ${existingItem.name}`);
      } else {
        console.error(`Item "${itemName}" is already unchecked`);
      }
    } catch (error) {
      const wrappedError = new Error(`Failed to uncheck item "${itemName}": ${error.message}`);
      console.error(wrappedError.message);
      throw wrappedError;
    }
  }

  async getItems(includeChecked = false, includeNotes = false) {
    if (!this.targetList) {
      const error = new Error('Not connected to any list. Call connect() first.');
      console.error(error.message);
      throw error;
    }

    try {
      // Get all items from the list
      const items = this.targetList.items || [];

      // Filter based on checked status
      const filteredItems = includeChecked
        ? items
        : items.filter(item => !item.checked);

      // Map to a clean format
      return filteredItems.map(item => {
        const result = {
          name: item.name,
          quantity: item.quantity ?? null,
          checked: item.checked || false,
          category: item.categoryMatchId || 'other'
        };
        if (includeNotes && item.details) {
          result.note = item.details;
        }
        const store = (this.targetList.stores || []).find(s => s.identifier === item.storeIds[0]);
        result.store = store ? store.name : null;
        const prices = this._itemPrices(item).filter(p => p.amount != null);
        const main = prices.find(p => !p.storeId);
        result.price = main ? main.amount : null;
        const storePrices = prices.filter(p => p.storeId).map(p => ({
          store: (this.targetList.stores || []).find(s => s.identifier === p.storeId)?.name || 'unknown store',
          amount: p.amount,
        }));
        if (storePrices.length > 0) result.storePrices = storePrices;

        return result;
      });
    } catch (error) {
      const wrappedError = new Error(`Failed to get items: ${error.message}`);
      console.error(wrappedError.message);
      throw wrappedError;
    }
  }

  _buildCategoryMap() {
    const categoryMap = {};
    try {
      // Access the raw user data from the client to get category groups
      const userData = this.client._userData;
      if (userData && userData.shoppingListsResponse && userData.shoppingListsResponse.categoryGroupResponses) {
        for (const groupResponse of userData.shoppingListsResponse.categoryGroupResponses) {
          if (groupResponse.categoryGroup && groupResponse.categoryGroup.categories) {
            for (const category of groupResponse.categoryGroup.categories) {
              if (category.identifier && category.name) {
                categoryMap[category.identifier] = category.name;
              }
            }
          }
        }
      }
    } catch (error) {
      console.error(`Failed to build category map: ${error.message}`);
    }
    return categoryMap;
  }

  // ===== STORES =====

  getStores() {
    if (!this.targetList) {
      throw new Error('Not connected to any list. Call connect() first.');
    }
    return this.targetList.stores || [];
  }

  async setItemStore(itemName, storeName) {
    if (!this.targetList) {
      throw new Error('Not connected to any list. Call connect() first.');
    }
    const item = this.targetList.getItemByName(itemName);
    if (!item) {
      throw new Error(`Item "${itemName}" not found in list`);
    }
    let storeIds = [];
    if (storeName) {
      const store = this.targetList.findStoreByName(storeName);
      if (!store) {
        const available = (this.targetList.stores || []).map(s => s.name).join(', ') || 'none';
        throw new Error(`Store "${storeName}" not found. Available stores: ${available}`);
      }
      storeIds = [store.identifier];
    }
    await item.setStores(storeIds);
  }

  // ===== PRICES =====
  //
  // AnyList keeps prices per store on each item: ListItem.prices holds one
  // PBItemPrice per storeId. The entry with no storeId is the item's main
  // price, the one the apps show when the list isn't filtered to a store; a
  // store's entry shows only under that store's filter, even when the item is
  // assigned to that store. anylist-js's Item doesn't carry prices, so they're
  // read from the raw user-data snapshot and kept in step locally after each
  // write.

  _itemPrices(item) {
    const rawList = (this.client?._userData?.shoppingListsResponse?.newLists || [])
      .find(l => l.identifier === this.targetList.identifier);
    const rawItem = (rawList?.items || []).find(i => i.identifier === item.identifier);
    if (rawItem) return rawItem.prices || (rawItem.prices = []);
    // Added since the snapshot was taken, so it isn't in the raw data.
    this._newItemPrices ??= new Map();
    if (!this._newItemPrices.has(item.identifier)) this._newItemPrices.set(item.identifier, []);
    return this._newItemPrices.get(item.identifier);
  }

  /**
   * Set (or clear, with null/0) an item's main price, or with `storeName`,
   * that store's price.
   */
  async setItemPrice(itemName, amount, storeName = null) {
    if (!this.targetList) {
      throw new Error('Not connected to any list. Call connect() first.');
    }
    const item = this.targetList.getItemByName(itemName);
    if (!item) {
      throw new Error(`Item "${itemName}" not found in list`);
    }
    const prices = this._itemPrices(item);
    let storeId = '';
    if (storeName) {
      const store = this.targetList.findStoreByName(storeName);
      if (!store) {
        const available = (this.targetList.stores || []).map(s => s.name).join(', ') || 'none';
        throw new Error(`Store "${storeName}" not found. Available stores: ${available}`);
      }
      storeId = store.identifier;
    }

    // save-item-price replaces the store's whole price entry, so carry over its
    // details and date. An empty entry is how AnyList removes the price.
    const index = prices.findIndex(p => (p.storeId || '') === storeId);
    const clearing = amount == null || Number(amount) === 0;
    const itemPrice = { storeId: storeId || null };
    if (!clearing) {
      itemPrice.amount = Number(amount);
      if (index >= 0 && prices[index].details) itemPrice.details = prices[index].details;
      if (index >= 0 && prices[index].date) itemPrice.date = prices[index].date;
    }

    const { protobuf, uid } = this.client;
    const op = new protobuf.PBListOperation();
    op.setMetadata({ operationId: uuid(), handlerId: 'save-item-price', userId: uid });
    op.setListId(this.targetList.identifier);
    op.setListItemId(item.identifier);
    op.setItemPrice(new protobuf.PBItemPrice(itemPrice));

    const opList = new protobuf.PBListOperationList();
    opList.setOperations([op]);
    const form = new FormData();
    form.append('operations', opList.toBuffer());
    await this.client.client.post('data/shopping-lists/update', { body: form });

    if (clearing) {
      if (index >= 0) prices.splice(index, 1);
    } else if (index >= 0) {
      prices[index] = itemPrice;
    } else {
      prices.push(itemPrice);
    }
  }

  async createStore(storeName) {
    if (!this.targetList) {
      throw new Error('Not connected to any list. Call connect() first.');
    }
    try {
      const store = await this.targetList.createStore(storeName);
      console.error(`Created store: ${store.name}`);
      return store;
    } catch (error) {
      throw new Error(`Failed to create store "${storeName}": ${error.message}`);
    }
  }

  async deleteStore(storeName) {
    if (!this.targetList) {
      throw new Error('Not connected to any list. Call connect() first.');
    }
    const store = this.targetList.findStoreByName(storeName);
    if (!store) {
      throw new Error(`Store "${storeName}" not found`);
    }
    try {
      await this.targetList.deleteStore(store.identifier);
      console.error(`Deleted store: ${storeName}`);
    } catch (error) {
      throw new Error(`Failed to delete store "${storeName}": ${error.message}`);
    }
  }

  // ===== RECIPES =====

  async getRecipes(searchQuery = null) {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      const recipes = await this._recipes();
      let results = recipes.map(r => ({
        identifier: r.identifier,
        name: r.name,
        note: r.note || null,
        sourceName: r.sourceName || null,
        sourceUrl: r.sourceUrl || null,
        rating: r.rating || null,
        prepTime: r.prepTime || null,
        cookTime: r.cookTime || null,
        servings: r.servings || null,
        ingredientCount: r.ingredients ? r.ingredients.length : 0,
        stepCount: r.preparationSteps ? r.preparationSteps.length : 0,
      }));
      if (searchQuery) {
        const q = searchQuery.toLowerCase();
        results = results.filter(r => r.name && r.name.toLowerCase().includes(q));
      }
      return results;
    } catch (error) {
      throw new Error(`Failed to get recipes: ${error.message}`);
    }
  }

  async getRecipeDetails(recipeName) {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      const recipes = await this._recipes();
      const recipe = recipes.find(r => r.name && r.name.toLowerCase() === recipeName.toLowerCase());
      if (!recipe) {
        throw new Error(`Recipe "${recipeName}" not found`);
      }
      return {
        identifier: recipe.identifier,
        name: recipe.name,
        note: recipe.note || null,
        sourceName: recipe.sourceName || null,
        sourceUrl: recipe.sourceUrl || null,
        rating: recipe.rating || null,
        prepTime: recipe.prepTime || null,
        cookTime: recipe.cookTime || null,
        servings: recipe.servings || null,
        nutritionalInfo: recipe.nutritionalInfo || null,
        createdAt: recipe.creationTimestamp
          ? new Date(recipe.creationTimestamp * 1000).toISOString()
          : (recipe.timestamp ? new Date(recipe.timestamp * 1000).toISOString() : null),
        ingredients: recipe.ingredients ? recipe.ingredients.map(i => ({
          rawIngredient: i.rawIngredient || null,
          name: i.name || null,
          quantity: i.quantity || null,
          note: i.note || null,
        })) : [],
        preparationSteps: recipe.preparationSteps || [],
      };
    } catch (error) {
      throw new Error(`Failed to get recipe details: ${error.message}`);
    }
  }

  async importRecipeFromUrl(url) {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }

    // Try AnyList's native web import first
    let nativeError = null;
    try {
      const result = await this.client.client.post('data/recipes/web-import?url=' + encodeURIComponent(url));
      const decoded = this.client.protobuf.PBRecipeWebImportResponse.decode(result.body);

      if (decoded.statusCode === 0 && decoded.recipe) {
        // Native import succeeded
        const recipe = await this.client.createRecipe({
          name: decoded.recipe.name,
          note: decoded.recipe.note || null,
          sourceName: decoded.recipe.sourceName || null,
          sourceUrl: decoded.recipe.sourceUrl || url,
          prepTime: decoded.recipe.prepTime || null,
          cookTime: decoded.recipe.cookTime || null,
          servings: decoded.recipe.servings || null,
          nutritionalInfo: decoded.recipe.nutritionalInfo || null,
          rating: decoded.recipe.rating || null,
          ingredients: decoded.recipe.ingredients || [],
          preparationSteps: decoded.recipe.preparationSteps || [],
        });
        recipe.isNewRecipeFromWebImport = true;
        recipe.creationTimestamp = Date.now() / 1000;
        await recipe.save();
        this._markStale();
        console.error(`Imported recipe from URL (native): ${recipe.name}`);

        return {
          name: recipe.name,
          identifier: recipe.identifier,
          ingredientCount: decoded.recipe.ingredients?.length || 0,
          stepCount: decoded.recipe.preparationSteps?.length || 0,
          source: decoded.recipe.sourceName || null,
          sourceUrl: decoded.recipe.sourceUrl || url,
          isPremiumUser: decoded.isPremiumUser,
          freeImportsRemaining: decoded.freeRecipeImportsRemainingCount,
          method: 'native',
        };
      }
      nativeError = decoded.siteSpecificHelpText || 'Native import returned no recipe';
    } catch (error) {
      nativeError = error.message;
    }

    // Fallback: use normalizer
    console.error(`Native import failed (${nativeError}), trying normalizer fallback...`);
    try {
      const normalized = await normalizeRecipe({ url });
      const created = await this.createRecipe({
        name: normalized.name,
        ingredients: normalized.ingredients,
        preparationSteps: normalized.preparationSteps,
        note: normalized.note,
        sourceName: normalized.sourceName,
        sourceUrl: normalized.sourceUrl || url,
        prepTime: normalized.prepTime,
        cookTime: normalized.cookTime,
        servings: normalized.servings,
      });
      console.error(`Imported recipe from URL (normalizer fallback): ${created.name}`);

      return {
        name: created.name,
        identifier: created.identifier,
        ingredientCount: normalized.ingredients.length,
        stepCount: normalized.preparationSteps.length,
        source: normalized.sourceName || null,
        sourceUrl: normalized.sourceUrl || url,
        method: 'normalizer',
      };
    } catch (fallbackError) {
      throw new Error(`Failed to import recipe from URL: native import failed (${nativeError}), normalizer also failed (${fallbackError.message})`);
    }
  }

  async createRecipe({ name, ingredients = [], preparationSteps = [], note = null, sourceName = null, sourceUrl = null, prepTime = null, cookTime = null, servings = null }) {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      const nowSecs = Date.now() / 1000;
      const recipeObj = { name, creationTimestamp: nowSecs };
      if (note) recipeObj.note = note;
      if (sourceName) recipeObj.sourceName = sourceName;
      if (sourceUrl) recipeObj.sourceUrl = sourceUrl;
      if (prepTime) recipeObj.prepTime = prepTime;
      if (cookTime) recipeObj.cookTime = cookTime;
      if (servings) recipeObj.servings = servings;
      if (preparationSteps.length > 0) recipeObj.preparationSteps = preparationSteps;
      if (ingredients.length > 0) {
        recipeObj.ingredients = ingredients.map(i => ({
          rawIngredient: typeof i === 'string' ? i : i.rawIngredient || `${i.quantity || ''} ${i.name || ''}`.trim(),
          name: typeof i === 'string' ? i : (i.name || i.rawIngredient || null),
          quantity: typeof i === 'string' ? null : i.quantity || null,
          note: typeof i === 'string' ? null : i.note || null,
        }));
      }
      const recipe = await this.client.createRecipe(recipeObj);
      await recipe.save();
      this._markStale();
      console.error(`Created recipe: ${recipe.name}`);
      return { identifier: recipe.identifier, name: recipe.name };
    } catch (error) {
      throw new Error(`Failed to create recipe: ${error.message}`);
    }
  }

  /**
   * Partially update an existing recipe in place.
   *
   * Only the fields present in `fields` are changed; every other field
   * (identifier, note, photos, rating, timestamps, and any field not passed)
   * is carried over from the existing recipe. This is a real in-place update
   * (`save-recipe` on the same identifier), NOT a delete + recreate, so recipe
   * collection membership and meal-plan links that reference the recipe id
   * survive untouched.
   *
   * `ingredients` and `preparationSteps`, when provided, REPLACE the existing
   * array wholesale — they are not merged item-by-item.
   *
   * @param {string} recipeName - name identifying the recipe to update
   * @param {object} fields - subset of { name, note, sourceName, sourceUrl,
   *   prepTime, cookTime, servings, ingredients, preparationSteps }; keys with an
   *   `undefined` value are ignored. `name` renames the recipe in place.
   */
  async updateRecipe(recipeName, fields = {}) {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      const recipes = await this._recipes();
      const matches = recipes.filter(r => r.name && r.name.toLowerCase() === recipeName.toLowerCase());
      if (matches.length === 0) {
        throw new Error(`Recipe "${recipeName}" not found`);
      }
      if (matches.length > 1) {
        throw new Error(`Multiple recipes named "${recipeName}" (${matches.length}) exist. Rename or remove the duplicates so the target is unambiguous, then try again.`);
      }
      const existing = matches[0];
      if (fields.name !== undefined && recipes.some(r => r !== existing && r.name && r.name.toLowerCase() === fields.name.toLowerCase())) {
        throw new Error(`Cannot rename to "${fields.name}": a recipe with that name already exists.`);
      }

      // Start from every existing field so nothing is lost on save, then
      // override only the provided fields. Existing ingredients are serialized
      // via toJSON() to preserve their identifiers and headings.
      const merged = {
        identifier: existing.identifier,
        name: existing.name,
        note: existing.note,
        sourceName: existing.sourceName,
        sourceUrl: existing.sourceUrl,
        prepTime: existing.prepTime,
        cookTime: existing.cookTime,
        servings: existing.servings,
        rating: existing.rating,
        nutritionalInfo: existing.nutritionalInfo,
        scaleFactor: existing.scaleFactor,
        paprikaIdentifier: existing.paprikaIdentifier,
        creationTimestamp: existing.creationTimestamp,
        photoIds: existing.photoIds,
        photoUrls: existing.photoUrls,
        preparationSteps: existing.preparationSteps,
        ingredients: existing.ingredients.map(i => i.toJSON()),
      };

      for (const key of ['name', 'note', 'sourceName', 'sourceUrl', 'prepTime', 'cookTime', 'servings', 'preparationSteps']) {
        if (fields[key] !== undefined) merged[key] = fields[key];
      }
      if (fields.ingredients !== undefined) {
        merged.ingredients = fields.ingredients.map(i => ({
          rawIngredient: typeof i === 'string' ? i : i.rawIngredient || `${i.quantity || ''} ${i.name || ''}`.trim(),
          name: typeof i === 'string' ? i : (i.name || i.rawIngredient || null),
          quantity: typeof i === 'string' ? null : i.quantity || null,
          note: typeof i === 'string' ? null : i.note || null,
        }));
      }

      const recipe = await this.client.createRecipe(merged);
      await recipe.save();
      this._markStale();
      console.error(`Updated recipe: ${recipe.name}`);
      return { identifier: recipe.identifier, name: recipe.name };
    } catch (error) {
      throw new Error(`Failed to update recipe: ${error.message}`);
    }
  }

  async deleteRecipe(recipeName) {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      const recipes = await this._recipes();
      const recipe = recipes.find(r => r.name && r.name.toLowerCase() === recipeName.toLowerCase());
      if (!recipe) {
        throw new Error(`Recipe "${recipeName}" not found`);
      }
      await recipe.delete();
      this._markStale();
      console.error(`Deleted recipe: ${recipe.name}`);
    } catch (error) {
      throw new Error(`Failed to delete recipe: ${error.message}`);
    }
  }

  // ===== MEAL PLANNING =====

  async getMealPlanEvents() {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      const events = await this._mealPlanEvents();
      return events.map(e => ({
        identifier: e.identifier,
        date: e.date instanceof Date ? e.date.toISOString().slice(0, 10) : String(e.date),
        title: e.title || null,
        details: e.details || null,
        labelName: e.label ? e.label.name : null,
        labelColor: e.label ? e.label.hexColor : null,
        recipeName: e.recipe ? e.recipe.name : null,
        recipeId: e.recipeId || null,
      }));
    } catch (error) {
      throw new Error(`Failed to get meal plan events: ${error.message}`);
    }
  }

  async getMealPlanLabels() {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      await this._mealPlanEvents();
      return (this.client.mealPlanningCalendarEventLabels || []).map(l => ({
        identifier: l.identifier,
        name: l.name,
        hexColor: l.hexColor,
        sortIndex: l.sortIndex,
      }));
    } catch (error) {
      throw new Error(`Failed to get meal plan labels: ${error.message}`);
    }
  }

  async createMealPlanEvent({ date, title = null, recipeId = null, labelId = null, details = null }) {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      const eventObj = { date: new Date(`${date}T12:00:00`) };
      if (title) eventObj.title = title;
      if (recipeId) eventObj.recipeId = recipeId;
      if (labelId) eventObj.labelId = labelId;
      if (details) eventObj.details = details;
      const event = await this.client.createEvent(eventObj);
      await event.save();
      this._markStale();
      console.error(`Created meal plan event for ${date}`);
      return { identifier: event.identifier, date: date };
    } catch (error) {
      throw new Error(`Failed to create meal plan event: ${error.message}`);
    }
  }

  async deleteMealPlanEvent(eventId) {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      const events = await this._mealPlanEvents();
      const event = events.find(e => e.identifier === eventId);
      if (!event) {
        throw new Error(`Meal plan event "${eventId}" not found`);
      }
      await event.delete();
      this._markStale();
      console.error(`Deleted meal plan event: ${eventId}`);
    } catch (error) {
      throw new Error(`Failed to delete meal plan event: ${error.message}`);
    }
  }

  // ===== FAVORITES & RECENTS =====

  async getFavoriteItems(listName) {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      await this.connect(listName);
      const favList = this.client.getFavoriteItemsByListId(this.targetList.identifier);
      if (!favList || !favList.items) {
        return [];
      }
      return favList.items.map(i => ({
        name: i.name,
        details: i.details || null,
      }));
    } catch (error) {
      throw new Error(`Failed to get favorite items: ${error.message}`);
    }
  }

  async getRecentItems(listName) {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      await this.connect(listName);
      const items = this.client.getRecentItemsByListId(this.targetList.identifier);
      if (!items) {
        return [];
      }
      return items.map(i => ({
        name: i.name,
        details: i.details || null,
      }));
    } catch (error) {
      throw new Error(`Failed to get recent items: ${error.message}`);
    }
  }

  // ===== RECIPE COLLECTIONS =====

  async getRecipeCollections() {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      await this.refresh();
      const userData = this.client._userData;
      const collections = userData.recipeDataResponse.recipeCollections || [];
      const recipes = await this._recipes();
      return collections.map(c => ({
        identifier: c.identifier,
        name: c.name,
        recipeCount: c.recipeIds ? c.recipeIds.length : 0,
        recipeNames: (c.recipeIds || []).map(id => {
          const r = recipes.find(r => r.identifier === id);
          return r ? r.name : id;
        }),
      }));
    } catch (error) {
      throw new Error(`Failed to get recipe collections: ${error.message}`);
    }
  }

  async createRecipeCollection(name, recipeNames = []) {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      const recipeIds = [];
      if (recipeNames.length > 0) {
        const recipes = await this._recipes();
        for (const rName of recipeNames) {
          const r = recipes.find(r => r.name && r.name.toLowerCase() === rName.toLowerCase());
          if (r) recipeIds.push(r.identifier);
        }
      }
      const collection = this.client.createRecipeCollection({ name, recipeIds });
      await collection.save();
      this._markStale();
      console.error(`Created recipe collection: ${name}`);
      return { identifier: collection.identifier, name: collection.name };
    } catch (error) {
      throw new Error(`Failed to create recipe collection: ${error.message}`);
    }
  }

  async deleteRecipeCollection(name) {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    try {
      await this.refresh();
      const userData = this.client._userData;
      const collections = userData.recipeDataResponse.recipeCollections || [];
      const raw = collections.find(c => c.name && c.name.toLowerCase() === name.toLowerCase());
      if (!raw) throw new Error(`Recipe collection "${name}" not found`);
      const collection = this.client.createRecipeCollection(raw);
      await collection.delete();
      this._markStale();
      console.error(`Deleted recipe collection: ${name}`);
    } catch (error) {
      throw new Error(`Failed to delete recipe collection: ${error.message}`);
    }
  }

  async disconnect() {
    if (this.client) {
      try {
        await this.client.teardown();
        console.error('Disconnected from AnyList');
      } catch (error) {
        const wrappedError = new Error(`Error during disconnect: ${error.message}`);
        console.error(wrappedError.message);
        throw wrappedError;
      }
    }
    this.client = null;
    this.targetList = null;
  }
}

export default AnyListClient;
