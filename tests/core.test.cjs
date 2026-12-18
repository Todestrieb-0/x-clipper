const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, plain, post, note } = require('./helpers.cjs');

test('URL parsing validates hosts, paths and credentials while accepting shared URLs', () => {
	const h = harness();
	for (const url of ['https://x.com/a/status/123?ref=1', 'https://X.COM/a/status/123/photo/2', 'https://mobile.twitter.com/a/status/123', 'https://x.com/i/web/status/123', 'https://x.com/i/status/123']) assert.equal(h.parsePostUrl(url).statusId, '123');
	for (const url of ['https://evilx.com/a/status/123', 'text https://x.com/a/status/123', 'https://x.com/a/status/123junk', 'ftp://x.com/a/status/123', 'https://user@x.com/a/status/123', 'https://x.com:8443/a/status/123']) assert.equal(h.parsePostUrl(url), null, url);
});

test('Fx and vx payloads normalize without changing mixed media order or snowflake precision', () => {
	const h = harness(), ref = { screenName: 'a', statusId: '1234567890123456789' };
	const media = [{ type: 'video', url: 'https://video.twimg.com/a.mp4' }, { type: 'photo', url: 'https://pbs.twimg.com/a.jpg' }];
	const fx = h.normalizePostResponse({ tweet: { id: ref.statusId, text: '', author: { name: 'A', screen_name: 'a' }, media: { all: media } } }, 'fx', ref);
	const vx = h.normalizePostResponse({ tweetID: ref.statusId, text: '', user_name: 'A', user_screen_name: 'a', media_extended: media }, 'vx', ref);
	assert.deepEqual(plain(fx), plain(vx)); assert.equal(fx.id, ref.statusId); assert.equal(fx.media[0].kind, 'video');
	for (const value of [{}, { tweet: { text: 123 } }, { tweet: { text: '', media: { photos: [null] } } }]) assert.throws(() => h.normalizePostResponse(value, 'fx', ref));
	assert.throws(() => h.normalizePostResponse({ tweet: { id: 'other', text: 'x' } }, 'fx', ref), /different/);
});

test('invalid Fx success falls back to vx; persistent errors do not retry', async () => {
	const h = harness(), calls = [], waits = [];
	const p = await h.fetchPostData({ screenName: 'alice', statusId: '123' }, async url => {
		calls.push(url); return { status: 200, json: url.includes('fxtwitter') ? { code: 200 } : { text: 'working', user_name: 'Alice', user_screen_name: 'alice' } };
	}, async ms => { waits.push(ms); });
	assert.equal(p.text, 'working'); assert.equal(calls.length, 2); assert.equal(waits.length, 0);
	calls.length = 0;
	await assert.rejects(h.fetchPostData({ screenName: 'a', statusId: '123' }, async url => { calls.push(url); return { status: 404, json: {} }; }, async () => {}), /404/);
	assert.equal(calls.length, 2);
});

test('transient requests retry once per provider', async () => {
	const h = harness(); let calls = 0, waits = 0;
	await assert.rejects(h.fetchPostData({ screenName: 'a', statusId: '123' }, async () => { calls++; throw Error('offline'); }, async () => { waits++; }), /offline/);
	assert.equal(calls, 4); assert.equal(waits, 2);
});

test('settings migration preserves legacy history, unknown keys, false and intentional empty templates', () => {
	const h = harness();
	const settings = h.normalizeSettings({ tweetsFolder: 'legacy', downloadImages: false, downloadVideos: false, noteTemplate: '', frontmatterTemplate: '', recentTagHistory: [['#Old'], { manual: ['#New'], auto: [], all: ['#New'] }] });
	assert.equal(settings.postsFolder, 'X_Posts'); assert.equal(settings.tweetsFolder, 'legacy'); assert.equal(settings.noteTemplate, ''); assert.equal(settings.downloadImages, false);
	assert.deepEqual(plain(settings.lastManualTags), ['New']); assert.deepEqual(plain(h.normalizeSettings(settings)), plain(settings));
	const first = h.normalizeSettings(), second = h.normalizeSettings(); first.recentTagHistory.push({}); assert.equal(second.recentTagHistory.length, 0);
	assert.equal(h.normalizeSettings({ postsFolder: null, recentTagHistory: 'bad' }).postsFolder, 'X_Posts');
	assert.deepEqual(plain(h.normalizeSettings({ recentTagHistory: [['#Old']], lastManualTags: [] }).lastManualTags), []);
});

test('folder validation and tag normalization handle Unicode, hierarchy and invalid input', () => {
	const h = harness(); assert.equal(h.normalizeFolder(' Bookmarks\\Posts/ '), 'Bookmarks/Posts');
	for (const folder of ['../outside', '/absolute', '/', 'a//b', 'a/#bad', 'C:/outside', 'a/file.', 'a/CON', 'a/NUL.txt']) assert.throws(() => h.normalizeFolder(folder));
	assert.deepEqual(plain(h.parseManualTags('＃Tools #tools #art/rigging #tag-with-dash #日本語')), ['Tools', 'art/rigging', 'tag-with-dash', '日本語']);
	assert.throws(() => h.parseManualTags('#123 #a"b'));
	assert.deepEqual(plain(h.extractTags('#123 #tag-with-dash ＃日本語 #art/rigging')), ['tag-with-dash', '日本語', 'art/rigging']);
});

test('default body order, missing sections and safe typed YAML', () => {
	const h = harness(), settings = h.normalizeSettings();
	const p = post({ authorName: 'Alice "TA"\ncustom: injected', text: 'content $& {{title}}\n\n\nlast ![[secret]]', media: [{ kind: 'image', sourceUrl: 'https://pbs.twimg.com/a.jpg', index: 1 }] });
	const output = h.renderNote(note(p, { media: [{ ...p.media[0], status: 'downloaded', localPath: 'X_Posts/attachments/a.jpg' }] }), settings);
	const fm = h.frontmatter(output); assert.equal(fm.author, p.authorName); assert.equal(fm.custom, undefined); assert.deepEqual(fm.tags, ['bookmarks', 'tools']);
	const body = output.slice(output.indexOf('\n---\n') + 5);
	const sections = ['# Post by', '#bookmarks', '![[X_Posts/attachments/a.jpg]]', 'content $& {{title}}', '**Author:**', '**Original Tweet:**', '**Saved:**'];
	let index = -1; for (const section of sections) { const next = body.indexOf(section); assert(next > index, section); index = next; }
	assert(!body.includes('## Properties')); assert(!body.includes('| Property |'));
	assert(body.includes('\n\n\nlast')); assert(body.includes('\\!\\[\\[secret\\]\\]'));
	const empty = h.renderNote(note(post({ text: '' }), { manualTags: [], autoTags: [] }), settings);
	assert(!empty.includes('tags:')); assert(!empty.includes('![[')); assert(!empty.includes('{{'));
});

test('custom YAML preserves lists, false, zero, quoted dates, custom keys and literal empty lists', () => {
	const h = harness(), settings = h.normalizeSettings({ templateMode: 'custom', noteTemplate: '{{#if tags}}tags={{tags_inline}}{{/if}}\n{{post_text}}\n{{properties}}', frontmatterTemplate: 'author: "{{author_name}}"\ntags: "{{tags}}"\nreviewed: false\nrating: 0\ndate: "2026-01-01"\nempty: []' });
	const output = h.renderNote(note(post({ authorName: 'A "B" \\ C' })), settings), fm = h.frontmatter(output);
	assert.equal(fm.author, 'A "B" \\ C'); assert.equal(fm.reviewed, false); assert.equal(fm.rating, 0); assert.equal(fm.date, '2026-01-01'); assert.deepEqual(fm.empty, []);
	assert.equal(fm.post_url, undefined); assert(output.includes('tags=#bookmarks #tools'));
	const noYaml = h.renderNote(note(), { ...settings, frontmatterTemplate: '' }); assert(!noYaml.startsWith('---'));
});

for (const [name, body, yaml] of [
	['unknown variable', '{{unknown}}', ''], ['unclosed token', '{{title', ''], ['unclosed if', '{{#if media}}x', ''],
	['nested if', '{{#if media}}{{#if images}}x{{/if}}{{/if}}', ''], ['else', '{{else}}', ''], ['body frontmatter', '---\na: b\n---', ''],
	['duplicate YAML key', '', 'a: 1\na: 2'], ['YAML document', '', '---\na: 1'], ['nested property', '', 'a:\n  b: x'],
	['YAML alias', '', 'a: &ref test\nb: *ref'], ['unsafe key', '', '__proto__: x'], ['YAML display variable', '', 'a: "{{properties}}"'],
]) test(`rejects ${name}`, () => { const h = harness(); assert.throws(() => h.compileTemplates(h.normalizeSettings({ templateMode: 'custom', noteTemplate: body, frontmatterTemplate: yaml }))); });

test('list misuse is rejected and literal tokens/replacement control strings are not re-evaluated', () => {
	const h = harness(), base = h.normalizeSettings({ templateMode: 'custom', frontmatterTemplate: '' });
	assert.throws(() => h.renderNote(note(), { ...base, noteTemplate: '{{tags}}' }), /display/);
	assert.throws(() => h.renderNote(note(), { ...base, noteTemplate: '', frontmatterTemplate: 'a: "prefix {{tags}}"' }), /entire/);
	assert.equal(h.renderNote(note(post({ text: '$& $1 {{title}}' })), { ...base, noteTemplate: '\\{{title}}\n{{post_text}}' }), '{{title}}\n$& $1 {{title}}\n');
});

test('custom tags must be valid lists; intentionally empty lists and missing metadata remain distinct', () => {
	const h = harness(), settings = h.normalizeSettings({ templateMode: 'custom', noteTemplate: '{{properties}}' });
	assert.throws(() => h.renderNote(note(), { ...settings, frontmatterTemplate: 'tags: ["123"]' }), /invalid/);
	assert.throws(() => h.renderNote(note(), { ...settings, frontmatterTemplate: 'tags: tools' }), /list/);
	const fm = h.frontmatter(h.renderNote(note(post({ authorUrl: '' }), { manualTags: [], autoTags: [] }), { ...settings, frontmatterTemplate: 'author_url: "{{author_url}}"\ntags: "{{tags}}"\nempty: []\nreviewed: false\nrating: 0' }));
	assert.deepEqual(fm, { empty: [], reviewed: false, rating: 0 });
});

test('bracket variables and conditions work in Markdown and preserve native YAML types', () => {
	const h = harness(), settings = h.normalizeSettings({ templateMode: 'custom', noteTemplate: '# [title]\n[if tags_inline][tags_inline][/if]\n[if media][media][/if]\n[post_text]\n[original_line]', frontmatterTemplate: 'author: "[author_name]"\ntags: "[tags]"\ncount: "[image_count]"\nreviewed: false\nrating: 0' });
	const output = h.renderNote(note(post({ authorName: 'Artist "A"' })), settings), fm = h.frontmatter(output);
	assert.equal(fm.author, 'Artist "A"'); assert.deepEqual(fm.tags, ['bookmarks', 'tools']); assert.equal(fm.count, 0); assert.equal(fm.reviewed, false); assert.equal(fm.rating, 0);
	assert(output.includes('# Post by Artist "A"')); assert(output.includes('#bookmarks #tools')); assert(output.includes('**Original Tweet:**')); assert(!output.includes('[if'));
	const empty = h.renderNote(note(post({ text: '' }), { manualTags: [], autoTags: [] }), settings);
	assert(!empty.includes('#bookmarks')); assert(!empty.includes('tags:'));
});

test('brackets preserve Markdown labels, reference links and Obsidian wiki links', () => {
	const h = harness(), settings = h.normalizeSettings({ templateMode: 'custom', frontmatterTemplate: '', noteTemplate: '[media](https://example.test)\n[title][ref]\n[ref]: https://example.test\n[[post_id]]\n![[media]]\n[View on X]([post_url])\n[title]\n[title]: https://example.test/title\n[TODO]\n[unrelated]' });
	const output = h.renderNote(note(), settings);
	assert(output.includes('[media](https://example.test)')); assert(output.includes('[title][ref]')); assert(output.includes('[[post_id]]')); assert(output.includes('![[media]]'));
	assert(output.includes('[View on X](https://x.com/alice/status/123456789)')); assert(output.includes('[title]\n[title]:')); assert(output.includes('[unrelated]'));
});

test('bracket escaping and mixed legacy syntax insert data only once', () => {
	const h = harness(), settings = h.normalizeSettings({ templateMode: 'custom', frontmatterTemplate: "literal: '\\[title]'\nauthor: \"[author_name]\"", noteTemplate: '\\[title]\n[title]\n{{author_name}}\n[post_text]' });
	const output = h.renderNote(note(post({ text: '[title] {{title}} $& $1' })), settings);
	assert.equal(h.frontmatter(output).literal, '[title]'); assert.equal(h.frontmatter(output).author, 'Alice');
	assert(output.includes('\\[title]\nPost by Alice\nAlice')); assert(output.includes('\\[title\\] {{title}} $& $1'));
});

test('bracket conditions and YAML list misuse report validation errors', () => {
	const h = harness(), settings = h.normalizeSettings({ templateMode: 'custom', frontmatterTemplate: '' });
	for (const body of ['[if media]unfinished', '[/if]', '[if unknown]x[/if]', '[if media][if images]x[/if][/if]']) assert.throws(() => h.compileTemplates({ ...settings, noteTemplate: body }));
	assert.throws(() => h.renderNote(note(), { ...settings, noteTemplate: '[tags]' }), /display variable/);
	assert.throws(() => h.renderNote(note(), { ...settings, noteTemplate: '', frontmatterTemplate: 'tags: "prefix [tags]"' }), /entire value/);
});

test('legacy custom templates remain supported and untouched by settings migration', () => {
	const h = harness(), custom = '{{author_name}}\n{{post_text}}\n[unrelated]';
	const settings = h.normalizeSettings({ templateMode: 'custom', noteTemplate: custom, frontmatterTemplate: 'name: "{{author_name}}"' });
	assert.equal(settings.noteTemplate, custom); assert.equal(settings.frontmatterTemplate, 'name: "{{author_name}}"');
	assert(h.renderNote(note(), settings).includes('Alice\nA post about'));
	assert(h.DEFAULT_NOTE_TEMPLATE.startsWith('# [title]')); assert(h.DEFAULT_FRONTMATTER_TEMPLATE.includes('"[tags]"'));
});

test('a bare post ID is accepted as input, but never read from saved note URLs', () => {
	const h = harness();
	for (const id of ['2128930649369116806', ' 20 ', '2128930649369116806\n']) assert.deepEqual(JSON.parse(JSON.stringify(h.parsePostInput(id))), { screenName: '', statusId: id.trim() });
	assert.equal(h.parsePostInput('https://x.com/a/status/123').statusId, '123');
	for (const value of ['', 'abc', '12a', '-123', '1.5', '123456789012345678901', '#123', 'status/123']) assert.equal(h.parsePostInput(value), null);
	assert.equal(h.parsePostUrl('2128930649369116806'), null);
});
