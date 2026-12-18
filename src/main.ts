import { Plugin, Notice, TFile, TFolder, Platform, addIcon, requestUrl, parseYaml } from "obsidian";
import type { WorkspaceLeaf } from "obsidian";
import { X_ICON_ID, X_ICON_SVG, normalizeSettings, normalizeFolder, normalizeTags, parseManualTags, extractTags, record, isValidTag, stripControlCharacters } from "./constants";
import type { XClipperSettings } from "./constants";
import { XClipperSettingTab } from "./settings-tab";
import { ClipPostModal } from "./modal";
import { parsePostUrl, parsePostInput, fetchPostData, fetchThreadData } from "./post-source";
import { downloadMedia } from "./media";
import { compileTemplates, renderNote, previewData } from "./note-template";
import { errorMessage } from "./types";
import type { PostData, ThreadData, ThreadReply } from "./types";
import { TEMPLATE_EDITOR_VIEW, TemplateEditorModal, TemplateEditorView } from "./template-editor";
import { registerMediaSizing } from "./media-size";

export default class XClipperPlugin extends Plugin {
	settings = normalizeSettings(undefined);
	private settingsWrite: Promise<void> = Promise.resolve();
	private readonly inProgress = new Set<string>();
	private templateModal?: TemplateEditorModal;
	private openingEditor = false;

	async onload(): Promise<void> {
		await this.loadSettings();
		registerMediaSizing(this);
		this.registerView(TEMPLATE_EDITOR_VIEW, (leaf) => new TemplateEditorView(leaf, this));
		addIcon(X_ICON_ID, X_ICON_SVG);
		this.addRibbonIcon(X_ICON_ID, "Clip post", () => this.openClipPostModal());
		this.addCommand({ id: "clip-post", name: "Clip post", callback: () => this.openClipPostModal() });
		this.addCommand({ id: "edit-note-template", name: "Edit note template", callback: () => { void this.openTemplateEditor(); } });
		this.addSettingTab(new XClipperSettingTab(this.app, this));
	}

	async openTemplateEditor(): Promise<void> {
		if (this.openingEditor) return;
		this.openingEditor = true;
		let leaf: WorkspaceLeaf | undefined;
		try {
			const existing = this.app.workspace.getLeavesOfType(TEMPLATE_EDITOR_VIEW)[0];
			if (existing) { await this.app.workspace.revealLeaf(existing); return; }
			if (Platform.isDesktopApp) {
				leaf = this.app.workspace.openPopoutLeaf({ size: { width: 1400, height: 950 } });
				await leaf.setViewState({ type: TEMPLATE_EDITOR_VIEW, active: true });
				await this.app.workspace.revealLeaf(leaf);
				return;
			}
		} catch {
			leaf?.detach();
			new Notice("A separate window is unavailable; opening the template editor in a dialog.");
		} finally { this.openingEditor = false; }
		if (!this.templateModal) this.templateModal = new TemplateEditorModal(this.app, this);
		this.templateModal.open();
	}

	onunload(): void {
		this.templateModal?.close();
	}

	async loadSettings(): Promise<void> {
		const saved: unknown = await this.loadData();
		this.settings = normalizeSettings(saved);
		if (JSON.stringify(saved) !== JSON.stringify(this.settings)) {
			try { await this.saveSettings(); }
			catch { new Notice("Settings are available, but their migration could not be saved."); }
		}
	}

	async saveSettings(): Promise<void> {
		const snapshot: XClipperSettings = JSON.parse(JSON.stringify(this.settings)) as XClipperSettings;
		const write = this.settingsWrite.catch(() => undefined).then(() => this.saveData(snapshot));
		this.settingsWrite = write;
		await write;
	}

	getTopRecentTags(maxTags = 20): string[] {
		const counts = new Map<string, { tag: string; count: number }>();
		for (const entry of this.settings.recentTagHistory) {
			for (const tag of normalizeTags(entry.all).filter(isValidTag)) {
				const key = tag.toLowerCase();
				const current = counts.get(key);
				counts.set(key, { tag: current?.tag || tag, count: (current?.count || 0) + 1 });
			}
		}
		return [...counts.values()].sort((a, b) => b.count - a.count).slice(0, maxTags).map((item) => item.tag);
	}

	async recordTagHistory(manual: string[], auto: string[]): Promise<void> {
		this.settings.lastManualTags = [...manual];
		if (manual.length || auto.length) this.settings.recentTagHistory.push({ manual: [...manual], auto: [...auto], all: normalizeTags([...manual, ...auto]) });
		await this.saveSettings();
	}

	openClipPostModal(): void {
		new ClipPostModal(this.app, (url, open, tags, wholeThread) => this.clipPost(url, open, tags, wholeThread), this.settings.openAfterSave, this.getTopRecentTags(), this.settings.lastManualTags).open();
	}

	async ensureFolderExists(path: string, created: TFolder[]): Promise<void> {
		const folder = normalizeFolder(path);
		if (!folder) return;
		let current = "";
		for (const part of folder.split("/")) {
			current = current ? `${current}/${part}` : part;
			const existing = this.app.vault.getAbstractFileByPath(current);
			if (existing) {
				if (!(existing instanceof TFolder)) throw new Error(`A file already occupies the folder path: ${current}`);
				continue;
			}
			try { created.push(await this.app.vault.createFolder(current)); }
			catch (error) { if (!(this.app.vault.getAbstractFileByPath(current) instanceof TFolder)) throw error; }
		}
	}

	private async cleanup(files: TFile[], folders: TFolder[]): Promise<void> {
		let failures = 0;
		for (const file of files) {
			try {
				// Only delete the exact object created by this operation, never a replacement.
				const referenced = Object.values(this.app.metadataCache.resolvedLinks || {}).some((targets) => Object.prototype.hasOwnProperty.call(targets, file.path));
				if (!referenced && this.app.vault.getAbstractFileByPath(file.path) === file) await this.app.fileManager.trashFile(file);
			} catch { failures++; }
		}
		for (const folder of [...folders].reverse()) {
			try {
				if (this.app.vault.getAbstractFileByPath(folder.path) === folder && folder.children.length === 0) await this.app.fileManager.trashFile(folder);
			} catch { failures++; }
		}
		if (failures) new Notice("Some newly created attachments or empty folders could not be cleaned up.");
	}

	private fileName(post: PostData): string {
		const clean = (value: string, limit: number): string => [...stripControlCharacters(value).replace(/[/\\:*?"<>|#[\]^]/g, "").replace(/\s+/g, " ").trim()].slice(0, limit).join("").replace(/[. ]+$/, "");
		return `${clean(post.authorName, 60) || "Unknown"} - ${clean(post.text, 20) || "post"} (${post.id}).md`;
	}

	// A whole thread only matches notes that hold a thread: a note with just one of its posts does not count.
	private async findExisting(post: PostData, threadOnly = false): Promise<TFile | undefined> {
		const legacyClean = (value: string): string => value.replace(/[\r\n]+/g, " ").replace(/\p{Extended_Pictographic}[\uFE00-\uFE0F\u20E3]?(?:\u200D\p{Extended_Pictographic}[\uFE00-\uFE0F\u20E3]?)*/gu, "");
		const legacySafe = (value: string): string => value.replace(/[^a-zA-Z0-9\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF ]/g, "").replace(/\s+/g, " ").trim();
		const legacyName = `${legacySafe(legacyClean(post.authorName)) || "unknown"} - ${legacySafe(legacyClean(post.text).substring(0, 30)).substring(0, 20) || "post"}....md`;
		const idSuffix = new RegExp(`\\(${post.id}\\)(?: \\d+)?\\.md$`);
		// Look in the whole vault, so posts moved to other folders still count as saved.
		for (const file of this.app.vault.getMarkdownFiles()) {
			let metadata = record(this.app.metadataCache.getFileCache(file)?.frontmatter);
			let url = metadata.post_url;
			if (typeof url !== "string" && (idSuffix.test(file.name) || file.name === legacyName)) {
				const content = await this.app.vault.cachedRead(file);
				const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
				if (match) { try { metadata = record(parseYaml(match[1]) as unknown); url = metadata.post_url; } catch { /* Preserve malformed legacy notes. */ } }
			}
			if (Array.isArray(metadata.thread_post_ids) && metadata.thread_post_ids.some((id) => String(id) === post.id)) return file;
			if (threadOnly) continue;
			if (typeof url === "string") {
				if (parsePostUrl(url)?.statusId === post.id) return file;
			} else if (idSuffix.test(file.name)) return file;
		}
		return undefined;
	}

	private async savePostAsNote(post: PostData, folder: string, content: string): Promise<TFile> {
		const name = this.fileName(post);
		for (let suffix = 0; suffix < 100; suffix++) {
			const fileName = suffix ? `${name.slice(0, -3)} ${suffix}.md` : name;
			const path = folder ? `${folder}/${fileName}` : fileName;
			if (this.app.vault.getAbstractFileByPath(path)) continue;
			try { return await this.app.vault.create(path, content); }
			catch (error) { if (!this.app.vault.getAbstractFileByPath(path)) throw error; }
		}
		throw new Error("Could not find an unused note filename");
	}

	private async afterSave(file: TFile, settings: XClipperSettings, shouldOpen: boolean): Promise<void> {
		if (settings.copyPathToClipboard) {
			try { await navigator.clipboard.writeText(`[[${file.path.slice(0, -3)}]]`); }
			catch { new Notice("Note saved, but its link could not be copied to the clipboard."); }
		}
		if (shouldOpen) {
			try { await this.app.workspace.getLeaf().openFile(file); }
			catch { new Notice("Note saved, but it could not be opened."); }
		}
	}

	async clipPost(url: string, shouldOpen: boolean, tags: string, wholeThread = false): Promise<void> {
		const reference = parsePostInput(url);
		if (!reference) throw new Error("Enter a valid X/Twitter post URL or post ID.");
		const manualTags = parseManualTags(tags);
		if (this.inProgress.has(reference.statusId)) throw new Error("This post is already being saved.");
		this.inProgress.add(reference.statusId);
		const locked = [reference.statusId];
		const folders: TFolder[] = [];
		const createdFiles: TFile[] = [];
		let committed = false;
		try {
			let settings: XClipperSettings = { ...this.settings, postsFolder: normalizeFolder(this.settings.postsFolder) };
			let compiled;
			try {
				compiled = compileTemplates(settings);
				renderNote(previewData(settings), settings, compiled);
			} catch (error) {
				new Notice(`Invalid saved template; using the default for this clip. ${errorMessage(error)}`);
				settings = { ...settings, templateMode: "default" };
				compiled = compileTemplates(settings);
			}
			new Notice(wholeThread ? "Fetching the thread..." : "Fetching post data...");
			const request = (apiUrl: string) => requestUrl({ url: apiUrl, method: "GET", throw: false });
			const thread: ThreadData = wholeThread ? await fetchThreadData(reference, request) : { posts: [await fetchPostData(reference, request)] };
			const [post, ...laterPosts] = thread.posts;
			if (post.id !== reference.statusId) {
				if (this.inProgress.has(post.id)) throw new Error("This thread is already being saved.");
				this.inProgress.add(post.id);
				locked.push(post.id);
			}
			const existing = await this.findExisting(post, laterPosts.length > 0);
			if (existing) {
				new Notice(`This ${laterPosts.length ? "thread" : "post"} is already saved. The existing note was kept unchanged.`);
				await this.afterSave(existing, settings, shouldOpen);
				return;
			}
			await this.ensureFolderExists(settings.postsFolder, folders);
			const saved: ThreadReply[] = [];
			for (const item of thread.posts) {
				const batch = await downloadMedia(item, settings, this.app.vault, (path) => this.ensureFolderExists(path, folders));
				createdFiles.push(...batch.createdFiles);
				saved.push({ post: item, media: batch.items });
			}
			const media = saved.flatMap((item) => item.media);
			const autoTags = normalizeTags(thread.posts.flatMap((item) => extractTags(item.text)));
			const content = renderNote({ post, media: saved[0].media, replies: saved.slice(1), threadIncomplete: !!thread.incomplete, manualTags, autoTags, savedAt: new Date() }, settings, compiled);
			const file = await this.savePostAsNote(post, settings.postsFolder, content);
			committed = true;
			const count = (status: "downloaded" | "skipped" | "failed"): number => media.filter((item) => item.status === status).length;
			new Notice(`${laterPosts.length ? `Thread saved (${thread.posts.length} posts)` : "Post saved"}. Media: ${count("downloaded")} downloaded, ${count("skipped")} skipped, ${count("failed")} failed.`);
			if (thread.incomplete) new Notice(`The thread may be incomplete: ${thread.incomplete}.`, 10000);
			const errors = media.filter((item) => item.status === "failed").map((item) => `${item.kind} ${item.index}: ${item.error}`);
			if (errors.length) new Notice(`Some media could not be saved. ${errors.join("; ")}`);
			try { await this.recordTagHistory(manualTags, autoTags); }
			catch { new Notice("Note saved, but tag history could not be saved."); }
			await this.afterSave(file, settings, shouldOpen);
		} finally {
			await this.cleanup(committed ? [] : createdFiles, folders);
			for (const id of locked) this.inProgress.delete(id);
		}
	}
}
