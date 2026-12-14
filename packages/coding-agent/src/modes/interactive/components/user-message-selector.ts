import { type Component, Container, getKeybindings, Spacer, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";

interface UserMessageItem {
	id: string; // Entry ID in the session
	text: string; // The message text
	timestamp?: string; // Optional timestamp if available
}

/**
 * Custom user message list component with selection
 */
class UserMessageList implements Component {
	private searchQuery = "";
	private filteredMessages(): UserMessageItem[] {
		const query = this.searchQuery.toLowerCase();
		return this.messages.filter((message) => message.text.toLowerCase().includes(query));
	}

	getPaletteView(width: number, maxRows: number): { title: string; query: string; rows: string[]; selectedRow: number; footer?: string[] } {
		const filtered = this.filteredMessages();
		const selectedMessageId = this.messages[this.selectedIndex]?.id;
		const selectedIndex = Math.max(0, filtered.findIndex((message) => message.id === selectedMessageId));
		const startIndex = Math.max(0, Math.min(Math.max(0, selectedIndex) - Math.floor(maxRows / 2), filtered.length - maxRows));
		const visibleMessages = filtered.slice(startIndex, startIndex + maxRows);
		const rows = visibleMessages.map((message) => truncateToWidth(message.text.replace(/\n/g, " ").trim(), width));
		const visibleSelection = filtered.length === 0 ? -1 : Math.min(selectedIndex - startIndex, visibleMessages.length - 1);
		return { title: "Fork from Message", query: this.searchQuery, rows, selectedRow: visibleSelection };
	}

	private messages: UserMessageItem[] = [];
	private selectedIndex: number = 0;
	public onSelect?: (entryId: string) => void;
	public onCancel?: () => void;
	private maxVisible: number = 10; // Max messages visible

	constructor(messages: UserMessageItem[], initialSelectedId?: string) {
		// Store messages in chronological order (oldest to newest)
		this.messages = messages;
		const initialIndex = initialSelectedId ? messages.findIndex((message) => message.id === initialSelectedId) : -1;
		// Start with selected message if provided, else default to the most recent
		this.selectedIndex = initialIndex >= 0 ? initialIndex : Math.max(0, messages.length - 1);
	}

	invalidate(): void {
		// No cached state to invalidate currently
	}

	render(width: number): string[] {
		const lines: string[] = [];
		const messages = this.filteredMessages();

		if (messages.length === 0) {
			lines.push(theme.fg("muted", "  No user messages found"));
			return lines;
		}

		// Calculate visible range with scrolling
		const startIndex = Math.max(
			0,
			Math.min(messages.findIndex((message) => message.id === this.messages[this.selectedIndex]?.id) - Math.floor(this.maxVisible / 2), messages.length - this.maxVisible),
		);
		const endIndex = Math.min(startIndex + this.maxVisible, messages.length);

		// Render visible messages (2 lines per message + blank line)
		for (let i = startIndex; i < endIndex; i++) {
			const message = messages[i];
			const isSelected = message.id === this.messages[this.selectedIndex]?.id;

			// Normalize message to single line
			const normalizedMessage = message.text.replace(/\n/g, " ").trim();

			// First line: cursor + message
			const cursor = isSelected ? theme.fg("accent", "› ") : "  ";
			const maxMsgWidth = width - 2; // Account for cursor (2 chars)
			const truncatedMsg = truncateToWidth(normalizedMessage, maxMsgWidth);
			const messageLine = cursor + (isSelected ? theme.bold(truncatedMsg) : truncatedMsg);

			lines.push(messageLine);

			// Second line: metadata (position in history)
			const position = i + 1;
			const metadata = `  Message ${position} of ${messages.length}`;
			const metadataLine = theme.fg("muted", metadata);
			lines.push(metadataLine);
			lines.push(""); // Blank line between messages
		}

		// Add scroll indicator if needed
		if (startIndex > 0 || endIndex < messages.length) {
			const selectedIndex = messages.findIndex((message) => message.id === this.messages[this.selectedIndex]?.id);
			const scrollInfo = theme.fg("muted", `  (${selectedIndex + 1}/${messages.length})`);
			lines.push(scrollInfo);
		}

		return lines;
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		const filtered = this.filteredMessages();
		// `selectedIndex` indexes the unfiltered list, so read the id from that same list.
		const selectedId = this.messages[this.selectedIndex]?.id;
		const selectedIndex = this.messages.findIndex((message) => message.id === selectedId);
		// Up arrow - go to previous (older) message, wrap to bottom when at top
		if (kb.matches(keyData, "tui.select.up")) {
			if (filtered.length === 0) return;
			const next = selectedIndex < 0 ? 0 : (filtered.findIndex((message) => message.id === selectedId) + filtered.length - 1) % filtered.length;
			this.selectedIndex = this.messages.findIndex((message) => message.id === filtered[next]?.id);
		}
		// Down arrow - go to next (newer) message, wrap to top when at bottom
		else if (kb.matches(keyData, "tui.select.down")) {
			if (filtered.length === 0) return;
			const current = filtered.findIndex((message) => message.id === selectedId);
			const next = current < 0 ? 0 : (current + 1) % filtered.length;
			this.selectedIndex = this.messages.findIndex((message) => message.id === filtered[next]?.id);
		}
		// Enter - select message and branch
		else if (kb.matches(keyData, "tui.select.confirm")) {
			const selected = filtered.find((message) => message.id === selectedId);
			if (selected && this.onSelect) {
				this.onSelect(selected.id);
			}
		}
		// Escape - cancel
		else if (kb.matches(keyData, "tui.select.cancel")) {
			if (this.onCancel) {
				this.onCancel();
			}
		}
		else if (kb.matches(keyData, "tui.editor.deleteCharBackward")) {
			this.searchQuery = this.searchQuery.slice(0, -1);
		} else if (![...keyData].some((char) => {
			const code = char.charCodeAt(0);
			return code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
		})) {
			this.searchQuery += keyData;
			const firstMatch = this.filteredMessages()[0];
			if (firstMatch) this.selectedIndex = this.messages.findIndex((message) => message.id === firstMatch.id);
		}
	}
}

/**
 * Component that renders a user message selector for branching
 */
export class UserMessageSelectorComponent extends Container {
	handleInput(keyData: string): void {
		this.messageList.handleInput(keyData);
	}

	getPaletteView(width: number, maxRows: number): { title: string; query: string; rows: string[]; selectedRow: number; footer?: string[] } {
		return this.messageList.getPaletteView(width, maxRows);
	}

	private messageList: UserMessageList;

	constructor(
		messages: UserMessageItem[],
		onSelect: (entryId: string) => void,
		onCancel: () => void,
		initialSelectedId?: string,
	) {
		super();

		// Add header
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.bold("Fork from Message"), 1, 0));
		this.addChild(
			new Text(
				theme.fg("muted", "Select a user message to copy the active path up to that point into a new session"),
				1,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		// Create message list
		this.messageList = new UserMessageList(messages, initialSelectedId);
		this.messageList.onSelect = onSelect;
		this.messageList.onCancel = onCancel;

		this.addChild(this.messageList);

		// Add bottom border
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());

		// Auto-cancel if no messages
		if (messages.length === 0) {
			setTimeout(() => onCancel(), 100);
		}
	}

	getMessageList(): UserMessageList {
		return this.messageList;
	}
}
