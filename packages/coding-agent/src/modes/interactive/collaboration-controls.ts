import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import type { AgentSession } from "../../core/agent-session.ts";
import type { ExtensionUIContext } from "../../core/extensions/index.ts";
import type { QuestionAnswer, QuestionDraft, QuestionHandler, QuestionRequest } from "../../core/questions.ts";
import type { ToolUseAction } from "../../core/tool-use.ts";

const PLAN_STATE = "collaboration-plan-state";
export const QUESTION_TRANSCRIPT = "collaboration-question";
const READ_TOOLS = new Set(["read", "find", "grep", "ls"]);
const READ_COMMANDS = new Set(["pwd", "git --no-optional-locks -c core.fsmonitor=false status --short"]);
const PLAN_PROMPT = [
	"Plan mode is active. Investigate without changing files. Use read, find, grep, ls or the exact Bash command 'pwd' or 'git --no-optional-locks -c core.fsmonitor=false status --short'.",
	"Before submitting a plan, make sure you fully understand the user's requirements and have resolved every open question that affects the scope, behavior, or implementation. Investigate what you can resolve yourself. Use tool_use question.ask to clarify requirements or get decisions from the user. Wait for the answers and incorporate them before submitting. If a question is skipped or cancelled and the decision is still needed, keep the plan in progress.",
	"Submit a complete plan that can be implemented as soon as the user approves it. Do not leave open questions, choices for the user to make later, or placeholders such as 'pending your decision' in the submitted plan. Call tool_use plan.submit with the full Markdown in its own tool batch. Wait for the user's approval before executing.",
].join("\n\n");

const QuestionParameters = Type.Object(
	{
		question: Type.String({ minLength: 1, maxLength: 4096 }),
		options: Type.Optional(
			Type.Array(
				Type.Object(
					{
						label: Type.String({ minLength: 1, maxLength: 100 }),
						description: Type.Optional(Type.String({ maxLength: 500 })),
					},
					{ additionalProperties: false },
				),
				{ minItems: 2, maxItems: 8 },
			),
		),
		delivery: Type.Optional(Type.Union([Type.Literal("foreground"), Type.Literal("background")])),
		multiSelect: Type.Optional(
			Type.Boolean({ description: "Allow multiple options to be selected. Default false." }),
		),
	},
	{ additionalProperties: false },
);
type Question = Static<typeof QuestionParameters>;
type Answer = QuestionAnswer;
type AskedQuestion = Question & { id: string; delivery: NonNullable<Question["delivery"]>; batch?: string };
type PendingQuestion = AskedQuestion & {
	sessionId: string;
	answer?: Exclude<Answer, { status: "deferred" }>;
	deferred?: boolean;
	draft?: QuestionDraft;
};
export type QuestionTranscript =
	| (AskedQuestion & { stage: "asked" })
	| (Pick<AskedQuestion, "id" | "question" | "delivery"> & { stage: "deferred"; draft: QuestionDraft })
	| (Pick<AskedQuestion, "id" | "question" | "delivery"> & {
			stage: "resolved";
			result: Exclude<Answer, { status: "deferred" }>;
	  });
export type ModelSelection = { model?: string; thinkingLevel?: ThinkingLevel };
type PlanState = {
	active: boolean;
	normal?: ModelSelection;
	normalTools?: string[];
	// 每种模式各自记住的手选模型; 审阅选定的执行模型只在本次执行用, 结束恢复 normal。
	planSelection?: ModelSelection;
	execution?: ModelSelection;
	plan?: { id: string; markdown: string; stale?: boolean };
};

export type BackgroundQuestionSummary = { id: string; question: string; deferred: boolean; batch?: string };

/** The ordinary dialogs and status updates used alongside the question handler. */
export type CollaborationUIContext = Pick<ExtensionUIContext, "select" | "editor" | "notify"> & {
	askQuestions?(
		requests: readonly QuestionRequest[],
		options?: { signal?: AbortSignal },
	): Promise<Answer[] | undefined>;
	setBackgroundQuestions?(questions: BackgroundQuestionSummary[]): void;
	setStatus(key: string, text: string | undefined, tone?: "warning" | "muted"): void;
	reviewPlan?(options: string[], normal: ModelSelection): Promise<{ choice?: string; execution?: ModelSelection }>;
};

export class CollaborationControls {
	private readonly ui: CollaborationUIContext;
	private readonly changed: () => void;
	private readonly askQuestion: QuestionHandler;
	private readonly states = new Map<string, PlanState>();
	private readonly questions = new Map<string, PendingQuestion>();
	private readonly offered = new Set<string>();
	private session?: AgentSession;
	private reviewing = false;
	private suspended = false;
	private releasedReview = false;
	private transitioning = false;
	private questionPanel = false;
	private foreground = false;
	private closed = false;

	constructor(ui: CollaborationUIContext, changed: () => void, askQuestion: QuestionHandler) {
		this.ui = ui;
		this.changed = changed;
		this.askQuestion = askQuestion;
	}

	get active(): boolean {
		return this.session ? this.state(this.session).active : false;
	}

	get canWake(): boolean {
		return !this.reviewing && !this.questionPanel && !this.transitioning && !this.closed;
	}

	async attach(session: AgentSession): Promise<void> {
		this.session = session;
		// Only a review released for a switch is offered again; a plain reopen must not add a round.
		const reopen = this.releasedReview;
		this.releasedReview = false;
		this.suspended = false;
		this.offered.clear();
		if (!this.states.has(session.sessionId)) {
			for (const entry of session.sessionManager.getBranch()) {
				if (entry.type !== "custom" || entry.customType !== QUESTION_TRANSCRIPT) continue;
				const question = entry.data as QuestionTranscript;
				if (question.stage === "asked") {
					// A foreground question whose turn died with the process must keep waiting. It becomes
					// answerable from the board instead of asking again and losing the batch or the draft.
					this.questions.set(question.id, { ...question, sessionId: session.sessionId });
				} else if (question.stage === "deferred") {
					const pending = this.questions.get(question.id);
					if (pending) {
						pending.deferred = true;
						pending.draft = question.draft;
					}
				} else if (question.stage === "resolved") this.questions.delete(question.id);
			}
			const record = session.sessionManager
				.getEntries()
				.findLast((entry) => entry.type === "custom" && entry.customType === PLAN_STATE);
			const saved = record?.type === "custom" ? (record.data as PlanState | undefined) : undefined;
			this.states.set(session.sessionId, saved ?? { active: false });
			const profile = session.settingsManager.getSettings().collaboration;
			try {
				if (!saved) {
					const hasConversation = session.sessionManager.getEntries().some((entry) => entry.type === "message");
					// A resumed conversation already has its effective model and thinking level from the transcript.
					if (!hasConversation) await this.applySelection(session, profile?.normal);
					this.save(session);
				}
			} catch (error) {
				this.ui.notify(String(error), "error");
			}
		}
		// The transcript restores the last effective model, including temporary choices.
		if (this.state(session).active) this.restrictTools(session);
		this.updateStatus();
		// A plan still waiting for approval is offered again, so releasing the dialog on a switch keeps it.
		if (reopen && session.isIdle)
			setImmediate(() => {
				if (this.session !== session || this.closed) return;
				void this.review(session, false).catch((error: unknown) => this.ui.notify(String(error), "error"));
			});
	}

	actions(session: AgentSession): [string, ToolUseAction][] {
		return [
			[
				"question.ask",
				{
					description: [
						"Ask one question or group related decisions in questions (2-8 questions; set delivery on the whole group).",
						"Supply options for single choice, multiSelect for multiple choices, or omit options for free text.",
						"Foreground waits; background returns an ID for later delivery.",
						"Every question states what it blocks (impact), the recommended answer, the alternatives, and which independent work continues meanwhile.",
					].join(" "),
					parameters: Type.Union([
						QuestionParameters,
						Type.Object(
							{
								delivery: QuestionParameters.properties.delivery,
								questions: Type.Array(Type.Omit(QuestionParameters, ["delivery"]), {
									minItems: 2,
									maxItems: 8,
								}),
							},
							{ additionalProperties: false },
						),
					]),
					execute: async (input, signal) => {
						// createToolUse validates the single-question or batch schema before dispatch.
						const items = (input.questions ?? [input]) as Question[];
						if (items.some((item) => !item.question.trim())) throw new Error("Question text is empty");
						if (items.length > 1 && input.delivery === "background") {
							const batch = randomUUID();
							const ids = items.map((item, index) => {
								const question: AskedQuestion = {
									...item,
									batch,
									id: randomUUID(),
									delivery: "background",
									question: `(${index + 1}/${items.length}) ${item.question}`,
								};
								session.appendCustomEntry(QUESTION_TRANSCRIPT, {
									...question,
									stage: "asked",
								} satisfies QuestionTranscript);
								this.questions.set(question.id, { ...question, sessionId: session.sessionId });
								return question.id;
							});
							this.updateStatus();
							return { status: "pending", ids };
						}
						const answers: Answer[] = [];
						// A remote UI that supports the whole batch collects every answer before returning.
						const batch =
							items.length > 1 && items.every((item) => (item.delivery ?? "foreground") === "foreground")
								? await this.askBatch(session, items, signal)
								: undefined;
						if (batch) return { answers: batch };
						for (const [index, item] of items.entries()) {
							const question: AskedQuestion = {
								...item,
								id: randomUUID(),
								delivery: item.delivery ?? "foreground",
								question:
									items.length === 1 ? item.question : `(${index + 1}/${items.length}) ${item.question}`,
							};
							if (question.delivery === "foreground" && this.foreground)
								throw new Error("Another foreground question is already open");
							session.appendCustomEntry(QUESTION_TRANSCRIPT, {
								...question,
								stage: "asked",
							} satisfies QuestionTranscript);
							if (question.delivery === "background") {
								this.questions.set(question.id, { ...question, sessionId: session.sessionId });
								this.updateStatus();
								return { status: "pending", id: question.id };
							}
							this.foreground = true;
							try {
								const answer = await this.ask(question, signal);
								this.recordAnswer(session, question, answer);
								answers.push(answer);
								if (answer.status === "cancelled") break;
							} finally {
								this.foreground = false;
							}
						}
						return items.length === 1 ? answers[0] : { answers };
					},
				},
			],
			[
				"plan.submit",
				{
					description:
						"Submit the complete Markdown plan for approval in plan mode. Resolve all open questions and decisions before calling this tool. The submitted plan must be ready to implement upon approval. Call this tool alone.",
					parameters: Type.Object(
						{ markdown: Type.String({ minLength: 1, maxLength: 65_536 }) },
						{ additionalProperties: false },
					),
					terminate: true,
					execute: ({ markdown }) => {
						const state = this.state(session);
						if (!state.active || typeof markdown !== "string" || !markdown.trim())
							throw new Error("A non-empty plan requires plan mode");
						state.plan = { id: randomUUID(), markdown };
						this.save(session);
						return { status: "submitted", id: state.plan.id };
					},
				},
			],
		];
	}

	prompt(session: AgentSession): string | undefined {
		return this.state(session).active ? PLAN_PROMPT : undefined;
	}

	checkPlanTool(
		session: AgentSession,
		outerTool: string,
		tool: string,
		input: Record<string, unknown>,
	): string | undefined {
		if (outerTool === "tool_use" && tool === "plan.submit" && !this.state(session).active)
			return "Enter plan mode before submitting a plan";
		if (!this.state(session).active) return undefined;
		if (outerTool === "tool_use") {
			if (["question.ask", "plan.submit", "terminal.list", "terminal.read", "permission.explain"].includes(tool))
				return undefined;
		} else if (session.isBuiltInTool(tool)) {
			if (
				READ_TOOLS.has(tool) ||
				(tool === "bash" && typeof input.command === "string" && READ_COMMANDS.has(input.command.trim()))
			)
				return undefined;
		}
		return `Plan mode blocks ${tool}. Use a read-only tool or leave plan mode.`;
	}

	async command(argument: string): Promise<void> {
		const session = this.session;
		if (!session) return;
		// Leaving plan mode only widens the tool set, so it must not wait for a running turn.
		const leaving = !argument && this.state(session).active;
		if (!leaving && (!session.isIdle || !this.canWake)) {
			this.ui.notify("Wait for the current turn to finish", "warning");
			return;
		}
		if (leaving && (this.closed || this.transitioning)) {
			this.ui.notify("Wait for the current turn to finish", "warning");
			return;
		}
		try {
			if (argument === "review") {
				await this.review(session, true);
				return;
			}
			const enable = !!argument || !this.state(session).active;
			await this.setMode(session, enable);
			if (argument) await session.prompt(argument);
		} catch (error) {
			this.ui.notify(String(error), "error");
		}
	}

	onSettled(session: AgentSession): void {
		setImmediate(() => {
			if (
				this.closed ||
				session !== this.session ||
				!session.isIdle ||
				this.questionPanel ||
				this.hasAnswers(session)
			)
				return;
			void this.review(session, false).catch((error: unknown) => this.ui.notify(String(error), "error"));
		});
	}

	onUserInput(session: AgentSession): void {
		const { active, plan } = this.state(session);
		if (!active || !plan || plan.stale) return;
		plan.stale = true;
		this.save(session);
	}

	/** Stop offering the plan for review in this process, so a switch is not held by an idle dialog. */
	suspendReview(): void {
		this.suspended = true;
		this.releasedReview = true;
		this.offered.clear();
	}

	/** A remote board selects one stable ID. Never fall back to another question for a stale selection. */
	async openQuestions(id?: string): Promise<void> {
		const session = this.session;
		if (!session || this.questionPanel || this.foreground) return;
		this.questionPanel = true;
		try {
			while (session === this.session) {
				const pending = this.pending(session);
				let question: PendingQuestion | undefined;
				if (id !== undefined) {
					question = pending.find((item) => item.id === id);
				} else {
					if (!pending.length) {
						await this.ui.select("Background questions", ["No pending questions"]);
						return;
					}
					const labels = pending.map(
						(item, index) => `${index + 1}. ${safeText(item.question)}${item.deferred ? " (answer later)" : ""}`,
					);
					const choice = await this.ui.select("Background questions", labels);
					question = pending[labels.indexOf(choice ?? "")];
				}
				if (!question || session !== this.session) return;
				if (question.batch && this.ui.askQuestions) {
					const group = pending.filter((item) => item.batch === question.batch);
					if (group.length > 1) {
						const answers = await this.ui.askQuestions(group.map(batchRequest));
						if (session !== this.session || this.closed || answers?.length !== group.length) return;
						// 逐题作答与跳过可以混在同一批；只有整批暂存或整批取消才是统一状态。
						const statuses = answers.map((answer) => answer.status);
						const deferred = statuses.every((status) => status === "deferred");
						const cancelled = statuses.every((status) => status === "cancelled");
						if (statuses.includes("deferred") && !deferred) return;
						if (
							!deferred &&
							!cancelled &&
							statuses.some((status) => status !== "answered" && status !== "skipped")
						)
							return;
						for (const [index, item] of group.entries()) {
							const answer = answers[index];
							this.recordAnswer(session, item, answer);
							if (answer.status === "deferred") {
								item.deferred = true;
								item.draft = answer.draft;
							} else if (answer.status === "cancelled") this.questions.delete(item.id);
							else item.answer = answer;
						}
						if (answers.some((answer) => answer.status === "answered")) this.onUserInput(session);
						return;
					}
				}
				const answer = await this.ask(question);
				if (session !== this.session || this.closed) return;
				if (answer.status === "cancelled") {
					if (id !== undefined) return;
					continue;
				}
				this.recordAnswer(session, question, answer);
				if (answer.status === "deferred") {
					question.deferred = true;
					question.draft = answer.draft;
					if (id !== undefined) return;
					this.updateStatus();
					continue;
				}
				question.answer = answer;
				const plan = this.state(session).plan;
				if (answer.status === "answered" && plan && this.state(session).active) {
					plan.stale = true;
					this.save(session);
				}
				if (id !== undefined || !this.pending(session).length) return;
			}
		} finally {
			this.questionPanel = false;
			this.updateStatus();
			this.changed();
		}
	}

	answers(session: AgentSession, queued: ReadonlySet<string>) {
		return [...this.questions.values()].flatMap((question) =>
			question.sessionId === session.sessionId && question.answer && !queued.has(question.id)
				? [{ id: question.id, question: question.question, ...question.answer }]
				: [],
		);
	}

	markAnswersDelivered(ids: string[]): void {
		for (const id of ids) if (this.questions.get(id)?.answer) this.questions.delete(id);
	}

	shutdown(): void {
		this.closed = true;
		this.questions.clear();
	}

	private hasAnswers(session: AgentSession): boolean {
		return [...this.questions.values()].some(
			(question) => question.sessionId === session.sessionId && !!question.answer,
		);
	}

	private pending(session: AgentSession): PendingQuestion[] {
		return [...this.questions.values()].filter(
			(question) => question.sessionId === session.sessionId && !question.answer,
		);
	}

	private recordAnswer(
		session: AgentSession,
		{ id, question, delivery, ...rest }: AskedQuestion,
		result: Answer,
	): void {
		// Released for a handoff: nothing is recorded as an answer, so the question is still open
		// and comes back on the board after the switch instead of being lost.
		if (result.status === "released") {
			this.questions.set(id, { ...rest, id, question, delivery, sessionId: session.sessionId });
			this.updateStatus();
			return;
		}
		if (result.status === "deferred") {
			session.appendCustomEntry(QUESTION_TRANSCRIPT, {
				id,
				question,
				delivery,
				stage: "deferred",
				draft: result.draft,
			} satisfies QuestionTranscript);
			return;
		}
		session.appendCustomEntry(QUESTION_TRANSCRIPT, {
			id,
			question,
			delivery,
			stage: "resolved",
			result,
		} satisfies QuestionTranscript);
	}

	private async ask(question: AskedQuestion & { draft?: QuestionDraft }, signal?: AbortSignal): Promise<Answer> {
		if (signal?.aborted) return { status: "cancelled" };
		const canDefer = question.delivery === "background";
		const answer = await this.askQuestion(
			{
				id: question.id,
				question: question.question,
				options: question.options,
				multiSelect: question.multiSelect ?? false,
				canDefer,
				draft: question.draft,
			},
			signal,
		);
		if (signal?.aborted) return { status: "cancelled" };
		// Deferring a foreground tool would end its wait without retaining a pending question.
		if (answer.status === "deferred" && !canDefer) throw new Error("Foreground questions cannot be deferred");
		return answer;
	}

	/** Ask every question at once; the phone may move between them and submits once. */
	private async askBatch(
		session: AgentSession,
		items: Question[],
		signal?: AbortSignal,
	): Promise<Answer[] | undefined> {
		if (this.foreground) throw new Error("Another foreground question is already open");
		if (!this.ui.askQuestions) return undefined;
		const batch = randomUUID();
		const questions: AskedQuestion[] = items.map((item, index) => ({
			...item,
			id: randomUUID(),
			batch,
			delivery: "foreground",
			question: `(${index + 1}/${items.length}) ${item.question}`,
		}));
		for (const question of questions)
			session.appendCustomEntry(QUESTION_TRANSCRIPT, { ...question, stage: "asked" } satisfies QuestionTranscript);
		this.foreground = true;
		try {
			const answers = await this.ui.askQuestions(questions.map(batchRequest), { signal });
			if (!answers) return undefined;
			for (const [index, question] of questions.entries()) {
				const answer = answers[index] ?? { status: "cancelled" as const };
				this.recordAnswer(session, question, answer);
			}
			return answers;
		} finally {
			this.foreground = false;
		}
	}

	private async review(session: AgentSession, manual: boolean): Promise<void> {
		const state = this.state(session);
		const plan = state.plan;
		if (
			this.suspended ||
			!state.active ||
			!plan ||
			plan.stale ||
			!this.isOnCurrentBranch(session, plan.id) ||
			this.reviewing ||
			this.questionPanel ||
			(!manual && this.offered.has(plan.id))
		) {
			if (manual) this.ui.notify("No current plan ready for review", "info");
			return;
		}
		this.reviewing = true;
		this.offered.add(plan.id);
		try {
			const alreadyDisplayed = session.sessionManager
				.getBranch()
				.some(
					(entry) =>
						entry.type === "custom_message" &&
						entry.customType === "proposed-plan" &&
						(entry.details as { planId?: string } | undefined)?.planId === plan.id,
				);
			if (!alreadyDisplayed) {
				await session.sendCustomMessage({
					customType: "proposed-plan",
					content: plan.markdown,
					display: true,
					details: { planId: plan.id },
				});
			}
			while (session === this.session && session.isIdle && !this.closed && state.plan === plan && !plan.stale) {
				const pending = this.pending(session);
				const execute = "Execute the plan";
				const refine = "Continue refining";
				const questions = "Answer or skip pending questions";
				const options = ["Stay in plan mode", pending.length ? questions : execute, refine];
				const review =
					!pending.length && this.ui.reviewPlan
						? await this.ui.reviewPlan(options, state.normal ?? {})
						: { choice: await this.ui.select("Review the proposed plan", options), execution: undefined };
				const choice = review.choice;
				if (
					session !== this.session ||
					!session.isIdle ||
					this.closed ||
					state.plan !== plan ||
					plan.stale ||
					!this.isOnCurrentBranch(session, plan.id)
				)
					return;
				if (choice === questions) {
					await this.openQuestions();
				} else if (choice === refine) {
					const feedback = await this.ui.editor("How should the plan change?");
					if (feedback?.trim() && session === this.session && session.isIdle) {
						plan.stale = true;
						this.save(session);
						await session.prompt(feedback.trim());
					}
					return;
				} else if (choice === execute && !this.pending(session).length) {
					await this.setMode(session, false, review.execution);
					await session.sendCustomMessage(
						{
							customType: "approved-plan",
							content: `The user approved this plan. Execute it in this session.\n\n${plan.markdown}`,
							display: true,
							details: { planId: plan.id },
						},
						{ triggerTurn: true },
					);
					return;
				} else return;
			}
		} finally {
			this.reviewing = false;
			this.changed();
			if (state.plan !== plan) this.onSettled(session);
		}
	}

	/** Remember the model the phone picked in the current mode, so re-entering that mode restores it. */
	noteManualSelection(model?: string, thinkingLevel?: ThinkingLevel): void {
		const session = this.session;
		if (!session) return;
		const selection: ModelSelection = {
			model: model ?? (session.model ? `${session.model.provider}/${session.model.id}` : undefined),
			thinkingLevel: thinkingLevel ?? session.thinkingLevel,
		};
		const state = this.state(session);
		if (state.active) state.planSelection = selection;
		else state.normal = selection;
		this.save(session);
	}

	/** Record the review's execution model so it can be unwound when the run ends. */
	noteExecution(selection: ModelSelection): void {
		const session = this.session;
		if (!session) return;
		const state = this.state(session);
		state.execution = { ...selection };
		this.save(session);
	}

	/** Back to the remembered normal model once the execution run ends, if nobody changed it meanwhile. */
	async restoreNormal(): Promise<boolean> {
		const session = this.session;
		if (!session) return false;
		const state = this.state(session);
		const execution = state.execution;
		if (!execution) return false;
		if (
			execution.model &&
			execution.model !== (session.model ? `${session.model.provider}/${session.model.id}` : undefined)
		)
			return false;
		if (execution.thinkingLevel !== undefined && execution.thinkingLevel !== session.thinkingLevel) return false;
		const profiles = session.settingsManager.getSettings().collaboration;
		await this.applySelection(session, state.normal ?? profiles?.normal);
		delete state.execution;
		this.save(session);
		return true;
	}

	private state(session: AgentSession): PlanState {
		return this.states.get(session.sessionId) ?? { active: false };
	}

	private isOnCurrentBranch(session: AgentSession, planId: string): boolean {
		return session.sessionManager
			.getBranch()
			.some(
				(entry) =>
					entry.type === "custom" &&
					entry.customType === PLAN_STATE &&
					(entry.data as PlanState | undefined)?.plan?.id === planId,
			);
	}

	/** Leave planning with the reviewed profile only if the caller can still commit its proposal. */
	async acceptProposal(
		session: AgentSession,
		execution: ModelSelection | undefined,
		commit: () => void,
	): Promise<void> {
		if (session !== this.session || !this.canWake || !session.isIdle) {
			throw new Error("Plan review is no longer current");
		}
		await this.setMode(session, false, execution, commit);
	}

	private async setMode(
		session: AgentSession,
		active: boolean,
		execution?: ModelSelection,
		commit?: () => void,
	): Promise<void> {
		const state = this.state(session);
		if (state.active === active && !commit) return;
		this.transitioning = true;
		try {
			const profiles = session.settingsManager.getSettings().collaboration;
			if (active) {
				const model = session.model;
				const normal = {
					model: model ? `${model.provider}/${model.id}` : undefined,
					thinkingLevel: session.thinkingLevel,
				};
				try {
					await this.applySelection(session, state.planSelection ?? profiles?.plan);
				} catch (error) {
					// 记住的计划模型已不可用: 报原因的同时清掉死指针, 否则之后每一次进入都会失败。
					if (state.planSelection) delete state.planSelection;
					throw error;
				}
				state.normal = normal;
				state.normalTools = session.getActiveToolNames();
				state.active = true;
				delete state.plan;
				this.restrictTools(session);
			} else {
				const prior = session.model;
				const thinking = session.thinkingLevel;
				try {
					// Reviewing a saved proposal outside plan mode must preserve the current profile by default.
					await this.applySelection(
						session,
						execution ?? (state.active ? (state.normal ?? profiles?.normal) : undefined),
					);
					commit?.();
					if (!state.active) return;
				} catch (error) {
					if (commit && prior && session.model !== prior) await session.setModel(prior, { persist: false });
					if (commit && session.thinkingLevel !== thinking) session.setThinkingLevel(thinking, { persist: false });
					throw error;
				}
				state.active = false;
				if (state.normalTools) session.setActiveToolsByName(state.normalTools);
				// state.normal 保留: 它记录着进入计划模式前的普通模型, 执行结束后要恢复它。
				delete state.normalTools;
			}
			this.states.set(session.sessionId, state);
			this.save(session);
			this.updateStatus();
		} finally {
			this.transitioning = false;
			this.changed();
		}
	}

	private restrictTools(session: AgentSession): void {
		const allowed = new Set(["tool_use", "bash", ...READ_TOOLS]);
		const active = session.getActiveToolNames();
		for (const name of READ_TOOLS) {
			if (session.isBuiltInTool(name)) active.push(name);
		}
		session.setActiveToolsByName(active.filter((name) => allowed.has(name)));
	}

	private async applySelection(session: AgentSession, profile?: ModelSelection): Promise<void> {
		if (!profile) return;
		if (profile.model !== undefined) {
			const separator = profile.model.indexOf("/");
			const model =
				separator > 0
					? session.modelRuntime.getModel(profile.model.slice(0, separator), profile.model.slice(separator + 1))
					: undefined;
			if (!model) throw new Error(`Collaboration model unavailable: ${profile.model}`);
			if (model.id !== session.model?.id || model.provider !== session.model.provider)
				await session.setModel(model, { persist: false });
		}
		if (profile.thinkingLevel !== undefined) session.setThinkingLevel(profile.thinkingLevel, { persist: false });
	}

	private save(session: AgentSession): void {
		session.sessionManager.appendCustomEntry(PLAN_STATE, structuredClone(this.state(session)));
	}

	private updateStatus(): void {
		this.ui.setStatus("collaboration-mode", this.active ? "Plan" : undefined);
		const questions = this.session ? this.pending(this.session) : [];
		this.ui.setBackgroundQuestions?.(
			questions.map(({ id, question, deferred, batch }) => ({ id, question, deferred: !!deferred, batch })),
		);
		const pending = questions.length;
		this.ui.setStatus("background-questions", `questions (${pending})`, pending ? "warning" : "muted");
	}
}

function batchRequest(question: AskedQuestion): QuestionRequest {
	return { ...question, multiSelect: question.multiSelect ?? false, canDefer: question.delivery === "background" };
}

function safeText(value: string): string {
	return stripVTControlCharacters(value);
}
