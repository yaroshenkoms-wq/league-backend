// Мини-Firestore в памяти — только для тестов growth.test.js (документы, where, orderBy, limit, count, транзакции, increment)
const FieldValue = { increment: n => ({ __increment: n }) };

const getPath = (obj, path) => path.split('.').reduce((o, k) => (o === undefined || o === null ? undefined : o[k]), obj);

function applyValue(current, value) {
  return value && value.__increment !== undefined ? (current || 0) + value.__increment : value;
}

function mergeInto(target, patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !value.__increment && !(value instanceof Date) && !Array.isArray(value)) {
      target[key] = mergeInto(target[key] && typeof target[key] === 'object' ? target[key] : {}, value);
    } else {
      target[key] = applyValue(target[key], value);
    }
  }
  return target;
}

function createFakeDb() {
  const store = new Map(); // "коллекция/id" -> данные

  const snapshot = (path, id) => ({
    id,
    exists: store.has(path),
    data: () => (store.has(path) ? structuredClone(store.get(path)) : undefined),
    ref: docRef(path, id),
  });

  function docRef(path, id) {
    const ref = {
      id,
      path,
      get: async () => snapshot(path, id),
      set: async (data, options) => ref._set(data, options),
      _set(data, options) {
        if (options && options.merge) store.set(path, mergeInto(store.get(path) || {}, data));
        else store.set(path, mergeInto({}, data));
      },
      update(data) {
        if (!store.has(path)) throw new Error(`NOT_FOUND ${path}`);
        for (const [k, v] of Object.entries(data)) {
          const obj = store.get(path);
          obj[k] = applyValue(obj[k], v);
        }
      },
      delete: async () => { store.delete(path); },
      create: async data => {
        if (store.has(path)) { const e = new Error('exists'); e.code = 6; throw e; }
        store.set(path, mergeInto({}, data));
      },
    };
    const update = ref.update;
    ref.update = async data => update(data);
    ref._update = update;
    return ref;
  }

  function query(name, filters = [], order = null, max = null) {
    const run = () => {
      let docs = [...store.keys()].filter(p => p.startsWith(`${name}/`)).map(p => snapshot(p, p.slice(name.length + 1)));
      for (const [field, op, value] of filters) {
        docs = docs.filter(d => {
          const v = getPath(d.data(), field);
          if (op === '==') return v === value;
          if (op === 'array-contains') return Array.isArray(v) && v.includes(value);
          if (op === '>') return typeof v === 'number' && v > value;
          throw new Error(`op ${op}`);
        });
      }
      if (order) {
        docs = docs.filter(d => getPath(d.data(), order[0]) !== undefined);
        docs.sort((a, b) => (getPath(b.data(), order[0]) - getPath(a.data(), order[0])) * (order[1] === 'desc' ? 1 : -1));
      }
      if (max !== null) docs = docs.slice(0, max);
      return docs;
    };
    const q = {
      where: (f, op, v) => query(name, [...filters, [f, op, v]], order, max),
      orderBy: (f, dir = 'asc') => query(name, filters, [f, dir], max),
      limit: n => query(name, filters, order, n),
      get: async () => { const docs = run(); return { docs, size: docs.length, empty: docs.length === 0 }; },
      count: () => ({ get: async () => ({ data: () => ({ count: run().length }) }) }),
    };
    return q;
  }

  const db = {
    store,
    collection: name => ({ doc: id => docRef(`${name}/${id}`, id), ...query(name) }),
    batch: () => {
      const ops = [];
      return { delete: ref => ops.push(() => ref.delete()), commit: async () => { for (const op of ops) await op(); } };
    },
    runTransaction: async fn => {
      const tx = {
        get: async ref => ref.get(),
        set: (ref, data, options) => ref._set(data, options),
        update: (ref, data) => ref._update(data),
      };
      return fn(tx);
    },
  };
  return db;
}

module.exports = { createFakeDb, FieldValue };
