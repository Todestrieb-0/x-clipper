const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, plain } = require('./helpers.cjs');

test('typed tags and suggestion buttons share state; Clear all removes typed tags too', async () => {
	const h = harness(); const modal = new h.ClipPostModal(h.app, async () => {}, false, ['foo', 'bar'], ['outside']);
	const input = h.widgets.find(w => w.setting === 'Tags');
	assert.equal(input.value, '#outside');
	assert(modal.contentEl.querySelectorAll('.x-post-saver-tag-btn').some(b => b.text === '#outside'));
	await input.input('#foo #new');
	const buttons = modal.contentEl.querySelectorAll('.x-post-saver-tag-btn');
	assert.equal(buttons.find(b => b.text === '#foo').attributes['aria-pressed'], 'true');
	buttons.find(b => b.text === '#bar').events.click(); assert.equal(input.value, '#foo #new #bar');
	await input.input('#new'); buttons.find(b => b.text === '#bar').events.click(); assert.equal(input.value, '#new #bar');
	await h.widgets.find(w => w.label === 'Clear all').click(); assert.equal(input.value, '');
});

test('invalid URL and failed submissions keep modal input, successful save closes it', async () => {
	const h = harness(); let calls = 0;
	const modal = new h.ClipPostModal(h.app, async () => { calls++; throw Error('offline'); });
	const url = h.widgets.find(w => w.kind === 'text' && !w.setting); const submit = h.widgets.find(w => w.label === 'Clip post');
	await url.input('bad'); await submit.click(); assert.equal(calls, 0); assert(!modal.closed);
	await url.input('https://x.com/a/status/1'); await submit.click(); assert.equal(calls, 1); assert(!modal.closed); assert.equal(url.value, 'https://x.com/a/status/1'); assert.equal(url.disabled, false);
	const next = new h.ClipPostModal(h.app, async () => {});
	const controls = h.widgets.filter(w => w.kind === 'text' && !w.setting); await controls.at(-1).input('https://x.com/a/status/2');
	await h.widgets.filter(w => w.label === 'Clip post').at(-1).click(); assert(next.closed);
});

test('empty manual tags replace previous selection and settings writes are serialized snapshots', async () => {
	const h = harness(), plugin = new h.Plugin();
	await plugin.recordTagHistory(['old'], []); await plugin.recordTagHistory([], []);
	assert.deepEqual(plain(plugin.settings.lastManualTags), []);
	const saved = []; let release;
	const pending = new Promise(resolve => { release = resolve; });
	plugin.saveData = async value => { if (!saved.length) { saved.push(value); await pending; } else saved.push(value); };
	plugin.settings.downloadImages = false; const first = plugin.saveSettings();
	plugin.settings.downloadImages = true; const second = plugin.saveSettings();
	await new Promise(resolve => setImmediate(resolve)); assert.equal(saved.length, 1); assert.equal(saved[0].downloadImages, false);
	release(); await Promise.all([first, second]); assert.equal(saved[1].downloadImages, true);
});

test('template apply validates before changing active settings; reset leaves other settings intact', async () => {
	const h = harness(), plugin = new h.Plugin(); plugin.settings.downloadVideos = false;
	const container = new h.Element(), editorView = new h.TemplateEditor(h.app, plugin, container, () => {}); editorView.load(); await editorView.refreshPreview();
	const editor = h.widgets.find(w => w.setting === 'Markdown body'); await editor.input('{{unknown}}');
	await editorView.refreshPreview(); assert.equal(h.widgets.find(w => w.label === 'Save template').disabled, true);
	await editorView.save(); assert.equal(plugin.settings.templateMode, 'default');
	await editor.input('{{post_text}}'); await editorView.refreshPreview(); await editorView.save(); assert.equal(plugin.settings.templateMode, 'custom');
	await h.widgets.find(w => w.label === 'Reset draft to default').click(); assert.equal(plugin.settings.templateMode, 'custom');
	await editorView.refreshPreview(); await editorView.save(); assert.equal(plugin.settings.templateMode, 'default'); assert.equal(plugin.settings.downloadVideos, false);
	editorView.unload();
});

test('failed template persistence restores the previous active template', async () => {
	const h = harness(), plugin = new h.Plugin(); let closed = false;
	const editor = new h.TemplateEditor(h.app, plugin, new h.Element(), () => { closed = true; }); editor.load();
	const input = h.widgets.find(w => w.setting === 'Markdown body'); await input.input('{{post_text}}');
	plugin.failSettings = true;
	await editor.refreshPreview(); await editor.save(); assert.equal(plugin.settings.templateMode, 'default');
	assert.equal(closed, false); assert.equal(input.value, '{{post_text}}'); assert.equal(input.disabled, false); editor.unload();
});

test('saving closes the editor only after persistence and locks the draft while saving', async () => {
	const h = harness(), plugin = new h.Plugin(); let closeCount = 0, release;
	const editor = new h.TemplateEditor(h.app, plugin, new h.Element(), () => { closeCount++; editor.unload(); }); editor.load();
	const input = h.widgets.find(w => w.setting === 'Markdown body'); await input.input('[post_text]'); await editor.refreshPreview();
	const pending = new Promise(resolve => { release = resolve; });
	plugin.saveData = async value => { await pending; plugin.savedData = value; };
	const save = editor.save();
	assert.equal(closeCount, 0); assert.equal(input.disabled, true);
	assert.equal(h.widgets.find(w => w.label === 'Reset draft to default').disabled, true);
	release(); await save;
	assert.equal(plugin.savedData.noteTemplate, '[post_text]'); assert.equal(closeCount, 1);
	assert(h.renderCalls.at(-1).owner.unloaded);
});

test('a window-close failure does not roll back a successfully saved template', async () => {
	const h = harness(), plugin = new h.Plugin();
	const editor = new h.TemplateEditor(h.app, plugin, new h.Element(), () => { throw Error('window unavailable'); }); editor.load();
	await h.widgets.find(w => w.setting === 'Markdown body').input('[post_text]'); await editor.refreshPreview(); await editor.save();
	assert.equal(plugin.settings.noteTemplate, '[post_text]'); assert.equal(plugin.savedData.noteTemplate, '[post_text]');
	assert(h.notices.some(message => message.includes('saved, but the editor could not be closed'))); editor.unload();
});

test('the settings page opens an editor instead of embedding narrow textareas', async () => {
	const h = harness(), plugin = new h.Plugin(); let calls = 0; plugin.openTemplateEditor = async () => { calls++; };
	const tab = new h.XClipperSettingTab(h.app, plugin); tab.display();
	assert(!h.widgets.some(w => w.kind === 'textarea'));
	await h.widgets.find(w => w.label === 'Open template editor').click(); assert.equal(calls, 1);
});

test('live preview uses one shared orientation sample and supports source mode without saving', async () => {
	const h = harness(), plugin = new h.Plugin(), container = new h.Element();
	const editor = new h.TemplateEditor(h.app, plugin, container, () => {}); editor.load(); await editor.refreshPreview();
	assert(h.renderCalls.at(-1).markdown.includes('Landscape preview'));
	assert(h.renderCalls.at(-1).markdown.includes('Portrait preview')); assert(!h.renderCalls.at(-1).markdown.includes('![['));
	assert.equal(h.widgets.filter(w => w.kind === 'dropdown').length, 1);
	assert(!h.widgets.some(w => w.selectEl?.attributes['aria-label'] === 'Preview sample'));
	await h.widgets.find(w => w.setting === 'Markdown body').input('# New title\n{{post_text}}'); await editor.refreshPreview();
	assert(h.renderCalls.at(-1).markdown.includes('# New title')); assert.equal(plugin.settings.templateMode, 'default');
	await h.widgets.find(w => w.selectEl?.attributes['aria-label'] === 'Preview display mode').input('source'); await editor.refreshPreview();
	const descendants = node => [node, ...node.children.flatMap(descendants)];
	assert(descendants(container).some(node => node.tag === 'pre' && node.text.startsWith('---\n')));
	assert.equal(h.operations.length, 0); editor.unload();
});

test('preview strips active embeds and HTML, and stale renders cannot replace newer output', async () => {
	const h = harness();
	const safe = h.preparePreviewMarkdown('![[local.jpg]]\n![remote](<https://example.test/a.png>)\n![ref][a]\n<img src="https://example.test/a.png">');
	assert(!safe.includes('![[')); assert(!safe.includes('<img')); assert(safe.includes('\\!\\[ref]'));
	const plugin = new h.Plugin(), container = new h.Element(); let release;
	h.app.renderHook = async markdown => { if (markdown.includes('Post by')) await new Promise(resolve => { release = resolve; }); };
	const editor = new h.TemplateEditor(h.app, plugin, container, () => {}); editor.load();
	await h.widgets.find(w => w.setting === 'Markdown body').input('New preview'); await editor.refreshPreview();
	release(); await new Promise(resolve => setImmediate(resolve));
	const preview = container.querySelectorAll('.x-clipper-template-rendered')[0];
	assert.equal(preview.children[0].children[0].text, 'New preview\n');
	assert(h.renderCalls[0].owner.unloaded); editor.unload(); assert(h.renderCalls.at(-1).owner.unloaded);
});

test('the previous default loses its footer while unrelated custom templates remain intact', () => {
	const h = harness();
	const old = '# {{title}}{{#if tags_inline}}\n\n{{tags_inline}}{{/if}}{{#if media}}\n\n{{media}}{{/if}}{{#if post_text}}\n\n{{post_text}}{{/if}}{{#if author_line}}\n\n{{author_line}}{{/if}}\n\n{{original_line}}\n\n{{saved_line}}{{#if properties}}\n\n## Properties\n\n{{properties}}{{/if}}';
	assert.equal(h.normalizeSettings({ noteTemplate: old }).noteTemplate, h.DEFAULT_NOTE_TEMPLATE);
	assert.equal(h.normalizeSettings({ templateMode: 'custom', noteTemplate: 'My {{properties}} section' }).noteTemplate, 'My {{properties}} section');
});

test('desktop editor opens a popout, reuses the existing leaf and mobile falls back to a dialog', async () => {
	const h = harness(), plugin = new h.Plugin(); const calls = [];
	const leaf = { setViewState: async state => calls.push(state), detach() {} };
	h.app.workspace.getLeavesOfType = () => [];
	h.app.workspace.openPopoutLeaf = options => { calls.push(options); return leaf; };
	h.app.workspace.revealLeaf = async found => { assert.equal(found, leaf); };
	await plugin.openTemplateEditor(); assert.equal(calls[1].type, h.TEMPLATE_EDITOR_VIEW);
	h.app.workspace.getLeavesOfType = () => [leaf]; await plugin.openTemplateEditor(); assert.equal(calls.length, 2);
	h.app.workspace.getLeavesOfType = () => []; h.mock.Platform.isDesktopApp = false;
	await plugin.openTemplateEditor(); assert(h.widgets.some(w => w.setting === 'Markdown body'));
	h.app.workspace.detachLeavesOfType = () => {}; plugin.onunload();
});

test('the dialog accepts a bare post ID', async () => {
	const h = harness(), calls = []; new h.ClipPostModal(h.app, async url => { calls.push(url); });
	await h.widgets.find(w => w.kind === 'text' && !w.setting).input('2128930649369116806');
	await h.widgets.find(w => w.label === 'Clip post').click();
	assert.deepEqual(calls, ['2128930649369116806']); assert(!h.notices.some(n => n.includes('Could not save')));
});
