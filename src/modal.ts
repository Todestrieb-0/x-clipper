import { App, Modal, Setting, TextComponent, ButtonComponent, Notice } from "obsidian";
import { normalizeTags, parseManualTags } from "./constants";
import { parsePostInput } from "./post-source";
import { errorMessage } from "./types";

export class ClipPostModal extends Modal {
	constructor(app: App, onSubmit: (url: string, shouldOpen: boolean, tags: string, wholeThread: boolean) => Promise<void>, openAfterSave = false, suggestedTags: string[] = [], lastUsedTags: string[] = []) {
		super(app);
		this.setTitle("Clip post");
		let url = "";
		let tags = normalizeTags(lastUsedTags).map((tag) => `#${tag}`).join(" ");
		let shouldOpen = openAfterSave;
		let wholeThread = false;
		let busy = false;
		const buttons = new Map<string, HTMLButtonElement>();
		const syncButtons = (): void => {
			const selected = new Set(normalizeTags(tags.trim().split(/\s+/)).map((tag) => tag.toLowerCase()));
			for (const [tag, button] of buttons) {
				const active = selected.has(tag.toLowerCase());
				button.classList.toggle("x-post-saver-tag-btn-active", active);
				button.setAttribute("aria-pressed", String(active));
				button.disabled = busy;
			}
		};
		new Setting(this.contentEl).setName("Post URL or ID").setDesc("Enter the URL or the ID of the post you want to save");
		const controls = this.contentEl.createDiv({ cls: "x-post-saver-controls-row" });
		const urlInput = new TextComponent(controls).setPlaceholder("https://x.com/username/status/... or post ID").onChange((value) => { url = value; });
		urlInput.inputEl.classList.add("x-post-saver-text");
		const paste = new ButtonComponent(controls).setIcon("paste").setTooltip("Paste from clipboard").onClick(async () => {
			try {
				const value = await navigator.clipboard.readText();
				if (!busy && value.trim()) { url = value.trim(); urlInput.setValue(url); }
				else if (!busy) new Notice("Clipboard is empty");
			} catch { new Notice("Failed to read clipboard"); }
		});
		let tagInput: TextComponent;
		new Setting(this.contentEl).setName("Tags").setDesc("Space-separated tags, for example #tools #art/rigging").addText((input) => {
			tagInput = input;
			input.setValue(tags).setPlaceholder("#tools #art/rigging").onChange((value) => { tags = value; syncButtons(); });
		});
		const candidates = normalizeTags([...lastUsedTags, ...suggestedTags]);
		if (candidates.length) {
			const container = this.contentEl.createDiv({ cls: "x-post-saver-tag-suggest" });
			container.createDiv({ text: "Recent tags:", cls: "x-post-saver-tag-suggest-label" });
			const row = container.createDiv({ cls: "x-post-saver-tag-buttons" });
			for (const tag of candidates) {
				const button = row.createEl("button", { text: `#${tag}`, cls: "x-post-saver-tag-btn", attr: { type: "button" } });
				buttons.set(tag, button);
				button.addEventListener("click", () => {
					if (busy) return;
					const current = normalizeTags(tags.trim().split(/\s+/).filter(Boolean));
					const selected = current.some((item) => item.toLowerCase() === tag.toLowerCase());
					tags = (selected ? current.filter((item) => item.toLowerCase() !== tag.toLowerCase()) : [...current, tag]).map((item) => `#${item}`).join(" ");
					tagInput.setValue(tags);
					syncButtons();
				});
			}
		}
		const clear = new ButtonComponent(this.contentEl).setButtonText("Clear all").onClick(() => {
			if (busy) return;
			tags = "";
			tagInput.setValue("");
			syncButtons();
		});
		new Setting(this.contentEl).setName("Save whole thread").setDesc("Save all posts of the author's thread in one note").addToggle((toggle) => toggle.setValue(wholeThread).onChange((value) => { wholeThread = value; }));
		new Setting(this.contentEl).setName("Open after saving").addToggle((toggle) => toggle.setValue(shouldOpen).onChange((value) => { shouldOpen = value; }));
		new Setting(this.contentEl)
			.addButton((button) => button.setButtonText("Close").setTooltip("Closing the dialog does not cancel an active save.").onClick(() => this.close()))
			.addButton((button) => button.setButtonText("Clip post").setCta().onClick(async () => {
			if (busy) return;
			try {
				if (!parsePostInput(url)) throw new Error("Enter a valid X/Twitter post URL or post ID.");
				parseManualTags(tags);
				busy = true;
				button.setDisabled(true).setButtonText("Saving...");
				urlInput.setDisabled(true);
				tagInput.setDisabled(true);
				paste.setDisabled(true);
				clear.setDisabled(true);
				syncButtons();
				await onSubmit(url, shouldOpen, tags, wholeThread);
				this.close();
			} catch (error) { new Notice(`Could not save post: ${errorMessage(error)}`); }
			finally {
				busy = false;
				button.setDisabled(false).setButtonText("Clip post");
				urlInput.setDisabled(false);
				tagInput.setDisabled(false);
				paste.setDisabled(false);
				clear.setDisabled(false);
				syncButtons();
			}
		}));
		syncButtons();
	}
}
