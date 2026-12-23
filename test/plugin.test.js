import assert from 'node:assert/strict';
import test from 'node:test';
import plugin from '../index.js';

const project = '1'.repeat(24);
const shared = '2'.repeat(24);
const id = 'a'.repeat(24);
const agentId = 'main';
const audience = { kind: 'owner-private', agentId };
const authority = { kind: 'session', audience, sandboxed: false };
const ctx = { agentId, memoryAudience: audience, assertInvocationCurrent() {}, assertMemoryAudienceCurrent() {} };
process.env.STREAMIENT_ACCESS_TOKEN = 'fixture-only';

function register(options = {}, companion = false) {
  const state = { warnings: [] };
  const prompts = new Map();
  plugin.register({
    id: companion ? 'streamient-companion' : 'streamient-memory',
    pluginConfig: { projects: { main: project }, ...options },
    registerTool(factory) { state.tools = factory.create; },
    registerMemoryCapability(value) { state.memory = value; },
    registerMemoryCorpusSupplement(value) { state.corpus = value; },
    runContext: {
      setRunContext({ runId, namespace, value }) { prompts.set(runId + namespace, value); },
      getRunContext({ runId, namespace }) { return prompts.get(runId + namespace); }
    },
    on(name, hook, opts) {
      if (name === 'before_model_resolve') {
        state.prepare = hook;
        return;
      }
      assert.equal(name, 'before_prompt_build');
      assert.equal(opts.requiresToolAuthority, true);
      state.recall = hook;
    },
    logger: { warn(message) { state.warnings.push(message); } }
  });
  return state;
}

function server(t, scope = project) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, { body }) => {
    const data = body && JSON.parse(body);
    calls.push(data || path);
    if (path.includes('/projects/')) return Response.json({ project: { _id: scope } });
    if (path.endsWith('/search/mcp')) return Response.json({ results: { memory: { hits: [
      { document: { id, title: 'Decision', excerpt: 'Use blue', project_id: scope }, vector_distance: 0.25 }
    ] } } });
    return Response.json({ memory: { _id: id, project: scope, title: 'Decision', text_content: 'First\nSecond\nThird' } });
  });
  return calls;
}

async function open(memory, who = authority, purpose = 'default') {
  return (await memory.providerRuntime.open({ agentId, purpose, context: { authority: who, assertCurrent() {} } })).provider;
}

test('only an omitted base URL defaults to Cloud, invalid overrides never send a write', async t => {
  const calls = server(t);
  for (const baseUrl of ['', '   ', null, 'invalid']) {
    const provider = await open(register({ writes: true, baseUrl }).memory);
    await assert.rejects(provider.store({ text: 'Private' }), /Invalid Streamient base URL/);
  }
  assert.equal(calls.length, 0);
  await (await open(register().memory)).health();
  assert.equal(new URL(calls[0]).origin, 'https://app.streamient.com');
});

test('native provider scopes, cites and pages results and gates flush writes', async t => {
  const calls = server(t);
  const { memory, tools } = register({ writes: true });
  const provider = await open(memory);
  assert.equal((await provider.health()).status, 'ready');
  assert.deepEqual((await provider.search({ query: 'color', minScore: 0.9 })).hits, []);
  const [hit] = (await provider.search({ query: 'color' })).hits;
  assert.equal(hit.citations[0].label, 'Decision');
  const result = await provider.get({ reference: hit.reference, from: 2, lines: 1 });
  assert.equal(result.text, 'Second');
  assert.equal(result.nextFrom, 3);
  assert.equal((await provider.get({ reference: { ...hit.reference, revision: 'old' } })).status, 'not_found');
  const saved = await provider.store({ text: 'Test' });
  assert.deepEqual(saved.reference, hit.reference);
  const [name] = memory.providerFlushPlanResolver().persistenceToolNames;
  await tools({ ...ctx, memoryFlush: { flushId: 'test' } }).find(t => t.name === name).execute('1', { title: 'Decision', text: 'Use blue' });
  assert.equal(calls.at(-1).source, 'flush');
  assert.equal(calls.at(-1).project, project);
  await provider.close();
  await assert.rejects(provider.search({ query: 'color' }), /closed/);
});

test('private tools and memory deny groups, mismatched agents, stale authority, sandboxes and status reads', async t => {
  const calls = server(t);
  const { memory, tools, recall } = register();
  assert.equal(recall, undefined);
  assert.equal(memory.providerFlushPlanResolver(), null);
  assert.equal((await open(memory)).store, undefined);
  assert.equal(tools(ctx).length, 3);
  for (const bad of [undefined, { kind: 'conversation', agentId }, { ...audience, agentId: 'other' }]) {
    assert.deepEqual(tools({ ...ctx, memoryAudience: bad }), []);
    const lease = await open(memory, { ...authority, audience: bad });
    await assert.rejects(lease.search({ query: 'secret' }), /denied/);
  }
  assert.deepEqual(tools({ ...ctx, sandboxed: true }), []);
  assert.deepEqual(tools({ ...ctx, agentId: 'other', memoryAudience: { ...audience, agentId: 'other' } }), []);
  const stale = tools({ ...ctx, assertMemoryAudienceCurrent() { throw new Error('revoked'); } });
  await assert.rejects(stale[0].execute('1', { query: 'test' }), /revoked/);
  for (const lease of [await open(memory, authority, 'status'), await open(memory, { ...authority, sandboxed: true }), await open(memory, { kind: 'host' })]) {
    await assert.rejects(lease.search({ query: 'secret' }), /denied/);
  }
  assert.equal(calls.length, 0);
});

test('automatic recall respects tool policy and empty messages, skips history and survives an outage', async t => {
  const calls = server(t);
  const { recall, warnings } = register({ autoRecall: true });
  const turn = { ...ctx, toolAuthority: { allows: name => name === 'streamient_search', assertActive() {} } };
  const event = { prompt: 'old conversation', messages: [{}] };
  for (const input of [event, { ...event, currentUserMessage: '' }]) assert.equal(await recall(input, turn), undefined);
  assert.equal(await recall({ ...event, currentUserMessage: 'test' }, ctx), undefined);
  assert.equal(calls.length, 0);
  assert.match((await recall({ ...event, currentUserMessage: 'color?' }, turn)).prependContext, /Use blue/);
  assert.equal(calls[0].query, 'color?');
  assert.match((await recall({ prompt: 'color?', messages: [] }, turn)).prependContext, /Use blue/);
  globalThis.fetch.mock.mockImplementation(async () => new Response('private', { status: 503 }));
  assert.equal(await recall({ prompt: 'test', messages: [] }, turn), undefined);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /private/);
});

test('resumed recall uses the current run before projection, never the prepared history', async t => {
  const calls = server(t);
  const { prepare, recall } = register({ autoRecall: true });
  const turn = { ...ctx, runId: 'one', toolAuthority: { allows: () => true, assertActive() {} } };
  const event = { prompt: 'private projected history', messages: [{}], continuity: { state: 'resumed', history: 'included' } };
  await prepare({ prompt: 'Which color?' }, turn);
  await prepare({ prompt: 'Other request' }, { ...turn, runId: 'two' });
  await recall(event, { ...turn, memoryAudience: undefined });
  await recall(event, { ...turn, toolAuthority: undefined });
  await recall(event, { ...turn, runId: 'unknown' });
  await recall({ ...event, currentUserMessage: '' }, turn);
  assert.equal(calls.length, 0);
  assert.match((await recall(event, turn))?.prependContext, /Use blue/);
  await recall({ ...event, currentUserMessage: 'Explicit' }, turn);
  assert.deepEqual(calls.filter(call => call.query).map(call => call.query), ['Which color?', 'Explicit']);
});

test('companion supplements only an explicitly shared corpus and keeps the active provider', async t => {
  const calls = server(t, shared);
  assert.equal(register({}, true).corpus, undefined);
  assert.throws(() => register({ sharedProjects: { other: project } }, true), /separate/);
  const { memory, corpus } = register({ sharedProjects: { main: shared } }, true);
  assert.equal(memory, undefined);
  assert.deepEqual(await corpus.search({ query: 'secret', agentId, sandboxed: true }), []);
  assert.equal(await corpus.get({ agentId, lookup: 'MEMORY.md' }), null);
  assert.equal(calls.length, 0);
  const [hit] = await corpus.search({ query: 'test', agentId });
  assert.equal(calls[0].project_id, shared);
  assert.equal((await corpus.get({ agentId, lookup: hit.path, fromLine: 2, lineCount: 1 })).content, 'Second');
});

test('a retry reuses its receipt, a new save gets its own, and revoked calls never POST', async t => {
  let current = true;
  const calls = server(t);
  const { tools } = register({ writes: true });
  const save = tools({ ...ctx, assertInvocationCurrent() { if (!current) throw new Error('stale'); } }).at(-1);
  const input = { text: 'Blue', title: 'Color' };
  for (const id of ['first', 'first', 'later']) await save.execute(id, input);
  assert.equal(calls[0].idempotency_key, calls[1].idempotency_key);
  assert.notEqual(calls[1].idempotency_key, calls[2].idempotency_key);
  current = false;
  await assert.rejects(save.execute('after', input), /stale/);
  assert.equal(calls.length, 3);
});

test('line cursors resume beyond ten pages, including inside a split line', async t => {
  const prefix = ('n'.repeat(99) + '\n').repeat(1999);
  const tail = 'z'.repeat(101);
  let content = prefix + tail + '\nLast';
  t.mock.method(globalThis, 'fetch', async path => {
    const offset = Number(new URL(path).searchParams.get('offset'));
    const next = offset + 20000;
    return Response.json({ memory: { _id: id, project, text_content: content.slice(offset, next), has_more: next < content.length, next_offset: next } });
  });
  const reference = { providerId: 'streamient-memory', id: 'memory/' + id };
  const provider = await open(register().memory);
  const first = await provider.get({ reference });
  assert.equal(first.nextFrom, 2000);
  assert.equal(first.text, prefix.slice(0, -1));
  const rest = await provider.get({ reference, from: first.nextFrom });
  assert.equal(rest.text, tail + '\nLast');
  assert.equal(rest.nextFrom, undefined);
  const { corpus } = register({ projects: {}, sharedProjects: { main: project } }, true);
  assert.equal((await corpus.get({ agentId, lookup: 'streamient/' + reference.id, fromLine: 2001, lineCount: 1 })).content, 'Last');
  content = prefix + 'n'.repeat(99) + '\nZ';
  const boundary = await provider.get({ reference });
  assert.equal(boundary.nextFrom, 2001);
  assert.equal((await provider.get({ reference, from: boundary.nextFrom })).text, 'Z');
  content = 'x'.repeat(200001);
  assert.equal((await provider.get({ reference })).text, content);
});

test('line reads join split lines and the get tool accepts a code point offset', async t => {
  t.mock.method(globalThis, 'fetch', async path => {
    const offset = Number(new URL(path).searchParams.get('offset'));
    const page = offset === 0 ? { text_content: 'A\nB', has_more: true, next_offset: 3 } : { text_content: 'C\nD' };
    return Response.json({ memory: { _id: id, project, ...page } });
  });
  const { memory, tools } = register();
  const lease = await open(memory);
  const result = await lease.get({ reference: { providerId: 'streamient-memory', id: 'memory/' + id }, from: 2, lines: 1 });
  assert.equal(result.text, 'BC');
  assert.equal(result.nextFrom, 3);
  const get = tools(ctx).find(t => t.name === 'streamient_get');
  const first = await get.execute('1', { type: 'memory', id });
  assert.equal(first.details.nextOffset, 3);
  const more = await get.execute('2', { type: 'memory', id, offset: 3 });
  assert.equal(more.details.content, 'C\nD');
});
