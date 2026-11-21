import assert from "node:assert/strict";
import { it } from "node:test";
import { TUI } from "../src/tui.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

it("highlights the rendered mouse target and still activates it on click", async () => {
	const terminal = new VirtualTerminal(40, 12);
	const tui = new TUI(terminal);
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
