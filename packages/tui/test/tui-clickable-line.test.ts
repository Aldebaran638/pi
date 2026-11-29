import assert from "node:assert/strict";
import { it } from "node:test";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

it("highlights the rendered mouse target and still activates it on click", async () => {
	const terminal = new VirtualTerminal(40, 12);
	const tui = new TuiMainScreen(terminal);
	const normal = "\x1b[33m ↻ \x1b[39m";
	const highlighted = `\x1b[7m${normal}\x1b[27m`;
	let hovered = false;
	let clicks = 0;
	tui.addChild({
		render: () => ["editor", `${hovered ? highlighted : normal} session`],
		invalidate: () => {},
	});
	tui.setClickableLine({
		prefixes: [normal, highlighted],
		onHover: (value) => {
			hovered = value;
			tui.requestRender();
		},
		onClick: () => {
			clicks++;
		},
	});
	terminal.write("\x1b[4;1H");
	try {
		tui.start();
		await terminal.waitForRender();
		const cursor = terminal.getCursorPosition();
		const row = cursor.y + 1;
		const cursorReport = `\x1b[${row};${cursor.x + 1}R`;

		terminal.sendInput(`\x1b[<35;1;${row - 1}M`);
		terminal.sendInput(cursorReport);
		assert.equal(hovered, false);

		terminal.sendInput(`\x1b[<35;1;${row}M`);
		terminal.sendInput(cursorReport);
		await terminal.waitForRender();
		assert.equal(hovered, true);
		assert.equal(clicks, 0);

		terminal.sendInput(`\x1b[<0;3;${row}m`);
		terminal.sendInput(cursorReport);
		assert.equal(clicks, 1);

		terminal.sendInput(`\x1b[<35;4;${row}M`);
		assert.equal(hovered, false);
	} finally {
		tui.stop();
	}
});

it("ignores delayed clicks after a target is removed or an overlay opens", async () => {
	const terminal = new VirtualTerminal(40, 12);
	const tui = new TuiMainScreen(terminal);
	let clicks = 0;
	const target = { prefixes: ["refresh"], onHover: () => {}, onClick: () => clicks++ };
	const inputs: string[] = [];
	const editor = {
		render: () => ["editor", "refresh session"],
		invalidate: () => {},
		handleInput: (data: string) => inputs.push(data),
	};
	tui.addChild(editor);
	tui.setFocus(editor);
	tui.setClickableLine(target);
	try {
		tui.start();
		await terminal.waitForRender();
		const { x, y } = terminal.getCursorPosition();
		const report = `\x1b[${y + 1};${x + 1}R`;
		terminal.sendInput(`\x1b[<0;1;${y + 1}m`);
		tui.setClickableLine(undefined);
		terminal.sendInput(report);
		assert.equal(clicks, 0);
		terminal.sendInput("k");
		assert.deepEqual(inputs, ["k"]);

		tui.setClickableLine(target);
		tui.showOverlay({ render: () => ["dialog"], invalidate: () => {} });
		terminal.sendInput(`\x1b[<0;1;${y + 1}m`);
		terminal.sendInput(report);
		assert.equal(clicks, 0);
		tui.hideOverlay();
		tui.setClickableLine(undefined);
		await terminal.waitForRender();
		assert.equal(
			terminal.getViewport().some((line) => line.includes("refresh session")),
			true,
		);
	} finally {
		tui.stop();
	}
});

it("disables mouse reporting on stop and restores its target on restart", async () => {
	const terminal = new VirtualTerminal(40, 12);
	const writes: string[] = [];
	const originalWrite = terminal.write.bind(terminal);
	terminal.write = (data) => {
		writes.push(data);
		originalWrite(data);
	};
	const tui = new TuiMainScreen(terminal);
	tui.addChild({ render: () => ["refresh session"], invalidate: () => {} });
	tui.setClickableLine({ prefixes: ["refresh"], onHover: () => {}, onClick: () => {} });
	try {
		tui.start();
		await terminal.waitForRender();
		tui.stop();
		assert.ok(writes.includes("\x1b[?1003l\x1b[?1006l"));
		writes.length = 0;
		tui.start();
		await terminal.waitForRender();
		assert.ok(writes.includes("\x1b[?1006h\x1b[?1003h"));
	} finally {
		tui.stop();
	}
});
