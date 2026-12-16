export interface PostReference { screenName: string; statusId: string; }
export interface SourceMedia {
	kind: "image" | "video";
	sourceUrl: string;
	index: number;
	width?: number;
	height?: number;
}
export interface PostData {
	id: string;
	url: string;
	authorName: string;
	authorScreenName: string;
	authorUrl: string;
	text: string;
	media: SourceMedia[];
}
export interface MediaResult extends SourceMedia {
	status: "downloaded" | "skipped" | "failed";
	localPath?: string;
	error?: string;
}
export interface ThreadData {
	/** Posts by one author, oldest first. */
	posts: PostData[];
	/** Set when some posts of the thread may be missing. */
	incomplete?: string;
}
export interface ThreadReply { post: PostData; media: MediaResult[]; }
export interface NoteData {
	post: PostData;
	media: MediaResult[];
	/** The posts after the first one, when a whole thread is saved. */
	replies?: ThreadReply[];
	threadIncomplete?: boolean;
	manualTags: string[];
	autoTags: string[];
	savedAt: Date;
}
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
