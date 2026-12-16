import { parseYaml, stringifyYaml } from "obsidian";
import { DEFAULT_FRONTMATTER_TEMPLATE, DEFAULT_NOTE_TEMPLATE, normalizeTags, record, isValidTag } from "./constants";
import type { XClipperSettings } from "./constants";
import { mediaUrl } from "./media";
import type { MediaResult, NoteData, SourceMedia } from "./types";
import { isMediaVariable, mediaDisplayWidth, parseMediaSizeOptions } from "./media-size";
import type { MediaSizeOptions } from "./media-size";

export const DATA_VARIABLES = [
	"title", "post_id", "post_url", "author_name", "author_screen_name", "author_url", "post_text",
	"tags", "manual_tags", "auto_tags", "image_urls", "video_urls", "image_paths", "video_paths",
	"image_count", "video_count", "downloaded_media_count", "date_saved", "saved_display",
] as const;
export const DISPLAY_VARIABLES = ["tags_inline", "media", "images", "videos", "image_links", "video_links", "author_line", "original_line", "saved_line", "properties"] as const;
const knownVariables = new Set<string>([...DATA_VARIABLES, ...DISPLAY_VARIABLES]);
type Value = string | number | boolean | null | string[];
type Values = Map<string, Value>;
type Scalar = string | number | boolean | null;
type Property = Scalar | Scalar[];
type Properties = Record<string, Property>;
type Token = { kind: "text"; text: string } | { kind: "variable"; name: string; mediaSize?: MediaSizeOptions } | { kind: "if"; name: string; children: Token[] };

function variable(name: string, allowed: Set<string> = knownVariables): string {
	if (!allowed.has(name)) throw new Error(`Unknown or unavailable template variable: ${name}`);
	return name;
}

// Normalize the readable bracket syntax to the existing token grammar, before
// inserting any data. Unknown labels and Markdown/wiki links remain literal.
function normalizePlaceholders(source: string, markdown: boolean): string {
	let output = "";
	const references = new Set<string>();
	if (markdown) {
		const definitions = /^ {0,3}\[([^\]\n]+)\]:/gm;
		let match: RegExpExecArray | null;
		while ((match = definitions.exec(source)) !== null) references.add(match[1].trim().toLowerCase());
	}
	for (let index = 0; index < source.length;) {
		if (source.startsWith("\\[", index)) {
			const end = source.indexOf("]", index + 2);
			if (end !== -1) { output += source.slice(markdown ? index : index + 1, end + 1); index = end + 1; continue; }
		}
		if (source.startsWith("[[", index)) {
			const end = source.indexOf("]]", index + 2);
			if (end !== -1) { output += source.slice(index, end + 2); index = end + 2; continue; }
			output += source.slice(index);
			break;
		}
		if (source[index] === "[") {
			const end = source.indexOf("]", index + 1);
			if (end !== -1) {
				const name = source.slice(index + 1, end).trim();
				const nextEnd = source[end + 1] === "[" ? source.indexOf("]", end + 2) : -1;
				const nextName = nextEnd === -1 ? "" : source.slice(end + 2, nextEnd).trim();
				const nextToken = knownVariables.has(nextName) || isMediaVariable(nextName) || nextName === "/if" || nextName.startsWith("if ");
				const label = markdown && (source[end + 1] === "(" || (nextEnd !== -1 && !nextToken) || references.has(name.toLowerCase()));
				if (!name.includes("[") && !/[\r\n]/.test(name)) {
					let token: string | undefined;
					if (name.startsWith("if ")) token = `{{#if ${name.slice(3).trim()}}}`;
					else if (name === "/if") token = "{{/if}}";
					else if (!label && (knownVariables.has(name) || isMediaVariable(name))) token = `{{${name}}}`;
					if (token) { output += token; index = end + 1; continue; }
				}
			} else { output += source.slice(index); break; }
		}
		output += source[index++];
	}
	return output;
}

function parseBody(template: string): Token[] {
	if (template.length > 100000) throw new Error("Template is too large (maximum 100,000 characters).");
	if (/^\s*---(?:\r?\n|$)/.test(template)) throw new Error("Put frontmatter in the YAML editor, not at the start of the body.");
	template = normalizePlaceholders(template, true);
	const root: Token[] = [];
	let target = root;
	let condition: Token[] | undefined;
	const tokens = /\\\{\{|\{\{([\s\S]*?)\}\}/g;
	let offset = 0;
	let match: RegExpExecArray | null;
	const literal = (text: string): void => {
		if (text.includes("{{")) throw new Error("Unclosed template variable.");
		target.push({ kind: "text", text });
	};
	while ((match = tokens.exec(template)) !== null) {
		literal(template.slice(offset, match.index));
		offset = tokens.lastIndex;
		if (match[0] === "\\{{") { target.push({ kind: "text", text: "{{" }); continue; }
		const name = match[1].trim();
		if (name.startsWith("#if ")) {
			if (condition) throw new Error("Nested conditions are not supported.");
			const children: Token[] = [];
			root.push({ kind: "if", name: variable(name.slice(4).trim()), children });
			condition = children;
			target = children;
		} else if (name === "/if") {
			if (!condition) throw new Error("Unexpected closing condition ([/if] or {{/if}}).");
			condition = undefined;
			target = root;
		} else {
			const media = name.match(/^(media|images|videos)\s+(.+)$/);
			target.push(media
				? { kind: "variable", name: media[1], mediaSize: parseMediaSizeOptions(media[1], media[2]) }
				: { kind: "variable", name: variable(name) });
		}
	}
	literal(template.slice(offset));
	if (condition) throw new Error("Missing closing condition ([/if] or {{/if}}).");
	return root;
}

// Restrict frontmatter to flat Obsidian properties. This also makes duplicate keys
// detectable before host YAML parsers can silently replace them.
function checkYamlSource(source: string): void {
	const keys = new Set<string>();
	let blockScalar = false;
	for (const line of source.split(/\r?\n/)) {
		if (!line.trim() || /^\s*#/.test(line)) continue;
		if (!/^\s/.test(line)) {
			blockScalar = false;
			if (!line.startsWith("- ")) {
				const match = line.match(/^([\p{L}\p{N}_ -]+):(?:\s|$)/u);
				if (!match) throw new Error("Use plain property names and a single YAML mapping (without ---).");
				const key = match[1].trimEnd();
				if (keys.has(key)) throw new Error(`Duplicate frontmatter property: ${key}`);
				if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error(`Unsupported property name: ${key}`);
				keys.add(key);
				blockScalar = /:\s*[|>][-+]?\s*(?:#.*)?$/.test(line);
			}
		} else if (blockScalar) continue;
		let quote = "";
		for (let i = 0; i < line.length; i++) {
			const char = line[i];
			if (quote) {
				if (quote === '"' && char === "\\") { i++; continue; }
				if (char === quote) {
					if (quote === "'" && line[i + 1] === "'") i++;
					else quote = "";
				}
			} else if (char === '"' || char === "'") quote = char;
			else if (char === "#" && (i === 0 || /\s/.test(line[i - 1]))) break;
			else if (/[&*!]/.test(char) && (i === 0 || /[\s:[{,]/.test(line[i - 1]))) throw new Error("YAML anchors, aliases and explicit tags are not supported.");
		}
	}
}

function property(value: unknown): Property {
	const scalar = (item: unknown): Scalar => {
		if (item === null || typeof item === "string" || typeof item === "boolean") return item;
		if (typeof item === "number" && Number.isFinite(item)) return item;
		throw new Error("Frontmatter supports text, finite numbers, booleans, null and flat lists. Quote literal dates.");
	};
	return Array.isArray(value) ? value.map(scalar) : scalar(value);
}

function parseFrontmatter(source: string): Properties {
	if (!source.trim()) return Object.create(null) as Properties;
	if (source.length > 100000) throw new Error("Frontmatter template is too large.");
	checkYamlSource(source);
	const parsed: unknown = parseYaml(source);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Frontmatter must be a YAML mapping.");
	const result: Properties = Object.create(null) as Properties;
	const allowed = new Set<string>(DATA_VARIABLES);
	for (const [key, value] of Object.entries(record(parsed))) {
		const parsedValue = property(value);
		const normalize = (item: Scalar): Scalar => typeof item === "string" ? normalizePlaceholders(item, false) : item;
		const checked = Array.isArray(parsedValue) ? parsedValue.map(normalize) : normalize(parsedValue);
		for (const item of Array.isArray(checked) ? checked : [checked]) {
			if (typeof item !== "string") continue;
			let match: RegExpExecArray | null;
			const pattern = /\{\{([^{}]+)\}\}/g;
			while ((match = pattern.exec(item)) !== null) variable(match[1].trim(), allowed);
			if (item.replace(pattern, "").includes("{{")) throw new Error("Invalid frontmatter variable.");
		}
		result[key] = checked;
	}
	return result;
}

export interface CompiledTemplates { body: Token[]; frontmatter: Properties; }
export function compileTemplates(settings: XClipperSettings): CompiledTemplates {
	return {
		body: parseBody(settings.templateMode === "custom" ? settings.noteTemplate : DEFAULT_NOTE_TEMPLATE),
		frontmatter: parseFrontmatter(settings.templateMode === "custom" ? settings.frontmatterTemplate : DEFAULT_FRONTMATTER_TEMPLATE),
	};
}

export function escapeMarkdown(value: string): string {
	return value.replace(/([\\`*_[\]<>#!|~])/g, "\\$1");
}
function destination(url: string): string { return url.replace(/>/g, "%3E").replace(/</g, "%3C"); }
function link(label: string, url: string): string { return `[${escapeMarkdown(label)}](<${destination(url)}>)`; }
function mediaLink(item: MediaResult): string {
	try { return link(`${item.kind === "image" ? "Image" : "Video"} ${item.index}${item.status === "failed" ? " (download failed)" : ""}`, mediaUrl(item.sourceUrl)); }
	catch { return ""; }
}
function renderMedia(item: MediaResult, settings: XClipperSettings, size?: MediaSizeOptions): string {
	const width = size ? mediaDisplayWidth(item, size) : undefined;
	if (item.status === "downloaded" && item.localPath) return `![[${item.localPath}${width ? `|${width}` : ""}]]`;
	if (item.status === "failed") return mediaLink(item);
	if (settings.skippedMediaMode === "omit") return "";
	const remote = mediaLink(item);
	if (settings.skippedMediaMode === "remote" && item.kind === "image" && remote) {
		return `!${width ? remote.replace(/^\[([^\]]*)\]/, `[$1|${width}]`) : remote}`;
	}
	return remote;
}

function frontmatterValues(template: Properties, values: Values): Properties {
	const result: Properties = Object.create(null) as Properties;
	const replace = (value: Scalar): Property | undefined => {
		if (typeof value !== "string") return value;
		const exact = value.match(/^\{\{\s*([a-z_]+)\s*\}\}$/);
		if (exact) {
			const item = values.get(exact[1]);
			return item === "" || item === null || item === undefined || (Array.isArray(item) && !item.length) ? undefined : item;
		}
		return value.replace(/\{\{([^{}]+)\}\}/g, (_match, name: string) => {
			const item = values.get(name.trim());
			if (Array.isArray(item)) throw new Error(`Use [${name.trim()}] as the entire value for a list.`);
			return item === null || item === undefined ? "" : String(item);
		});
	};
	for (const [key, value] of Object.entries(template)) {
		if (Array.isArray(value)) {
			const list: Scalar[] = [];
			for (const item of value) {
				const resolved = replace(item);
				if (Array.isArray(resolved)) throw new Error("Nested frontmatter lists are not supported.");
				if (resolved !== undefined) list.push(resolved);
			}
			result[key] = list;
		} else {
			const resolved = replace(value);
			if (resolved !== undefined) result[key] = resolved;
		}
	}
	if (result.tags !== undefined && (!Array.isArray(result.tags) || result.tags.some((tag) => typeof tag !== "string"))) throw new Error("The tags property must be a list of strings.");
	if (Array.isArray(result.tags)) {
		const tags = normalizeTags(result.tags as string[]);
		if (tags.some((tag) => !isValidTag(tag))) throw new Error("The tags property contains an invalid Obsidian tag.");
		result.tags = tags;
	}
	return result;
}

// Later posts of a thread: a divider, a numbered link to the post, its media and its text.
function renderReplies(data: NoteData, settings: XClipperSettings, size?: MediaSizeOptions): string {
	const replies = data.replies || [];
	return replies.map(({ post, media }, index) => [
		"---", `**${link(`${index + 2}/${replies.length + 1}`, post.url)}**`,
		...media.map((item) => renderMedia(item, settings, size)), escapeMarkdown(post.text),
	].filter(Boolean).join("\n\n")).join("\n\n");
}
function templateTokens(tokens: Token[]): Token[] {
	return tokens.flatMap((token) => token.kind === "if" ? [token, ...templateTokens(token.children)] : [token]);
}

export function renderNote(data: NoteData, settings: XClipperSettings, compiled = compileTemplates(settings)): string {
	const { post } = data;
	const replies = data.replies || [];
	const posts = [post, ...replies.map((item) => item.post)];
	const allSources = posts.flatMap((item) => item.media);
	const allMedia = [...data.media, ...replies.flatMap((item) => item.media)];
	const tags = normalizeTags([...data.manualTags, ...data.autoTags]);
	const saved = data.savedAt.toLocaleString("ja-JP", { year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
	const values: Values = new Map<string, Value>([
		["title", `${replies.length ? "Thread" : "Post"} by ${post.authorName.replace(/[\r\n]+/g, " ")}`], ["post_id", post.id], ["post_url", post.url],
		["author_name", post.authorName], ["author_screen_name", post.authorScreenName], ["author_url", post.authorUrl], ["post_text", posts.map((item) => item.text).filter(Boolean).join("\n\n")],
		["tags", tags], ["manual_tags", normalizeTags(data.manualTags)], ["auto_tags", normalizeTags(data.autoTags)],
		["date_saved", data.savedAt.toISOString()], ["saved_display", saved],
		["downloaded_media_count", allMedia.filter((item) => item.status === "downloaded").length],
	]);
	for (const kind of ["image", "video"] as const) {
		values.set(`${kind}_urls`, allSources.filter((item) => item.kind === kind).map((item) => item.sourceUrl));
		values.set(`${kind}_paths`, allMedia.filter((item) => item.kind === kind && item.status === "downloaded" && item.localPath).map((item) => item.localPath as string));
		values.set(`${kind}_count`, allSources.filter((item) => item.kind === kind).length);
	}
	const frontmatter = frontmatterValues(compiled.frontmatter, values);
	if (replies.length) frontmatter.thread_post_ids = posts.map((item) => item.id);
	if (data.threadIncomplete) frontmatter.thread_incomplete = true;
	const body: Values = new Map([...values].map(([key, value]) => [key, typeof value === "string" ? escapeMarkdown(value) : value]));
	// [post_text] continues with the rest of the thread, so every template can show it.
	const tokens = templateTokens(compiled.body);
	const sizedMedia = tokens.find((token) => token.kind === "variable" && token.name === "media" && token.mediaSize);
	const repliesBody = renderReplies(data, settings, sizedMedia?.kind === "variable" ? sizedMedia.mediaSize : undefined);
	body.set("post_text", [escapeMarkdown(post.text), repliesBody].filter(Boolean).join("\n\n"));
	body.set("tags_inline", tags.map((tag) => `#${tag}`).join(" "));
	body.set("media", data.media.map((item) => renderMedia(item, settings)).filter(Boolean).join("\n\n"));
	for (const kind of ["image", "video"] as const) {
		const items = data.media.filter((item) => item.kind === kind);
		body.set(kind === "image" ? "images" : "videos", items.map((item) => renderMedia(item, settings)).filter(Boolean).join("\n\n"));
		body.set(`${kind}_links`, items.map(mediaLink).filter(Boolean).join("\n\n"));
	}
	body.set("author_line", post.authorName ? `**Author:** ${post.authorUrl ? link(post.authorName.replace(/[\r\n]+/g, " "), post.authorUrl) : escapeMarkdown(post.authorName)}` : "");
	body.set("original_line", `**Original Tweet:** ${link("View on X", post.url)}`);
	body.set("saved_line", `**Saved:** ${saved}`);
	const rows = Object.entries(frontmatter).map(([key, value]) => `| ${escapeMarkdown(key)} | ${escapeMarkdown((Array.isArray(value) ? value.join(", ") : String(value)).replace(/[\r\n]+/g, " "))} |`);
	body.set("properties", rows.length ? ["| Property | Value |", "| --- | --- |", ...rows].join("\n") : "");
	const render = (tokens: Token[]): string => tokens.map((token): string => {
		if (token.kind === "text") return token.text;
		const value = body.get(token.name);
		if (token.kind === "if") return (Array.isArray(value) ? value.length : value) ? render(token.children) : "";
		if (token.mediaSize) {
			const items = token.name === "images" ? data.media.filter((item) => item.kind === "image")
				: token.name === "videos" ? data.media.filter((item) => item.kind === "video") : data.media;
			return items.map((item) => renderMedia(item, settings, token.mediaSize)).filter(Boolean).join("\n\n");
		}
		if (Array.isArray(value)) throw new Error(`Use a display variable instead of the list [${token.name}] in Markdown.`);
		return value === null || value === undefined ? "" : String(value);
	}).join("");
	const hasText = tokens.some((token) => token.kind === "variable" && token.name === "post_text");
	const content = [render(compiled.body), hasText ? "" : repliesBody].filter(Boolean).join("\n\n").replace(/^\n+|\n+$/g, "");
	return `${rows.length ? `---\n${stringifyYaml(frontmatter).trimEnd()}\n---\n\n` : ""}${content}\n`;
}

export function previewData(settings: XClipperSettings, variant = "media"): NoteData {
	const dimensions = variant === "unknown" ? {} : variant === "portrait" ? { width: 720, height: 1280 }
		: variant === "square" ? { width: 1080, height: 1080 } : { width: 1280, height: 720 };
	const shared = variant === "media" || variant === "quotes";
	const media: SourceMedia[] = variant === "text" ? [] : [
		{ kind: "video", sourceUrl: "https://video.twimg.com/example.mp4", index: 1, ...dimensions },
		{ kind: "image", sourceUrl: "https://pbs.twimg.com/media/example.jpg", index: 2, ...(shared ? { width: 720, height: 1280 } : dimensions) },
	];
	return {
		post: { id: "123456789", url: "https://x.com/example/status/123456789", authorName: variant === "quotes" ? 'Example "Artist"' : "Example Author", authorScreenName: "example", authorUrl: "https://x.com/example", text: "Example post content.\nA second line with #tools.", media },
		media: media.map((item) => (item.kind === "image" ? settings.downloadImages : settings.downloadVideos)
			? { ...item, status: "downloaded", localPath: `X_Posts/attachments/example.${item.kind === "image" ? "jpg" : "mp4"}` }
			: { ...item, status: "skipped" }),
		manualTags: variant === "quotes" ? [] : ["bookmarks"], autoTags: variant === "quotes" ? [] : ["tools"], savedAt: new Date("2026-01-01T12:00:00.000Z"),
	};
}
