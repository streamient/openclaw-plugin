import assert from 'node:assert/strict';
import test from 'node:test';
import { createRouter } from '../routing.js';

const mail = '111111111111111111111111';
const assets = '222222222222222222222222';
const knowledge = '333333333333333333333333';
const routes = [
  { name: 'Helpmonks', projectId: mail, aliases: ['Mail + Teams'] },
  { name: 'Razuna', projectId: assets, aliases: ['R.Z'] },
  { name: 'Streamient', projectId: knowledge }
];
const route = createRouter(routes);

test('prefers explicit focus and strips the routing prefix from the search query', () => {
  assert.deepEqual(route('In HELPmonks, how do mailboxes contribute to Streamient?', [knowledge]), {
    projects: [mail], query: 'how do mailboxes contribute to Streamient?', explicit: true, personal: false
  });
  assert.deepEqual(route('Regarding Razuna: `asset_status` details', [mail]), {
    projects: [assets], query: '`asset_status` details', explicit: true, personal: false
  });
  assert.deepEqual(route('Switch to Razuna. What is the upload limit?', [mail]), {
    projects: [assets], query: 'What is the upload limit?', explicit: true, personal: false
  });
});

test('selects both projects for comparative and multi-product questions', () => {
  for (const message of ['Compare Helpmonks and Razuna', 'In Razuna and Helpmonks, which roles can invite a user?', 'How do R.Z and Mail + Teams handle login?']) {
    assert.deepEqual(new Set(route(message).projects), new Set([mail, assets]), message);
  }
  assert.deepEqual(route('Razuna vs Helpmonks vs Razuna').projects, [assets, mail]);
});

test('matches literal whole terms and ignores quoted examples, code and URLs', () => {
  for (const message of [
    'HelpmonksBeta, x_helpmonks and AR.Z',
    'Mail + Teamspace and RxZ',
    'The sample is "Helpmonks" and “Razuna”.',
    "The sample is 'Helpmonks', isn’t it?",
    '`Helpmonks`\n```js\nRazuna\n```',
    'https://helpmonks.example/Razuna and www.helpmonks.example',
    '> Helpmonks\nQuoted text'
  ]) {
    assert.deepEqual(route(message).projects, [], message);
  }
  assert.deepEqual(route("Don't forget Helpmonks' archive policy").projects, [mail]);
  assert.deepEqual(route('What can r.z do?').projects, [assets]);
  assert.deepEqual(route('“Helpmonks” appears in a Razuna example.').projects, [assets]);
});

test('retains related follow-ups and drops product scope for personal or fresh topics', () => {
  assert.deepEqual(route('What about permissions?', [mail, assets]).projects, [mail, assets]);
  assert.deepEqual(route('Compare both products', [mail, assets]).projects, [mail, assets]);
  for (const message of [
    'Which two ways did we test that Companion package?',
    'What else did we decide about the same mailbox integration?',
    'And which two ways did we test that Companion package?'
  ]) assert.deepEqual(route(message, [mail]).projects, [mail], message);
  assert.deepEqual(route('In Helpmonks, I like the archived mailbox view.').projects, [mail]);
  assert.deepEqual(route('Remember my personal preference for Helpmonks notifications.', [mail]).projects, []);
  assert.deepEqual(route('Can it handle large files?', [assets]).projects, [assets]);
  assert.deepEqual(route('What is sourdough hydration?', [mail]).projects, []);
  assert.deepEqual(route('New topic: what about the train?', [mail]), {
    projects: [], query: 'what about the train?', explicit: true, personal: true
  });
  assert.deepEqual(route('I prefer an aisle seat.', [mail]), {
    projects: [], query: 'I prefer an aisle seat.', explicit: true, personal: true
  });
  assert.deepEqual(route('Back to personal. What about the booking?', [mail]).projects, []);
  assert.deepEqual(route('What about permissions?', ['unknown']).projects, []);
});

test('resolution confirmations keep the active issue in its project', () => {
  for (const message of ['That fixed it!', 'That worked.', 'I solved it by clearing the cache.', 'It works now.', 'That solved the problem.', 'Fixed, thanks.']) {
    assert.deepEqual(route(message, [mail]).projects, [mail], message);
    assert.deepEqual(route(message).projects, []);
  }
  assert.deepEqual(route('That worked for Razuna.', [mail]).projects, [assets]);
  assert.deepEqual(route('New topic: that worked.', [mail]).projects, []);
  assert.deepEqual(route('Fixed costs for next year?', [mail]).projects, []);
  assert.deepEqual(route('That fixed it.', [mail, assets]).projects, [mail, assets]);
});

test('rejects invalid and ambiguous route configuration', () => {
  assert.throws(() => createRouter(null), /array/);
  assert.throws(() => createRouter([{ name: 'Helpmonks', projectId: 'invalid' }]), /project ID/);
  assert.throws(() => createRouter([...routes, { name: 'Other', projectId: mail }]), /project ID/);
  assert.throws(() => createRouter([{ name: 'Helpmonks', projectId: mail, aliases: 'hm' }]), /aliases/);
  assert.throws(() => createRouter([{ name: '', projectId: mail }]), /name or alias/);
  assert.throws(() => createRouter([routes[0], { name: 'Other', projectId: assets, aliases: ['helpmonks'] }]), /name or alias/);
  assert.deepEqual(createRouter([])('Anything').projects, []);
});
