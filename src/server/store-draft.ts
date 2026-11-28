import type { StoreState } from './domain.js';

/**
 * Collections that grow with history. A write that touches one of them copies only the elements
 * it changes, and the Postgres store keeps each element in its own `RuntimeEntity` row.
 */
export const ENTITY_COLLECTIONS = ['posts', 'postEditHistory', 'reactions', 'files', 'auditLogs', 'supervisionEvents'] as const satisfies readonly (keyof StoreState)[];
export type EntityCollection = (typeof ENTITY_COLLECTIONS)[number];
const entityCollections: ReadonlySet<string> = new Set(ENTITY_COLLECTIONS);

export function isEntityCollection(field: string): field is EntityCollection {
  return entityCollections.has(field);
}

type Node = Record<string | symbol, unknown>;

function isObject(value: unknown): value is Node {
  return typeof value === 'object' && value !== null;
}

/**
 * Elements of committed entity collections. A draft never mutates them: a writer only ever sees
 * a copy-on-write proxy of one, and its first change copies that element alone.
 */
const committed = new WeakSet();

export function markCommitted(elements: Iterable<unknown>): void {
  for (const element of elements) if (isObject(element)) committed.add(element);
}

/**
 * The copy-on-write view of one element. Its proxy is created once and reused by every later
 * draft, so scanning a collection allocates nothing after the first time. `clone` is the copy
 * the draft of `epoch` writes to; `final` is what a committed draft stored instead of `origin`.
 */
type Slot = {
  origin: Node; proxy: object; clone: Node | null; epoch: number; final: Node | null; nested: Map<string, object> | null;
  /** Where the running draft last found it: its collection and index (a hint for commit). */
  owner: string | null; index: number;
};

/** Each element's slot, on a non-enumerable symbol: JSON, spreads, `Object.keys` and structuredClone never see it. */
const SLOT = Symbol('chattermost.draftSlot');
const proxies = new WeakMap<object, { slot: Slot; path: readonly PropertyKey[] }>();
let epochs = 0;
/** The draft whose writer is running, or -1. */
let activeEpoch = -1;
let activeEdits: Slot[] | null = null;

/** What reads of the element see: the running draft's copy, else the newest committed value. */
function live(slot: Slot): Node {
  if (slot.clone !== null && slot.epoch === activeEpoch) return slot.clone;
  return slot.final ?? slot.origin;
}

function nodeAt(root: Node, path: readonly PropertyKey[]): Node {
  let node: unknown = root;
  for (const key of path) node = (node as Node)[key];
  if (!isObject(node)) throw new TypeError('Draft element path no longer refers to an object');
  return node;
}

/** The node a write changes; the first write of a draft copies the element. Outside a draft, the value itself (as before). */
function writable(slot: Slot, path: readonly PropertyKey[]): Node {
  if (activeEpoch < 0 || activeEdits === null) return nodeAt(live(slot), path);
  if (slot.clone === null || slot.epoch !== activeEpoch) {
    slot.clone = deepCopy(slot.final ?? slot.origin);
    slot.epoch = activeEpoch;
    activeEdits.push(slot);
  }
  return nodeAt(slot.clone, path);
}

/** A deep copy that also unwraps draft proxies, so no proxy ever reaches a committed state. */
export function deepCopy<T>(value: T): T {
  if (!isObject(value)) return value;
  const proxied = proxies.get(value);
  if (proxied !== undefined) return deepCopy(nodeAt(live(proxied.slot), proxied.path) as T);
  if (Array.isArray(value)) return value.map((item: unknown) => deepCopy(item)) as T;
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) return structuredClone(value);
  const copy: Node = {};
  for (const key of Object.keys(value)) copy[key] = deepCopy(value[key]);
  return copy as T;
}

function slotOf(value: Node): Slot | undefined {
  return value[SLOT] as Slot | undefined;
}

function slotFor(origin: Node): Slot {
  let slot = slotOf(origin);
  if (slot === undefined) {
    slot = { origin, proxy: {}, clone: null, epoch: -1, final: null, nested: null, owner: null, index: -1 };
    slot.proxy = createProxy(slot, []);
    if (Object.isExtensible(origin)) Object.defineProperty(origin, SLOT, { value: slot, enumerable: false, writable: false, configurable: true });
  }
  return slot;
}

/** The proxy of `slot`'s node at `path` + `key`, created once and cached on the slot. */
function nestedProxy(slot: Slot, path: readonly PropertyKey[], key: string): object {
  const cacheKey = path.length === 0 ? key : `${path.map(String).join('\u0000')}\u0000${key}`;
  slot.nested ??= new Map();
  let proxy = slot.nested.get(cacheKey);
  if (proxy === undefined) {
    proxy = createProxy(slot, path.length === 0 ? [key] : [...path, key]);
    slot.nested.set(cacheKey, proxy);
  }
  return proxy;
}

/** Where a proxy's target points: one shared handler serves every proxy, so its traps stay monomorphic. */
const INFO = Symbol('chattermost.draftTarget');
type Info = { slot: Slot; path: readonly PropertyKey[] };

function infoOf(target: object): Info {
  const info = (target as Partial<Record<symbol, Info>>)[INFO];
  if (info === undefined) throw new TypeError('Not a draft proxy target');
  return info;
}

function nodeOf(target: object): Node {
  const { slot, path } = infoOf(target);
  return path.length === 0 ? live(slot) : nodeAt(live(slot), path);
}

const elementHandler: ProxyHandler<object> = {
  get: (target, key) => {
    const { slot, path } = infoOf(target);
    if (key === SLOT) return undefined;
    const value = (path.length === 0 ? live(slot) : nodeAt(live(slot), path))[key];
    return typeof value === 'object' && value !== null && typeof key === 'string' ? nestedProxy(slot, path, key) : value;
  },
  // Values written into an element are copied with their proxies resolved now, so an element
  // never ends up holding a proxy of itself (`post.metadata = { ...post.metadata }`).
  set: (target, key, value) => {
    const { slot, path } = infoOf(target);
    const copy: unknown = deepCopy(value);
    writable(slot, path)[key] = copy;
    return true;
  },
  deleteProperty: (target, key) => {
    const { slot, path } = infoOf(target);
    return Reflect.deleteProperty(writable(slot, path), key);
  },
  defineProperty: (target, key, descriptor) => {
    const { slot, path } = infoOf(target);
    return Reflect.defineProperty(writable(slot, path), key, 'value' in descriptor ? { ...descriptor, value: deepCopy(descriptor.value) } : descriptor);
  },
  has: (target, key) => key !== SLOT && Reflect.has(nodeOf(target), key),
  ownKeys: (target) => Reflect.ownKeys(nodeOf(target)).filter((key) => key !== SLOT),
  getOwnPropertyDescriptor: (target, key) => {
    if (key === SLOT || key === INFO) return undefined;
    const descriptor = Reflect.getOwnPropertyDescriptor(nodeOf(target), key);
    if (descriptor !== undefined && 'value' in descriptor && isObject(descriptor.value) && typeof key === 'string') {
      const { slot, path } = infoOf(target);
      descriptor.value = nestedProxy(slot, path, key);
    }
    return descriptor;
  },
  getPrototypeOf: (target) => Reflect.getPrototypeOf(nodeOf(target))
};

function createProxy(slot: Slot, path: readonly PropertyKey[]): object {
  const shape = path.length === 0 ? slot.origin : nodeAt(live(slot), path);
  const target: object = Array.isArray(shape) ? [] : {};
  // Configurable, so the proxy may report it absent without breaking a proxy invariant.
  Object.defineProperty(target, INFO, { value: { slot, path }, enumerable: false, writable: false, configurable: true });
  const proxy = new Proxy(target, elementHandler);
  proxies.set(proxy, { slot, path });
  return proxy;
}

function elementProxy(value: unknown, owner: string, index: number): unknown {
  if (!isObject(value)) return value;
  let slot = slotOf(value);
  if (slot === undefined) {
    if (proxies.has(value)) return value;
    slot = slotFor(value);
  }
  slot.owner = owner;
  slot.index = index;
  return slot.proxy;
}

/** The value a committed state stores for `entry` (an element proxy, an element or a new value). */
function resolve(entry: unknown, epoch: number): { value: unknown; origin: object | null; changed: boolean } {
  if (!isObject(entry)) return { value: entry, origin: null, changed: true };
  const proxied = proxies.get(entry);
  const slot = proxied !== undefined && proxied.path.length === 0 ? proxied.slot : proxied === undefined ? slotOf(entry) : undefined;
  if (slot !== undefined && slot.clone !== null && slot.epoch === epoch) {
    slot.final = deepCopy(slot.clone);
    return { value: slot.final, origin: slot.origin, changed: true };
  }
  const value = slot === undefined ? entry : slot.final ?? slot.origin;
  if (proxied === undefined || slot !== undefined) {
    if (committed.has(value)) return { value, origin: value, changed: false };
  }
  return { value: deepCopy(value), origin: null, changed: true };
}

type CollectionRecord = {
  base: readonly unknown[];
  backing: unknown[] | null;
  /** Only appends past the end of `base` so far (push, or a longer `length`). */
  appendOnly: boolean;
  /** The writer assigned a new array to the field. */
  replaced: boolean;
  proxy: unknown[];
};

function isIndex(key: PropertyKey): boolean {
  return typeof key === 'string' && /^(?:0|[1-9][0-9]*)$/u.test(key);
}

function collectionProxy(owner: string, base: readonly unknown[], replaced: boolean): CollectionRecord {
  const collection: CollectionRecord = { base, backing: null, appendOnly: !replaced, replaced, proxy: [] };
  const array = (): unknown[] => collection.backing ?? (collection.base as unknown[]);
  const backing = (): unknown[] => {
    collection.backing ??= collection.base.slice();
    return collection.backing;
  };
  const structural = (key: PropertyKey, value?: unknown): void => {
    if (isIndex(key) ? Number(key) < collection.base.length : key === 'length' ? Number(value) < collection.base.length : true) collection.appendOnly = false;
  };
  // Read-only scans run over the plain array with integer indices instead of through the
  // proxy's string-keyed index traps; callbacks still receive copy-on-write element proxies.
  type Callback = (value: unknown, index: number, array: unknown[]) => unknown;
  const scans: Partial<Record<PropertyKey, unknown>> = {
    find: (callback: Callback, thisArg?: unknown) => {
      const values = array();
      for (let index = 0; index < values.length; index += 1) {
        const value = elementProxy(values[index], owner, index);
        if (callback.call(thisArg, value, index, collection.proxy)) return value;
      }
      return undefined;
    },
    findIndex: (callback: Callback, thisArg?: unknown) => {
      const values = array();
      for (let index = 0; index < values.length; index += 1) if (callback.call(thisArg, elementProxy(values[index], owner, index), index, collection.proxy)) return index;
      return -1;
    },
    some: (callback: Callback, thisArg?: unknown) => {
      const values = array();
      for (let index = 0; index < values.length; index += 1) if (callback.call(thisArg, elementProxy(values[index], owner, index), index, collection.proxy)) return true;
      return false;
    },
    every: (callback: Callback, thisArg?: unknown) => {
      const values = array();
      for (let index = 0; index < values.length; index += 1) if (!callback.call(thisArg, elementProxy(values[index], owner, index), index, collection.proxy)) return false;
      return true;
    },
    filter: (callback: Callback, thisArg?: unknown) => {
      const values = array();
      const result: unknown[] = [];
      for (let index = 0; index < values.length; index += 1) {
        const value = elementProxy(values[index], owner, index);
        if (callback.call(thisArg, value, index, collection.proxy)) result.push(value);
      }
      return result;
    },
    map: (callback: Callback, thisArg?: unknown) => {
      const values = array();
      const result = new Array<unknown>(values.length);
      for (let index = 0; index < values.length; index += 1) result[index] = callback.call(thisArg, elementProxy(values[index], owner, index), index, collection.proxy);
      return result;
    },
    forEach: (callback: Callback, thisArg?: unknown) => {
      const values = array();
      for (let index = 0; index < values.length; index += 1) callback.call(thisArg, elementProxy(values[index], owner, index), index, collection.proxy);
    },
    [Symbol.iterator]: function* iterate() {
      const values = array();
      for (let index = 0; index < values.length; index += 1) yield elementProxy(values[index], owner, index);
    },
    values: function* iterate() {
      const values = array();
      for (let index = 0; index < values.length; index += 1) yield elementProxy(values[index], owner, index);
    }
  };
  collection.proxy = new Proxy<unknown[]>([], {
    get: (_target, key) => {
      const values = array();
      const scan = scans[key];
      if (scan !== undefined) return scan;
      if (typeof key === 'string') {
        const code = key.charCodeAt(0);
        if (code >= 48 && code <= 57) {
          const index = +key;
          if (index === (index >>> 0) && (key.length === 1 || code !== 48)) return elementProxy(values[index], owner, index);
        }
      }
      return Reflect.get(values, key, values) as unknown;
    },
    set: (_target, key, value) => {
      structural(key, value);
      backing()[key as never] = value as never;
      return true;
    },
    deleteProperty: (_target, key) => {
      structural(key);
      return Reflect.deleteProperty(backing(), key);
    },
    defineProperty: (_target, key, descriptor) => {
      structural(key, descriptor.value);
      return Reflect.defineProperty(backing(), key, descriptor);
    },
    has: (_target, key) => Reflect.has(array(), key),
    ownKeys: () => Reflect.ownKeys(array()),
    getOwnPropertyDescriptor: (_target, key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(array(), key);
      if (descriptor !== undefined && 'value' in descriptor && isIndex(key)) descriptor.value = elementProxy(descriptor.value, owner, Number(key));
      return descriptor;
    }
  });
  return collection;
}

/** What a committed write changed in one entity collection. */
export type EntityChange = {
  /** The collection before the write. */
  base: readonly object[];
  next: object[];
  /**
   * `elements`: same order and membership, only the `changed` elements differ.
   * `append`: as `elements`, plus new elements from `base.length` on.
   * `general`: anything else (removals, reordering, replacement); compare `base` and `next`.
   */
  shape: 'elements' | 'append' | 'general';
  /** Elements of `next` that are new or replace a stored one, with the element they replace (or null). */
  changed: Map<object, object | null>;
};

export type DraftCommit = {
  next: StoreState;
  touched: ReadonlySet<keyof StoreState>;
  entities: Map<EntityCollection, EntityChange>;
};

/**
 * A copy-on-write draft of `current` for one write. Each top-level field is cloned the first time
 * the writer reads or assigns it, so a write that touches a few collections no longer copies the
 * whole state, and the original is never mutated. Entity collections (posts, reactions, files,
 * edit history, audit and supervision events) go further: the writer gets a proxy of the array
 * whose elements are copy-on-write proxies, so a write copies only the elements it changes.
 * `commit` returns the next state (untouched fields and elements shared with `current`), the
 * fields the writer touched and, per entity collection, what changed: all that needs persisting.
 * Call `discard` instead when the writer failed. Metrics are always copied up front: concurrent
 * increments are merged into them after the write.
 */
export function createDraft(current: StoreState): { draft: StoreState; commit: () => DraftCommit; discard: () => void } {
  epochs += 1;
  const epoch = epochs;
  const edits: Slot[] = [];
  activeEpoch = epoch;
  activeEdits = edits;
  const touched = new Set<keyof StoreState>(['metrics']);
  const values = new Map<keyof StoreState, unknown>([['metrics', { ...current.metrics }]]);
  const collections = new Map<EntityCollection, CollectionRecord>();
  const draft = {} as StoreState;
  for (const field of Object.keys(current) as (keyof StoreState)[]) {
    const entity = isEntityCollection(field) ? field : null;
    Object.defineProperty(draft, field, {
      enumerable: true,
      configurable: false,
      get: () => {
        if (entity !== null) {
          let collection = collections.get(entity);
          if (collection === undefined) {
            collection = collectionProxy(entity, current[entity] as readonly unknown[], false);
            collections.set(entity, collection);
            touched.add(entity);
          }
          return collection.proxy;
        }
        if (!values.has(field)) {
          values.set(field, structuredClone(current[field]));
          touched.add(field);
        }
        return values.get(field);
      },
      set: (value: unknown) => {
        touched.add(field);
        if (entity !== null) {
          if (!Array.isArray(value)) throw new TypeError(`${entity} must be an array`);
          collections.set(entity, collectionProxy(entity, value as unknown[], true));
          return;
        }
        values.set(field, value);
      }
    });
  }
  Object.preventExtensions(draft);
  const release = (): void => {
    if (activeEpoch === epoch) {
      activeEpoch = -1;
      activeEdits = null;
    }
  };
  return {
    draft,
    discard: release,
    commit: () => {
      try {
        const next = { ...current };
        for (const [field, value] of values) (next as Record<keyof StoreState, unknown>)[field] = value;
        const entities = new Map<EntityCollection, EntityChange>();
        for (const [field, collection] of collections) {
          const change = commitCollection(field, current[field] as readonly object[], collection, edits, epoch);
          if (change === null) {
            touched.delete(field);
            continue;
          }
          (next as Record<EntityCollection, unknown>)[field] = change.next;
          markCommitted(change.changed.keys());
          entities.set(field, change);
        }
        return { next, touched, entities };
      } finally {
        release();
      }
    }
  };
}

function commitCollection(owner: string, base: readonly object[], collection: CollectionRecord, edits: readonly Slot[], epoch: number): EntityChange | null {
  const changed = new Map<object, object | null>();
  const resolveInto = (values: unknown[], index: number): void => {
    const resolved = resolve(values[index], epoch);
    values[index] = resolved.value;
    if (resolved.changed && isObject(resolved.value)) changed.set(resolved.value, resolved.origin);
  };
  if (collection.replaced || (collection.backing !== null && !collection.appendOnly)) {
    const next = (collection.backing ?? (collection.base as unknown[])).slice();
    for (let index = 0; index < next.length; index += 1) resolveInto(next, index);
    return { base, next: next as object[], shape: 'general', changed };
  }
  // Same membership and order for the stored part: only the edited elements need replacing.
  const edited = edits.filter((slot) => slot.owner === owner);
  if (collection.backing === null && edited.length === 0) return null;
  const next = (collection.backing ?? base.slice()) as unknown[];
  let missing = false;
  for (const slot of edited) {
    if (slot.index >= 0 && slot.index < base.length && next[slot.index] === slot.origin) resolveInto(next, slot.index);
    else missing = true;
  }
  if (missing) {
    // The writer reached an element some other way: find every edited one still in place.
    const pending = new Set<object>(edited.map((slot) => slot.origin));
    for (let index = 0; index < base.length; index += 1) if (pending.has(next[index] as object)) resolveInto(next, index);
  }
  for (let index = base.length; index < next.length; index += 1) resolveInto(next, index);
  if (collection.backing === null && changed.size === 0) return null;
  return { base, next: next as object[], shape: next.length > base.length ? 'append' : 'elements', changed };
}
