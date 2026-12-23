import { createHash, randomUUID } from 'node:crypto';

const COLLECTIONS = { memory: 'memories', note: 'notes', url: 'urls' };
const SEARCH_TYPES = { memory: 'memory', notes: 'note', urls: 'url', pages: 'page' };
const PAGE_SIZE = 20000;
const LINE_WINDOW = 10;
const MAX_LINE_PAGES = LINE_WINDOW + 1;
const MAX_READ_REQUESTS = 60; // Leave half of Streamient's default per-minute quota for other calls.
const readWindow = offset => '?mcp=true&offset=' + offset + '&limit=' + PAGE_SIZE;
// Only positions survive a provider lease. Every read still checks live project access.
const lineCursors = new Map();
const LINK_LIMIT = 50;

function objectId(value) {
	return typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value) ? value.toLowerCase() : null;
}

function pageParent(value) {
	return typeof value === 'string' && value.length <= 4096 && /^[a-f0-9]{24}_[A-Za-z0-9_-]+$/.test(value) ? value.slice(0, 24) : null;
}

function apiBase(value) {
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error('Invalid Streamient base URL');
	}
	const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
	if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || /[?#]/.test(url.href)) {
		throw new Error('Use a Streamient HTTPS base URL or an HTTP loopback URL without credentials, query, or fragment');
	}
	return url.origin + url.pathname.replace(/\/+$/, '') + '/api/v1';
}

function text(value) {
	return typeof value === 'string' ? value : '';
}

function searchCollections(query, knowledge) {
	const types = knowledge ? Object.keys(SEARCH_TYPES) : ['memory', 'notes'];
	// Match Streamient's inline filters without interpreting type text inside a quoted tag.
	const stripped = query.replace(/(?:^|\s)tag:(?:"[^"\n]+"|'[^'\n]+'|[^\s"']+)/gi, ' ');
	const aliases = { note: 'notes', memories: 'memory', url: 'urls' };
	const inline = [...stripped.matchAll(/(?:^|\s)type:([^\s]*)/gi)].flatMap(([, value]) => value.toLowerCase().split(','))
		.map((value) => Object.hasOwn(aliases, value) ? aliases[value] : value);
	if (inline.some((value) => !types.includes(value))) throw new Error('Invalid Streamient type filter for this search');
	return inline.length ? [...new Set(inline)] : types;
}

function searchScore(hit, index) {
	if (Number.isFinite(hit.vector_distance)) return Math.max(0, Math.min(1, 1 - hit.vector_distance));
	return 1 / (index + 2);
}

export function createClient({ baseUrl, token, projectId, signal, assertCurrent = () => {} }) {
	const base = apiBase(baseUrl);
	const project = objectId(projectId);
	if (!project) throw new Error('Invalid Streamient project ID');
	if (typeof token !== 'string' || !/^[!-~]+$/.test(token)) throw new Error('Invalid Streamient personal access token');

	const headers = { Authorization: 'Token ' + token, 'Content-Type': 'application/json', Accept: 'application/json', 'X-MCP-Client': 'OpenClaw' };
	const operationSignal = () => AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]);
	const inProject = (id) => objectId(id) === project;

	async function request(path, active, body, allowMissing = false) {
		assertCurrent();
		if (active.aborted) throw new Error('Streamient request canceled or timed out');
		let response;
		try {
			response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: active });
		} catch {
			throw new Error(active.aborted ? 'Streamient request canceled or timed out' : 'Streamient request failed');
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			if (response.status === 404 && allowMissing) return null;
			throw new Error(`Streamient request failed (HTTP ${response.status})`);
		}
		let data;
		try {
			data = await response.json();
		} catch {
			throw new Error(active.aborted ? 'Streamient request canceled or timed out' : 'Invalid Streamient response');
		}
		if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid Streamient response');
		assertCurrent();
		return data;
	}

	async function readRecord(type, id, active, metadataOnly = false, offset = 0) {
		if (!Object.hasOwn(COLLECTIONS, type)) return null;
		id = objectId(id);
		if (!id) return null;
		const collection = COLLECTIONS[type];
		const window = metadataOnly ? '?mcp=true&offset=0&limit=1' : readWindow(offset);
		const data = await request('/' + collection + '/' + id + window, active, undefined, true);
		const record = data?.[type];
		return objectId(record?._id) === id && inProject(record?.project) ? record : null;
	}

	return {
		async health() {
			const data = await request('/projects/' + project + '?mcp=true', operationSignal());
			if (!inProject(data?.project?._id)) throw new Error('Streamient project is unavailable');
			return true;
		},

		async search(query, limit = 10, knowledge = false) {
			if (typeof query !== 'string' || !query.trim()) return [];
			if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Streamient search limit must be 1–100');
			const active = operationSignal();
			const types = searchCollections(query, knowledge);
			const { results } = await request('/search/mcp', active, { query, types, project_id: project, per_page: limit });
			if (!results || typeof results !== 'object' || Array.isArray(results)) throw new Error('Invalid Streamient search response');

			const candidates = types.flatMap((key) => {
				const type = SEARCH_TYPES[key];
				const hits = results[key]?.hits;
				if (!Array.isArray(hits)) return [];
				return hits.slice(0, limit).flatMap((hit, index) => {
					const doc = hit?.document;
					const rawId = doc?.source_id || doc?.id;
					const parent = type === 'page' ? pageParent(rawId) : null;
					const id = type === 'page' ? (parent && parent === objectId(doc.parent_url_id) ? rawId : null) : objectId(rawId);
					return id && inProject(doc?.project_id) ? [{ id, type, title: text(doc.title) || text(doc.url), excerpt: text(doc.excerpt), score: searchScore(hit, index), ...(Number.isSafeInteger(doc.match_offset) && doc.match_offset >= 0 && { offset: doc.match_offset }) }] : [];
				});
			}).sort((left, right) => right.score - left.score);

			const verified = [];
			const checks = new Map();
			const seen = new Set();
			for (let i = 0; i < candidates.length && verified.length < limit;) {
				const end = i + Math.min(8, limit - verified.length);
				const batch = await Promise.all(candidates.slice(i, end).map(async (hit) => {
					const key = hit.type + ':' + hit.id;
					if (seen.has(key)) return null;
					seen.add(key);
					const [type, id] = hit.type === 'page' ? ['url', pageParent(hit.id)] : [hit.type, hit.id];
					const recordKey = type + ':' + id;
					if (!checks.has(recordKey)) checks.set(recordKey, readRecord(type, id, active, true));
					return await checks.get(recordKey) ? hit : null;
				}));
				verified.push(...batch.filter(Boolean));
				i = end;
			}
			return verified;
		},

		async readLines(type, id, from = 1, count = 20000) {
			const active = operationSignal();
			const key = line => JSON.stringify([base, project, type, id, line]);
			const cursor = lineCursors.get(key(from));
			let offset = cursor?.offset ?? 0;
			const rows = [];
			let skip = offset ? 0 : from - 1;
			let lineStart = offset, partial = '', pages = 0, updatedAt;
			const limitError = reason => new Error(`${reason}. Open the source in Streamient or use streamient_get for this project with type ${type}, id ${id}, offset ${lineStart}.`);
			for (let requests = 1; ; requests++) {
				const record = await readRecord(type, id, active, false, offset);
				if (!record) return null;
				if (requests === 1 && cursor && record.updatedAt !== cursor.updatedAt) {
					lineCursors.delete(key(from));
					offset = lineStart = 0;
					skip = from - 1;
					continue;
				}
				if (requests === 1 || offset === 0) updatedAt = record.updatedAt;
				else if (record.updatedAt !== updatedAt) throw new Error('Streamient record changed during the read. Retry.');
				const chunk = text(record.text_content);
				const size = Array.from(chunk).length;
				if (size > PAGE_SIZE || (record.has_more && (!size || record.next_offset !== offset + size))) throw new Error('Invalid Streamient text window');
				const parts = chunk.split('\n');
				const tail = record.has_more ? parts.pop() : '';
				const start = Math.min(skip, parts.length);
				skip -= start;
				if (start) {
					lineStart = offset + Array.from(parts.slice(0, start).join('\n')).length + 1;
					pages = 0;
				} else pages++;
				if (start < parts.length) {
					parts[start] = partial + parts[start];
					partial = '';
				}
				if (pages >= MAX_LINE_PAGES) {
					// A direct seek can see past the same window that ends a resumed read.
					const newline = record.has_more || start + 1 < parts.length ? 1 : 0;
					if (start === parts.length || Array.from(parts[start]).length + newline > MAX_LINE_PAGES * PAGE_SIZE) throw limitError('Line too long');
				}
				const end = start + count - rows.length;
				rows.push(...parts.slice(start, end));
				if (!record.has_more && end >= parts.length) return { text: rows.join('\n'), from, lines: rows.length };
				if (rows.length === count || (rows.length && (pages >= LINE_WINDOW || requests >= MAX_READ_REQUESTS))) break;
				if (requests >= MAX_READ_REQUESTS) throw limitError('Line too far ahead');
				if (!skip) partial += tail;
				offset = record.next_offset;
			}
			const result = rows.join('\n');
			const nextFrom = from + rows.length;
			if (typeof updatedAt === 'string' && updatedAt) {
				const nextKey = key(nextFrom);
				lineCursors.delete(nextKey);
				if (lineCursors.size >= 64) lineCursors.delete(lineCursors.keys().next().value);
				lineCursors.set(nextKey, { updatedAt, offset: lineStart + Array.from(result).length + 1 });
			}
			return { text: result, from, lines: rows.length, truncated: true, nextFrom };
		},

		async get(type, id, offset = 0) {
			if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid Streamient offset');
			const active = operationSignal();
			let record;
			if (type === 'page') {
				const parent = pageParent(id);
				if (!parent || !await readRecord('url', parent, active, true)) return null;
				const data = await request('/urls/' + parent + '/pages/' + id + readWindow(offset), active, undefined, true);
				record = data?.page;
				if (record?.id !== id || objectId(record?.parent_url_id) !== parent || (record.project_id !== undefined && !inProject(record.project_id))) return null;
			} else {
				record = await readRecord(type, id, active, false, offset);
				if (!record) return null;
			}
			return { id: type === 'page' ? record.id : objectId(record._id), type, title: text(record.title) || text(record.url), content: text(record.text_content) || (offset ? '' : text(record.description) || text(record.url)),
				...(record.has_more && Number.isSafeInteger(record.next_offset) && record.next_offset > offset && { nextOffset: record.next_offset }) };
		},

		async store({ text: content, title, tags = [], origin = 'openclaw' }, operation = randomUUID()) {
			if (typeof content !== 'string' || !content.trim()) throw new Error('Memory text is required');
			if (title !== undefined && typeof title !== 'string') throw new Error('Invalid memory title');
			if (typeof origin !== 'string' || !origin.trim()) throw new Error('Invalid memory source');
			if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string' || !tag.trim() || tag.trim().length > 200)) throw new Error('Invalid memory tags');
			const normalizedTags = [...new Set(tags.map((tag) => tag.trim()))].sort();
			if (normalizedTags.length > 30) throw new Error('Use at most 30 memory tags');
			const payload = { project, title: title?.trim() || Array.from(content.trim().split(/\r?\n/, 1)[0]).slice(0, 100).join(''), content, tags: normalizedTags, source: origin.trim() };
			const idempotency_key = 'openclaw-' + createHash('sha256').update(JSON.stringify([operation, payload])).digest('hex');
			const { memory } = await request('/memories/idempotent?mcp=compact', operationSignal(), { ...payload, idempotency_key });
			const id = objectId(memory?._id);
			if (!id || !inProject(memory?.project)) throw new Error('Invalid Streamient write receipt');
			return { id, type: 'memory' };
		},

		async links(type, id) {
			id = objectId(id);
			if (!id || !Object.hasOwn(COLLECTIONS, type)) return [];
			const active = operationSignal();
			if (!await readRecord(type, id, active, true)) return [];
			const data = await request('/links/' + id + '?mcp=true&limit=' + LINK_LIMIT, active, undefined, true);
			if (data === null) return [];
			if (!Array.isArray(data?.links)) throw new Error('Invalid Streamient links response');
			const endpoints = new Map();
			for (const link of data.links.slice(0, LINK_LIMIT)) {
				for (const [start, end] of [['source', 'target'], ['target', 'source']]) {
					if (objectId(link?.[start + '_id']) !== id || SEARCH_TYPES[link[start + '_type']] !== type) continue;
					const neighborId = objectId(link[end + '_id']);
					const neighborType = SEARCH_TYPES[link[end + '_type']];
					if (neighborId && neighborId !== id && Object.hasOwn(COLLECTIONS, neighborType)) endpoints.set(neighborType + ':' + neighborId, [neighborType, neighborId]);
				}
			}
			const neighbors = [];
			const pairs = [...endpoints.values()];
			for (let i = 0; i < pairs.length; i += 8) {
				const batch = await Promise.all(pairs.slice(i, i + 8).map(async ([type, id]) => {
					const record = await readRecord(type, id, active, true);
					return record ? { id, type, title: text(record.title) || text(record.url) } : null;
				}));
				neighbors.push(...batch.filter(Boolean));
			}
			return neighbors;
		},
	};
}
