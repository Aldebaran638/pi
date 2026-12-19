// Defines questions and answers shared by terminal and remote clients.

/** The unfinished selections and editor contents saved when a question is deferred. */
export interface QuestionDraft {
	/** Zero-based indices into the request's options. */
	selectedOptions: number[];
	customAnswer: string;
	text: string;
}

/** A question to display, including its stable transcript ID and any saved draft. */
export interface QuestionRequest {
	id: string;
	question: string;
	options?: { label: string; description?: string }[];
	multiSelect: boolean;
	/** Only background questions may be deferred. */
	canDefer: boolean;
	draft?: QuestionDraft;
}

/** The user's response; answered option numbers are one-based, unlike draft indices. */
export type QuestionAnswer =
	| { status: "answered"; answer: string; option?: number; options?: number[]; customAnswer?: string }
	| { status: "deferred"; draft: QuestionDraft }
	| { status: "cancelled" | "skipped" }
	/** The dialog was released for a handoff: the question stays open and is asked again later. */
	| { status: "released" };

/** Displays a question and resolves its answer; resolve cancelled on dismissal or abort. */
export type QuestionHandler = (request: QuestionRequest, signal?: AbortSignal) => Promise<QuestionAnswer>;
