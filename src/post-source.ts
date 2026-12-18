import { record } from "./constants";
import { errorMessage } from "./types";
import type { PostData, PostReference, SourceMedia, ThreadData } from "./types";

const POST_HOSTS = new Set(["x.com", "www.x.com", "mobile.x.com", "m.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com", "m.twitter.com"]);
export function parsePostUrl(input: string): PostReference | null {
	try {
		const url = new URL(input.trim());
		if (!["https:", "http:"].includes(url.protocol) || !POST_HOSTS.has(url.hostname) || url.username || url.password || url.port) return null;
		const match = url.pathname.match(/^\/(?:([A-Za-z0-9_]{1,50})\/status|i\/web\/status)\/(\d+)(?:\/(?:photo|video)\/\d+)?\/?$/);
		return match ? { screenName: match[1] === "i" ? "" : match[1] || "", statusId: match[2] } : null;
	} catch { return null; }
}
// What the user types: a post URL, or just the post ID. The API returns the author.
export function parsePostInput(input: string): PostReference | null {
	const id = input.trim();
	return /^\d{1,20}$/.test(id) ? { screenName: "", statusId: id } : parsePostUrl(input);
}
function list(value: unknown): unknown[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw new Error("Invalid media list in API response");
	return value;
}
function mediaItem(value: unknown, kind?: SourceMedia["kind"]): SourceMedia {
	const item = record(value);
	const type = kind || (item.type === "photo" || item.type === "image" ? "image" : item.type === "video" || item.type === "gif" ? "video" : undefined);
	if (!type || typeof item.url !== "string" || !item.url) throw new Error("Invalid media item in API response");
	const size = record(item.size);
	const width = item.width ?? size.width;
	const height = item.height ?? size.height;
	const dimension = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 1000000;
	return {
		kind: type, sourceUrl: item.url, index: 0,
		...(dimension(width) && dimension(height) ? { width, height } : {}),
	};
}
export function normalizePostResponse(value: unknown, provider: "fx" | "vx", reference: PostReference): PostData {
	const root = record(value);
	if (typeof root.code === "number" && root.code >= 400) throw new Error(`API error ${root.code}`);
	const post = provider === "fx" ? record(root.tweet) : root;
	const media = record(post.media);
	let items: SourceMedia[];
	if (provider === "vx") items = list(post.media_extended).map((item) => mediaItem(item));
	else if (Array.isArray(media.all) && media.all.length) items = media.all.map((item) => mediaItem(item));
	else items = [...list(media.photos).map((item) => mediaItem(item, "image")), ...list(media.videos).map((item) => mediaItem(item, "video"))];
	if ((post.text !== undefined && typeof post.text !== "string") || (typeof post.text !== "string" && !items.length)) throw new Error("API response does not contain a valid post");
	const returnedId = provider === "fx" ? post.id : post.tweetID;
	if (returnedId !== undefined && returnedId !== reference.statusId) throw new Error("API returned a different post ID");
	const author = record(post.author);
	const rawHandle = provider === "fx" ? author.screen_name : post.user_screen_name;
	const handle = typeof rawHandle === "string" && /^[A-Za-z0-9_]{1,50}$/.test(rawHandle) ? rawHandle : reference.screenName;
	const rawName = provider === "fx" ? author.name : post.user_name;
	return {
		id: reference.statusId, url: `https://x.com/${handle || "i"}/status/${reference.statusId}`,
		authorName: typeof rawName === "string" && rawName.trim() ? rawName : handle || "Unknown",
		authorScreenName: handle, authorUrl: handle ? `https://x.com/${handle}` : "", text: typeof post.text === "string" ? post.text : "",
		media: items.map((item, index) => ({ ...item, index: index + 1 })),
	};
}
export type PostRequest = (url: string) => Promise<{ status: number; json: unknown }>;
type Delay = (ms: number) => Promise<void>;
const wait: Delay = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

// One retry for network errors, timeouts, rate limits and server errors.
async function requestPost<T>(url: string, request: PostRequest, delay: Delay, read: (json: unknown) => T): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		let transient = true;
		try {
			const response = await request(url);
			const code = record(response.json).code;
			const status = typeof code === "number" && code >= 400 ? code : response.status;
			transient = status === 408 || status === 429 || status >= 500;
			if (status >= 400) throw new Error(`Post API returned ${status}`);
			transient = false;
			return read(response.json);
		} catch (error) {
			if (!transient || attempt === 1) throw error;
			await delay(2000);
		}
	}
}
function postApiUrl(provider: "fx" | "vx", reference: PostReference): string {
	return `https://api.${provider}twitter.com/${reference.screenName || "i"}/status/${reference.statusId}`;
}
export async function fetchPostData(reference: PostReference, request: PostRequest, delay: Delay = wait): Promise<PostData> {
	let lastError: unknown = new Error("All API requests failed");
	for (const provider of ["fx", "vx"] as const) {
		try { return await requestPost(postApiUrl(provider, reference), request, delay, (json) => normalizePostResponse(json, provider, reference)); }
		catch (error) { lastError = error; }
	}
	throw lastError;
}

const MAX_THREAD_REQUESTS = 20;
const MAX_THREAD_PARENTS = 50;
const THREAD_DELAY = 500;
interface ThreadPage { posts: ThreadPost[]; unreadable: boolean; }
interface ThreadPost { post: PostData; parentId: string; parentHandle: string; }
const sameHandle = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// The chain around a post, reduced to the consecutive posts by its own author.
function readThread(value: unknown, statusId: string): ThreadPage {
	const root = record(value);
	const thread = Array.isArray(root.thread) && root.thread.length ? root.thread as unknown[] : [root.status];
	const posts = thread.map((item): ThreadPost | undefined => {
		const id = record(item).id;
		if (typeof id !== "string" || !/^\d+$/.test(id)) return undefined;
		const parent = record(record(item).replying_to);
		try {
			return {
				post: normalizePostResponse({ tweet: item }, "fx", { screenName: "", statusId: id }),
				parentId: typeof parent.status === "string" ? parent.status : "",
				parentHandle: typeof parent.screen_name === "string" ? parent.screen_name : "",
			};
		} catch { return undefined; }
	});
	const index = posts.findIndex((item) => item?.post.id === statusId);
	const current = posts[index];
	if (!current) throw new Error("API response does not contain the requested post");
	const own = (item: ThreadPost | undefined): item is ThreadPost => !!item && sameHandle(item.post.authorScreenName, current.post.authorScreenName);
	let start = index;
	let end = index;
	while (own(posts[start - 1])) start--;
	while (own(posts[end + 1])) end++;
	const unreadable = (start > 0 && !posts[start - 1]) || (end < posts.length - 1 && !posts[end + 1]);
	return { posts: posts.slice(start, end + 1).filter(own), unreadable };
}

// FxTwitter returns a limited window, so continue from both ends until nothing new appears.
async function fetchFxThread(reference: PostReference, request: PostRequest, delay: Delay): Promise<ThreadData> {
	const load = (id: string): Promise<ThreadPage> => requestPost(`https://api.fxtwitter.com/2/thread/${id}`, request, delay, (json) => readThread(json, id));
	let { posts, unreadable } = await load(reference.statusId);
	const queried = new Set([reference.statusId]);
	const result = (incomplete?: string): ThreadData => ({ posts: posts.map((item) => item.post), ...(incomplete ? { incomplete } : {}) });
	try {
		for (;;) {
			const first = posts[0];
			const last = posts[posts.length - 1];
			const id = !queried.has(last.post.id) ? last.post.id
				: first.parentId && sameHandle(first.parentHandle, first.post.authorScreenName) ? first.post.id : "";
			if (!id) return result(unreadable ? "some posts are unavailable" : undefined);
			if (id === first.post.id && queried.has(id)) return result("earlier posts are unavailable");
			if (queried.size >= MAX_THREAD_REQUESTS) return result("the thread is too long");
			await delay(THREAD_DELAY);
			queried.add(id);
			const next = await load(id);
			const page = next.posts;
			unreadable = next.unreadable;
			const known = new Set(posts.map((item) => item.post.id));
			const position = page.findIndex((item) => item.post.id === id);
			const fresh = (items: ThreadPost[]): ThreadPost[] => items.filter((item) => !known.has(item.post.id));
			posts = [...(id === first.post.id ? fresh(page.slice(0, position)) : []), ...posts, ...(id === last.post.id ? fresh(page.slice(position + 1)) : [])];
		}
	} catch (error) { return result(errorMessage(error)); }
}

// vxTwitter only names the post being replied to, so later posts cannot be found.
async function fetchVxThread(reference: PostReference, request: PostRequest, delay: Delay): Promise<ThreadData> {
	const load = (target: PostReference): Promise<ThreadPost> => requestPost(postApiUrl("vx", target), request, delay, (json) => {
		const raw = record(json);
		return {
			post: normalizePostResponse(json, "vx", target),
			parentId: typeof raw.replyingToID === "string" && /^\d+$/.test(raw.replyingToID) ? raw.replyingToID : "",
			parentHandle: typeof raw.replyingTo === "string" ? raw.replyingTo : "",
		};
	});
	const posts = [await load(reference)];
	let incomplete = "only posts up to the given link could be retrieved";
	try {
		while (posts[0].parentId && sameHandle(posts[0].parentHandle, posts[0].post.authorScreenName)) {
			if (posts.length > MAX_THREAD_PARENTS) { incomplete = "the thread is too long"; break; }
			await delay(THREAD_DELAY);
			const parent = await load({ screenName: posts[0].parentHandle, statusId: posts[0].parentId });
			if (posts.some((item) => item.post.id === parent.post.id)) break;
			posts.unshift(parent);
		}
	} catch (error) { incomplete = errorMessage(error); }
	return { posts: posts.map((item) => item.post), incomplete };
}
export async function fetchThreadData(reference: PostReference, request: PostRequest, delay: Delay = wait): Promise<ThreadData> {
	try { return await fetchFxThread(reference, request, delay); }
	catch { return fetchVxThread(reference, request, delay); }
}
