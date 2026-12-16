const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, plain } = require('./helpers.cjs');
const noDelay = async () => {};
const image = id => ({ all: [{ type: 'photo', url: `https://pbs.twimg.com/media/${id}.jpg`, width: 1200, height: 800 }] });
const item = (id, parent, extra = {}) => ({
	id: String(id), text: `Post ${id}`, author: { name: 'Alice', screen_name: 'alice' }, media: {},
	replying_to: parent ? { screen_name: 'alice', status: String(parent) } : null, ...extra,
});
const bob = { author: { name: 'Bob', screen_name: 'bob' } };
// Like the real service: everything up to the first post, and a limited number after the requested one.
function server(chain, { after = 30, before = Infinity, fail = () => false } = {}) {
	const calls = [];
	return { calls, request: async url => {
		calls.push(url);
		const id = url.split('/').pop();
		if (!url.includes('/2/thread/') || fail(id, calls.length)) return { status: 404, json: { code: 404 } };
		const index = chain.findIndex(p => p.id === id);
		return { status: 200, json: { code: 200, status: chain[index], thread: chain.slice(Math.max(0, index - before), index + after + 1) } };
	} };
}
const chainOf = count => Array.from({ length: count }, (_, i) => item(100 + i, i && 99 + i));
const ids = result => plain(result.posts.map(p => p.id));
const ref = id => ({ screenName: 'alice', statusId: String(id) });

test('a long thread is completed from any of its links, in order and without duplicates', async () => {
	const h = harness(), chain = chainOf(75), expected = chain.map(p => p.id);
	for (const id of [100, 130, 174]) {
		const s = server(chain), result = await h.fetchThreadData(ref(id), s.request, noDelay);
		assert.deepEqual(ids(result), expected); assert.equal(result.incomplete, undefined); assert(s.calls.length <= 4);
	}
	const s = server(chain, { before: 10 }), result = await h.fetchThreadData(ref(150), s.request, noDelay);
	assert.deepEqual(ids(result), expected); assert.equal(result.incomplete, undefined);
});

test('a standalone post needs one request', async () => {
	const h = harness(), s = server([item(5)]);
	const result = await h.fetchThreadData(ref(5), s.request, noDelay);
	assert.deepEqual(ids(result), ['5']); assert.equal(s.calls.length, 1); assert.equal(result.incomplete, undefined);
});

test('posts by other people are excluded', async () => {
	const h = harness();
	const chain = [item(1, 0, bob), item(2, 1, { replying_to: { screen_name: 'bob', status: '1' } }), item(3, 2), item(4, 3, bob), item(5, 4)];
	const result = await h.fetchThreadData(ref(2), server(chain).request, noDelay);
	assert.deepEqual(ids(result), ['2', '3']); assert.equal(result.incomplete, undefined);
});

test('missing parts are reported and retrieved posts are kept', async () => {
	const h = harness();
	let result = await h.fetchThreadData(ref(100), server(chainOf(50), { fail: (_id, call) => call > 1 }).request, noDelay);
	assert.equal(result.posts.length, 31); assert.match(result.incomplete, /404/);
	result = await h.fetchThreadData(ref(105), server(chainOf(10).slice(3)).request, noDelay);
	assert.equal(result.posts.length, 7); assert.match(result.incomplete, /earlier/);
	result = await h.fetchThreadData(ref(1), server([item(1), { id: '2' }, item(3, 2)]).request, noDelay);
	assert.deepEqual(ids(result), ['1']); assert.match(result.incomplete, /unavailable/);
	result = await h.fetchThreadData(ref(100), server(chainOf(100), { after: 1 }).request, noDelay);
	assert.equal(result.posts.length, 21); assert.match(result.incomplete, /too long/);
});

test('vxTwitter fallback walks back through the author\'s own posts only', async () => {
	const h = harness();
	const vx = { 3: ['alice', '2'], 2: ['alice', '1'], 1: ['bob', '9'] };
	const request = async url => {
		if (url.includes('fxtwitter')) return { status: 404, json: {} };
		const id = url.split('/').pop(); if (!vx[id]) throw Error('must not be requested');
		return { status: 200, json: { tweetID: id, text: `Post ${id}`, user_name: 'Alice', user_screen_name: 'alice', replyingTo: vx[id][0], replyingToID: vx[id][1] } };
	};
	const result = await h.fetchThreadData(ref(3), request, noDelay);
	assert.deepEqual(ids(result), ['1', '2', '3']); assert.match(result.incomplete, /up to the given link/);
	await assert.rejects(h.fetchThreadData(ref(3), async () => ({ status: 404, json: {} }), noDelay), /404/);
});

function setup(chain) {
	const h = harness(), plugin = new h.Plugin(); plugin.settings.copyPathToClipboard = false;
	const s = server(chain), media = [];
	h.setRequest(async ({ url }) => {
		if (url.includes('pbs.twimg.com')) { media.push(url); return { status: 200, headers: { 'Content-Type': 'image/jpeg' }, arrayBuffer: new ArrayBuffer(4) }; }
		if (url.includes('/status/')) { const id = url.split('/').pop(); return { status: 200, json: { tweet: chain.find(p => p.id === id) } }; }
		return s.request(url);
	});
	return { h, plugin, media, notes: () => h.vault.getMarkdownFiles(), clip: (id, whole) => plugin.clipPost(`https://x.com/alice/status/${id}`, false, '#manual', whole) };
}
const photos = () => [item(1, 0, { text: 'First #one', media: image('a') }), item(2, 1, { text: 'Second #two *bold*', media: image('b') }), item(3, 2, { text: 'Third' })];

test('a thread becomes one note with media next to its post and every ID in the properties', async () => {
	const { h, media, notes, clip } = setup(photos());
	await clip(2, true);
	assert.equal(notes().length, 1); const file = notes()[0], text = file.content;
	assert.equal(file.name, 'Alice - First one (1).md');
	const order = ['# Thread by Alice', 'post_1_image_1.jpg', 'First \\#one', '**[2/3](<https://x.com/alice/status/2>)**', 'post_2_image_1.jpg', 'Second \\#two \\*bold\\*', '**[3/3](<https://x.com/alice/status/3>)**', 'Third', '**Author:**'].map(part => text.indexOf(part));
	assert(order.every((at, i) => at > (i ? order[i - 1] : 0)), order.join());
	const meta = h.frontmatter(text);
	assert.deepEqual(plain(meta.thread_post_ids), ['1', '2', '3']); assert.equal(meta.post_url, 'https://x.com/alice/status/1'); assert.equal(meta.thread_incomplete, undefined);
	assert.deepEqual(plain(meta.tags), ['manual', 'one', 'two']); assert.equal(media.length, 2);
	assert(h.notices.some(n => n.includes('Thread saved (3 posts)')));
});

test('a saved thread is recognized from any of its posts; a single saved post does not block the thread', async () => {
	const { h, media, notes, clip } = setup(photos());
	await clip(1, false); assert.equal(notes().length, 1); assert.equal(h.frontmatter(notes()[0].content).thread_post_ids, undefined);
	await clip(3, true); assert.equal(notes().length, 2);
	const count = media.length;
	await clip(1, true); await clip(2, true); await clip(3, false);
	assert.equal(notes().length, 2); assert.equal(media.length, count);
	assert.equal(h.notices.filter(n => n.includes('already saved')).length, 3);
});

test('a standalone post saved as a thread is an ordinary note', async () => {
	const a = setup([item(7, 0, { text: 'Alone' })]), b = setup([item(7, 0, { text: 'Alone' })]);
	await a.clip(7, true); await b.clip(7, false);
	const clean = text => text.replace(/date_saved.*|\*\*Saved.*/g, '');
	assert.equal(clean(a.notes()[0].content), clean(b.notes()[0].content));
});

test('templates without post text still keep the rest of the thread', async () => {
	const { h, plugin, notes, clip } = setup(photos());
	plugin.settings = h.normalizeSettings({ templateMode: 'custom', noteTemplate: '# [title]\n\n[images]' });
	await clip(1, true);
	const text = notes()[0].content; assert(text.includes('post_1_image_1.jpg')); assert(text.includes('post_2_image_1.jpg')); assert(text.includes('Third'));
});

test('a failed thread note removes the media of every post', async () => {
	const { h, notes, clip } = setup(photos()); h.vault.failNote = true;
	await assert.rejects(clip(1, true), /disk full/); assert.equal(notes().length, 0); assert.equal(h.files.size, 1);
	h.vault.failNote = false; await clip(1, true); assert.equal(notes().length, 1);
});

test('the dialog saves single posts unless the whole thread is requested', async () => {
	const h = harness(), calls = [];
	for (const whole of [false, true]) {
		h.widgets.length = 0; new h.ClipPostModal(h.app, async (...args) => { calls.push(args[3]); });
		await h.widgets.find(w => w.kind === 'text' && !w.setting).input('https://x.com/a/status/1');
		if (whole) await h.widgets.find(w => w.setting === 'Save whole thread').input(true);
		await h.widgets.find(w => w.label === 'Clip post').click();
	}
	assert.deepEqual(calls, [false, true]);
});
