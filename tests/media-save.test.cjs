const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, plain, post, note } = require('./helpers.cjs');
const sourceMedia = [
	{ kind: 'image', sourceUrl: 'https://pbs.twimg.com/media/a.jpg', index: 1 },
	{ kind: 'video', sourceUrl: 'https://video.twimg.com/a.mp4', index: 2 },
];
const response = type => ({ status: 200, headers: { 'Content-Type': type }, arrayBuffer: new ArrayBuffer(4) });

for (const images of [true, false]) for (const videos of [true, false]) for (const mode of ['omit', 'links', 'remote']) {
	test(`media policy images=${images} videos=${videos} mode=${mode}`, async () => {
		const h = harness(), plugin = new h.Plugin();
		const settings = h.normalizeSettings({ downloadImages: images, downloadVideos: videos, skippedMediaMode: mode });
		const calls = [], folders = [];
		const result = await h.downloadMedia(post({ media: sourceMedia }), settings, h.vault, path => plugin.ensureFolderExists(path, folders), async url => { calls.push(url); return response(url.includes('.mp4') ? 'video/mp4' : 'image/jpeg'); });
		assert.equal(calls.length, Number(images) + Number(videos));
		assert.equal(result.createdFiles.length, calls.length);
		assert.equal(folders.length, calls.length ? 2 : 0);
		const output = h.renderNote(note(post({ media: sourceMedia }), { media: result.items }), settings);
		assert.equal(output.includes('![[X_Posts/attachments/post_'), images || videos);
		if (!images) { assert.equal(output.includes('https://pbs.twimg.com'), mode !== 'omit'); assert.equal(output.includes('![Image'), mode === 'remote'); }
		if (!videos) { assert.equal(output.includes('https://video.twimg.com'), mode !== 'omit'); assert(!output.includes('![Video')); }
		for (const item of result.items) if (item.status === 'skipped') assert.equal(item.localPath, undefined);
	});
}

test('HTML, empty media and untrusted URLs never create an attachments directory', async () => {
	for (const kind of ['html', 'empty', 'host']) {
		const h = harness(), plugin = new h.Plugin(), folders = [];
		let calls = 0;
		const media = [{ ...sourceMedia[0], sourceUrl: kind === 'host' ? 'https://evil.test/a.jpg' : sourceMedia[0].sourceUrl }];
		const result = await h.downloadMedia(post({ media }), h.normalizeSettings(), h.vault, path => plugin.ensureFolderExists(path, folders), async () => { calls++; return kind === 'html' ? response('text/html') : { ...response('image/jpeg'), arrayBuffer: new ArrayBuffer(0) }; });
		assert.equal(result.items[0].status, 'failed'); assert.equal(result.createdFiles.length, 0); assert.equal(folders.length, 0);
		if (kind === 'host') assert.equal(calls, 0);
	}
});

function api(h, payload) {
	h.setRequest(async ({ url }) => {
		if (url.includes('api.fxtwitter')) return { status: 200, json: { tweet: { id: payload.id, text: payload.text, author: { name: payload.authorName, screen_name: payload.authorScreenName }, media: { all: payload.media.map(item => ({ type: item.kind === 'image' ? 'photo' : 'video', url: item.sourceUrl })) } } } };
		return response(url.includes('.mp4') ? 'video/mp4' : 'image/jpeg');
	});
}
function notes(h) { return h.vault.getMarkdownFiles(); }

test('different posts sharing the same author and preview never overwrite; repeated saves keep edits', async () => {
	const h = harness(), plugin = new h.Plugin(); plugin.settings.copyPathToClipboard = false;
	const first = post({ text: 'abcdefghijklmnopqrst first', media: sourceMedia }); api(h, first);
	await plugin.clipPost(first.url, false, '#one');
	const file = notes(h)[0]; file.content += '\nMY EDIT';
	const binaries = h.operations.filter(op => op[0] === 'binary').length;
	await plugin.clipPost(first.url, false, '#two');
	assert(file.content.endsWith('MY EDIT')); assert.equal(notes(h).length, 1); assert.equal(h.operations.filter(op => op[0] === 'binary').length, binaries);
	const second = post({ id: '999', url: 'https://x.com/alice/status/999', text: 'abcdefghijklmnopqrst second' }); api(h, second);
	await plugin.clipPost(second.url, false, '');
	assert.equal(notes(h).length, 2); assert(file.content.endsWith('MY EDIT'));
});

test('legacy notes are found by canonical ID without downloads or replacement', async () => {
	const h = harness(), plugin = new h.Plugin();
	await plugin.ensureFolderExists('X_Posts', []);
	const old = await h.vault.create('X_Posts/Old custom filename.md', '---\npost_url: "https://twitter.com/alice/status/123456789"\n---\nMy content');
	api(h, post({ media: sourceMedia }));
	await plugin.clipPost(post().url, false, '');
	assert.equal(notes(h).length, 1); assert(old.content.endsWith('My content')); assert(!h.operations.some(op => op[0] === 'binary'));
});

test('root folder saving, empty tag history and post-processing failures remain successful', async () => {
	const h = harness(), plugin = new h.Plugin();
	plugin.settings.postsFolder = ''; plugin.settings.lastManualTags = ['old'];
	h.clipboard.writeText = async () => { throw Error('denied'); }; h.app.failOpen = true; plugin.failSettings = true;
	api(h, post({ text: 'No hashtag' }));
	await plugin.clipPost(post().url, true, '');
	assert.equal(notes(h).length, 1); assert.equal(notes(h)[0].parent.path, '/'); assert.deepEqual(plain(plugin.settings.lastManualTags), []);
	assert(h.notices.some(n => n.includes('could not be copied'))); assert(h.notices.some(n => n.includes('could not be opened'))); assert(h.notices.some(n => n.includes('history could not')));
});

test('fully disabled media saves a note without media requests, binaries or attachments', async () => {
	const h = harness(), plugin = new h.Plugin();
	plugin.settings = h.normalizeSettings({ downloadImages: false, downloadVideos: false });
	let mediaCalls = 0;
	h.setRequest(async ({ url }) => { if (!url.includes('api.fxtwitter')) { mediaCalls++; throw Error('should not download'); } return { status: 200, json: { tweet: { text: 'hello', media: { photos: [{ url: sourceMedia[0].sourceUrl }], videos: [{ url: sourceMedia[1].sourceUrl }] } } } }; });
	await plugin.clipPost(post().url, false, '#tag');
	assert.equal(mediaCalls, 0); assert.equal(notes(h).length, 1); assert(!h.files.has('X_Posts/attachments')); assert(!notes(h)[0].content.includes('![['));
});

test('failed note writes clean up only newly created media and folders', async () => {
	const h = harness(), plugin = new h.Plugin();
	await plugin.ensureFolderExists('X_Posts/attachments', []);
	const existing = await h.vault.createBinary('X_Posts/attachments/keep.jpg', new ArrayBuffer(1));
	api(h, post({ media: sourceMedia })); h.vault.failNote = true;
	await assert.rejects(plugin.clipPost(post().url, false, ''), /disk full/);
	assert.equal(h.files.get(existing.path), existing); assert.equal(h.files.size, 4); assert.equal(notes(h).length, 0);
	h.vault.failNote = false; await plugin.clipPost(post().url, false, ''); assert.equal(notes(h).length, 1);
});

test('all failed binary writes leave text note and remove newly created empty attachments', async () => {
	const h = harness(), plugin = new h.Plugin(); api(h, post({ media: sourceMedia })); h.vault.failBinary = true;
	await plugin.clipPost(post().url, false, '');
	assert.equal(notes(h).length, 1); assert(!h.files.has('X_Posts/attachments')); assert(!notes(h)[0].content.includes('![[')); assert(notes(h)[0].content.includes('download failed'));
});

test('a file occupying the posts folder fails before media requests', async () => {
	const h = harness(), plugin = new h.Plugin(); const blocker = h.insert(new h.TFile('X_Posts', 'do not delete'));
	api(h, post({ media: sourceMedia }));
	await assert.rejects(plugin.clipPost(post().url, false, ''), /file already occupies/);
	assert.equal(h.files.get('X_Posts'), blocker); assert(!h.operations.some(op => op[0] === 'binary'));
});

test('invalid saved templates fall back without overwriting their source', async () => {
	const h = harness(), plugin = new h.Plugin();
	plugin.settings = h.normalizeSettings({ templateMode: 'custom', noteTemplate: '{{unknown}}' }); api(h, post());
	await plugin.clipPost(post().url, false, '');
	assert.equal(plugin.settings.noteTemplate, '{{unknown}}'); assert(notes(h)[0].content.includes('Original Tweet')); assert(h.notices.some(n => n.includes('using the default')));
});

test('a settings snapshot keeps media policy stable while the request is pending', async () => {
	const h = harness(), plugin = new h.Plugin(); plugin.settings.downloadImages = false;
	let release; const pending = new Promise(resolve => { release = resolve; }); let calls = 0;
	h.setRequest(async () => { calls++; await pending; return { status: 200, json: { tweet: { text: 'hello', media: { photos: [{ url: sourceMedia[0].sourceUrl }] } } } }; });
	const save = plugin.clipPost(post().url, false, '');
	await assert.rejects(plugin.clipPost(post().url, false, ''), /already/);
	plugin.settings.downloadImages = true; release(); await save;
	assert.equal(calls, 1); assert(!h.files.has('X_Posts/attachments'));
});

test('existing media filenames are never overwritten', async () => {
	const h = harness(), plugin = new h.Plugin(); await plugin.ensureFolderExists('X_Posts/attachments', []);
	const old = await h.vault.createBinary('X_Posts/attachments/post_123456789_image_1.jpg', new ArrayBuffer(99));
	api(h, post({ media: [sourceMedia[0]] })); await plugin.clipPost(post().url, false, '');
	assert.equal(old.content.byteLength, 99); assert.equal(h.files.get(old.path), old);
	assert(notes(h)[0].content.includes('post_123456789_image_1_1.jpg'));
});

test('rollback removes newly created folders but keeps newly referenced attachments', async () => {
	const h = harness(), plugin = new h.Plugin(); api(h, post({ media: sourceMedia })); h.vault.failNote = true;
	await assert.rejects(plugin.clipPost(post().url, false, ''), /disk full/); assert.equal(h.files.size, 1);
	const create = h.vault.create;
	h.vault.create = async (...args) => {
		const binary = [...h.files.values()].find(file => file instanceof h.TFile && file.extension === 'jpg');
		h.app.metadataCache.resolvedLinks = { 'other.md': { [binary.path]: 1 } };
		return create(...args);
	};
	await assert.rejects(plugin.clipPost(post().url, false, ''), /disk full/);
	assert([...h.files.values()].some(file => file instanceof h.TFile && file.extension === 'jpg'));
	assert(![...h.files.values()].some(file => file instanceof h.TFile && file.extension === 'mp4'));
});

test('special MIME names cannot use inherited object properties as extensions', async () => {
	const h = harness(), plugin = new h.Plugin(), folders = [];
	const result = await h.downloadMedia(post({ media: [sourceMedia[0]] }), h.normalizeSettings(), h.vault, path => plugin.ensureFolderExists(path, folders), async () => response('__proto__'));
	assert.equal(result.items[0].status, 'failed'); assert.equal(folders.length, 0);
});

test('rollback honors trash preferences without permanently deleting files', async () => {
	const h = harness(), plugin = new h.Plugin(); api(h, post({ media: sourceMedia }));
	h.vault.failNote = true;
	await assert.rejects(plugin.clipPost(post().url, false, ''), /disk full/);
	assert.equal(h.operations.filter(operation => operation[0] === 'trash').length, 4);
	assert(!h.operations.some(operation => operation[0] === 'delete')); assert.equal(h.files.size, 1);
});

test('failed trash cleanup retains files and reports a warning without a permanent-delete fallback', async () => {
	const h = harness(), plugin = new h.Plugin(); api(h, post({ media: sourceMedia }));
	h.vault.failNote = true; h.app.failTrash = true;
	await assert.rejects(plugin.clipPost(post().url, false, ''), /disk full/);
	assert(h.notices.some(message => message.includes('could not be cleaned up')));
	assert(!h.operations.some(operation => operation[0] === 'delete'));
	assert.equal([...h.files.values()].filter(file => file instanceof h.TFile).length, 2);
});

test('cleanup skips replacement objects, referenced files and non-empty folders', async () => {
	const h = harness(), plugin = new h.Plugin(), folders = [];
	await plugin.ensureFolderExists('a/b', folders);
	const original = await h.vault.createBinary('a/b/replaced.jpg', new ArrayBuffer(1));
	const replacement = new h.TFile(original.path, new ArrayBuffer(2)); h.files.set(original.path, replacement);
	const referenced = await h.vault.createBinary('a/b/referenced.jpg', new ArrayBuffer(1));
	h.app.metadataCache.resolvedLinks = { 'other.md': { [referenced.path]: 1 } };
	await plugin.cleanup([original, referenced], folders);
	assert.equal(h.files.get(original.path), replacement); assert.equal(h.files.get(referenced.path), referenced);
	assert(h.files.has('a/b')); assert(!h.operations.some(operation => operation[0] === 'trash'));
});

test('images are requested at original size; other media URLs are unchanged', async () => {
	const h = harness(), plugin = new h.Plugin(), calls = [];
	const media = [
		{ kind: 'image', sourceUrl: 'https://pbs.twimg.com/media/a.jpg', index: 1 },
		{ kind: 'image', sourceUrl: 'https://pbs.twimg.com/media/b?format=png&name=small', index: 2 },
		{ kind: 'image', sourceUrl: 'https://pbs.twimg.com/card_img/c.jpg', index: 3 },
		{ kind: 'video', sourceUrl: 'https://video.twimg.com/d.mp4?tag=12', index: 4 },
	];
	await h.downloadMedia(post({ media }), h.normalizeSettings(), h.vault, path => plugin.ensureFolderExists(path, []), async url => { calls.push(url); return response(url.includes('.mp4') ? 'video/mp4' : 'image/jpeg'); });
	assert.deepEqual(calls, [
		'https://pbs.twimg.com/media/a.jpg?name=orig',
		'https://pbs.twimg.com/media/b?format=png&name=orig',
		'https://pbs.twimg.com/card_img/c.jpg',
		'https://video.twimg.com/d.mp4?tag=12',
	]);
});

test('notes moved out of the posts folder still count as saved', async () => {
	const h = harness(), plugin = new h.Plugin();
	await plugin.ensureFolderExists('Archive/Sub', []);
	const moved = await h.vault.create('Archive/Sub/Moved.md', '---\npost_url: "https://x.com/alice/status/123456789"\n---\nMy content');
	api(h, post({ media: sourceMedia }));
	await plugin.clipPost(post().url, false, '');
	assert.equal(notes(h).length, 1); assert(moved.content.endsWith('My content')); assert(!h.operations.some(op => op[0] === 'binary'));
	assert(h.notices.some(n => n.includes('already saved')));
});

test('saving by bare ID stores the author returned by the API', async () => {
	const h = harness(), plugin = new h.Plugin(), calls = []; plugin.settings.copyPathToClipboard = false;
	h.setRequest(async ({ url }) => { calls.push(url); return { status: 200, json: { tweet: { id: '123456789', text: 'Hello', author: { name: 'Alice', screen_name: 'alice' }, media: {} } } }; });
	await plugin.clipPost(' 123456789 ', false, '');
	assert.deepEqual(calls, ['https://api.fxtwitter.com/i/status/123456789']);
	const note = notes(h)[0], meta = h.frontmatter(note.content);
	assert.equal(note.name, 'Alice - Hello (123456789).md'); assert.equal(meta.post_url, 'https://x.com/alice/status/123456789'); assert.equal(meta.author_url, 'https://x.com/alice');
	await plugin.clipPost('123456789', false, ''); assert.equal(notes(h).length, 1); assert(h.notices.some(n => n.includes('already saved')));
});
