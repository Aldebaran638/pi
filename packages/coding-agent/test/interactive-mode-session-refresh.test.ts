import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Container, TuiAltScreen, TuiMainScreen, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { afterEach, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { FooterComponent } from "../src/modes/interactive/components/footer.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const directories: string[] = [];
const renderers: Array<TuiMainScreen | TuiAltScreen> = [];

afterEach(async () => {
	for (const renderer of renderers.splice(0)) renderer.stop();
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function createUi(file: string, fullscreen: boolean) {
	initTheme("dark");
	const terminal = new VirtualTerminal(80, 24);
	const renderer = fullscreen ? new TuiAltScreen(terminal) : new TuiMainScreen(terminal);
	renderers.push(renderer);
	const editor = { render: () => ["editor"], invalidate: () => {}, setText: vi.fn() };
	const editorContainer = new Container();
	editorContainer.addChild(editor);
	const session = { isIdle: true, isCompacting: false, isBashRunning: false };
	const ui = {
		isInitialized: true,
		isShuttingDown: false,
		customFooter: undefined,
		refreshingSession: false,
		sessionTailCheckPending: false,
		sessionTail: undefined,
		session,
		sessionManager: { getSessionFile: () => file, getLeafId: () => "old" },
		pendingUserInputs: [] as string[],
		footer: {
			sessionRefreshIcon: "",
			sessionRefreshHovered: false,
			onSessionRefresh: undefined as (() => void) | undefined,
		},
		renderer,
		terminal,
		ui: renderer,
		editor,
		editorContainer,
		handleResumeSession: vi.fn(async (_path: string) => ({ cancelled: false })),
		canRefreshSession(): boolean {
			return (Reflect.get(InteractiveMode.prototype, "canRefreshSession") as (this: typeof ui) => boolean).call(
				this,
			);
		},
		setSessionRefreshIcon(icon: string): void {
			(
				Reflect.get(InteractiveMode.prototype, "setSessionRefreshIcon") as (this: typeof ui, icon: string) => void
			).call(this, icon);
		},
		async checkSessionTail(): Promise<void> {
			await (Reflect.get(InteractiveMode.prototype, "checkSessionTail") as (this: typeof ui) => Promise<void>).call(
				this,
			);
		},
	};
	return ui;
}

it.each([false, true])(
	"detects external session changes and reloads only while idle (fullscreen: %s)",
	async (fullscreen) => {
		const directory = await mkdtemp(join(tmpdir(), "pi-session-refresh-"));
		directories.push(directory);
		const file = join(directory, "session.jsonl");
		await writeFile(file, '{"type":"message","id":"new"}\n');
		const ui = createUi(file, fullscreen);
		await ui.checkSessionTail();
		expect(ui.footer.sessionRefreshIcon).toContain("↻");
		const click = ui.footer.onSessionRefresh;
		expect(click).toBeDefined();

		ui.session.isIdle = false;
		click?.();
		expect(ui.handleResumeSession).not.toHaveBeenCalled();
		ui.session.isIdle = true;
		ui.editorContainer.clear();
		click?.();
		expect(ui.handleResumeSession).not.toHaveBeenCalled();
		ui.editorContainer.addChild(ui.editor);
		ui.renderer.showOverlay({ render: () => ["dialog"], invalidate: () => {} });
		click?.();
		expect(ui.handleResumeSession).not.toHaveBeenCalled();
		ui.renderer.hideOverlay();
		click?.();
		expect(ui.handleResumeSession).toHaveBeenCalledExactlyOnceWith(file);
		await vi.waitFor(() => expect(ui.refreshingSession).toBe(false));

		ui.sessionManager.getLeafId = () => "new";
		await ui.checkSessionTail();
		expect(ui.footer.sessionRefreshIcon).toBe("");
	},
);

it("does not offer refresh while input is pending or when the session file disappears", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-session-refresh-"));
	directories.push(directory);
	const file = join(directory, "session.jsonl");
	await writeFile(file, '{"type":"message","id":"new"}\n');
	const ui = createUi(file, false);
	ui.pendingUserInputs.push("pending prompt");
	await ui.checkSessionTail();
	expect(ui.footer.sessionRefreshIcon).toBe("");
	ui.pendingUserInputs = [];
	await ui.checkSessionTail();
	expect(ui.footer.sessionRefreshIcon).toContain("↻");
	await rm(file);
	await ui.checkSessionTail();
	expect(ui.footer.sessionRefreshIcon).toBe("");
});

it("dispatches a terminal click to the fullscreen footer without replacing the renderer", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-session-refresh-"));
	directories.push(directory);
	const file = join(directory, "session.jsonl");
	await writeFile(file, '{"type":"message","id":"new"}\n');
	const ui = createUi(file, true);
	await ui.checkSessionTail();
	const handleMouse = Reflect.get(FooterComponent.prototype, "handleMouse") as (
		this: typeof ui.footer,
		event: TuiMouseEvent,
	) => { handled?: boolean } | undefined;
	ui.renderer.addChild(ui.editorContainer);
	ui.renderer.addChild({
		render: () => [`${ui.footer.sessionRefreshIcon} session`, "stats"],
		invalidate: () => {},
		handleMouse: (event) => handleMouse.call(ui.footer, event),
	});
	ui.renderer.start();
	await ui.terminal.waitForRender();
	ui.terminal.sendInput("\x1b[<0;2;2M");
	ui.terminal.sendInput("\x1b[<0;2;2m");
	await vi.waitFor(() => expect(ui.handleResumeSession).toHaveBeenCalledExactlyOnceWith(file));
	expect(ui.renderer.mode).toBe("fullscreen");
});

it("routes fullscreen footer clicks only within the refresh icon", () => {
	const footer = { sessionRefreshIcon: " ↻ ", onSessionRefresh: vi.fn() };
	const mouse: TuiMouseEvent = {
		type: "click",
		button: "left",
		x: 1,
		y: 0,
		screenX: 1,
		screenY: 20,
		width: 80,
		height: 2,
		shift: false,
		alt: false,
		ctrl: false,
	};
	const handleMouse = Reflect.get(FooterComponent.prototype, "handleMouse") as (
		this: typeof footer,
		event: TuiMouseEvent,
	) => { handled?: boolean } | undefined;
	expect(handleMouse.call(footer, mouse)).toEqual({ handled: true });
	for (const event of [
		{ ...mouse, x: 4 },
		{ ...mouse, y: 1 },
		{ ...mouse, button: "right" as const },
	]) {
		expect(handleMouse.call(footer, event)).toBeUndefined();
	}
	expect(footer.onSessionRefresh).toHaveBeenCalledOnce();
});
