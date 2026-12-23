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
      if (name === 'before_tool_call') { state.gate = hook; return; }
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

function noteServer(t, scope = project) {
  const offsets = [];
  let codePoints, updatedAt;
  t.mock.method(globalThis, 'fetch', async (path, { method }) => {
    const url = new URL(path);
    assert.equal(method, 'GET');
    assert.equal(url.pathname, '/api/v1/notes/' + id);
    const offset = Number(url.searchParams.get('offset'));
    const end = offset + Number(url.searchParams.get('limit'));
    const has_more = end < codePoints.length;
    offsets.push(offset);
    return Response.json({ note: { _id: id, project: scope, updatedAt, offset, text_content: codePoints.slice(offset, end).join(''), total_chars: codePoints.length, has_more, next_offset: has_more ? end : null } });
  });
  return { offsets, setContent(content, revision) { codePoints = Array.from(content); updatedAt = revision; } };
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

test('line continuations read each REST page once across provider leases', async t => {
  const note = noteServer(t);
  const content = Array.from({ length: 10000 }, (_, index) => String(index).padStart(99, 'n') + '\n').join('');
  note.setContent(content, '2026-12-23T09:00:00.000Z');
  const reference = { providerId: 'streamient-memory', id: 'note/' + id };
  const { memory } = register();
  const chunks = [];
  let from = 1;
  while (from !== undefined) {
    const provider = await open(memory);
    const result = await provider.get({ reference, from });
    await provider.close();
    assert.equal(result.status, 'ok');
    chunks.push(result.text);
    if (result.nextFrom !== undefined) assert.ok(result.nextFrom > from);
    from = result.nextFrom;
  }
  assert.ok(chunks.join('\n') === content, 'line continuations reconstruct the entire note');
  assert.equal(note.offsets.length, 50);
  assert.deepEqual(note.offsets, Array.from({ length: 50 }, (_, index) => index * 20000));
});

for (const useCorpus of [false, true]) {
  test(`${useCorpus ? 'shared corpus' : 'native provider'} uses code-point cursors and discards them after a note changes`, async t => {
    const note = noteServer(t, useCorpus ? shared : project);
    const reference = { providerId: 'streamient-memory', id: 'note/' + id };
    const { corpus } = register({ sharedProjects: { main: shared } }, true);
    const provider = await open(register().memory);
    const read = async from => useCorpus
      ? (await corpus.get({ agentId, lookup: 'streamient/' + reference.id, fromLine: from, lineCount: 1 })).content
      : (await provider.get({ reference, from, lines: 1 })).text;
    note.setContent('😀\nSecond\nThird', '2026-12-23T09:01:00.120Z');
    assert.equal(await read(1), '😀');
    assert.equal(await read(2), 'Second');
    const firstOffsets = note.offsets.slice();
    assert.equal(await read(1), '😀');
    note.setContent('A longer 😀 line\nNew second\nThird', '2026-12-23T09:01:00.121Z');
    assert.equal(await read(2), 'New second');
    assert.deepEqual(firstOffsets, [0, 2]);
  });
}

for (const [scope, length, suffix] of [['3', 219999, '\nB'], ['4', 220000, ''], ['5', 220000, '\nB']]) {
  test(`direct and resumed reads agree on ${length} characters followed by ${suffix ? 'a newline' : 'EOF'}`, async t => {
    const reference = { providerId: 'streamient-memory', id: 'note/' + id };
    const projectId = scope.repeat(24);
    const note = noteServer(t, projectId);
    const provider = await open(register({ projects: { main: projectId } }).memory);
    const read = from => provider.get({ reference, from, lines: 1 });
    const line = '😀' + 'z'.repeat(length - 1);
    note.setContent('A\n' + line + suffix, '2026-12-23T09:09:00.000Z');
    for (const resume of [false, true]) {
      if (resume) assert.equal((await read(1)).nextFrom, 2);
      note.offsets.length = 0;
      if (length === 220000 && suffix) await assert.rejects(read(2), /Line too long.*offset 2\b/);
      else assert.ok((await read(2)).text === line);
      assert.equal(note.offsets[0], resume ? 2 : 0);
      assert.equal(note.offsets.length, resume ? 11 : 12);
    }
  });
}

test('a single very long line stops within eleven REST requests', async t => {
  const note = noteServer(t);
  note.setContent('x'.repeat(2400001), '2026-12-23T09:02:00.000Z');
  const provider = await open(register().memory);
  const reference = { providerId: 'streamient-memory', id: 'note/' + id };
  for (const from of [1, 2]) {
    note.offsets.length = 0;
    await assert.rejects(provider.get({ reference, from, lines: 1 }), /streamient_get.*offset 0\b/);
    assert.ok(note.offsets.length <= 11, `made ${note.offsets.length} REST requests`);
  }
});

test('skipping a prefix does not consume the requested line’s read window', async t => {
  const note = noteServer(t);
  const { memory, tools } = register();
  const provider = await open(memory);
  const reference = { providerId: 'streamient-memory', id: 'note/' + id };
  const content = 'x'.repeat(200001);
  note.setContent('a'.repeat(19999) + '\n' + content, '2026-12-23T09:04:00.000Z');
  assert.ok((await provider.get({ reference, from: 2 })).text === content);
  note.setContent('😀\n' + 'x'.repeat(220001), '2026-12-23T09:04:00.001Z');
  await assert.rejects(provider.get({ reference, from: 2 }), /streamient_get.*offset 2\b/);
  const get = tools(ctx).find(tool => tool.name === 'streamient_get');
  const { details } = await get.execute('1', { type: 'note', id, offset: 2 });
  assert.equal(details.content, 'x'.repeat(20000));
  assert.equal(details.nextOffset, 20002);
});

test('a distant uncached line cannot consume the entire minute’s request limit', async t => {
  const note = noteServer(t, shared);
  note.setContent(('a'.repeat(99) + '\n').repeat(15000), '2026-12-23T09:07:00.000Z');
  const { corpus } = register({ sharedProjects: { main: shared } }, true);
  await assert.rejects(corpus.get({ agentId, lookup: 'streamient/note/' + id, fromLine: 14000 }), /Line too far ahead/);
  assert.equal(note.offsets.length, 60);
});

test('a capped line read returns complete lines and resumes at the next line', async t => {
  const note = noteServer(t);
  const rows = Array.from({ length: 15000 }, (_, index) => String(index + 1).padStart(99, 'n'));
  note.setContent(rows.join('\n') + '\n', '2026-12-23T09:08:00.000Z');
  const provider = await open(register().memory);
  const reference = { providerId: 'streamient-memory', id: 'note/' + id };
  const result = await provider.get({ reference, from: 11801, lines: 201 });
  assert.equal(note.offsets.length, 60);
  assert.equal(result.status, 'ok');
  assert.equal(result.lines, 200);
  assert.equal(result.text, rows.slice(11800, 12000).join('\n'));
  assert.equal(result.truncated, true);
  assert.equal(result.nextFrom, 12001);

  const resumed = await provider.get({ reference, from: result.nextFrom, lines: 1 });
  assert.deepEqual(note.offsets.slice(60), [1200000]);
  assert.equal(resumed.text, rows[12000]);
});

test('a revision change during one read cannot splice two versions together', async t => {
  const provider = await open(register().memory);
  const reference = { providerId: 'streamient-memory', id: 'note/' + id };
  let revision = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ note: {
    _id: id, project, updatedAt: String(++revision), text_content: 'x', has_more: revision === 1, next_offset: 1
  } }));
  await assert.rejects(provider.get({ reference }), /changed/);
});

test('a line can be 220000 characters but no longer', async t => {
  const note = noteServer(t);
  const provider = await open(register().memory);
  const reference = { providerId: 'streamient-memory', id: 'note/' + id };
  const content = 'x'.repeat(220000);
  note.setContent(content, '2026-12-23T09:03:00.000Z');
  assert.ok((await provider.get({ reference })).text === content, 'returns a line at the limit in full');
  assert.equal(note.offsets.length, 11);
  note.setContent(content + 'x', '2026-12-23T09:03:00.001Z');
  await assert.rejects(provider.get({ reference }), /streamient_get/);
});

const red = '3'.repeat(24);
const blue = '4'.repeat(24);
const routes = { main: [{ name: 'Ruby', aliases: ['Rby'], projectId: red }, { name: 'Azure', projectId: blue }] };

function routed(t, companion = false, options = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const data = body && JSON.parse(body);
    if (data) calls.push(data);
    if (data?.project) return Response.json({ memory: { _id: id, project: data.project } });
    if (data?.project_id) {
      const saved = calls.findLast(call => call.project === data.project_id);
      const document = { project_id: data.project_id, id: data.project_id, title: saved?.title || 'Decision', excerpt: saved?.content || 'Answer' };
      return Response.json({ results: { memory: { hits: [{ document }] } } });
    }
    const key = new URL(url).pathname.split('/').at(-1);
    return Response.json({ memory: { _id: key, project: key, text_content: 'Answer' } });
  });
  const state = register({ routes, autoRecall: true, writes: true, ...options }, companion);
  const turn = (runId, sessionId = 'chat', extra = {}) => ({ ...ctx, sessionId, runId, trigger: 'user', toolAuthority: { allows: () => true, assertActive() {} }, ...extra });
  const ask = (context, currentUserMessage) => state.recall({ currentUserMessage, messages: [] }, context);
  return { ...state, turn, ask, calls };
}

for (const companion of [false, true]) {
  test(`${companion ? 'Companion' : 'Memory'} recalls a verified fix across chats only in the matching project`, async t => {
    const { ask, turn, tools } = routed(t, companion);
    await ask(turn('report', 'first'), 'In Ruby, why does import fail with E771?');
    const confirmation = turn('confirm', 'first');
    await ask(confirmation, 'That fixed it!');
    await tools(confirmation).at(-1).execute('save', { title: 'Ruby import E771', text: 'Refresh the mapping and retry.' });
    for (const [run, query] of [['default', 'Import E771'], ['other', 'In Azure, import E771']]) {
      assert.doesNotMatch((await ask(turn(run, 'second'), query)).prependContext, /Refresh the mapping/);
    }
    assert.match((await ask(turn('match', 'second'), 'In Ruby, import E771')).prependContext, /Refresh the mapping/);
  });
}

test('trusted Telegram groups and topics share projects but keep independent follow-ups', async t => {
  const { ask, turn, tools, memory, calls } = routed(t, false, { trustedTelegramGroups: { main: ['-123'] } });
  const group = 'agent:main:telegram:group:-123';
  function chat(run, sessionKey) {
    const memoryAudience = { kind: 'conversation', agentId, sessionKey, sessionId: sessionKey };
    return turn(run, sessionKey, { sessionKey, memoryAudience });
  }
  const root = chat('root', group);
  const topic = chat('topic', group + ':topic:4');
  await ask(root, 'In Ruby, what changed?');
  await ask(topic, 'What about that decision?');
  await ask(chat('again', group), 'What about that decision?');
  assert.deepEqual(calls.map(c => c.project_id), [red, project, red]);
  await tools(topic).at(-1).execute('save', { title: 'Decision', text: 'Monday' });
  assert.equal(calls.at(-1).project, project);
  const provider = await open(memory, { ...authority, sessionKey: topic.sessionKey, sessionId: topic.sessionId, audience: topic.memoryAudience });
  await provider.search({ query: 'release' });
  assert.equal(calls.at(-1).project_id, project);
  assert.equal(provider.capabilities.store, true);
  const count = calls.length;
  for (const bad of [
    ...[group + '4', group + ':topic:4:other', group.replace('main', 'other'), group.replace('telegram', 'discord'), group.replace('group', 'direct')].map(key => chat('bad', key)),
    { ...root, sandboxed: true }, { ...root, sessionKey: 'other' }, { ...root, sessionId: 'other' }
  ]) {
    assert.deepEqual(tools(bad), []);
    assert.equal(await ask(bad, 'Ruby'), undefined);
    const denied = await open(memory, { ...authority, sessionKey: bad.sessionKey, sessionId: bad.sessionId, audience: bad.memoryAudience, sandboxed: bad.sandboxed });
    await assert.rejects(denied.search({ query: 'release' }), /denied/);
    assert.equal(denied.store, undefined);
  }
  assert.deepEqual(register().tools(root), []);
  assert.equal(calls.length, count);
});

test('routing is per private chat, per run and works before any model tool call', async t => {
  const { ask, turn, calls, tools } = routed(t);
  const first = turn('a');
  const search = tools(first)[0];
  assert.match((await ask(first, 'In Rby, what changed?')).prependContext, /Ruby/);
  assert.equal(calls[0].query, 'what changed?');
  await ask(turn('b', 'other'), 'And now?');
  await ask(turn('c'), 'And now?');
  await ask(turn('d'), 'What about Azure?');
  await search.execute('a', { query: 'Azure' });
  assert.deepEqual(calls.map(v => v.project_id), [red, project, red, blue, red]);
  const compare = turn('e');
  const both = await ask(compare, 'Which of the two products is cheaper?');
  for (const name of ['Ruby', 'Azure']) assert.ok(both.prependContext.includes(name));
  await assert.rejects(tools(compare).at(-1).execute('1', { text: 'Unsafe' }), /single project/);
  await ask(turn('f'), 'My personal preference is quiet mornings');
  assert.equal(calls.at(-1).project_id, project);
  await ask(turn('long'), 'x'.repeat(1200) + ' for Azure');
  assert.equal(calls.at(-1).project_id, blue);
  assert.equal(calls.at(-1).query.length, 1000);
  assert.equal(calls.some(v => v.project), false);
});

test('native and MCP writes stay in scope, including indirect calls and detached compaction', async t => {
  const { ask, turn, tools, gate, calls, recall } = routed(t);
  const a = turn('one');
  const message = 'For Ruby, ship on Monday.';
  await ask(a, message);
  await tools(a).at(-1).execute('one', { title: 'Release', text: 'Monday' });
  await assert.rejects(tools(a).at(-1).execute('private', { title: 'Ruby', text: 'My personal preference is quiet mornings' }), /conflicts/);
  const action = { toolName: 'dispatch_action', params: { id: 'mcp:Streamient:Streamient__store_memory', args: { project_id: blue } } };
  assert.equal((await gate(action, a)).block, true);
  for (const toolName of ['Streamient__chat', 'Streamient__read_email', 'Streamient__get_links']) assert.equal((await gate({ toolName, params: {} }, a)).block, true);
  assert.equal(await gate(action, turn('job', 'automation', { trigger: 'cron' })), undefined);
  action.params.args.project_id = red;
  assert.equal((await gate(action, turn('no-scope'))).block, true);
  assert.equal(await gate(action, a), undefined);
  assert.equal((await gate({ toolName: 'Streamient__search_knowledge', params: {} }, a)).block, true);
  assert.equal((await gate({ toolName: 'Streamient__read_memory', params: { id: blue } }, a)).block, true);
  assert.equal(await gate({ toolName: 'Streamient__read_memory', params: { id: red } }, a), undefined);
  await ask(turn('two'), 'In Azure, when is the release?');
  const flush = turn('flush', 'detached', { memoryFlush: { flushId: 'flush' }, resolveUserMessageExcerpt: value => message.includes(value) ? value : undefined });
  const save = tools(flush).at(-1);
  await recall({ currentUserMessage: 'Save', messages: [{ role: 'user', content: 'For Azure, ' + message }] }, { ...flush, trigger: 'memory' });
  await assert.rejects(save.execute('a', { userExcerpt: message, text: 'Monday' }), /original user message/);
  await recall({ currentUserMessage: 'Save', messages: [{ role: 'user', content: message }] }, { ...flush, trigger: 'memory' });
  for (const userExcerpt of [undefined, 'Monday', 'Azure release']) await assert.rejects(save.execute('a', { userExcerpt, text: 'Monday' }), /original user message/);
  await save.execute('b', { userExcerpt: message, text: 'Monday' });
  assert.deepEqual(calls.filter(v => v.project).map(v => [v.project, v.source]), [[red, 'tool'], [red, 'flush']]);
});

test('missing or non-private turn authority cannot create a route and a shared corpus cannot overlap', async t => {
  const { ask, turn, calls, tools } = routed(t, true);
  for (const extra of [{ trigger: 'cron' }, { jobId: 'job' }, { sandboxed: true }, { memoryAudience: { kind: 'conversation', agentId } }, { inputProvenance: { kind: 'inter_session' } }, { toolAuthority: { allows: () => false } }]) {
    assert.equal(await ask(turn('blocked', 'chat', extra), 'Ruby'), undefined);
  }
  await assert.rejects(tools(turn('blocked')).at(-1).execute('deny', { text: 'Monday' }), /verified/);
  assert.equal(calls.length, 0);
  assert.throws(() => register({ routes, sharedProjects: { other: red } }, true), /separate/);
});

test('compaction follows the original project across long stretches of tool calls', async t => {
  const { turn, tools, recall, calls } = routed(t);
  const userExcerpt = 'And ship it on Monday.';
  const messages = [{ role: 'user', content: 'In Ruby, when is the release?' }, ...Array(127).fill({ role: 'toolResult', content: 'Azure' }), { role: 'user', content: userExcerpt }];
  const flush = turn('long', 'detached', { trigger: 'memory', memoryFlush: { flushId: 'long' }, resolveUserMessageExcerpt: () => userExcerpt });
  await recall({ currentUserMessage: 'Save', messages }, flush);
  await tools(flush).at(-1).execute('a', { userExcerpt, text: 'Monday' });
  assert.equal(calls.at(-1).project, red);
});
