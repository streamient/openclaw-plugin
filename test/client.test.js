import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '../client.js';

const project = '111111111111111111111111';
const other = '222222222222222222222222';
const memory = '333333333333333333333333';
const note = '444444444444444444444444';
const url = '555555555555555555555555';
const page = url + '_aHR0cHM6Ly9leGFtcGxlLmNvbS8';
const config = { baseUrl: 'https://streamient.example', token: 'personal-test-token', projectId: project };

function mockHttp(t, handler) {
	return t.mock.method(globalThis, 'fetch', (request, options) => {
		const params = new URL(request);
		assert.equal(params.origin, 'https://streamient.example');
		assert.equal(options.headers.Authorization, 'Token personal-test-token');
		assert.equal(options.redirect, 'error');
		assert.ok(options.signal instanceof AbortSignal);
		return handler(params, options.body === undefined ? undefined : JSON.parse(options.body));
	});
}

const result = (id, fields = {}) => ({ vector_distance: 0.1, document: { source_id: id, project_id: project, title: 'Title', excerpt: 'Preview', ...fields } });

test('memory search sends strict types and verifies index and record scopes', async (t) => {
	const http = mockHttp(t, ({ pathname }, body) => {
		if (pathname.endsWith('/search/mcp')) {
			assert.deepEqual(body, { query: 'runbook', types: ['memory', 'notes'], project_id: project, per_page: 5 });
			return Response.json({ results: {
				memory: { hits: [result(memory), result(memory), result('invalid'), result(url, { project_id: other }), result('666666666666666666666666', { project_id: undefined })] },
				notes: { hits: [result(note)] },
				emails: { hits: [result(memory)] },
			} });
		}
		if (pathname.endsWith('/memories/' + memory)) return Response.json({ memory: { _id: memory, project } });
		if (pathname.endsWith('/notes/' + note)) return Response.json({ note: { _id: note, project: other } });
		assert.fail('Unexpected request');
	});
	const client = createClient(config);
	assert.deepEqual(await client.search('runbook', 5), [{ id: memory, type: 'memory', excerpt: 'Preview', title: 'Title', score: 0.9 }]);
	assert.equal(http.mock.callCount(), 3);
	await assert.rejects(client.search('runbook type:emails', 5, true), /Invalid Streamient type filter/);
	await assert.rejects(client.search('runbook type:urls'), /Invalid Streamient type filter/);
	assert.equal(http.mock.callCount(), 3);
});

test('search verifies only enough ranked hits to fill the result limit', async (t) => {
	const extra = '666666666666666666666666';
	const lower = '777777777777777777777777';
	const failing = '888888888888888888888888';
	const verified = [];
	let unavailable = failing;
	mockHttp(t, ({ pathname }) => {
		if (pathname.endsWith('/search/mcp')) {
			return Response.json({ results: {
				memory: { hits: [result(memory), result(url), result(extra)] },
				notes: { hits: [{ ...result(note), vector_distance: 0 }, result(lower), result(failing)] },
			} });
		}
		const [collection, id] = pathname.split('/').slice(-2);
		verified.push(id);
		if (id === unavailable) return new Response(null, { status: 503 });
		return Response.json({ [collection === 'memories' ? 'memory' : 'note']: { _id: id, project } });
	});
	const client = createClient(config);
	assert.deepEqual((await client.search('runbook', 3)).map(({ id }) => id), [note, memory, url]);
	assert.deepEqual(verified, [note, memory, url]);
	unavailable = note;
	await assert.rejects(client.search('runbook', 3), /HTTP 503/);
});

test('search fills open slots after duplicate, moved and missing hits', async (t) => {
	const moved = '666666666666666666666666';
	const missing = '777777777777777777777777';
	const last = '888888888888888888888888';
	const lower = '999999999999999999999999';
	const verified = [];
	mockHttp(t, ({ pathname }) => {
		if (pathname.endsWith('/search/mcp')) {
			return Response.json({ results: {
				memory: { hits: [result(memory), result(memory), result(moved), result(missing)] },
				notes: { hits: [result(note), result(url), result(last), result(lower)] },
			} });
		}
		const [collection, id] = pathname.split('/').slice(-2);
		verified.push(id);
		if (id === missing) return new Response(null, { status: 404 });
		if (id === lower) return new Response(null, { status: 503 });
		return Response.json({ [collection === 'memories' ? 'memory' : 'note']: { _id: id, project: id === moved ? other : project } });
	});
	assert.deepEqual((await createClient(config).search('runbook', 4)).map(({ id }) => id), [memory, note, url, last]);
	assert.deepEqual(verified, [memory, moved, missing, note, url, last]);
});

test('knowledge search and page reads use the indexed ID and verify the parent project', async (t) => {
	let parentProject = project;
	const http = mockHttp(t, ({ pathname, searchParams }, body) => {
		if (pathname.endsWith('/search/mcp')) {
			assert.deepEqual(body.types, ['urls', 'pages']);
			assert.equal(body.project_id, project);
			return Response.json({ results: { urls: { hits: [result(url)] }, pages: { hits: [result(page, { parent_url_id: url }), result(page, { parent_url_id: memory })] }, notes: { hits: [result(note)] } } });
		}
		assert.equal(searchParams.get('mcp'), 'true');
		if (pathname.endsWith('/urls/' + url)) return Response.json({ url: { _id: url, project: parentProject } });
		assert.equal(pathname, '/api/v1/urls/' + url + '/pages/' + page);
		assert.equal(searchParams.get('limit'), '20000');
		return Response.json({ page: { id: page, parent_url_id: url, title: 'Crawled page', text_content: 'Page text' } });
	});
	const client = createClient(config);
	assert.deepEqual((await client.search('type:urls,pages example', 5, true)).map(({ id, type }) => ({ id, type })), [{ id: url, type: 'url' }, { id: page, type: 'page' }]);
	assert.equal(http.mock.callCount(), 2);
	assert.deepEqual(await client.get('page', page), { id: page, type: 'page', title: 'Crawled page', content: 'Page text' });
	assert.equal(await client.get('page', '../projects'), null);
	assert.equal(await client.get('note', '../projects'), null);
	parentProject = other;
	assert.equal(await client.get('page', page), null);
	assert.equal(http.mock.callCount(), 5);
});

test('links expose only verified neighboring IDs and titles', async (t) => {
	mockHttp(t, ({ pathname }) => {
		if (pathname.endsWith('/links/' + memory)) return Response.json({ links: [
			{ source_type: 'notes', source_id: note, target_type: 'memory', target_id: memory, label: 'private metadata' },
			{ source_type: 'memory', source_id: memory, target_type: 'urls', target_id: url },
			{ source_type: 'memory', source_id: memory, target_type: 'emails', target_id: other },
			{ source_type: 'urls', source_id: memory, target_type: 'notes', target_id: project },
		] });
		if (pathname.endsWith('/memories/' + memory)) return Response.json({ memory: { _id: memory, project } });
		if (pathname.endsWith('/notes/' + note)) return Response.json({ note: { _id: note, project, title: 'Linked note', text_content: 'Private content' } });
		if (pathname.endsWith('/urls/' + url)) return Response.json({ url: { _id: url, project: other, title: 'Off-scope' } });
		assert.fail('Unexpected request');
	});
	assert.deepEqual(await createClient(config).links('memory', memory), [{ id: note, type: 'note', title: 'Linked note' }]);
});

test('writes are keyed and scoped, with a validated compact receipt', async (t) => {
	let key;
	let destination = project;
	const http = mockHttp(t, ({ pathname, search }, body) => {
		assert.equal(pathname + search, '/api/v1/memories/idempotent?mcp=compact');
		const { idempotency_key, ...payload } = body;
		assert.deepEqual(payload, { project, title: 'Deployment notes', content: 'Deployment notes', source: 'openclaw', tags: ['a', 'b'] });
		assert.match(idempotency_key, /^openclaw-[a-f0-9]{64}$/);
		if (key) assert.equal(idempotency_key, key);
		key = idempotency_key;
		return Response.json({ memory: { _id: memory, project: destination, host_id: 'ignored' } });
	});
	const client = createClient(config);
	assert.deepEqual(await client.store({ text: 'Deployment notes', tags: ['b', ' a ', 'a'] }, 'same-call'), { id: memory, type: 'memory' });
	destination = other;
	await assert.rejects(client.store({ text: 'Deployment notes', tags: ['a', 'b'] }, 'same-call'), /Invalid Streamient write receipt/);
	await assert.rejects(client.store({ text: '' }), /Memory text is required/);
	assert.equal(http.mock.callCount(), 2);
});

test('validates connection settings, checks authority and hides upstream errors', async (t) => {
	const http = mockHttp(t, ({ pathname }) => {
		if (pathname === '/api/v1/projects/' + project) return Response.json({ project: { _id: project } });
		return Response.json({ error: config.token }, { status: 403 });
	});
	assert.throws(() => createClient({ ...config, baseUrl: 'http://streamient.example' }), /HTTPS/);
	assert.throws(() => createClient({ ...config, baseUrl: 'https://token@streamient.example' }), /credentials/);
	assert.throws(() => createClient({ ...config, token: 'x\ny' }), /Invalid Streamient personal access token/);
	assert.throws(() => createClient({ ...config, projectId: null }), /Invalid Streamient project ID/);
	assert.doesNotThrow(() => createClient({ ...config, baseUrl: 'http://[::1]:3000' }));
	let allowed = true;
	const client = createClient({ ...config, assertCurrent: () => assert.equal(allowed, true, 'Revoked') });
	assert.equal(await client.health(), true);
	await assert.rejects(client.get('memory', memory), { message: 'Streamient request failed (HTTP 403)' });
	allowed = false;
	await assert.rejects(client.health(), /Revoked/);
	const canceled = AbortSignal.abort(new Error(config.token));
	await assert.rejects(createClient({ ...config, signal: canceled }).health(), { message: 'Streamient request canceled or timed out' });
	assert.equal(http.mock.callCount(), 2);
});
