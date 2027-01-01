import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { Container } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const words = "one two three four five six seven eight nine ten";

function transcript(count: number): Container {
	const messages = new Container();
	for (let i = 1; i <= count; i++) messages.addChild(new Text(`message ${i} ${words}`, 0, 0));
	return messages;
}

async function open(t: TestContext, messages: Container, width: number) {
	const document = new Container();
	document.addChild(messages);
	const view = new ScrollView(document, { follow: "end", primary: true });
	const terminal = new VirtualTerminal(width, 4);
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
	tui.setLayoutRoot(view);
	tui.start();
	t.after(() => tui.stop({ preserveScreen: true }));
	async function top(columns = terminal.columns) {
		if (columns !== terminal.columns) terminal.resize(columns, terminal.rows);
		tui.renderNow();
		return (await terminal.flushAndGetViewport())[0]?.trimEnd();
	}
	await top();
	return { view, top };
}

// #9110: changing columns rewraps everything above the reader, not just the visible rows.
it("keeps the fourth message at the top across narrow and wide fullscreen frames", async (t) => {
	const { view, top } = await open(t, transcript(10), 30);
	view.scrollTo(6);
	assert.equal(await top(), "message 4 one two three four");
	assert.equal(await top(15), "message 4 one");
	assert.equal(await top(60), `message 4 ${words}`);
	assert.equal(await top(30), "message 4 one two three four");
	assert.equal(view.isFollowingEnd, false);
});

it("preserves a clamped reading position until the reader explicitly follows the tail", async (t) => {
	const messages = transcript(4);
	const { view, top } = await open(t, messages, 15);
	view.scrollTo(8);
	assert.equal(await top(), "message 3 one");
	assert.equal(await top(60), `message 1 ${words}`);
	assert.equal(view.isFollowingEnd, false);
	assert.equal(await top(15), "message 3 one");
	assert.equal(await top(60), `message 1 ${words}`);
	messages.addChild(new Text("message 5", 0, 0));
	assert.equal(await top(), `message 1 ${words}`);
	assert.equal(view.isFollowingEnd, false);
	view.scrollToEnd();
	assert.equal(await top(), `message 2 ${words}`);
	messages.addChild(new Text("message 6", 0, 0));
	assert.equal(await top(), `message 3 ${words}`);
	assert.equal(view.isFollowingEnd, true);
});

it("returns to the same wrapped text after reflow and replaces the anchor on user scroll", async (t) => {
	const messages = new Container();
	messages.addChild(
		new Text("a\nb\nc\nalpha 한글 charlie delta echo foxtrot golf hotel india juliet kilo lima mike", 0, 0),
	);
	messages.addChild(transcript(4));
	const { view, top } = await open(t, messages, 30);
	view.scrollTo(4);
	assert.equal(await top(), "foxtrot golf hotel india");
	assert.equal(await top(15), "echo foxtrot");
	assert.equal(await top(30), "foxtrot golf hotel india");
	assert.equal(await top(15), "echo foxtrot");
	view.scrollBy(1);
	view.scrollBy(-1);
	assert.equal(await top(30), "alpha 한글 charlie delta echo");
});

it("clamps to a real row without starting follow if the anchored message disappeared", async (t) => {
	const messages = transcript(10);
	const { view, top } = await open(t, messages, 15);
	view.scrollTo(32);
	assert.equal(await top(), "message 9 one");
	messages.clear();
	messages.addChild(transcript(5));
	assert.equal(await top(60), `message 2 ${words}`);
	assert.equal(view.isFollowingEnd, false);
});

it("keeps the second blank of a repeated separator after an insertion and rewrap", async (t) => {
	const messages = new Container();
	const separator = new Text("---\n\n\n---", 0, 0);
	messages.addChild(separator);
	messages.addChild(new Text(`message 1 ${words}`, 0, 0));
	messages.addChild(separator);
	messages.addChild(transcript(4));
	const { view, top } = await open(t, messages, 30);
	view.scrollTo(8);
	assert.equal(await top(), "");
	messages.children.unshift(new Text("inserted", 0, 0));
	assert.equal(await top(15), "");
	assert.equal(view.scrollTop, 11);
});
