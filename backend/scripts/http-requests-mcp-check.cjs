#!/usr/bin/env node
/*
 * MCP tools of the API workbench (request_create / request_update).
 *
 * Bug: `headers` and `queryParams` are declared as arrays in the tool schema,
 * but the handler read them with `optionalObject`, which rejects arrays —
 * every create/update with headers failed with "headers must be an object".
 *
 * Also guards the whole tool file: no handler may read a field with
 * `optionalObject` when its schema declares that field as an array.
 *
 * Loads from dist/; run `npm run build` first.
 */
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');

function loadCompiled(rel) {
  const abs = path.resolve(__dirname, '..', 'dist', rel);
  try { return require(abs); } catch (err) {
    console.error(`Failed to load ${abs}. Run \`npm run build\` first.`);
    console.error(err.message);
    process.exit(2);
  }
}

const mcpTools = loadCompiled('mcp-tools.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = loadCompiled(
  '../node_modules/@modelcontextprotocol/sdk/dist/cjs/types.js',
);

const EXPECTED_CHECKS = 3;
let failures = 0;
let total = 0;
async function check(label, fn) {
  total += 1;
  try { await fn(); console.log(`✓ ${label}`); } catch (err) {
    failures += 1;
    console.error(`✗ ${label}\n    ${err && err.stack ? err.stack : err}`);
  }
}

function makeServer(httpRequestsService) {
  let callHandler = null;
  let listHandler = null;
  const server = {
    setRequestHandler(schema, fn) {
      if (schema === CallToolRequestSchema) callHandler = fn;
      else if (schema === ListToolsRequestSchema) listHandler = fn;
    },
  };
  const noop = new Proxy({}, {
    get: (_t, prop) => (prop === 'then' ? undefined : () => Promise.resolve(undefined)),
  });
  const services = new Proxy({
    httpRequestsService,
    notificationsService: { create: () => Promise.resolve() },
    chatLlmService: { isEnabled: async () => true },
    kubeAuditService: { record: async () => {} },
  }, { get: (t, prop) => (prop in t ? t[prop] : noop) });
  mcpTools.registerMcpTools(server, services);
  return {
    invoke: (name, args) => callHandler({ params: { name, arguments: args } }),
    list: () => listHandler(),
  };
}

function unwrap(res) {
  const text = res.content[0].text;
  if (res.isError) throw new Error(`tool error: ${text}`);
  return JSON.parse(text);
}

const ID = '0123456789abcdef01234567';
const HEADERS = [
  { name: 'X-AppID', value: '{{JTL_APP_ID}}', enabled: true },
  { name: 'Authorization', value: 'Wawi {{JTL_API_KEY}}' },
];
const QUERY = [{ key: 'pageSize', value: '10', enabled: true }];

(async () => {
  await check('request_create passes header and query arrays to the service', async () => {
    let seen = null;
    const server = makeServer({
      createRequest: async (dto) => { seen = dto; return { _id: ID, name: dto.name }; },
    });
    unwrap(await server.invoke('request_create', {
      collectionId: ID, name: 'Artikel', url: '{{JTL_BASE}}/items', headers: HEADERS, queryParams: QUERY,
    }));
    assert.deepEqual(seen.headers, HEADERS);
    assert.deepEqual(seen.queryParams, QUERY);
  });

  await check('request_update passes header and query arrays, a non-array is rejected', async () => {
    let seen = null;
    const server = makeServer({
      updateRequest: async (_id, dto) => { seen = dto; return { _id: ID }; },
    });
    unwrap(await server.invoke('request_update', { id: ID, headers: HEADERS, queryParams: QUERY }));
    assert.deepEqual(seen.headers, HEADERS);
    assert.deepEqual(seen.queryParams, QUERY);
    const bad = await server.invoke('request_update', { id: ID, headers: { 'X-AppID': 'x' } });
    assert.ok(bad.isError, 'object instead of array must be rejected');
    assert.match(bad.content[0].text, /headers must be an array/);
  });

  await check('no handler reads an array-typed schema field with optionalObject', async () => {
    const { tools } = await makeServer({}).list();
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'mcp-tools.ts'), 'utf8');
    const offenders = [];
    for (const tool of tools) {
      const props = (tool.inputSchema && tool.inputSchema.properties) || {};
      const arrayFields = Object.keys(props).filter((k) => props[k] && props[k].type === 'array');
      if (arrayFields.length === 0) continue;
      const start = src.indexOf(`case '${tool.name}':`);
      if (start < 0) continue;
      const next = src.indexOf("\n        case '", start + 1);
      const block = src.slice(start, next < 0 ? undefined : next);
      for (const f of arrayFields) {
        if (new RegExp(`optionalObject(<[^>]*>)?\\(a, '${f}'\\)`).test(block)) offenders.push(`${tool.name}.${f}`);
      }
    }
    assert.deepEqual(offenders, []);
  });

  if (total !== EXPECTED_CHECKS) {
    console.error(`expected ${EXPECTED_CHECKS} checks, ran ${total}`);
    process.exit(1);
  }
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nhttp-requests-mcp: all checks passed');
})();
