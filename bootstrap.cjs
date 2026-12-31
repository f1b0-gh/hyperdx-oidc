const mongoose = require('mongoose');
const Team = require('../build/models/team').default;
const { createConnection, getConnectionsByTeam } = require('../build/controllers/connection');
const { createSource, getSources } = require('../build/controllers/sources');

// Never print database messages or JSON parse errors containing site secrets.
class BootstrapError extends Error {}
let stage = 'validate settings';

function configuredDefaults(key) {
  let values;
  try { values = JSON.parse(process.env[key] || '[]'); }
  catch { throw new BootstrapError(key + ' must contain valid JSON'); }
  if (!Array.isArray(values)) throw new BootstrapError(key + ' must be an array');
  const names = new Set();
  for (const value of values) {
    if (typeof value?.name !== 'string' || !value.name || names.has(value.name)) {
      throw new BootstrapError(key + ' requires unique names');
    }
    names.add(value.name);
  }
  return values;
}

function resolve(records, nameOrId) {
  const matches = records.filter(record => record.name === nameOrId || String(record._id) === nameOrId);
  if (matches.length > 1) throw new BootstrapError('Ambiguous site default');
  return matches[0];
}

async function bootstrap() {
  const id = process.env.OIDC_TEAM_ID;
  if (!id || !/^[0-9a-f]{24}$/.test(id)) throw new BootstrapError('Invalid OIDC_TEAM_ID');
  const desiredConnections = configuredDefaults('DEFAULT_CONNECTIONS');
  const desiredSources = configuredDefaults('DEFAULT_SOURCES');
  stage = 'connect to MongoDB';
  await mongoose.connect(process.env.MONGO_URI);
  try {
    stage = 'initialize the team';
    if (await Team.exists({ _id: { $ne: id } })) throw new BootstrapError('Existing site team mismatch');
    const seed = new Team({ _id: id, name: process.env.OIDC_TEAM_NAME || 'Observe',
      collectorAuthenticationEnforced: true });
    await Team.updateOne({ _id: seed._id }, { $setOnInsert: seed.toObject() }, { upsert: true });

    stage = 'initialize connections';
    const connections = await getConnectionsByTeam(id);
    for (const config of desiredConnections) {
      if (!config.host) throw new BootstrapError('Missing default connection host');
      if (!resolve(connections, config.name)) {
        connections.push(await createConnection(id, { ...config, password: config.password || '' }));
      }
    }

    stage = 'initialize sources';
    const sources = await getSources(id);
    const references = ['logSourceId', 'traceSourceId', 'sessionSourceId', 'metricSourceId'];
    for (const config of desiredSources) {
      const connection = resolve(connections, config.connection);
      if (!connection) throw new BootstrapError('Missing connection for default source');
      const existing = resolve(sources, config.name);
      if (existing) {
        if (existing.kind !== config.kind || !connection._id.equals(existing.connection)) {
          throw new BootstrapError('Existing source differs from configured kind or connection');
        }
        continue;
      }
      const fields = { ...config, connection: connection._id.toString() };
      for (const key of references) delete fields[key];
      sources.push(await createSource(id, fields));
    }
    stage = 'link sources';
    // Link after every source has an ID, including sources created by a previous run.
    for (const config of desiredSources) {
      const source = resolve(sources, config.name);
      for (const key of references) {
        if (!config[key]) continue;
        const target = resolve(sources, config[key]);
        if (!target) throw new BootstrapError('Missing referenced source');
        if (String(source.get(key)) !== String(target._id)) source.set(key, target._id);
      }
      if (source.isModified()) await source.save();
    }
  } finally {
    await mongoose.disconnect();
  }
}

bootstrap().catch(error => {
  const reason = error instanceof BootstrapError ? error.message : 'Operation failed';
  console.error('Site team bootstrap failed during ' + stage + '. ' + reason);
  process.exitCode = 1;
});
