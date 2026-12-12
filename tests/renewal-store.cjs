'use strict';

// In-memory collection implementing the predicates used by the session lease.
module.exports = function renewalStore() {
  let row;
  function matches(filter) {
    return row && Object.entries(filter).every(([k,v]) => {
      if (v && typeof v === 'object' && '$gt' in v) return row[k] > v.$gt;
      if (v && typeof v === 'object' && '$exists' in v) return (row[k] !== undefined) === v.$exists;
      return row[k] === v;
    });
  }
  return {
    createIndex: async () => {},
    insertOne: async value => { if(row) throw Error('duplicate'); row=structuredClone(value); },
    findOne: async filter => matches(filter) ? structuredClone(row) : null,
    updateOne: async (filter, update) => {
      if (!matches(filter)) return {matchedCount:0};
      Object.assign(row,update.$set);
      for (const k of Object.keys(update.$unset || {})) delete row[k];
      return {matchedCount:1};
    },
    deleteOne: async filter => { if (matches(filter)) row=undefined; },
    snapshot: () => structuredClone(row),
  };
};
