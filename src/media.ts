import { requestUrl, TFile, normalizePath } from "obsidian";
import type { Vault } from "obsidian";
import type { XClipperSettings } from "./constants";
import { errorMessage } from "./types";
import type { MediaResult, PostData, SourceMedia } from "./types";

export function mediaUrl(value: string): string {
	const url = new URL(value);
	if (url.protocol !== "https:" || url.username || url.password || url.port || !(url.hostname === "twimg.com" || url.hostname.endsWith(".twimg.com"))) throw new Error("Media URL must use HTTPS on a trusted twimg.com host");
	return url.href;
}
// Without name=orig, X serves photos at its medium size (1200px at most).
function originalImageUrl(value: string): string {
	const url = new URL(value);
	if (url.hostname === "pbs.twimg.com" && url.pathname.startsWith("/media/")) url.searchParams.set("name", "orig");
	return url.href;
}
function extension(item: SourceMedia, contentType: string, url: string): string {
	const mime = contentType.split(";")[0].trim().toLowerCase();
	const formats: Record<string, string> = item.kind === "image"
		? { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif" }
		: { "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov" };
	if (Object.prototype.hasOwnProperty.call(formats, mime)) return formats[mime];
	if (!mime || mime === "application/octet-stream") {
		const parsed = new URL(url);
		const ext = (parsed.searchParams.get("format") || parsed.pathname.split(".").pop() || "").toLowerCase();
		const allowed = item.kind === "image" ? ["jpg", "jpeg", "png", "gif", "webp", "avif"] : ["mp4", "webm", "mov"];
		if (allowed.includes(ext)) return ext === "jpeg" ? "jpg" : ext;
	}
	throw new Error(`Unexpected media content type: ${mime || "missing"}`);
}
export type MediaRequest = (url: string) => Promise<{ status: number; headers: Record<string, string>; arrayBuffer: ArrayBuffer }>;
export async function downloadMedia(post: PostData, settings: XClipperSettings, vault: Vault, ensureFolder: (path: string) => Promise<void>, request: MediaRequest = (url) => requestUrl({ url, method: "GET" })): Promise<{ items: MediaResult[]; createdFiles: TFile[] }> {
	const items: MediaResult[] = [];
	const createdFiles: TFile[] = [];
	const folder = normalizePath(settings.postsFolder ? `${settings.postsFolder}/attachments` : "attachments");
	for (const item of post.media) {
		if (!(item.kind === "image" ? settings.downloadImages : settings.downloadVideos)) { items.push({ ...item, status: "skipped" }); continue; }
		try {
			const trustedUrl = mediaUrl(item.sourceUrl);
			const url = item.kind === "image" ? originalImageUrl(trustedUrl) : trustedUrl;
			const response = await request(url);
			if (response.status >= 400) throw new Error(`Media server returned ${response.status}`);
			const type = Object.entries(response.headers).find(([name]) => name.toLowerCase() === "content-type")?.[1] || "";
			const ext = extension(item, type, url);
			const buffer = response.arrayBuffer;
			if (!buffer.byteLength) throw new Error("Media response is empty");
			await ensureFolder(folder);
			const base = `${folder}/post_${post.id}_${item.kind}_${item.index}`;
			let saved: TFile | undefined;
			for (let suffix = 0; suffix < 100; suffix++) {
				const path = `${base}${suffix ? `_${suffix}` : ""}.${ext}`;
				if (vault.getAbstractFileByPath(path)) continue;
				try { saved = await vault.createBinary(path, buffer); break; }
				catch (error) { if (!vault.getAbstractFileByPath(path)) throw error; }
			}
			if (!saved) throw new Error("Could not find an unused media filename");
			createdFiles.push(saved);
			items.push({ ...item, status: "downloaded", localPath: saved.path });
		} catch (error) { items.push({ ...item, status: "failed", error: errorMessage(error) }); }
	}
	return { items, createdFiles };
}
